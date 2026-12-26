/**
 * Respuestas automáticas a contactos elegidos. Toda consulta va parametrizada y filtrada por
 * user_id; la conversación se guarda cifrada y como máximo un día.
 */
import { sql } from '../db/client.js';
import { consume } from './aiRepo.js';
import type { ChatMessage } from './prompt.js';
import type { AutoSchedule } from './schedule.js';
import { decrypt, encrypt } from './secrets.js';

/** Al cambiar lo que se acepta al encenderlas, subir esta versión (y el texto en la web). */
export const AUTO_CONSENT_VERSION = '2026-12-26';
export const MAX_CONTACTS = 50;
/** Respuestas de IA por contacto y hora: frena abusos y bucles entre dos bots. */
export const CONTACT_HOURLY_LIMIT = 10;
/** El aviso de no disponible no se repite a la misma persona antes de esto. */
export const AWAY_REPEAT_HOURS = 4;
export const HISTORY_HOURS = 24;
const HISTORY_MESSAGES = 20;

export type AutoContact = {
  phone: string;
  name: string;
  /** away = texto fijo, sin IA. ai = responde la IA con `text` como contexto. */
  mode: 'away' | 'ai';
  text: string;
  enabled: boolean;
  schedule: AutoSchedule | null;
  pausedUntil: Date | null;
  /** PDF que la IA puede usar con este contacto. */
  documentIds: string[];
};
export type AutoContactInput = Omit<AutoContact, 'phone' | 'pausedUntil' | 'documentIds'> & { documentIds?: string[] };

const toContact = (r: Record<string, any>): AutoContact => ({
  phone: r.phone,
  name: r.name,
  mode: r.mode === 'ai' ? 'ai' : 'away',
  text: r.body,
  enabled: r.enabled,
  schedule: r.days ? { days: r.days, from: r.from_time, to: r.to_time } : null,
  pausedUntil: r.paused_until,
  documentIds: r.document_ids,
});

export async function listContacts(userId: string): Promise<AutoContact[]> {
  const rows = await sql`SELECT * FROM ai_contacts WHERE user_id = ${userId} ORDER BY lower(name), phone`;
  return rows.map(toContact);
}

export async function getContact(userId: string, phone: string): Promise<AutoContact | null> {
  const [r] = await sql`SELECT * FROM ai_contacts WHERE user_id = ${userId} AND phone = ${phone}`;
  return r ? toContact(r) : null;
}

/** Crea o cambia un contacto y borra su conversación (el contexto pudo cambiar). false si ya hay demasiados. */
export async function saveContact(userId: string, phone: string, c: AutoContactInput): Promise<boolean> {
  const s = c.schedule;
  return sql.begin(async (tx) => {
    // Bloquea la fila del usuario: dos altas a la vez no superan el máximo.
    await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const [{ others }] = await tx`
      SELECT count(*)::int AS others FROM ai_contacts WHERE user_id = ${userId} AND phone <> ${phone}`;
    if (others >= MAX_CONTACTS) return false;
    await tx`
      INSERT INTO ai_contacts (user_id, phone, name, mode, body, enabled, days, from_time, to_time, document_ids)
      VALUES (${userId}, ${phone}, ${c.name}, ${c.mode}, ${c.text}, ${c.enabled},
              ${s ? s.days : null}, ${s ? s.from : null}, ${s ? s.to : null},
              ARRAY(SELECT id FROM ai_documents WHERE user_id = ${userId} AND id = ANY(${c.documentIds ?? []}::uuid[])))
      ON CONFLICT (user_id, phone) DO UPDATE SET
        name = EXCLUDED.name, mode = EXCLUDED.mode, body = EXCLUDED.body, enabled = EXCLUDED.enabled,
        days = EXCLUDED.days, from_time = EXCLUDED.from_time, to_time = EXCLUDED.to_time,
        document_ids = EXCLUDED.document_ids,
        last_away_at = NULL, updated_at = now()`;
    await tx`DELETE FROM ai_contact_messages WHERE user_id = ${userId} AND phone = ${phone}`;
    return true;
  });
}

export async function deleteContact(userId: string, phone: string): Promise<void> {
  await sql`DELETE FROM ai_contacts WHERE user_id = ${userId} AND phone = ${phone}`;
}

