/**
 * Lee el evento `messages.upsert` de Evolution y decide si es un mensaje del usuario en el chat
 * CONSIGO MISMO, de un chat individual (este solo se atiende si el contacto está en la lista de
 * respuestas automáticas) o una pregunta con /chat en un grupo elegido. Lo demás se descarta: ni se guarda, ni se registra, ni llega a la IA.
 */
import { z } from 'zod';
import { parseCommand } from './commands.js';
import { isBotText } from './guard.js';
import { MAX_QUOTED_CHARS } from './prompt.js';

const str = (max: number) => z.string().max(max);

const itemSchema = z.object({
  key: z.object({
    id: str(200).min(1),
    remoteJid: str(200),
    fromMe: z.boolean(),
    remoteJidAlt: str(200).nullish(),
    addressingMode: str(20).nullish(),
    participant: str(200).nullish(),
    participantAlt: str(200).nullish(),
  }),
  message: z.record(z.string(), z.unknown()).nullish(),
  contextInfo: z.record(z.string(), z.unknown()).nullish(),
  messageTimestamp: z.coerce.number(),
});

const eventSchema = z.object({
  event: z.literal('messages.upsert'),
  instance: str(200).min(1),
  data: z.union([itemSchema, z.array(itemSchema).max(50)]),
});

export type SelfMessage = {
  id: string;
  remoteJid: string;
  /** Texto escrito por el usuario; vacío si es una imagen, audio, etc. sin pie. */
  text: string;
  /** Texto del mensaje citado, si lo hay. */
  quoted: string | null;
  /** Citó algo sin texto (imagen, audio, documento…). */
  quotedUnsupported: boolean;
  /**
   * false = podría ser un mensaje a OTRA persona. Con direccionamiento @lid, Baileys 7.0.0-rc.9
   * saca `remoteJidAlt` del emisor (el propio usuario) y Evolution lo pone como chat, así que
   * no es prueba suficiente. En ese caso solo se aceptan comandos explícitos.
   */
  certain: boolean;
};

/** Mayor antigüedad aceptada: al reconectar, WhatsApp puede reenviar mensajes viejos. */
export const MAX_AGE_SEC = 5 * 60;

/** WhatsApp admite 65 000 caracteres; no se examina más de lo que se va a usar. */
const MAX_TEXT_CHARS = 5000;

export function readEvent(body: unknown): z.infer<typeof eventSchema> | null {
  const p = eventSchema.safeParse(body);
  return p.success ? p.data : null;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);

/** Texto de un mensaje de WhatsApp (o el pie de una imagen, video o documento). */
function textOf(message: Obj | null, depth = 0): string {
  if (!message || depth > 3) return '';
  const inner = message.ephemeralMessage ?? message.viewOnceMessage ?? message.viewOnceMessageV2 ?? message.documentWithCaptionMessage;
  if (inner) return textOf(obj(obj(inner)?.message), depth + 1);
  if (typeof message.conversation === 'string') return message.conversation;
  const ext = obj(message.extendedTextMessage);
  if (typeof ext?.text === 'string') return ext.text;
  for (const k of ['imageMessage', 'videoMessage', 'documentMessage']) {
    const caption = obj(message[k])?.caption;
    if (typeof caption === 'string') return caption;
  }
  return '';
}

/** Texto del mensaje citado, o que citó algo sin texto. */
function quotedOf(item: z.infer<typeof itemSchema>, message: Obj | null) {
  const context = obj(item.contextInfo) ?? obj(obj(message?.extendedTextMessage)?.contextInfo);
  const quotedMessage = obj(context?.quotedMessage);
  const quoted = textOf(quotedMessage).slice(0, MAX_QUOTED_CHARS).trim();
  return { quoted: quoted || null, quotedUnsupported: !!quotedMessage && !quoted };
}

export function toSelfMessage(
  item: z.infer<typeof itemSchema>,
  ownPhone: string,
  now: Date,
  trustLid: boolean
): SelfMessage | null {
  const { key } = item;
  if (!key.fromMe) return null;

  const m = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(key.remoteJid);
  if (!m || m[1] !== ownPhone) return null;

  const age = now.getTime() / 1000 - item.messageTimestamp;
  if (!Number.isFinite(age) || Math.abs(age) > MAX_AGE_SEC) return null;

  const message = obj(item.message);
  const text = textOf(message).slice(0, MAX_TEXT_CHARS);
  if (isBotText(text)) return null;

  return {
    id: key.id,
    remoteJid: key.remoteJid,
    text,
    ...quotedOf(item, message),
    certain: trustLid || key.addressingMode !== 'lid',
  };
}

