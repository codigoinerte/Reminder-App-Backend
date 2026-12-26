/**
 * IA en grupos. Solo se atiende un mensaje que empiece con /chat, en un grupo agregado en el panel y
 * de alguien autorizado; lo demás se descarta sin guardarlo ni enviarlo. Cada pregunta es
 * independiente: no se guarda conversación del grupo.
 *
 * La respuesta va siempre a `group.groupId`, leído de la base. Al grupo nunca se le muestran errores;
 * si quien preguntó es el usuario, el motivo le llega a su propio chat.
 */
import * as evolution from '../evolution.js';
import type { UserRecord } from '../usersRepo.js';
import * as repo from './aiRepo.js';
import { AI_HEADER } from './auto.js';
import { searchLinked } from './documentsRepo.js';
import * as groups from './groupsRepo.js';
import { checkReply, looksLikeApiKey, markBot } from './guard.js';
import type { GroupQuestion } from './incoming.js';
import { groupPrompt, newCanary, thirdPartyContent, withDocuments } from './prompt.js';
import { AI_ERROR_TEXT, AiError, chat } from './providers.js';

const MAX_PARALLEL = 3;
/** Preguntas de grupos en curso por usuario. En memoria: hay un solo proceso. */
const active = new Map<string, number>();

const mayAsk = (g: groups.AiGroup | null, q: GroupQuestion): g is groups.AiGroup =>
  !!g && g.enabled && (g.who === 'members' || q.fromMe);

export async function handleGroupQuestion(
  user: UserRecord,
  settings: repo.AiSettings,
  q: GroupQuestion,
  now: Date
): Promise<void> {
  const group = await groups.getGroup(user.id, q.groupId);
  if (!mayAsk(group, q)) return;
  if (!(await repo.markSeen(user.id, q.id))) return;

  const problem = await answer(user, settings, group, q, now);
  if (!problem || !q.fromMe) return;
  const id = await evolution.sendReply(user.instanceName, user.phone, markBot(`_No respondí en el grupo «${group.name}». ${problem}_`));
  if (id) await repo.markSeen(user.id, id);
}

/** Devuelve el motivo si no se pudo contestar. */
async function answer(
  user: UserRecord,
  settings: repo.AiSettings,
  group: groups.AiGroup,
  q: GroupQuestion,
  now: Date
): Promise<string | null> {
  if (q.quotedUnsupported) return 'Solo puedo leer texto, no imágenes, audios ni documentos.';
  if (!q.text && !q.quoted) return 'Escribe tu pregunta después de /chat.';
  if (looksLikeApiKey(q.text) || looksLikeApiKey(q.quoted ?? '')) {
    return 'El mensaje parece contener una API key: bórralo del grupo y cambia esa clave.';
  }
  const provider = settings.provider;
  const credentials = provider && (await repo.getCredentials(user.id, provider));
  if (!provider || !credentials) return 'No hay un proveedor de IA configurado.';

  const count = active.get(user.id) ?? 0;
  if (count >= MAX_PARALLEL) return 'Hay varias preguntas en curso. Inténtalo en un momento.';
  active.set(user.id, count + 1);
  try {
    const limit = await groups.consumeGroupQuota(user.id, group.groupId, q.sender, settings.autoDailyLimit, now);
    if (limit) return limit === 'day' ? 'Se alcanzó el máximo de respuestas de hoy.' : 'Se alcanzó el límite de esta hora.';

    const chunks = await searchLinked(user.id, group.documentIds, `${q.text} ${q.quoted ?? ''}`);
    const canary = newCanary();
    let raw: string;
    try {
      raw = await chat(provider, {
        ...credentials,
        system: groupPrompt({ context: group.text, documents: chunks.length > 0, canary, now, timezone: user.timezone }),
        messages: [{ role: 'user', content: withDocuments(chunks, thirdPartyContent(q.text, q.quoted)) }],
      });
    } catch (err) {
      if (!(err instanceof AiError)) throw err;
      console.warn(`[ai] ${provider} (grupo): ${err.message}`);
      return AI_ERROR_TEXT[err.code];
    }

    // Los enlaces de los mensajes del grupo no se repiten; los que puso el usuario, sí.
    const checked = checkReply(raw, { canary, sources: [group.text, ...chunks.map((c) => c.text)] });
    if (!checked.ok) return 'La IA no dio una respuesta segura.';

    // Pudo apagarse, o cambiar el permiso, el texto o los PDF, mientras la IA pensaba.
    const [s, g] = await Promise.all([repo.getSettings(user.id), groups.getGroup(user.id, group.groupId)]);
    if (!s.enabled || !s.groupsEnabled || !mayAsk(g, q)) return null;
    if (g.text !== group.text || g.documentIds.join() !== group.documentIds.join()) return null;

    const id = await evolution.sendReply(user.instanceName, group.groupId, markBot(AI_HEADER + checked.text), {
      id: q.id,
      remoteJid: group.groupId,
      text: q.raw,
      fromMe: q.fromMe,
      participant: q.participant,
    });
    if (id) await repo.markSeen(user.id, id);
    return null;
  } finally {
    const left = (active.get(user.id) ?? 1) - 1;
    if (left > 0) active.set(user.id, left);
    else active.delete(user.id);
  }
}
