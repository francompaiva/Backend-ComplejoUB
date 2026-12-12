import { Router } from 'express';
import authRoutes from './modules/auth/auth.routes.js';
import canchasRoutes from './modules/canchas/canchas.routes.js';
import reservasRoutes from './modules/reservas/reservas.routes.js';
import torneosRoutes from './modules/torneos/torneos.routes.js';
import equiposRoutes from './modules/equipos/equipos.routes.js';
import partidosRoutes from './modules/partidos/partidos.routes.js';
import listaEsperaRoutes from './modules/lista-espera/lista-espera.routes.js';
import sancionesRoutes from './modules/sanciones/sanciones.routes.js';
import notificacionesRoutes from './modules/notificaciones/notificaciones.routes.js';
import reportesRoutes from './modules/reportes/reportes.routes.js';
import adminRoutes from './modules/admin/admin.routes.js';

const router = Router();

import { asegurarConexion, estadoConexion } from './config/database.js';
import { requireDatabase } from './middlewares/database.middleware.js';

// Health check endpoint
router.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    database: estadoConexion() ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString(),
    service: 'Complejo Deportivo UB - Backend REST API',
    version: '1.0.0',
  });
});

// Comprueba MySQL de forma activa (lo despierta si estaba suspendido).
// Separado de /health para que los chequeos de Render no mantengan despierta la base.
router.get('/health/db', async (_req, res) => {
  const conectada = await asegurarConexion();
  res.status(conectada ? 200 : 503).json({
    success: conectada,
    data: { database: conectada ? 'connected' : 'disconnected' },
  });
});

// A partir de acá toda operación exige MySQL disponible
router.use(requireDatabase);

// Montar sub-rutas modulares
router.use('/auth', authRoutes);
router.use('/canchas', canchasRoutes);
router.use('/reservas', reservasRoutes);
router.use('/torneos', torneosRoutes);
router.use('/equipos', equiposRoutes);
router.use('/partidos', partidosRoutes);
router.use('/lista-espera', listaEsperaRoutes);
router.use('/sanciones', sancionesRoutes);
router.use('/notificaciones', notificacionesRoutes);
router.use('/reportes', reportesRoutes);
router.use('/admin', adminRoutes);

export default router;
