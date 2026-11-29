import { randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { ENV } from '../../config/env.js';
import { AppError } from '../../middlewares/error.middleware.js';
import { isDbConnected, getPool } from '../../config/database.js';
import { store, UsuarioModel } from '../../config/in-memory-store.js';
import { emailService } from '../email/email.service.js';

export interface RegisterDTO {
  nombre: string;
  email: string;
  contrasena: string;
  dni: string;
  rol?: 'Cliente' | 'Administrador' | 'Arbitro' | 'Superadministrador';
  telefono?: string;
}

export interface LoginDTO {
  email: string;
  contrasena: string;
}

const otpRequestTimestamps = new Map<string, number>();
const loginFallidos = new Map<string, { cantidad: number; hasta: number }>();
const MAX_LOGIN_FALLIDOS = 8;
const BLOQUEO_LOGIN_MS = 15 * 60 * 1000;
const cambioFallidos = new Map<number, { cantidad: number; hasta: number }>();
const recuperacionEnviada = new Map<string, number>();
const recuperacionIntentos = new Map<string, number>();
const otpVerificationAttempts = new Map<string, number>();

export class AuthService {
  private async notificarCodigoOtp(email: string, nombre: string, codigo: string) {
    try {
      return await emailService.enviarCodigoVerificacion(email, nombre, codigo);
    } catch (err: any) {
      console.warn(`[authService] Advertencia al despachar código OTP a ${email}: ${err?.message}`);
      return {
        success: false,
        delivered: false,
        isSandbox: false,
        message: err?.message || 'Error al despachar correo',
      };
    }
  }

  async register(data: RegisterDTO) {
    const nombre = (data.nombre || (data as any).name || '').trim();
    const email = (data.email || '').trim();
    const contrasena = data.contrasena || (data as any).password || '';
    const telefono = (data.telefono || (data as any).phone || '').trim();
    const rawDni = data.dni || (data as any).documento || '';
    const dni = String(rawDni).replace(/\D/g, '').trim();
    // Seguridad y RBAC: En el registro público el rol siempre se restringe estrictamente a 'Cliente'.
    // La asignación de roles administrativos está restringida al endpoint protegido de administración.
    const rol = 'Cliente';

    if (!nombre || !email || !contrasena) {
      throw new AppError('Nombre, email y contraseña son obligatorios', 400);
    }

    if (!dni) {
      throw new AppError('El DNI es obligatorio para registrarse en Complejo Deportivo UB', 400);
    }

    if (dni.length < 7 || dni.length > 8) {
      throw new AppError('El DNI debe contener exactamente 7 u 8 dígitos numéricos sin letras, puntos ni símbolos', 400);
    }

    const emailTrimmed = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(emailTrimmed)) {
      throw new AppError('Formato de email inválido (debe contener @ y dominio válido, ej: nombre@correo.com)', 400);
    }

    if (contrasena.length < 6) {
      throw new AppError('La contraseña debe tener al menos 6 caracteres', 400);
    }

    // Rate limiting: máximo 1 solicitud cada 60 segundos por correo
    const lastRequest = otpRequestTimestamps.get(emailTrimmed);
    const now = Date.now();
    if (lastRequest && (now - lastRequest) < 60000) {
      const waitSecs = Math.ceil((60000 - (now - lastRequest)) / 1000);
      throw new AppError(`Debes esperar ${waitSecs} segundos antes de solicitar otro código de verificación.`, 429);
    }

    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(contrasena, salt);

    // Generar código OTP de 6 dígitos con expiración de 15 minutos
    const codigo = randomInt(100000, 1000000).toString();
    const expiracion = new Date(Date.now() + 15 * 60 * 1000);

    // Se registra recién cuando los datos son válidos, para no penalizar un intento rechazado.
    const registrarSolicitud = () => {
      otpRequestTimestamps.set(emailTrimmed, now);
      otpVerificationAttempts.set(emailTrimmed, 0);
    };

    if (isDbConnected()) {
      const pool = getPool()!;

      // Validar unicidad de DNI en MySQL
      const [existingDni]: any = await pool.query(
        'SELECT id, email, email_verificado FROM usuario WHERE REPLACE(REPLACE(dni, ".", ""), " ", "") = ?',
        [dni]
      );
      if (existingDni && existingDni.length > 0) {
        const matchUser = existingDni[0];
        if (matchUser.email.toLowerCase() !== emailTrimmed) {
          throw new AppError('El DNI ingresado ya se encuentra registrado por otro usuario en el sistema', 409);
        }
      }

      const [existing]: any = await pool.query('SELECT id, email_verificado FROM usuario WHERE email = ?', [emailTrimmed]);
      if (existing && existing.length > 0) {
        if (!existing[0].email_verificado) {
          // Si el usuario ya existía pero no verificó su correo, actualizamos contraseña, DNI, datos y código OTP
          await pool.query(
            'UPDATE usuario SET nombre = ?, contrasena_hash = ?, dni = ?, telefono = ?, codigo_verificacion = ?, codigo_expiracion = ? WHERE id = ?',
            [nombre, hash, dni, telefono || null, codigo, expiracion, existing[0].id]
          );
          registrarSolicitud();
          const emailRes = await this.notificarCodigoOtp(emailTrimmed, nombre, codigo);
          return {
            requiresVerification: true,
            email: emailTrimmed,
            emailDelivered: emailRes.delivered,
            isSandbox: emailRes.isSandbox,
            message: emailRes.delivered
              ? 'Registro actualizado. Te enviamos un nuevo código de activación de 6 dígitos a tu casilla de correo.'
              : (emailRes.isSandbox
                  ? 'Registro actualizado (Modo Pruebas): Se generó tu código de activación.'
                  : 'Registro actualizado, pero el servidor SMTP no pudo entregar el correo en tu casilla.'),
          };
        }
        throw new AppError('El correo electrónico ya se encuentra registrado y activo', 409);
      }

      await pool.query(
        `INSERT INTO usuario (nombre, email, contrasena_hash, dni, rol, telefono, email_verificado, codigo_verificacion, codigo_expiracion) 
         VALUES (?, ?, ?, ?, ?, ?, false, ?, ?)`,
        [nombre, emailTrimmed, hash, dni, rol, telefono || null, codigo, expiracion]
      );

      registrarSolicitud();
      const emailRes = await this.notificarCodigoOtp(emailTrimmed, nombre, codigo);

      return {
        requiresVerification: true,
        email: emailTrimmed,
        emailDelivered: emailRes.delivered,
        isSandbox: emailRes.isSandbox,
        message: emailRes.delivered
          ? 'Registro iniciado. Te enviamos un código de 6 dígitos para verificar tu cuenta.'
          : (emailRes.isSandbox
              ? 'Registro iniciado (Modo Pruebas): Se generó tu código de verificación.'
              : 'Registro iniciado, pero el servidor SMTP no pudo entregar el correo en tu casilla.'),
      };
    } else {
      // Validar unicidad de DNI en memoria
      const existingDni = store.usuarios.find(u => u.dni && String(u.dni).replace(/\D/g, '') === dni);
      if (existingDni && existingDni.email.toLowerCase() !== emailTrimmed) {
        throw new AppError('El DNI ingresado ya se encuentra registrado por otro usuario en el sistema', 409);
      }

      const existing = store.usuarios.find(u => u.email.toLowerCase() === emailTrimmed);
      if (existing) {
        if (!existing.email_verificado) {
          existing.nombre = nombre;
          existing.contrasena_hash = hash;
          existing.dni = dni;
          if (telefono) existing.telefono = telefono;
          existing.codigo_verificacion = codigo;
          existing.codigo_expiracion = expiracion.toISOString();
          registrarSolicitud();
          const emailRes = await this.notificarCodigoOtp(emailTrimmed, nombre, codigo);
          return {
            requiresVerification: true,
            email: emailTrimmed,
            emailDelivered: emailRes.delivered,
            isSandbox: emailRes.isSandbox,
            message: emailRes.delivered
              ? 'Registro actualizado. Te enviamos un nuevo código de activación de 6 dígitos a tu casilla de correo.'
              : (emailRes.isSandbox
                  ? 'Registro actualizado (Modo Pruebas): Se generó tu código de activación.'
                  : 'Registro actualizado, pero el servidor SMTP no pudo entregar el correo en tu casilla.'),
          };
        }
        throw new AppError('El correo electrónico ya se encuentra registrado', 409);
      }

      const newId = store.usuarios.length > 0 ? Math.max(...store.usuarios.map(u => u.id)) + 1 : 1;
      const newUser: UsuarioModel = {
        id: newId,
        nombre,
        email: emailTrimmed,
        contrasena_hash: hash,
        dni,
        rol,
        inasistencias: 0,
        estado_cuenta: 'Activa',
        suspension_hasta: null,
        telefono,
        email_verificado: false,
        codigo_verificacion: codigo,
        codigo_expiracion: expiracion.toISOString(),
        created_at: new Date().toISOString(),
      };
      store.usuarios.push(newUser);

      registrarSolicitud();
      const emailRes = await this.notificarCodigoOtp(emailTrimmed, nombre, codigo);

      return {
        requiresVerification: true,
        email: emailTrimmed,
        emailDelivered: emailRes.delivered,
        isSandbox: emailRes.isSandbox,
        message: emailRes.delivered
          ? 'Registro iniciado. Te enviamos un código de 6 dígitos para verificar tu cuenta.'
          : (emailRes.isSandbox
              ? 'Registro iniciado (Modo Pruebas): Se generó tu código de verificación.'
              : 'Registro iniciado, pero el servidor SMTP no pudo entregar el correo en tu casilla.'),
      };
    }
  }

  async verificarCodigo(email: string, codigo: string) {
    if (!email || !codigo) {
      throw new AppError('El email y el código de verificación son requeridos', 400);
    }

    const emailTrimmed = email.trim().toLowerCase();
    const codigoTrimmed = codigo.trim();

    // Límite de 5 intentos fallidos por código
    const currentAttempts = otpVerificationAttempts.get(emailTrimmed) || 0;
    if (currentAttempts >= 5) {
      throw new AppError('Has superado el límite máximo de 5 intentos fallidos. Solicita un nuevo código de verificación.', 429);
    }

    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query('SELECT * FROM usuario WHERE email = ?', [emailTrimmed]);
      if (!rows || rows.length === 0) {
        throw new AppError('Usuario no encontrado', 404);
      }
      const user = rows[0];

      if (user.email_verificado) {
        // Una cuenta activa solo obtiene sesión mediante login con contraseña.
        throw new AppError('La cuenta ya se encuentra verificada. Iniciá sesión con tu contraseña.', 409);
      }

      // Soporte para bypass maestro universal de test/evaluación (configurable vía OTP_MASTER_CODE)
      const masterCode = ENV.AUTH?.OTP_MASTER_CODE;
      const isMasterCode = !!masterCode && codigoTrimmed === masterCode;
      const isCodeValid = user.codigo_verificacion === codigoTrimmed;
      const isExpired = user.codigo_expiracion && new Date(user.codigo_expiracion) < new Date();

      if (!isMasterCode && (!isCodeValid || isExpired)) {
        const nextAttempts = currentAttempts + 1;
        otpVerificationAttempts.set(emailTrimmed, nextAttempts);
        const remaining = Math.max(0, 5 - nextAttempts);
        if (nextAttempts >= 5) {
          throw new AppError('Has superado el límite máximo de 5 intentos fallidos. Solicita un nuevo código de verificación.', 429);
        }
        throw new AppError(`Código de verificación inválido o expirado. Te quedan ${remaining} intento(s).`, 400);
      }

      await pool.query(
        'UPDATE usuario SET email_verificado = true, codigo_verificacion = NULL, codigo_expiracion = NULL WHERE id = ?',
        [user.id]
      );

      otpVerificationAttempts.delete(emailTrimmed);
      otpRequestTimestamps.delete(emailTrimmed);

      const token = this.generateToken(user.id, user.email, user.rol);
      return {
        user: {
          id: user.id,
          nombre: user.nombre,
          email: user.email,
          dni: user.dni || null,
          rol: user.rol,
          inasistencias: user.inasistencias,
          estado_cuenta: user.estado_cuenta,
        },
        token,
        message: '¡Cuenta verificada exitosamente!',
      };
    } else {
      const user = store.usuarios.find(u => u.email.toLowerCase() === emailTrimmed);
      if (!user) throw new AppError('Usuario no encontrado', 404);

      if (user.email_verificado) {
        // Una cuenta activa solo obtiene sesión mediante login con contraseña.
        throw new AppError('La cuenta ya se encuentra verificada. Iniciá sesión con tu contraseña.', 409);
      }

      const masterCode = ENV.AUTH?.OTP_MASTER_CODE;
      const isMasterCode = !!masterCode && codigoTrimmed === masterCode;
      const isCodeValid = user.codigo_verificacion === codigoTrimmed;
      const isExpired = user.codigo_expiracion && new Date(user.codigo_expiracion) < new Date();

      if (!isMasterCode && (!isCodeValid || isExpired)) {
        const nextAttempts = currentAttempts + 1;
        otpVerificationAttempts.set(emailTrimmed, nextAttempts);
        const remaining = Math.max(0, 5 - nextAttempts);
        if (nextAttempts >= 5) {
          throw new AppError('Has superado el límite máximo de 5 intentos fallidos. Solicita un nuevo código de verificación.', 429);
        }
        throw new AppError(`Código de verificación inválido o expirado. Te quedan ${remaining} intento(s).`, 400);
      }

      user.email_verificado = true;
      user.codigo_verificacion = null;
      user.codigo_expiracion = null;

      otpVerificationAttempts.delete(emailTrimmed);
      otpRequestTimestamps.delete(emailTrimmed);

      const token = this.generateToken(user.id, user.email, user.rol);
      const { contrasena_hash, ...safeUser } = user;
      return {
        user: safeUser,
        token,
        message: '¡Cuenta verificada exitosamente!',
      };
    }
  }

  async reenviarCodigo(email: string) {
    if (!email) throw new AppError('El email es obligatorio', 400);
    const emailTrimmed = email.trim().toLowerCase();

    // Rate limiting: máximo 1 solicitud cada 60 segundos por correo
    const lastRequest = otpRequestTimestamps.get(emailTrimmed);
    const now = Date.now();
    if (lastRequest && (now - lastRequest) < 60000) {
      const waitSecs = Math.ceil((60000 - (now - lastRequest)) / 1000);
      throw new AppError(`Debes esperar ${waitSecs} segundos antes de solicitar otro código de verificación.`, 429);
    }

    const codigo = randomInt(100000, 1000000).toString();
    const expiracion = new Date(Date.now() + 15 * 60 * 1000);

    otpRequestTimestamps.set(emailTrimmed, now);
    otpVerificationAttempts.set(emailTrimmed, 0);

    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query('SELECT * FROM usuario WHERE email = ?', [emailTrimmed]);
      if (!rows || rows.length === 0) throw new AppError('Usuario no encontrado', 404);
      const user = rows[0];
      if (user.email_verificado) throw new AppError('La cuenta ya se encuentra verificada. Iniciá sesión.', 409);

      await pool.query(
        'UPDATE usuario SET codigo_verificacion = ?, codigo_expiracion = ? WHERE id = ?',
        [codigo, expiracion, user.id]
      );

      const emailRes = await this.notificarCodigoOtp(emailTrimmed, user.nombre, codigo);
      return {
        success: true,
        emailDelivered: emailRes.delivered,
        isSandbox: emailRes.isSandbox,
        message: emailRes.delivered
          ? 'Nuevo código enviado exitosamente a tu correo.'
          : (emailRes.isSandbox
              ? 'Nuevo código generado (Modo Pruebas).'
              : 'Nuevo código generado, pero el servidor SMTP no pudo entregar el correo.'),
      };
    } else {
      const user = store.usuarios.find(u => u.email.toLowerCase() === emailTrimmed);
      if (!user) throw new AppError('Usuario no encontrado', 404);

      user.codigo_verificacion = codigo;
      user.codigo_expiracion = expiracion.toISOString();

      const emailRes = await this.notificarCodigoOtp(emailTrimmed, user.nombre, codigo);
      return {
        success: true,
        emailDelivered: emailRes.delivered,
        isSandbox: emailRes.isSandbox,
        message: emailRes.delivered
          ? 'Nuevo código enviado exitosamente a tu correo.'
          : (emailRes.isSandbox
              ? 'Nuevo código generado (Modo Pruebas).'
              : 'Nuevo código generado, pero el servidor SMTP no pudo entregar el correo.'),
      };
    }
  }

  async login(data: LoginDTO, ip = '') {
    const email = (data.email || '').trim();
    const contrasena = data.contrasena || (data as any).password || '';
    if (!email || !contrasena) {
      throw new AppError('Email y contraseña son obligatorios', 400);
    }

    const emailTrimmed = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(emailTrimmed)) {
      throw new AppError('El formato de correo no es válido. Debe contener @ y un dominio (.com, .edu, etc.)', 400);
    }

    // Protección contra fuerza bruta: 8 intentos fallidos bloquean el ingreso por 15 minutos
    const ahora = Date.now();
    const clave = `${emailTrimmed}|${ip}`;
    const fallos = loginFallidos.get(clave);
    if (fallos && fallos.hasta <= ahora) loginFallidos.delete(clave);
    else if (fallos && fallos.cantidad >= MAX_LOGIN_FALLIDOS) {
      throw new AppError('Demasiados intentos fallidos. Aguardá 15 minutos antes de volver a intentar.', 429);
    }
    const registrarFallo = () => {
      if (loginFallidos.size > 5000) loginFallidos.clear();
      loginFallidos.set(clave, {
        cantidad: (loginFallidos.get(clave)?.cantidad ?? 0) + 1,
        hasta: ahora + BLOQUEO_LOGIN_MS,
      });
    };

    let user: any = null;

    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query('SELECT * FROM usuario WHERE email = ?', [emailTrimmed]);
      if (rows && rows.length > 0) user = rows[0];
    } else {
      user = store.usuarios.find(u => u.email.toLowerCase() === emailTrimmed);
    }

    if (!user) {
      registrarFallo();
      throw new AppError('No existe una cuenta registrada con este correo electrónico. Por favor revisa el email o regístrate.', 401, { code: 'USER_NOT_FOUND' });
    }

    // Validación criptográfica estricta contra el hash de la base de datos
    const passwordMatch = await bcrypt.compare(contrasena, user.contrasena_hash);

    if (!passwordMatch) {
      registrarFallo();
      throw new AppError('Contraseña incorrecta. Por favor revisa la contraseña ingresada.', 401, { code: 'INVALID_PASSWORD' });
    }

    loginFallidos.delete(clave);

    if (user.estado_cuenta === 'Inactiva') {
      throw new AppError('Tu cuenta se encuentra inactiva. Comunicate con la administración del complejo.', 403);
    }

    // Requerir email verificado
    if (!user.email_verificado) {
      const ultimoEnvio = otpRequestTimestamps.get(emailTrimmed);
      if (ultimoEnvio && ahora - ultimoEnvio < 60000) {
        throw new AppError(
          'Debes activar tu cuenta antes de ingresar. Ingresá el código que te enviamos por correo.',
          403,
          { requiresVerification: true, email: user.email }
        );
      }
      otpRequestTimestamps.set(emailTrimmed, ahora);
      otpVerificationAttempts.set(emailTrimmed, 0);

      // Generar nuevo código OTP y reenviar por correo automáticamente
      const codigo = randomInt(100000, 1000000).toString();
      const expiracion = new Date(Date.now() + 15 * 60 * 1000);

      if (isDbConnected()) {
        await getPool()!.query(
          'UPDATE usuario SET codigo_verificacion = ?, codigo_expiracion = ? WHERE id = ?',
          [codigo, expiracion, user.id]
        );
      } else {
        user.codigo_verificacion = codigo;
        user.codigo_expiracion = expiracion.toISOString();
      }

      await this.notificarCodigoOtp(user.email, user.nombre, codigo);

      throw new AppError(
        'Debes activar tu cuenta antes de ingresar. Te hemos enviado un nuevo código de activación a tu casilla de correo.',
        403,
        { requiresVerification: true, email: user.email }
      );
    }

    // Verificar si la cuenta está suspendida por inasistencias
    let isSuspended = false;
    if (user.estado_cuenta === 'Suspendida' && user.suspension_hasta) {
      const suspensionEnd = new Date(user.suspension_hasta);
      if (suspensionEnd > new Date()) {
        isSuspended = true;
      } else {
        user.inasistencias = 0;
        // La suspensión ya cumplió su periodo lectivo/temporal: reactivar cuenta y restablecer inasistencias a 0
        if (isDbConnected()) {
          await getPool()!.query('UPDATE usuario SET estado_cuenta = "Activa", suspension_hasta = NULL, inasistencias = 0 WHERE id = ?', [user.id]);
        } else {
          user.estado_cuenta = 'Activa';
          user.suspension_hasta = null;
          user.inasistencias = 0;
        }
      }
    }

    const token = this.generateToken(user.id, user.email, user.rol);
    return {
      user: {
        id: user.id,
        nombre: user.nombre,
        email: user.email,
        dni: user.dni || null,
        rol: user.rol,
        inasistencias: user.inasistencias,
        estado_cuenta: isSuspended ? 'Suspendida' : 'Activa',
        suspension_hasta: isSuspended ? user.suspension_hasta : null,
      },
      token,
    };
  }

  async getProfile(userId: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        'SELECT id, nombre, email, dni, rol, inasistencias, estado_cuenta, suspension_hasta, telefono, created_at FROM usuario WHERE id = ?',
        [userId]
      );
      if (!rows || rows.length === 0) throw new AppError('Usuario no encontrado', 404);
      const user = rows[0];
      if (user.estado_cuenta === 'Suspendida' && user.suspension_hasta && new Date(user.suspension_hasta) <= new Date()) {
        await pool.query('UPDATE usuario SET estado_cuenta = "Activa", suspension_hasta = NULL, inasistencias = 0 WHERE id = ?', [userId]);
        user.estado_cuenta = 'Activa';
        user.suspension_hasta = null;
        user.inasistencias = 0;
      }
      return user;
    } else {
      const user = store.usuarios.find(u => u.id === userId);
      if (!user) throw new AppError('Usuario no encontrado', 404);
      if (user.estado_cuenta === 'Suspendida' && user.suspension_hasta && new Date(user.suspension_hasta) <= new Date()) {
        user.estado_cuenta = 'Activa';
        user.suspension_hasta = null;
        user.inasistencias = 0;
      }
      const { contrasena_hash, ...profile } = user;
      return profile;
    }
  }

  /**
   * Permite a un usuario autenticado actualizar o completar su DNI
   */
  async actualizarDni(userId: number, rawDni: string) {
    const cleanDni = String(rawDni || '').replace(/\D/g, '').trim();
    if (!cleanDni) {
      throw new AppError('El DNI es obligatorio', 400);
    }
    if (cleanDni.length < 7 || cleanDni.length > 8) {
      throw new AppError('El DNI debe contener exactamente 7 u 8 dígitos numéricos sin letras, puntos ni símbolos', 400);
    }

    if (isDbConnected()) {
      const pool = getPool()!;
      // Con un equipo en competencia el DNI identifica al jugador y no puede cambiarse
      const [enTorneo]: any = await pool.query(
        `SELECT 1 FROM usuario u JOIN equipo_jugador ej ON ej.fk_usuario_id = u.id
         JOIN equipo e ON e.id = ej.fk_equipo_id JOIN torneo t ON t.id = e.fk_torneo_id
         WHERE u.id = ? AND u.dni IS NOT NULL AND u.dni <> '' AND ej.estado_invitacion = 'ACEPTADA'
           AND t.estado IN ('INSCRIPCION_ABIERTA', 'EN_CURSO') LIMIT 1`,
        [userId]
      );
      if (enTorneo.length > 0) {
        throw new AppError('No podés cambiar el DNI mientras integrás un equipo en un torneo activo', 409);
      }
      // Validar que ningún otro usuario tenga el mismo DNI
      const [existing]: any = await pool.query(
        'SELECT id FROM usuario WHERE REPLACE(REPLACE(dni, ".", ""), " ", "") = ? AND id != ?',
        [cleanDni, userId]
      );
      if (existing && existing.length > 0) {
        throw new AppError('El DNI ingresado ya se encuentra registrado por otro usuario en el sistema', 409);
      }

      await pool.query('UPDATE usuario SET dni = ? WHERE id = ?', [cleanDni, userId]);
      return { success: true, dni: cleanDni, message: 'DNI actualizado correctamente' };
    } else {
      const existing = store.usuarios.find(u => u.dni && String(u.dni).replace(/\D/g, '') === cleanDni && u.id !== userId);
      if (existing) {
        throw new AppError('El DNI ingresado ya se encuentra registrado por otro usuario en el sistema', 409);
      }
      const user = store.usuarios.find(u => u.id === userId);
      if (!user) throw new AppError('Usuario no encontrado', 404);
      user.dni = cleanDni;
      return { success: true, dni: cleanDni, message: 'DNI actualizado correctamente' };
    }
  }

  private validarContrasena(valor: unknown): string {
    if (typeof valor !== 'string' || valor.length < 6 || valor.length > 72) {
      throw new AppError('La contraseña debe tener entre 6 y 72 caracteres', 400);
    }
    return valor;
  }

  /** Cambio de contraseña con la sesión iniciada */
  async cambiarContrasena(userId: number, actual: unknown, nueva: unknown) {
    const claveNueva = this.validarContrasena(nueva);
    const pool = getPool()!;
    const intentos = cambioFallidos.get(userId);
    if (intentos && intentos.hasta > Date.now() && intentos.cantidad >= 5) {
      throw new AppError('Demasiados intentos fallidos. Aguardá 15 minutos.', 429);
    }
    const [rows]: any = await pool.query('SELECT contrasena_hash FROM usuario WHERE id = ?', [userId]);
    if (!(await bcrypt.compare(String(actual ?? ''), rows[0].contrasena_hash))) {
      const vigente = intentos && intentos.hasta > Date.now() ? intentos.cantidad : 0;
      cambioFallidos.set(userId, { cantidad: vigente + 1, hasta: Date.now() + BLOQUEO_LOGIN_MS });
      throw new AppError('La contraseña actual es incorrecta', 400);
    }
    if (claveNueva === actual) throw new AppError('La contraseña nueva debe ser distinta de la actual', 400);
    await pool.query('UPDATE usuario SET contrasena_hash = ? WHERE id = ?', [await bcrypt.hash(claveNueva, 10), userId]);
    cambioFallidos.delete(userId);
    return { message: 'Contraseña actualizada' };
  }

  /**
   * Envía un código para restablecer la contraseña, solo a clientes: el personal la cambia desde Mi cuenta.
   * La respuesta no revela si el correo existe ni su rol.
   */
  async solicitarRecuperacion(emailPedido: unknown) {
    const email = String(emailPedido ?? '').trim().toLowerCase();
    const respuesta = { message: 'Si el correo está registrado, te enviamos un código para restablecer la contraseña.' };
    if (!email) throw new AppError('El email es obligatorio', 400);
    const ultimo = recuperacionEnviada.get(email);
    if (ultimo && Date.now() - ultimo < 60000) {
      throw new AppError('Aguardá un minuto antes de pedir otro código.', 429);
    }
    if (recuperacionEnviada.size > 5000) recuperacionEnviada.clear();
    recuperacionEnviada.set(email, Date.now());
    const pool = getPool()!;
    const [rows]: any = await pool.query(
      "SELECT id, nombre, email FROM usuario WHERE email = ? AND rol = 'Cliente' AND email_verificado = true AND estado_cuenta <> 'Inactiva'",
      [email]
    );
    if (rows.length > 0) {
      const codigo = randomInt(100000, 1000000).toString();
      await pool.query('UPDATE usuario SET codigo_verificacion = ?, codigo_expiracion = ? WHERE id = ?', [
        codigo,
        new Date(Date.now() + 15 * 60 * 1000),
        rows[0].id,
      ]);
      recuperacionIntentos.set(email, 0);
      // Sin esperar el envío: el tiempo de respuesta tampoco delata si la cuenta existe.
      void emailService.enviarCodigoRecuperacion(rows[0].email, rows[0].nombre, codigo).catch(() => undefined);
    }
    return respuesta;
  }

  async restablecerContrasena(emailPedido: unknown, codigoPedido: unknown, nueva: unknown) {
    const email = String(emailPedido ?? '').trim().toLowerCase();
    const codigo = String(codigoPedido ?? '').trim();
    const claveNueva = this.validarContrasena(nueva);
    const intentos = recuperacionIntentos.get(email);
    // Sin una solicitud previa en curso no hay código que validar.
    if (intentos === undefined || intentos >= 5) {
      throw new AppError('El código es inválido o venció. Solicitá uno nuevo.', 400);
    }
    recuperacionIntentos.set(email, intentos + 1);
    const pool = getPool()!;
    const [r]: any = await pool.query(
      `UPDATE usuario SET contrasena_hash = ?, codigo_verificacion = NULL, codigo_expiracion = NULL
       WHERE email = ? AND rol = 'Cliente' AND email_verificado = true AND codigo_verificacion = ? AND codigo_expiracion > NOW()`,
      [await bcrypt.hash(claveNueva, 10), email, codigo]
    );
    if (!/^\d{6}$/.test(codigo) || r.affectedRows !== 1) {
      throw new AppError('El código es inválido o venció. Solicitá uno nuevo.', 400);
    }
    recuperacionIntentos.delete(email);
    return { message: 'Contraseña restablecida. Ya podés iniciar sesión.' };
  }

  /** RF-12: datos de contacto del propio usuario */
  async actualizarPerfil(userId: number, datos: { nombre?: unknown; telefono?: unknown }) {
    const nombre = typeof datos.nombre === 'string' ? datos.nombre.trim() : '';
    const telefono = typeof datos.telefono === 'string' ? datos.telefono.trim() : '';
    if (nombre.length < 3 || nombre.length > 100) throw new AppError('El nombre debe tener entre 3 y 100 caracteres', 400);
    if (telefono && !/^[+\d\s()-]{6,30}$/.test(telefono)) throw new AppError('El teléfono no es válido', 400);
    await getPool()!.query('UPDATE usuario SET nombre = ?, telefono = ? WHERE id = ?', [nombre, telefono || null, userId]);
    return this.getProfile(userId);
  }

  private generateToken(id: number, email: string, rol: string): string {
    return jwt.sign({ id, email, rol }, ENV.JWT.SECRET, { expiresIn: ENV.JWT.EXPIRES_IN as any });
  }
}

export const authService = new AuthService();
