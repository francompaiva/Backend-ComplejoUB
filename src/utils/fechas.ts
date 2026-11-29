import { AppError } from '../middlewares/error.middleware.js';

// El complejo opera en horario argentino (UTC-3), sin importar dónde corra el servidor.
export function hoyArgentina(): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function sumarDias(fecha: string, dias: number): string {
  const d = new Date(`${fecha}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/** 0 = domingo ... 6 = sábado */
export function diaSemana(fecha: string): number {
  return new Date(`${fecha}T00:00:00Z`).getUTCDay();
}

export function soloFecha(valor: unknown): string {
  if (valor instanceof Date) return valor.toISOString().slice(0, 10);
  return valor ? String(valor).slice(0, 10) : '';
}

export function formatoFecha(valor: unknown): string {
  const [a, m, d] = soloFecha(valor).split('-');
  return `${d}/${m}/${a}`;
}

export function inicioTurno(fecha: unknown, hora: unknown): number {
  return Date.parse(`${soloFecha(fecha)}T${String(hora).slice(0, 8)}-03:00`);
}

export function validarFecha(valor: unknown, campo = 'fecha'): string {
  const fecha = typeof valor === 'string' ? valor.trim().slice(0, 10) : '';
  const d = new Date(`${fecha}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== fecha) {
    throw new AppError(`La ${campo} es inválida (use YYYY-MM-DD)`, 400);
  }
  return fecha;
}

/** Los turnos son de una hora, en punto, entre las 08:00 y las 23:00. */
export function validarHoraTurno(valor: unknown): string {
  const m = typeof valor === 'string' ? valor.trim().match(/^(\d{2}):00(?::00)?(?:\s*hs\.?)?$/i) : null;
  const h = m ? Number(m[1]) : -1;
  if (h < 8 || h > 23) {
    throw new AppError('El horario debe ser un turno en punto entre las 08:00 y las 23:00', 400);
  }
  return `${m![1]}:00:00`;
}

export function validarId(valor: unknown, campo = 'identificador'): number {
  const id = Number(valor);
  if (!Number.isInteger(id) || id <= 0) throw new AppError(`El ${campo} no es válido`, 400);
  return id;
}
