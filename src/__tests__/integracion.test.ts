/**
 * Pruebas de integración: levantan la API real contra MySQL y verifican lo que queda guardado.
 *
 * Requieren una base descartable cuyo nombre termine en "_test" (se borra y recrea):
 *   TEST_DB_HOST, TEST_DB_PORT, TEST_DB_USER, TEST_DB_PASSWORD, TEST_DB_NAME
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import mysql, { type Connection } from 'mysql2/promise';

const raiz = path.resolve(import.meta.dirname, '../..');
const DB = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || 3306),
  user: process.env.TEST_DB_USER || 'root',
  password: process.env.TEST_DB_PASSWORD || '',
  database: process.env.TEST_DB_NAME || '',
};
const habilitado = DB.database.endsWith('_test');
const PUERTO = 4567;
const URL_API = `http://127.0.0.1:${PUERTO}/api/v1`;
const CLAVE = 'ClaveDePrueba1';

let db: Connection;
let servidor: ChildProcess;
const tk: Record<string, string> = {};

const dia = (n: number) => new Date(Date.now() - 3 * 3600000 + n * 86400000).toISOString().slice(0, 10);
const q = async (sql: string, p: any[] = []): Promise<any> => (await db.query(sql, p))[0];
async function api(metodo: string, ruta: string, token?: string, body?: unknown) {
  const r = await fetch(URL_API + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j: any = await r.json();
  return { s: r.status, d: j.data, e: j.error?.message as string };
}
const ok = (r: { s: number; e: string }, s = 200) => assert.equal(r.s, s, r.e);

async function arrancar() {
  servidor = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: raiz,
    env: {
      ...process.env, NODE_TEST_CONTEXT: undefined, NODE_ENV: 'development', PORT: String(PUERTO), DATABASE_URL: '', DB_URI: '',
      CORS_ORIGIN: 'https://frontend-complejo-ub.vercel.app',
      DB_HOST: DB.host, DB_PORT: String(DB.port), DB_USER: DB.user, DB_PASSWORD: DB.password, DB_NAME: DB.database,
      JWT_SECRET: 'secreto_solo_para_pruebas', OTP_MASTER_CODE: '',
      SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_USER: 'prueba@prueba.local', SMTP_PASSWORD: 'x',
    } as NodeJS.ProcessEnv,
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${URL_API}/health/db`)).ok) return;
    } catch { /* todavía iniciando */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('La API no respondió');
}

