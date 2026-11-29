import { Request, Response, NextFunction } from 'express';
import { authService } from './auth.service.js';

export class AuthController {
  async register(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.register(req.body);
      res.status(201).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async verificarCodigo(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, codigo } = req.body;
      const result = await authService.verificarCodigo(email, codigo);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async reenviarCodigo(req: Request, res: Response, next: NextFunction) {
    try {
      const { email } = req.body;
      const result = await authService.reenviarCodigo(email);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await authService.login(req.body, req.ip);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async getMe(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const profile = await authService.getProfile(userId);
      res.status(200).json({ success: true, data: profile });
    } catch (error) {
      next(error);
    }
  }

  async actualizarDni(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const rawDni = req.body.dni || req.body.documento;
      const result = await authService.actualizarDni(userId, rawDni);
      res.status(200).json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async cambiarContrasena(req: Request, res: Response, next: NextFunction) {
    try {
      res.status(200).json({ success: true, data: await authService.cambiarContrasena(req.user!.id, req.body?.actual, req.body?.nueva) });
    } catch (error) {
      next(error);
    }
  }

  async solicitarRecuperacion(req: Request, res: Response, next: NextFunction) {
    try {
      res.status(200).json({ success: true, data: await authService.solicitarRecuperacion(req.body?.email) });
    } catch (error) {
      next(error);
    }
  }

  async restablecerContrasena(req: Request, res: Response, next: NextFunction) {
    try {
      res.status(200).json({ success: true, data: await authService.restablecerContrasena(req.body?.email, req.body?.codigo, req.body?.contrasena) });
    } catch (error) {
      next(error);
    }
  }

  async actualizarPerfil(req: Request, res: Response, next: NextFunction) {
    try {
      res.status(200).json({ success: true, data: await authService.actualizarPerfil(req.user!.id, req.body ?? {}) });
    } catch (error) {
      next(error);
    }
  }
}

export const authController = new AuthController();
