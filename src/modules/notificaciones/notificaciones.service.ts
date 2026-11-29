import { isDbConnected, getPool } from '../../config/database.js';
import { enTransaccion } from '../../utils/transaccion.js';
import { notificar } from '../../utils/notificar.js';
import { formatoFecha, hoyArgentina, inicioTurno, sumarDias } from '../../utils/fechas.js';
import { store } from '../../config/in-memory-store.js';

export class NotificacionesService {
  async getByUsuario(usuarioId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      await this.recordarPartidos(usuarioId);
      const [rows] = await pool.query(
        'SELECT * FROM notificacion WHERE fk_usuario_id = ? ORDER BY created_at DESC, id DESC LIMIT 50',
        [usuarioId]
      );
      return rows;
    } else {
      return store.notificaciones
        .filter(n => n.fk_usuario_id === usuarioId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
  }

  /** Recordatorio único por cada partido de sus equipos que se juega en las próximas 48 horas. */
  private async recordarPartidos(usuarioId: number) {
    const hoy = hoyArgentina();
    const [partidos]: any = await getPool()!.query(
      `SELECT DISTINCT p.fecha, p.hora, t.nombre AS torneo, el.nombre AS local, ev.nombre AS visitante, c.nombre AS cancha
       FROM equipo_jugador ej
       JOIN partido p ON ej.fk_equipo_id IN (p.fk_equipo_local_id, p.fk_equipo_visitante_id)
       JOIN torneo t ON t.id = p.fk_torneo_id
       JOIN equipo el ON el.id = p.fk_equipo_local_id
       JOIN equipo ev ON ev.id = p.fk_equipo_visitante_id
       LEFT JOIN cancha c ON c.id = p.fk_cancha_id
       WHERE ej.fk_usuario_id = ? AND ej.estado_invitacion = 'ACEPTADA' AND t.estado = 'EN_CURSO'
         AND p.estado IN ('PROGRAMADO', 'REPROGRAMADO') AND p.fecha BETWEEN ? AND ?`,
      [usuarioId, hoy, sumarDias(hoy, 2)]
    );
    const proximos = partidos.filter((p: any) => {
      const falta = inicioTurno(p.fecha, p.hora) - Date.now();
      return falta > 0 && falta <= 48 * 60 * 60 * 1000;
    });
    if (proximos.length === 0) return;
    await enTransaccion(async (conn) => {
      // El bloqueo evita duplicar el aviso si llegan dos consultas juntas.
      await conn.query('SELECT id FROM usuario WHERE id = ? FOR UPDATE', [usuarioId]);
      for (const p of proximos) {
        const mensaje = `${p.torneo}: ${p.local} vs ${p.visitante}, ${formatoFecha(p.fecha)} a las ${p.hora.slice(0, 5)} hs${p.cancha ? ` en ${p.cancha}` : ''}.`;
        const [ya]: any = await conn.query(
          "SELECT id FROM notificacion WHERE fk_usuario_id = ? AND tipo = 'TorneoRecordatorio' AND mensaje = ? LIMIT 1 FOR UPDATE",
          [usuarioId, mensaje]
        );
        if (ya.length === 0) await notificar(conn, [usuarioId], 'Tenés un partido próximo', mensaje, 'TorneoRecordatorio');
      }
    });
  }

  async marcarLeida(id: number, usuarioId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      await pool.query('UPDATE notificacion SET leida = true WHERE id = ? AND fk_usuario_id = ?', [id, usuarioId]);
      return { success: true };
    } else {
      const n = store.notificaciones.find(notif => notif.id === id && notif.fk_usuario_id === usuarioId);
      if (n) n.leida = true;
      return { success: true };
    }
  }

  async marcarTodasLeidas(usuarioId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      await pool.query('UPDATE notificacion SET leida = true WHERE fk_usuario_id = ?', [usuarioId]);
      return { success: true };
    } else {
      store.notificaciones.filter(n => n.fk_usuario_id === usuarioId).forEach(n => (n.leida = true));
      return { success: true };
    }
  }
}

export const notificacionesService = new NotificacionesService();
