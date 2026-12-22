/**
 * Grupos de WhatsApp del usuario en los que SÍ puede escribir.
 *
 * Evolution tarda ~10 s en listarlos, así que se guardan en memoria por usuario (10 min) y
 * las consultas simultáneas comparten una sola petición. Los grupos «solo administradores»
 * donde el usuario no es admin se descartan: no se pueden ofrecer como destinatario.
 */
import * as evolution from './evolution.js';
import type { RawGroup } from './evolution.js';

export type SendableGroup = { id: string; name: string; size: number };

const TTL_MS = 10 * 60_000;
const MAX_USERS = 500;

type Entry = { at: number; groups: SendableGroup[]; sendable: Set<string>; known: Set<string> };
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<Entry>>();

/** ¿Puede el dueño de `ownerJid` escribir en el grupo? */
export function canSend(group: RawGroup, ownerJid: string | null): boolean {
  if (!group.announce) return true;
  if (!ownerJid) return false;
  const mine = (group.participants ?? []).find((p) => p.id === ownerJid || p.phoneNumber === ownerJid);
  return !!mine?.admin; // 'admin' o 'superadmin'
}

export function toSendableGroups(raw: RawGroup[], ownerJid: string | null): SendableGroup[] {
  return raw
    .filter((g) => typeof g.id === 'string' && g.id.endsWith('@g.us') && canSend(g, ownerJid))
    .map((g) => ({ id: g.id, name: (g.subject ?? '').trim() || 'Grupo sin nombre', size: g.size ?? g.participants?.length ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
}

async function load(userId: string, instanceName: string): Promise<Entry> {
  const [raw, ownerJid] = await Promise.all([evolution.fetchGroups(instanceName), evolution.getOwnerJid(instanceName)]);
  const groups = toSendableGroups(raw, ownerJid);
  const entry: Entry = {
    at: Date.now(),
    groups,
    sendable: new Set(groups.map((g) => g.id)),
    known: new Set(raw.map((g) => g.id)),
  };
  console.log(
    `[groups] Evolution devolvió ${raw.length} grupo(s); disponibles para escribir: ${groups.length}; ` +
      `dueño identificado: ${ownerJid ? 'sí' : 'no'}`
  );
  // Una lista vacía casi siempre es WhatsApp todavía sincronizando (p. ej. tras reconectar):
  // no se guarda, para que la próxima consulta vuelva a preguntar en vez de ocultar los grupos 10 min.
  if (raw.length === 0) return entry;
  if (cache.size >= MAX_USERS) cache.delete(cache.keys().next().value!);
  cache.set(userId, entry);
  return entry;
}

/** Grupos donde puede escribir. `refresh` ignora la caché. */
export async function getSendableGroups(
  userId: string,
  instanceName: string,
  refresh = false
): Promise<SendableGroup[]> {
  const hit = cache.get(userId);
  if (!refresh && hit && Date.now() - hit.at < TTL_MS) return hit.groups;

  let p = inflight.get(userId);
  if (!p) {
    p = load(userId, instanceName).finally(() => inflight.delete(userId));
    inflight.set(userId, p);
  }
  return (await p).groups;
}

/**
 * Comprobación barata al guardar un recordatorio, solo con lo que ya está en memoria (no
 * espera 10 s):  'ok' si puede escribir, 'denied' si el grupo existe pero no puede o ya no
 * está, 'unknown' si todavía no se cargó la lista.
 */
export function checkGroup(userId: string, jid: string): 'ok' | 'denied' | 'unknown' {
  const hit = cache.get(userId);
  if (!hit || Date.now() - hit.at >= TTL_MS) return 'unknown';
  return hit.sendable.has(jid) ? 'ok' : 'denied';
}

export function clearGroupsCache(userId?: string): void {
  if (userId) cache.delete(userId);
  else cache.clear();
}
