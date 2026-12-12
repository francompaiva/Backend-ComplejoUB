import { getPool } from '../config/database.js';
import { MINUTOS_PRIORIDAD_LISTA_ESPERA } from '../config/constants.js';
import { avisarListaEspera } from '../modules/reservas/reservas.service.js';
import { jugadoresDeEquipos, notificar } from './notificar.js';
import { hoyArgentina } from './fechas.js';
import { enTransaccion } from './transaccion.js';

const INTERVALO_MS = 30000;
let ultimaEjecucion = 0;
let enCurso: Promise<void> | null = null;

/** Suspensiones por inasistencias ya cumplidas (RF-05). */
async function reactivarCuentas() {
  await getPool()!.query(
    `UPDATE usuario SET estado_cuenta = 'Activa', suspension_hasta = NULL, inasistencias = 0
     WHERE estado_cuenta = 'Suspendida' AND suspension_hasta IS NOT NULL AND suspension_hasta <= NOW()`
  );
}

/**
 * Torneos jugados por completo, o cuya fecha de finalización pasó sin partidos por jugar
 * (solo quedan suspendidos). Si hay partidos sin resultado, el torneo sigue en curso
 * hasta que se carguen o se suspendan.
 */
async function cerrarTorneos() {
  const hoy = hoyArgentina();
  const [candidatos]: any = await getPool()!.query(
    `SELECT t.id FROM torneo t
     LEFT JOIN (
       SELECT fk_torneo_id, COUNT(*) AS total, SUM(estado <> 'DISPUTADO') AS pendientes,
              SUM(estado IN ('PROGRAMADO', 'REPROGRAMADO')) AS sin_jugar
       FROM partido WHERE fk_equipo_visitante_id IS NOT NULL GROUP BY fk_torneo_id
     ) p ON p.fk_torneo_id = t.id
     WHERE (t.estado = 'EN_CURSO' AND ((p.total > 0 AND p.pendientes = 0) OR (t.fecha_fin < ? AND COALESCE(p.sin_jugar, 0) = 0)))
        OR (t.estado = 'INSCRIPCION_ABIERTA' AND t.fecha_fin < ?)`,
    [hoy, hoy]
  );
  for (const { id } of candidatos) {
    await enTransaccion(async (conn) => {
      const [rows]: any = await conn.query('SELECT nombre, estado FROM torneo WHERE id = ? FOR UPDATE', [id]);
      const t = rows[0];
      if (!t || (t.estado !== 'EN_CURSO' && t.estado !== 'INSCRIPCION_ABIERTA')) return;
      const [equipos]: any = await conn.query(
        'SELECT id, nombre FROM equipo WHERE fk_torneo_id = ? ORDER BY puntos DESC, diferencia_goles DESC, goles_favor DESC, nombre ASC',
        [id]
      );
      const jugadores = await jugadoresDeEquipos(conn, equipos.map((e: any) => e.id));
      if (t.estado === 'EN_CURSO') {
        await conn.query("UPDATE torneo SET estado = 'FINALIZADO' WHERE id = ?", [id]);
        const [disputados]: any = await conn.query(
          "SELECT COUNT(*) AS total FROM partido WHERE fk_torneo_id = ? AND estado = 'DISPUTADO'",
          [id]
        );
        // Sin partidos jugados no hay campeón que anunciar.
        const mensaje = Number(disputados[0].total) > 0 && equipos.length > 0
          ? `Finalizó ${t.nombre}. Campeón: ${equipos[0].nombre}.`
          : `Finalizó ${t.nombre} sin partidos disputados.`;
        await notificar(conn, jugadores, 'Torneo Finalizado', mensaje, 'TorneoFinalizado');
      } else {
        await conn.query("UPDATE torneo SET estado = 'CANCELADO' WHERE id = ?", [id]);
        await notificar(conn, jugadores, 'Torneo Cancelado', `${t.nombre} se canceló porque pasó su fecha sin llegar a disputarse. Se reintegra la inscripción.`, 'TorneoCancelado');
      }
    });
  }
}

/** Prioridades vencidas de la lista de espera: el turno pasa al siguiente (RF-24). */
async function vencerPrioridades() {
  const [vencidas]: any = await getPool()!.query(
    "SELECT id FROM lista_espera WHERE estado = 'NOTIFICADO' AND (notificado_at IS NULL OR notificado_at <= DATE_SUB(NOW(), INTERVAL ? MINUTE)) LIMIT 50",
    [MINUTOS_PRIORIDAD_LISTA_ESPERA]
  );
  for (const { id } of vencidas) {
    await enTransaccion(async (conn) => {
      const [rows]: any = await conn.query(
        `SELECT l.*, c.nombre AS cancha_nombre FROM lista_espera l JOIN cancha c ON c.id = l.fk_cancha_id
         WHERE l.id = ? AND l.estado = 'NOTIFICADO' FOR UPDATE`,
        [id]
      );
      const l = rows[0];
      if (!l) return;
      await conn.query("UPDATE lista_espera SET estado = 'CANCELADO' WHERE id = ?", [id]);
      const turno = [l.fk_cancha_id, l.fecha, l.hora];
      const [ocupado]: any = await conn.query(
        `SELECT 1 FROM reserva WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = 'CONFIRMADA'
         UNION SELECT 1 FROM partido WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado <> 'SUSPENDIDO' LIMIT 1`,
        [...turno, ...turno]
      );
      if (ocupado.length === 0) {
        await avisarListaEspera(conn, { canchaId: l.fk_cancha_id, canchaNombre: l.cancha_nombre, fecha: l.fecha, hora: l.hora });
      }
    });
  }
}

/**
 * Actualiza los estados que dependen del paso del tiempo. Se ejecuta con el uso de la API,
 * sin procesos periódicos que mantengan despierta la base.
 */
export function sincronizarVencimientos(): Promise<void> {
  if (Date.now() - ultimaEjecucion < INTERVALO_MS) return Promise.resolve();
  if (!enCurso) {
    enCurso = (async () => {
      for (const tarea of [reactivarCuentas, cerrarTorneos, vencerPrioridades]) {
        try {
          await tarea();
        } catch (error) {
          // Un fallo aquí no debe impedir atender la solicitud: se reintenta más tarde.
          console.warn(`[Mantenimiento] ${tarea.name}:`, (error as Error)?.message);
        }
      }
      ultimaEjecucion = Date.now();
    })().finally(() => {
      enCurso = null;
    });
  }
  return enCurso;
}
