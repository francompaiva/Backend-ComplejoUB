import { Router } from 'express';
import { authController } from './auth.controller.js';
import { authMiddleware } from '../../middlewares/auth.middleware.js';

const router = Router();

// Rutas públicas
router.post('/register', (req, res, next) => authController.register(req, res, next));
router.post('/verificar-codigo', (req, res, next) => authController.verificarCodigo(req, res, next));
router.post('/reenviar-codigo', (req, res, next) => authController.reenviarCodigo(req, res, next));
router.post('/login', (req, res, next) => authController.login(req, res, next));

router.post('/recuperar', (req, res, next) => authController.solicitarRecuperacion(req, res, next));
router.post('/restablecer', (req, res, next) => authController.restablecerContrasena(req, res, next));

// Rutas protegidas
router.put('/contrasena', authMiddleware, (req, res, next) => authController.cambiarContrasena(req, res, next));
router.put('/perfil', authMiddleware, (req, res, next) => authController.actualizarPerfil(req, res, next));
router.get('/me', authMiddleware, (req, res, next) => authController.getMe(req, res, next));
router.put('/dni', authMiddleware, (req, res, next) => authController.actualizarDni(req, res, next));

export default router;
