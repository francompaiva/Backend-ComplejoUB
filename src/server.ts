import express from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { ENV } from './config/env.js';
import { initDatabase } from './config/database.js';
import { errorHandler } from './middlewares/error.middleware.js';
import { swaggerDocument } from './config/swagger.js';
import apiRoutes from './routes.js';

const app = express();

// Render antepone un proxy: necesario para conocer la IP real del cliente.
app.set('trust proxy', 1);

const ORIGENES_CONFIGURADOS = ENV.CORS_ORIGIN.split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .filter((o) => o && o !== '*');

function origenPermitido(origin: string): boolean {
  if (ORIGENES_CONFIGURADOS.includes(origin)) return true;
  try {
    const { hostname, protocol } = new URL(origin);
    if (hostname === 'localhost' || hostname === '127.0.0.1') return true;
    return protocol === 'https:' && hostname.endsWith('.vercel.app');
  } catch {
    return false;
  }
}

// Middlewares globales
app.use(cors({
  origin: (origin, callback) => callback(null, !origin || origenPermitido(origin)),
  credentials: true,
}));

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Logger básico de solicitudes HTTP
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    console.log(`[HTTP] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${duration}ms)`);
  });
  next();
});

// Documentación interactiva Swagger / OpenAPI
app.use('/api/v1/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
app.get('/api/v1/docs.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(swaggerDocument);
});
app.get('/api/docs', (_req, res) => res.redirect('/api/v1/docs'));
app.get('/docs', (_req, res) => res.redirect('/api/v1/docs'));

// Rutas de API
app.use('/api/v1', apiRoutes);

// Manejador de rutas no encontradas (404)
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      message: `Ruta no encontrada: ${req.method} ${req.originalUrl}`,
      statusCode: 404,
    },
  });
});

// Manejador global de errores
app.use(errorHandler);

// Iniciar servidor
async function startServer() {
  const server = app.listen(ENV.PORT, () => {
    console.log(`====================================================`);
    console.log(`  COMPLEJO DEPORTIVO UB - BACKEND API`);
    console.log(`  Servidor activo en: http://localhost:${ENV.PORT}`);
    console.log(`  Health Check: http://localhost:${ENV.PORT}/api/v1/health`);
    console.log(`  Swagger Docs: http://localhost:${ENV.PORT}/api/v1/docs`);
    console.log(`  Modo: ${ENV.NODE_ENV}`);
    console.log(`====================================================`);
  });

  // El servidor queda disponible de inmediato; la conexión despierta a MySQL si estaba suspendido.
  void initDatabase();

  const shutdown = () => {
    console.log('\n[Server] Cerrando servidor de forma ordenada...');
    server.close(() => {
      console.log('[Server] Servidor cerrado.');
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer();

export default app;
