/**
 * Configuración central del backend. Lee variables del archivo .env.
 */
import 'dotenv/config';

const PLACEHOLDER_SECRET = 'cambia_esto_por_un_valor_aleatorio_largo';
const MIN_SECRET_LENGTH = 32;

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Falta la variable de entorno ${name}. Copia .env.example a .env y complétala.`
    );
  }
  return value;
}

function requiredSecret(name: string): string {
  const value = required(name);
  if (value === PLACEHOLDER_SECRET || value.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `${name} es inseguro: debe tener al menos ${MIN_SECRET_LENGTH} caracteres y no puede ser el valor de ejemplo.`
    );
  }
  return value;
}

/** Identificadores del JWT: issuer y audience. */
export const JWT_ISSUER = 'whatsapp-scheduler';
export const JWT_AUDIENCE = 'whatsapp-scheduler-app';

export const config = {
  port: Number(process.env.PORT ?? 3000),

  // Postgres (connection string). En docker-compose apunta al servicio `appdb`:
  // postgresql://app:pass@appdb:5432/reminders
  databaseUrl: required('DATABASE_URL'),

  // Evolution API
  evolution: {
    baseUrl: (process.env.EVOLUTION_BASE_URL ?? 'http://localhost:8080').replace(
      /\/$/,
      ''
    ),
    apiKey: required('EVOLUTION_API_KEY'),
    // PREFIJO de instancia. Cada usuario tiene su instancia:
    // `{prefix}-{numero}`, ej: whatsapp-scheduler-51930299310.
    instancePrefix: process.env.EVOLUTION_INSTANCE_PREFIX ?? 'whatsapp-scheduler',
  },

  // Secreto para firmar los JWT de sesión.
  jwtSecret: requiredSecret('JWT_SECRET'),
  // Duración del token de sesión.
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '7d',

  // Orígenes web permitidos por CORS (separados por coma), p. ej. la web en Vercel.
  // La app móvil no usa CORS (no es un navegador). Vacío = cualquier origen (se avisa al arrancar).
  corsOrigins: (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean),

  // Cada cuánto corre el scheduler (cron). Por defecto cada minuto.
  cronExpression: process.env.CRON_EXPRESSION ?? '* * * * *',

  // Máximo de destinatarios (personas y grupos) por recordatorio. Tope 10: la ventana de
  // reparto es de 5 min con al menos 20 s entre envíos, y más destinatarios no cabrían.
  maxRecipients: intInRange('MAX_RECIPIENTS', 5, 1, 10),

  // Asistente IA (src/ai). Apagado por defecto: sin AI_ENABLED=true no hay rutas ni webhook.
  ai: loadAiConfig(),
};

export type AiConfig = {
  enabled: boolean;
  /** 32 bytes: cifra las API keys y el historial de las conversaciones. */
  masterKey: Buffer;
  webhookSecret: string;
  /** Dirección del backend VISTA DESDE Evolution (red interna de Docker). */
  webhookUrl: string;
  trustLidSelfChat: boolean;
  /** Registra la FORMA de cada aviso (nunca texto ni números) para diagnosticar. */
  debug: boolean;
};

/** Con la IA encendida los secretos son obligatorios; apagada no se exige nada nuevo. */
export function loadAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig {
  if (env.AI_ENABLED !== 'true') {
    return { enabled: false, masterKey: Buffer.alloc(0), webhookSecret: '', webhookUrl: '', trustLidSelfChat: false, debug: false };
  }
  const key = env.SECRETS_MASTER_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(key)) {
    throw new Error('SECRETS_MASTER_KEY debe tener 64 caracteres hexadecimales (openssl rand -hex 32).');
  }
  const webhookSecret = env.EVOLUTION_WEBHOOK_SECRET ?? '';
  if (webhookSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`EVOLUTION_WEBHOOK_SECRET debe tener al menos ${MIN_SECRET_LENGTH} caracteres (openssl rand -hex 32).`);
  }
  return {
    enabled: true,
    masterKey: Buffer.from(key, 'hex'),
    webhookSecret,
    webhookUrl: env.AI_WEBHOOK_URL || 'http://backend:3000/webhook/evolution',
    // Ver incoming.ts: activar SOLO tras comprobar con mensajes reales que es seguro.
    trustLidSelfChat: env.AI_TRUST_LID_SELF_CHAT === 'true',
    debug: env.AI_DEBUG === 'true',
  };
}

/**
 * Entero opcional del entorno, validado en un rango. Un valor inválido detiene el arranque
 * (mejor eso que un límite absurdo en silencio).
 */
function intInRange(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} debe ser un entero entre ${min} y ${max} (recibido: "${raw}").`);
  }
  return n;
}

/** Construye el nombre de instancia de Evolution para un número dado. */
export function instanceNameFor(phone: string): string {
  return `${config.evolution.instancePrefix}-${phone}`;
}

/**
 * Normaliza un número al formato que espera WhatsApp/Evolution: solo dígitos y
 * con código de país. Si llegan 9 dígitos (formato local de Perú), prefija 51.
 *
 * Ej: "+51 930 299 310" -> "51930299310" ; "930299310" -> "51930299310".
 *
 * Se usa tanto para la identidad del usuario (su propio número) como para el
 * número de contacto de cada recordatorio: sin el código de país, Evolution
 * responde `exists:false` y el envío falla.
 */
export function normalizePhone(raw: unknown): string {
  const digits = String(raw ?? '').replace(/[^\d]/g, '');
  return digits.length === 9 ? `51${digits}` : digits;
}
