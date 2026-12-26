/**
 * Limitadores de tasa (rate limiting) en memoria.
 *
 * Protegen los endpoints sensibles de auth contra fuerza bruta y abuso:
 *  - `authLimiter`: login/registro (fuerza bruta de contraseñas).
 *  - `connectLimiter`: connect/cancel/state (crean/borran instancias de
 *    Evolution → caros; y /state permite enumerar números).
 *
 * Store en memoria (suficiente para un solo contenedor backend). Si se escala a
 * varias instancias habría que mover el store a Redis. El conteo es por IP, así
 * que el backend DEBE tener `trust proxy` activo detrás del reverse proxy del VPS
 * (ver index.ts) para que `req.ip` sea la IP real del cliente y no la del proxy.
 */
import rateLimit from 'express-rate-limit';
import type { AuthedRequest } from '../auth.js';

const WINDOW_MS = 15 * 60 * 1000; // 15 minutos

/** Login y registro: pocos intentos por ventana (anti fuerza bruta). */
export const authLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos, intenta más tarde' },
});

/**
 * Recuperar contraseña: cada petición envía un WhatsApp, así que se acota fuerte por IP
 * (además del cupo por número que aplica la ruta).
 */
export const forgotLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos, intenta más tarde' },
});

/**
 * /auth/state lo consulta la web cada 3 s mientras se vincula WhatsApp: tiene su propio
 * cupo, para que ese polling no consuma el de crear/cancelar instancias (connectLimiter).
 */
export const stateLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos, intenta más tarde' },
});

/**
 * API autenticada (/schedules, /whatsapp): por USUARIO, no por IP, para que varias personas
 * detrás de la misma red no se estorben. Va DESPUÉS de requireAuth.
 */
const perUser = (req: unknown) => (req as AuthedRequest).userPhone ?? 'anon';

export const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  keyGenerator: perUser,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes, intenta en un momento' },
});

/** Escrituras (crear, editar, borrar): más estrictas que las lecturas. */
export const writeLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  keyGenerator: perUser,
  skip: (req) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS',
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes, intenta en un momento' },
});

/** Listar grupos obliga a Evolution a consultar a WhatsApp (~10 s): pocas consultas por usuario. */
export const groupsLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 20,
  keyGenerator: perUser,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas consultas de grupos, intenta más tarde' },
});

/** Reconectar WhatsApp crea instancias en Evolution (caro): muy pocas por ventana. */
export const reconnectLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 6,
  keyGenerator: perUser,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos, intenta más tarde' },
});

/**
 * Connect/cancel: crean y borran instancias de Evolution (caro), así que el cupo es corto
 * y por IP, para frenar la creación masiva de instancias.
 */
export const connectLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos, intenta más tarde' },
});

/**
 * Panel del asistente IA: cupos propios, para que usarlo no gaste los de /schedules y
 * /whatsapp (que comparte la app móvil).
 */
export const aiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  keyGenerator: perUser,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes, intenta en un momento' },
});

/** Probar la clave o listar modelos llama al proveedor. */
export const aiProviderLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 30,
  keyGenerator: perUser,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas pruebas, intenta más tarde' },
});

/** Leer un PDF ocupa procesador y memoria. */
export const aiUploadLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 20,
  keyGenerator: perUser,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados archivos, intenta más tarde' },
});