export type ContactMessage = {
  id: string;
  phone: string;
  /** Lo escribió el usuario a mano: pausa las respuestas automáticas de ese contacto. */
  fromMe: boolean;
  /** Vacío si es una imagen, audio, etc. sin pie. */
  text: string;
};

/** Tipos que cuentan como «me escribió»: reacciones, votos y avisos internos no. */
const CONTENT = [
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage',
  'documentWithCaptionMessage', 'stickerMessage', 'locationMessage', 'contactMessage', 'contactsArrayMessage',
  'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
];

/** Mensaje de un chat individual con OTRA persona. Grupos, estados y canales dan null. */
export function toContactMessage(item: z.infer<typeof itemSchema>, ownPhone: string, now: Date): ContactMessage | null {
  const { key } = item;
  const phone = /^(\d{7,15})(?::\d+)?@s\.whatsapp\.net$/.exec(key.remoteJid)?.[1];
  if (!phone || phone === ownPhone) return null;

  const age = now.getTime() / 1000 - item.messageTimestamp;
  if (!Number.isFinite(age) || Math.abs(age) > MAX_AGE_SEC) return null;

  const message = obj(item.message);
  if (!message || !CONTENT.some((k) => message[k])) return null;
  const text = textOf(message).slice(0, MAX_TEXT_CHARS);
  if (isBotText(text)) return null;
  return { id: key.id, phone, fromMe: key.fromMe, text };
}

export type GroupQuestion = {
  id: string;
  groupId: string;
  fromMe: boolean;
  /** Quién preguntó: solo para el tope por persona. */
  sender: string;
  /** Tal como llega, para citar su mensaje. */
  participant: string | undefined;
  /** Lo que sigue a /chat. */
  text: string;
  raw: string;
  quoted: string | null;
  quotedUnsupported: boolean;
};

/** Pregunta a la IA en un grupo. Sin /chat al inicio da null: el mensaje no va a ningún lado. */
export function toGroupQuestion(item: z.infer<typeof itemSchema>, now: Date): GroupQuestion | null {
  const { key } = item;
  if (!/^\d{8,20}(-\d{4,20})?@g\.us$/.test(key.remoteJid)) return null;
  const message = obj(item.message);
  const raw = textOf(message).slice(0, MAX_TEXT_CHARS);
  const command = parseCommand(raw);
  if (command?.kind !== 'chat' || isBotText(raw)) return null;

  const age = now.getTime() / 1000 - item.messageTimestamp;
  if (!Number.isFinite(age) || Math.abs(age) > MAX_AGE_SEC) return null;
  const who = key.participantAlt || key.participant;
  if (!key.fromMe && !who) return null;
  return {
    id: key.id,
    groupId: key.remoteJid,
    fromMe: key.fromMe,
    // Sin el dispositivo («:12»), para que cambiar de teléfono a web no dé otro cupo.
    sender: key.fromMe ? 'me' : who!.replace(/:\d+(?=@)/, ''),
    participant: key.participant ?? undefined,
    text: command.text,
    raw,
    ...quotedOf(item, message),
  };
}

/**
 * Descripción de un aviso para diagnosticar (AI_DEBUG). Solo categorías: ni texto, ni números,
 * ni identificadores.
 */
export function describeEvent(body: unknown, ownPhone: string | null, now: Date): string {
  const data = obj(obj(body)?.data);
  const key = obj(data?.key);
  const kind = (jid: unknown) => {
    if (typeof jid !== 'string') return 'ninguno';
    if (ownPhone && jid.split(/[@:]/)[0] === ownPhone) return 'yo';
    return /@(lid|g\.us|s\.whatsapp\.net|broadcast|newsletter)$/.exec(jid)?.[1] ?? 'otro';
  };
  const message = obj(data?.message);
  const age = Math.round(now.getTime() / 1000 - Number(data?.messageTimestamp));
  return JSON.stringify({
    esquema: readEvent(body) ? 'ok' : 'no reconocido',
    mio: key?.fromMe === true,
    chat: kind(key?.remoteJid),
    alterno: kind(key?.remoteJidAlt),
    modo: key?.addressingMode === 'lid' || key?.addressingMode === 'pn' ? key.addressingMode : 'ninguno',
    tipos: Object.keys(message ?? {}).filter((k) => /^[a-zA-Z0-9]{1,40}$/.test(k)),
    comando: /^\s*\//.test(textOf(message)),
    segundos: Number.isFinite(age) ? age : null,
  });
}
