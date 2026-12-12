import { Request, Response, NextFunction } from 'express';
import { validarId } from '../../utils/fechas.js';
import { adminService } from './admin.service.js';

export class AdminController {
  async getAdministradores(_req: Request, res: Response, next: NextFunction) {
    try {
      const admins = await adminService.getAdministradores();
      res.status(200).json({ success: true, data: admins });
    } catch (error) {
      next(error);
    }
  }

  async promoverUsuario(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, rol } = req.body;
      const promotedById = req.user!.id;
      const targetRole = rol === 'Arbitro' ? 'Arbitro' : 'Administrador';
      const result = await adminService.promoverUsuario(email, promotedById, targetRole);
      res.status(200).json({ success: true, message: `Usuario promovido a ${targetRole} con éxito`, data: result });
    } catch (error) {
      next(error);
    }
  }

  async crearAdministrador(req: Request, res: Response, next: NextFunction) {
    try {
      const createdById = req.user!.id;
      const targetRole = req.body.rol === 'Arbitro' ? 'Arbitro' : 'Administrador';
      const result = await adminService.crearAdministrador({ ...req.body, rol: targetRole }, createdById);
      res.status(201).json({ success: true, message: `${targetRole} creado con éxito`, data: result });
    } catch (error) {
      next(error);
    }
  }

  async revocarAdministrador(req: Request, res: Response, next: NextFunction) {
    try {
      const targetId = validarId(req.params.id);
      const revokedById = req.user!.id;
      const result = await adminService.revocarAdministrador(targetId, revokedById);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async getClientes(_req: Request, res: Response, next: NextFunction) {
    try {
      res.status(200).json({ success: true, data: await adminService.getClientes() });
    } catch (error) {
      next(error);
    }
  }

  async levantarSuspension(req: Request, res: Response, next: NextFunction) {
    try {
      const id = validarId(req.params.id, 'usuario');
      res.status(200).json({ success: true, data: await adminService.levantarSuspension(id, req.user!.id) });
    } catch (error) {
      next(error);
    }
  }
}

export const adminController = new AdminController();
