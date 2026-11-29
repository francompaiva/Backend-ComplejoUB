import { Request, Response, NextFunction } from 'express';
import { validarId } from '../../utils/fechas.js';
import { esRolAdmin } from '../../utils/roles.js';
import { sancionesService } from './sanciones.service.js';

export class SancionesController {
  async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const usuarioParam = (req.query.usuarioId || req.query['usuario-id']) as string | undefined;
      const partidoParam = (req.query.partidoId || req.query['partido-id']) as string | undefined;
      const usuarioId = usuarioParam ? parseInt(usuarioParam, 10) : undefined;
      const partidoId = partidoParam ? parseInt(partidoParam, 10) : undefined;
      // Cada cliente ve solo sus sanciones y cada árbitro las que registró.
      const { id, rol } = req.user!;
      const result = esRolAdmin(rol)
        ? await sancionesService.getAll(usuarioId, partidoId)
        : rol === 'Arbitro'
          ? await sancionesService.getAll(usuarioId, partidoId, id)
          : await sancionesService.getAll(id, partidoId);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const creadorId = req.user!.id;
      const result = await sancionesService.create(req.body ?? {}, creadorId, req.user!.rol);
      res.status(201).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async anular(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de sanción');
      res.status(200).json({ success: true, data: await sancionesService.anular(id, req.user!.id) });
    } catch (error) {
      next(error);
    }
  }
}

export const sancionesController = new SancionesController();
