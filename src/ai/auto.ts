/**
 * Respuestas automáticas en chats individuales. Quien escribe aquí es un TERCERO: no puede usar
 * comandos ni ver nada del usuario. El modelo recibe solo el contexto escrito para ese contacto y
 * la conversación con él, y la respuesta va siempre a `contact.phone`, leído de la base.
 *
 * Ante cualquier duda o fallo se calla: el usuario ve el mensaje en su WhatsApp como siempre.
 */
import * as evolution from '../evolution.js';
import type { UserRecord } from '../usersRepo.js';
import * as repo from './aiRepo.js';
import * as auto from './autoRepo.js';
import { searchLinked } from './documentsRepo.js';
import { checkReply, looksLikeApiKey, markBot } from './guard.js';
import type { ContactMessage } from './incoming.js';
import { contactContent, contactPrompt, lastQuestion, MAX_QUESTION_CHARS, newCanary, withDocuments } from './prompt.js';
import { AiError, chat } from './providers.js';
import { isWithin } from './schedule.js';

export const AI_HEADER = '_Respuesta automática con IA_\n\n';

/** Espera tras el último mensaje, para contestar una vez a varios seguidos. Ajustable en pruebas. */
export const TIMING = { waitMs: 10_000 };
const MAX_BATCH = 10;

type Pending = { texts: string[]; timer?: NodeJS.Timeout; running: boolean };
/** Mensajes aún sin contestar, por usuario y contacto. En memoria: hay un solo proceso. */
const pending = new Map<string, Pending>();
const keyOf = (userId: string, phone: string) => `${userId}:${phone}`;

/** ¿Este contacto debe recibir una respuesta ahora? */
const isActive = (c: auto.AutoContact | null, user: UserRecord, now: Date): c is auto.AutoContact =>
  !!c && c.enabled && !(c.pausedUntil && c.pausedUntil > now) && isWithin(c.schedule, now, user.timezone);

export async function handleContactMessage(
  user: UserRecord,
  settings: repo.AiSettings,
  msg: ContactMessage,
  now: Date
): Promise<void> {
  // Los contactos que no están en la lista terminan aquí, sin guardar nada.
  const contact = await auto.getContact(user.id, msg.phone);
  if (!contact?.enabled) return;

  if (msg.fromMe) {
    if (!(await repo.markSeen(user.id, msg.id))) return;
    drop(user.id, msg.phone);
    await auto.pause(user.id, msg.phone, new Date(now.getTime() + settings.autoPauseMinutes * 60_000));
    return;
  }

  if (!isActive(contact, user, now)) return;
  if (!(await repo.markSeen(user.id, msg.id))) return;

  if (contact.mode === 'away') {
    if (await auto.claimAway(user.id, contact.phone, now)) await send(user, contact.phone, contact.text);
    return;
  }
  if (msg.text.trim()) enqueue(user, contact.phone, msg.text);
}

async function send(user: UserRecord, phone: string, text: string): Promise<void> {
  const id = await evolution.sendReply(user.instanceName, phone, markBot(text));
  if (id) await repo.markSeen(user.id, id);
}

function drop(userId: string, phone: string): void {
  const p = pending.get(keyOf(userId, phone));
  if (!p) return;
  clearTimeout(p.timer);
  p.texts = [];
  if (!p.running) pending.delete(keyOf(userId, phone));
}

function enqueue(user: UserRecord, phone: string, text: string): void {
  const key = keyOf(user.id, phone);
  const p = pending.get(key) ?? { texts: [], running: false };
  pending.set(key, p);
  if (p.texts.length < MAX_BATCH) p.texts.push(text);
  if (p.running) return; // se atiende al terminar la respuesta en curso
  // Con el lote lleno no se vuelve a esperar: escribir sin parar no aplaza la respuesta para siempre.
  if (p.timer && p.texts.length >= MAX_BATCH) return;
  clearTimeout(p.timer);
  p.timer = setTimeout(() => void run(user, phone, key, p), TIMING.waitMs);
}

async function run(user: UserRecord, phone: string, key: string, p: Pending): Promise<void> {
  p.running = true;
  try {
    while (p.texts.length > 0) {
      const text = p.texts.join('\n').slice(0, MAX_QUESTION_CHARS);
      p.texts = [];
      await answer(user, phone, text);
    }
  } catch (err) {
    // Solo el tipo: el detalle podría incluir parte del mensaje.
    console.error('[ai] error en una respuesta automática:', (err as Error)?.name);
  } finally {
    pending.delete(key);
  }
}

/** Estado leído de nuevo: pudo cambiar mientras se esperaba o mientras la IA pensaba. */
async function current(user: UserRecord, phone: string) {
  const [settings, contact] = await Promise.all([repo.getSettings(user.id), auto.getContact(user.id, phone)]);
  if (!settings.enabled || !settings.autoEnabled || !settings.provider) return null;
  if (!isActive(contact, user, new Date()) || contact.mode !== 'ai') return null;
  return { settings, provider: settings.provider, contact };
}

async function answer(user: UserRecord, phone: string, text: string): Promise<void> {
  if (looksLikeApiKey(text)) return;
  const before = await current(user, phone);
  if (!before) return;
  const { settings, provider, contact } = before;
  const credentials = await repo.getCredentials(user.id, provider);
  if (!credentials) return;
  if (await auto.consumeAutoQuota(user.id, phone, settings.autoDailyLimit, new Date())) return;

  const history = await auto.getHistory(user.id, phone, new Date());
  const content = contactContent(text);
  // Con la pregunta anterior, para entender «¿y cuánto cuesta?».
  const chunks = await searchLinked(user.id, contact.documentIds, `${text} ${lastQuestion(history)}`);
  const canary = newCanary();
  let raw: string;
  try {
    raw = await chat(provider, {
      ...credentials,
      system: contactPrompt({ context: contact.text, documents: chunks.length > 0, canary, now: new Date(), timezone: user.timezone }),
      messages: [...history, { role: 'user', content: withDocuments(chunks, content) }],
    });
  } catch (err) {
    if (!(err instanceof AiError)) throw err;
    console.warn(`[ai] ${provider} (automática): ${err.message}`);
    return;
  }

  // Solo pasan los enlaces del contexto y los PDF del usuario, no los del contacto.
  const checked = checkReply(raw, { canary, sources: [contact.text, ...chunks.map((c) => c.text)] });
  if (!checked.ok) return;

  const after = await current(user, phone);
  // Respondió el usuario, se apagó o cambió el contexto: esta respuesta ya no vale.
  if (!after || after.contact.text !== contact.text) return;
  if (after.contact.documentIds.join() !== contact.documentIds.join()) return;
  await send(user, phone, (history.length === 0 ? AI_HEADER : '') + checked.text);
  await auto.saveExchange(user.id, phone, content, checked.text, new Date());
}
