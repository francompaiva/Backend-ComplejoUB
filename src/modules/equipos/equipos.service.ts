import { AppError } from '../../middlewares/error.middleware.js';
import { isDbConnected, getPool } from '../../config/database.js';
import { store, EquipoModel, EquipoJugadorModel } from '../../config/in-memory-store.js';
import { torneosService } from '../torneos/torneos.service.js';
import { partidosService } from '../partidos/partidos.service.js';
import { enTransaccion } from '../../utils/transaccion.js';
import { auditar, notificar } from '../../utils/notificar.js';
import { esRolAdmin } from '../../utils/roles.js';
import { hoyArgentina, soloFecha } from '../../utils/fechas.js';

export interface InscribirEquipoDTO {
  torneoId: number;
  nombreEquipo: string;
  players?: any[];
  jugadores?: any[];
}

export interface InvitarJugadorDTO {
  emailUsuario?: string;
  dni?: string;
  dorsal?: number;
}

export function getPosicionesValidas(deporte?: string): string[] {
  const dep = (deporte || '').toLowerCase();
  if (dep.includes('padel') || dep.includes('pádel')) return ['Drive', 'Revés'];
  if (dep.includes('tenis')) return ['Single', 'Dobles', 'Drive', 'Revés'];
  return ['Arquero', 'Defensor', 'Mediocampista', 'Delantero'];
}

const esDeporteSinDorsal = (deporte: string) => deporte === 'Padel' || deporte === 'Tenis';

/** Una suspensión solo impide participar mientras no haya vencido. */
function estaSuspendido(u: any): boolean {
  return u.estado_cuenta === 'Suspendida' && (!u.suspension_hasta || new Date(u.suspension_hasta) > new Date());
}

/** Oculta DNI, correo y teléfono a quien no administra el complejo. */
export function ocultarDatosPersonales(equipo: any, rol?: string): any {
  if (esRolAdmin(rol)) return equipo;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { capitan_email, ...resto } = equipo;
  return {
    ...resto,
    jugadores: (equipo.jugadores ?? []).map((j: any) => ({
      fk_equipo_id: j.fk_equipo_id,
      fk_usuario_id: j.fk_usuario_id,
      nombre: j.nombre,
      dorsal: j.dorsal,
      es_capitan: j.es_capitan,
      estado_invitacion: j.estado_invitacion,
    })),
  };
}

export class EquiposService {
  async getAll(torneoId?: number): Promise<any[]> {
    if (isDbConnected()) {
      const pool = getPool()!;
      let query = `
        SELECT e.*, t.nombre as torneo_nombre, u.nombre as capitan_nombre, u.email as capitan_email
        FROM equipo e
        JOIN torneo t ON e.fk_torneo_id = t.id
        JOIN usuario u ON e.fk_capitan_id = u.id
      `;
      const params: any[] = [];
      if (torneoId) {
        query += ' WHERE e.fk_torneo_id = ?';
        params.push(torneoId);
      }
      query += ' ORDER BY e.puntos DESC, e.diferencia_goles DESC';
      const [rows]: any = await pool.query(query, params);

      // Enriquecer cada equipo con su nómina completa de jugadores
      // en una única consulta para todos los equipos
      const porEquipo = new Map<number, any[]>();
      if (rows.length > 0) {
        const [jugadores]: any = await pool.query(
          `SELECT ej.*, u.nombre, u.email, u.telefono, u.dni, u.posicion_preferida
           FROM equipo_jugador ej
           JOIN usuario u ON ej.fk_usuario_id = u.id
           WHERE ej.fk_equipo_id IN (?) AND ej.estado_invitacion <> 'RECHAZADA'
           ORDER BY ej.es_capitan DESC, ej.dorsal ASC`,
          [rows.map((eq: any) => eq.id)]
        );
        for (const j of jugadores) {
          const lista = porEquipo.get(j.fk_equipo_id) ?? [];
          lista.push(j);
          porEquipo.set(j.fk_equipo_id, lista);
        }
      }
      for (const eq of rows) {
        eq.jugadores = porEquipo.get(eq.id) ?? [];
        eq.playersCount = eq.jugadores.length;
      }

      return rows;
    } else {
      let list = store.equipos;
      if (torneoId) list = list.filter(e => e.fk_torneo_id === torneoId);
      return list.map(e => {
        const t = store.torneos.find(tor => tor.id === e.fk_torneo_id);
        const c = store.usuarios.find(u => u.id === e.fk_capitan_id);
        const jugadores = store.equipoJugadores
          .filter(ej => ej.fk_equipo_id === e.id)
          .map(ej => {
            const u = store.usuarios.find(usr => usr.id === ej.fk_usuario_id);
            return {
              ...ej,
              nombre: u?.nombre || '',
              email: u?.email || '',
              telefono: u?.telefono || '',
              dni: u?.dni || '',
            };
          })
          .sort((a, b) => (b.es_capitan ? 1 : 0) - (a.es_capitan ? 1 : 0));

        return {
          ...e,
          torneo_nombre: t?.nombre || '',
          capitan_nombre: c?.nombre || '',
          capitan_email: c?.email || '',
          jugadores,
          playersCount: jugadores.length,
        };
      });
    }
  }

  async getById(id: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        `SELECT e.*, t.nombre as torneo_nombre, t.deporte, t.estado as torneo_estado, t.min_jugadores_equipo, t.max_jugadores_equipo, u.nombre as capitan_nombre
         FROM equipo e
         JOIN torneo t ON e.fk_torneo_id = t.id
         JOIN usuario u ON e.fk_capitan_id = u.id
         WHERE e.id = ?`,
        [id]
      );
      if (!rows || rows.length === 0) throw new AppError('Equipo no encontrado', 404);
      const equipo = rows[0];

