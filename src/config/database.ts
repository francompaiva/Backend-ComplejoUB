import mysql, { Pool } from 'mysql2/promise';
import { ENV, ES_TEST } from './env.js';
import { aplicarMigraciones } from './migraciones.js';

let pool: Pool | null = null;
let conectada = false;
let ultimaVerificacion = 0;
let conexionEnCurso: Promise<boolean> | null = null;
let migracionesAplicadas = false;

// Railway suspende MySQL por inactividad: al despertar puede rechazar las primeras conexiones.
const ESPERA_MAXIMA_MS = 25000;
const PAUSA_ENTRE_INTENTOS_MS = 1500;
const VIGENCIA_VERIFICACION_MS = 20000;

const esperar = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function crearPool(): Pool {
  const opciones = {
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    connectTimeout: 8000,
    // Las columnas DATE se leen como 'YYYY-MM-DD' y los DATETIME/TIMESTAMP en UTC,
    // sin depender de la zona horaria del servidor donde corre Node.
    dateStrings: ['DATE'] as 'DATE'[],
    timezone: 'Z',
  };

  const nuevo = ENV.DB.URI
    ? mysql.createPool({ uri: ENV.DB.URI, ...opciones })
    : mysql.createPool({
        host: ENV.DB.HOST,
        port: ENV.DB.PORT,
        user: ENV.DB.USER,
        password: ENV.DB.PASSWORD,
        database: ENV.DB.NAME,
        ...opciones,
      });

  // NOW() y los TIMESTAMP se evalúan en UTC en todas las conexiones del pool.
  (nuevo as any).on('connection', (conexion: any) => {
    conexion.query("SET time_zone = '+00:00'", () => undefined);
  });
  return nuevo;
}

async function ping(destino: Pool): Promise<void> {
  const connection = await destino.getConnection();
  try {
    await connection.ping();
    connection.release();
  } catch (error) {
    connection.destroy();
    throw error;
  }
}

async function conectarConReintentos(): Promise<boolean> {
  const limite = Date.now() + ESPERA_MAXIMA_MS;
  let ultimoError: any = null;

  do {
    const candidato = crearPool();
    try {
      await ping(candidato);
      if (!migracionesAplicadas) {
        await aplicarMigraciones(candidato);
        migracionesAplicadas = true;
      }
      const anterior = pool;
      pool = candidato;
      conectada = true;
      ultimaVerificacion = Date.now();
      if (anterior) anterior.end().catch(() => undefined);
      console.log('[Database] Conectado exitosamente a MySQL.');
      return true;
    } catch (error: any) {
      ultimoError = error;
      candidato.end().catch(() => undefined);
      await esperar(PAUSA_ENTRE_INTENTOS_MS);
    }
  } while (Date.now() < limite);

  conectada = false;
  console.error(
    `[Database] MySQL no responde (${ultimoError?.code || ''} ${ultimoError?.message || ''}). Se reintentará con la próxima solicitud.`
  );
  return false;
}

/**
 * Garantiza una conexión activa antes de atender una solicitud.
 * Si MySQL estaba suspendido, lo despierta y espera a que responda.
 */
export async function asegurarConexion(): Promise<boolean> {
  if (ES_TEST) return false;
  if (conectada && Date.now() - ultimaVerificacion < VIGENCIA_VERIFICACION_MS) return true;

  if (!conexionEnCurso) {
    conexionEnCurso = (async () => {
      if (conectada && pool) {
        try {
          await ping(pool);
          ultimaVerificacion = Date.now();
          return true;
        } catch {
          // Conexiones vencidas por la suspensión de MySQL: se recrea el pool completo.
          conectada = false;
        }
      }
      return conectarConReintentos();
    })().finally(() => {
      conexionEnCurso = null;
    });
  }
  return conexionEnCurso;
}

export async function initDatabase(): Promise<boolean> {
  return asegurarConexion();
}

const CODIGOS_CONEXION = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
  'PROTOCOL_CONNECTION_LOST', 'ER_SERVER_SHUTDOWN', 'ER_CON_COUNT_ERROR',
]);

export function esErrorDeConexion(error: any): boolean {
  return Boolean(
    error && (CODIGOS_CONEXION.has(error.code) || /closed state|Pool is closed/i.test(String(error.message || '')))
  );
}

/** Obliga a reconectar en la próxima solicitud. */
export function marcarDesconectada(): void {
  conectada = false;
}

/**
 * Indica si los servicios trabajan contra MySQL. Solo las pruebas automatizadas usan memoria:
 * en ejecución real, si MySQL no responde la operación falla y nunca se simula.
 */
export function isDbConnected(): boolean {
  return !ES_TEST;
}

/** Último estado conocido de la conexión, para el chequeo de salud. */
export function estadoConexion(): boolean {
  return conectada;
}

export function getPool(): Pool | null {
  return pool;
}