/** Enciende o apaga todas. Apagar borra las conversaciones. */
export async function setAuto(userId: string, enabled: boolean): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      UPDATE ai_settings SET auto_enabled = ${enabled}, updated_at = now(),
        auto_consent_at = CASE WHEN ${enabled} AND auto_consent_version IS DISTINCT FROM ${AUTO_CONSENT_VERSION} THEN now() ELSE auto_consent_at END,
        auto_consent_version = CASE WHEN ${enabled} THEN ${AUTO_CONSENT_VERSION} ELSE auto_consent_version END
      WHERE user_id = ${userId}`;
    if (!enabled) await tx`DELETE FROM ai_contact_messages WHERE user_id = ${userId}`;
  });
}

export async function savePreferences(userId: string, p: { pauseMinutes: number; dailyLimit: number }): Promise<void> {
  await sql`
    INSERT INTO ai_settings (user_id, auto_pause_minutes, auto_daily_limit)
    VALUES (${userId}, ${p.pauseMinutes}, ${p.dailyLimit})
    ON CONFLICT (user_id) DO UPDATE SET auto_pause_minutes = EXCLUDED.auto_pause_minutes,
      auto_daily_limit = EXCLUDED.auto_daily_limit, updated_at = now()`;
}

/** El usuario escribió él mismo: se pausa ese contacto y se olvida lo conversado. */
export async function pause(userId: string, phone: string, until: Date): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`UPDATE ai_contacts SET paused_until = ${until} WHERE user_id = ${userId} AND phone = ${phone}`;
    await tx`DELETE FROM ai_contact_messages WHERE user_id = ${userId} AND phone = ${phone}`;
  });
}

export async function resume(userId: string, phone: string): Promise<void> {
  await sql`UPDATE ai_contacts SET paused_until = NULL WHERE user_id = ${userId} AND phone = ${phone}`;
}

/** true si toca enviar el aviso de no disponible (y lo reserva, para no repetirlo). */
export async function claimAway(userId: string, phone: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - AWAY_REPEAT_HOURS * 3_600_000);
  const rows = await sql`
    UPDATE ai_contacts SET last_away_at = ${now}
    WHERE user_id = ${userId} AND phone = ${phone} AND (last_away_at IS NULL OR last_away_at <= ${since})
    RETURNING phone`;
  return rows.length > 0;
}

// ---------- Límites: aparte de los del usuario, para que un contacto no lo deje sin consultas ----------

export const autoDay = (now: Date) => `${now.toISOString().slice(0, 10)}:auto`;

export const consumeAutoQuota = (userId: string, phone: string, dailyLimit: number, now: Date) =>
  consume(userId, [
    { which: 'hour', bucket: `${now.toISOString().slice(0, 13)}:${phone}`, limit: CONTACT_HOURLY_LIMIT },
    { which: 'day', bucket: autoDay(now), limit: dailyLimit },
  ]);

export async function autoUsage(userId: string, now: Date): Promise<number> {
  const [r] = await sql`SELECT count FROM ai_usage WHERE user_id = ${userId} AND bucket = ${autoDay(now)}`;
  return r?.count ?? 0;
}

// ---------- Conversación ----------

const context = (userId: string, phone: string) => `contact:${userId}:${phone}`;
const historySince = (now: Date) => new Date(now.getTime() - HISTORY_HOURS * 3_600_000);

export async function getHistory(userId: string, phone: string, now: Date): Promise<ChatMessage[]> {
  const rows = await sql`
    SELECT role, content_enc FROM ai_contact_messages
    WHERE user_id = ${userId} AND phone = ${phone} AND created_at > ${historySince(now)}
    ORDER BY id DESC LIMIT ${HISTORY_MESSAGES}`;
  return rows.reverse().map((r) => ({ role: r.role, content: decrypt(r.content_enc, context(userId, phone)) }));
}

export async function saveExchange(userId: string, phone: string, question: string, answer: string, now: Date): Promise<void> {
  const enc = (t: string) => encrypt(t, context(userId, phone));
  // Con SELECT: si el contacto se eliminó mientras tanto, no se guarda nada (ni falla).
  for (const [role, text] of [['user', question], ['assistant', answer]] as const) {
    await sql`
      INSERT INTO ai_contact_messages (user_id, phone, role, content_enc, created_at)
      SELECT user_id, phone, ${role}, ${enc(text)}, ${now} FROM ai_contacts WHERE user_id = ${userId} AND phone = ${phone}`;
  }
}

export async function purgeOld(now: Date): Promise<void> {
  await sql`DELETE FROM ai_contact_messages WHERE created_at <= ${historySince(now)}`;
}
