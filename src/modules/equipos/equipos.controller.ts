import { Request, Response, NextFunction } from 'express';
import { validarId } from '../../utils/fechas.js';
import { equiposService, ocultarDatosPersonales } from './equipos.service.js';
import { AppError } from '../../middlewares/error.middleware.js';

export class EquiposController {
  async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const torneoParam = (req.query.torneoId || req.query['torneo-id']) as string | undefined;
      const torneoId = torneoParam ? parseInt(torneoParam, 10) : undefined;
      const equipos = await equiposService.getAll(torneoId);
      res.status(200).json({ success: true, data: equipos.map((e) => ocultarDatosPersonales(e, req.user?.rol)) });
    } catch (error) {
      next(error);
    }
  }

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de equipo');
      const equipo = await equiposService.getById(id);
      res.status(200).json({ success: true, data: ocultarDatosPersonales(equipo, req.user?.rol) });
    } catch (error) {
      next(error);
    }
  }

  async inscribir(req: Request, res: Response, next: NextFunction) {
    try {
      const capitanId = req.user?.id;
      if (!capitanId) {
        throw new AppError('Usuario no autenticado. Debe iniciar sesión para inscribir un equipo.', 401);
      }
      const equipo = await equiposService.inscribirEquipo(capitanId, req.body);
      return res.status(201).json({ success: true, data: ocultarDatosPersonales(equipo, req.user?.rol) });
    } catch (error) {
      return next(error);
    }
  }

  async invitar(req: Request, res: Response, next: NextFunction) {
    try {
      const equipoId = validarId(req.params.id, 'identificador de equipo');
      const capitanId = req.user!.id;
      const result = await equiposService.invitarJugador(equipoId, capitanId, req.body ?? {});
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async getMisInvitaciones(req: Request, res: Response, next: NextFunction) {
    try {
      const usuarioId = req.user!.id;
      const invitaciones = await equiposService.getMisInvitaciones(usuarioId);
      res.status(200).json({ success: true, data: invitaciones });
    } catch (error) {
      next(error);
    }
  }

  async responderInvitacion(req: Request, res: Response, next: NextFunction) {
    try {
      const equipoId = validarId(req.params.id, 'identificador de equipo');
      const usuarioId = req.user!.id;
      const respuesta = (req.body?.respuesta || req.body?.estado || req.body?.action) as 'ACEPTADA' | 'RECHAZADA';
      const result = await equiposService.responderInvitacion(equipoId, usuarioId, respuesta);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async getMisEquipos(req: Request, res: Response, next: NextFunction) {
    try {
      const usuarioId = req.user!.id;
      const equipos = await equiposService.getMisEquipos(usuarioId);
      res.status(200).json({ success: true, data: equipos });
    } catch (error) {
      next(error);
    }
  }

  async penalizar(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de equipo');
      const result = await equiposService.penalizar(id, req.user!.id, req.body?.puntos, req.body?.motivo);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async retirar(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de equipo');
      res.status(200).json({ success: true, data: await equiposService.retirar(id, req.user!.id, req.user!.rol) });
    } catch (error) {
      next(error);
    }
  }

  async quitarJugador(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de equipo');
      const jugadorId = validarId(req.params.jugadorId, 'jugador');
      res.status(200).json({ success: true, data: await equiposService.quitarJugador(id, req.user!.id, jugadorId) });
    } catch (error) {
      next(error);
    }
  }

  async getMisPartidos(req: Request, res: Response, next: NextFunction) {
    try {
      res.status(200).json({ success: true, data: await equiposService.getMisPartidos(req.user!.id) });
    } catch (error) {
      next(error);
    }
  }

  async getMisEstadisticas(req: Request, res: Response, next: NextFunction) {
    try {
      res.status(200).json({ success: true, data: await equiposService.getMisEstadisticas(req.user!.id) });
    } catch (error) {
      next(error);
    }
  }

  async buscarJugadorPorDni(req: Request, res: Response, next: NextFunction) {
    try {
      const dni = req.params.dni;
      const jugador = await equiposService.buscarJugadorPorDni(dni);
      res.status(200).json({ success: true, data: jugador });
    } catch (error) {
      next(error);
    }
  }
}

export const equiposController = new EquiposController();