      // Obtener nómina de jugadores
      const [jugadores]: any = await pool.query(
        `SELECT ej.*, u.nombre, u.email, u.telefono
         FROM equipo_jugador ej
         JOIN usuario u ON ej.fk_usuario_id = u.id
         WHERE ej.fk_equipo_id = ?`,
        [id]
      );
      equipo.jugadores = jugadores;
      return equipo;
    } else {
      const e = store.equipos.find(eq => eq.id === id);
      if (!e) throw new AppError('Equipo no encontrado', 404);
      const t = store.torneos.find(tor => tor.id === e.fk_torneo_id);
      const c = store.usuarios.find(u => u.id === e.fk_capitan_id);

      const jugadores = store.equipoJugadores
        .filter(ej => ej.fk_equipo_id === id)
        .map(ej => {
          const u = store.usuarios.find(usr => usr.id === ej.fk_usuario_id);
          return {
            ...ej,
            nombre: u?.nombre || '',
            email: u?.email || '',
            telefono: u?.telefono || '',
          };
        });

      return {
        ...e,
        torneo_nombre: t?.nombre || '',
        deporte: t?.deporte || '',
        min_jugadores_equipo: t?.min_jugadores_equipo || 5,
        max_jugadores_equipo: t?.max_jugadores_equipo || 12,
        capitan_nombre: c?.nombre || '',
        jugadores,
      };
    }
  }

  /**
   * RF-08: Inscripción de equipos por el capitán
   * RF-16: Evita que el capitán o jugadores participen en más de un equipo del mismo torneo
   */
  async inscribirEquipo(capitanId: number, data: InscribirEquipoDTO) {
    const rawTorneoId = data.torneoId || (data as any).tournamentId || (data as any).fk_torneo_id;
    const torneoId = typeof rawTorneoId === 'number'
      ? rawTorneoId
      : parseInt(String(rawTorneoId).replace(/\D/g, ''), 10) || parseInt(String(rawTorneoId), 10);
    const nombreEquipo = (data.nombreEquipo || (data as any).nombre || (data as any).teamName || '').trim();

    if (!torneoId || !nombreEquipo) {
      throw new AppError('Torneo y nombre del equipo son requeridos', 400);
    }
    if (nombreEquipo.length > 100) {
      throw new AppError('El nombre del equipo admite hasta 100 caracteres', 400);
    }

    const torneo = await torneosService.getById(torneoId);
    const estadoNorm = (torneo.estado || '').toUpperCase().replace(/\s+/g, '_');
    const isAbierto = estadoNorm === 'INSCRIPCION_ABIERTA' || estadoNorm === 'INSCRIPCIONES_ABIERTAS' || estadoNorm === 'ABIERTA';
    if (!isAbierto) {
      throw new AppError('Las inscripciones para este torneo ya no se encuentran abiertas', 400);
    }


    // Evitar inscripciones cuando el torneo ya comenzó o terminó.
    // Usamos la fecha de Argentina para no depender del horario del servidor.
    const hoy = hoyArgentina();

    const inicio = soloFecha(torneo.fecha_inicio);
    const fin = soloFecha(torneo.fecha_fin);

    if ((inicio && hoy >= inicio) || (fin && hoy > fin)) {
      throw new AppError(
        'No se puede inscribir un equipo en un torneo que ya comenzó o finalizó',
        400
      );
    }


    // Verificar cupo de equipos
    const equiposActuales = await this.getAll(torneoId);
    if (equiposActuales.length >= torneo.max_equipos) {
      throw new AppError(`El cupo máximo de equipos (${torneo.max_equipos}) ya fue alcanzado`, 400);
    }

    // Obtener y validar estado del capitán
    let capitanUser: any = null;
    if (isDbConnected()) {
      const pool = getPool()!;
      const [capRows]: any = await pool.query('SELECT id, nombre, email, dni, rol, estado_cuenta, suspension_hasta FROM usuario WHERE id = ?', [capitanId]);
      if (!capRows || capRows.length === 0) throw new AppError('Capitán no encontrado en el sistema', 404);
      capitanUser = capRows[0];
    } else {
      capitanUser = store.usuarios.find(u => u.id === capitanId);
      if (!capitanUser) throw new AppError('Capitán no encontrado en el sistema', 404);
    }

    if (capitanUser.rol === 'Arbitro') {
      throw new AppError('Un usuario con rol Árbitro no puede inscribir equipos ni participar en torneos', 403);
    }

    if (esRolAdmin(capitanUser.rol)) {
      throw new AppError('Solo los clientes pueden inscribir equipos', 403);
    }

    if (estaSuspendido(capitanUser)) {
      throw new AppError('Tu cuenta se encuentra suspendida temporalmente por acumulación de inasistencias o sanciones.', 403);
    }

    const capDni = capitanUser.dni ? String(capitanUser.dni).trim() : null;

    // RF-16: Control de participación - El capitán no puede participar en más de un equipo dentro del mismo torneo
    await this.validarNoParticipaEnTorneo(capitanId, torneoId, capitanUser.nombre, capDni || undefined);

    const rawPlayerList: any[] = data.players || (data as any).jugadores || [];

    // Validaciones estrictas de DNI (7 u 8 dígitos numéricos, sin letras ni símbolos) y posición reglamentaria
    const DNI_REGEX = /^\d{7,8}$/;
    const posicionesValidas = getPosicionesValidas(torneo.deporte);

    if (Array.isArray(rawPlayerList) && rawPlayerList.length > 0) {
      for (let i = 0; i < rawPlayerList.length; i++) {
        const p = rawPlayerList[i];
        const dni = String(p.dni || p.documento || '').replace(/\D/g, '').trim();
        const pos = String(p.position || p.posicion || '').trim();

        if (!dni) {
          throw new AppError(`El DNI del jugador #${i + 1} es obligatorio`, 400);
        }
        if (!DNI_REGEX.test(dni)) {
          throw new AppError(
            `El DNI '${dni}' del jugador #${i + 1} es inválido: debe contener exactamente 7 u 8 dígitos numéricos sin letras, espacios, puntos ni símbolos`,
            400
          );
        }
        if (!pos) {
          throw new AppError(`La posición del jugador #${i + 1} es obligatoria`, 400);
        }
        const isPosValid = posicionesValidas.some(v => v.localeCompare(pos, undefined, { sensitivity: 'accent' }) === 0);
        if (!isPosValid) {
          throw new AppError(
            `La posición '${pos}' del jugador #${i + 1} no es válida para ${torneo.deporte}. Posiciones permitidas: ${posicionesValidas.join(', ')}`,
            400
          );
        }

        // Buscar al usuario registrado en la base de datos por DNI y tomar su nombre real
        let regUser: any = null;
        if (isDbConnected()) {
          const pool = getPool()!;
          const [uRows]: any = await pool.query(
            'SELECT id, nombre, email, dni, rol, estado_cuenta, suspension_hasta FROM usuario WHERE REPLACE(REPLACE(dni, ".", ""), " ", "") = ?',
            [dni]
          );
          if (uRows && uRows.length > 0) regUser = uRows[0];
        } else {
          regUser = store.usuarios.find(u => u.dni && String(u.dni).replace(/\D/g, '') === dni);
        }

        if (!regUser) {
          throw new AppError(
            `El jugador con DNI '${dni}' no se encuentra registrado en el sistema. Todos los integrantes del plantel deben poseer una cuenta activa previamente en Complejo Deportivo UB para poder ser inscriptos.`,
            400
          );
        }

        if (regUser.rol === 'Arbitro') {
          throw new AppError(
            `El usuario ${regUser.nombre} (DNI ${dni}) posee rol Árbitro y no puede participar como jugador de torneos`,
            403
          );
        }

        if (estaSuspendido(regUser)) {
          throw new AppError(
            `El jugador ${regUser.nombre} (DNI ${dni}) posee su cuenta suspendida por acumulación de inasistencias o sanciones y no puede ser inscripto.`,
            400
          );
        }

        // Asignar el nombre oficial de la base de datos (ignorar cualquier nombre enviado por el cliente)
        p.name = regUser.nombre;
        p.nombre = regUser.nombre;
        p.usuarioId = regUser.id;
      }

      // Verificar que no haya DNIs duplicados en la nómina presentada
      const dnisPresentados = rawPlayerList.map(p => String(p.dni || p.documento || '').replace(/\D/g, ''));
      if (new Set(dnisPresentados).size !== dnisPresentados.length) {
        throw new AppError('Existen jugadores con números de DNI duplicados dentro del mismo plantel', 400);
      }
    }

    // Identificar al capitán dentro de playerList para no duplicarlo en la nómina
    const teammates: any[] = [];
    if (Array.isArray(rawPlayerList)) {
      for (const p of rawPlayerList) {
        // El capitán se reconoce por su cuenta, nunca por lo que declare el cliente.
        const isCap = p.usuarioId === capitanId;
        if (!isCap) {
          teammates.push(p);
        }
      }
    }

    // Verificar que ningún compañero repita el DNI del capitán
    if (capDni && teammates.some(t => String(t.dni || t.documento || '').trim() === capDni)) {
      throw new AppError('El DNI del capitán no puede repetirse en los miembros del plantel', 400);
    }

    // Verificar cupos reglamentarios del plantel por deporte (Capitán 1 + compañeros)
    const totalSquad = 1 + teammates.length;
    const minJug = torneo.min_jugadores_equipo || 5;
    const maxJug = torneo.max_jugadores_equipo || 12;

    if (totalSquad < minJug) {
      throw new AppError(
        `Plantel insuficiente: se requiere un mínimo de ${minJug} jugadores para ${torneo.deporte} (actualmente hay ${totalSquad}).`,
        400
      );
    }
    if (totalSquad > maxJug) {
      throw new AppError(
        `Límite de plantel superado: el máximo permitido para ${torneo.deporte} es de ${maxJug} jugadores (presentados: ${totalSquad}).`,
        400
      );
    }

    if (isDbConnected()) {
      const pool = getPool()!;

      // 1. Validar existencia y disponibilidad de cada compañero en MySQL antes de abrir transacción
      const resolvedTeammates: Array<{ user: any; dni: string; position: string; dorsal?: number }> = [];
      for (let i = 0; i < teammates.length; i++) {
        const p = teammates[i];
        const dni = String(p.dni || p.documento || '').replace(/\D/g, '').trim();
        const [uRows]: any = await pool.query(
          'SELECT id, nombre, email, dni, rol, estado_cuenta, suspension_hasta FROM usuario WHERE REPLACE(REPLACE(dni, ".", ""), " ", "") = ?',
          [dni]
        );
        if (!uRows || uRows.length === 0) {
          throw new AppError(
            `El jugador "${p.name || p.nombre || 'Sin nombre'}" (DNI: ${dni}) no se encuentra registrado en el sistema. Todos los jugadores del plantel deben contar con una cuenta de usuario en la plataforma.`,
            400
          );
        }
        const playerUser = uRows[0];
        if (playerUser.rol === 'Arbitro') {
          throw new AppError(
            `El usuario ${playerUser.nombre} (DNI ${dni}) posee rol Árbitro y no puede participar como jugador de torneos`,
            403
          );
        }
        if (estaSuspendido(playerUser)) {
          throw new AppError(
            `El jugador "${playerUser.nombre}" (DNI: ${dni}) tiene su cuenta suspendida y no puede ser inscripto en el torneo.`,
            400
          );
        }
        // RF-16: Comprobar que no participe ya en otro equipo del mismo torneo
        await this.validarNoParticipaEnTorneo(playerUser.id, torneoId, playerUser.nombre, dni);

        resolvedTeammates.push({
          user: playerUser,
          dni,
          position: String(p.position || p.posicion || '').trim(),
          dorsal: p.dorsal ? Number(p.dorsal) : undefined,
        });
      }

      // 2. Ejecutar inserción en transacción MySQL atómica
      const sinDorsal = esDeporteSinDorsal(torneo.deporte);
      const equipoId = await enTransaccion(async (connection) => {
        // Bloquear el torneo ordena las inscripciones simultáneas y evita exceder el cupo
        const [tRows]: any = await connection.query(
          'SELECT estado, max_equipos, nombre FROM torneo WHERE id = ? FOR UPDATE',
          [torneoId]
        );
        if (!tRows.length || tRows[0].estado !== 'INSCRIPCION_ABIERTA') {
          throw new AppError('Las inscripciones para este torneo ya no se encuentran abiertas', 400);
        }

        // Verificar nombre único en el torneo bajo bloqueo
        const [existingName]: any = await connection.query(
          'SELECT id FROM equipo WHERE fk_torneo_id = ? AND LOWER(nombre) = LOWER(?)',
          [torneoId, nombreEquipo]
        );
        if (existingName && existingName.length > 0) {
          throw new AppError('Ya existe un equipo con ese nombre en este torneo', 409);
        }

        // Re-verificar cupo máximo bajo bloqueo
        const [countRows]: any = await connection.query(
          'SELECT COUNT(*) as cnt FROM equipo WHERE fk_torneo_id = ?',
          [torneoId]
        );
        if (countRows[0].cnt >= tRows[0].max_equipos) {
          throw new AppError(`El cupo máximo de equipos (${torneo.max_equipos}) ya fue alcanzado`, 400);
        }

        // Re-verificar RF-16 bajo bloqueo de transacción para prevenir carreras
        await this.validarNoParticipaEnTorneoDb(connection, capitanId, torneoId, capitanUser.nombre, capDni || undefined);
        for (const t of resolvedTeammates) {
          await this.validarNoParticipaEnTorneoDb(connection, t.user.id, torneoId, t.user.nombre, t.dni);
        }

        // Insertar el equipo
        const [res]: any = await connection.query(
          'INSERT INTO equipo (fk_torneo_id, fk_capitan_id, nombre, inscripcion_pagada) VALUES (?, ?, ?, true)',
          [torneoId, capitanId, nombreEquipo]
        );
        const nuevoId = res.insertId;

        // Registrar al capitán automáticamente en la nómina (dorsal 10 por defecto, capitán = true)
        await connection.query(
          'INSERT INTO equipo_jugador (fk_equipo_id, fk_usuario_id, dorsal, es_capitan, estado_invitacion, fecha_respuesta) VALUES (?, ?, ?, true, "ACEPTADA", NOW())',
          [nuevoId, capitanId, sinDorsal ? null : 10]
        );

        // Los compañeros quedan invitados: se suman al plantel recién cuando aceptan (RF-14 / RF-15)
        for (let i = 0; i < resolvedTeammates.length; i++) {
          const t = resolvedTeammates[i];
          const defaultDorsal = (i + 1 === 10) ? 11 : (i + 1);
          // Pádel y tenis no usan dorsales
          const dorsal = sinDorsal ? null : t.dorsal || defaultDorsal;
          await connection.query(
            'INSERT INTO equipo_jugador (fk_equipo_id, fk_usuario_id, dorsal, es_capitan, estado_invitacion, fecha_respuesta) VALUES (?, ?, ?, false, "PENDIENTE", NULL)',
            [nuevoId, t.user.id, dorsal]
          );
        }
        await notificar(
          connection,
          resolvedTeammates.map((t) => t.user.id),
          'Invitación a Equipo',
          `${capitanUser.nombre} te invitó a sumarte a ${nombreEquipo} en ${tRows[0].nombre}. Aceptá o rechazá la invitación desde Mi Perfil y Equipos.`,
          'InvitacionEquipo'
        );
        await notificar(
          connection,
          [capitanId],
          'Equipo Inscripto',
          `${nombreEquipo} quedó inscripto en ${tRows[0].nombre}. Inscripción abonada: $${Number(torneo.costo_inscripcion).toLocaleString('es-AR')}.`,
          'TorneoInscripcion'
        );

        // Auditoría
        await connection.query(
          'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "INSCRIBIR_EQUIPO", "equipo", ?, ?)',
          [capitanId, nuevoId, JSON.stringify({ torneoId, nombreEquipo, jugadoresCount: totalSquad })]
        );
        return nuevoId as number;
      });
      return this.getById(equipoId);
    } else {
      // 1. Validar existencia y disponibilidad de cada compañero en store
      const resolvedTeammates: Array<{ user: any; dni: string; position: string; dorsal?: number }> = [];
      for (let i = 0; i < teammates.length; i++) {
        const p = teammates[i];
        const dni = String(p.dni || p.documento || '').trim();
        const playerUser = store.usuarios.find(u => u.dni && String(u.dni).trim() === dni);
        if (!playerUser) {
          throw new AppError(
            `El jugador "${p.name || p.nombre || 'Sin nombre'}" (DNI: ${dni}) no se encuentra registrado en el sistema. Todos los jugadores del plantel deben contar con una cuenta de usuario en la plataforma.`,
            400
          );
        }
        if (estaSuspendido(playerUser)) {
          throw new AppError(
            `El jugador "${playerUser.nombre}" (DNI: ${dni}) tiene su cuenta suspendida y no puede ser inscripto en el torneo.`,
            400
          );
        }
        // RF-16: Comprobar que no participe ya en otro equipo del mismo torneo
        await this.validarNoParticipaEnTorneo(playerUser.id, torneoId, playerUser.nombre, dni);

        resolvedTeammates.push({
          user: playerUser,
          dni,
          position: String(p.position || p.posicion || '').trim(),
          dorsal: p.dorsal ? Number(p.dorsal) : undefined,
        });
      }

      const existingName = store.equipos.find(
        e => e.fk_torneo_id === torneoId && e.nombre.toLowerCase() === nombreEquipo.toLowerCase()
      );
      if (existingName) {
        throw new AppError('Ya existe un equipo con ese nombre en este torneo', 409);
      }

      const newId = store.equipos.length > 0 ? Math.max(...store.equipos.map(e => e.id)) + 1 : 1;
      const newEquipo: EquipoModel = {
        id: newId,
        fk_torneo_id: torneoId,
        fk_capitan_id: capitanId,
        nombre: nombreEquipo,
        puntos: 0,
        partidos_jugados: 0,
        partidos_ganados: 0,
        partidos_empatados: 0,
        partidos_perdidos: 0,
        goles_favor: 0,
        goles_contra: 0,
        diferencia_goles: 0,
        inscripcion_pagada: true,
      };
      store.equipos.push(newEquipo);

      // Capitán registrado
      store.equipoJugadores.push({
        fk_equipo_id: newId,
        fk_usuario_id: capitanId,
        dorsal: 10,
        es_capitan: true,
        estado_invitacion: 'ACEPTADA',
        fecha_alta: new Date().toISOString(),
        fecha_respuesta: new Date().toISOString(),
      });

      // Nómina completa de jugadores registrada
      resolvedTeammates.forEach((t, idx) => {
        const defaultDorsal = (idx + 1 === 10) ? 11 : (idx + 1);
        const dorsal = t.dorsal || defaultDorsal;
        store.equipoJugadores.push({
          fk_equipo_id: newId,
          fk_usuario_id: t.user.id,
          dorsal,
          es_capitan: false,
          estado_invitacion: 'PENDIENTE',
          fecha_alta: new Date().toISOString(),
          fecha_respuesta: new Date().toISOString(),
        });
      });

      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: capitanId,
        accion: 'INSCRIBIR_EQUIPO',
        entidad_afectada: 'equipo',
        entidad_id: newId,
        detalles: JSON.stringify({ torneoId, nombreEquipo, jugadoresCount: totalSquad }),
        ip_address: '127.0.0.1',
        created_at: new Date().toISOString(),
      });

      return this.getById(newId);
    }
  }

  /**
   * RF-14: Invitaciones a equipos por el capitán
   * RF-16: Evita que el invitado participe en más de un equipo en el mismo torneo
   */
  async invitarJugador(equipoId: number, capitanId: number, data: InvitarJugadorDTO) {
    const emailUsuario = String(data.emailUsuario ?? '').trim();
    const dniUsuario = String(data.dni ?? '').replace(/\D/g, '');
    if (!emailUsuario && !dniUsuario) throw new AppError('Indicá el DNI o el correo del jugador', 400);
    const equipo = await this.getById(equipoId);
    const dorsal = data.dorsal === undefined || data.dorsal === null || esDeporteSinDorsal(equipo.deporte) ? null : Number(data.dorsal);
    if (dorsal !== null && (!Number.isInteger(dorsal) || dorsal < 1 || dorsal > 99)) {
      throw new AppError('El dorsal debe ser un número entre 1 y 99', 400);
    }

    if (equipo.fk_capitan_id !== capitanId) {
      throw new AppError('Solo el capitán del equipo puede enviar invitaciones', 403);
    }

    if (equipo.torneo_estado && equipo.torneo_estado !== 'INSCRIPCION_ABIERTA') {
      throw new AppError('El plantel ya no puede modificarse: las inscripciones del torneo están cerradas', 409);
    }

    const activos = equipo.jugadores.filter((j: any) => j.estado_invitacion !== 'RECHAZADA');
    if (activos.length >= equipo.max_jugadores_equipo) {
      throw new AppError(`Se alcanzó el límite máximo de ${equipo.max_jugadores_equipo} jugadores para este deporte`, 400);
    }

    // Buscar al usuario por email
    let invitedUser: any = null;
    if (isDbConnected()) {
      const pool = getPool()!;
      const campos = 'SELECT id, nombre, email, rol, estado_cuenta, suspension_hasta FROM usuario WHERE ';
      const [uRows]: any = dniUsuario
        ? await pool.query(`${campos} REPLACE(REPLACE(dni, '.', ''), ' ', '') = ?`, [dniUsuario])
        : await pool.query(`${campos} email = ?`, [emailUsuario]);
      if (!uRows || uRows.length === 0) throw new AppError('No se encontró ningún usuario registrado con esos datos', 404);
      invitedUser = uRows[0];
    } else {
      invitedUser = store.usuarios.find(u => u.email.toLowerCase() === emailUsuario.toLowerCase());
      if (!invitedUser) throw new AppError(`No se encontró ningún usuario con el correo ${emailUsuario}`, 404);
    }

    if (invitedUser.rol === 'Arbitro') {
      throw new AppError('Un usuario con rol Árbitro no puede ser invitado ni formar parte de un equipo en torneos', 403);
    }

    if (esRolAdmin(invitedUser.rol)) {
      throw new AppError('Las cuentas de administración no participan de torneos', 403);
    }
    if (estaSuspendido(invitedUser)) {
      throw new AppError('El jugador tiene su cuenta suspendida', 409);
    }

    // RF-16: Verificar que no esté en otro equipo del mismo torneo
    await this.validarNoParticipaEnTorneo(invitedUser.id, equipo.fk_torneo_id);

    if (isDbConnected()) {
      await enTransaccion(async (conn) => {
        const [tRows]: any = await conn.query('SELECT estado FROM torneo WHERE id = ? FOR UPDATE', [equipo.fk_torneo_id]);
        if (tRows[0]?.estado !== 'INSCRIPCION_ABIERTA') {
          throw new AppError('Las inscripciones del torneo están cerradas', 409);
        }
        const [cupo]: any = await conn.query(
          "SELECT COUNT(*) AS cnt FROM equipo_jugador WHERE fk_equipo_id = ? AND estado_invitacion <> 'RECHAZADA'",
          [equipoId]
        );
        if (Number(cupo[0].cnt) >= equipo.max_jugadores_equipo) {
          throw new AppError(`Se alcanzó el límite máximo de ${equipo.max_jugadores_equipo} jugadores para este deporte`, 400);
        }
        await this.validarNoParticipaEnTorneoDb(conn, invitedUser.id, equipo.fk_torneo_id, invitedUser.nombre);

        if (dorsal !== null) {
          const [usado]: any = await conn.query(
            "SELECT 1 FROM equipo_jugador WHERE fk_equipo_id = ? AND dorsal = ? AND fk_usuario_id <> ? AND estado_invitacion <> 'RECHAZADA' LIMIT 1",
            [equipoId, dorsal, invitedUser.id]
          );
          if (usado.length > 0) throw new AppError(`El dorsal ${dorsal} ya está asignado en el equipo`, 409);
        }

        // Un jugador que rechazó antes puede volver a ser invitado
        const [existing]: any = await conn.query(
          'SELECT estado_invitacion FROM equipo_jugador WHERE fk_equipo_id = ? AND fk_usuario_id = ?',
          [equipoId, invitedUser.id]
        );
        if (existing.length > 0) {
          await conn.query(
            "UPDATE equipo_jugador SET estado_invitacion = 'PENDIENTE', fecha_respuesta = NULL, dorsal = COALESCE(?, dorsal) WHERE fk_equipo_id = ? AND fk_usuario_id = ?",
            [dorsal, equipoId, invitedUser.id]
          );
        } else {
          await conn.query(
            "INSERT INTO equipo_jugador (fk_equipo_id, fk_usuario_id, dorsal, es_capitan, estado_invitacion) VALUES (?, ?, ?, false, 'PENDIENTE')",
            [equipoId, invitedUser.id, dorsal]
          );
        }

        // Notificación RF-23
        await notificar(
          conn,
          [invitedUser.id],
          'Invitación a Equipo',
          `El capitán de ${equipo.nombre} te invitó a sumarte al plantel para el torneo ${equipo.torneo_nombre}.`,
          'InvitacionEquipo'
        );
      });
    } else {
      const existing = store.equipoJugadores.find(ej => ej.fk_equipo_id === equipoId && ej.fk_usuario_id === invitedUser.id);
      if (existing) {
        throw new AppError('El jugador ya forma parte o tiene una invitación pendiente en este equipo', 400);
      }

      store.equipoJugadores.push({
        fk_equipo_id: equipoId,
        fk_usuario_id: invitedUser.id,
        dorsal,
        es_capitan: false,
        estado_invitacion: 'PENDIENTE',
        fecha_alta: new Date().toISOString(),
      });

      store.notificaciones.push({
        id: store.notificaciones.length + 1,
        fk_usuario_id: invitedUser.id,
        titulo: 'Invitación a Equipo',
        mensaje: `El capitán de ${equipo.nombre} te invitó a sumarte al plantel para el torneo ${equipo.torneo_nombre}.`,
        tipo: 'InvitacionEquipo',
        leida: false,
        created_at: new Date().toISOString(),
      });
    }

    return { message: `Invitación enviada con éxito a ${invitedUser.nombre}` };
  }

  /**
   * RF-15: Obtener invitaciones pendientes del usuario actual
   */
  async getMisInvitaciones(usuarioId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        `SELECT ej.fk_equipo_id as equipo_id, ej.fk_usuario_id, ej.dorsal, ej.es_capitan, ej.estado_invitacion, ej.fecha_alta,
                e.nombre as equipo_nombre, e.fk_torneo_id as torneo_id, t.nombre as torneo_nombre, t.deporte,
                u.nombre as capitan_nombre, u.email as capitan_email
         FROM equipo_jugador ej
         JOIN equipo e ON ej.fk_equipo_id = e.id
         JOIN torneo t ON e.fk_torneo_id = t.id
         JOIN usuario u ON e.fk_capitan_id = u.id
         WHERE ej.fk_usuario_id = ? AND ej.estado_invitacion = 'PENDIENTE'
         ORDER BY ej.fecha_alta DESC`,
        [usuarioId]
      );
      return rows;
    } else {
      const list = store.equipoJugadores.filter(ej => ej.fk_usuario_id === usuarioId && ej.estado_invitacion === 'PENDIENTE');
      return list.map(ej => {
        const e = store.equipos.find(eq => eq.id === ej.fk_equipo_id);
        const t = e ? store.torneos.find(tor => tor.id === e.fk_torneo_id) : null;
        const c = e ? store.usuarios.find(u => u.id === e.fk_capitan_id) : null;
        return {
          equipo_id: ej.fk_equipo_id,
          fk_equipo_id: ej.fk_equipo_id,
          fk_usuario_id: ej.fk_usuario_id,
          dorsal: ej.dorsal,
          es_capitan: ej.es_capitan,
          estado_invitacion: ej.estado_invitacion,
          fecha_alta: ej.fecha_alta,
          equipo_nombre: e?.nombre || 'Equipo',
          torneo_id: t?.id,
          torneo_nombre: t?.nombre || 'Torneo Oficial',
          deporte: t?.deporte || 'Futbol 5',
          capitan_nombre: c?.nombre || 'Capitán',
          capitan_email: c?.email || '',
        };
      });
    }
  }

  /**
   * RF-15 / Perfil: Obtener historial de equipos y torneos del usuario (capitán o miembro aceptado)
   */
  async getMisEquipos(usuarioId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        `SELECT e.id as equipo_id, e.nombre as equipo_nombre, e.fk_torneo_id as torneo_id,
                t.nombre as torneo_nombre, t.deporte, t.estado as torneo_estado, t.min_jugadores_equipo, t.max_jugadores_equipo,
                ej.es_capitan, ej.dorsal, ej.estado_invitacion, ej.fecha_alta,
                u.nombre as capitan_nombre, u.email as capitan_email
         FROM equipo_jugador ej
         JOIN equipo e ON ej.fk_equipo_id = e.id
         JOIN torneo t ON e.fk_torneo_id = t.id
         JOIN usuario u ON e.fk_capitan_id = u.id
         WHERE ej.fk_usuario_id = ? AND ej.estado_invitacion = 'ACEPTADA'
         ORDER BY ej.fecha_alta DESC`,
        [usuarioId]
      );
      // El capitán ve el estado de cada invitación de su plantel
      for (const eq of rows) {
        if (!eq.es_capitan) continue;
        const [plantel]: any = await pool.query(
          `SELECT u.id, u.nombre, ej.dorsal, ej.es_capitan, ej.estado_invitacion
           FROM equipo_jugador ej JOIN usuario u ON u.id = ej.fk_usuario_id
           WHERE ej.fk_equipo_id = ? ORDER BY ej.es_capitan DESC, u.nombre`,
          [eq.equipo_id]
        );
        eq.plantel = plantel;
      }
      return rows;
    } else {
      const memberships = store.equipoJugadores.filter(
        ej => ej.fk_usuario_id === usuarioId && ej.estado_invitacion === 'ACEPTADA'
      );
      return memberships.map(ej => {
        const e = store.equipos.find(eq => eq.id === ej.fk_equipo_id);
        const t = e ? store.torneos.find(tor => tor.id === e.fk_torneo_id) : null;
        const cap = e ? store.usuarios.find(u => u.id === e.fk_capitan_id) : null;
        return {
          equipo_id: ej.fk_equipo_id,
          equipo_nombre: e?.nombre || 'Equipo',
          torneo_id: t?.id,
          torneo_nombre: t?.nombre || 'Torneo Oficial',
          deporte: t?.deporte || 'Futbol 5',
          torneo_estado: t?.estado || 'EN_CURSO',
          es_capitan: ej.es_capitan,
          dorsal: ej.dorsal,
          estado_invitacion: ej.estado_invitacion,
          fecha_alta: ej.fecha_alta,
          capitan_nombre: cap?.nombre || '',
          capitan_email: cap?.email || '',
        };
      });
    }
  }

  /**
   * RF-15: Aceptación o rechazo de invitaciones por el jugador
   */
  async responderInvitacion(equipoId: number, usuarioId: number, respuesta: 'ACEPTADA' | 'RECHAZADA') {
    const cleanRespuesta = String(respuesta || '').toUpperCase() as 'ACEPTADA' | 'RECHAZADA';
    if (cleanRespuesta !== 'ACEPTADA' && cleanRespuesta !== 'RECHAZADA') {
      throw new AppError('La respuesta debe ser ACEPTADA o RECHAZADA', 400);
    }

    if (isDbConnected()) {
      const pool = getPool()!;
      const [uRows]: any = await pool.query('SELECT rol FROM usuario WHERE id = ?', [usuarioId]);
      if (uRows && uRows.length > 0 && uRows[0].rol === 'Arbitro') {
        throw new AppError('Un usuario con rol Árbitro no puede participar en torneos', 403);
      }

      await enTransaccion(async (conn) => {
        const [eq]: any = await conn.query(
          `SELECT e.nombre, e.fk_capitan_id, e.fk_torneo_id, t.estado, t.max_jugadores_equipo, u.nombre AS jugador
           FROM equipo e JOIN torneo t ON t.id = e.fk_torneo_id JOIN usuario u ON u.id = ?
           WHERE e.id = ? FOR UPDATE`,
          [usuarioId, equipoId]
        );
        const [rows]: any = await conn.query(
          'SELECT estado_invitacion FROM equipo_jugador WHERE fk_equipo_id = ? AND fk_usuario_id = ? FOR UPDATE',
          [equipoId, usuarioId]
        );
        if (!eq.length || !rows.length) throw new AppError('Invitación no encontrada', 404);
        if (rows[0].estado_invitacion !== 'PENDIENTE') throw new AppError('Esta invitación ya fue respondida', 409);

        if (cleanRespuesta === 'ACEPTADA') {
          if (eq[0].estado !== 'INSCRIPCION_ABIERTA') {
            throw new AppError('Las inscripciones del torneo ya cerraron', 409);
          }
          const [yo]: any = await conn.query('SELECT estado_cuenta, suspension_hasta FROM usuario WHERE id = ?', [usuarioId]);
          if (estaSuspendido(yo[0])) {
            throw new AppError('Tu cuenta está suspendida: no podés sumarte a un equipo', 403);
          }
          await this.validarNoParticipaEnTorneoDb(conn, usuarioId, eq[0].fk_torneo_id, eq[0].jugador, undefined, equipoId);
        }

        await conn.query(
          'UPDATE equipo_jugador SET estado_invitacion = ?, fecha_respuesta = NOW() WHERE fk_equipo_id = ? AND fk_usuario_id = ?',
          [cleanRespuesta, equipoId, usuarioId]
        );
        await notificar(
          conn,
          [eq[0].fk_capitan_id],
          cleanRespuesta === 'ACEPTADA' ? 'Invitación Aceptada' : 'Invitación Rechazada',
          `${eq[0].jugador} ${cleanRespuesta === 'ACEPTADA' ? 'aceptó' : 'rechazó'} sumarse a ${eq[0].nombre}.`,
          'InvitacionEquipo'
        );
      });
    } else {
      const userObj = store.usuarios.find(u => u.id === usuarioId);
      if (userObj && userObj.rol === 'Arbitro') {
        throw new AppError('Un usuario con rol Árbitro no puede participar en torneos', 403);
      }

      const item = store.equipoJugadores.find(ej => ej.fk_equipo_id === equipoId && ej.fk_usuario_id === usuarioId);
      if (!item) throw new AppError('Invitación no encontrada', 404);
      if (item.estado_invitacion !== 'PENDIENTE') throw new AppError('Esta invitación ya fue respondida', 409);

      if (cleanRespuesta === 'ACEPTADA') {
        const eq = store.equipos.find(e => e.id === equipoId);
        if (eq) {
          await this.validarNoParticipaEnTorneo(usuarioId, eq.fk_torneo_id, undefined, undefined, equipoId);
        }
      }

      item.estado_invitacion = cleanRespuesta;
      item.fecha_respuesta = new Date().toISOString();
    }

    return { success: true, estado: cleanRespuesta, message: `Invitación ${cleanRespuesta.toLowerCase()} con éxito` };
  }

  /**
   * RF-16: Control de participación: Un jugador no puede estar en dos equipos del mismo torneo
   */
  async validarNoParticipaEnTorneo(usuarioId: number, torneoId: number, nombre?: string, dni?: string, equipoExcluido = 0) {
    const ident = nombre ? (dni ? `"${nombre}" (DNI: ${dni})` : `"${nombre}"`) : 'El jugador';
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        `SELECT e.nombre as equipo_nombre
         FROM equipo_jugador ej
         JOIN equipo e ON ej.fk_equipo_id = e.id
         WHERE ej.fk_usuario_id = ? AND e.fk_torneo_id = ? AND ej.estado_invitacion IN ('ACEPTADA', 'PENDIENTE') AND e.id <> ?`,
        [usuarioId, torneoId, equipoExcluido]
      );
      if (rows && rows.length > 0) {
        throw new AppError(
          `El jugador ${ident} ya se encuentra inscripto o invitado en el equipo '${rows[0].equipo_nombre}' dentro de este mismo torneo. No se permite jugar en más de un equipo por certamen.`,
          409
        );
      }
    } else {
      const part = store.equipoJugadores.find(ej => {
        if (ej.fk_usuario_id !== usuarioId || ej.estado_invitacion === 'RECHAZADA' || ej.fk_equipo_id === equipoExcluido) return false;
        const eq = store.equipos.find(e => e.id === ej.fk_equipo_id);
        return eq && eq.fk_torneo_id === torneoId;
      });
      if (part) {
        const eq = store.equipos.find(e => e.id === part.fk_equipo_id);
        throw new AppError(
          `El jugador ${ident} ya se encuentra inscripto o invitado en el equipo '${eq?.nombre}' dentro de este mismo torneo. No se permite jugar en más de un equipo por certamen.`,
          409
        );
      }
    }
  }

  private async validarNoParticipaEnTorneoDb(conn: any, usuarioId: number, torneoId: number, nombre?: string, dni?: string, equipoExcluido = 0) {
    const ident = nombre ? (dni ? `"${nombre}" (DNI: ${dni})` : `"${nombre}"`) : 'El jugador';
    const [rows]: any = await conn.query(
      `SELECT e.nombre as equipo_nombre
       FROM equipo_jugador ej
       JOIN equipo e ON ej.fk_equipo_id = e.id
       WHERE ej.fk_usuario_id = ? AND e.fk_torneo_id = ? AND ej.estado_invitacion IN ('ACEPTADA', 'PENDIENTE') AND e.id <> ?`,
      [usuarioId, torneoId, equipoExcluido]
    );
    if (rows && rows.length > 0) {
      throw new AppError(
        `El jugador ${ident} ya se encuentra inscripto o invitado en el equipo '${rows[0].equipo_nombre}' dentro de este mismo torneo. No se permite jugar en más de un equipo por certamen.`,
        409
      );
    }
  }

  /**
   * RF-05 / RF-20: Penalización de puntos a un equipo. El valor indicado reemplaza al anterior.
   */
  async penalizar(equipoId: number, adminId: number, puntos: unknown, motivo: unknown) {
    const total = Number(puntos);
    if (!Number.isInteger(total) || total < 0 || total > 50) {
      throw new AppError('La penalización debe ser un número entero entre 0 y 50', 400);
    }
    const texto = typeof motivo === 'string' ? motivo.trim() : '';
    if (texto.length < 3 || texto.length > 300) {
      throw new AppError('Indicá el motivo de la penalización (3 a 300 caracteres)', 400);
    }
    await enTransaccion(async (conn) => {
      const [rows]: any = await conn.query(
        `SELECT e.*, t.nombre AS torneo_nombre, t.estado AS torneo_estado
         FROM equipo e JOIN torneo t ON t.id = e.fk_torneo_id WHERE e.id = ? FOR UPDATE`,
        [equipoId]
      );
      if (!rows.length) throw new AppError('Equipo no encontrado', 404);
      const equipo = rows[0];
      if (equipo.torneo_estado === 'CANCELADO') throw new AppError('El torneo fue cancelado', 409);

      await conn.query('UPDATE equipo SET puntos_penalizacion = ? WHERE id = ?', [total, equipoId]);
      await partidosService.recalcularPosicionesDirecto(Number(equipo.fk_torneo_id), conn);
      await conn.query(
        `INSERT INTO sancion (fk_usuario_id, fk_partido_id, tipo_sancion, descripcion, fecha_sancion, fk_creado_por_id)
         VALUES (?, NULL, 'Penalización de puntos', ?, NOW(), ?)`,
        [equipo.fk_capitan_id, `Equipo ${equipo.nombre} (${equipo.torneo_nombre}): ${total} punto(s) descontados. Motivo: ${texto}`, adminId]
      );
      await notificar(
        conn,
        [equipo.fk_capitan_id],
        'Penalización de Equipo',
        `${equipo.nombre} tiene ${total} punto(s) de penalización en ${equipo.torneo_nombre}. Motivo: ${texto}`,
        'Sancion'
      );
      await auditar(conn, adminId, 'PENALIZAR_EQUIPO', 'equipo', equipoId, {
        anterior: Number(equipo.puntos_penalizacion),
        nuevo: total,
        motivo: texto,
      });
    });
    return this.getById(equipoId);
  }

  /**
   * Baja de un equipo por su capitán o la administración, antes de generar el fixture
   */
  async retirar(equipoId: number, usuarioId: number, rol: string) {
    const porAdmin = esRolAdmin(rol);
    return enTransaccion(async (conn) => {
      const [rows]: any = await conn.query(
        `SELECT e.*, t.nombre AS torneo_nombre, t.estado AS torneo_estado
         FROM equipo e JOIN torneo t ON t.id = e.fk_torneo_id WHERE e.id = ? FOR UPDATE`,
        [equipoId]
      );
      if (!rows.length) throw new AppError('Equipo no encontrado', 404);
      const equipo = rows[0];
      if (!porAdmin && Number(equipo.fk_capitan_id) !== usuarioId) {
        throw new AppError('Solo el capitán o la administración pueden dar de baja el equipo', 403);
      }
      if (equipo.torneo_estado !== 'INSCRIPCION_ABIERTA') {
        throw new AppError('Solo se puede retirar un equipo antes de generar el fixture', 409);
      }
      const [plantel]: any = await conn.query(
        "SELECT fk_usuario_id AS id FROM equipo_jugador WHERE fk_equipo_id = ? AND estado_invitacion = 'ACEPTADA'",
        [equipoId]
      );
      await notificar(
        conn,
        plantel.map((j: any) => j.id),
        'Equipo Retirado',
        `${porAdmin ? 'La administración' : 'El capitán'} retiró a ${equipo.nombre} de ${equipo.torneo_nombre}. Se reintegra el costo de inscripción.`,
        'TorneoInscripcion'
      );
      await conn.query('DELETE FROM equipo WHERE id = ?', [equipoId]);
      await auditar(conn, usuarioId, 'RETIRAR_EQUIPO', 'equipo', equipoId, { nombre: equipo.nombre, torneo: equipo.torneo_nombre });
      return { id: equipoId, message: `${equipo.nombre} fue retirado del torneo` };
    });
  }

  /**
   * El capitán quita a un jugador o anula su invitación mientras la inscripción está abierta
   */
  async quitarJugador(equipoId: number, capitanId: number, jugadorId: number) {
    return enTransaccion(async (conn) => {
      const [rows]: any = await conn.query(
        `SELECT e.nombre, e.fk_capitan_id, t.estado, t.nombre AS torneo_nombre
         FROM equipo e JOIN torneo t ON t.id = e.fk_torneo_id WHERE e.id = ? FOR UPDATE`,
        [equipoId]
      );
      if (!rows.length) throw new AppError('Equipo no encontrado', 404);
      if (Number(rows[0].fk_capitan_id) !== capitanId) throw new AppError('Solo el capitán puede modificar el plantel', 403);
      if (rows[0].estado !== 'INSCRIPCION_ABIERTA') throw new AppError('El plantel ya está cerrado', 409);
      if (jugadorId === capitanId) throw new AppError('El capitán no puede quitarse: podés dar de baja el equipo', 400);
      const [r]: any = await conn.query('DELETE FROM equipo_jugador WHERE fk_equipo_id = ? AND fk_usuario_id = ?', [equipoId, jugadorId]);
      if (r.affectedRows === 0) throw new AppError('El jugador no integra el equipo', 404);
      await notificar(conn, [jugadorId], 'Baja de Equipo', `Ya no integrás ${rows[0].nombre} en ${rows[0].torneo_nombre}.`, 'InvitacionEquipo');
      return { equipoId, jugadorId };
    });
  }

  /**
   * Partidos de los equipos del usuario: próximos y últimos disputados
   */
  async getMisPartidos(usuarioId: number) {
    const [rows]: any = await getPool()!.query(
      `SELECT p.id, p.fecha, p.hora, p.estado, p.numero_fecha, p.goles_local, p.goles_visitante,
              t.nombre AS torneo_nombre, t.deporte, c.nombre AS cancha_nombre, el.nombre AS equipo_local,
              ev.nombre AS equipo_visitante, e.nombre AS mi_equipo, ej.es_capitan, u.nombre AS arbitro_nombre
       FROM equipo_jugador ej
       JOIN equipo e ON e.id = ej.fk_equipo_id
       JOIN partido p ON p.fk_equipo_local_id = e.id OR p.fk_equipo_visitante_id = e.id
       JOIN torneo t ON t.id = p.fk_torneo_id
       JOIN equipo el ON el.id = p.fk_equipo_local_id
       LEFT JOIN equipo ev ON ev.id = p.fk_equipo_visitante_id
       LEFT JOIN cancha c ON c.id = p.fk_cancha_id
       LEFT JOIN usuario u ON u.id = p.fk_arbitro_id
       WHERE ej.fk_usuario_id = ? AND ej.estado_invitacion = 'ACEPTADA' AND t.estado <> 'CANCELADO'
       ORDER BY p.fecha, p.hora`,
      [usuarioId]
    );
    return rows;
  }

  /**
   * RF-21: Estadísticas personales del jugador
   */
  async getMisEstadisticas(usuarioId: number) {
    const pool = getPool()!;
    const [porDeporte]: any = await pool.query(
      `SELECT t.deporte, COUNT(*) AS jugados,
              SUM(IF(p.fk_equipo_local_id = ej.fk_equipo_id, p.goles_local > p.goles_visitante, p.goles_visitante > p.goles_local)) AS ganados,
              SUM(p.goles_local = p.goles_visitante) AS empatados
       FROM equipo_jugador ej
       JOIN partido p ON ej.fk_equipo_id IN (p.fk_equipo_local_id, p.fk_equipo_visitante_id)
       JOIN torneo t ON t.id = p.fk_torneo_id
       WHERE ej.fk_usuario_id = ? AND ej.estado_invitacion = 'ACEPTADA' AND p.estado = 'DISPUTADO' AND p.fk_equipo_visitante_id IS NOT NULL
       GROUP BY t.deporte`,
      [usuarioId]
    );
    const [golesDeporte]: any = await pool.query(
      `SELECT t.deporte, SUM(g.cantidad) AS goles FROM gol_partido g
       JOIN partido p ON p.id = g.fk_partido_id JOIN torneo t ON t.id = p.fk_torneo_id
       WHERE g.fk_usuario_id = ? GROUP BY t.deporte`,
      [usuarioId]
    );
    const [tarjetasDeporte]: any = await pool.query(
      `SELECT t.deporte, SUM(s.tipo_sancion = 'Tarjeta Amarilla') AS amarillas, SUM(s.tipo_sancion = 'Tarjeta Roja') AS rojas
       FROM sancion s JOIN partido p ON p.id = s.fk_partido_id JOIN torneo t ON t.id = p.fk_torneo_id
       WHERE s.fk_usuario_id = ? GROUP BY t.deporte`,
      [usuarioId]
    );
    const [partidos]: any = await pool.query(
      `SELECT COUNT(*) AS jugados,
              SUM(IF(p.fk_equipo_local_id = ej.fk_equipo_id, p.goles_local > p.goles_visitante, p.goles_visitante > p.goles_local)) AS ganados
       FROM equipo_jugador ej
       JOIN partido p ON ej.fk_equipo_id IN (p.fk_equipo_local_id, p.fk_equipo_visitante_id)
       WHERE ej.fk_usuario_id = ? AND ej.estado_invitacion = 'ACEPTADA' AND p.estado = 'DISPUTADO' AND p.fk_equipo_visitante_id IS NOT NULL`,
      [usuarioId]
    );
    const [goles]: any = await pool.query(
      'SELECT COALESCE(SUM(cantidad), 0) AS goles FROM gol_partido WHERE fk_usuario_id = ?',
      [usuarioId]
    );
    const [tarjetas]: any = await pool.query(
      `SELECT COALESCE(SUM(tipo_sancion = 'Tarjeta Amarilla'), 0) AS amarillas,
              COALESCE(SUM(tipo_sancion = 'Tarjeta Roja'), 0) AS rojas
       FROM sancion WHERE fk_usuario_id = ?`,
      [usuarioId]
    );
    return {
      porDeporte: porDeporte.map((d: any) => ({
        deporte: d.deporte,
        jugados: Number(d.jugados),
        ganados: Number(d.ganados),
        empatados: Number(d.empatados),
        perdidos: Number(d.jugados) - Number(d.ganados) - Number(d.empatados),
        goles: Number(golesDeporte.find((g: any) => g.deporte === d.deporte)?.goles ?? 0),
        amarillas: Number(tarjetasDeporte.find((x: any) => x.deporte === d.deporte)?.amarillas ?? 0),
        rojas: Number(tarjetasDeporte.find((x: any) => x.deporte === d.deporte)?.rojas ?? 0),
      })),
      partidosJugados: Number(partidos[0].jugados),
      partidosGanados: Number(partidos[0].ganados ?? 0),
      goles: Number(goles[0].goles),
      amarillas: Number(tarjetas[0].amarillas),
      rojas: Number(tarjetas[0].rojas),
    };
  }

  /**
   * Búsqueda automática de jugador registrado por DNI para corroborar cuenta previa en la plataforma
   */
  async buscarJugadorPorDni(rawDni: string) {
    const cleanDni = String(rawDni || '').replace(/\D/g, '').trim();
    if (!cleanDni || cleanDni.length < 7 || cleanDni.length > 8) {
      throw new AppError('El DNI ingresado debe contener 7 u 8 dígitos numéricos', 400);
    }

    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        'SELECT id, nombre, email, dni, rol, estado_cuenta, suspension_hasta FROM usuario WHERE REPLACE(REPLACE(dni, ".", ""), " ", "") = ?',
        [cleanDni]
      );
      if (!rows || rows.length === 0) {
        throw new AppError(`Usuario no registrado: el jugador con DNI ${cleanDni} debe registrarse previamente en Complejo Deportivo UB`, 404);
      }
      const u = rows[0];
      return {
        id: u.id,
        nombre: u.nombre,
        dni: u.dni,
        rol: u.rol,
        estado_cuenta: estaSuspendido(u) ? 'Suspendida' : u.estado_cuenta === 'Suspendida' ? 'Activa' : u.estado_cuenta,
      };
    } else {
      const u = store.usuarios.find(user => user.dni && String(user.dni).replace(/\D/g, '') === cleanDni);
      if (!u) {
        throw new AppError(`Usuario no registrado: el jugador con DNI ${cleanDni} debe registrarse previamente en Complejo Deportivo UB`, 404);
      }
      return {
        id: u.id,
        nombre: u.nombre,
        dni: u.dni,
        rol: u.rol,
        estado_cuenta: u.estado_cuenta,
      };
    }
  }
}

export const equiposService = new EquiposService();
