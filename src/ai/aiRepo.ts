/**
 * Datos del asistente IA. Toda consulta va parametrizada y filtrada por user_id. Las API keys y
 * el historial entran y salen cifrados.
 */
import { sql } from '../db/client.js';
import type { ChatMessage } from './prompt.js';
import { PROVIDERS, type ProviderId } from './providers.js';
import { decrypt, encrypt } from './secrets.js';

export const IDLE_MINUTES = 30;
const HISTORY_MESSAGES = 20;

export type AiSettings = {
  enabled: boolean;
  provider: ProviderId | null;
  instructions: string;
  hourlyLimit: number;
  dailyLimit: number;
  consentVersion: string | null;
  webhookOk: boolean;
  /** Respuestas automáticas a contactos (autoRepo.ts). */
  autoEnabled: boolean;
  autoConsentVersion: string | null;
  autoPauseMinutes: number;
  autoDailyLimit: number;
  /** IA en grupos (groupsRepo.ts). */
  groupsEnabled: boolean;
  groupsConsentVersion: string | null;
};

export const DEFAULT_SETTINGS: AiSettings = {
  enabled: false,
  provider: null,
  instructions: '',
  hourlyLimit: 20,
  dailyLimit: 100,
  consentVersion: null,
  webhookOk: false,
  autoEnabled: false,
  autoConsentVersion: null,
  autoPauseMinutes: 60,
  autoDailyLimit: 50,
  groupsEnabled: false,
  groupsConsentVersion: null,
};

/** Lo que se puede mostrar de una clave guardada: nunca la clave. */
export type ProviderInfo = { provider: ProviderId; model: string; last4: string };

const isProvider = (v: unknown): v is ProviderId => PROVIDERS.includes(v as ProviderId);

export async function getSettings(userId: string): Promise<AiSettings> {
  const [r] = await sql`SELECT * FROM ai_settings WHERE user_id = ${userId}`;
  if (!r) return { ...DEFAULT_SETTINGS };
  return {
    enabled: r.enabled,
    provider: isProvider(r.provider) ? r.provider : null,
    instructions: r.instructions,
    hourlyLimit: r.hourly_limit,
    dailyLimit: r.daily_limit,
    consentVersion: r.consent_version,
    webhookOk: r.webhook_ok,
    autoEnabled: r.auto_enabled,
    autoConsentVersion: r.auto_consent_version,
    autoPauseMinutes: r.auto_pause_minutes,
    autoDailyLimit: r.auto_daily_limit,
    groupsEnabled: r.groups_enabled,
    groupsConsentVersion: r.groups_consent_version,
  };
}

export async function savePreferences(
  userId: string,
  p: { instructions: string; hourlyLimit: number; dailyLimit: number }
): Promise<void> {
  await sql`
    INSERT INTO ai_settings (user_id, instructions, hourly_limit, daily_limit)
    VALUES (${userId}, ${p.instructions}, ${p.hourlyLimit}, ${p.dailyLimit})
    ON CONFLICT (user_id) DO UPDATE SET
      instructions = EXCLUDED.instructions, hourly_limit = EXCLUDED.hourly_limit,
      daily_limit = EXCLUDED.daily_limit, updated_at = now()`;
}

/** Cambia el proveedor activo, solo si el usuario tiene una clave guardada para él. */
export async function setActiveProvider(userId: string, provider: ProviderId): Promise<boolean> {
  const rows = await sql`
    INSERT INTO ai_settings (user_id, provider)
    SELECT user_id, provider FROM ai_provider_keys WHERE user_id = ${userId} AND provider = ${provider}
    ON CONFLICT (user_id) DO UPDATE SET provider = EXCLUDED.provider, updated_at = now()
    RETURNING user_id`;
  return rows.length > 0;
}

export async function enable(userId: string, consentVersion: string): Promise<void> {
  await sql`
    UPDATE ai_settings SET enabled = true, consent_version = ${consentVersion},
      consent_at = CASE WHEN consent_version = ${consentVersion} THEN consent_at ELSE now() END,
      updated_at = now()
    WHERE user_id = ${userId}`;
}

/** Apagar también borra las conversaciones y apaga las respuestas automáticas y los grupos. */
export async function disable(userId: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`UPDATE ai_settings SET enabled = false, auto_enabled = false, groups_enabled = false, updated_at = now() WHERE user_id = ${userId}`;
    await tx`DELETE FROM ai_contact_messages WHERE user_id = ${userId}`;
    await tx`DELETE FROM ai_sessions WHERE user_id = ${userId}`;
  });
}

export async function setWebhookOk(userId: string, ok: boolean): Promise<void> {
  await sql`UPDATE ai_settings SET webhook_ok = ${ok} WHERE user_id = ${userId}`;
}

