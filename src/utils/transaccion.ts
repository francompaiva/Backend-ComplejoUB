import type { PoolConnection } from 'mysql2/promise';
import { getPool } from '../config/database.js';

const MAX_INTENTOS = 5;

/** Ejecuta la operación en una transacción y la reintenta si MySQL la descarta por interbloqueo. */
export async function enTransaccion<T>(operacion: (conn: PoolConnection) => Promise<T>): Promise<T> {
  for (let intento = 1; ; intento++) {
    const conn = await getPool()!.getConnection();
    try {
      await conn.beginTransaction();
      const resultado = await operacion(conn);
      await conn.commit();
      return resultado;
    } catch (error: any) {
      await conn.rollback().catch(() => undefined);
      const reintentable = error?.code === 'ER_LOCK_DEADLOCK' || error?.code === 'ER_LOCK_WAIT_TIMEOUT';
      if (!reintentable || intento >= MAX_INTENTOS) throw error;
      await new Promise((r) => setTimeout(r, 40 * intento + Math.random() * 60));
    } finally {
      conn.release();
    }
  }
}
