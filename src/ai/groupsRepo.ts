/** Grupos donde la IA contesta. Toda consulta va parametrizada y filtrada por user_id. */
import { createHash } from 'node:crypto';
import { sql } from '../db/client.js';
import { consume } from './aiRepo.js';
import { autoDay } from './autoRepo.js';

/** Al cambiar lo que se acepta al encenderlos, subir esta versión (y el texto en la web). */
export const GROUPS_CONSENT_VERSION = '2026-12-26';
export const MAX_GROUPS = 20;
export const GROUP_HOURLY_LIMIT = 20;
export const PERSON_HOURLY_LIMIT = 5;

export type AiGroup = {
  groupId: string;
  name: string;
  /** me = solo el usuario puede preguntar. members = cualquiera del grupo. */
  who: 'me' | 'members';
  text: string;
  enabled: boolean;
  documentIds: string[];
};

const toGroup = (r: Record<string, any>): AiGroup => ({
  groupId: r.group_id,
  name: r.name,
  who: r.who === 'members' ? 'members' : 'me',
  text: r.body,
  enabled: r.enabled,
  documentIds: r.document_ids,
});

export async function listGroups(userId: string): Promise<AiGroup[]> {
  const rows = await sql`SELECT * FROM ai_groups WHERE user_id = ${userId} ORDER BY lower(name), group_id`;
  return rows.map(toGroup);
}

export async function getGroup(userId: string, groupId: string): Promise<AiGroup | null> {
  const [r] = await sql`SELECT * FROM ai_groups WHERE user_id = ${userId} AND group_id = ${groupId}`;
  return r ? toGroup(r) : null;
}

/** false si ya hay demasiados. Los PDF que no sean del usuario se ignoran. */
export async function saveGroup(userId: string, g: AiGroup): Promise<boolean> {
  return sql.begin(async (tx) => {
    await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const [{ others }] = await tx`
      SELECT count(*)::int AS others FROM ai_groups WHERE user_id = ${userId} AND group_id <> ${g.groupId}`;
    if (others >= MAX_GROUPS) return false;
    await tx`
      INSERT INTO ai_groups (user_id, group_id, name, who, body, enabled, document_ids)
      VALUES (${userId}, ${g.groupId}, ${g.name}, ${g.who}, ${g.text}, ${g.enabled},
              ARRAY(SELECT id FROM ai_documents WHERE user_id = ${userId} AND id = ANY(${g.documentIds}::uuid[])))
      ON CONFLICT (user_id, group_id) DO UPDATE SET
        name = EXCLUDED.name, who = EXCLUDED.who, body = EXCLUDED.body, enabled = EXCLUDED.enabled,
        document_ids = EXCLUDED.document_ids, updated_at = now()`;
    return true;
  });
}

export async function deleteGroup(userId: string, groupId: string): Promise<void> {
  await sql`DELETE FROM ai_groups WHERE user_id = ${userId} AND group_id = ${groupId}`;
}

export async function setGroups(userId: string, enabled: boolean): Promise<void> {
  await sql`
    UPDATE ai_settings SET groups_enabled = ${enabled}, updated_at = now(),
      groups_consent_at = CASE WHEN ${enabled} AND groups_consent_version IS DISTINCT FROM ${GROUPS_CONSENT_VERSION} THEN now() ELSE groups_consent_at END,
      groups_consent_version = CASE WHEN ${enabled} THEN ${GROUPS_CONSENT_VERSION} ELSE groups_consent_version END
    WHERE user_id = ${userId}`;
}

/** Tope por persona, por grupo y el diario que comparten contactos y grupos. */
export function consumeGroupQuota(userId: string, groupId: string, sender: string, dailyLimit: number, now: Date) {
  const hour = now.toISOString().slice(0, 13);
  // Resumen y no el número: el contador no necesita saber quién preguntó.
  const person = createHash('sha256').update(`${userId}:${groupId}:${sender}`).digest('hex').slice(0, 24);
  return consume(userId, [
    { which: 'hour', bucket: `${hour}:p:${person}`, limit: PERSON_HOURLY_LIMIT },
    { which: 'hour', bucket: `${hour}:g:${groupId}`, limit: GROUP_HOURLY_LIMIT },
    { which: 'day', bucket: autoDay(now), limit: dailyLimit },
  ]);
}
