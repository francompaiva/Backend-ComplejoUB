import { AppError } from "../../middlewares/error.middleware.js";
import { isDbConnected, getPool } from "../../config/database.js";
import {
  store,
  TorneoModel,
  PartidoModel,
} from "../../config/in-memory-store.js";
import { HORA_INICIO_PARTIDOS_TORNEO } from "../../config/constants.js";
import { enTransaccion } from "../../utils/transaccion.js";
import { auditar, jugadoresDeEquipos, notificar } from "../../utils/notificar.js";
import {
  diaSemana,
  formatoFecha,
  hoyArgentina,
  soloFecha,
  sumarDias,
  validarFecha,
} from "../../utils/fechas.js";

const LIMITES_PLANTEL: Record<string, { min: number; max: number }> = {
  "Futbol 5": { min: 5, max: 10 },
  "Futbol 8": { min: 8, max: 14 },
  "Futbol 11": { min: 11, max: 18 },
  Padel: { min: 2, max: 2 },
  Tenis: { min: 1, max: 2 },
};

const sinAcentos = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

function validarTextoOpcional(valor: unknown, max: number, campo: string): string | null {
  if (valor === undefined || valor === null || valor === "") return null;
  if (typeof valor !== "string" || valor.trim().length > max) {
    throw new AppError(`${campo} admite hasta ${max} caracteres`, 400);
  }
  return valor.trim() || null;
}

async function exigirNombreLibre(db: any, nombre: string, idPropio = 0) {
  const [rows]: any = await db.query(
    "SELECT id FROM torneo WHERE nombre = ? AND estado IN ('INSCRIPCION_ABIERTA', 'EN_CURSO') AND id <> ? LIMIT 1",
    [nombre, idPropio],
  );
  if (rows.length > 0) throw new AppError("Ya existe un torneo activo con ese nombre", 409);
}

/** Valida los datos de un torneo, tanto al crearlo como al modificarlo. */
function validarDatosTorneo(data: {
  nombre: unknown;
  costo: unknown;
  valor: unknown;
  max: unknown;
  inicio: unknown;
  fin: unknown;
}) {
  const nombre = typeof data.nombre === "string" ? data.nombre.trim() : "";
  if (!nombre || nombre.length > 100) {
    throw new AppError("El nombre es obligatorio y admite hasta 100 caracteres", 400);
  }
  const costo = Number(data.costo);
  const valor = Number(data.valor);
  for (const [monto, campo] of [[costo, "costo de inscripción"], [valor, "valor por partido"]] as const) {
    if (!Number.isFinite(monto) || monto < 0 || monto > 99999999) {
      throw new AppError(`El ${campo} debe ser un número mayor o igual a 0`, 400);
    }
  }
  const max = Number(data.max);
  if (!Number.isInteger(max) || max < 2 || max > 32) {
    throw new AppError("La cantidad máxima de equipos debe estar entre 2 y 32", 400);
  }
  const inicio = validarFecha(data.inicio, "fecha de inicio");
  const fin = validarFecha(data.fin, "fecha de finalización");
  // Las inscripciones cierran el día de inicio: si fuera hoy, nadie podría anotarse.
  if (inicio <= hoyArgentina()) {
    throw new AppError(
      "La fecha de inicio debe ser posterior a hoy para que los equipos puedan inscribirse",
      400,
    );
  }
  if (fin <= inicio) {
    throw new AppError("La fecha de finalización debe ser posterior al inicio", 400);
  }
  return { nombre, costo, valor, max, inicio, fin };
}

export interface CreateTorneoDTO {
  nombre: string;
  deporte: "Futbol 5" | "Futbol 8" | "Futbol 11" | "Tenis" | "Padel";
  costoInscripcion?: number;
  costo_inscripcion?: number;
  valorPartido?: number;
  valor_partido?: number;
  maxEquipos?: number;
  max_equipos?: number;
  minJugadoresEquipo?: number;
  min_jugadores_equipo?: number;
  maxJugadoresEquipo?: number;
  max_jugadores_equipo?: number;
  fechaInicio?: string;
  fecha_inicio?: string;
  fechaFin?: string;
  fecha_fin?: string;
  reglamento?: string;
  premio?: string;
}

export class TorneosService {
  async getAll(estado?: string) {
    if (isDbConnected()) {
      const pool = getPool()!;
      let query = "SELECT * FROM torneo";
      const params: any[] = [];
      if (estado) {
        query += " WHERE estado = ?";
        params.push(estado);
      }
      query += " ORDER BY id DESC";
      const [rows] = await pool.query(query, params);
      return rows;
    } else {
      let list = store.torneos;
      if (estado) list = list.filter((t) => t.estado === estado);
      return list;
    }
  }

