import express from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { ENV } from './config/env.js';
import { initDatabase } from './config/database.js';
import { errorHandler } from './middlewares/error.middleware.js';
import { swaggerDocument } from './config/swagger.js';
import apiRoutes from './routes.js';
import { esOrigenPermitido, parsearOrigenesCors } from './config/cors.js';

const app = express();

// Render antepone un proxy: necesario para conocer la IP real del cliente.
app.set('trust proxy', 1);

const ORIGENES_CONFIGURADOS = parsearOrigenesCors(ENV.CORS_ORIGIN);

if (ENV.NODE_ENV === 'production' && ORIGENES_CONFIGURADOS.length === 0) {
  console.warn(
    '[CORS] Advertencia: CORS_ORIGIN no define orígenes válidos en producción; ' +
    'las solicitudes cross-origin desde navegadores serán rechazadas.'
  );
}

// Middlewares globales
app.use(cors({
  origin: (origin, callback) =>
    callback(null, !origin || esOrigenPermitido(origin, ORIGENES_CONFIGURADOS, ENV.NODE_ENV)),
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
