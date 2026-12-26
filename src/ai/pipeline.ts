/**
 * De un mensaje a una respuesta. Aquí se atiende el chat propio; los contactos, en auto.ts, y
 * los grupos, en groups.ts. Orden pensado para que lo que no corresponde se descarte antes de guardar nada y SIEMPRE antes de llamar al proveedor.
 *
 * El destino de toda respuesta del chat propio es `user.phone`, leído de la base: ni el mensaje ni el modelo
 * pueden cambiarlo.
 */
import { config } from '../config.js';
import * as evolution from '../evolution.js';
import * as users from '../usersRepo.js';
import type { UserRecord } from '../usersRepo.js';
import * as repo from './aiRepo.js';
import { handleContactMessage } from './auto.js';
import * as auto from './autoRepo.js';
import { parseCommand, type Command } from './commands.js';
import { searchOwn } from './documentsRepo.js';
import { handleGroupQuestion } from './groups.js';
import * as groups from './groupsRepo.js';
import { checkReply, looksLikeApiKey, markBot } from './guard.js';
import { describeEvent, readEvent, toContactMessage, toGroupQuestion, toSelfMessage, type SelfMessage } from './incoming.js';
import { lastQuestion, newCanary, systemPrompt, userContent, withDocuments } from './prompt.js';
import { AI_ERROR_TEXT, AiError, chat, PROVIDER_NAMES } from './providers.js';

export const TEXT = {
  started: `_Chat con la IA iniciado. Escríbeme con normalidad; se cierra con /endai o tras ${repo.IDLE_MINUTES} minutos sin actividad._`,
  onlyChat: '_En tu cuenta solo puedo atender preguntas con /chat. Ejemplo: /chat ¿qué es el IGV?_',
  ended: '_Chat con la IA cerrado. La conversación se borró._',
  notStarted: '_No hay un chat con la IA abierto. Escribe /startai para iniciar uno._',
  idle: `_Se cerró el chat con la IA por ${repo.IDLE_MINUTES} minutos sin actividad y la conversación se borró. Escribe /startai para volver a empezar._`,
  busy: '_Todavía estoy respondiendo tu mensaje anterior. Espera un momento._',
  noProvider: '_No hay un proveedor de IA configurado. Agrégalo en el panel, en Asistente IA._',
  noMedia: '_Por ahora solo puedo leer texto, no imágenes, audios ni documentos._',
  emptyChat: '_Escribe tu pregunta después del comando. Ejemplo: /chat ¿qué es el IGV?_',
  apiKey: '_Eso parece una API key. No la usé ni la guardé: borra ese mensaje y configúrala solo desde el panel._',
  rejected: '_No pude dar una respuesta segura a ese mensaje._',
  failed: '_No pude responder. Intenta de nuevo._',
  unknown: '_No conozco ese comando. Escribe /ayuda para ver la lista._',
  help: [
    '*Asistente IA*',
    '/startai: iniciar un chat con la IA',
    '/endai: cerrarlo y borrar la conversación',
    '/chat <pregunta>: una sola pregunta, sin iniciar el chat',
    '/config: ver el estado o cambiar de proveedor',
    '',
    'También puedes responder a un mensaje con /chat para preguntar sobre él.',
  ].join('\n'),
} as const;

/** Usuarios con una consulta en curso. En memoria: hay un solo proceso de backend. */
const busy = new Set<string>();

type Ctx = { user: UserRecord; settings: repo.AiSettings; msg: SelfMessage; now: Date };

async function send(user: UserRecord, text: string, msg?: SelfMessage): Promise<void> {
  const id = await evolution.sendReply(
    user.instanceName,
    user.phone,
    markBot(text),
    msg ? { id: msg.id, remoteJid: msg.remoteJid, text: msg.text } : undefined
  );
  if (id) await repo.markSeen(user.id, id);
}

