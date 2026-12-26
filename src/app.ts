/**
 * Construye la app de Express (sin escuchar en ningún puerto), para poder probarla.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config.js';
import { authRouter } from './routes/auth.js';
import { schedulesRouter } from './routes/schedules.js';
import { whatsappRouter } from './routes/whatsapp.js';
import { aiRouter } from './routes/ai.js';
import { webhookRouter } from './routes/webhook.js';

export function createApp(corsOrigins: string[] = config.corsOrigins) {
  const app = express();

  // Confiar en el primer proxy (Apache/Nginx del VPS) para que req.ip sea la IP
  // real del cliente (X-Forwarded-For) y el rate limit cuente por cliente.
  app.set('trust proxy', 1);

  // Cabeceras de seguridad (nosniff, HSTS, sin X-Powered-By, etc.).
  app.use(helmet());

  // CORS: solo los orígenes de CORS_ORIGINS (la app móvil no es un navegador y no lo usa).
  // `Retry-After` se expone para que la web pueda leer cuánto esperar tras un 429.
  app.use(
    cors({
      origin: corsOrigins.length
        ? (origin, cb) => cb(null, !origin || corsOrigins.includes(origin))
        : '*',
      exposedHeaders: ['Retry-After'],
      maxAge: 600,
    })
  );

  // Asistente IA: con AI_ENABLED apagado estas rutas no existen (404). El webhook va antes del
  // parser general porque tiene su propio límite de tamaño.
  if (config.ai.enabled) app.use('/webhook', webhookRouter);

  // Parser JSON tolerante: si el body llega vacío (un POST/DELETE sin cuerpo),
  // no intentamos parsearlo — así evitamos el 400 'entity.parse.failed'.
  const jsonParser = express.json({ limit: '16kb' });
  app.use((req, res, next) => {
    const len = req.headers['content-length'];
    if (!len || len === '0') return next();
    jsonParser(req, res, next);
  });

  // Healthcheck simple.
  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.use('/auth', authRouter);
  app.use('/schedules', schedulesRouter);
  app.use('/whatsapp', whatsappRouter);
  if (config.ai.enabled) app.use('/ai', aiRouter);

  // Manejador de errores centralizado (Express 5 propaga errores async).
  // Nunca devuelve err.message al cliente — puede exponer detalles internos.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const type = (err as { type?: string })?.type;
    if (type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' });
    if (type === 'entity.too.large') return res.status(413).json({ error: 'Solicitud demasiado grande' });
    if (type === 'encoding.unsupported') return res.status(415).json({ error: 'Formato no admitido' });
    console.error('[api] error:', err);
    res.status(500).json({ error: 'Error interno' });
  });

  return app;
}
