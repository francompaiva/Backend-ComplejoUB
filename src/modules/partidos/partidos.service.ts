import { AppError } from "../../middlewares/error.middleware.js";
import type { PoolConnection } from "mysql2/promise";
import { isDbConnected, getPool } from "../../config/database.js";
import { store } from "../../config/in-memory-store.js";
import { enTransaccion } from "../../utils/transaccion.js";
import { auditar, jugadoresDeEquipos, notificar } from "../../utils/notificar.js";
import { esRolAdmin } from "../../utils/roles.js";
import {
  diaSemana,
  formatoFecha,
  hoyArgentina,
  inicioTurno,
  validarFecha,
  validarHoraTurno,
  validarId,
} from "../../utils/fechas.js";

const PENDIENTES = ["PROGRAMADO", "REPROGRAMADO"];
const esDeporteDeSets = (deporte: string) => deporte === "Tenis" || deporte === "Padel";

/**
 * El torneo finaliza cuando se disputaron todos sus partidos,
 * y vuelve a estar en curso si alguno queda nuevamente pendiente.
 */
async function actualizarEstadoTorneo(conn: PoolConnection, torneoId: number) {
  const [rows]: any = await conn.query(
    `SELECT t.estado, t.nombre, t.fecha_fin, SUM(p.estado <> 'DISPUTADO') AS pendientes, COUNT(p.id) AS total
     FROM torneo t JOIN partido p ON p.fk_torneo_id = t.id AND p.fk_equipo_visitante_id IS NOT NULL
     WHERE t.id = ? GROUP BY t.id, t.estado, t.nombre, t.fecha_fin`,
    [torneoId],
  );
  if (!rows.length) return;
  const { estado, nombre, pendientes, fecha_fin } = rows[0];
  if (estado === "EN_CURSO" && Number(pendientes) === 0) {
    await conn.query("UPDATE torneo SET estado = 'FINALIZADO' WHERE id = ?", [torneoId]);
    const [equipos]: any = await conn.query(
      "SELECT id, nombre FROM equipo WHERE fk_torneo_id = ? ORDER BY puntos DESC, diferencia_goles DESC, goles_favor DESC, nombre ASC",
      [torneoId],
    );
    await notificar(
      conn,
      await jugadoresDeEquipos(conn, equipos.map((e: any) => e.id)),
      "Torneo Finalizado",
      `Finalizó ${nombre}. Campeón: ${equipos[0]?.nombre ?? "-"}.`,
      "TorneoFinalizado",
    );
  } else if (estado === "FINALIZADO" && Number(pendientes) > 0 && fecha_fin >= hoyArgentina()) {
    await conn.query("UPDATE torneo SET estado = 'EN_CURSO' WHERE id = ?", [torneoId]);
  }
}

export interface TarjetaResultadoDTO {
  jugadorId: number;
  equipoId: number;
  tipo: "AMARILLA" | "ROJA";
  minuto: number;
  motivo?: string;
}

export interface GoleadorResultadoDTO {
  jugadorId: number;
  equipoId: number;
  cantidad: number;
}

export interface CargarResultadoDTO {
  golesLocal: number;
  golesVisitante: number;
  observaciones?: string;
  tarjetas?: TarjetaResultadoDTO[];
  goleadores?: GoleadorResultadoDTO[];
}

export interface AsignarArbitroDTO {
  arbitroId: number;
}

export interface ReprogramarPartidoDTO {
  canchaId?: number;
  fecha: string;
  hora: string;
}