/** Punto de entrada del webhook (la ruta ya comprobó el secreto de la instancia). */
export async function handleEvent(body: unknown, now: Date = new Date()): Promise<void> {
  const event = readEvent(body);
  if (config.ai.debug) {
    const name = (body as { instance?: unknown })?.instance;
    const owner = typeof name === 'string' ? await users.getByInstanceName(name) : null;
    console.log('[ai/debug]', describeEvent(body, owner?.phone ?? null, now));
  }
  if (!event) return;
  const user = await users.getByInstanceName(event.instance);
  if (!user) return;
  const settings = await repo.getSettings(user.id);
  if (!settings.enabled) return;

  for (const item of Array.isArray(event.data) ? event.data : [event.data]) {
    const msg = toSelfMessage(item, user.phone, now, config.ai.trustLidSelfChat);
    const other = !msg && settings.autoEnabled ? toContactMessage(item, user.phone, now) : null;
    const question = !msg && !other && settings.groupsEnabled ? toGroupQuestion(item, now) : null;
    try {
      if (msg) await handleMessage({ user, settings, msg, now });
      else if (other) await handleContactMessage(user, settings, other, now);
      else if (question) await handleGroupQuestion(user, settings, question, now);
    } catch (err) {
      // Solo el tipo de error: su detalle podría incluir parte del mensaje.
      console.error('[ai] error atendiendo un mensaje:', (err as Error)?.name);
    }
  }
}

async function handleMessage(ctx: Ctx): Promise<void> {
  const { user, msg, now } = ctx;
  const command = parseCommand(msg.text);
  // Sin comando y sin certeza de que sea el chat propio: no se toca.
  if (!command && !msg.certain) return;

  const session = await repo.getSession(user.id, now);
  // Regla crítica: sin comando ni conversación abierta, aquí termina todo.
  if ((!command || command.kind === 'unknown') && !session) return;
  if (command?.kind === 'unknown' && !msg.certain) return;
  if (!(await repo.markSeen(user.id, msg.id))) return;

  if (session?.expired) {
    const closed = await repo.endSession(user.id);
    if (!command || command.kind === 'end' || command.kind === 'unknown') {
      if (closed) await send(user, TEXT.idle);
      return;
    }
  }
  const sessionId = session && !session.expired ? session.id : null;

  if (!command) return ask(ctx, msg.text, sessionId);
  return runCommand(ctx, command, sessionId);
}

async function runCommand(ctx: Ctx, command: Command, sessionId: string | null): Promise<void> {
  const { user, msg, now } = ctx;
  switch (command.kind) {
    case 'help':
      return send(user, TEXT.help, msg);
    case 'unknown':
      return send(user, TEXT.unknown, msg);
    case 'start':
      if (!ctx.settings.provider) return send(user, TEXT.noProvider, msg);
      // Sin certeza sobre el chat no se abre una conversación de texto libre (ver incoming.ts).
      if (!msg.certain) return send(user, TEXT.onlyChat, msg);
      await repo.startSession(user.id, now);
      return send(user, TEXT.started, msg);
    case 'end':
      return send(user, (await repo.endSession(user.id)) ? TEXT.ended : TEXT.notStarted, msg);
    case 'config':
      return send(user, await configReply(ctx, command.args, sessionId), msg);
    case 'chat':
      return ask(ctx, command.text, sessionId);
  }
}

async function configReply({ user, settings, now }: Ctx, args: string, sessionId: string | null): Promise<string> {
  if (looksLikeApiKey(args)) return TEXT.apiKey;
  const list = await repo.listProviders(user.id);
  if (list.length === 0) return TEXT.noProvider;

  let active = settings.provider;
  let autoOn = settings.autoEnabled;
  const wanted = args.toLowerCase().replace(/^proveedor\s+/, '');
  let groupsOn = settings.groupsEnabled;
  const groupsArg = /^grupos\s+(on|off)$/.exec(wanted)?.[1];
  const autoArg = /^auto\s+(on|off)$/.exec(wanted)?.[1];
  if (autoArg) {
    autoOn = autoArg === 'on';
    // Encender por primera vez exige leer y aceptar las condiciones en el panel.
    if (autoOn && settings.autoConsentVersion !== auto.AUTO_CONSENT_VERSION) {
      return '_Enciende las respuestas automáticas por primera vez desde el panel._';
    }
    await auto.setAuto(user.id, autoOn);
  } else if (groupsArg) {
    groupsOn = groupsArg === 'on';
    if (groupsOn && settings.groupsConsentVersion !== groups.GROUPS_CONSENT_VERSION) {
      return '_Enciende la IA en grupos por primera vez desde el panel._';
    }
    await groups.setGroups(user.id, groupsOn);
  } else if (args) {
    const choice = /^\d$/.test(wanted) ? list[Number(wanted) - 1] : list.find((p) => p.provider === wanted);
    if (!choice || !(await repo.setActiveProvider(user.id, choice.provider))) {
      return '_Ese proveedor no está configurado. Escribe /config para ver los disponibles._';
    }
    active = choice.provider;
  }

  const usage = await repo.getUsage(user.id, now);
  return [
    '*Configuración de la IA*',
    ...list.map(
      (p, i) => `${i + 1}. ${PROVIDER_NAMES[p.provider]} (${p.model})${p.provider === active ? ' ✅ en uso' : ''}`
    ),
    `Chat: ${sessionId ? 'abierto' : 'cerrado'}`,
    `Consultas: ${usage.hour}/${settings.hourlyLimit} esta hora, ${usage.day}/${settings.dailyLimit} hoy`,
    `Respuestas automáticas: ${autoOn ? 'encendidas' : 'apagadas'}`,
    `IA en grupos: ${groupsOn ? 'encendida' : 'apagada'}`,
    '',
    'Para cambiar de proveedor: /config 1. Respuestas automáticas: /config auto on, /config auto off. Grupos: /config grupos on, /config grupos off. Lo demás se ajusta en el panel.',
  ].join('\n');
}

