import { Request, Response, NextFunction } from 'express';
import { esErrorDeConexion, marcarDesconectada } from '../config/database.js';

export class AppError extends Error {
  statusCode: number;
  details?: any;

  constructor(message: string, statusCode = 400, details?: any) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

/** Traduce errores técnicos a respuestas claras, sin exponer detalles internos de MySQL. */
function traducirError(err: any): { statusCode: number; message: string } {
  if (err instanceof AppError) return { statusCode: err.statusCode, message: err.message };

  if (esErrorDeConexion(err)) {
    marcarDesconectada();
    return { statusCode: 503, message: 'Se perdió la conexión con la base de datos. Volvé a intentar en unos segundos.' };
  }

  switch (err?.code) {
    case 'ER_SIGNAL_EXCEPTION':
      return {
        statusCode: 409,
        message: String(err.sqlMessage || 'La operación no cumple una regla del sistema').replace(/^Regla RF-\d+:\s*/, ''),
      };
    case 'ER_DUP_ENTRY':
      return { statusCode: 409, message: 'Ya existe un registro con esos datos' };
    case 'ER_LOCK_DEADLOCK':
    case 'ER_LOCK_WAIT_TIMEOUT':
      return { statusCode: 409, message: 'Hubo varias operaciones simultáneas. Volvé a intentar.' };
    case 'ER_NO_REFERENCED_ROW_2':
      return { statusCode: 400, message: 'Uno de los datos indicados no existe' };
    case 'ER_ROW_IS_REFERENCED_2':
      return { statusCode: 409, message: 'No se puede eliminar porque tiene información asociada' };
    case 'ER_CHECK_CONSTRAINT_VIOLATED':
    case 'ER_DATA_TOO_LONG':
    case 'ER_TRUNCATED_WRONG_VALUE':
    case 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD':
    case 'ER_WARN_DATA_OUT_OF_RANGE':
    case 'ER_BAD_NULL_ERROR':
      return { statusCode: 400, message: 'Los datos enviados no son válidos' };
  }

  if (err?.type === 'entity.parse.failed') return { statusCode: 400, message: 'El formato de la solicitud no es válido' };
  if (err?.type === 'entity.too.large') return { statusCode: 413, message: 'La solicitud es demasiado grande' };
  return { statusCode: 500, message: 'Error interno del servidor' };
}

export function errorHandler(
  err: any,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  next: NextFunction
) {
  const { statusCode, message } = traducirError(err);

  if (statusCode >= 500) {
    console.error('[Error]', err);
  }

  res.status(statusCode).json({
    success: false,
    error: {
      message,
      statusCode,
      details: err.details || null,
    },
  });
}
