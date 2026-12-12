import { isDbConnected, getPool } from '../../config/database.js';
import { hoyArgentina, sumarDias } from '../../utils/fechas.js';
import { store } from '../../config/in-memory-store.js';

export class ReportesService {
  /**
   * RF-25: Reportes administrativos y métricas del complejo
   */
  async getDashboardMetrics() {
    const today = hoyArgentina();

    if (isDbConnected()) {
      const pool = getPool()!;

      const desde = sumarDias(today, -29);
      const SLOTS_POR_DIA = 16; // 08:00 a 23:00
      const VIGENTE = "r.estado IN ('CONFIRMADA', 'FINALIZADA', 'INASISTENCIA')";

      // 1. Señas e importes. Una cancelación fuera de término retiene la seña.
      const [totales]: any = await pool.query(
        `SELECT
           SUM(fecha = ? AND estado IN ('CONFIRMADA', 'FINALIZADA', 'INASISTENCIA')) AS reservas_hoy,
           SUM(estado IN ('CONFIRMADA', 'FINALIZADA', 'INASISTENCIA')) AS reservas_vigentes,
           SUM(estado = 'CANCELADA') AS canceladas,
           SUM(estado = 'INASISTENCIA') AS inasistencias,
           SUM(IF(sena_abonada AND (estado <> 'CANCELADA' OR devolucion_sena = 0), monto_sena, 0)) AS senas,
           SUM(IF(saldo_abonado, monto_total - monto_sena, 0)) AS saldos,
           SUM(IF(estado IN ('CONFIRMADA', 'FINALIZADA'), monto_total, 0)) AS volumen
         FROM reserva`,
        [today]
      );

      // 2. Torneos, usuarios y canchas
      const [torneos]: any = await pool.query(
        `SELECT SUM(estado IN ('EN_CURSO', 'INSCRIPCION_ABIERTA')) AS activos, SUM(estado = 'EN_CURSO') AS en_curso, COUNT(*) AS total FROM torneo`
      );
      const [usuarios]: any = await pool.query(
        `SELECT SUM(rol = 'Cliente') AS clientes,
                SUM(estado_cuenta = 'Suspendida' AND (suspension_hasta IS NULL OR suspension_hasta > NOW())) AS suspendidas
         FROM usuario`
      );
      const [inscripciones]: any = await pool.query(
        `SELECT COALESCE(SUM(t.costo_inscripcion), 0) AS total FROM equipo e
         JOIN torneo t ON t.id = e.fk_torneo_id WHERE e.inscripcion_pagada = true AND t.estado <> 'CANCELADO'`
      );

      // 3. Ocupación por deporte en los últimos 30 días (reservas y partidos)
      const [deportes]: any = await pool.query(
        `SELECT c.deporte, COUNT(*) AS canchas, SUM(c.activa) AS activas,
                COALESCE(SUM(x.reservas), 0) AS reservas, COALESCE(SUM(x.partidos), 0) AS partidos,
                COALESCE(SUM(x.ingresos), 0) AS ingresos, COALESCE(SUM(x.hoy), 0) AS hoy
         FROM cancha c
         LEFT JOIN (
           SELECT cancha_id, SUM(es_reserva) AS reservas, SUM(1 - es_reserva) AS partidos, SUM(ingreso) AS ingresos, SUM(hoy) AS hoy FROM (
             SELECT r.fk_cancha_id AS cancha_id, 1 AS es_reserva, IF(r.estado = 'INASISTENCIA', r.monto_sena, r.monto_total) AS ingreso, (r.fecha = ?) AS hoy
             FROM reserva r WHERE ${VIGENTE} AND r.fecha BETWEEN ? AND ?
             UNION ALL
             SELECT p.fk_cancha_id, 0, 0, (p.fecha = ?) FROM partido p
             WHERE p.fk_cancha_id IS NOT NULL AND p.estado <> 'SUSPENDIDO' AND p.fecha BETWEEN ? AND ?
           ) u GROUP BY cancha_id
         ) x ON x.cancha_id = c.id
         WHERE c.eliminada = false
         GROUP BY c.deporte ORDER BY reservas DESC, c.deporte`,
        [today, desde, today, today, desde, today]
      );

      // 4. Partidos de días anteriores que siguen sin resultado (RF-19)
      const [sinResultado]: any = await pool.query(
        `SELECT p.id, p.fecha, p.hora, t.nombre AS torneo, el.nombre AS local, ev.nombre AS visitante
         FROM partido p
         JOIN torneo t ON t.id = p.fk_torneo_id
         JOIN equipo el ON el.id = p.fk_equipo_local_id
         JOIN equipo ev ON ev.id = p.fk_equipo_visitante_id
         WHERE p.estado IN ('PROGRAMADO', 'REPROGRAMADO') AND p.fecha < ? AND t.estado <> 'CANCELADO'
         ORDER BY p.fecha, p.hora`,
        [today]
      );

      const porcentaje = (usados: number, posibles: number) =>
        posibles > 0 ? Math.min(100, Math.round((usados / posibles) * 1000) / 10) : 0;
      const suma = (campo: string) => deportes.reduce((acc: number, d: any) => acc + Number(d[campo]), 0);
      const t = totales[0];

      return {
        reservasHoy: Number(t.reservas_hoy || 0),
        reservasVigentes: Number(t.reservas_vigentes || 0),
        reservasCanceladas: Number(t.canceladas || 0),
        ingresosSenas: Number(t.senas || 0),
        saldosCobrados: Number(t.saldos || 0),
        volumenTotal: Number(t.volumen || 0),
        ingresosInscripciones: Number(inscripciones[0].total || 0),
        torneosActivos: Number(torneos[0].activos || 0),
        torneosEnCurso: Number(torneos[0].en_curso || 0),
        torneosTotales: Number(torneos[0].total || 0),
        inasistenciasTotales: Number(t.inasistencias || 0),
        cuentasSuspendidas: Number(usuarios[0].suspendidas || 0),
        clientesRegistrados: Number(usuarios[0].clientes || 0),
        totalCanchasActivas: suma('activas'),
        tasaOcupacionHoy: `${porcentaje(suma('hoy'), suma('activas') * SLOTS_POR_DIA)}%`,
        tasaOcupacion30Dias: `${porcentaje(suma('reservas') + suma('partidos'), suma('canchas') * SLOTS_POR_DIA * 30)}%`,
        ocupacionPorDeporte: deportes.map((d: any) => ({
          deporte: d.deporte,
          reservas: Number(d.reservas),
          partidos: Number(d.partidos),
          ingresos: Number(d.ingresos),
          porcentaje: porcentaje(Number(d.reservas) + Number(d.partidos), Number(d.canchas) * SLOTS_POR_DIA * 30),
        })),
        partidosSinResultado: sinResultado.map((p: any) => ({
          id: Number(p.id),
          torneo: p.torneo,
          local: p.local,
          visitante: p.visitante,
          fecha: String(p.fecha).slice(0, 10),
          hora: String(p.hora).slice(0, 5),
        })),
      };
    } else {
      const confirmadasHoy = store.reservas.filter(r => r.fecha === today && r.estado === 'CONFIRMADA').length;
      const ingresosSenas = store.reservas
        .filter(r => r.sena_abonada && r.estado !== 'CANCELADA')
        .reduce((acc, curr) => acc + curr.monto_sena, 0);
      const torneosActivos = store.torneos.filter(t => t.estado === 'EN_CURSO' || t.estado === 'INSCRIPCION_ABIERTA').length;
      const inasistencias = store.reservas.filter(r => r.estado === 'INASISTENCIA').length;
      const totalCanchas = store.canchas.filter(c => c.activa).length;
      const slotsPosibles = totalCanchas * 16;
      const tasaOcupacion = Math.round((confirmadasHoy / Math.max(1, slotsPosibles)) * 100);

      return {
        reservasHoy: confirmadasHoy,
        ingresosSenas,
        volumenTotal: ingresosSenas * 3.33,
        torneosActivos,
        inasistenciasTotales: inasistencias,
        tasaOcupacionHoy: `${tasaOcupacion}%`,
        totalCanchasActivas: totalCanchas,
        partidosSinResultado: store.partidos
          .filter(p => ['PROGRAMADO', 'REPROGRAMADO'].includes(p.estado) && p.fk_equipo_visitante_id && p.fecha < today)
          .map(p => ({ id: p.id, fecha: p.fecha, hora: p.hora.slice(0, 5) })),
      };
    }
  }

  /**
   * RF-26: Registro y consulta de auditoría
   */
  async getAuditLogs(limitePedido = 50) {
    const limite = Number.isInteger(limitePedido) ? Math.min(Math.max(limitePedido, 1), 500) : 50;
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows] = await pool.query(
        `SELECT a.*, u.nombre as admin_nombre, u.email as admin_email
         FROM audit_log a
         JOIN usuario u ON a.fk_usuario_id = u.id
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ?`,
        [limite]
      );
      return rows;
    } else {
      return store.auditLogs
        .map(a => {
          const u = store.usuarios.find(user => user.id === a.fk_usuario_id);
          return {
            ...a,
            admin_nombre: u?.nombre || 'Admin',
            admin_email: u?.email || '',
          };
        })
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, limite);
    }
  }
}

export const reportesService = new ReportesService();
