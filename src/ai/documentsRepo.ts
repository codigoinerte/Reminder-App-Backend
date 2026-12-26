/**
 * PDF del usuario. Se guarda solo su texto, cifrado y en fragmentos; el archivo no se conserva.
 * Toda consulta filtra por user_id: un ID ajeno se comporta como si no existiera.
 */
import { randomUUID } from 'node:crypto';
import { sql } from '../db/client.js';
import { pickChunks, splitPage, type Chunk } from './retrieval.js';
import { decrypt, encrypt } from './secrets.js';

export const MAX_DOCUMENTS = 20;
/** PDF que puede usar cada contacto, cada grupo o el chat propio. */
export const MAX_LINKED = 5;

export type AiDocument = { id: string; name: string; pages: number; ownChat: boolean; createdAt: Date };

const context = (userId: string, id: string) => `document:${userId}:${id}`;

export async function listDocuments(userId: string): Promise<AiDocument[]> {
  const rows = await sql`
    SELECT id, name, pages, own_chat, created_at FROM ai_documents WHERE user_id = ${userId} ORDER BY created_at DESC, id`;
  return rows.map((r) => ({ id: r.id, name: r.name, pages: r.pages, ownChat: r.own_chat, createdAt: r.created_at }));
}

export async function countDocuments(userId: string): Promise<number> {
  const [r] = await sql`SELECT count(*)::int AS n FROM ai_documents WHERE user_id = ${userId}`;
  return r.n;
}

/** false si el usuario ya tiene el máximo. */
export async function saveDocument(userId: string, name: string, pages: string[]): Promise<boolean> {
  const id = randomUUID();
  const rows = pages.flatMap((text, i) =>
    splitPage(text).map((t) => ({ document_id: id, page: i + 1, content_enc: encrypt(t, context(userId, id)) }))
  );
  return sql.begin(async (tx) => {
    await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const [{ n }] = await tx`SELECT count(*)::int AS n FROM ai_documents WHERE user_id = ${userId}`;
    if (n >= MAX_DOCUMENTS) return false;
    await tx`INSERT INTO ai_documents (id, user_id, name, pages) VALUES (${id}, ${userId}, ${name}, ${pages.length})`;
    for (let i = 0; i < rows.length; i += 500) {
      await tx`INSERT INTO ai_document_chunks ${tx(rows.slice(i, i + 500))}`;
    }
    return true;
  });
}

export async function setOwnChat(userId: string, id: string, on: boolean): Promise<'ok' | 'missing' | 'full'> {
  return sql.begin(async (tx) => {
    await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const [{ others }] = await tx`
      SELECT count(*)::int AS others FROM ai_documents WHERE user_id = ${userId} AND own_chat AND id <> ${id}`;
    if (on && others >= MAX_LINKED) return 'full';
    const rows = await tx`
      UPDATE ai_documents SET own_chat = ${on} WHERE user_id = ${userId} AND id = ${id} RETURNING id`;
    return rows.length > 0 ? 'ok' : 'missing';
  });
}

/** Lo quita también de los contactos y grupos que lo usaban. */
export async function deleteDocument(userId: string, id: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`UPDATE ai_contacts SET document_ids = array_remove(document_ids, ${id}::uuid) WHERE user_id = ${userId}`;
    await tx`UPDATE ai_groups SET document_ids = array_remove(document_ids, ${id}::uuid) WHERE user_id = ${userId}`;
    await tx`DELETE FROM ai_documents WHERE user_id = ${userId} AND id = ${id}`;
  });
}

async function search(userId: string, rows: Record<string, any>[], query: string): Promise<Chunk[]> {
  if (rows.length === 0) return [];
  return pickChunks(
    rows.map((r) => ({ document: r.name, page: r.page, text: decrypt(r.content_enc, context(userId, r.document_id)) })),
    query
  );
}

/** Fragmentos de los PDF asignados a un contacto o grupo que se relacionan con la pregunta. */
export async function searchLinked(userId: string, ids: string[], query: string): Promise<Chunk[]> {
  if (ids.length === 0) return [];
  const rows = await sql`
    SELECT c.document_id, d.name, c.page, c.content_enc
    FROM ai_document_chunks c JOIN ai_documents d ON d.id = c.document_id
    WHERE d.user_id = ${userId} AND d.id = ANY(${ids}::uuid[]) ORDER BY d.created_at, d.id, c.id`;
  return search(userId, rows, query);
}

/** Lo mismo, con los PDF que el usuario habilitó para su propio chat. */
export async function searchOwn(userId: string, query: string): Promise<Chunk[]> {
  const rows = await sql`
    SELECT c.document_id, d.name, c.page, c.content_enc
    FROM ai_document_chunks c JOIN ai_documents d ON d.id = c.document_id
    WHERE d.user_id = ${userId} AND d.own_chat ORDER BY d.created_at, d.id, c.id`;
  return search(userId, rows, query);
}