describe('Integración API + MySQL', { skip: !habilitado && 'Definí TEST_DB_NAME terminado en "_test"' }, () => {
  before(async () => {
    const admin = await mysql.createConnection({ ...DB, database: undefined });
    await admin.query(`DROP DATABASE IF EXISTS \`${DB.database}\``);
    await admin.query(`CREATE DATABASE \`${DB.database}\` CHARACTER SET utf8mb4`);
    await admin.end();
    db = await mysql.createConnection({ ...DB, multipleStatements: true, dateStrings: true });
    const leer = (f: string) => readFileSync(path.join(raiz, 'database', f), 'utf8');
    await db.query(leer('schema.sql'));
    for (const b of leer('procedures_and_triggers.sql').replace(/^\s*DELIMITER.*$/gim, '').split('$$')) {
      if (b.replace(/--.*$/gm, '').trim()) await db.query(b);
    }
    await db.query(`SET @SEED_PASSWORD_HASH = '${await bcrypt.hash(CLAVE, 4)}';\n${leer('seeds.sql')}`);
    // Simula la base anterior al cambio: las migraciones deben completarla sin perder datos.
    await db.query('DROP TABLE gol_partido, auth_rate_limit; ALTER TABLE torneo DROP COLUMN premio; ALTER TABLE equipo DROP COLUMN puntos_penalizacion; ALTER TABLE cancha DROP COLUMN eliminada; ALTER TABLE lista_espera DROP COLUMN notificado_at; ALTER TABLE reserva DROP COLUMN saldo_abonado; ALTER TABLE usuario DROP COLUMN otp_intentos');
    await db.query("SET time_zone = '+00:00'");
    await arrancar();
    const cuentas = { sup: 'admin@complejoub.com', adm: 'operador@complejoub.com', arb: 'arbitro@complejoub.com', lucas: 'lucas@gmail.com', mateo: 'mateo@gmail.com', juan: 'juan@gmail.com', diego: 'diego@gmail.com', gonza: 'gonzalo@gmail.com', julian: 'julian@gmail.com', enzo: 'enzo@gmail.com', sanc: 'sancionado@gmail.com' };
    for (const [k, email] of Object.entries(cuentas)) {
      const r = await api('POST', '/auth/login', undefined, { email, contrasena: CLAVE });
      ok(r);
      tk[k] = r.d.token;
    }
  });
  after(async () => {
    servidor?.kill();
    await db?.end();
  });

  let serie = 0;
  const crearTorneo = async (extra: object = {}) => {
    const r = await api('POST', '/torneos', tk.adm, { nombre: `T${++serie}`, deporte: 'Fútbol 5', costo_inscripcion: 0, valor_partido: 0, max_equipos: 8, min_jugadores_equipo: 1, max_jugadores_equipo: 2, fecha_inicio: dia(10), fecha_fin: dia(12), premio: 'Copa', ...extra });
    ok(r, 201);
    return r.d.id as number;
  };
  const inscribir = (token: string, torneoId: number, nombreEquipo: string, players: object[] = []) =>
    api('POST', '/equipos', token, { torneoId, nombreEquipo, players });

  it('Migraciones: completan una base anterior conservando sus datos', async () => {
    assert.equal((await q('SELECT COUNT(*) n FROM equipo WHERE puntos_penalizacion = 0'))[0].n, 4);
    assert.equal((await q('SELECT COUNT(*) n FROM gol_partido'))[0].n, 0);
    assert.equal((await q('SELECT COUNT(*) n FROM auth_rate_limit'))[0].n, 0);
    assert.equal((await q('SELECT COUNT(*) n FROM usuario WHERE otp_intentos = 0'))[0].n, 14);
  });

  it('Seguridad: verificación, datos personales, permisos y errores', async () => {
    const v = await api('POST', '/auth/verificar-codigo', undefined, { email: 'admin@complejoub.com', codigo: 'xxx' });
    ok(v, 409);
    assert.equal(v.d, undefined);
    const eq = await api('GET', '/equipos');
    assert.ok(!/@gmail|dni|telefono/.test(JSON.stringify(eq.d)));
    ok(await api('GET', '/equipos/buscar-jugador/40123456'), 401);
    assert.equal((await api('GET', '/sanciones', tk.lucas)).d.length, 0);
    ok(await api('GET', '/reportes/dashboard', tk.lucas), 403);
    ok(await api('POST', '/canchas', tk.adm, { nombre: 'X', deporte: 'Futbol 5', precio_hora: -1 }), 400);
    ok(await api('POST', '/canchas', tk.adm, { nombre: 'X', deporte: 'Golf', precio_hora: 1 }), 400);
    ok(await api('PUT', '/partidos/abc/estado', tk.adm, { estado: 'SUSPENDIDO' }), 400);
    const cors = await fetch(`${URL_API}/health`, { headers: { Origin: 'https://malicioso.com' } });
    assert.equal(cors.headers.get('access-control-allow-origin'), null);
    const vercelAjeno = await fetch(`${URL_API}/health`, { headers: { Origin: 'https://algo.vercel.app' } });
    assert.equal(vercelAjeno.headers.get('access-control-allow-origin'), null);
    const vercelProd = await fetch(`${URL_API}/health`, { headers: { Origin: 'https://frontend-complejo-ub.vercel.app' } });
    assert.equal(vercelProd.headers.get('access-control-allow-origin'), 'https://frontend-complejo-ub.vercel.app');
  });

  it('Login: refleja inasistencias reales, bloquea cuentas inactivas y fuerza bruta', async () => {
    assert.equal((await api('POST', '/auth/login', undefined, { email: 'mateo@gmail.com', contrasena: CLAVE })).d.user.inasistencias, 1);
    await q("UPDATE usuario SET estado_cuenta = 'Inactiva' WHERE id = 11");
    ok(await api('POST', '/auth/login', undefined, { email: 'rodrigo@gmail.com', contrasena: CLAVE }), 403);
    await q("UPDATE usuario SET estado_cuenta = 'Activa' WHERE id = 11");
    const codigos = [];
    for (let i = 0; i < 9; i++) codigos.push((await api('POST', '/auth/login', undefined, { email: 'nadie@x.com', contrasena: 'mal' })).s);
    assert.deepEqual([codigos[7], codigos[8]], [401, 429]);
  });

  it('Registro: guarda, valida el código real y no penaliza un DNI repetido', async () => {
    const base = { nombre: 'Nuevo', email: 'nuevo@test.com', contrasena: 'secreta1' };
    ok(await api('POST', '/auth/register', undefined, { ...base, dni: '40123456' }), 409);
    ok(await api('POST', '/auth/register', undefined, { ...base, dni: '20111222', rol: 'Administrador' }), 201);
    const [u] = await q("SELECT rol, codigo_verificacion c FROM usuario WHERE email = 'nuevo@test.com'");
    assert.equal(u.rol, 'Cliente');
    ok(await api('POST', '/auth/verificar-codigo', undefined, { email: 'nuevo@test.com', codigo: '123456' === u.c ? '000000' : '123456' }), 400);
    const r = await api('POST', '/auth/verificar-codigo', undefined, { email: 'nuevo@test.com', codigo: u.c });
    ok(r);
    assert.ok(r.d.token && !JSON.stringify(r.d).includes('contrasena'));
  });

  it('RF-02: canchas se crean, editan y eliminan sin perder reservas', async () => {
    const c = await api('POST', '/canchas', tk.adm, { nombre: 'Nueva', deporte: 'Fútbol 5', precio_hora: 10000 });
    ok(c, 201);
    const id = c.d.id;
    ok(await api('PUT', `/canchas/${id}`, tk.adm, { precio_hora: 12345, nombre: 'Editada' }));
    assert.deepEqual(await q('SELECT nombre, precio_hora p FROM cancha WHERE id = ?', [id]), [{ nombre: 'Editada', p: '12345.00' }]);
    const r = await api('POST', '/reservas', tk.lucas, { canchaId: id, fecha: dia(5), hora: '10:00' });
    ok(r, 201);
    ok(await api('DELETE', `/canchas/${id}`, tk.adm), 409);
    const cs = await api('POST', `/reservas/${r.d.id}/cancelar`, tk.sup);
    ok(cs);
    assert.equal(cs.d.aplicaDevolucion, true);
    ok(await api('DELETE', `/canchas/${id}`, tk.adm));
    assert.ok(!(await api('GET', '/canchas/admin/todas', tk.adm)).d.some((x: any) => x.id === id));
    assert.equal((await api('GET', `/canchas/${id}/disponibilidad?fecha=${dia(6)}`)).d.slots[0].estado, 'Mantenimiento');
  });

  it('RF-03: reserva con seña del 30%, sin duplicados y con horarios válidos', async () => {
    const turno = { canchaId: 2, fecha: dia(3), hora: '15:00' };
    const r = await api('POST', '/reservas', tk.lucas, turno);
    ok(r, 201);
    assert.deepEqual(await q('SELECT fecha, hora, monto_total t, monto_sena m FROM reserva WHERE id = ?', [r.d.id]), [{ fecha: dia(3), hora: '15:00:00', t: '16000.00', m: '4800.00' }]);
    ok(await api('POST', '/reservas', tk.mateo, turno), 409);
    for (const mal of [{ hora: '15:30' }, { hora: '03:00' }, { hora: undefined }, { fecha: dia(900) }, { fecha: '2020-01-01' }, { fecha: 'x' }]) {
      ok(await api('POST', '/reservas', tk.mateo, { ...turno, ...mal }), 400);
    }
    ok(await api('POST', '/reservas', tk.arb, { ...turno, hora: '18:00' }), 403);
    ok(await api('POST', '/reservas', tk.sanc, { ...turno, hora: '18:00' }), 403);
    const c = await Promise.all(Array.from({ length: 8 }, (_, i) => api('POST', '/reservas', i % 2 ? tk.lucas : tk.mateo, { canchaId: 3, fecha: dia(4), hora: '16:00' })));
    assert.deepEqual(c.map((x) => x.s).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
  });

  it('RF-04 / RF-24: cancelación, devolución y prioridad de la lista de espera', async () => {
    const turno = { canchaId: 2, fecha: dia(3), hora: '15:00' };
    const id = (await q("SELECT id FROM reserva WHERE fk_cancha_id = 2 AND fecha = ? AND hora = '15:00:00'", [dia(3)]))[0].id;
    ok(await api('POST', '/lista-espera', tk.mateo, turno), 201);
    const espJuan = await api('POST', '/lista-espera', tk.juan, turno);
    ok(espJuan, 201);
    assert.equal(espJuan.d.posicion, 2);
    ok(await api('POST', '/lista-espera', tk.mateo, turno), 400);
    ok(await api('POST', '/lista-espera', tk.lucas, turno), 400);
    ok(await api('POST', '/lista-espera', tk.sanc, turno), 403);
    ok(await api('POST', '/lista-espera', tk.mateo, { ...turno, hora: '21:00' }), 409);
    ok(await api('POST', '/lista-espera', tk.mateo, { ...turno, fecha: '2020-01-01' }), 400);
    ok(await api('POST', `/reservas/${id}/cancelar`, tk.mateo, {}), 403);
    const c = await api('POST', `/reservas/${id}/cancelar`, tk.lucas, {});
    ok(c);
    assert.equal(c.d.montoSenaDevuelto, 4800);
    const [n] = await q('SELECT mensaje FROM notificacion WHERE fk_usuario_id = 5 ORDER BY id DESC LIMIT 1');
    assert.match(n.mensaje, /\d{2}\/\d{2}\/\d{4} a las 15:00/);
    ok(await api('POST', '/reservas', tk.lucas, turno), 409);
    const mias = (await api('GET', '/lista-espera/mis-esperas', tk.mateo)).d;
    assert.equal(mias.length, 1);
    assert.equal(mias[0].prioridad_vigente, 1);
    // Si renuncia, la prioridad pasa al siguiente
    ok(await api('DELETE', `/lista-espera/${mias[0].id}`, tk.mateo));
    ok(await api('POST', '/reservas', tk.mateo, turno), 409);
    ok(await api('POST', '/reservas', tk.juan, turno), 201);
    assert.equal((await q('SELECT estado FROM lista_espera WHERE id = ?', [espJuan.d.id]))[0].estado, 'ASIGNADO');
  });

  it('RF-05: inasistencias, suspensión y asistencia', async () => {
    const ins = async (u: number, n: number, e = 'CONFIRMADA') =>
      (await q("INSERT INTO reserva (fk_usuario_id, fk_cancha_id, fecha, hora, monto_total, monto_sena, sena_abonada, estado) VALUES (?, 8, ?, '10:00:00', 100, 30, 1, ?)", [u, dia(n), e])).insertId;
    ok(await api('POST', `/reservas/${await ins(8, -2)}/cancelar`, tk.gonza, {}), 409);
    for (let i = 3; i < 6; i++) {
      const id = await ins(8, -i);
      ok(await api('PUT', `/reservas/${id}/inasistencia`, tk.adm));
      ok(await api('POST', `/reservas/${id}/cancelar`, tk.gonza, {}), 409);
      ok(await api('PUT', `/reservas/${id}/asistencia`, tk.adm), 409);
    }
    const [u] = await q('SELECT inasistencias i, estado_cuenta e, TIMESTAMPDIFF(HOUR, NOW(), suspension_hasta) h FROM usuario WHERE id = 8');
    assert.equal(u.i, 3);
    assert.equal(u.e, 'Suspendida');
    assert.ok(u.h >= 335 && u.h <= 336);
    ok(await api('POST', '/reservas', tk.gonza, { canchaId: 2, fecha: dia(3), hora: '20:00' }), 403);
    ok(await api('PUT', `/reservas/${await ins(9, 9)}/asistencia`, tk.adm), 409);
    ok(await api('PUT', `/reservas/${await ins(9, -9, 'CANCELADA')}/asistencia`, tk.adm), 409);
    ok(await api('PUT', `/reservas/${await ins(5, -9)}/asistencia`, tk.adm));
    assert.equal((await q('SELECT inasistencias i FROM usuario WHERE id = 5'))[0].i, 0);
    await q("UPDATE usuario SET estado_cuenta = 'Activa', suspension_hasta = NULL, inasistencias = 0 WHERE id = 8");
  });

  it('RF-07: torneos con fechas válidas, edición y premio propio', async () => {
    for (const f of [{ fecha_inicio: dia(0) }, { fecha_inicio: dia(20), fecha_fin: dia(5) }, { costo_inscripcion: -1 }, { deporte: 'Golf' }, { max_equipos: 1 }]) {
      ok(await api('POST', '/torneos', tk.adm, { nombre: 'T', deporte: 'Futbol 5', costo_inscripcion: 1, valor_partido: 1, max_equipos: 4, fecha_inicio: dia(10), fecha_fin: dia(12), ...f }), 400);
    }
    const id = await crearTorneo();
    ok(await api('PUT', `/torneos/${id}`, tk.adm, { nombre: 'Editado', premio: 'Trofeo', fecha_fin: dia(30) }));
    assert.deepEqual(await q('SELECT nombre, premio, fecha_fin f FROM torneo WHERE id = ?', [id]), [{ nombre: 'Editado', premio: 'Trofeo', f: dia(30) }]);
    ok(await api('PUT', `/torneos/${id}`, tk.lucas, { nombre: 'X' }), 403);
    ok(await api('DELETE', `/torneos/${id}`, tk.adm));
  });

  it('RF-08/14/15/16: inscripción con invitaciones', async () => {
    const t = await crearTorneo();
    const e1 = await inscribir(tk.lucas, t, 'E1', [{ dni: '40123456', position: 'Arquero' }, { dni: '41229400', position: 'Delantero' }]);
    ok(e1, 201);
    assert.deepEqual((await q('SELECT fk_usuario_id u, estado_invitacion e FROM equipo_jugador WHERE fk_equipo_id = ? ORDER BY 1', [e1.d.id])), [{ u: 4, e: 'ACEPTADA' }, { u: 5, e: 'PENDIENTE' }]);
    ok(await inscribir(tk.mateo, t, 'E2'), 409);
    // Nadie puede hacerse pasar por capitán declarándolo en la nómina
    ok(await inscribir(tk.juan, t, 'E3', [{ dni: '42110339', position: 'Arquero' }, { dni: '40887652', position: 'Arquero', isCaptain: true }, { dni: '38109223', position: 'Arquero', isCaptain: true }]), 400);
    const e2 = await inscribir(tk.juan, t, 'E2');
    ok(e2, 201);
    ok(await api('POST', `/equipos/${e2.d.id}/invitar`, tk.lucas, { dni: '40887652' }), 403);
    ok(await api('POST', `/equipos/${e2.d.id}/invitar`, tk.juan, { dni: '40887652' }));
    ok(await api('POST', `/equipos/${e2.d.id}/invitar`, tk.juan, { dni: '38109223' }), 400);
    ok(await api('POST', `/equipos/invitaciones/${e2.d.id}/responder`, tk.diego, { respuesta: 'RECHAZADA' }));
    ok(await api('POST', `/equipos/invitaciones/${e2.d.id}/responder`, tk.diego, { respuesta: 'ACEPTADA' }), 409);
    ok(await api('POST', `/equipos/${e2.d.id}/invitar`, tk.juan, { emailUsuario: 'diego@gmail.com' }));
    ok(await api('POST', `/equipos/invitaciones/${e2.d.id}/responder`, tk.diego, { respuesta: 'ACEPTADA' }));
    ok(await api('POST', `/equipos/invitaciones/${e2.d.id}/responder`, tk.juan, { respuesta: 'RECHAZADA' }), 409);
    ok(await api('POST', `/equipos/invitaciones/${e1.d.id}/responder`, tk.mateo, { respuesta: 'cualquiera' }), 400);
    assert.equal((await api('GET', '/equipos/mis-equipos', tk.juan)).d.find((x: any) => x.equipo_id === e2.d.id).plantel.length, 2);
    ok(await api('DELETE', `/equipos/${e1.d.id}`, tk.adm));
    assert.equal((await q('SELECT COUNT(*) n FROM equipo WHERE fk_torneo_id = ?', [t]))[0].n, 1);
  });

  it('RF-08: inscripciones simultáneas respetan el cupo sin errores internos', async () => {
    const t = await crearTorneo({ max_equipos: 2 });
    const r = await Promise.all(['lucas', 'mateo', 'juan', 'diego', 'gonza'].map((k) => inscribir(tk[k], t, k)));
    assert.deepEqual(r.map((x) => x.s).sort(), [201, 201, 400, 400, 400], r.map((x) => x.e).join());
    await q('DELETE FROM torneo WHERE id = ?', [t]);
  });

  it('RF-09: fixture completo para 2 a 16 equipos y exige planteles confirmados', async () => {
    for (const [deporte, n] of [['Futbol 5', 2], ['Futbol 5', 3], ['Futbol 5', 5], ['Futbol 5', 8], ['Padel', 16], ['Futbol 11', 14]] as const) {
      const t = await crearTorneo({ deporte, nombre: `${deporte} ${n}`, max_equipos: 32, ...(deporte === 'Padel' ? { min_jugadores_equipo: 2 } : {}) });
      for (let i = 0; i < n; i++) {
        const { insertId } = await q('INSERT INTO equipo (fk_torneo_id, fk_capitan_id, nombre) VALUES (?, 4, ?)', [t, `t${i}`]);
        await q("INSERT INTO usuario (nombre, email, contrasena_hash, rol) VALUES ('x', ?, 'x', 'Cliente')", [`f${t}_${i}@x.com`]);
        await q("INSERT INTO equipo_jugador (fk_equipo_id, fk_usuario_id, estado_invitacion) SELECT ?, id, 'ACEPTADA' FROM usuario WHERE email = ?", [insertId, `f${t}_${i}@x.com`]);
        await q("INSERT INTO usuario (nombre, email, contrasena_hash, rol) VALUES ('y', ?, 'x', 'Cliente')", [`g${t}_${i}@x.com`]);
        await q("INSERT INTO equipo_jugador (fk_equipo_id, fk_usuario_id, estado_invitacion) SELECT ?, id, 'ACEPTADA' FROM usuario WHERE email = ?", [insertId, `g${t}_${i}@x.com`]);
      }
      const f = await api('POST', `/torneos/${t}/generar-fixture`, tk.adm, {});
      ok(f);
      const cruces = new Set(f.d.partidos.filter((p: any) => p.visitanteId).map((p: any) => [p.localId, p.visitanteId].sort((a: number, b: number) => a - b).join('-')));
      assert.equal(cruces.size, (n * (n - 1)) / 2);
      const libres = f.d.partidos.filter((p: any) => !p.visitanteId).map((p: any) => p.localId);
      assert.equal(new Set(libres).size, n % 2 ? n : 0);
      for (const p of f.d.partidos) assert.ok([0, 6].includes(new Date(`${p.fecha}T00:00:00Z`).getUTCDay()));
      const [tor] = await q("SELECT estado, fecha_fin >= (SELECT MAX(fecha) FROM partido WHERE fk_torneo_id = ?) okf FROM torneo WHERE id = ?", [t, t]);
      assert.deepEqual(tor, { estado: 'EN_CURSO', okf: 1 });
      await q('DELETE FROM torneo WHERE id = ?', [t]);
    }
    const t = await crearTorneo({ min_jugadores_equipo: 2 });
    ok(await inscribir(tk.lucas, t, 'A', [{ dni: '40123456', position: 'Arquero' }, { dni: '41229400', position: 'Arquero' }]), 201);
    ok(await inscribir(tk.juan, t, 'B', [{ dni: '42110339', position: 'Arquero' }, { dni: '40887652', position: 'Arquero' }]), 201);
    const r = await api('POST', `/torneos/${t}/generar-fixture`, tk.adm, {});
    ok(r, 409);
    assert.match(r.e, /confirmados/);
    ok(await api('DELETE', `/torneos/${t}`, tk.adm));
  });

  it('RF-10/11/17/18/19/21: partidos, resultados, goleadores, estados y penalizaciones', async () => {
    const t = await crearTorneo();
    const equipos: number[] = [];
    for (const k of ['lucas', 'mateo', 'juan']) equipos.push((await inscribir(tk[k], t, k)).d.id);
    ok(await api('POST', `/torneos/${t}/generar-fixture`, tk.adm, {}));
    assert.ok((await q("SELECT COUNT(*) n FROM notificacion WHERE titulo = 'Fixture Publicado'"))[0].n >= 3);
    const ps = await q('SELECT * FROM partido WHERE fk_torneo_id = ? AND fk_equipo_visitante_id IS NOT NULL ORDER BY numero_fecha', [t]);
    const [p1, p2, p3] = ps;

    ok(await api('PUT', '/partidos/99999/asignar-arbitro', tk.adm, { arbitroId: 2 }), 404);
    assert.equal((await q('SELECT COUNT(*) n FROM audit_log WHERE entidad_id = 99999'))[0].n, 0);
    ok(await api('PUT', `/partidos/${p1.id}/asignar-arbitro`, tk.adm, { arbitroId: 4 }), 400);
    ok(await api('PUT', `/partidos/${p1.id}/asignar-arbitro`, tk.adm, { arbitroId: 2 }));
    await q('UPDATE partido SET fecha = ?, fk_cancha_id = 2, fk_equipo_local_id = fk_equipo_local_id WHERE id = ?', [p1.fecha, p2.id]);
    ok(await api('PUT', `/partidos/${p2.id}/asignar-arbitro`, tk.adm, { arbitroId: 2 }), 409);

    // Estados
    ok(await api('PUT', `/partidos/${p1.id}/estado`, tk.adm, { estado: 'DISPUTADO' }), 400);
    ok(await api('PUT', `/partidos/${p1.id}/estado`, tk.adm, { estado: 'SUSPENDIDO' }));
    const turno = { canchaId: p1.fk_cancha_id, fecha: p1.fecha, hora: p1.hora };
    const res = await api('POST', '/reservas', tk.julian, turno);
    ok(res, 201);
    ok(await api('PUT', `/partidos/${p1.id}/estado`, tk.adm, { estado: 'PROGRAMADO' }), 409);
    ok(await api('POST', `/reservas/${res.d.id}/cancelar`, tk.julian, {}));
    ok(await api('PUT', `/partidos/${p1.id}/estado`, tk.adm, { estado: 'PROGRAMADO' }));
    ok(await api('POST', '/reservas', tk.julian, turno), 409);
    ok(await api('PUT', `/partidos/${p3.id}/reprogramar`, tk.adm, { canchaId: 1, fecha: '2026-10-25', hora: '19:00' }), 400);
    const domingo = new Date(`${p3.fecha}T00:00:00Z`);
    domingo.setUTCDate(domingo.getUTCDate() + (domingo.getUTCDay() === 6 ? 8 : 7));
    ok(await api('PUT', `/partidos/${p3.id}/reprogramar`, tk.adm, { canchaId: 1, fecha: domingo.toISOString().slice(0, 10), hora: '11:00' }));
    assert.equal((await q('SELECT estado FROM partido WHERE id = ?', [p3.id]))[0].estado, 'REPROGRAMADO');

    // Resultados
    const L = p1.fk_equipo_local_id;
    const jug = (await q('SELECT fk_usuario_id u FROM equipo_jugador WHERE fk_equipo_id = ?', [L]))[0].u;
    ok(await api('PUT', `/partidos/${p1.id}/resultado`, tk.arb, { golesLocal: 2, golesVisitante: 0 }), 409);
    const jugado = (id: number, n: number) => q('UPDATE partido SET fecha = ? WHERE id = ?', [dia(-n), id]);
    await jugado(p1.id, 1);
    ok(await api('PUT', `/partidos/${p1.id}/resultado`, tk.arb, { golesLocal: 1, golesVisitante: 0, goleadores: [{ jugadorId: jug, equipoId: L, cantidad: 2 }] }), 400);
    ok(await api('PUT', `/partidos/${p1.id}/resultado`, tk.arb, {
      golesLocal: 2, golesVisitante: 0, observaciones: 'Acta', goleadores: [{ jugadorId: jug, equipoId: L, cantidad: 2 }],
      tarjetas: [{ jugadorId: jug, equipoId: L, tipo: 'AMARILLA', minuto: 10 }],
    }));
    assert.equal((await q("SELECT COUNT(*) n FROM notificacion WHERE fk_usuario_id = ? AND titulo = 'Tarjeta Amarilla'", [jug]))[0].n, 1);
    const est = (await api('GET', `/torneos/${t}/estadisticas`)).d;
    assert.equal(est.goleadores[0].goles, 2);
    assert.equal(est.tarjetas[0].amarillas, 1);
    ok(await api('PUT', `/partidos/${p1.id}/resultado`, tk.arb, { golesLocal: 5, golesVisitante: 0 }), 409);
    // El superadmin corrige: conserva observaciones y descarta goleadores incompatibles
    ok(await api('PUT', `/partidos/${p1.id}/resultado`, tk.sup, { golesLocal: 1, golesVisitante: 1 }));
    assert.equal((await q('SELECT observaciones o FROM partido WHERE id = ?', [p1.id]))[0].o, 'Acta');
    assert.equal((await q('SELECT COUNT(*) n FROM gol_partido WHERE fk_partido_id = ?', [p1.id]))[0].n, 0);
    const puntos = async (id: number) => (await api('GET', `/torneos/${t}/posiciones`)).d.find((e: any) => e.id === id).puntos;
    assert.equal(await puntos(L), 1);
    ok(await api('PUT', `/equipos/${L}/penalizacion`, tk.lucas, { puntos: 3, motivo: 'No se presentó' }), 403);
    ok(await api('PUT', `/equipos/${L}/penalizacion`, tk.adm, { puntos: 3, motivo: 'No se presentó' }));
    assert.equal(await puntos(L), -2);
    ok(await api('PUT', `/partidos/${p1.id}/resultado`, tk.adm, { golesLocal: 3, golesVisitante: 1 }));
    assert.equal(await puntos(L), 0);
    assert.equal((await api('GET', '/sanciones', tk.adm)).d[0].tipo_sancion, 'Penalización de puntos');

    // El torneo finaliza al disputarse todos los partidos
    await jugado(p2.id, 2);
    await jugado(p3.id, 3);
    ok(await api('PUT', `/partidos/${p2.id}/resultado`, tk.adm, { golesLocal: 0, golesVisitante: 1 }));
    ok(await api('PUT', `/partidos/${p3.id}/resultado`, tk.adm, { golesLocal: 0, golesVisitante: 0 }));
    assert.equal((await q('SELECT estado FROM torneo WHERE id = ?', [t]))[0].estado, 'FINALIZADO');
    assert.ok((await api('GET', '/equipos/mis-estadisticas', tk.lucas)).d.partidosJugados >= 2);
  });

  it('RF-11: tenis y pádel por sets, sin empates ni goleadores', async () => {
    for (const x of [{ max_jugadores_equipo: 4 }, { min_jugadores_equipo: 1 }]) {
      ok(await api('POST', '/torneos', tk.adm, { nombre: 'PX', deporte: 'Padel', costo_inscripcion: 1, valor_partido: 1, max_equipos: 4, fecha_inicio: dia(10), fecha_fin: dia(12), ...x }), 400);
    }
    const t = await crearTorneo({ deporte: 'Padel', min_jugadores_equipo: 2 });
    for (const [cap, dniCap, comp, dni] of [['lucas', '40123456', 'mateo', '41229400'], ['juan', '42110339', 'diego', '40887652']]) {
      const e = await inscribir(tk[cap], t, cap, [{ dni: dniCap, position: 'Drive' }, { dni, position: 'Drive' }]);
      ok(e, 201);
      ok(await api('POST', `/equipos/invitaciones/${e.d.id}/responder`, tk[comp], { respuesta: 'ACEPTADA' }));
      ok(await api('POST', `/equipos/${e.d.id}/invitar`, tk[cap], { dni: '41554912' }), 400);
      assert.equal((await q('SELECT COUNT(dorsal) n FROM equipo_jugador WHERE fk_equipo_id = ?', [e.d.id]))[0].n, 0);
    }
    ok(await api('POST', `/torneos/${t}/generar-fixture`, tk.adm, {}));
    const [p] = await q('SELECT * FROM partido WHERE fk_torneo_id = ?', [t]);
    await q('UPDATE partido SET fecha = ? WHERE id = ?', [dia(-1), p.id]);
    for (const [a, b] of [[1, 1], [2, 2], [3, 0], [1, 0]]) ok(await api('PUT', `/partidos/${p.id}/resultado`, tk.adm, { golesLocal: a, golesVisitante: b }), 400);
    ok(await api('PUT', `/partidos/${p.id}/resultado`, tk.adm, { golesLocal: 2, golesVisitante: 1 }));
    const [c] = (await api('GET', `/torneos/${t}/posiciones`)).d;
    assert.deepEqual([c.nombre, c.puntos, c.diferencia_goles], [(await q('SELECT nombre FROM equipo WHERE id = ?', [p.fk_equipo_local_id]))[0].nombre, 3, 1]);
  });

  it('Cancelar un torneo suspende sus partidos, libera turnos y bloquea resultados', async () => {
    const t = await crearTorneo();
    await inscribir(tk.lucas, t, 'A');
    await inscribir(tk.juan, t, 'B');
    ok(await api('POST', `/torneos/${t}/generar-fixture`, tk.adm, {}));
    const [p] = await q('SELECT * FROM partido WHERE fk_torneo_id = ?', [t]);
    ok(await api('PUT', `/torneos/${t}/cancelar`, tk.adm, { motivo: 'Lluvia' }));
    ok(await api('POST', '/reservas', tk.julian, { canchaId: p.fk_cancha_id, fecha: p.fecha, hora: p.hora }), 201);
    ok(await api('PUT', `/partidos/${p.id}/resultado`, tk.adm, { golesLocal: 1, golesVisitante: 0 }), 409);
    assert.ok((await q("SELECT COUNT(*) n FROM notificacion WHERE titulo = 'Torneo Cancelado'"))[0].n >= 2);
  });

  it('RF-20/23/25/26: sanciones, notificaciones, reportes y auditoría', async () => {
    ok(await api('POST', '/sanciones', tk.adm, { usuarioId: 9999, tipoSancion: 'Obs', descripcion: 'd' }), 404);
    ok(await api('POST', '/sanciones', tk.arb, { usuarioId: 5, tipoSancion: 'Obs', descripcion: 'd' }), 403);
    ok(await api('POST', '/sanciones', tk.adm, { usuarioId: 5, tipoSancion: 'Obs', descripcion: 'd' }), 201);
    assert.equal((await q("SELECT COUNT(*) n FROM audit_log WHERE accion = 'REGISTRAR_SANCION'"))[0].n, 1);
    ok(await api('PUT', '/notificaciones/marcar-todas', tk.lucas));
    assert.equal((await q('SELECT COUNT(*) n FROM notificacion WHERE fk_usuario_id = 4 AND leida = 0'))[0].n, 0);
    const d = (await api('GET', '/reportes/dashboard', tk.adm)).d;
    assert.equal(d.reservasHoy, (await q("SELECT COUNT(*) n FROM reserva WHERE fecha = ? AND estado IN ('CONFIRMADA','FINALIZADA','INASISTENCIA')", [dia(0)]))[0].n);
    assert.equal(d.cuentasSuspendidas, 1);
    assert.equal(d.ocupacionPorDeporte.length, 5);
    assert.ok((await api('GET', '/reportes/auditoria?limite=5', tk.adm)).d.every((a: any) => a.admin_nombre));
  });

  it('Administración: altas, promociones y revocaciones', async () => {
    ok(await api('POST', '/admin/crear-admin', tk.sup, { nombre: 'A', email: 'a2@t.com', contrasena: '1', dni: '22333444', rol: 'Arbitro' }), 400);
    ok(await api('POST', '/admin/crear-admin', tk.sup, { nombre: 'A', email: 'a2@t.com', contrasena: 'segura1', dni: '22333444', rol: 'Arbitro' }), 201);
    const activo = await crearTorneo();
    ok(await inscribir(tk.lucas, activo, 'Activo'), 201);
    ok(await api('POST', '/admin/promover', tk.sup, { email: 'lucas@gmail.com', rol: 'Arbitro' }), 409);
    ok(await api('DELETE', `/torneos/${activo}`, tk.adm));
    ok(await api('POST', '/admin/promover', tk.sup, { email: 'a2@t.com', rol: 'Administrador' }));
    ok(await api('POST', '/admin/crear-admin', tk.adm, {}), 403);
  });

  it('Reservas: límites por cliente y cobro del saldo', async () => {
    const f = dia(40);
    ok(await api('POST', '/reservas', tk.enzo, { canchaId: 7, fecha: f, hora: '09:00' }), 201);
    ok(await api('POST', '/reservas', tk.enzo, { canchaId: 8, fecha: f, hora: '09:00' }), 409);
    const par = await Promise.all([5, 6, 7, 8].map((c, i) => api('POST', '/reservas', tk.enzo, { canchaId: c, fecha: f, hora: `${10 + i}:00` })));
    assert.deepEqual(par.map((x) => x.s).sort(), [201, 201, 409, 409]);
    const { insertId } = await q("INSERT INTO reserva (fk_usuario_id, fk_cancha_id, fecha, hora, monto_total, monto_sena, sena_abonada) VALUES (10, 8, ?, '11:00:00', 1000, 300, 1)", [dia(-20)]);
    ok(await api('PUT', `/reservas/${insertId}/saldo`, tk.adm), 409);
    ok(await api('PUT', `/reservas/${insertId}/asistencia`, tk.adm, {}));
    ok(await api('PUT', `/reservas/${insertId}/saldo`, tk.enzo), 403);
    ok(await api('PUT', `/reservas/${insertId}/saldo`, tk.adm));
    ok(await api('PUT', `/reservas/${insertId}/saldo`, tk.adm), 409);
    assert.ok((await api('GET', '/reportes/dashboard', tk.adm)).d.saldosCobrados >= 700);
  });

  it('Equipos: el capitán administra su plantel y solo inscriben clientes', async () => {
    const t = await crearTorneo({ max_jugadores_equipo: 4 });
    ok(await inscribir(tk.adm, t, 'Admin'), 403);
    const e = await inscribir(tk.lucas, t, 'Plantel');
    ok(e, 201);
    ok(await api('POST', `/equipos/${e.d.id}/invitar`, tk.lucas, { dni: '41229400', dorsal: 10 }), 409);
    ok(await api('POST', `/equipos/${e.d.id}/invitar`, tk.lucas, { dni: '41229400', dorsal: 7 }));
    await q("UPDATE usuario SET estado_cuenta = 'Suspendida', suspension_hasta = DATE_ADD(NOW(), INTERVAL 5 DAY) WHERE id = 5");
    ok(await api('POST', `/equipos/invitaciones/${e.d.id}/responder`, tk.mateo, { respuesta: 'ACEPTADA' }), 403);
    ok(await api('PUT', '/admin/clientes/5/levantar-suspension', tk.lucas), 403);
    ok(await api('PUT', '/admin/clientes/5/levantar-suspension', tk.adm));
    assert.equal((await api('GET', '/admin/clientes', tk.adm)).d.find((c: any) => c.id === 5).estado_cuenta, 'Activa');
    ok(await api('DELETE', `/equipos/${e.d.id}/jugadores/5`, tk.juan), 403);
    ok(await api('DELETE', `/equipos/${e.d.id}/jugadores/4`, tk.lucas), 400);
    ok(await api('DELETE', `/equipos/${e.d.id}/jugadores/5`, tk.lucas));
    ok(await api('PUT', '/auth/dni', tk.lucas, { dni: '40123999' }), 409);
    ok(await api('DELETE', `/equipos/${e.d.id}`, tk.juan), 403);
    ok(await api('DELETE', `/equipos/${e.d.id}`, tk.lucas));
    ok(await api('DELETE', `/torneos/${t}`, tk.adm));
  });

  it('Actas: límite de tarjetas, anulación y espera al final del partido', async () => {
    const t = await crearTorneo();
    const a = await inscribir(tk.lucas, t, 'A');
    await inscribir(tk.juan, t, 'B');
    ok(await api('PUT', `/torneos/${t}/cancelar`, tk.adm, {}), 409);
    ok(await api('POST', `/torneos/${t}/generar-fixture`, tk.adm, {}));
    assert.ok((await api('GET', '/equipos/mis-partidos', tk.lucas)).d.some((x: any) => x.mi_equipo === 'A'));
    const [p] = await q('SELECT * FROM partido WHERE fk_torneo_id = ?', [t]);
    const ahora = new Date(Date.now() - 3 * 3600000 - 30 * 60000);
    await q('UPDATE partido SET fecha = ?, hora = ?, fk_cancha_id = NULL WHERE id = ?', [ahora.toISOString().slice(0, 10), ahora.toISOString().slice(11, 19), p.id]);
    ok(await api('PUT', `/partidos/${p.id}/resultado`, tk.adm, { golesLocal: 1, golesVisitante: 0 }), 409);
    await q('UPDATE partido SET fecha = ? WHERE id = ?', [dia(-1), p.id]);
    const tarjeta = (tipo: string, minuto: number) => ({ jugadorId: 4, equipoId: a.d.id, tipo, minuto });
    ok(await api('PUT', `/partidos/${p.id}/resultado`, tk.adm, { golesLocal: 1, golesVisitante: 0, tarjetas: [1, 2, 3].map((m) => tarjeta('AMARILLA', m)) }), 400);
    ok(await api('PUT', `/partidos/${p.id}/resultado`, tk.adm, { golesLocal: 1, golesVisitante: 0, tarjetas: [tarjeta('AMARILLA', 1), tarjeta('AMARILLA', 2), tarjeta('ROJA', 2)] }));
    const s = await q('SELECT id FROM sancion WHERE fk_partido_id = ? ORDER BY id', [p.id]);
    assert.equal(s.length, 3);
    ok(await api('DELETE', `/sanciones/${s[0].id}`, tk.lucas), 403);
    ok(await api('DELETE', `/sanciones/${s[0].id}`, tk.adm));
    assert.equal((await q('SELECT COUNT(*) n FROM sancion WHERE fk_partido_id = ?', [p.id]))[0].n, 2);
  });

  it('Recordatorio: un único aviso por partido próximo', async () => {
    const t = await crearTorneo();
    await inscribir(tk.lucas, t, 'A');
    await inscribir(tk.juan, t, 'B');
    ok(await api('POST', `/torneos/${t}/generar-fixture`, tk.adm, {}));
    const m = new Date(Date.now() - 3 * 3600000 + 24 * 3600000).toISOString();
    await q('UPDATE partido SET fecha = ?, hora = ?, fk_cancha_id = NULL WHERE fk_torneo_id = ?', [m.slice(0, 10), m.slice(11, 13) + ':00:00', t]);
    const [x] = await Promise.all([1, 2, 3].map(() => api('GET', '/notificaciones', tk.lucas)));
    ok(x);
    assert.equal((await q("SELECT COUNT(*) n FROM notificacion WHERE fk_usuario_id = 4 AND tipo = 'TorneoRecordatorio'"))[0].n, 1);
    ok(await api('PUT', `/torneos/${t}/cancelar`, tk.adm, { motivo: 'fin' }));
  });

  it('Cuenta: perfil, cambio y recuperación de contraseña', async () => {
    ok(await api('PUT', '/auth/perfil', tk.julian, { nombre: 'Julián A.', telefono: '11 2222-3333' }));
    ok(await api('PUT', '/auth/perfil', tk.julian, { nombre: 'x', telefono: '' }), 400);
    ok(await api('PUT', '/auth/contrasena', tk.julian, { actual: 'mal', nueva: 'NuevaClave1' }), 400);
    ok(await api('PUT', '/auth/contrasena', tk.julian, { actual: CLAVE, nueva: '123' }), 400);
    ok(await api('PUT', '/auth/contrasena', tk.julian, { actual: CLAVE, nueva: 'NuevaClave1' }));
    ok(await api('POST', '/auth/login', undefined, { email: 'julian@gmail.com', contrasena: CLAVE }), 401);
    ok(await api('POST', '/auth/login', undefined, { email: 'julian@gmail.com', contrasena: 'NuevaClave1' }));
    ok(await api('POST', '/auth/restablecer', undefined, { email: 'enzo@gmail.com', codigo: '123456', contrasena: 'Otra12345' }), 400);
    const inexistente = await api('POST', '/auth/recuperar', undefined, { email: 'no@existe.com' });
    const real = await api('POST', '/auth/recuperar', undefined, { email: 'enzo@gmail.com' });
    assert.deepEqual(inexistente, real);
    // El personal no puede recuperar la contraseña por correo, aunque la respuesta sea la misma
    for (const email of ['admin@complejoub.com', 'operador@complejoub.com', 'arbitro@complejoub.com']) {
      assert.deepEqual(await api('POST', '/auth/recuperar', undefined, { email }), real);
      assert.equal((await q('SELECT codigo_verificacion c FROM usuario WHERE email = ?', [email]))[0].c, null);
      await q("UPDATE usuario SET codigo_verificacion = '654321', codigo_expiracion = DATE_ADD(NOW(), INTERVAL 10 MINUTE) WHERE email = ?", [email]);
      ok(await api('POST', '/auth/restablecer', undefined, { email, codigo: '654321', contrasena: 'Intrusa123' }), 400);
      ok(await api('POST', '/auth/login', undefined, { email, contrasena: CLAVE }));
    }
    // Reiniciar el servidor entre la solicitud y el restablecimiento no debe invalidar códigos vigentes
    servidor.kill();
    await new Promise((r) => setTimeout(r, 800));
    await arrancar();
    const [{ c }] = await q("SELECT codigo_verificacion c FROM usuario WHERE email = 'enzo@gmail.com'");
    ok(await api('POST', '/auth/restablecer', undefined, { email: 'enzo@gmail.com', codigo: c === '000000' ? '111111' : '000000', contrasena: 'Otra12345' }), 400);
    ok(await api('POST', '/auth/restablecer', undefined, { email: 'enzo@gmail.com', codigo: c, contrasena: 'Otra12345' }));
    ok(await api('POST', '/auth/restablecer', undefined, { email: 'enzo@gmail.com', codigo: c, contrasena: 'Otra99999' }), 400);
    ok(await api('POST', '/auth/login', undefined, { email: 'enzo@gmail.com', contrasena: 'Otra12345' }));
  });

  it('Vencimientos: suspensión cumplida, torneos pasados y prioridad de lista de espera', async () => {
    await q("UPDATE usuario SET estado_cuenta = 'Suspendida', inasistencias = 3, suspension_hasta = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = 9");
    await q("UPDATE usuario SET estado_cuenta = 'Suspendida', inasistencias = 3, suspension_hasta = DATE_ADD(NOW(), INTERVAL 1 HOUR) WHERE id = 8");
    const abierto = await crearTorneo();
    const curso = await crearTorneo();
    await q('UPDATE torneo SET fecha_inicio = ?, fecha_fin = ? WHERE id = ?', [dia(-9), dia(-1), abierto]);
    await q("UPDATE torneo SET estado = 'EN_CURSO', fecha_inicio = ?, fecha_fin = ? WHERE id = ?", [dia(-9), dia(-1), curso]);
    const vigente = await crearTorneo();
    const f = dia(50);
    await q("INSERT INTO lista_espera (fk_usuario_id, fk_cancha_id, fecha, hora, estado, notificado_at) VALUES (6, 6, ?, '10:00:00', 'NOTIFICADO', DATE_SUB(NOW(), INTERVAL 31 MINUTE)), (7, 6, ?, '10:00:00', 'PENDIENTE', NULL)", [f, f]);
    // Reiniciar la API fuerza la sincronización sin esperar el intervalo
    servidor.kill();
    await new Promise((r) => setTimeout(r, 800));
    await arrancar();
    ok(await api('GET', '/canchas'));
    assert.deepEqual(await q('SELECT estado_cuenta e, inasistencias i FROM usuario WHERE id IN (8, 9) ORDER BY id'), [{ e: 'Suspendida', i: 3 }, { e: 'Activa', i: 0 }]);
    assert.deepEqual((await q('SELECT estado FROM torneo WHERE id IN (?) ORDER BY id', [[abierto, curso, vigente]])).map((x: any) => x.estado), ['CANCELADO', 'FINALIZADO', 'INSCRIPCION_ABIERTA']);
    assert.deepEqual((await q("SELECT estado FROM lista_espera WHERE fecha = ? ORDER BY fk_usuario_id", [f])).map((x: any) => x.estado), ['CANCELADO', 'NOTIFICADO']);
    ok(await api('POST', '/reservas', tk.lucas, { canchaId: 6, fecha: f, hora: '10:00' }), 409);
    ok(await api('POST', '/reservas', tk.diego, { canchaId: 6, fecha: f, hora: '10:00' }), 201);
  });
});
