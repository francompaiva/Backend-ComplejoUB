import { isDbConnected, getPool } from '../../config/database.js';
import { store } from '../../config/in-memory-store.js';

const normalizarClave = (clave: string) => clave.trim().slice(0, 180);

/**
 * Purga oportunista de registros expirados hace más de 24 h para evitar crecimiento indefinido.
 */
function purgarExpiradosOcasionalmente(): void {
  if (Math.random() >= 0.02 || !isDbConnected()) return;
  const pool = getPool();
  if (!pool) return;
  void pool
    .query(
      'DELETE FROM auth_rate_limit WHERE bloqueado_hasta IS NOT NULL AND bloqueado_hasta <= DATE_SUB(NOW(), INTERVAL 1 DAY)'
    )
    .catch(() => undefined);
}

/**
 * Retorna los segundos restantes de cooldown activo para `clave`, o `0` si ya puede operar.
 */
export async function verificarCooldown(clave: string): Promise<number> {
  const k = normalizarClave(clave);

  if (isDbConnected()) {
    const [rows]: any = await getPool()!.query(
      'SELECT TIMESTAMPDIFF(SECOND, NOW(), bloqueado_hasta) AS espera FROM auth_rate_limit WHERE clave = ?',
      [k]
    );
    if (!rows || rows.length === 0) return 0;
    const espera = Number(rows[0].espera ?? 0);
    return espera > 0 ? espera : 0;
  }

  const entry = store.authRateLimits.get(k);
  if (!entry?.bloqueadoHasta) return 0;
  const restanteMs = entry.bloqueadoHasta - Date.now();
  return restanteMs > 0 ? Math.ceil(restanteMs / 1000) : 0;
}

/**
 * Registra un cooldown de `ventanaSegundos` segundos para `clave`.
 */
export async function registrarCooldown(clave: string, ventanaSegundos: number): Promise<void> {
  const k = normalizarClave(clave);

  if (isDbConnected()) {
    await getPool()!.query(
      `INSERT INTO auth_rate_limit (clave, intentos, bloqueado_hasta, ultimo_evento)
       VALUES (?, 1, DATE_ADD(NOW(), INTERVAL ? SECOND), NOW())
       ON DUPLICATE KEY UPDATE
         intentos = intentos + 1,
         bloqueado_hasta = DATE_ADD(NOW(), INTERVAL ? SECOND),
         ultimo_evento = NOW()`,
      [k, ventanaSegundos, ventanaSegundos]
    );
    purgarExpiradosOcasionalmente();
    return;
  }

  const prev = store.authRateLimits.get(k);
  const ahora = Date.now();
  store.authRateLimits.set(k, {
    intentos: (prev?.intentos ?? 0) + 1,
    bloqueadoHasta: ahora + ventanaSegundos * 1000,
    ultimoEvento: ahora,
  });
}

/**
 * Indica si `clave` alcanzó el tope de intentos fallidos dentro de su ventana vigente.
 */
export async function estaBloqueadoPorIntentos(clave: string, maxIntentos: number): Promise<boolean> {
  const k = normalizarClave(clave);

  if (isDbConnected()) {
    const [rows]: any = await getPool()!.query(
      'SELECT intentos, (bloqueado_hasta IS NOT NULL AND bloqueado_hasta > NOW()) AS vigente FROM auth_rate_limit WHERE clave = ?',
      [k]
    );
    if (!rows || rows.length === 0) return false;
    return Boolean(rows[0].vigente) && Number(rows[0].intentos) >= maxIntentos;
  }

  const entry = store.authRateLimits.get(k);
  if (!entry) return false;
  if (!entry.bloqueadoHasta || entry.bloqueadoHasta <= Date.now()) {
    store.authRateLimits.delete(k);
    return false;
  }
  return entry.intentos >= maxIntentos;
}

/**
 * Incrementa el contador de fallos de `clave` y renueva la ventana de bloqueo.
 */
export async function registrarFalloIntentos(clave: string, ventanaSegundos: number): Promise<void> {
  const k = normalizarClave(clave);

  if (isDbConnected()) {
    await getPool()!.query(
      `INSERT INTO auth_rate_limit (clave, intentos, bloqueado_hasta, ultimo_evento)
       VALUES (?, 1, DATE_ADD(NOW(), INTERVAL ? SECOND), NOW())
       ON DUPLICATE KEY UPDATE
         intentos = IF(bloqueado_hasta IS NULL OR bloqueado_hasta <= NOW(), 1, intentos + 1),
         bloqueado_hasta = DATE_ADD(NOW(), INTERVAL ? SECOND),
         ultimo_evento = NOW()`,
      [k, ventanaSegundos, ventanaSegundos]
    );
    purgarExpiradosOcasionalmente();
    return;
  }

  const ahora = Date.now();
  const prev = store.authRateLimits.get(k);
  const vigente = prev?.bloqueadoHasta && prev.bloqueadoHasta > ahora;
  store.authRateLimits.set(k, {
    intentos: vigente ? prev.intentos + 1 : 1,
    bloqueadoHasta: ahora + ventanaSegundos * 1000,
    ultimoEvento: ahora,
  });
}

/**
 * Elimina el registro de rate-limit o bloqueo asociado a `clave`.
 */
export async function limpiarRateLimit(clave: string): Promise<void> {
  const k = normalizarClave(clave);

  if (isDbConnected()) {
    await getPool()!.query('DELETE FROM auth_rate_limit WHERE clave = ?', [k]);
    return;
  }

  store.authRateLimits.delete(k);
}