export class PartidosService {
  async getAll(
    torneoId?: number,
    arbitroId?: number,
    fecha?: string,
    numeroFecha?: number,
  ) {
    if (isDbConnected()) {
      const pool = getPool()!;
      let query = `
        SELECT p.*, t.nombre as torneo_nombre, COALESCE(c.nombre, IF(p.fk_equipo_visitante_id IS NULL, 'Fecha Libre', 'Sin cancha asignada')) as cancha_nombre, t.deporte as torneo_deporte,
               el.nombre as equipo_local, ev.nombre as equipo_visitante,
               u.nombre as arbitro_nombre
        FROM partido p
        JOIN torneo t ON p.fk_torneo_id = t.id
        LEFT JOIN cancha c ON p.fk_cancha_id = c.id
        JOIN equipo el ON p.fk_equipo_local_id = el.id
        LEFT JOIN equipo ev ON p.fk_equipo_visitante_id = ev.id
        LEFT JOIN usuario u ON p.fk_arbitro_id = u.id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (torneoId) {
        query += " AND p.fk_torneo_id = ?";
        params.push(torneoId);
      }
      if (arbitroId) {
        query += " AND p.fk_arbitro_id = ?";
        params.push(arbitroId);
      }
      if (fecha) {
        query += " AND p.fecha = ?";
        params.push(fecha);
      }
      if (numeroFecha) {
        query += " AND p.numero_fecha = ?";
        params.push(numeroFecha);
      }
      query += " ORDER BY p.numero_fecha ASC, p.fecha ASC, p.hora ASC";
      const [rows] = await pool.query(query, params);
      return rows;
    } else {
      let list = store.partidos;
      if (torneoId) list = list.filter((p) => p.fk_torneo_id === torneoId);
      if (arbitroId) list = list.filter((p) => p.fk_arbitro_id === arbitroId);
      if (fecha) list = list.filter((p) => p.fecha === fecha);
      if (numeroFecha)
        list = list.filter((p) => p.numero_fecha === numeroFecha);

      return list.map((p) => {
        const t = store.torneos.find((tor) => tor.id === p.fk_torneo_id);
        const c = store.canchas.find((ca) => ca.id === p.fk_cancha_id);
        const el = store.equipos.find((e) => e.id === p.fk_equipo_local_id);
        const ev = p.fk_equipo_visitante_id
          ? store.equipos.find((e) => e.id === p.fk_equipo_visitante_id)
          : null;
        const u = p.fk_arbitro_id
          ? store.usuarios.find((usr) => usr.id === p.fk_arbitro_id)
          : null;

        return {
          ...p,
          torneo_nombre: t?.nombre || "",
          cancha_nombre: c?.nombre || "Cancha",
          equipo_local: el?.nombre || "Local",
          equipo_visitante: ev ? ev.nombre : "Fecha Libre",
          arbitro_nombre: u ? u.nombre : "Sin designar",
        };
      });
    }
  }

  async getById(id: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        `SELECT p.*, t.nombre as torneo_nombre, COALESCE(c.nombre, IF(p.fk_equipo_visitante_id IS NULL, 'Fecha Libre', 'Sin cancha asignada')) as cancha_nombre, t.deporte as torneo_deporte,
               el.nombre as equipo_local, ev.nombre as equipo_visitante,
               u.nombre as arbitro_nombre
        FROM partido p
        JOIN torneo t ON p.fk_torneo_id = t.id
        LEFT JOIN cancha c ON p.fk_cancha_id = c.id
        JOIN equipo el ON p.fk_equipo_local_id = el.id
        LEFT JOIN equipo ev ON p.fk_equipo_visitante_id = ev.id
        LEFT JOIN usuario u ON p.fk_arbitro_id = u.id
        WHERE p.id = ?`,
        [id],
      );
      if (!rows || rows.length === 0)
        throw new AppError("Partido no encontrado", 404);
      const [goleadores]: any = await pool.query(
        "SELECT fk_usuario_id AS jugador_id, fk_equipo_id AS equipo_id, cantidad FROM gol_partido WHERE fk_partido_id = ?",
        [id],
      );
      return { ...rows[0], goleadores };
    } else {
      const p = store.partidos.find((part) => part.id === id);
      if (!p) throw new AppError("Partido no encontrado", 404);
      const t = store.torneos.find((tor) => tor.id === p.fk_torneo_id);
      const c = store.canchas.find((ca) => ca.id === p.fk_cancha_id);
      const el = store.equipos.find((e) => e.id === p.fk_equipo_local_id);
      const ev = p.fk_equipo_visitante_id
        ? store.equipos.find((e) => e.id === p.fk_equipo_visitante_id)
        : null;
      const u = p.fk_arbitro_id
        ? store.usuarios.find((usr) => usr.id === p.fk_arbitro_id)
        : null;
      return {
        ...p,
        torneo_nombre: t?.nombre || "",
        cancha_nombre: c?.nombre || "Cancha",
        equipo_local: el?.nombre || "Local",
        equipo_visitante: ev ? ev.nombre : "Fecha Libre",
        arbitro_nombre: u ? u.nombre : "Sin designar",
      };
    }
  }

  /**
   * RF-10: Registro de resultados por Árbitro o Administrador
   * RF-11: Actualización automática de posiciones (PTS: 3 vic, 1 emp, 0 der; GF, GC, DG)
   * RF-19: Estado pasa a 'DISPUTADO'
   */
  async registrarResultado(
    partidoId: number,
    usuarioId: number,
    usuarioRol: string,
    data: CargarResultadoDTO,
  ) {
    // Nunca confirmar como guardado un acta que solo existe en memoria.
    if (!isDbConnected()) {
      throw new AppError(
        "MySQL no está disponible. El acta no fue guardada.",
        503,
      );
    }

    if (
      !Number.isInteger(data.golesLocal) ||
      !Number.isInteger(data.golesVisitante) ||
      data.golesLocal < 0 ||
      data.golesVisitante < 0 ||
      data.golesLocal > 99 ||
      data.golesVisitante > 99
    ) {
      throw new AppError(
        "Los goles deben ser números enteros entre 0 y 99.",
        400,
      );
    }

    const tarjetas = data.tarjetas ?? [];
    if (!Array.isArray(tarjetas) || tarjetas.length > 50) {
      throw new AppError("La lista de tarjetas es inválida (máximo 50).", 400);
    }
    if (
      data.observaciones !== undefined &&
      (typeof data.observaciones !== "string" ||
        data.observaciones.length > 10000)
    ) {
      throw new AppError("Las observaciones son inválidas.", 400);
    }

    await enTransaccion(async (conexion) => {

      // Bloquear el partido hasta terminar el guardado: evita cierres simultáneos.
      const [rows]: any = await conexion.query(
        "SELECT * FROM partido WHERE id = ? FOR UPDATE",
        [partidoId],
      );
      if (!rows.length) throw new AppError("Partido no encontrado.", 404);
      const partido = rows[0];
      const [torneos]: any = await conexion.query(
        "SELECT deporte, estado, nombre FROM torneo WHERE id = ?",
        [partido.fk_torneo_id],
      );
      const torneo = torneos[0];
      const porSets = esDeporteDeSets(torneo.deporte);

      if (usuarioRol !== "Arbitro" && !esRolAdmin(usuarioRol)) {
        throw new AppError("No tenés permiso para cargar resultados.", 403);
      }
      if (
        usuarioRol === "Arbitro" &&
        Number(partido.fk_arbitro_id) !== usuarioId
      ) {
        throw new AppError("Este encuentro no está asignado a tu cuenta.", 403);
      }
      if (torneo.estado === "CANCELADO") {
        throw new AppError("El torneo fue cancelado: no admite resultados.", 409);
      }
      if (usuarioRol === "Arbitro" && !PENDIENTES.includes(partido.estado)) {
        throw new AppError(
          "El partido ya está cerrado o no está programado.",
          409,
        );
      }
      if (partido.fk_equipo_visitante_id === null) {
        throw new AppError(
          "No podés registrar un resultado en una fecha libre.",
          400,
        );
      }
      if (partido.estado === "SUSPENDIDO") {
        throw new AppError(
          "El partido está suspendido. Debe reprogramarse antes de cargar el resultado.",
          409,
        );
      }
      if (inicioTurno(partido.fecha, partido.hora) + 60 * 60 * 1000 > Date.now()) {
        throw new AppError(
          "El partido todavía no terminó. El resultado se carga una hora después de su inicio.",
          409,
        );
      }
      if (porSets) {
        const [mayor, menor] = [data.golesLocal, data.golesVisitante].sort((a, b) => b - a);
        if (mayor !== 2 || menor > 1) {
          throw new AppError(
            "En tenis y pádel se juega al mejor de 3 sets y no hay empates: el resultado debe ser 2-0 o 2-1.",
            400,
          );
        }
      }
      if (!PENDIENTES.includes(partido.estado) && tarjetas.length > 0) {
        throw new AppError(
          "Las tarjetas de un partido cerrado requieren una corrección administrativa específica.",
          409,
        );
      }

      const equiposValidos = [
        Number(partido.fk_equipo_local_id),
        Number(partido.fk_equipo_visitante_id),
      ];

      for (const tarjeta of tarjetas) {
        if (
          !tarjeta ||
          !Number.isInteger(tarjeta.jugadorId) ||
          !Number.isInteger(tarjeta.equipoId) ||
          !equiposValidos.includes(tarjeta.equipoId) ||
          !["AMARILLA", "ROJA"].includes(tarjeta.tipo) ||
          !Number.isInteger(tarjeta.minuto) ||
          tarjeta.minuto < 1 ||
          tarjeta.minuto > 90 ||
          (tarjeta.motivo !== undefined &&
            (typeof tarjeta.motivo !== "string" || tarjeta.motivo.length > 300))
        ) {
          throw new AppError("Una de las tarjetas tiene datos inválidos.", 400);
        }

        // El ID del jugador debe pertenecer al plantel aceptado del equipo indicado.
        const [jugadores]: any = await conexion.query(
          `SELECT 1 FROM equipo_jugador
           WHERE fk_equipo_id = ? AND fk_usuario_id = ? AND estado_invitacion = 'ACEPTADA'
           LIMIT 1`,
          [tarjeta.equipoId, tarjeta.jugadorId],
        );
        if (!jugadores.length) {
          throw new AppError(
            "Una tarjeta refiere a un jugador que no integra ese equipo.",
            400,
          );
        }
      }

      // Un jugador recibe como máximo dos amarillas y una roja por partido.
      const porJugador = new Map<number, { amarillas: number; rojas: number }>();
      for (const t of tarjetas) {
        const c = porJugador.get(t.jugadorId) ?? { amarillas: 0, rojas: 0 };
        if (t.tipo === "ROJA") c.rojas++;
        else c.amarillas++;
        porJugador.set(t.jugadorId, c);
        if (c.amarillas > 2 || c.rojas > 1) {
          throw new AppError(
            "Un jugador puede recibir hasta dos amarillas y una roja por partido.",
            400,
          );
        }
      }

      const [nombresEquipos]: any = await conexion.query(
        "SELECT id, nombre FROM equipo WHERE id IN (?)",
        [equiposValidos],
      );
      const nombreEquipo = (id: number): string =>
        nombresEquipos.find((e: any) => Number(e.id) === id)?.nombre ?? "";

      const goleadores = data.goleadores;
      if (goleadores !== undefined) {
        if (!Array.isArray(goleadores) || goleadores.length > 60) {
          throw new AppError("La lista de goleadores es inválida.", 400);
        }
        if (porSets && goleadores.length > 0) {
          throw new AppError("Los partidos por sets no registran goleadores.", 400);
        }
        const totales = new Map<number, number>();
        const vistos = new Set<number>();
        for (const g of goleadores) {
          if (
            !g ||
            !Number.isInteger(g.jugadorId) ||
            !equiposValidos.includes(g.equipoId) ||
            !Number.isInteger(g.cantidad) ||
            g.cantidad < 1 ||
            g.cantidad > 99 ||
            vistos.has(g.jugadorId)
          ) {
            throw new AppError("Uno de los goleadores tiene datos inválidos.", 400);
          }
          vistos.add(g.jugadorId);
          const [jug]: any = await conexion.query(
            `SELECT 1 FROM equipo_jugador
             WHERE fk_equipo_id = ? AND fk_usuario_id = ? AND estado_invitacion = 'ACEPTADA' LIMIT 1`,
            [g.equipoId, g.jugadorId],
          );
          if (!jug.length) {
            throw new AppError("Un goleador no integra el equipo indicado.", 400);
          }
          totales.set(g.equipoId, (totales.get(g.equipoId) ?? 0) + g.cantidad);
        }
        // Puede haber menos goleadores que goles (por ejemplo, goles en contra), pero nunca más.
        if (
          (totales.get(equiposValidos[0]) ?? 0) > data.golesLocal ||
          (totales.get(equiposValidos[1]) ?? 0) > data.golesVisitante
        ) {
          throw new AppError("Los goles asignados a jugadores superan el marcador.", 400);
        }
      }

      await conexion.query(
        `UPDATE partido SET goles_local = ?, goles_visitante = ?,
            observaciones = ?, estado = 'DISPUTADO' WHERE id = ?`,
        [
          data.golesLocal,
          data.golesVisitante,
          data.observaciones === undefined
            ? partido.observaciones
            : data.observaciones.trim() || null,
          partidoId,
        ],
      );

      if (goleadores !== undefined) {
        await conexion.query("DELETE FROM gol_partido WHERE fk_partido_id = ?", [partidoId]);
        if (goleadores.length > 0) {
          await conexion.query(
            "INSERT INTO gol_partido (fk_partido_id, fk_equipo_id, fk_usuario_id, cantidad) VALUES ?",
            [goleadores.map((g) => [partidoId, g.equipoId, g.jugadorId, g.cantidad])],
          );
        }
      } else {
        // Al corregir un marcador se descartan los goleadores que ya no son compatibles con él.
        await conexion.query(
          `DELETE FROM gol_partido WHERE fk_partido_id = ? AND fk_equipo_id IN (
             SELECT fk_equipo_id FROM (
               SELECT fk_equipo_id, SUM(cantidad) AS total FROM gol_partido WHERE fk_partido_id = ? GROUP BY fk_equipo_id
             ) g WHERE g.total > IF(g.fk_equipo_id = ?, ?, ?))`,
          [partidoId, partidoId, partido.fk_equipo_local_id, data.golesLocal, data.golesVisitante],
        );
      }

      // Una fila por tarjeta, asociada al jugador, partido y árbitro que firma el acta.
      // Las suspensiones por inasistencia no se modifican ni se recalculan aquí.
      for (const tarjeta of tarjetas) {
        const tipoSancion =
          tarjeta.tipo === "AMARILLA" ? "Tarjeta Amarilla" : "Tarjeta Roja";
        const descripcion = [
          `Minuto ${tarjeta.minuto}`,
          `Equipo ${nombreEquipo(tarjeta.equipoId)}`,
          tarjeta.tipo === "ROJA" && tarjeta.motivo?.trim()
            ? `Motivo: ${tarjeta.motivo.trim()}`
            : "",
        ]
          .filter(Boolean)
          .join(" | ");

        await conexion.query(
          `INSERT INTO sancion
           (fk_usuario_id, fk_partido_id, tipo_sancion, descripcion, fecha_sancion, fk_creado_por_id)
           VALUES (?, ?, ?, ?, NOW(), ?)`,
          [tarjeta.jugadorId, partidoId, tipoSancion, descripcion, usuarioId],
        );
        await notificar(
          conexion,
          [tarjeta.jugadorId],
          tipoSancion,
          `Recibiste una ${tipoSancion.toLowerCase()} en el partido de ${torneo.nombre} del ${formatoFecha(partido.fecha)} (minuto ${tarjeta.minuto}).`,
          "Sancion",
        );
      }

      // Se recalcula en LA MISMA conexión/transacción que el resultado y las tarjetas.
      // Evita confirmar el acta si falla el recálculo de posiciones.
      await this.recalcularPosicionesDirecto(
        Number(partido.fk_torneo_id),
        conexion,
      );

      await actualizarEstadoTorneo(conexion, Number(partido.fk_torneo_id));

      if (PENDIENTES.includes(partido.estado)) {
        await notificar(
          conexion,
          await jugadoresDeEquipos(conexion, equiposValidos),
          "Resultado Cargado",
          `${torneo.nombre}: ${nombreEquipo(equiposValidos[0])} ${data.golesLocal} - ${data.golesVisitante} ${nombreEquipo(equiposValidos[1])}.`,
          "TorneoResultado",
        );
      }

      await conexion.query(
        `INSERT INTO audit_log
         (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles)
         VALUES (?, 'CARGAR_RESULTADO', 'partido', ?, ?)`,
        [
          usuarioId,
          partidoId,
          JSON.stringify({
            golesLocal: data.golesLocal,
            golesVisitante: data.golesVisitante,
            torneoId: Number(partido.fk_torneo_id),
            tarjetasRegistradas: tarjetas.length,
          }),
        ],
      );

    });

    return this.getById(partidoId);
  }

  private async exigirArbitroLibre(
    conn: PoolConnection,
    arbitroId: number,
    partidoId: number,
    fecha: string,
    hora: string,
  ) {
    const [choque]: any = await conn.query(
      `SELECT id FROM partido WHERE fk_arbitro_id = ? AND fecha = ? AND hora = ? AND id <> ?
         AND estado IN ('PROGRAMADO', 'REPROGRAMADO') LIMIT 1`,
      [arbitroId, fecha, hora, partidoId],
    );
    if (choque.length > 0) {
      throw new AppError("El árbitro ya tiene otro partido asignado en ese día y horario", 409);
    }
  }

  /**
   * RF-17: Asignación de árbitro a los encuentros
   */
  async asignarArbitro(partidoId: number, arbitroId: number, adminId: number) {
    if (isDbConnected()) {
      await enTransaccion(async (conn) => {
        const [uRows]: any = await conn.query(
          "SELECT id, rol, nombre, estado_cuenta FROM usuario WHERE id = ? FOR UPDATE",
          [validarId(arbitroId, "árbitro")],
        );
        if (!uRows.length || uRows[0].rol !== "Arbitro" || uRows[0].estado_cuenta === "Inactiva") {
          throw new AppError(
            "El usuario seleccionado no es un árbitro activo",
            400,
          );
        }
        const [pRows]: any = await conn.query(
          `SELECT p.*, t.nombre AS torneo_nombre, t.estado AS torneo_estado
           FROM partido p JOIN torneo t ON t.id = p.fk_torneo_id WHERE p.id = ? FOR UPDATE`,
          [partidoId],
        );
        if (!pRows.length) throw new AppError("Partido no encontrado", 404);
        const partido = pRows[0];
        if (partido.fk_equipo_visitante_id === null) {
          throw new AppError("Una fecha libre no lleva árbitro", 400);
        }
        if (partido.estado === "DISPUTADO" || partido.torneo_estado === "CANCELADO") {
          throw new AppError("No se puede asignar árbitro a un partido cerrado", 409);
        }
        await this.exigirArbitroLibre(conn, arbitroId, partidoId, partido.fecha, partido.hora);

        await conn.query("UPDATE partido SET fk_arbitro_id = ? WHERE id = ?", [
          arbitroId,
          partidoId,
        ]);

        // Notificar al árbitro (RF-23)
        await notificar(
          conn,
          [arbitroId],
          "Designación Arbitral",
          `Fuiste designado para dirigir un partido de ${partido.torneo_nombre} el ${formatoFecha(partido.fecha)} a las ${partido.hora.slice(0, 5)} hs.`,
          "DesignacionArbitral",
        );
        await auditar(conn, adminId, "ASIGNAR_ARBITRO", "partido", partidoId, { arbitroId });
      });

      return this.getById(partidoId);
    } else {
      const arbitro = store.usuarios.find(
        (u) => u.id === arbitroId && u.rol === "Arbitro",
      );
      if (!arbitro)
        throw new AppError("El usuario seleccionado no es árbitro", 400);

      const part = store.partidos.find((p) => p.id === partidoId);
      if (!part) throw new AppError("Partido no encontrado", 404);
      part.fk_arbitro_id = arbitroId;

      store.notificaciones.push({
        id: store.notificaciones.length + 1,
        fk_usuario_id: arbitroId,
        titulo: "Designación Arbitral",
        mensaje: "Has sido asignado para dirigir un encuentro deportivo.",
        tipo: "DesignacionArbitral",
        leida: false,
        created_at: new Date().toISOString(),
      });

      return this.getById(partidoId);
    }
  }

  /**
   * RF-19: Estados de partidos (PROGRAMADO, DISPUTADO, SUSPENDIDO, REPROGRAMADO)
   */
  async cambiarEstado(
    partidoId: number,
    nuevoEstado: "PROGRAMADO" | "DISPUTADO" | "SUSPENDIDO" | "REPROGRAMADO",
    adminId: number,
  ) {
    // DISPUTADO se alcanza cargando el resultado y REPROGRAMADO al asignar una nueva fecha.
    if (nuevoEstado !== "SUSPENDIDO" && nuevoEstado !== "PROGRAMADO") {
      throw new AppError(
        "El estado indicado no es válido: usá la carga de resultado o la reprogramación",
        400,
      );
    }
    if (isDbConnected()) {
      await enTransaccion(async (conn) => {
        const previo: any = await this.getById(partidoId);
        // Mismo orden de bloqueo que las reservas: primero la cancha.
        if (previo.fk_cancha_id) {
          await conn.query("SELECT id FROM cancha WHERE id = ? FOR UPDATE", [previo.fk_cancha_id]);
        }
        const [rows]: any = await conn.query("SELECT * FROM partido WHERE id = ? FOR UPDATE", [partidoId]);
        const partido = rows[0];
        if (!partido) throw new AppError("Partido no encontrado", 404);
        if (partido.fk_equipo_visitante_id === null) {
          throw new AppError("Una fecha libre no cambia de estado", 400);
        }
        if (nuevoEstado === "SUSPENDIDO") {
          if (!PENDIENTES.includes(partido.estado)) {
            throw new AppError("Solo se puede suspender un partido pendiente", 409);
          }
        } else {
          if (partido.estado !== "SUSPENDIDO") {
            throw new AppError("Solo se puede reactivar un partido suspendido", 409);
          }
          if (!partido.fk_cancha_id || inicioTurno(partido.fecha, partido.hora) <= Date.now()) {
            throw new AppError("El horario original ya pasó o no tiene cancha: reprogramá el partido", 409);
          }
          const [reservas]: any = await conn.query(
            "SELECT id FROM reserva WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = 'CONFIRMADA' LIMIT 1",
            [partido.fk_cancha_id, partido.fecha, partido.hora],
          );
          if (reservas.length > 0) {
            throw new AppError("El turno original ya fue reservado por un cliente: reprogramá el partido", 409);
          }
          if (partido.fk_arbitro_id) {
            await this.exigirArbitroLibre(conn, partido.fk_arbitro_id, partidoId, partido.fecha, partido.hora);
          }
        }
        await conn.query("UPDATE partido SET estado = ? WHERE id = ?", [nuevoEstado, partidoId]);
        const jugadores = await jugadoresDeEquipos(conn, [
          partido.fk_equipo_local_id,
          partido.fk_equipo_visitante_id,
        ]);
        await notificar(
          conn,
          [...jugadores, partido.fk_arbitro_id],
          nuevoEstado === "SUSPENDIDO" ? "Partido Suspendido" : "Partido Reactivado",
          `${previo.torneo_nombre}: ${previo.equipo_local} vs ${previo.equipo_visitante}, ${formatoFecha(partido.fecha)} a las ${partido.hora.slice(0, 5)} hs.`,
          "TorneoPartido",
        );
        await auditar(conn, adminId, "CAMBIAR_ESTADO_PARTIDO", "partido", partidoId, { nuevoEstado });
      });
      return this.getById(partidoId);
    } else {
      const p = store.partidos.find((part) => part.id === partidoId);
      if (!p) throw new AppError("Partido no encontrado", 404);
      p.estado = nuevoEstado;
      return this.getById(partidoId);
    }
  }

  async reprogramarPartido(
    partidoId: number,
    adminId: number,
    data: ReprogramarPartidoDTO,
  ) {
    const { canchaId, fecha, hora } = data;
    const fechaClean = validarFecha(fecha);
    const horaNorm = validarHoraTurno(hora);
    const horaPrefix = horaNorm.slice(0, 5);
    if (inicioTurno(fechaClean, horaNorm) <= Date.now()) {
      throw new AppError("No se puede programar un partido en un horario que ya pasó", 400);
    }
    // Validación de día: Torneos de fin de semana deben disputarse Sábado o Domingo
    const dayOfWeek = diaSemana(fechaClean); // 0: Domingo, 6: Sábado
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      throw new AppError(
        "Los partidos de torneos de fin de semana deben programarse un día sábado o domingo",
        400,
      );
    }
    const partido = await this.getById(partidoId);
    if (partido.fk_equipo_visitante_id === null) {
      throw new AppError("No se puede reprogramar una Fecha Libre", 400);
    }
    if (partido.estado === "DISPUTADO") {
      throw new AppError(
        "No se puede reprogramar un partido que ya fue disputado",
        409,
      );
    }
    const targetCanchaId = canchaId ?? partido.fk_cancha_id;
    if (!targetCanchaId) {
      throw new AppError("Debe especificar una cancha válida", 400);
    }
    const normalizeSport = (s: string) =>
      s
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();
    if (isDbConnected()) {
      try {
        await enTransaccion(async (conn) => {
        // 1. Bloquear la cancha para serializar reservas y reprogramaciones simultáneas
        const [canchaRows]: any = await conn.query(
          "SELECT id, nombre, deporte, activa, eliminada FROM cancha WHERE id = ? FOR UPDATE",
          [targetCanchaId],
        );
        if (!canchaRows || canchaRows.length === 0) {
          throw new AppError("La cancha especificada no existe", 404);
        }
        const cancha = canchaRows[0];
        if (!cancha.activa || cancha.eliminada) {
          throw new AppError(
            `La cancha "${cancha.nombre}" está en mantenimiento y no admite partidos`,
            400,
          );
        }
        const [torneoRows]: any = await conn.query(
          "SELECT id, deporte, nombre, estado, DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio FROM torneo WHERE id = ?",
          [partido.fk_torneo_id],
        );
        if (torneoRows && torneoRows.length > 0) {
          const torneoDeporte = torneoRows[0].deporte;
          if (torneoRows[0].estado === "CANCELADO") {
            throw new AppError("El torneo fue cancelado", 409);
          }

          const inicioTorneo = torneoRows[0].fecha_inicio as string | null;

          if (inicioTorneo && fechaClean < inicioTorneo) {
            throw new AppError(
              `No se puede programar un partido antes del inicio del torneo (${inicioTorneo})`,
              400,
            );
          }

          if (
            normalizeSport(cancha.deporte) !== normalizeSport(torneoDeporte)
          ) {
            throw new AppError(
              `La cancha asignada (${cancha.nombre} - ${cancha.deporte}) no corresponde al deporte del torneo (${torneoDeporte})`,
              400,
            );
          }
        }
        // 2. Validar choque contra cualquier otro partido (UNIQUE cubre todos los estados)
        const [partidoConflict]: any = await conn.query(
          "SELECT id FROM partido WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND id <> ? LIMIT 1",
          [targetCanchaId, fechaClean, horaNorm, partidoId],
        );
        if (partidoConflict && partidoConflict.length > 0) {
          throw new AppError(
            "La cancha seleccionada ya se encuentra ocupada por otro encuentro en ese día y horario",
            409,
          );
        }
        // 3. Validar choque contra reservas confirmadas de clientes
        const [reservaConflict]: any = await conn.query(
          "SELECT id FROM reserva WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = 'CONFIRMADA' LIMIT 1",
          [targetCanchaId, fechaClean, horaNorm],
        );
        if (reservaConflict && reservaConflict.length > 0) {
          throw new AppError(
            "La cancha seleccionada ya tiene una reserva de cliente confirmada en ese día y horario",
            409,
          );
        }
        if (partido.fk_arbitro_id) {
          await this.exigirArbitroLibre(conn, partido.fk_arbitro_id, partidoId, fechaClean, horaNorm);
        }
        // Un equipo no puede tener dos partidos al mismo tiempo.
        const equipos = [partido.fk_equipo_local_id, partido.fk_equipo_visitante_id];
        const [equipoOcupado]: any = await conn.query(
          `SELECT id FROM partido WHERE fecha = ? AND hora = ? AND id <> ? AND estado IN ('PROGRAMADO', 'REPROGRAMADO')
             AND (fk_equipo_local_id IN (?) OR fk_equipo_visitante_id IN (?)) AND fk_equipo_visitante_id IS NOT NULL LIMIT 1`,
          [fechaClean, horaNorm, partidoId, equipos, equipos],
        );
        if (equipoOcupado.length > 0) {
          throw new AppError("Uno de los equipos ya juega otro partido en ese día y horario", 409);
        }
        const [actual]: any = await conn.query(
          "SELECT estado FROM partido WHERE id = ? FOR UPDATE",
          [partidoId],
        );
        if (actual[0]?.estado === "DISPUTADO") {
          throw new AppError("No se puede reprogramar un partido que ya fue disputado", 409);
        }
        await conn.query(
          "UPDATE partido SET fk_cancha_id = ?, fecha = ?, hora = ?, estado = 'REPROGRAMADO' WHERE id = ?",
          [targetCanchaId, fechaClean, horaNorm, partidoId],
        );
        await conn.query(
          "UPDATE torneo SET fecha_fin = GREATEST(COALESCE(fecha_fin, ?), ?) WHERE id = ?",
          [fechaClean, fechaClean, partido.fk_torneo_id],
        );
        await notificar(
          conn,
          [...(await jugadoresDeEquipos(conn, equipos)), partido.fk_arbitro_id],
          "Partido Reprogramado",
          `${partido.torneo_nombre}: ${partido.equipo_local} vs ${partido.equipo_visitante} se jugará el ${formatoFecha(fechaClean)} a las ${horaPrefix} hs en ${cancha.nombre}.`,
          "TorneoPartido",
        );
        await conn.query(
          'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "REPROGRAMAR_PARTIDO", "partido", ?, ?)',
          [
            adminId,
            partidoId,
            JSON.stringify({
              fecha: fechaClean,
              hora: horaNorm,
              canchaId: targetCanchaId,
            }),
          ],
        );
        });
        return this.getById(partidoId);
      } catch (err: any) {
        if (err?.code === "ER_DUP_ENTRY") {
          throw new AppError(
            "Ese turno de cancha, fecha y hora ya está ocupado por otro partido",
            409,
          );
        }
        throw err;
      }
    } else {
      const p = store.partidos.find((part) => part.id === partidoId);
      if (!p) throw new AppError("Partido no encontrado", 404);
      const cancha = store.canchas.find((ca) => ca.id === targetCanchaId);
      if (!cancha) throw new AppError("La cancha especificada no existe", 404);
      if (!cancha.activa) {
        throw new AppError(
          `La cancha "${cancha.nombre}" está en mantenimiento y no admite partidos`,
          400,
        );
      }
      const torneo = store.torneos.find((t) => t.id === p.fk_torneo_id);

      if (torneo?.fecha_inicio && fechaClean < torneo.fecha_inicio) {
        throw new AppError(
          `No se puede programar un partido antes del inicio del torneo (${torneo.fecha_inicio})`,
          400,
        );
      }

      if (
        torneo &&
        normalizeSport(cancha.deporte) !== normalizeSport(torneo.deporte)
      ) {
        throw new AppError(
          `La cancha asignada (${cancha.nombre} - ${cancha.deporte}) no corresponde al deporte del certamen (${torneo.deporte})`,
          400,
        );
      }
      const partidoConflict = store.partidos.find(
        (other) =>
          other.id !== partidoId &&
          other.fk_cancha_id === targetCanchaId &&
          other.fecha === fechaClean &&
          other.hora.slice(0, 5) === horaPrefix,
      );
      if (partidoConflict) {
        throw new AppError(
          "La cancha seleccionada ya se encuentra ocupada por otro encuentro en ese día y horario",
          409,
        );
      }
      const reservaConflict = store.reservas.find(
        (r) =>
          r.fk_cancha_id === targetCanchaId &&
          r.fecha === fechaClean &&
          r.hora.slice(0, 5) === horaPrefix &&
          r.estado === "CONFIRMADA",
      );
      if (reservaConflict) {
        throw new AppError(
          "La cancha seleccionada ya tiene una reserva de cliente confirmada en ese día y horario",
          409,
        );
      }
      p.fecha = fechaClean;
      p.hora = horaNorm;
      p.fk_cancha_id = targetCanchaId;
      p.estado = "REPROGRAMADO";
      return this.getById(partidoId);
    }
  }

  private recalcularPosicionesEnMemoria(torneoId: number) {
    const equiposDelTorneo = store.equipos.filter(
      (e) => e.fk_torneo_id === torneoId,
    );
    for (const eq of equiposDelTorneo) {
      eq.puntos = 0;
      eq.partidos_jugados = 0;
      eq.partidos_ganados = 0;
      eq.partidos_empatados = 0;
      eq.partidos_perdidos = 0;
      eq.goles_favor = 0;
      eq.goles_contra = 0;
      eq.diferencia_goles = 0;
    }

    const partidosDisputados = store.partidos.filter(
      (p) =>
        p.fk_torneo_id === torneoId &&
        p.estado === "DISPUTADO" &&
        p.fk_equipo_visitante_id !== null &&
        p.goles_local !== null &&
        p.goles_visitante !== null,
    );

    for (const p of partidosDisputados) {
      const eqLoc = equiposDelTorneo.find((e) => e.id === p.fk_equipo_local_id);
      const eqVis = equiposDelTorneo.find(
        (e) => e.id === p.fk_equipo_visitante_id,
      );
      if (!eqLoc || !eqVis) continue;

      const gl = p.goles_local!;
      const gv = p.goles_visitante!;

      eqLoc.partidos_jugados += 1;
      eqVis.partidos_jugados += 1;
      eqLoc.goles_favor += gl;
      eqLoc.goles_contra += gv;
      eqVis.goles_favor += gv;
      eqVis.goles_contra += gl;

      if (gl > gv) {
        eqLoc.partidos_ganados += 1;
        eqLoc.puntos += 3;
        eqVis.partidos_perdidos += 1;
      } else if (gl === gv) {
        eqLoc.partidos_empatados += 1;
        eqLoc.puntos += 1;
        eqVis.partidos_empatados += 1;
        eqVis.puntos += 1;
      } else {
        eqVis.partidos_ganados += 1;
        eqVis.puntos += 3;
        eqLoc.partidos_perdidos += 1;
      }

      eqLoc.diferencia_goles = eqLoc.goles_favor - eqLoc.goles_contra;
      eqVis.diferencia_goles = eqVis.goles_favor - eqVis.goles_contra;
    }
  }

  /**
   * Recálculo directo en MySQL como fallback resiliente cuando el SP
   * sp_actualizar_tabla_posiciones no está instalado en la base de datos.
   */
  async recalcularPosicionesDirecto(
    torneoId: number,
    conexion?: PoolConnection,
  ) {
    if (!isDbConnected()) {
      this.recalcularPosicionesEnMemoria(torneoId);
      return;
    }
    const db = conexion ?? getPool()!;
    try {
      await db.query(
        `UPDATE equipo
         SET puntos = 0, partidos_jugados = 0, partidos_ganados = 0, partidos_empatados = 0,
             partidos_perdidos = 0, goles_favor = 0, goles_contra = 0, diferencia_goles = 0
         WHERE fk_torneo_id = ?`,
        [torneoId],
      );

      await db.query(
        `UPDATE equipo e
         JOIN (
           SELECT 
             fk_equipo_local_id AS equipo_id,
             COUNT(*) AS pj,
             SUM(CASE WHEN goles_local > goles_visitante THEN 1 ELSE 0 END) AS pg,
             SUM(CASE WHEN goles_local = goles_visitante THEN 1 ELSE 0 END) AS pe,
             SUM(CASE WHEN goles_local < goles_visitante THEN 1 ELSE 0 END) AS pp,
             SUM(COALESCE(goles_local, 0)) AS gf,
             SUM(COALESCE(goles_visitante, 0)) AS gc,
             SUM(CASE 
               WHEN goles_local > goles_visitante THEN 3 
               WHEN goles_local = goles_visitante THEN 1 
               ELSE 0 
             END) AS pts
           FROM partido
           WHERE fk_torneo_id = ? 
             AND estado = 'DISPUTADO' 
             AND fk_equipo_visitante_id IS NOT NULL
           GROUP BY fk_equipo_local_id
         ) loc ON e.id = loc.equipo_id
         SET 
           e.partidos_jugados = e.partidos_jugados + loc.pj,
           e.partidos_ganados = e.partidos_ganados + loc.pg,
           e.partidos_empatados = e.partidos_empatados + loc.pe,
           e.partidos_perdidos = e.partidos_perdidos + loc.pp,
           e.goles_favor = e.goles_favor + loc.gf,
           e.goles_contra = e.goles_contra + loc.gc,
           e.puntos = e.puntos + loc.pts`,
        [torneoId],
      );

      await db.query(
        `UPDATE equipo e
         JOIN (
           SELECT 
             fk_equipo_visitante_id AS equipo_id,
             COUNT(*) AS pj,
             SUM(CASE WHEN goles_visitante > goles_local THEN 1 ELSE 0 END) AS pg,
             SUM(CASE WHEN goles_visitante = goles_local THEN 1 ELSE 0 END) AS pe,
             SUM(CASE WHEN goles_visitante < goles_local THEN 1 ELSE 0 END) AS pp,
             SUM(COALESCE(goles_visitante, 0)) AS gf,
             SUM(COALESCE(goles_local, 0)) AS gc,
             SUM(CASE 
               WHEN goles_visitante > goles_local THEN 3 
               WHEN goles_visitante = goles_local THEN 1 
               ELSE 0 
             END) AS pts
           FROM partido
           WHERE fk_torneo_id = ? 
             AND estado = 'DISPUTADO' 
             AND fk_equipo_visitante_id IS NOT NULL
           GROUP BY fk_equipo_visitante_id
         ) vis ON e.id = vis.equipo_id
         SET 
           e.partidos_jugados = e.partidos_jugados + vis.pj,
           e.partidos_ganados = e.partidos_ganados + vis.pg,
           e.partidos_empatados = e.partidos_empatados + vis.pe,
           e.partidos_perdidos = e.partidos_perdidos + vis.pp,
           e.goles_favor = e.goles_favor + vis.gf,
           e.goles_contra = e.goles_contra + vis.gc,
           e.puntos = e.puntos + vis.pts`,
        [torneoId],
      );

      await db.query(
        `UPDATE equipo
         SET diferencia_goles = goles_favor - goles_contra,
             puntos = puntos - puntos_penalizacion
         WHERE fk_torneo_id = ?`,
        [torneoId],
      );
    } catch (directErr: any) {
      console.error(
        "[partidosService] Fallo crítico al recalcular posiciones directamente en SQL:",
        directErr.message,
      );
      throw directErr;
    }
  }
}

export const partidosService = new PartidosService();
