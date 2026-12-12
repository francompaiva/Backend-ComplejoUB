import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { ENV } from '../config/env.js';
import { AppError } from './error.middleware.js';
import { isDbConnected, getPool } from '../config/database.js';
import { store } from '../config/in-memory-store.js';

export interface AuthUser {
  id: number;
  nombre: string;
  email: string;
  rol: 'Cliente' | 'Administrador' | 'Arbitro' | 'Superadministrador';
  estado_cuenta: string;
  suspension_hasta: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export async function authMiddleware(req: Request, _res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError('Acceso denegado: Token de autenticación no proporcionado', 401);
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, ENV.JWT.SECRET) as { id: number; email: string; rol: string };

    let user: AuthUser | null = null;

    if (isDbConnected()) {
      const pool = getPool();
      const [rows]: any = await pool!.query(
        'SELECT id, nombre, email, rol, estado_cuenta, suspension_hasta FROM usuario WHERE id = ?',
        [decoded.id]
      );
      if (rows && rows.length > 0) {
        user = rows[0];
      }
    } else {
      const found = store.usuarios.find(u => u.id === decoded.id);
      if (found) {
        user = {
          id: found.id,
          nombre: found.nombre,
          email: found.email,
          rol: found.rol,
          estado_cuenta: found.estado_cuenta,
          suspension_hasta: found.suspension_hasta,
        };
      }
    }

    if (!user) {
      throw new AppError('Usuario no encontrado', 401);
    }

    if (user.estado_cuenta === 'Inactiva') {
      throw new AppError('La cuenta se encuentra inactiva', 401);
    }

    req.user = user;
    next();
  } catch (error: any) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      next(new AppError('Sesión inválida o expirada', 401));
    } else {
      next(error);
    }
  }
}

/** Identifica al usuario si envía un token, sin exigirlo. Para rutas públicas con datos según el rol. */
export async function optionalAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.headers.authorization) return next();
  await authMiddleware(req, res, (error?: any) => {
    if (error && error.statusCode !== 401) return next(error);
    next();
  });
}