export async function listEnabled(): Promise<{ userId: string; instanceName: string }[]> {
  const rows = await sql`
    SELECT u.id, u.instance_name FROM ai_settings s JOIN users u ON u.id = s.user_id WHERE s.enabled`;
  return rows.map((r) => ({ userId: r.id, instanceName: r.instance_name }));
}

// ---------- Claves ----------

const keyContext = (userId: string, provider: string) => `key:${userId}:${provider}`;

export async function listProviders(userId: string): Promise<ProviderInfo[]> {
  const rows = await sql`
    SELECT provider, model, last4 FROM ai_provider_keys WHERE user_id = ${userId}`;
  return rows
    .filter((r) => isProvider(r.provider))
    .map((r) => ({ provider: r.provider, model: r.model, last4: r.last4 }))
    .sort((a, b) => PROVIDERS.indexOf(a.provider) - PROVIDERS.indexOf(b.provider));
}

/** Guarda la clave y el modelo. El primer proveedor configurado queda como activo. */
export async function saveProvider(userId: string, provider: ProviderId, apiKey: string, model: string): Promise<void> {
  const enc = encrypt(apiKey, keyContext(userId, provider));
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO ai_provider_keys (user_id, provider, key_enc, last4, model)
      VALUES (${userId}, ${provider}, ${enc}, ${apiKey.slice(-4)}, ${model})
      ON CONFLICT (user_id, provider) DO UPDATE SET
        key_enc = EXCLUDED.key_enc, last4 = EXCLUDED.last4, model = EXCLUDED.model, updated_at = now()`;
    await tx`
      INSERT INTO ai_settings (user_id, provider) VALUES (${userId}, ${provider})
      ON CONFLICT (user_id) DO UPDATE SET provider = COALESCE(ai_settings.provider, EXCLUDED.provider)`;
  });
}

export async function updateModel(userId: string, provider: ProviderId, model: string): Promise<boolean> {
  const rows = await sql`
    UPDATE ai_provider_keys SET model = ${model}, updated_at = now()
    WHERE user_id = ${userId} AND provider = ${provider} RETURNING provider`;
  return rows.length > 0;
}

export async function deleteProvider(userId: string, provider: ProviderId): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`DELETE FROM ai_provider_keys WHERE user_id = ${userId} AND provider = ${provider}`;
    await tx`UPDATE ai_settings SET provider = NULL WHERE user_id = ${userId} AND provider = ${provider}`;
  });
}

/** Clave descifrada: solo para llamar al proveedor. Nunca debe salir en una respuesta ni en un log. */
export async function getCredentials(
  userId: string,
  provider: ProviderId
): Promise<{ apiKey: string; model: string } | null> {
  const [r] = await sql`
    SELECT key_enc, model FROM ai_provider_keys WHERE user_id = ${userId} AND provider = ${provider}`;
  return r ? { apiKey: decrypt(r.key_enc, keyContext(userId, provider)), model: r.model } : null;
}

// ---------- Conversación ----------

const messageContext = (userId: string, sessionId: string) => `msg:${userId}:${sessionId}`;
const idleSince = (now: Date) => new Date(now.getTime() - IDLE_MINUTES * 60_000);

/** Abre una conversación nueva (si había otra, se borra con su historial). */
export async function startSession(userId: string, now: Date): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`DELETE FROM ai_sessions WHERE user_id = ${userId}`;
    await tx`
      INSERT INTO ai_sessions (user_id, id, started_at, last_activity_at)
      VALUES (${userId}, ${crypto.randomUUID()}, ${now}, ${now})`;
  });
}

export async function getSession(userId: string, now: Date): Promise<{ id: string; expired: boolean } | null> {
  const [r] = await sql`SELECT id, last_activity_at FROM ai_sessions WHERE user_id = ${userId}`;
  return r ? { id: r.id, expired: r.last_activity_at <= idleSince(now) } : null;
}

export async function touchSession(userId: string, sessionId: string, now: Date): Promise<void> {
  await sql`UPDATE ai_sessions SET last_activity_at = ${now} WHERE user_id = ${userId} AND id = ${sessionId}`;
}

/** true si había una conversación y se borró. */
export async function endSession(userId: string): Promise<boolean> {
  return (await sql`DELETE FROM ai_sessions WHERE user_id = ${userId} RETURNING user_id`).length > 0;
}

/** Borra las conversaciones inactivas y devuelve de quién eran, para avisarles una sola vez. */
export async function closeIdleSessions(now: Date): Promise<{ phone: string; instanceName: string }[]> {
  const rows = await sql`
    DELETE FROM ai_sessions s USING users u
    WHERE u.id = s.user_id AND s.last_activity_at <= ${idleSince(now)}
    RETURNING u.phone, u.instance_name`;
  return rows.map((r) => ({ phone: r.phone, instanceName: r.instance_name }));
}

export async function getHistory(userId: string, sessionId: string): Promise<ChatMessage[]> {
  const rows = await sql`
    SELECT m.role, m.content_enc FROM ai_messages m JOIN ai_sessions s ON s.user_id = m.user_id
    WHERE m.user_id = ${userId} AND s.id = ${sessionId}
    ORDER BY m.id DESC LIMIT ${HISTORY_MESSAGES}`;
  return rows
    .reverse()
    .map((r) => ({ role: r.role, content: decrypt(r.content_enc, messageContext(userId, sessionId)) }));
}

/** Guarda pregunta y respuesta. false si la conversación se cerró mientras tanto. */
export async function saveExchange(
  userId: string,
  sessionId: string,
  question: string,
  answer: string,
  now: Date
): Promise<boolean> {
  const ctx = messageContext(userId, sessionId);
  return sql.begin(async (tx) => {
    const alive = await tx`
      UPDATE ai_sessions SET last_activity_at = ${now}
      WHERE user_id = ${userId} AND id = ${sessionId} RETURNING id`;
    if (alive.length === 0) return false;
    await tx`INSERT INTO ai_messages (user_id, role, content_enc) VALUES (${userId}, 'user', ${encrypt(question, ctx)})`;
    await tx`INSERT INTO ai_messages (user_id, role, content_enc) VALUES (${userId}, 'assistant', ${encrypt(answer, ctx)})`;
    return true;
  });
}

// ---------- Duplicados y límites ----------

/** true la primera vez que se ve ese mensaje. */
export async function markSeen(userId: string, messageId: string): Promise<boolean> {
  const rows = await sql`
    INSERT INTO ai_seen_messages (user_id, message_id) VALUES (${userId}, ${messageId})
    ON CONFLICT DO NOTHING RETURNING message_id`;
  return rows.length > 0;
}

const hourBucket = (d: Date) => d.toISOString().slice(0, 13);
const dayBucket = (d: Date) => d.toISOString().slice(0, 10);

class LimitReached extends Error {
  constructor(public which: 'hour' | 'day') {
    super(which);
  }
}

/** Cuenta una consulta ANTES de hacerla (atómico). Devuelve qué límite se alcanzó, o null si pasa. */
export async function consume(
  userId: string,
  steps: { which: 'hour' | 'day'; bucket: string; limit: number }[]
): Promise<'hour' | 'day' | null> {
  try {
    await sql.begin(async (tx) => {
      for (const { which, bucket, limit } of steps) {
        const rows = await tx`
          INSERT INTO ai_usage AS a (user_id, bucket, count) VALUES (${userId}, ${bucket}, 1)
          ON CONFLICT (user_id, bucket) DO UPDATE SET count = a.count + 1 WHERE a.count < ${limit}
          RETURNING count`;
        if (rows.length === 0) throw new LimitReached(which);
      }
    });
    return null;
  } catch (err) {
    if (err instanceof LimitReached) return err.which;
    throw err;
  }
}

export const consumeQuota = (userId: string, limits: { hourly: number; daily: number }, now: Date) =>
  consume(userId, [
    { which: 'day', bucket: dayBucket(now), limit: limits.daily },
    { which: 'hour', bucket: hourBucket(now), limit: limits.hourly },
  ]);

export async function getUsage(userId: string, now: Date): Promise<{ hour: number; day: number }> {
  const rows = await sql`
    SELECT bucket, count FROM ai_usage
    WHERE user_id = ${userId} AND bucket IN (${hourBucket(now)}, ${dayBucket(now)})`;
  const of = (b: string) => rows.find((r) => r.bucket === b)?.count ?? 0;
  return { hour: of(hourBucket(now)), day: of(dayBucket(now)) };
}

/** Limpieza: IDs de más de un día y contadores de más de 30. */
export async function purgeOld(now: Date): Promise<void> {
  await sql`DELETE FROM ai_seen_messages WHERE created_at < ${new Date(now.getTime() - 86_400_000)}`;
  await sql`DELETE FROM ai_usage WHERE bucket < ${dayBucket(new Date(now.getTime() - 30 * 86_400_000))}`;
  // Los contadores por contacto incluyen su número: duran lo mínimo.
  await sql`DELETE FROM ai_usage WHERE bucket LIKE '%:%' AND bucket < ${dayBucket(new Date(now.getTime() - 86_400_000))}`;
}