/** Única función que llama al proveedor. */
async function ask(ctx: Ctx, question: string, sessionId: string | null): Promise<void> {
  const { user, settings, msg, now } = ctx;
  if (msg.quotedUnsupported) return send(user, TEXT.noMedia, msg);
  if (!question.trim() && !msg.quoted) return send(user, msg.text.trim() ? TEXT.emptyChat : TEXT.noMedia, msg);
  if (looksLikeApiKey(question) || looksLikeApiKey(msg.quoted ?? '')) return send(user, TEXT.apiKey, msg);
  if (!settings.provider) return send(user, TEXT.noProvider, msg);
  if (busy.has(user.id)) return send(user, TEXT.busy, msg);

  busy.add(user.id);
  try {
    const credentials = await repo.getCredentials(user.id, settings.provider);
    if (!credentials) return await send(user, TEXT.noProvider, msg);

    const limit = await repo.consumeQuota(user.id, { hourly: settings.hourlyLimit, daily: settings.dailyLimit }, now);
    if (limit) {
      const which = limit === 'hour' ? 'por hora' : 'diario';
      return await send(user, `_Alcanzaste tu límite ${which} de consultas. Puedes cambiarlo en el panel._`, msg);
    }

    if (sessionId) await repo.touchSession(user.id, sessionId, now);
    const history = sessionId ? await repo.getHistory(user.id, sessionId) : [];
    const content = userContent(question, msg.quoted);
    const chunks = await searchOwn(user.id, `${question} ${msg.quoted ?? ''} ${lastQuestion(history)}`);
    const canary = newCanary();

    let raw: string;
    try {
      raw = await chat(settings.provider, {
        ...credentials,
        system: systemPrompt({ instructions: settings.instructions, documents: chunks.length > 0, canary, now, timezone: user.timezone }),
        messages: [...history, { role: 'user', content: withDocuments(chunks, content) }],
      });
    } catch (err) {
      if (!(err instanceof AiError)) throw err;
      console.warn(`[ai] ${settings.provider}: ${err.message}`);
      return await send(user, `_${AI_ERROR_TEXT[err.code]}_`, msg);
    }

    const sources = [question, msg.quoted ?? '', ...chunks.map((c) => c.text), ...history.filter((m) => m.role === 'user').map((m) => m.content)];
    const checked = checkReply(raw, { canary, sources });
    if (!checked.ok) return await send(user, TEXT.rejected, msg);

    // Si cerró el chat mientras la IA pensaba, la respuesta ya no se envía.
    if (sessionId && !(await repo.saveExchange(user.id, sessionId, content, checked.text, new Date()))) return;
    await send(user, checked.text, msg);
  } catch (err) {
    console.error('[ai] error en una consulta:', (err as Error)?.name);
    await send(user, TEXT.failed, msg);
  } finally {
    busy.delete(user.id);
  }
}

/** Cierra las conversaciones inactivas y avisa a cada usuario en su propio chat. */
export async function closeIdle(now: Date = new Date()): Promise<void> {
  for (const s of await repo.closeIdleSessions(now)) {
    try {
      await evolution.sendReply(s.instanceName, s.phone, markBot(TEXT.idle));
    } catch {
      // WhatsApp desconectado: la conversación ya se borró, que es lo importante.
      console.warn('[ai] no se pudo avisar el cierre por inactividad');
    }
  }
}
