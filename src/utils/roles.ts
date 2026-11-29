/** El Superadministrador hereda todos los permisos del Administrador. */
export function esRolAdmin(rol?: string | null): boolean {
  return rol === 'Administrador' || rol === 'Superadministrador';
}
