import { AppError } from "../../middlewares/error.middleware.js";
import { isDbConnected, getPool } from "../../config/database.js";
import { store, ReservaModel } from "../../config/in-memory-store.js";
import { canchasService } from "../canchas/canchas.service.js";
import {
  DIAS_SUSPENSION_INASISTENCIA,
  HORAS_ANTICIPACION_CANCELACION_REINTEGRO,
  MAX_DIAS_ANTICIPACION_RESERVA,
  MAX_INASISTENCIAS_PERMITIDAS,
  MAX_RESERVAS_POR_DIA,
  MINUTOS_PRIORIDAD_LISTA_ESPERA,
  PORCENTAJE_SENA_RESERVA,
} from "../../config/constants.js";
import { enTransaccion } from "../../utils/transaccion.js";
import { auditar, notificar } from "../../utils/notificar.js";
import { esRolAdmin } from "../../utils/roles.js";
import {
  formatoFecha,
  hoyArgentina,
  inicioTurno,
  sumarDias,
  validarFecha,
  validarHoraTurno,
  validarId,
} from "../../utils/fechas.js";

export interface CreateReservaDTO {
  canchaId: number;
  fecha: string; // YYYY-MM-DD
  hora: string; // HH:00:00 o HH:00
}

/**
 * Cálculo centralizado en backend de las condiciones y términos de cancelación de reservas (>24hs).
 */
export function computeCancelTerms(reserva: any) {
  const dateStr =
    reserva.fecha instanceof Date
      ? reserva.fecha.toISOString().split("T")[0]
      : String(reserva.fecha).split("T")[0];
  const horaStr = reserva.hora
    ? reserva.hora.length === 5
      ? `${reserva.hora}:00`
      : String(reserva.hora)
    : "00:00:00";
  const cleanTime = horaStr.length === 5 ? `${horaStr}:00` : horaStr;
  // Complejo UB opera en zona horaria de Argentina (UTC-3).
  // Se evalúa con offset explícito para sincronía entre servidores cloud (UTC) y clientes.
  const reservaDateTime = new Date(`${dateStr}T${cleanTime}-03:00`);
  const now = new Date();
  const diffHours =
    (reservaDateTime.getTime() - now.getTime()) / (1000 * 60 * 60);

  const aplicaDevolucion =
    reserva.estado === "CANCELADA"
      ? Boolean(reserva.devolucion_sena)
      : diffHours > HORAS_ANTICIPACION_CANCELACION_REINTEGRO;

  return {
    diffHours,
    horasAnticipacion: Math.round(diffHours),
    aplicaDevolucion,
  };
}

/**
 * ConcurrencyMutex: Serializador asíncrono para prevenir condiciones de carrera
 * en reservas concurrentes sobre la misma cancha/horario.
 */
class ConcurrencyMutex {
  private queues: Map<string, Promise<void>> = new Map();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const current = this.queues.get(key) || Promise.resolve();
    let releaseLock!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.queues.set(key, next);

    try {
      await current;
      return await fn();
    } finally {
      releaseLock();
      if (this.queues.get(key) === next) {
        this.queues.delete(key);
      }
    }
  }
}

export const reservationMutex = new ConcurrencyMutex();

/**
 * RF-24: avisa al primero de la lista de espera y le otorga prioridad temporal sobre el turno liberado.
 */
export async function avisarListaEspera(
  db: any,
  turno: { canchaId: number; canchaNombre: string; fecha: string; hora: string },
) {
  if (inicioTurno(turno.fecha, turno.hora) <= Date.now()) return;
  const [rows]: any = await db.query(
    `SELECT l.id, l.fk_usuario_id FROM lista_espera l
     JOIN usuario u ON u.id = l.fk_usuario_id
     WHERE l.fk_cancha_id = ? AND l.fecha = ? AND l.hora = ? AND l.estado = 'PENDIENTE'
       AND NOT (u.estado_cuenta = 'Suspendida' AND u.suspension_hasta > NOW())
     ORDER BY l.created_at ASC, l.id ASC LIMIT 1`,
    [turno.canchaId, turno.fecha, turno.hora],
  );
  if (!rows.length) return;
  await db.query(
    "UPDATE lista_espera SET estado = 'NOTIFICADO', notificado_at = NOW() WHERE id = ?",
    [rows[0].id],
  );
  await notificar(
    db,
    [rows[0].fk_usuario_id],
    "¡Turno Liberado en Lista de Espera!",
    `Se liberó el turno en ${turno.canchaNombre} del ${formatoFecha(turno.fecha)} a las ${turno.hora.slice(0, 5)} hs. Tenés ${MINUTOS_PRIORIDAD_LISTA_ESPERA} minutos de prioridad para reservarlo desde Mis Reservas.`,
    "ListaEsperaDisponible",
  );
}

