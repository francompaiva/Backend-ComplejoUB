/** Inserta la misma notificación para varios usuarios usando la conexión o transacción recibida. */
export async function notificar(
  db: any,
  usuarioIds: Array<number | string | null | undefined>,
  titulo: string,
  mensaje: string,
  tipo: string
): Promise<void> {
  const ids = [...new Set(usuarioIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return;
  await db.query('INSERT INTO notificacion (fk_usuario_id, titulo, mensaje, tipo) VALUES ?', [
    ids.map((id) => [id, titulo, mensaje, tipo]),
  ]);
}

/** Jugadores confirmados de los equipos indicados. */
export async function jugadoresDeEquipos(db: any, equipoIds: Array<number | null>): Promise<number[]> {
  const ids = equipoIds.filter((id): id is number => id !== null);
  if (ids.length === 0) return [];
  const [rows]: any = await db.query(
    "SELECT DISTINCT fk_usuario_id AS id FROM equipo_jugador WHERE fk_equipo_id IN (?) AND estado_invitacion = 'ACEPTADA'",
    [ids]
  );
  return rows.map((r: any) => Number(r.id));
}

export async function auditar(
  db: any,
  usuarioId: number,
  accion: string,
  entidad: string,
  entidadId: number | null,
  detalles?: unknown
): Promise<void> {
  await db.query(
    'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, ?, ?, ?, ?)',
    [usuarioId, accion, entidad, entidadId, detalles === undefined ? null : JSON.stringify(detalles)]
  );
}
