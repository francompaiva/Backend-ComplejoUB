import type { Pool } from 'mysql2/promise';

/**
 * Migraciones idempotentes: agregan columnas o tablas que falten y ajustan el límite de
 * jugadores de los torneos abiertos de pádel y tenis. Nunca borran datos. Se aplican al conectar y con "npm run db:migrate".
 */
const COLUMNAS: Array<{ tabla: string; columna: string; definicion: string }> = [
  { tabla: 'torneo', columna: 'premio', definicion: 'VARCHAR(255) NULL' },
  { tabla: 'equipo', columna: 'puntos_penalizacion', definicion: 'INT NOT NULL DEFAULT 0' },
  { tabla: 'cancha', columna: 'eliminada', definicion: 'BOOLEAN NOT NULL DEFAULT false' },
  { tabla: 'reserva', columna: 'saldo_abonado', definicion: 'BOOLEAN NOT NULL DEFAULT false' },
  { tabla: 'lista_espera', columna: 'notificado_at', definicion: 'DATETIME NULL' },
  { tabla: 'usuario', columna: 'otp_intentos', definicion: 'INT NOT NULL DEFAULT 0' },
];

const TABLA_GOLES = `
  CREATE TABLE IF NOT EXISTS gol_partido (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    fk_partido_id BIGINT NOT NULL,
    fk_equipo_id BIGINT NOT NULL,
    fk_usuario_id BIGINT NOT NULL,
    cantidad INT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_gol_cantidad CHECK (cantidad > 0),
    CONSTRAINT uq_gol_partido_jugador UNIQUE (fk_partido_id, fk_usuario_id),
    CONSTRAINT fk_gol_partido FOREIGN KEY (fk_partido_id) REFERENCES partido(id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_gol_equipo FOREIGN KEY (fk_equipo_id) REFERENCES equipo(id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_gol_usuario FOREIGN KEY (fk_usuario_id) REFERENCES usuario(id) ON DELETE CASCADE ON UPDATE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const TABLA_AUTH_RATE_LIMIT = `
  CREATE TABLE IF NOT EXISTS auth_rate_limit (
    clave VARCHAR(180) PRIMARY KEY,
    intentos INT NOT NULL DEFAULT 0,
    bloqueado_hasta DATETIME NULL,
    ultimo_evento DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_rate_limit_intentos CHECK (intentos >= 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

export async function aplicarMigraciones(pool: Pool): Promise<string[]> {
  const aplicadas: string[] = [];

  const existe = async (sql: string, params: string[]) => {
    const [rows]: any = await pool.query(sql, params);
    return Number(rows[0].cnt) > 0;
  };
  const hayTabla = (tabla: string) =>
    existe('SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [tabla]);
  const hayIndice = (tabla: string, indice: string) =>
    existe('SELECT COUNT(*) AS cnt FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?', [tabla, indice]);

  if (!(await hayTabla('usuario'))) {
    throw new Error('La base no tiene el esquema instalado. Ejecutá "npm run db:setup".');
  }

  for (const { tabla, columna, definicion } of COLUMNAS) {
    const presente = await existe(
      'SELECT COUNT(*) AS cnt FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
      [tabla, columna]
    );
    if (presente) continue;
    try {
      await pool.query(`ALTER TABLE ${tabla} ADD COLUMN ${columna} ${definicion}`);
    } catch (error: any) {
      // Otra instancia pudo agregarla al mismo tiempo durante un despliegue.
      if (error?.code !== 'ER_DUP_FIELDNAME') throw error;
    }
    aplicadas.push(`${tabla}.${columna}`);
  }

  if (!(await hayTabla('gol_partido'))) {
    await pool.query(TABLA_GOLES);
    aplicadas.push('gol_partido');
  }

  if (!(await hayTabla('auth_rate_limit'))) {
    await pool.query(TABLA_AUTH_RATE_LIMIT);
    await pool.query('CREATE INDEX idx_auth_rate_limit_bloqueado ON auth_rate_limit(bloqueado_hasta)');
    aplicadas.push('auth_rate_limit');
  }

  // Permite volver a reservar turnos cancelados en bases con el esquema anterior.
  if (await hayIndice('reserva', 'uq_cancha_fecha_hora')) {
    if (!(await hayIndice('reserva', 'idx_reserva_cancha'))) {
      await pool.query('ALTER TABLE reserva ADD INDEX idx_reserva_cancha (fk_cancha_id)');
    }
    await pool.query('ALTER TABLE reserva DROP INDEX uq_cancha_fecha_hora');
    aplicadas.push('reserva.uq_cancha_fecha_hora');
  }

  // Pádel se juega en parejas y tenis en single o dobles: rige también para los torneos abiertos.
  const [limites]: any = await pool.query(
    `UPDATE torneo SET max_jugadores_equipo = 2, min_jugadores_equipo = IF(deporte = 'Padel', 2, 1)
     WHERE deporte IN ('Padel', 'Tenis') AND estado = 'INSCRIPCION_ABIERTA' AND max_jugadores_equipo > 2`
  );
  if (limites.affectedRows > 0) aplicadas.push(`limites de ${limites.affectedRows} torneo(s) de pádel/tenis`);

  if (aplicadas.length > 0) console.log(`[Database] Migraciones aplicadas: ${aplicadas.join(', ')}`);
  return aplicadas;
}
