import { AppError } from "../../middlewares/error.middleware.js";
import { isDbConnected, getPool } from "../../config/database.js";
import { store, CanchaModel } from "../../config/in-memory-store.js";
import {
  MINUTOS_PRIORIDAD_LISTA_ESPERA,
  PORCENTAJE_SENA_RESERVA,
} from "../../config/constants.js";
import { enTransaccion } from "../../utils/transaccion.js";
import { auditar, notificar } from "../../utils/notificar.js";
import { diaSemana, hoyArgentina, validarFecha } from "../../utils/fechas.js";

const DEPORTES = ["Futbol 5", "Futbol 8", "Futbol 11", "Tenis", "Padel"];

function normalizarDeporte(valor: unknown): string {
  const deporte = String(valor ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
  if (!DEPORTES.includes(deporte)) {
    throw new AppError("El deporte indicado no es válido", 400);
  }
  return deporte;
}

function validarPrecio(valor: unknown): number {
  const precio = Number(valor);
  if (!Number.isFinite(precio) || precio <= 0 || precio > 99999999) {
    throw new AppError("El precio por hora debe ser un número mayor a 0", 400);
  }
  return precio;
}

function validarTexto(valor: unknown, campo: string): string {
  const texto = typeof valor === "string" ? valor.trim() : "";
  if (!texto || texto.length > 50) {
    throw new AppError(`${campo} es obligatorio y admite hasta 50 caracteres`, 400);
  }
  return texto;
}

export interface CreateCanchaDTO {
  nombre: string;
  deporte: "Futbol 5" | "Futbol 8" | "Futbol 11" | "Tenis" | "Padel";
  superficie?: string;
  techada?: boolean;
  iluminacion?: boolean;
  precioHora?: number;
  precio_hora?: number; // Compatibilidad con snake_case
}

export class CanchasService {
  async getAll(deporte?: string) {
    if (isDbConnected()) {
      const pool = getPool()!;
      let query = "SELECT * FROM cancha WHERE activa = true AND eliminada = false";
      const params: any[] = [];
      if (deporte) {
        query += " AND deporte = ?";
        params.push(deporte);
      }
      query += " ORDER BY id ASC";
      const [rows] = await pool.query(query, params);
      return rows;
    } else {
      let result = store.canchas.filter((c) => c.activa);
      if (deporte) {
        result = result.filter(
          (c) => c.deporte.toLowerCase() === deporte.toLowerCase(),
        );
      }
      return result;
    }
  }

  async getAllAdmin() {
    if (isDbConnected()) {
      const pool = getPool()!;

      const [rows] = await pool.query("SELECT * FROM cancha WHERE eliminada = false ORDER BY id ASC");

      return rows;
    }

    return [...store.canchas].sort((a, b) => a.id - b.id);
  }

  async getById(id: number) {
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        "SELECT * FROM cancha WHERE id = ?",
        [id],
      );
      if (!rows || rows.length === 0)
        throw new AppError("Cancha no encontrada", 404);
      return rows[0];
    } else {
      const found = store.canchas.find((c) => c.id === id);
      if (!found) throw new AppError("Cancha no encontrada", 404);
      return found;
    }
  }

  /**
   * RF-06: Disponibilidad de fines de semana y turnos de 1 hora
   * El sistema verificará si existen torneos programados durante el fin de semana.
   * Si los hay, las reservas comunes quedarán deshabilitadas.
   */
  async getDisponibilidad(canchaId: number, fecha: string) {
    const fechaStr = validarFecha(fecha);
    const cancha = await this.getById(canchaId);
    const dayOfWeek = diaSemana(fechaStr); // 0 = Domingo, 6 = Sábado
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

    // RF-06: Verificación de partidos de torneo en cancha y horario específicos.
    // Si un partido oficial de torneo está programado en una cancha y hora, ese turno queda reservado para la liga;
    // las demás canchas u otros horarios permanecen disponibles para reservas comunes.

    // Obtener reservas existentes para la fecha y cancha
    let reservasExistentes: Array<{ hora: string; estado: string }> = [];
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        'SELECT hora, estado FROM reserva WHERE fk_cancha_id = ? AND fecha = ? AND estado = "CONFIRMADA"',
        [canchaId, fechaStr],
      );
      reservasExistentes = rows;
    } else {
      reservasExistentes = store.reservas
        .filter(
          (r) =>
            r.fk_cancha_id === canchaId &&
            r.fecha === fechaStr &&
            r.estado === "CONFIRMADA",
        )
        .map((r) => ({ hora: r.hora, estado: r.estado }));
    }

    // Obtener partidos de torneo que ocupen esta cancha específica
    let partidosEnCancha: Array<{ hora: string; id: number }> = [];
    if (isDbConnected()) {
      const pool = getPool()!;
      const [rows]: any = await pool.query(
        'SELECT hora, id FROM partido WHERE fk_cancha_id = ? AND fecha = ? AND estado != "SUSPENDIDO" AND fk_equipo_visitante_id IS NOT NULL',
        [canchaId, fechaStr],
      );
      partidosEnCancha = rows;
    } else {
      partidosEnCancha = store.partidos
        .filter(
          (p) =>
            p.fk_cancha_id === canchaId &&
            p.fecha === fechaStr &&
            p.estado !== "SUSPENDIDO" &&
            p.fk_equipo_visitante_id !== null,
        )
        .map((p) => ({ hora: p.hora, id: p.id }));
    }

    // Turnos liberados con prioridad vigente de la lista de espera (RF-24)
    let conPrioridad: Array<{ hora: string }> = [];
    if (isDbConnected()) {
      const [rows]: any = await getPool()!.query(
        `SELECT hora FROM lista_espera WHERE fk_cancha_id = ? AND fecha = ? AND estado = 'NOTIFICADO'
           AND notificado_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
        [canchaId, fechaStr, MINUTOS_PRIORIDAD_LISTA_ESPERA],
      );
      conPrioridad = rows;
    }
    const fueraDeServicio = !cancha.activa || Boolean(cancha.eliminada);

    // Generar franjas horarias de 08:00 a 23:00 (duración fija de 1 hora)
    const slots = [];
    for (let h = 8; h <= 23; h++) {
      const hourStr = `${h.toString().padStart(2, "0")}:00:00`;
      const timeDisplay = `${h.toString().padStart(2, "0")}:00`;

      const estaReservado = reservasExistentes.some((r) =>
        r.hora.startsWith(hourStr.slice(0, 5)),
      );
      const tienePartido = partidosEnCancha.some((p) =>
        p.hora.startsWith(hourStr.slice(0, 5)),
      );

      let estado:
        | "Libre"
        | "Ocupado"
        | "DeshabilitadoTorneo"
        | "Mantenimiento" = "Libre";
      let motivo = "";

      // Evaluación horaria en zona horaria oficial del Complejo (Argentina: UTC-3)
      const slotDateTime = new Date(`${fechaStr}T${hourStr}-03:00`);
      const yaPaso = slotDateTime.getTime() <= Date.now();

      if (yaPaso) {
        estado = "Ocupado";
        motivo = "Horario concluido";
      } else if (tienePartido) {
        estado = "DeshabilitadoTorneo";
        motivo = "Turno asignado a partido oficial de torneo";
      } else if (estaReservado) {
        estado = "Ocupado";
        motivo = "Turno reservado por otro usuario";
      } else if (fueraDeServicio) {
        estado = "Mantenimiento";
        motivo = "Cancha fuera de servicio";
      } else if (conPrioridad.some((l) => l.hora.startsWith(hourStr.slice(0, 5)))) {
        estado = "Ocupado";
        motivo = "Reservado por unos minutos para la lista de espera";
      }

      slots.push({
        hora: timeDisplay,
        horaCompleta: hourStr,
        estado,
        motivo,
        precioHora: cancha.precio_hora,
        montoSena: Math.round(cancha.precio_hora * PORCENTAJE_SENA_RESERVA), // 30% de seña obligatoria
      });
    }

    const tienePartidosEnFecha = partidosEnCancha.length > 0;

    return {
      cancha,
      fecha: fechaStr,
      esFinDeSemana: isWeekend,
      bloqueadoPorTorneo: false, // Ahora el bloqueo es por franja horaria individual (RF-06), no de día completo
      tienePartidosTorneo: tienePartidosEnFecha,
      motivoBloqueo: tienePartidosEnFecha
        ? "La cancha cuenta con partidos de torneo en horarios específicos"
        : "",
      slots,
    };
  }

  async create(data: CreateCanchaDTO, adminId: number) {
    const precio = data.precioHora ?? data.precio_hora;
    if (!data.nombre || !data.deporte || precio === undefined) {
      throw new AppError(
        "Nombre, deporte y precio por hora son obligatorios",
        400,
      );
    }

    const nombre = validarTexto(data.nombre, "El nombre");
    const deporteNorm = normalizarDeporte(data.deporte) as any;
    const precioNum = validarPrecio(precio);
    const superficie = data.superficie
      ? validarTexto(data.superficie, "La superficie")
      : "Sintético";

    if (isDbConnected()) {
      const pool = getPool()!;
      await this.exigirNombreLibre(pool, nombre);
      const [res]: any = await pool.query(
        "INSERT INTO cancha (nombre, deporte, superficie, techada, iluminacion, precio_hora, activa) VALUES (?, ?, ?, ?, ?, ?, true)",
        [
          nombre,
          deporteNorm,
          superficie,
          !!data.techada,
          data.iluminacion !== false,
          precioNum,
        ],
      );
      await pool.query(
        'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "CREAR_CANCHA", "cancha", ?, ?)',
        [adminId || null, res.insertId, JSON.stringify(data)],
      );
      return this.getById(res.insertId);
    } else {
      const newId =
        store.canchas.length > 0
          ? Math.max(...store.canchas.map((c) => c.id)) + 1
          : 1;
      const newCancha: CanchaModel = {
        id: newId,
        nombre: data.nombre,
        deporte: data.deporte,
        superficie: data.superficie || "Sintético",
        techada: !!data.techada,
        iluminacion: data.iluminacion !== false,
        precio_hora: precio,
        activa: true,
      };
      store.canchas.push(newCancha);
      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "CREAR_CANCHA",
        entidad_afectada: "cancha",
        entidad_id: newId,
        detalles: JSON.stringify(data),
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });
      return newCancha;
    }
  }

  async update(
    id: number,
    data: Partial<CreateCanchaDTO & { activa: boolean }>,
    adminId: number,
  ) {
    const existing = await this.getById(id);
    if ((existing as any).eliminada) {
      throw new AppError("La cancha fue eliminada", 404);
    }

    if (isDbConnected()) {
      const pool = getPool()!;
      const fields: string[] = [];
      const values: any[] = [];

      const colMap: Record<string, any> = {};
      if (data.nombre !== undefined)
        colMap.nombre = validarTexto(data.nombre, "El nombre");
      if (data.deporte !== undefined)
        colMap.deporte = normalizarDeporte(data.deporte);
      if (data.superficie !== undefined)
        colMap.superficie = validarTexto(data.superficie, "La superficie");
      if (data.techada !== undefined) colMap.techada = !!data.techada;
      if (data.iluminacion !== undefined)
        colMap.iluminacion = !!data.iluminacion;
      if ((data as any).hasLighting !== undefined)
        colMap.iluminacion = !!(data as any).hasLighting;
      if (data.precio_hora !== undefined)
        colMap.precio_hora = validarPrecio(data.precio_hora);
      if (data.precioHora !== undefined)
        colMap.precio_hora = validarPrecio(data.precioHora);
      if (data.activa !== undefined) colMap.activa = !!data.activa;

      // Cambiar el deporte rompería la asignación de sus turnos y partidos futuros.
      if (colMap.deporte && colMap.deporte !== existing.deporte) {
        await this.exigirSinActividadFutura(pool, id, "cambiar el deporte de");
      }

      if (colMap.nombre) await this.exigirNombreLibre(pool, colMap.nombre, id);

      for (const [col, val] of Object.entries(colMap)) {
        fields.push(`${col} = ?`);
        values.push(val);
      }

      if (fields.length > 0) {
        values.push(id);
        await pool.query(
          `UPDATE cancha SET ${fields.join(", ")} WHERE id = ?`,
          values,
        );
        await pool.query(
          'INSERT INTO audit_log (fk_usuario_id, accion, entidad_afectada, entidad_id, detalles) VALUES (?, "MODIFICAR_CANCHA", "cancha", ?, ?)',
          [adminId, id, JSON.stringify(data)],
        );
        // Aviso a quienes ya tienen turnos en una cancha que pasa a mantenimiento.
        if (colMap.activa === false && existing.activa) {
          const [afectados]: any = await pool.query(
            "SELECT DISTINCT fk_usuario_id AS id FROM reserva WHERE fk_cancha_id = ? AND estado = 'CONFIRMADA' AND fecha >= ?",
            [id, hoyArgentina()],
          );
          await notificar(
            pool,
            afectados.map((a: any) => a.id),
            "Cancha en Mantenimiento",
            `${existing.nombre} entró en mantenimiento. Tu reserva sigue vigente; si el complejo debe cancelarla te avisaremos y se devolverá la seña.`,
            "ReservaAviso",
          );
        }
      }
      return this.getById(id);
    } else {
      Object.assign(existing, data);
      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "MODIFICAR_CANCHA",
        entidad_afectada: "cancha",
        entidad_id: id,
        detalles: JSON.stringify(data),
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });
      return existing;
    }
  }

  private async exigirNombreLibre(db: any, nombre: string, idPropio = 0) {
    const [rows]: any = await db.query(
      "SELECT id FROM cancha WHERE nombre = ? AND eliminada = false AND id <> ? LIMIT 1",
      [nombre, idPropio],
    );
    if (rows.length > 0) throw new AppError("Ya existe una cancha con ese nombre", 409);
  }

  private async exigirSinActividadFutura(db: any, id: number, accion: string) {
    const [rows]: any = await db.query(
      `SELECT
         (SELECT COUNT(*) FROM reserva WHERE fk_cancha_id = ? AND estado = 'CONFIRMADA' AND fecha >= ?) AS reservas,
         (SELECT COUNT(*) FROM partido WHERE fk_cancha_id = ? AND estado IN ('PROGRAMADO', 'REPROGRAMADO') AND fecha >= ?) AS partidos`,
      [id, hoyArgentina(), id, hoyArgentina()],
    );
    const { reservas, partidos } = rows[0];
    if (Number(reservas) > 0 || Number(partidos) > 0) {
      throw new AppError(
        `No se puede ${accion} la cancha: tiene ${reservas} reserva(s) y ${partidos} partido(s) pendientes. Podés ponerla en mantenimiento para que no reciba nuevas reservas.`,
        409,
      );
    }
  }

  async delete(id: number, adminId: number) {
    await this.getById(id);
    if (isDbConnected()) {
      await enTransaccion(async (conn) => {
        // El bloqueo impide que se reserve la cancha mientras se elimina.
        await conn.query("SELECT id FROM cancha WHERE id = ? FOR UPDATE", [id]);
        await this.exigirSinActividadFutura(conn, id, "eliminar");
        // Baja lógica: conserva el historial de reservas y partidos.
        await conn.query(
          "UPDATE cancha SET activa = false, eliminada = true WHERE id = ?",
          [id],
        );
        await auditar(conn, adminId, "ELIMINAR_CANCHA", "cancha", id);
      });
    } else {
      const idx = store.canchas.findIndex((c) => c.id === id);
      if (idx !== -1) store.canchas[idx].activa = false;
      store.auditLogs.push({
        id: store.auditLogs.length + 1,
        fk_usuario_id: adminId,
        accion: "ELIMINAR_CANCHA",
        entidad_afectada: "cancha",
        entidad_id: id,
        detalles: null,
        ip_address: "127.0.0.1",
        created_at: new Date().toISOString(),
      });
    }
    return { message: "Cancha dada de baja con éxito" };
  }
}

export const canchasService = new CanchasService();
