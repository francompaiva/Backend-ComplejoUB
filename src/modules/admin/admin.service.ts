import bcrypt from 'bcryptjs';
import { isDbConnected, getPool } from '../../config/database.js';
import { store, UsuarioModel } from '../../config/in-memory-store.js';
import { enTransaccion } from '../../utils/transaccion.js';
import { auditar, notificar } from '../../utils/notificar.js';
import { AppError } from '../../middlewares/error.middleware.js';

export class AdminService {
  async getAdministradores() {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows] = await pool.query(
        `SELECT id, nombre, email, dni, rol, telefono, estado_cuenta, email_verificado, created_at 
         FROM usuario 
         WHERE rol IN ('Administrador', 'Superadministrador', 'Arbitro') 
         ORDER BY (rol = 'Superadministrador') DESC, (rol = 'Administrador') DESC, nombre ASC`
      );
      return rows;
    } else {
      return store.usuarios
        .filter(u => u.rol === 'Administrador' || u.rol === 'Superadministrador' || u.rol === 'Arbitro')
        .map(({ contrasena_hash, ...u }) => u);
    }
  }

  async promoverUsuario(email: string, promotedById: number, targetRole: 'Administrador' | 'Arbitro' = 'Administrador') {
    if (!email) throw new AppError('El email es obligatorio', 400);

    if (isDbConnected()) {
      const pool = getPool()!;
      const [users]: any = await pool.query('SELECT * FROM usuario WHERE email = ?', [email]);
      if (!users || users.length === 0) {
        throw new AppError('No existe ningún usuario registrado con ese correo', 404);
      }
      const user = users[0];
      if (user.rol === 'Superadministrador') {
        throw new AppError('El Superadministrador no puede ser modificado', 400);
      }
      if (user.rol === targetRole) {
        throw new AppError(`El usuario ya tiene el rol ${targetRole}`, 409);
      }
      if (!user.email_verificado) {
        throw new AppError('El usuario todavía no verificó su correo', 409);
      }
      // Un árbitro no puede integrar planteles de torneos abiertos o en curso.
      if (targetRole === 'Arbitro') {
        const [participa]: any = await pool.query(
          `SELECT 1 FROM equipo_jugador ej JOIN equipo e ON e.id = ej.fk_equipo_id JOIN torneo t ON t.id = e.fk_torneo_id
           WHERE ej.fk_usuario_id = ? AND ej.estado_invitacion <> 'RECHAZADA' AND t.estado IN ('INSCRIPCION_ABIERTA', 'EN_CURSO') LIMIT 1`,
          [user.id]
        );
        if (participa.length > 0) throw new AppError('El usuario integra un equipo de un torneo activo y no puede ser árbitro', 409);
      }

      await pool.query('UPDATE usuario SET rol = ? WHERE id = ?', [targetRole, user.id]);
      await pool.query(
        'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "PROMOVER_USUARIO", "usuario", ?, ?)',
        [promotedById, user.id, JSON.stringify({ email: user.email, nuevoRol: targetRole })]
      );

      return {
        id: user.id,
        nombre: user.nombre,
        email: user.email,
        rol: targetRole,
      };
    } else {
      const user = store.usuarios.find(u => u.email.toLowerCase() === email.toLowerCase());
      if (!user) throw new AppError('No existe ningún usuario registrado con ese correo', 404);
      if (user.rol === 'Superadministrador') throw new AppError('El Superadministrador no puede ser modificado', 400);

      user.rol = targetRole;
      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: promotedById,
        accion: 'PROMOVER_USUARIO',
        entidad_afectada: 'usuario',
        entidad_id: user.id,
        detalles: JSON.stringify({ email: user.email, nuevoRol: targetRole }),
        ip_address: null,
        created_at: new Date().toISOString(),
      });

      const { contrasena_hash, ...safeUser } = user;
      return safeUser;
    }
  }

  async crearAdministrador(data: { nombre: string; email: string; contrasena: string; dni?: string; documento?: string; telefono?: string; rol?: 'Administrador' | 'Arbitro' }, createdById: number) {
    const nombre = String(data.nombre ?? '').trim();
    const email = String(data.email ?? '').trim().toLowerCase();
    const { contrasena, telefono } = data;
    const rol = data.rol || 'Administrador';
    const rawDni = data.dni || (data as any).documento || '';
    const dni = String(rawDni).replace(/\D/g, '').trim();

    if (!nombre || !email || !contrasena) {
      throw new AppError('Nombre, email y contraseña son obligatorios', 400);
    }

    if (!dni) {
      throw new AppError('El DNI es obligatorio para dar de alta autoridades y personal oficial', 400);
    }

    if (dni.length < 7 || dni.length > 8) {
      throw new AppError('El DNI debe contener exactamente 7 u 8 dígitos numéricos', 400);
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      throw new AppError('Formato de email inválido', 400);
    }

    if (typeof contrasena !== 'string' || contrasena.length < 6) {
      throw new AppError('La contraseña debe tener al menos 6 caracteres', 400);
    }

    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(contrasena, salt);

    if (isDbConnected()) {
      const pool = getPool()!;
      // Validar unicidad de DNI
      const [existingDni]: any = await pool.query(
        'SELECT id FROM usuario WHERE REPLACE(REPLACE(dni, ".", ""), " ", "") = ?',
        [dni]
      );
      if (existingDni && existingDni.length > 0) {
        throw new AppError('El DNI ingresado ya se encuentra registrado por otro usuario en el sistema', 409);
      }

      const [existing]: any = await pool.query('SELECT id FROM usuario WHERE email = ?', [email]);
      if (existing && existing.length > 0) {
        throw new AppError('Ese correo ya está registrado en el sistema', 409);
      }

      const [result]: any = await pool.query(
        'INSERT INTO usuario (nombre, email, contrasena_hash, dni, rol, telefono, email_verificado) VALUES (?, ?, ?, ?, ?, ?, true)',
        [nombre, email, hash, dni, rol, telefono || null]
      );

      await pool.query(
        'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "CREAR_USUARIO", "usuario", ?, ?)',
        [createdById, result.insertId, JSON.stringify({ nombre, email, dni, rol })]
      );

      return {
        id: result.insertId,
        nombre,
        email,
        dni,
        rol,
      };
    } else {
      const existingDni = store.usuarios.find(u => u.dni && String(u.dni).replace(/\D/g, '') === dni);
      if (existingDni) throw new AppError('El DNI ingresado ya se encuentra registrado por otro usuario en el sistema', 409);

      const existing = store.usuarios.find(u => u.email.toLowerCase() === email.toLowerCase());
      if (existing) throw new AppError('Ese correo ya está registrado en el sistema', 409);

      const newId = store.usuarios.length > 0 ? Math.max(...store.usuarios.map(u => u.id)) + 1 : 1;
      const newAdmin: UsuarioModel = {
        id: newId,
        nombre,
        email,
        contrasena_hash: hash,
        dni,
        rol,
        inasistencias: 0,
        estado_cuenta: 'Activa',
        suspension_hasta: null,
        telefono,
        email_verificado: true,
        created_at: new Date().toISOString(),
      };
      store.usuarios.push(newAdmin);

      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: createdById,
        accion: 'CREAR_USUARIO',
        entidad_afectada: 'usuario',
        entidad_id: newId,
        detalles: JSON.stringify({ nombre, email, dni, rol }),
        ip_address: null,
        created_at: new Date().toISOString(),
      });

      const { contrasena_hash, ...safeAdmin } = newAdmin;
      return safeAdmin;
    }
  }

  async revocarAdministrador(targetId: number, revokedById: number) {
    if (targetId === revokedById) {
      throw new AppError('No puedes revocar tus propios privilegios', 400);
    }

    if (isDbConnected()) {
      const pool = getPool()!;
      const [users]: any = await pool.query('SELECT * FROM usuario WHERE id = ?', [targetId]);
      if (!users || users.length === 0) throw new AppError('Administrador no encontrado', 404);
      const user = users[0];
      if (user.rol === 'Superadministrador') {
        throw new AppError('No se puede degradar al Superadministrador titular', 403);
      }
      if (user.rol === 'Cliente') {
        throw new AppError('El usuario no tiene permisos para revocar', 409);
      }
      // Los partidos pendientes de un árbitro revocado quedan sin designar.
      if (user.rol === 'Arbitro') {
        await pool.query(
          "UPDATE partido SET fk_arbitro_id = NULL WHERE fk_arbitro_id = ? AND estado <> 'DISPUTADO'",
          [targetId]
        );
      }

      await pool.query('UPDATE usuario SET rol = "Cliente" WHERE id = ?', [targetId]);
      await pool.query(
        'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "REVOCAR_ADMIN", "usuario", ?, ?)',
        [revokedById, targetId, JSON.stringify({ email: user.email, rolAnterior: user.rol, nuevoRol: 'Cliente' })]
      );

      return { success: true, message: `Permisos revocados. ${user.nombre} ahora es Cliente.` };
    } else {
      const user = store.usuarios.find(u => u.id === targetId);
      if (!user) throw new AppError('Administrador no encontrado', 404);
      if (user.rol === 'Superadministrador') throw new AppError('No se puede degradar al Superadministrador titular', 403);

      user.rol = 'Cliente';
      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: revokedById,
        accion: 'REVOCAR_ADMIN',
        entidad_afectada: 'usuario',
        entidad_id: targetId,
        detalles: JSON.stringify({ email: user.email, rolAnterior: 'Administrador', nuevoRol: 'Cliente' }),
        ip_address: null,
        created_at: new Date().toISOString(),
      });

      return { success: true, message: `Permisos revocados. ${user.nombre} ahora es Cliente.` };
    }
  }

  /** Clientes registrados, con su situación de asistencia (alcance 4.2) */
  async getClientes() {
    const [rows]: any = await getPool()!.query(
      `SELECT u.id, u.nombre, u.email, u.dni, u.telefono, u.inasistencias, u.estado_cuenta, u.suspension_hasta,
              u.email_verificado, u.created_at,
              (SELECT COUNT(*) FROM reserva r WHERE r.fk_usuario_id = u.id AND r.estado <> 'CANCELADA') AS reservas
       FROM usuario u WHERE u.rol = 'Cliente' ORDER BY (u.estado_cuenta = 'Suspendida') DESC, u.nombre`
    );
    return rows;
  }

  async levantarSuspension(id: number, adminId: number) {
    return enTransaccion(async (conn) => {
      const [rows]: any = await conn.query('SELECT estado_cuenta, nombre FROM usuario WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) throw new AppError('Usuario no encontrado', 404);
      if (rows[0].estado_cuenta !== 'Suspendida') throw new AppError('La cuenta no está suspendida', 409);
      await conn.query("UPDATE usuario SET estado_cuenta = 'Activa', suspension_hasta = NULL, inasistencias = 0 WHERE id = ?", [id]);
      await notificar(conn, [id], 'Suspensión Levantada', 'La administración levantó tu suspensión. Ya podés volver a reservar.', 'Sancion');
      await auditar(conn, adminId, 'LEVANTAR_SUSPENSION', 'usuario', id, { nombre: rows[0].nombre });
      return { id, estado_cuenta: 'Activa' };
    });
  }
}

export const adminService = new AdminService();