export class ReservasService {
  /**
   * RF-03: Reserva de turnos de una hora con seña del 30%
   * RF-05: Verificación de suspensión por inasistencias
   * RF-06: Verificación de disponibilidad y torneos de fin de semana
   * BUG-004: Control de concurrencia y transaccionalidad con bloqueo pesimista
   */
  async createReserva(userId: number, data: CreateReservaDTO) {
    const canchaId = validarId(data.canchaId, "cancha");
    const cleanDateStr = validarFecha(data.fecha);
    const cleanTimeStr = validarHoraTurno(data.hora);

    // Validar que la fecha y hora seleccionada no pertenezca al pasado
    // Se utiliza la zona horaria oficial del Complejo Deportivo UB (Argentina: UTC-3)
    if (inicioTurno(cleanDateStr, cleanTimeStr) <= Date.now()) {
      throw new AppError(
        "No es posible reservar un turno para una fecha u horario que ya ha transcurrido",
        400,
      );
    }
    if (cleanDateStr > sumarDias(hoyArgentina(), MAX_DIAS_ANTICIPACION_RESERVA)) {
      throw new AppError(
        `Solo se puede reservar con hasta ${MAX_DIAS_ANTICIPACION_RESERVA} días de anticipación`,
        400,
      );
    }

    // Control de concurrencia a nivel de cancha para serializar solicitudes simultáneas
    return reservationMutex.runExclusive(`cancha-${canchaId}`, async () => {
      if (isDbConnected()) {
        return enTransaccion(async (connection) => {
          // 1. Verificar si el usuario está suspendido
          const [uRows]: any = await connection.query(
            "SELECT estado_cuenta, suspension_hasta, inasistencias, rol FROM usuario WHERE id = ? FOR UPDATE",
            [userId],
          );
          if (uRows && uRows.length > 0) {
            const u = uRows[0];
            if (u.rol === "Arbitro") {
              throw new AppError(
                "El perfil Árbitro no tiene acceso a la gestión de reservas",
                403,
              );
            }
            if (u.estado_cuenta === "Suspendida" && u.suspension_hasta) {
              if (new Date(u.suspension_hasta) > new Date()) {
                throw new AppError(
                  `Usuario suspendido hasta el ${new Date(u.suspension_hasta).toLocaleDateString()} por acumulación de inasistencias`,
                  403,
                );
              } else {
                await connection.query(
                  'UPDATE usuario SET estado_cuenta = "Activa", suspension_hasta = NULL, inasistencias = 0 WHERE id = ?',
                  [userId],
                );
              }
            }
          }

          // 2. Bloqueo pesimista sobre la cancha en transacción exclusiva (FOR UPDATE)
          const [canchaRows]: any = await connection.query(
            "SELECT id, nombre, precio_hora, activa, eliminada FROM cancha WHERE id = ? FOR UPDATE",
            [canchaId],
          );
          if (!canchaRows || canchaRows.length === 0) {
            throw new AppError("Cancha no encontrada", 404);
          }
          const cancha = canchaRows[0];
          if (!cancha.activa || cancha.eliminada) {
            throw new AppError(
              "La cancha seleccionada se encuentra inactiva",
              400,
            );
          }

          // 3. Verificar si el turno está reservado para torneo
          const [partidoRows]: any = await connection.query(
            'SELECT id FROM partido WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado != "SUSPENDIDO" FOR UPDATE',
            [canchaId, cleanDateStr, cleanTimeStr],
          );
          if (partidoRows && partidoRows.length > 0) {
            throw new AppError(
              "El turno seleccionado ya no se encuentra disponible. Asignado a torneo oficial.",
              409,
            );
          }

          // 4. Verificar si existe reserva confirmada en ese turno
          const [existingActive]: any = await connection.query(
            'SELECT id FROM reserva WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = "CONFIRMADA" FOR UPDATE',
            [canchaId, cleanDateStr, cleanTimeStr],
          );
          if (existingActive && existingActive.length > 0) {
            throw new AppError(
              "El turno seleccionado ya no se encuentra disponible. Puedes anotarte en la lista de espera.",
              409,
            );
          }

          // Límites por cliente: un turno por horario y un máximo por día
          if (uRows[0]?.rol === "Cliente") {
            const [delDia]: any = await connection.query(
              `SELECT hora FROM reserva WHERE fk_usuario_id = ? AND fecha = ?
                 AND estado IN ('CONFIRMADA', 'FINALIZADA', 'INASISTENCIA')`,
              [userId, cleanDateStr],
            );
            if (delDia.some((r: any) => r.hora === cleanTimeStr)) {
              throw new AppError("Ya tenés otra reserva en ese mismo día y horario", 409);
            }
            if (delDia.length >= MAX_RESERVAS_POR_DIA) {
              throw new AppError(
                `Podés reservar hasta ${MAX_RESERVAS_POR_DIA} turnos por día`,
                409,
              );
            }
          }

          // 5. Prioridad temporal de la lista de espera (RF-24)
          const [prioridad]: any = await connection.query(
            `SELECT id, fk_usuario_id FROM lista_espera
             WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = 'NOTIFICADO'
               AND notificado_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
            [canchaId, cleanDateStr, cleanTimeStr, MINUTOS_PRIORIDAD_LISTA_ESPERA],
          );
          if (
            prioridad.length > 0 &&
            !prioridad.some((l: any) => Number(l.fk_usuario_id) === userId)
          ) {
            throw new AppError(
              "El turno está reservado por unos minutos para un usuario de la lista de espera. Podés anotarte en la lista o intentar más tarde.",
              409,
            );
          }

          const montoTotal = Number(cancha.precio_hora);
          const montoSena = Math.round(montoTotal * PORCENTAJE_SENA_RESERVA);
          const senaAbonada = true;

          const [result]: any = await connection.query(
            `INSERT INTO reserva (fk_usuario_id, fk_cancha_id, fecha, hora, monto_total, monto_sena, sena_abonada, estado)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'CONFIRMADA')`,
            [
              userId,
              canchaId,
              cleanDateStr,
              cleanTimeStr,
              montoTotal,
              montoSena,
              senaAbonada,
            ],
          );
          const reservaId = result.insertId;

          await connection.query(
            `UPDATE lista_espera SET estado = 'ASIGNADO'
             WHERE fk_usuario_id = ? AND fk_cancha_id = ? AND fecha = ? AND hora = ?
               AND estado IN ('PENDIENTE', 'NOTIFICADO')`,
            [userId, canchaId, cleanDateStr, cleanTimeStr],
          );

          // Crear notificación (RF-23)
          await connection.query(
            `INSERT INTO notificacion (fk_usuario_id, titulo, mensaje, tipo)
             VALUES (?, 'Reserva Confirmada', ?, 'ReservaConfirmada')`,
            [
              userId,
              `Tu turno para ${cancha.nombre} el ${formatoFecha(cleanDateStr)} a las ${cleanTimeStr.slice(0, 5)} hs ha sido reservado. Seña abonada: $${montoSena.toLocaleString("es-AR")}.`,
            ],
          );

          return {
            id: reservaId,
            canchaId,
            canchaNombre: cancha.nombre,
            fecha: cleanDateStr,
            hora: cleanTimeStr,
            montoTotal,
            montoSena,
            senaAbonada,
            estado: "CONFIRMADA",
          };
        });
      } else {
        // Modo in-memory store (solo pruebas)
        const u = store.usuarios.find((user) => user.id === userId);
        if (u && u.estado_cuenta === "Suspendida" && u.suspension_hasta) {
          if (new Date(u.suspension_hasta) > new Date()) {
            throw new AppError(
              `Usuario suspendido hasta el ${new Date(u.suspension_hasta).toLocaleDateString()} por acumulación de inasistencias`,
              403,
            );
          } else {
            u.estado_cuenta = "Activa";
            u.suspension_hasta = null;
            u.inasistencias = 0;
          }
        }

        const cancha = await canchasService.getById(canchaId);
        if (!cancha.activa) {
          throw new AppError(
            "La cancha seleccionada se encuentra inactiva",
            400,
          );
        }

        const disponibilidad = await canchasService.getDisponibilidad(
          canchaId,
          cleanDateStr,
        );
        if (disponibilidad.bloqueadoPorTorneo) {
          throw new AppError(disponibilidad.motivoBloqueo, 400);
        }

        const slot = disponibilidad.slots.find((s) =>
          s.horaCompleta.startsWith(cleanTimeStr.slice(0, 5)),
        );
        if (!slot || slot.estado !== "Libre") {
          throw new AppError(
            "El turno seleccionado ya no se encuentra disponible. Puedes anotarte en la lista de espera.",
            409,
          );
        }

        // Doble verificación directa en store
        const alreadyBooked = store.reservas.some(
          (r) =>
            r.fk_cancha_id === canchaId &&
            r.fecha === cleanDateStr &&
            r.hora.startsWith(cleanTimeStr.slice(0, 5)) &&
            r.estado === "CONFIRMADA",
        );
        if (alreadyBooked) {
          throw new AppError(
            "El turno seleccionado ya no se encuentra disponible. Puedes anotarte en la lista de espera.",
            409,
          );
        }

        const montoTotal = Number(cancha.precio_hora);
        const montoSena = Math.round(montoTotal * PORCENTAJE_SENA_RESERVA);
        const senaAbonada = true;

        const newId =
          store.reservas.length > 0
            ? Math.max(...store.reservas.map((r) => r.id)) + 1
            : 1;
        const newReserva: ReservaModel = {
          id: newId,
          fk_usuario_id: userId,
          fk_cancha_id: canchaId,
          fecha: cleanDateStr,
          hora: cleanTimeStr,
          monto_total: montoTotal,
          monto_sena: montoSena,
          sena_abonada: senaAbonada,
          estado: "CONFIRMADA",
          devolucion_sena: null,
          asistencia_confirmada: null,
          created_at: new Date().toISOString(),
        };
        store.reservas.push(newReserva);

        // Notificación
        store.notificaciones.push({
          id: store.notificaciones.length + 1,
          fk_usuario_id: userId,
          titulo: "Reserva Confirmada",
          mensaje: `Tu turno para ${cancha.nombre} el ${formatoFecha(cleanDateStr)} a las ${cleanTimeStr.slice(0, 5)} hs ha sido reservado. Seña abonada: $${montoSena.toLocaleString("es-AR")}.`,
          tipo: "ReservaConfirmada",
          leida: false,
          created_at: new Date().toISOString(),
        });

        return {
          ...newReserva,
          canchaNombre: cancha.nombre,
        };
      }
    });
  }

  /**
   * RF-04: Cancelación de reservas con regla de más de 24 horas para devolución de seña
   * RF-24: Reactivación y notificación a usuarios en lista de espera
   */
  async cancelarReserva(
    reservaId: number,
    userId: number,
    userRol: string,
    motivo?: string,
  ) {
    if (motivo !== undefined && (typeof motivo !== "string" || motivo.length > 500)) {
      throw new AppError("El motivo de cancelación es inválido", 400);
    }

    const evaluar = (reserva: any) => {
      // Solo el dueño de la reserva o la administración pueden cancelarla
      if (reserva.fk_usuario_id !== userId && !esRolAdmin(userRol)) {
        throw new AppError(
          "No tienes autorización para cancelar esta reserva",
          403,
        );
      }
      if (reserva.estado === "CANCELADA") {
        throw new AppError("La reserva ya se encuentra cancelada", 400);
      }
      if (reserva.estado !== "CONFIRMADA") {
        throw new AppError(
          "La reserva ya fue procesada y no puede cancelarse",
          409,
        );
      }
      if (inicioTurno(reserva.fecha, reserva.hora) <= Date.now()) {
        throw new AppError(
          "El turno ya comenzó o finalizó y no puede cancelarse",
          409,
        );
      }
      return computeCancelTerms(reserva);
    };

    let reserva: any = null;
    let terminos!: ReturnType<typeof computeCancelTerms>;

    if (isDbConnected()) {
      await enTransaccion(async (conn) => {
        const [rows]: any = await conn.query(
          "SELECT r.*, c.nombre as cancha_nombre FROM reserva r JOIN cancha c ON r.fk_cancha_id = c.id WHERE r.id = ? FOR UPDATE",
          [reservaId],
        );
        if (!rows.length) throw new AppError("Reserva no encontrada", 404);
        reserva = rows[0];
        terminos = evaluar(reserva);
        const porAdmin = reserva.fk_usuario_id !== userId;
        // Si cancela el complejo, la seña se devuelve siempre.
        if (porAdmin) terminos.aplicaDevolucion = true;
        const { diffHours, aplicaDevolucion } = terminos;

        await conn.query(
          "UPDATE reserva SET estado = 'CANCELADA', devolucion_sena = ?, notas_cancelacion = ? WHERE id = ?",
          [aplicaDevolucion, motivo || (porAdmin ? "Cancelada por la administración" : "Cancelada por el usuario"), reservaId],
        );

        const horas = Math.max(0, Math.round(diffHours));
        const detalle = aplicaDevolucion
          ? `Se acreditó la devolución del 100% de la seña ($${Number(reserva.monto_sena).toLocaleString("es-AR")}).`
          : `Al cancelarse con ${horas} hs de anticipación no aplica reintegro de seña.`;
        await notificar(
          conn,
          [reserva.fk_usuario_id],
          "Reserva Cancelada",
          `${porAdmin ? "La administración canceló" : "Cancelaste"} tu turno en ${reserva.cancha_nombre} del ${formatoFecha(reserva.fecha)} a las ${reserva.hora.slice(0, 5)} hs. ${detalle}`,
          "ReservaCancelada",
        );

        if (porAdmin) {
          await auditar(conn, userId, "CANCELAR_RESERVA", "reserva", reservaId, {
            usuarioId: reserva.fk_usuario_id,
            motivo: motivo || null,
            aplicaDevolucion,
          });
        }

        // RF-24: avisar al primero de la lista de espera
        await avisarListaEspera(conn, {
          canchaId: reserva.fk_cancha_id,
          canchaNombre: reserva.cancha_nombre,
          fecha: reserva.fecha,
          hora: reserva.hora,
        });
      });
    } else {
      reserva = store.reservas.find((r) => r.id === reservaId);
      if (!reserva) throw new AppError("Reserva no encontrada", 404);
      const c = store.canchas.find((ca) => ca.id === reserva.fk_cancha_id);
      reserva.cancha_nombre = c?.nombre || "Cancha";
      terminos = evaluar(reserva);
      const { aplicaDevolucion } = terminos;
      reserva.estado = "CANCELADA";
      reserva.devolucion_sena = aplicaDevolucion;
      reserva.notas_cancelacion = motivo;

      const mensajeReintegro = aplicaDevolucion
        ? `Cancelaste con más de 24hs de antelación. Se acreditó la devolución de la seña ($${reserva.monto_sena.toLocaleString()}).`
        : "Cancelaste con menos de 24hs de anticipación. No aplica reintegro de seña.";

      store.notificaciones.push({
        id: store.notificaciones.length + 1,
        fk_usuario_id: reserva.fk_usuario_id,
        titulo: "Reserva Cancelada",
        mensaje: mensajeReintegro,
        tipo: "ReservaCancelada",
        leida: false,
        created_at: new Date().toISOString(),
      });

      // Lista de espera
      const espera = store.listasEspera.find(
        (l) =>
          l.fk_cancha_id === reserva.fk_cancha_id &&
          l.fecha === reserva.fecha &&
          l.hora === reserva.hora &&
          l.estado === "PENDIENTE",
      );
      if (espera) {
        espera.estado = "NOTIFICADO";
        store.notificaciones.push({
          id: store.notificaciones.length + 1,
          fk_usuario_id: espera.fk_usuario_id,
          titulo: "¡Turno Liberado en Lista de Espera!",
          mensaje: `Se liberó el turno en ${reserva.cancha_nombre} para el ${reserva.fecha} a las ${reserva.hora.slice(0, 5)} hs.`,
          tipo: "ListaEsperaDisponible",
          leida: false,
          created_at: new Date().toISOString(),
        });
      }
    }

    const { diffHours, aplicaDevolucion } = terminos;
    return {
      reservaId,
      estado: "CANCELADA",
      aplicaDevolucion,
      horasAnticipacion: Math.round(diffHours),
      montoSenaDevuelto: aplicaDevolucion ? Number(reserva.monto_sena) : 0,
      mensaje: reserva.fk_usuario_id !== userId
        ? `Reserva cancelada. Se notificó al cliente la devolución de su seña ($${Number(reserva.monto_sena).toLocaleString("es-AR")}).`
        : aplicaDevolucion
        ? "Reserva cancelada con éxito. Aplica devolución del 100% de la seña por anticipación > 24hs."
        : "Reserva cancelada con éxito. No aplica devolución de seña (menos de 24hs de anticipación).",
    };
  }

  /**
   * RF-05: Control de inasistencias por Administrador
   * Si un cliente acumula 3 inasistencias consecutivas -> suspensión de 2 semanas
   */
  async registrarInasistencia(reservaId: number, adminId: number) {
    const validar = (reserva: any) => {
      if (reserva.estado !== "CONFIRMADA") {
        throw new AppError("Esta reserva ya fue procesada o cancelada.", 409);
      }
      // Solo después de finalizar el turno de una hora, en horario argentino.
      if (Date.now() < inicioTurno(reserva.fecha, reserva.hora) + 60 * 60 * 1000) {
        throw new AppError(
          "La reserva todavía no finalizó. No se puede registrar inasistencia.",
          409,
        );
      }
    };

    if (!isDbConnected()) {
      const reserva = store.reservas.find((r) => r.id === reservaId);
      if (!reserva) throw new AppError("Reserva no encontrada.", 404);
      validar(reserva);
      const user = store.usuarios.find((u) => u.id === reserva.fk_usuario_id);
      if (!user) throw new AppError("Usuario no encontrado.", 404);
      reserva.estado = "INASISTENCIA";
      reserva.asistencia_confirmada = false;
      user.inasistencias += 1;
      const cuentaSuspendida = user.inasistencias >= MAX_INASISTENCIAS_PERMITIDAS;
      if (cuentaSuspendida) {
        user.estado_cuenta = "Suspendida";
        user.suspension_hasta = new Date(
          Date.now() + DIAS_SUSPENSION_INASISTENCIA * 24 * 60 * 60 * 1000,
        ).toISOString();
      }
      return {
        reservaId,
        estado: "INASISTENCIA",
        inasistenciasAcumuladas: user.inasistencias,
        cuentaSuspendida,
      };
    }

    return enTransaccion(async (connection) => {
      // Bloquear la reserva evita registrar dos veces la misma ausencia.
      const [rows]: any = await connection.query(
        "SELECT * FROM reserva WHERE id = ? FOR UPDATE",
        [reservaId],
      );
      if (!rows.length) throw new AppError("Reserva no encontrada.", 404);
      const reserva = rows[0];
      validar(reserva);

      const [usuarios]: any = await connection.query(
        "SELECT inasistencias, estado_cuenta, suspension_hasta FROM usuario WHERE id = ? FOR UPDATE",
        [reserva.fk_usuario_id],
      );
      if (!usuarios.length) throw new AppError("Usuario no encontrado.", 404);
      const u = usuarios[0];
      // Una suspensión ya cumplida reinicia el conteo.
      const suspensionCumplida =
        u.estado_cuenta === "Suspendida" &&
        u.suspension_hasta &&
        new Date(u.suspension_hasta) <= new Date();
      const total = (suspensionCumplida ? 0 : Number(u.inasistencias)) + 1;
      const yaSuspendido = u.estado_cuenta === "Suspendida" && !suspensionCumplida;
      const suspendido = total >= MAX_INASISTENCIAS_PERMITIDAS && !yaSuspendido;

      await connection.query(
        `UPDATE reserva SET estado = 'INASISTENCIA',
          asistencia_confirmada = 0, devolucion_sena = 0 WHERE id = ?`,
        [reservaId],
      );
      await connection.query(
        `UPDATE usuario SET inasistencias = ?${suspensionCumplida ? ", estado_cuenta = 'Activa', suspension_hasta = NULL" : ""} WHERE id = ?`,
        [total, reserva.fk_usuario_id],
      );

      if (suspendido) {
        await connection.query(
          `UPDATE usuario SET estado_cuenta = 'Suspendida',
            suspension_hasta = DATE_ADD(NOW(), INTERVAL ? DAY) WHERE id = ?`,
          [DIAS_SUSPENSION_INASISTENCIA, reserva.fk_usuario_id],
        );
        await connection.query(
          `INSERT INTO sancion
            (fk_usuario_id, fk_partido_id, tipo_sancion, descripcion,
             fecha_sancion, fk_creado_por_id)
           VALUES (?, NULL, 'Suspensión 2 semanas',
             'Suspensión automática por 3 inasistencias consecutivas.', NOW(), ?)`,
          [reserva.fk_usuario_id, adminId],
        );
        await notificar(
          connection,
          [reserva.fk_usuario_id],
          "Cuenta Suspendida",
          "Acumulaste 3 inasistencias consecutivas. No podrás reservar por 14 días.",
          "Sancion",
        );
      } else {
        await notificar(
          connection,
          [reserva.fk_usuario_id],
          "Inasistencia Registrada",
          `Se registró tu inasistencia al turno del ${formatoFecha(reserva.fecha)} a las ${reserva.hora.slice(0, 5)} hs. Acumulás ${total} de ${MAX_INASISTENCIAS_PERMITIDAS} faltas consecutivas.`,
          "Sancion",
        );
      }

      await auditar(connection, adminId, "REGISTRAR_INASISTENCIA", "reserva", reservaId, {
        usuarioId: reserva.fk_usuario_id,
        totalInasistencias: total,
        suspendido,
      });
      return {
        reservaId,
        estado: "INASISTENCIA",
        inasistenciasAcumuladas: total,
        cuentaSuspendida: suspendido || yaSuspendido,
      };
    });
  }

  async confirmarAsistencia(reservaId: number, adminId: number, saldoCobrado = false) {
    const validar = (reserva: any) => {
      if (reserva.estado !== "CONFIRMADA") {
        throw new AppError("Esta reserva ya fue procesada o cancelada.", 409);
      }
      if (Date.now() < inicioTurno(reserva.fecha, reserva.hora)) {
        throw new AppError(
          "El turno todavía no comenzó. No se puede confirmar la asistencia.",
          409,
        );
      }
    };

    if (isDbConnected()) {
      return enTransaccion(async (conn) => {
        const [rows]: any = await conn.query(
          "SELECT * FROM reserva WHERE id = ? FOR UPDATE",
          [reservaId],
        );
        if (!rows.length) throw new AppError("Reserva no encontrada", 404);
        const reserva = rows[0];
        validar(reserva);

        await conn.query(
          "UPDATE reserva SET estado = 'FINALIZADA', asistencia_confirmada = true, saldo_abonado = ? WHERE id = ?",
          [saldoCobrado, reservaId],
        );
        // Una suspensión vigente se cumple completa: no se altera su conteo.
        await conn.query(
          "UPDATE usuario SET inasistencias = 0 WHERE id = ? AND estado_cuenta <> 'Suspendida'",
          [reserva.fk_usuario_id],
        );
        const [u]: any = await conn.query(
          "SELECT inasistencias FROM usuario WHERE id = ?",
          [reserva.fk_usuario_id],
        );
        await auditar(conn, adminId, "CONFIRMAR_ASISTENCIA", "reserva", reservaId, {
          usuarioId: reserva.fk_usuario_id,
          saldoCobrado,
        });

        return {
          reservaId,
          estado: "FINALIZADA",
          asistenciaConfirmada: true,
          inasistencias: Number(u[0].inasistencias),
        };
      });
    } else {
      const reserva = store.reservas.find((r) => r.id === reservaId);
      if (!reserva) throw new AppError("Reserva no encontrada", 404);
      validar(reserva);
      reserva.estado = "FINALIZADA";
      reserva.asistencia_confirmada = true;

      const user = store.usuarios.find((u) => u.id === reserva.fk_usuario_id);
      if (user) {
        user.inasistencias = 0;
      }

      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "CONFIRMAR_ASISTENCIA",
        entidad_afectada: "reserva",
        entidad_id: reservaId,
        detalles: JSON.stringify({
          usuarioId: reserva.fk_usuario_id,
          inasistenciasReset: 0,
        }),
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });

      return {
        reservaId,
        estado: "FINALIZADA",
        asistenciaConfirmada: true,
        inasistencias: 0,
      };
    }
  }

  /** Registra el cobro en el complejo del 70% restante de un turno ya asistido. */
  async registrarSaldo(reservaId: number, adminId: number) {
    return enTransaccion(async (conn) => {
      const [rows]: any = await conn.query("SELECT * FROM reserva WHERE id = ? FOR UPDATE", [reservaId]);
      if (!rows.length) throw new AppError("Reserva no encontrada", 404);
      const r = rows[0];
      if (r.estado !== "FINALIZADA") {
        throw new AppError("El saldo se registra cuando se confirmó la asistencia", 409);
      }
      if (r.saldo_abonado) throw new AppError("El saldo ya estaba registrado", 409);
      const saldo = Number(r.monto_total) - Number(r.monto_sena);
      await conn.query("UPDATE reserva SET saldo_abonado = true WHERE id = ?", [reservaId]);
      await auditar(conn, adminId, "COBRAR_SALDO", "reserva", reservaId, { saldo });
      return { reservaId, saldo, saldoAbonado: true };
    });
  }

  async getMisReservas(userId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        `SELECT r.*, c.nombre as cancha_nombre, c.deporte, c.superficie, c.techada
         FROM reserva r
         JOIN cancha c ON r.fk_cancha_id = c.id
         WHERE r.fk_usuario_id = ?
         ORDER BY r.fecha DESC, r.hora DESC`,
        [userId],
      );
      return rows.map((r: any) => {
        const terms = computeCancelTerms(r);
        return {
          ...r,
          horas_anticipacion: terms.horasAnticipacion,
          aplica_devolucion: terms.aplicaDevolucion,
          horasAnticipacion: terms.horasAnticipacion,
          aplicaDevolucion: terms.aplicaDevolucion,
        };
      });
    } else {
      return store.reservas
        .filter((r) => r.fk_usuario_id === userId)
        .map((r) => {
          const c = store.canchas.find((ca) => ca.id === r.fk_cancha_id);
          const terms = computeCancelTerms(r);
          return {
            ...r,
            cancha_nombre: c?.nombre || "Cancha",
            deporte: c?.deporte || "Futbol 5",
            superficie: c?.superficie || "Sintético",
            techada: c?.techada || false,
            horas_anticipacion: terms.horasAnticipacion,
            aplica_devolucion: terms.aplicaDevolucion,
            horasAnticipacion: terms.horasAnticipacion,
            aplicaDevolucion: terms.aplicaDevolucion,
          };
        })
        .sort((a, b) => (b.fecha + b.hora).localeCompare(a.fecha + a.hora));
    }
  }

  async getAllReservas(fecha?: string) {
    if (isDbConnected()) {
      const pool = getPool()!;
      let query = `
        SELECT r.*, c.nombre as cancha_nombre, c.deporte, u.nombre as usuario_nombre, u.email as usuario_email, u.telefono as usuario_telefono, u.inasistencias
        FROM reserva r
        JOIN cancha c ON r.fk_cancha_id = c.id
        JOIN usuario u ON r.fk_usuario_id = u.id
      `;
      const params: any[] = [];
      if (fecha) {
        query += " WHERE r.fecha = ?";
        params.push(fecha);
      }
      query += " ORDER BY r.fecha DESC, r.hora ASC";
      const [rows]: any = await pool.query(query, params);
      return rows.map((r: any) => {
        const terms = computeCancelTerms(r);
        return {
          ...r,
          horas_anticipacion: terms.horasAnticipacion,
          aplica_devolucion: terms.aplicaDevolucion,
          horasAnticipacion: terms.horasAnticipacion,
          aplicaDevolucion: terms.aplicaDevolucion,
        };
      });
    } else {
      let list = store.reservas;
      if (fecha) {
        list = list.filter((r) => r.fecha === fecha);
      }
      return list.map((r) => {
        const c = store.canchas.find((ca) => ca.id === r.fk_cancha_id);
        const u = store.usuarios.find((user) => user.id === r.fk_usuario_id);
        const terms = computeCancelTerms(r);
        return {
          ...r,
          cancha_nombre: c?.nombre || "Cancha",
          deporte: c?.deporte || "Futbol 5",
          usuario_nombre: u?.nombre || "Usuario",
          usuario_email: u?.email || "",
          usuario_telefono: u?.telefono || "",
          inasistencias: u?.inasistencias || 0,
          horas_anticipacion: terms.horasAnticipacion,
          aplica_devolucion: terms.aplicaDevolucion,
          horasAnticipacion: terms.horasAnticipacion,
          aplicaDevolucion: terms.aplicaDevolucion,
        };
      });
    }
  }

  async getCancelacionInfo(reservaId: number, userId: number, userRol: string) {
    let reserva: any = null;
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        "SELECT r.*, c.nombre as cancha_nombre FROM reserva r JOIN cancha c ON r.fk_cancha_id = c.id WHERE r.id = ?",
        [reservaId],
      );
      if (!rows || rows.length === 0)
        throw new AppError("Reserva no encontrada", 404);
      reserva = rows[0];
    } else {
      reserva = store.reservas.find((r) => r.id === reservaId);
      if (!reserva) throw new AppError("Reserva no encontrada", 404);
      const c = store.canchas.find((ca) => ca.id === reserva.fk_cancha_id);
      reserva.cancha_nombre = c?.nombre || "Cancha";
    }

    if (reserva.fk_usuario_id !== userId && !esRolAdmin(userRol)) {
      throw new AppError(
        "No tienes autorización para consultar esta reserva",
        403,
      );
    }

    const { horasAnticipacion, aplicaDevolucion } = computeCancelTerms(reserva);
    const montoSena = Number(reserva.monto_sena) || 0;

    return {
      reservaId,
      estado: reserva.estado,
      aplicaDevolucion,
      horasAnticipacion,
      montoSena,
      montoSenaDevuelto: aplicaDevolucion ? montoSena : 0,
      mensaje: aplicaDevolucion
        ? "Aplica reintegro del 100% de la seña por cancelarse con más de 24 horas de antelación."
        : "No aplica reintegro de seña por cancelarse con menos de 24 horas de antelación.",
    };
  }
}

export const reservasService = new ReservasService();
