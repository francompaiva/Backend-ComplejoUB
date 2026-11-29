import { AppError } from '../../middlewares/error.middleware.js';
import { isDbConnected, getPool } from '../../config/database.js';
import { enTransaccion } from '../../utils/transaccion.js';
import { auditar, notificar } from '../../utils/notificar.js';
import { validarId } from '../../utils/fechas.js';
import { store, SancionModel } from '../../config/in-memory-store.js';

export interface CreateSancionDTO {
  usuarioId: number;
  partidoId?: number;
  tipoSancion: string;
  descripcion: string;
}

export class SancionesService {
  async getAll(usuarioId?: number, partidoId?: number, creadorId?: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      let query = `
        SELECT s.*, u.nombre as usuario_nombre,
               cp.nombre as creador_nombre, cp.rol as creador_rol, t.nombre as torneo_nombre
        FROM sancion s
        JOIN usuario u ON s.fk_usuario_id = u.id
        JOIN usuario cp ON s.fk_creado_por_id = cp.id
        LEFT JOIN partido p ON p.id = s.fk_partido_id
        LEFT JOIN torneo t ON t.id = p.fk_torneo_id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (usuarioId) {
        query += ' AND s.fk_usuario_id = ?';
        params.push(usuarioId);
      }
      if (partidoId) {
        query += ' AND s.fk_partido_id = ?';
        params.push(partidoId);
      }
      if (creadorId) {
        query += ' AND s.fk_creado_por_id = ?';
        params.push(creadorId);
      }
      query += ' ORDER BY s.fecha_sancion DESC, s.id DESC LIMIT 200';
      const [rows] = await pool.query(query, params);
      return rows;
    } else {
      let list = store.sanciones;
      if (usuarioId) list = list.filter(s => s.fk_usuario_id === usuarioId);
      if (partidoId) list = list.filter(s => s.fk_partido_id === partidoId);

      return list.map(s => {
        const u = store.usuarios.find(user => user.id === s.fk_usuario_id);
        const cp = store.usuarios.find(user => user.id === s.fk_creado_por_id);
        return {
          ...s,
          usuario_nombre: u?.nombre || '',
          usuario_email: u?.email || '',
          creador_nombre: cp?.nombre || '',
          creador_rol: cp?.rol || '',
        };
      });
    }
  }

  async create(data: CreateSancionDTO, creadorId: number, creadorRol = '') {
    const tipoSancion = typeof data.tipoSancion === 'string' ? data.tipoSancion.trim() : '';
    const descripcion = typeof data.descripcion === 'string' ? data.descripcion.trim() : '';
    if (!data.usuarioId || !tipoSancion || !descripcion) {
      throw new AppError('Usuario, tipo de sanción y descripción son requeridos', 400);
    }
    if (tipoSancion.length > 50 || descripcion.length > 1000) {
      throw new AppError('El tipo de sanción o la descripción son demasiado extensos', 400);
    }
    const usuarioId = validarId(data.usuarioId, 'usuario');
    const partidoId = data.partidoId ? validarId(data.partidoId, 'partido') : undefined;

    if (isDbConnected()) {
      return enTransaccion(async (conn) => {
        const [uRows]: any = await conn.query('SELECT id FROM usuario WHERE id = ?', [usuarioId]);
        if (!uRows.length) throw new AppError('El usuario indicado no existe', 404);
        if (creadorRol === 'Arbitro') {
          const [pRows]: any = await conn.query(
            `SELECT 1 FROM partido p JOIN equipo_jugador ej ON ej.fk_equipo_id IN (p.fk_equipo_local_id, p.fk_equipo_visitante_id)
             WHERE p.id = ? AND p.fk_arbitro_id = ? AND ej.fk_usuario_id = ? LIMIT 1`,
            [partidoId ?? 0, creadorId, usuarioId]
          );
          if (!pRows.length) throw new AppError('Solo podés sancionar jugadores de un partido que dirigís', 403);
        }
        const [res]: any = await conn.query(
          'INSERT INTO sancion (fk_usuario_id, fk_partido_id, tipo_sancion, descripcion, fecha_sancion, fk_creado_por_id) VALUES (?, ?, ?, ?, NOW(), ?)',
          [usuarioId, partidoId || null, tipoSancion, descripcion, creadorId]
        );

        // Notificación al usuario sancionado (RF-23)
        await notificar(
          conn,
          [usuarioId],
          'Registro Disciplinario / Sanción',
          `Se registró una sanción (${tipoSancion}): ${descripcion}`,
          'Sancion'
        );
        await auditar(conn, creadorId, 'REGISTRAR_SANCION', 'sancion', res.insertId, { usuarioId, partidoId, tipoSancion });

        return {
          id: res.insertId,
          usuarioId,
          partidoId,
          tipoSancion,
          descripcion,
          fecha: new Date().toISOString(),
        };
      });
    } else {
      const newId = store.sanciones.length > 0 ? Math.max(...store.sanciones.map(s => s.id)) + 1 : 1;
      const sancion: SancionModel = {
        id: newId,
        fk_usuario_id: usuarioId,
        fk_partido_id: partidoId || null,
        tipo_sancion: tipoSancion,
        descripcion,
        fecha_sancion: new Date().toISOString(),
        fk_creado_por_id: creadorId,
      };
      store.sanciones.push(sancion);

      store.notificaciones.push({
        id: store.notificaciones.length + 1,
        fk_usuario_id: usuarioId,
        titulo: 'Registro Disciplinario / Sanción',
        mensaje: `Se ha registrado una sanción disciplinaria (${tipoSancion}): ${descripcion}`,
        tipo: 'Sancion',
        leida: false,
        created_at: new Date().toISOString(),
      });

      return sancion;
    }
  }

  /** Anula una tarjeta u observación cargada por error. Las automáticas se gestionan por su propia función. */
  async anular(id: number, adminId: number) {
    return enTransaccion(async (conn) => {
      const [rows]: any = await conn.query('SELECT * FROM sancion WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) throw new AppError('Sanción no encontrada', 404);
      const s = rows[0];
      if (s.tipo_sancion === 'Suspensión 2 semanas') {
        throw new AppError('La suspensión por inasistencias se levanta desde Clientes', 409);
      }
      if (s.tipo_sancion === 'Penalización de puntos') {
        throw new AppError('La penalización se modifica desde la tabla de posiciones', 409);
      }
      await conn.query('DELETE FROM sancion WHERE id = ?', [id]);
      await notificar(conn, [s.fk_usuario_id], 'Sanción Anulada', `La administración anuló: ${s.tipo_sancion} (${s.descripcion}).`, 'Sancion');
      await auditar(conn, adminId, 'ANULAR_SANCION', 'sancion', id, { usuarioId: s.fk_usuario_id, tipo: s.tipo_sancion, descripcion: s.descripcion });
      return { id };
    });
  }
}

export const sancionesService = new SancionesService();
