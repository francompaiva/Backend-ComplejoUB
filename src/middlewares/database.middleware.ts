import { Request, Response, NextFunction } from 'express';
import { asegurarConexion } from '../config/database.js';
import { sincronizarVencimientos } from '../utils/mantenimiento.js';
import { AppError } from './error.middleware.js';

/** Impide atender solicitudes sin MySQL: nunca se confirma una operación que no quedó guardada. */
export async function requireDatabase(_req: Request, _res: Response, next: NextFunction) {
  if (await asegurarConexion()) {
    await sincronizarVencimientos();
    return next();
  }
  next(new AppError('La base de datos no está disponible en este momento. Aguardá unos segundos y volvé a intentar.', 503));
}
