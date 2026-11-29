import { AppError } from '../../middlewares/error.middleware.js';
import { isDbConnected, getPool } from '../../config/database.js';
import { store, ListaEsperaModel } from '../../config/in-memory-store.js';
import { MINUTOS_PRIORIDAD_LISTA_ESPERA } from '../../config/constants.js';
import { enTransaccion } from '../../utils/transaccion.js';
import { inicioTurno, validarFecha, validarHoraTurno, validarId } from '../../utils/fechas.js';
import { avisarListaEspera } from '../reservas/reservas.service.js';
import { canchasService } from '../canchas/canchas.service.js';

export interface UnirseListaEsperaDTO {
  canchaId: number;
  fecha: string;
  hora: string;
}

export class ListaEsperaService {
  async unirse(userId: number, data: UnirseListaEsperaDTO) {
    const canchaId = validarId(data.canchaId, 'cancha');
    const fecha = validarFecha(data.fecha);
    const hora = validarHoraTurno(data.hora);

    if (inicioTurno(fecha, hora) <= Date.now()) {
      throw new AppError('El horario seleccionado ya transcurrió', 400);
    }

    const cancha = await canchasService.getById(canchaId);

    if (isDbConnected()) {
      const pool = getPool()!;
      const [uRows]: any = await pool.query(
        "SELECT id FROM usuario WHERE id = ? AND estado_cuenta = 'Suspendida' AND suspension_hasta > NOW()",
        [userId]
      );
      if (uRows.length > 0) {
        throw new AppError('Tu cuenta está suspendida: no podés anotarte en la lista de espera', 403);
      }
      const [propias]: any = await pool.query(
        "SELECT id FROM reserva WHERE fk_usuario_id = ? AND fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = 'CONFIRMADA'",
        [userId, canchaId, fecha, hora]
      );
      if (propias.length > 0) throw new AppError('Este turno ya es tuyo', 400);

      const { slots } = await canchasService.getDisponibilidad(canchaId, fecha);
      if (slots.find((s) => s.horaCompleta === hora)?.estado !== 'Ocupado') {
        throw new AppError('Solo podés anotarte en la lista de espera de un turno ocupado por otra reserva', 409);
      }

      // Verificar si ya está anotado
      const [existing]: any = await pool.query(
        'SELECT id FROM lista_espera WHERE fk_usuario_id = ? AND fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado IN ("PENDIENTE", "NOTIFICADO")',
        [userId, canchaId, fecha, hora]
      );
      if (existing && existing.length > 0) {
        throw new AppError('Ya te encuentras registrado en la lista de espera para este horario', 400);
      }

      const [fila]: any = await pool.query(
        "SELECT COUNT(*) AS cnt FROM lista_espera WHERE fk_cancha_id = ? AND fecha = ? AND hora = ? AND estado = 'PENDIENTE'",
        [canchaId, fecha, hora]
      );
      const posicion = Number(fila[0].cnt) + 1;

      const [res]: any = await pool.query(
        'INSERT INTO lista_espera (fk_usuario_id, fk_cancha_id, fecha, hora, estado) VALUES (?, ?, ?, ?, "PENDIENTE")',
        [userId, canchaId, fecha, hora]
      );

      return {
        id: res.insertId,
        posicion,
        canchaId,
        canchaNombre: cancha.nombre,
        fecha,
        hora,
        estado: 'PENDIENTE',
        mensaje: 'Te has anotado exitosamente en la lista de espera. Te notificaremos si el turno se libera.',
      };
    } else {
      const existing = store.listasEspera.find(
        l => l.fk_usuario_id === userId && l.fk_cancha_id === canchaId && l.fecha === fecha && l.hora === hora && l.estado === 'PENDIENTE'
      );
      if (existing) {
        throw new AppError('Ya te encuentras registrado en la lista de espera para este horario', 400);
      }

      const newId = store.listasEspera.length > 0 ? Math.max(...store.listasEspera.map(l => l.id)) + 1 : 1;
      const item: ListaEsperaModel = {
        id: newId,
        fk_usuario_id: userId,
        fk_cancha_id: canchaId,
        fecha,
        hora,
        estado: 'PENDIENTE',
      };
      store.listasEspera.push(item);

      return {
        ...item,
        canchaNombre: cancha.nombre,
        mensaje: 'Te has anotado exitosamente en la lista de espera. Te notificaremos si el turno se libera.',
      };
    }
  }

  async getMisEspera(userId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows] = await pool.query(
        `SELECT l.*, c.nombre as cancha_nombre, c.deporte, c.precio_hora,
                (l.estado = 'NOTIFICADO' AND l.notificado_at > DATE_SUB(NOW(), INTERVAL ${MINUTOS_PRIORIDAD_LISTA_ESPERA} MINUTE)) AS prioridad_vigente,
                (SELECT COUNT(*) FROM lista_espera o WHERE o.fk_cancha_id = l.fk_cancha_id AND o.fecha = l.fecha
                   AND o.hora = l.hora AND o.estado = 'PENDIENTE' AND o.id < l.id) + 1 AS posicion
         FROM lista_espera l
         JOIN cancha c ON l.fk_cancha_id = c.id
         WHERE l.fk_usuario_id = ? AND l.estado IN ('PENDIENTE', 'NOTIFICADO')
           AND TIMESTAMP(l.fecha, l.hora) > DATE_SUB(NOW(), INTERVAL 3 HOUR)
         ORDER BY l.fecha ASC, l.hora ASC`,
        [userId]
      );
      return rows;
    } else {
      return store.listasEspera
        .filter(l => l.fk_usuario_id === userId)
        .map(l => {
          const c = store.canchas.find(ca => ca.id === l.fk_cancha_id);
          return {
            ...l,
            cancha_nombre: c?.nombre || 'Cancha',
            deporte: c?.deporte || 'Futbol 5',
          };
        });
    }
  }

  async cancelar(id: number, userId: number) {
    if (isDbConnected()) {
      await enTransaccion(async (conn) => {
        const [rows]: any = await conn.query(
          `SELECT l.*, c.nombre AS cancha_nombre,
                  (l.estado = 'NOTIFICADO' AND l.notificado_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)) AS prioridad_vigente
           FROM lista_espera l JOIN cancha c ON c.id = l.fk_cancha_id
           WHERE l.id = ? AND l.fk_usuario_id = ? AND l.estado IN ('PENDIENTE', 'NOTIFICADO') FOR UPDATE`,
          [MINUTOS_PRIORIDAD_LISTA_ESPERA, id, userId]
        );
        if (!rows.length) throw new AppError('No se encontró tu inscripción en la lista de espera', 404);
        const item = rows[0];
        await conn.query("UPDATE lista_espera SET estado = 'CANCELADO' WHERE id = ?", [id]);
        // Si renuncia a su prioridad, le corresponde al siguiente.
        if (item.prioridad_vigente) {
          await avisarListaEspera(conn, {
            canchaId: item.fk_cancha_id,
            canchaNombre: item.cancha_nombre,
            fecha: item.fecha,
            hora: item.hora,
          });
        }
      });
      return { message: 'Inscripción en lista de espera cancelada' };
    } else {
      const item = store.listasEspera.find(l => l.id === id && l.fk_usuario_id === userId);
      if (item) item.estado = 'CANCELADO';
      return { message: 'Inscripción en lista de espera cancelada' };
    }
  }
}

export const listaEsperaService = new ListaEsperaService();