  async getById(id: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        "SELECT * FROM torneo WHERE id = ?",
        [id],
      );
      if (!rows || rows.length === 0)
        throw new AppError("Torneo no encontrado", 404);
      return rows[0];
    } else {
      const found = store.torneos.find((t) => t.id === id);
      if (!found) throw new AppError("Torneo no encontrado", 404);
      return found;
    }
  }

  /**
   * RF-07: Creación de torneos por el Administrador
   */
  async create(data: CreateTorneoDTO, adminId: number) {
    const { nombre, deporte } = data;
    const costoInscripcion = data.costoInscripcion ?? data.costo_inscripcion;
    const valorPartido = data.valorPartido ?? data.valor_partido;
    const maxEquipos = data.maxEquipos ?? data.max_equipos;

    if (
      !nombre ||
      !deporte ||
      costoInscripcion === undefined ||
      valorPartido === undefined ||
      !maxEquipos
    ) {
      throw new AppError("Todos los campos del torneo son obligatorios", 400);
    }

    const deporteNorm = sinAcentos(String(deporte)) as CreateTorneoDTO["deporte"];
    const limites = LIMITES_PLANTEL[deporteNorm];
    if (!limites) {
      throw new AppError("El deporte indicado no es válido", 400);
    }
    const minJugadores = Number(
      data.minJugadoresEquipo ?? data.min_jugadores_equipo ?? limites.min,
    );
    const maxJugadores = Number(
      data.maxJugadoresEquipo ?? data.max_jugadores_equipo ?? limites.max,
    );
    if (
      !Number.isInteger(minJugadores) ||
      !Number.isInteger(maxJugadores) ||
      minJugadores < 1 ||
      maxJugadores < minJugadores ||
      maxJugadores > 40 ||
      (deporteNorm === "Padel" && (minJugadores !== 2 || maxJugadores !== 2)) ||
      (deporteNorm === "Tenis" && maxJugadores > 2)
    ) {
      throw new AppError("Los límites de jugadores por equipo no son válidos", 400);
    }
    const inicioPedido =
      data.fechaInicio ?? data.fecha_inicio ?? sumarDias(hoyArgentina(), 7);
    const v = validarDatosTorneo({
      nombre,
      costo: costoInscripcion,
      valor: valorPartido,
      max: maxEquipos,
      inicio: inicioPedido,
      fin: data.fechaFin ?? data.fecha_fin ?? sumarDias(soloFecha(inicioPedido), 45),
    });
    const premio = validarTextoOpcional(data.premio, 255, "El premio");
    const reglamento = validarTextoOpcional(data.reglamento, 5000, "El reglamento");

    if (isDbConnected()) {
      const pool = getPool()!;
      await exigirNombreLibre(pool, v.nombre);
      const [result]: any = await pool.query(
        `INSERT INTO torneo (nombre, deporte, costo_inscripcion, valor_partido, max_equipos, min_jugadores_equipo, max_jugadores_equipo, fecha_inicio, fecha_fin, estado, reglamento, premio)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'INSCRIPCION_ABIERTA', ?, ?)`,
        [
          v.nombre,
          deporteNorm,
          v.costo,
          v.valor,
          v.max,
          minJugadores,
          maxJugadores,
          v.inicio,
          v.fin,
          reglamento,
          premio,
        ],
      );
      const torneoId = result.insertId;

      await pool.query(
        'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "CREAR_TORNEO", "torneo", ?, ?)',
        [adminId || null, torneoId, JSON.stringify(data)],
      );

      return this.getById(torneoId);
    } else {
      const newId =
        store.torneos.length > 0
          ? Math.max(...store.torneos.map((t) => t.id)) + 1
          : 1;
      const newTorneo: TorneoModel = {
        id: newId,
        nombre: v.nombre,
        deporte: deporteNorm,
        costo_inscripcion: v.costo,
        valor_partido: v.valor,
        max_equipos: v.max,
        min_jugadores_equipo: minJugadores,
        max_jugadores_equipo: maxJugadores,
        fecha_inicio: v.inicio,
        fecha_fin: v.fin,
        estado: "INSCRIPCION_ABIERTA",
        reglamento: reglamento ?? undefined,
        premio,
      };
      store.torneos.push(newTorneo);

      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "CREAR_TORNEO",
        entidad_afectada: "torneo",
        entidad_id: newId,
        detalles: JSON.stringify(data),
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });

      return newTorneo;
    }
  }

  /**
   * RF-07: Modificación de un torneo mientras sus inscripciones están abiertas
   */
  async update(id: number, data: Partial<CreateTorneoDTO>, adminId: number) {
    await enTransaccion(async (conn) => {
      const [rows]: any = await conn.query("SELECT * FROM torneo WHERE id = ? FOR UPDATE", [id]);
      if (!rows.length) throw new AppError("Torneo no encontrado", 404);
      const t = rows[0];
      if (t.estado !== "INSCRIPCION_ABIERTA") {
        throw new AppError(
          "Solo se pueden modificar torneos con inscripciones abiertas y sin fixture",
          409,
        );
      }
      const v = validarDatosTorneo({
        nombre: data.nombre ?? t.nombre,
        costo: data.costoInscripcion ?? data.costo_inscripcion ?? t.costo_inscripcion,
        valor: data.valorPartido ?? data.valor_partido ?? t.valor_partido,
        max: data.maxEquipos ?? data.max_equipos ?? t.max_equipos,
        inicio: data.fechaInicio ?? data.fecha_inicio ?? t.fecha_inicio,
        fin: data.fechaFin ?? data.fecha_fin ?? t.fecha_fin,
      });
      const [eq]: any = await conn.query(
        "SELECT COUNT(*) AS cnt FROM equipo WHERE fk_torneo_id = ?",
        [id],
      );
      if (v.max < Number(eq[0].cnt)) {
        throw new AppError(
          `El cupo no puede ser menor a los ${eq[0].cnt} equipos ya inscriptos`,
          409,
        );
      }
      await exigirNombreLibre(conn, v.nombre, id);
      const premio =
        data.premio === undefined ? t.premio : validarTextoOpcional(data.premio, 255, "El premio");
      const reglamento =
        data.reglamento === undefined
          ? t.reglamento
          : validarTextoOpcional(data.reglamento, 5000, "El reglamento");
      await conn.query(
        `UPDATE torneo SET nombre = ?, costo_inscripcion = ?, valor_partido = ?, max_equipos = ?,
           fecha_inicio = ?, fecha_fin = ?, premio = ?, reglamento = ? WHERE id = ?`,
        [v.nombre, v.costo, v.valor, v.max, v.inicio, v.fin, premio, reglamento, id],
      );
      await auditar(conn, adminId, "MODIFICAR_TORNEO", "torneo", id, data);
    });
    return this.getById(id);
  }

  /**
   * RF-09: Generación automática de fixture Round-Robin
   * Cierra inscripciones, genera cruces de liga todos contra todos en transacción atómica.
   */
  async generarFixture(
    torneoId: number,
    adminId: number,
    fechaInicioStr?: string,
  ) {
    const normalizeSport = (s: string) =>
      s
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();
    const torneo = await this.getById(torneoId);
    if (!torneo) {
      throw new AppError("Torneo no encontrado", 404);
    }
    if (torneo.estado !== "INSCRIPCION_ABIERTA") {
      throw new AppError(
        "Solo se puede generar el fixture de un torneo con inscripciones abiertas (fixture inmutable)",
        400,
      );
    }
    // Obtener equipos inscriptos y canchas activas del deporte
    let equipos: Array<{ id: number; nombre: string }> = [];
    let canchas: Array<{ id: number }> = [];
    const ocupados = new Set<string>(); // `${canchaId}|${YYYY-MM-DD}|${HH:mm}`
    if (isDbConnected()) {
      const pool = getPool()!;
      const [eqRows]: any = await pool.query(
        "SELECT id, nombre FROM equipo WHERE fk_torneo_id = ? ORDER BY id ASC",
        [torneoId],
      );
      equipos = eqRows;

      // Cada equipo debe tener confirmado el mínimo de jugadores (RF-08 / RF-15)
      const [planteles]: any = await pool.query(
        `SELECT e.nombre, SUM(ej.estado_invitacion = 'ACEPTADA') AS aceptados
         FROM equipo e LEFT JOIN equipo_jugador ej ON ej.fk_equipo_id = e.id
         WHERE e.fk_torneo_id = ? GROUP BY e.id, e.nombre`,
        [torneoId],
      );
      const incompletos = planteles.filter(
        (e: any) => Number(e.aceptados ?? 0) < Number(torneo.min_jugadores_equipo),
      );
      if (incompletos.length > 0) {
        throw new AppError(
          `Hay equipos sin el mínimo de ${torneo.min_jugadores_equipo} jugadores confirmados: ${incompletos
            .map((e: any) => `${e.nombre} (${Number(e.aceptados ?? 0)})`)
            .join(", ")}. Deben aceptar sus invitaciones o podés retirar el equipo del torneo.`,
          409,
        );
      }

      const [cRows]: any = await pool.query(
        "SELECT id, deporte FROM cancha WHERE activa = true ORDER BY id ASC",
      );
      canchas = cRows
        .filter(
          (c: any) =>
            normalizeSport(c.deporte) === normalizeSport(torneo.deporte),
        )
        .map((c: any) => ({ id: Number(c.id) }));
    } else {
      equipos = store.equipos
        .filter((e) => e.fk_torneo_id === torneoId)
        .map((e) => ({ id: e.id, nombre: e.nombre }));
      canchas = store.canchas
        .filter(
          (c) =>
            c.activa &&
            normalizeSport(c.deporte) === normalizeSport(torneo.deporte),
        )
        .map((c) => ({ id: c.id }));
    }
    if (equipos.length < 2) {
      throw new AppError(
        "Se necesitan al menos 2 equipos inscriptos para generar el fixture del torneo",
        400,
      );
    }
    if (canchas.length === 0) {
      throw new AppError(
        `No hay canchas activas de ${torneo.deporte} para programar el fixture`,
        400,
      );
    }
    // Algoritmo Round-Robin
    const teamsList = [...equipos];
    if (teamsList.length % 2 !== 0) {
      teamsList.push({ id: -1, nombre: "FECHA_LIBRE" });
    }
    const n = teamsList.length;
    const totalFechas = n - 1;
    const partidosPorFecha = n / 2;

    // Respetar la fecha de inicio configurada para el torneo.
    const fechaInicioTorneo = soloFecha(torneo.fecha_inicio);
    const hoy = hoyArgentina();

    // Si no se especifica una fecha, usar la posterior
    // entre el día actual y el inicio del torneo.
    const cleanInicio = fechaInicioStr
      ? validarFecha(fechaInicioStr, "fecha de inicio")
      : fechaInicioTorneo > hoy
        ? fechaInicioTorneo
        : sumarDias(hoy, 1);

    if (cleanInicio <= hoy) {
      throw new AppError("El fixture no puede comenzar hoy ni en el pasado", 400);
    }

    if (fechaInicioTorneo && cleanInicio < fechaInicioTorneo) {
      throw new AppError(
        `El fixture no puede comenzar antes del inicio del torneo (${fechaInicioTorneo})`,
        400,
      );
    }

    // Ajustar fecha base al sábado correspondiente (RF-06)
    const baseDate = sumarDias(cleanInicio, (6 - diaSemana(cleanInicio) + 7) % 7);
    const canchaIds = canchas.map((c) => c.id);
    const minFecha = baseDate;
    const maxFecha = sumarDias(baseDate, (totalFechas + 1) * 7);
    // Pre-cargar turnos ocupados por otros torneos o reservas confirmadas
    if (isDbConnected()) {
      const pool = getPool()!;
      const placeholders = canchaIds.map(() => "?").join(",");
      const [partRows]: any = await pool.query(
        `SELECT fk_cancha_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha_str, TIME_FORMAT(hora, '%H:%i') AS hora_str
         FROM partido
         WHERE fk_torneo_id <> ? AND fk_cancha_id IN (${placeholders}) AND fecha BETWEEN ? AND ?`,
        [torneoId, ...canchaIds, minFecha, maxFecha],
      );
      for (const r of partRows) {
        ocupados.add(`${r.fk_cancha_id}|${r.fecha_str}|${r.hora_str}`);
      }
      const [resRows]: any = await pool.query(
        `SELECT fk_cancha_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha_str, TIME_FORMAT(hora, '%H:%i') AS hora_str
         FROM reserva
         WHERE estado = 'CONFIRMADA' AND fk_cancha_id IN (${placeholders}) AND fecha BETWEEN ? AND ?`,
        [...canchaIds, minFecha, maxFecha],
      );
      for (const r of resRows) {
        ocupados.add(`${r.fk_cancha_id}|${r.fecha_str}|${r.hora_str}`);
      }
    } else {
      for (const p of store.partidos) {
        if (
          p.fk_torneo_id !== torneoId &&
          p.fk_cancha_id &&
          canchaIds.includes(p.fk_cancha_id)
        ) {
          ocupados.add(
            `${p.fk_cancha_id}|${p.fecha}|${String(p.hora).slice(0, 5)}`,
          );
        }
      }
      for (const r of store.reservas) {
        if (r.estado === "CONFIRMADA" && canchaIds.includes(r.fk_cancha_id)) {
          ocupados.add(
            `${r.fk_cancha_id}|${r.fecha}|${String(r.hora).slice(0, 5)}`,
          );
        }
      }
    }
    // Primero el sábado de 18 a 23 hs; si no alcanza, continúa el domingo en la misma franja.
    const buscarSlotLibre = (sabado: string) => {
      for (const fecha of [sabado, sumarDias(sabado, 1)]) {
        for (let h = HORA_INICIO_PARTIDOS_TORNEO; h <= 23; h++) {
          const hhmm = `${String(h).padStart(2, "0")}:00`;
          for (const cId of canchaIds) {
            const key = `${cId}|${fecha}|${hhmm}`;
            if (!ocupados.has(key)) {
              ocupados.add(key);
              return { canchaId: cId, fecha, hora: `${hhmm}:00` };
            }
          }
        }
      }
      return null;
    };
    const fixtureGenerated: Array<{
      torneoId: number;
      canchaId: number | null;
      localId: number;
      visitanteId: number | null;
      numeroFecha: number;
      fecha: string;
      hora: string;
      estado: "PROGRAMADO";
    }> = [];
    for (let round = 0; round < totalFechas; round++) {
      const fechaStr = sumarDias(baseDate, round * 7);
      for (let match = 0; match < partidosPorFecha; match++) {
        const homeIdx = (round + match) % (n - 1);
        let awayIdx = (n - 1 - match + round) % (n - 1);
        if (match === 0) awayIdx = n - 1;
        const teamA = teamsList[homeIdx];
        const teamB = teamsList[awayIdx];
        if (teamA.id === -1 || teamB.id === -1) {
          const teamReal = teamA.id === -1 ? teamB : teamA;
          fixtureGenerated.push({
            torneoId,
            canchaId: null,
            localId: teamReal.id,
            visitanteId: null,
            numeroFecha: round + 1,
            fecha: fechaStr,
            hora: "18:00:00",
            estado: "PROGRAMADO",
          });
        } else {
          const slot = buscarSlotLibre(fechaStr);
          if (!slot) {
            throw new AppError(
              `No hay suficientes canchas u horarios libres (18:00–23:00) el fin de semana del ${formatoFecha(fechaStr)} para programar la Fecha ${round + 1}`,
              409,
            );
          }
          fixtureGenerated.push({
            torneoId,
            canchaId: slot.canchaId,
            localId: teamA.id,
            visitanteId: teamB.id,
            numeroFecha: round + 1,
            fecha: slot.fecha,
            hora: slot.hora,
            estado: "PROGRAMADO",
          });
        }
      }
    }
    const ultimaFecha = fixtureGenerated.reduce(
      (max, partido) => (partido.fecha > max ? partido.fecha : max),
      "",
    );

    if (isDbConnected()) {
      try {
        await enTransaccion(async (conn) => {
        // Bloquear fila del torneo hasta terminar todo el fixture
        const [tRows]: any = await conn.query(
          "SELECT estado FROM torneo WHERE id = ? FOR UPDATE",
          [torneoId],
        );
        if (!tRows || tRows.length === 0) {
          throw new AppError("Torneo no encontrado", 404);
        }
        if (tRows[0].estado !== "INSCRIPCION_ABIERTA") {
          throw new AppError(
            "El fixture ya fue generado o el torneo cambió de estado",
            409,
          );
        }

        const [eqActuales]: any = await conn.query(
          "SELECT id FROM equipo WHERE fk_torneo_id = ? ORDER BY id ASC",
          [torneoId],
        );
        if (
          eqActuales.map((e: any) => e.id).join() !==
          equipos.map((e) => e.id).join()
        ) {
          throw new AppError(
            "La lista de equipos cambió mientras se generaba el fixture. Reintentá.",
            409,
          );
        }
        // Bloquear las canchas seleccionadas para evitar
        // que se reserven mientras guardamos el fixture.
        const canchasDelFixture = [
          ...new Set(
            fixtureGenerated
              .map((p) => p.canchaId)
              .filter((id): id is number => id !== null),
          ),
        ].sort((a, b) => a - b);

        for (const canchaId of canchasDelFixture) {
          const [canchaRows]: any = await conn.query(
            "SELECT id, activa, deporte FROM cancha WHERE id = ? FOR UPDATE",
            [canchaId],
          );

          if (
            !canchaRows.length ||
            !canchaRows[0].activa ||
            normalizeSport(canchaRows[0].deporte) !==
              normalizeSport(torneo.deporte)
          ) {
            throw new AppError(
              "Una cancha del fixture dejó de estar disponible. Reintentá generar el fixture.",
              409,
            );
          }
        }

        // Comprobar nuevamente cada horario después
        // de adquirir los bloqueos de las canchas.
        for (const p of fixtureGenerated) {
          if (p.canchaId === null) continue;

          const [reservaRows]: any = await conn.query(
            `SELECT id FROM reserva
             WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = 'CONFIRMADA'
             LIMIT 1 FOR UPDATE`,
            [p.canchaId, p.fecha, p.hora],
          );

          const [partidoRows]: any = await conn.query(
            `SELECT id FROM partido
             WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND fk_torneo_id <> ?
             LIMIT 1 FOR UPDATE`,
            [p.canchaId, p.fecha, p.hora, torneoId],
          );

          if (reservaRows.length || partidoRows.length) {
            throw new AppError(
              `El horario ${p.fecha} a las ${p.hora.slice(0, 5)} en la cancha ${p.canchaId} se ocupó mientras se generaba el fixture. Reintentá.`,
              409,
            );
          }
        }

        await conn.query("DELETE FROM partido WHERE fk_torneo_id = ?", [
          torneoId,
        ]);
        for (const p of fixtureGenerated) {
          await conn.query(
            `INSERT INTO partido (fk_torneo_id, fk_cancha_id, fk_equipo_local_id, fk_equipo_visitante_id, numero_fecha, fecha, hora, estado)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'PROGRAMADO')`,
            [
              p.torneoId,
              p.canchaId,
              p.localId,
              p.visitanteId,
              p.numeroFecha,
              p.fecha,
              p.hora,
            ],
          );
        }
        // Si la liga necesita más fechas que las previstas, se extiende la finalización.
        await conn.query(
          "UPDATE torneo SET estado = 'EN_CURSO', fecha_fin = GREATEST(COALESCE(fecha_fin, ?), ?) WHERE id = ?",
          [ultimaFecha, ultimaFecha, torneoId],
        );
        // Las invitaciones sin responder caducan al cerrarse el plantel.
        await conn.query(
          "DELETE FROM equipo_jugador WHERE fk_equipo_id IN (?) AND estado_invitacion <> 'ACEPTADA'",
          [equipos.map((e) => e.id)],
        );
        // Cada equipo recibe el detalle de su primer partido.
        for (const eq of equipos) {
          const primero = fixtureGenerated.find(
            (f) => f.visitanteId !== null && (f.localId === eq.id || f.visitanteId === eq.id),
          );
          const rival = equipos.find(
            (e) => e.id === (primero?.localId === eq.id ? primero?.visitanteId : primero?.localId),
          );
          await notificar(
            conn,
            await jugadoresDeEquipos(conn, [eq.id]),
            "Fixture Publicado",
            `Ya está el fixture de ${torneo.nombre}. Primer partido de ${eq.nombre}: ${primero && rival ? `vs ${rival.nombre}, ${formatoFecha(primero.fecha)} a las ${primero.hora.slice(0, 5)} hs` : "a confirmar"}. Consultá todos en Mis Partidos.`,
            "TorneoFixture",
          );
        }
        await conn.query(
          'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "GENERAR_FIXTURE", "torneo", ?, ?)',
          [
            adminId,
            torneoId,
            JSON.stringify({
              totalFechas,
              totalPartidos: fixtureGenerated.length,
            }),
          ],
        );
        });
      } catch (err: any) {
        if (err?.code === "ER_DUP_ENTRY") {
          throw new AppError(
            "Conflicto de horario en cancha al guardar el fixture. Reintentá nuevamente.",
            409,
          );
        }
        throw err;
      }
    } else {
      torneo.estado = "EN_CURSO";
      store.partidos = store.partidos.filter(
        (p) => p.fk_torneo_id !== torneoId,
      );
      let nextPartId =
        store.partidos.length > 0
          ? Math.max(...store.partidos.map((p) => p.id)) + 1
          : 1;
      for (const p of fixtureGenerated) {
        store.partidos.push({
          id: nextPartId++,
          fk_torneo_id: p.torneoId,
          fk_cancha_id: p.canchaId,
          fk_equipo_local_id: p.localId,
          fk_equipo_visitante_id: p.visitanteId,
          fk_arbitro_id: null,
          numero_fecha: p.numeroFecha,
          fecha: p.fecha,
          hora: p.hora,
          estado: "PROGRAMADO",
          goles_local: null,
          goles_visitante: null,
          observaciones: null,
        });
      }
      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "GENERAR_FIXTURE",
        entidad_afectada: "torneo",
        entidad_id: torneoId,
        detalles: JSON.stringify({
          totalFechas,
          totalPartidos: fixtureGenerated.length,
        }),
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });
    }
    return {
      torneoId,
      nombreTorneo: torneo.nombre,
      totalFechas,
      totalPartidos: fixtureGenerated.length,
      partidos: fixtureGenerated,
    };
  }

  /**
   * RF-11: Tabla de Posiciones automática
   * Puntos: Victoria = 3, Empate = 1, Derrota = 0.
   * Criterio de desempate: Puntos -> Diferencia de Goles (DG) -> Goles a Favor (GF).
   */
  async getTablaPosiciones(torneoId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      // Ejecutar cálculo automático o consulta ordenada
      const [equipos]: any = await pool.query(
        `SELECT id, nombre, puntos, partidos_jugados, partidos_ganados, partidos_empatados, partidos_perdidos, goles_favor, goles_contra, diferencia_goles, puntos_penalizacion
         FROM equipo
         WHERE fk_torneo_id = ?
         ORDER BY puntos DESC, diferencia_goles DESC, goles_favor DESC, nombre ASC`,
        [torneoId],
      );
      return equipos;
    } else {
      const equipos = store.equipos
        .filter((e) => e.fk_torneo_id === torneoId)
        .sort((a, b) => {
          if (b.puntos !== a.puntos) return b.puntos - a.puntos;
          if (b.diferencia_goles !== a.diferencia_goles)
            return b.diferencia_goles - a.diferencia_goles;
          return b.goles_favor - a.goles_favor;
        });
      return equipos;
    }
  }

  async getFixture(torneoId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        `SELECT p.*, COALESCE(c.nombre, IF(p.fk_equipo_visitante_id IS NULL, 'Fecha Libre', 'Sin cancha asignada')) as cancha_nombre, t.deporte as torneo_deporte, t.nombre as torneo_nombre, el.nombre as equipo_local, ev.nombre as equipo_visitante, u.nombre as arbitro_nombre
         FROM partido p
         JOIN torneo t ON p.fk_torneo_id = t.id
         LEFT JOIN cancha c ON p.fk_cancha_id = c.id
         JOIN equipo el ON p.fk_equipo_local_id = el.id
         LEFT JOIN equipo ev ON p.fk_equipo_visitante_id = ev.id
         LEFT JOIN usuario u ON p.fk_arbitro_id = u.id
         WHERE p.fk_torneo_id = ?
         ORDER BY p.numero_fecha ASC, p.fecha ASC, p.hora ASC`,
        [torneoId],
      );
      return rows;
    } else {
      return store.partidos
        .filter((p) => p.fk_torneo_id === torneoId)
        .map((p) => {
          const c = store.canchas.find((ca) => ca.id === p.fk_cancha_id);
          const el = store.equipos.find((eq) => eq.id === p.fk_equipo_local_id);
          const ev = p.fk_equipo_visitante_id
            ? store.equipos.find((eq) => eq.id === p.fk_equipo_visitante_id)
            : null;
          const u = p.fk_arbitro_id
            ? store.usuarios.find((user) => user.id === p.fk_arbitro_id)
            : null;
          return {
            ...p,
            cancha_nombre: c?.nombre || "Cancha",
            equipo_local: el?.nombre || "Local",
            equipo_visitante: ev ? ev.nombre : "Fecha Libre",
            arbitro_nombre: u ? u.nombre : "Sin designar",
          };
        })
        .sort((a, b) => a.numero_fecha - b.numero_fecha);
    }
  }

  /**
   * RF-21: Estadísticas del torneo (goleadores, tarjetas y rendimiento de equipos)
   */
  async getEstadisticas(torneoId: number) {
    const torneo = await this.getById(torneoId);
    const pool = getPool()!;
    const [goleadores]: any = await pool.query(
      `SELECT u.id AS jugador_id, u.nombre AS jugador, e.nombre AS equipo, SUM(g.cantidad) AS goles,
              COUNT(*) AS partidos_con_gol
       FROM gol_partido g
       JOIN partido p ON p.id = g.fk_partido_id AND p.estado = 'DISPUTADO'
       JOIN usuario u ON u.id = g.fk_usuario_id
       JOIN equipo e ON e.id = g.fk_equipo_id
       WHERE p.fk_torneo_id = ?
       GROUP BY u.id, u.nombre, e.id, e.nombre
       ORDER BY goles DESC, u.nombre ASC LIMIT 50`,
      [torneoId],
    );
    const [tarjetas]: any = await pool.query(
      `SELECT u.id AS jugador_id, u.nombre AS jugador, e.nombre AS equipo,
              SUM(s.tipo_sancion = 'Tarjeta Amarilla') AS amarillas,
              SUM(s.tipo_sancion = 'Tarjeta Roja') AS rojas
       FROM sancion s
       JOIN partido p ON p.id = s.fk_partido_id
       JOIN usuario u ON u.id = s.fk_usuario_id
       LEFT JOIN (
         SELECT ej.fk_usuario_id, eq.fk_torneo_id, MIN(eq.nombre) AS nombre
         FROM equipo_jugador ej JOIN equipo eq ON eq.id = ej.fk_equipo_id
         WHERE ej.estado_invitacion = 'ACEPTADA' GROUP BY ej.fk_usuario_id, eq.fk_torneo_id
       ) e ON e.fk_usuario_id = u.id AND e.fk_torneo_id = p.fk_torneo_id
       WHERE p.fk_torneo_id = ? AND s.tipo_sancion IN ('Tarjeta Amarilla', 'Tarjeta Roja')
       GROUP BY u.id, u.nombre, e.nombre
       ORDER BY rojas DESC, amarillas DESC, u.nombre ASC LIMIT 50`,
      [torneoId],
    );
    const equipos: any = await this.getTablaPosiciones(torneoId);
    const jugados = equipos.filter((e: any) => e.partidos_jugados > 0);
    const mejor = (campo: string, mayor: boolean) =>
      [...jugados].sort((a, b) => (mayor ? b[campo] - a[campo] : a[campo] - b[campo]))[0] ?? null;
    const resumir = (e: any, campo: string) =>
      e ? { equipo: e.nombre, valor: Number(e[campo]) } : null;
    return {
      torneoId,
      deporte: torneo.deporte,
      goleadores: goleadores.map((g: any) => ({ ...g, goles: Number(g.goles) })),
      tarjetas: tarjetas.map((t: any) => ({
        ...t,
        amarillas: Number(t.amarillas),
        rojas: Number(t.rojas),
      })),
      mejorAtaque: resumir(mejor("goles_favor", true), "goles_favor"),
      mejorDefensa: resumir(mejor("goles_contra", false), "goles_contra"),
      masVictorias: resumir(mejor("partidos_ganados", true), "partidos_ganados"),
    };
  }

  /**
   * RF-07 / Admin: Eliminación de torneo y datos asociados
   * BUG-011: Protección estricta de historial deportivo y partidos disputados
   */
  async delete(id: number, adminId: number) {
    const torneo = await this.getById(id);

    // 1. Prohibir eliminación si el torneo cuenta con partidos disputados
    if (isDbConnected()) {
      const pool = getPool()!;
      const [disputadosRows]: any = await pool.query(
        'SELECT COUNT(*) as count FROM partido WHERE fk_torneo_id = ? AND estado = "DISPUTADO"',
        [id],
      );
      const disputados =
        disputadosRows && disputadosRows[0]
          ? Number(disputadosRows[0].count)
          : 0;
      if (disputados > 0) {
        throw new AppError(
          `No es posible eliminar el torneo "${torneo.nombre}" porque ya cuenta con ${disputados} partido(s) disputado(s) e historial deportivo registrado. Para cerrarlo, debe archivarse o marcarse como Finalizado/Cancelado.`,
          400,
        );
      }

      if (torneo.estado !== "INSCRIPCION_ABIERTA") {
        throw new AppError(
          `No es posible eliminar físicamente un torneo en estado "${torneo.estado}". Solo pueden eliminarse torneos en estado "INSCRIPCION_ABIERTA" sin actividad deportiva disputada.`,
          400,
        );
      }

      const [partidosRows]: any = await pool.query(
        "SELECT COUNT(*) as count FROM partido WHERE fk_torneo_id = ?",
        [id],
      );
      const totalPartidos =
        partidosRows && partidosRows[0] ? Number(partidosRows[0].count) : 0;
      if (totalPartidos > 0) {
        throw new AppError(
          `No es posible eliminar el torneo porque ya posee un fixture generado con ${totalPartidos} partido(s). Cancele el torneo en lugar de eliminarlo para preservar la integridad operativa.`,
          400,
        );
      }

      // Proceder con la eliminación física segura
      await enTransaccion(async (conn) => {
        const [capitanes]: any = await conn.query(
          "SELECT fk_capitan_id AS id FROM equipo WHERE fk_torneo_id = ?",
          [id],
        );
        await conn.query("DELETE FROM torneo WHERE id = ?", [id]);
        await notificar(
          conn,
          capitanes.map((c: any) => c.id),
          "Torneo Eliminado",
          `La administración eliminó el torneo ${torneo.nombre}. Tu inscripción quedó sin efecto y se reintegra su costo.`,
          "TorneoEliminado",
        );
        await auditar(conn, adminId, "ELIMINAR_TORNEO", "torneo", id, {
          nombre: torneo.nombre,
          deporte: torneo.deporte,
        });
      });
    } else {
      const disputados = store.partidos.filter(
        (p) => p.fk_torneo_id === id && p.estado === "DISPUTADO",
      ).length;
      if (disputados > 0) {
        throw new AppError(
          `No es posible eliminar el torneo "${torneo.nombre}" porque ya cuenta con ${disputados} partido(s) disputado(s) e historial deportivo registrado. Para cerrarlo, debe archivarse o marcarse como Finalizado/Cancelado.`,
          400,
        );
      }

      if (torneo.estado !== "INSCRIPCION_ABIERTA") {
        throw new AppError(
          `No es posible eliminar físicamente un torneo en estado "${torneo.estado}". Solo pueden eliminarse torneos en estado "INSCRIPCION_ABIERTA" sin actividad deportiva disputada.`,
          400,
        );
      }

      const totalPartidos = store.partidos.filter(
        (p) => p.fk_torneo_id === id,
      ).length;
      if (totalPartidos > 0) {
        throw new AppError(
          `No es posible eliminar el torneo porque ya posee un fixture generado con ${totalPartidos} partido(s). Cancele el torneo en lugar de eliminarlo para preservar la integridad operativa.`,
          400,
        );
      }

      // Limpiar datos asociados en memoria solo si no tiene partidos
      const equiposDelTorneo = store.equipos
        .filter((e) => e.fk_torneo_id === id)
        .map((e) => e.id);
      store.equipoJugadores = store.equipoJugadores.filter(
        (ej) => !equiposDelTorneo.includes(ej.fk_equipo_id),
      );
      store.equipos = store.equipos.filter((e) => e.fk_torneo_id !== id);
      store.torneos = store.torneos.filter((t) => t.id !== id);

      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "ELIMINAR_TORNEO",
        entidad_afectada: "torneo",
        entidad_id: id,
        detalles: JSON.stringify({
          nombre: torneo.nombre,
          deporte: torneo.deporte,
        }),
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });
    }

    return { id, message: `Torneo "${torneo.nombre}" eliminado exitosamente` };
  }

  /**
   * Cancelar o archivar torneo preservando su historial deportivo completo
   */
  async cancelar(id: number, adminId: number, motivo?: string) {
    const torneo = await this.getById(id);
    if (torneo.estado === "CANCELADO") {
      throw new AppError("El torneo ya se encuentra cancelado", 400);
    }
    if (torneo.estado !== "EN_CURSO" && isDbConnected()) {
      throw new AppError(
        torneo.estado === "FINALIZADO"
          ? "No se puede cancelar un torneo finalizado"
          : "El torneo todavía no tiene fixture: podés eliminarlo",
        409,
      );
    }

    if (isDbConnected()) {
      await enTransaccion(async (conn) => {
        await conn.query("UPDATE torneo SET estado = 'CANCELADO' WHERE id = ?", [id]);
        // Los partidos pendientes se suspenden y liberan su cancha para reservas.
        await conn.query(
          "UPDATE partido SET estado = 'SUSPENDIDO', fk_cancha_id = NULL WHERE fk_torneo_id = ? AND estado <> 'DISPUTADO'",
          [id],
        );
        const [equipos]: any = await conn.query(
          "SELECT id FROM equipo WHERE fk_torneo_id = ?",
          [id],
        );
        await notificar(
          conn,
          await jugadoresDeEquipos(conn, equipos.map((e: any) => e.id)),
          "Torneo Cancelado",
          `El torneo ${torneo.nombre} fue cancelado por la administración.${motivo ? ` Motivo: ${motivo}` : ""}`,
          "TorneoCancelado",
        );
        await auditar(conn, adminId, "CANCELAR_TORNEO", "torneo", id, {
          nombre: torneo.nombre,
          motivo: motivo || "Cancelado por administración",
        });
      });
    } else {
      const t = store.torneos.find((item) => item.id === id);
      if (t) t.estado = "CANCELADO";
      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "CANCELAR_TORNEO",
        entidad_afectada: "torneo",
        entidad_id: id,
        detalles: JSON.stringify({
          nombre: torneo.nombre,
          motivo: motivo || "Cancelado por administración",
        }),
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });
    }

    return {
      id,
      estado: "CANCELADO",
      message: `Torneo "${torneo.nombre}" cancelado y archivado exitosamente para preservar su historial.`,
    };
  }
}

export const torneosService = new TorneosService();
