import { initDatabase, getPool } from '../config/database.js';

// Aplica las migraciones aditivas sobre la base configurada en .env (no borra datos).
const ok = await initDatabase();
console.log(ok ? '[Migrate] Base de datos actualizada.' : '[Migrate] No se pudo actualizar la base.');
await getPool()?.end();
process.exit(ok ? 0 : 1);
