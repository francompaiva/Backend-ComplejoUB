import { Request, Response, NextFunction } from 'express';
import { validarId } from '../../utils/fechas.js';
import { torneosService } from './torneos.service.js';

export class TorneosController {
  async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const estado = req.query.estado as string | undefined;
      const torneos = await torneosService.getAll(estado);
      res.status(200).json({ success: true, data: torneos });
    } catch (error) {
      next(error);
    }
  }

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de torneo');
      const torneo = await torneosService.getById(id);
      res.status(200).json({ success: true, data: torneo });
    } catch (error) {
      next(error);
    }
  }

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const adminId = req.user!.id;
      const result = await torneosService.create(req.body, adminId);
      res.status(201).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de torneo');
      const result = await torneosService.update(id, req.body ?? {}, req.user!.id);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async getEstadisticas(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de torneo');
      res.status(200).json({ success: true, data: await torneosService.getEstadisticas(id) });
    } catch (error) {
      next(error);
    }
  }

  async generarFixture(req: Request, res: Response, next: NextFunction) {
    try {
      const torneoId = validarId(req.params.id, 'identificador de torneo');
      const adminId = req.user!.id;
      const fechaInicio = req.body?.fechaInicio as string | undefined;
      const result = await torneosService.generarFixture(torneoId, adminId, fechaInicio);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async getTablaPosiciones(req: Request, res: Response, next: NextFunction) {
    try {
      const torneoId = validarId(req.params.id, 'identificador de torneo');
      const tabla = await torneosService.getTablaPosiciones(torneoId);
      res.status(200).json({ success: true, data: tabla });
    } catch (error) {
      next(error);
    }
  }

  async getFixture(req: Request, res: Response, next: NextFunction) {
    try {
      const torneoId = validarId(req.params.id, 'identificador de torneo');
      const fixture = await torneosService.getFixture(torneoId);
      res.status(200).json({ success: true, data: fixture });
    } catch (error) {
      next(error);
    }
  }

  async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de torneo');
      const adminId = req.user!.id;
      const result = await torneosService.delete(id, adminId);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async cancelar(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'identificador de torneo');
      const adminId = req.user!.id;
      const motivo = req.body?.motivo as string | undefined;
      const result = await torneosService.cancelar(id, adminId, motivo);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }
}

export const torneosController = new TorneosController();
