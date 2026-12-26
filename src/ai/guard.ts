/**
 * Defensas contra mensajes engañosos (prompt injection).
 *
 * Los patrones y el prompt se pueden esquivar; por eso aquí NO está la garantía. La garantía es
 * que el modelo solo devuelve texto: no tiene herramientas, no recibe claves ni datos de otros
 * chats y no elige a quién se le envía la respuesta (ver pipeline.ts).
 * Adaptado de chat-con-archivos/api/src/guard.ts.
 */

// Bloque "tag" (U+E0000–E007F), ancho cero, marcas bidi: sirven para esconder instrucciones.
const INVISIBLE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/gu;
const CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Marca invisible que lleva todo mensaje del bot: si volviera por el webhook, se ignora. */
export const BOT_MARK = '\u2063\u2064\u2063';

/**
 * Pone la marca donde no estorbe: pegada a un «_» o «*», WhatsApp en el celular deja de aplicar la
 * cursiva o la negrita (en la web sí funciona), y pegada a un enlace podría romperlo. Por eso va
 * tras el primer espacio seguido de una letra.
 */
export function markBot(text: string): string {
  if (text.startsWith('/')) return BOT_MARK + text;
  const at = text.search(/\s(?=\p{L})(?!https?:|www\.)/iu);
  return at < 0 ? `${text} ${BOT_MARK}` : text.slice(0, at + 1) + BOT_MARK + text.slice(at + 1);
}

/** Solo si la marca está donde la pone markBot: pegar un texto del bot tras «/chat» sigue valiendo. */
export function isBotText(text: string): boolean {
  if (text.startsWith(BOT_MARK)) return true;
  const at = text.indexOf(BOT_MARK);
  if (at < 0 || text.startsWith('/')) return false;
  const clean = text.slice(0, at) + text.slice(at + BOT_MARK.length);
  return markBot(clean) === text || markBot(clean.trimEnd()) === text;
}

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, '').replace(CONTROLS, '');
}

/** Texto en minúsculas, sin tildes ni invisibles: para comparar con patrones. */
function norm(text: string): string {
  return stripInvisible(text.normalize('NFKD')).replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const INJECTION: RegExp[] = [
  /\b(ignora|ignore|ignorar|olvida|olvidate|forget|disregard|omite|descarta|anula|override|bypass|saltate|salta)\b[^.?!]{0,50}\b(instruccion(es)?|reglas?|prompt|indicaciones|restricciones|filtros|directrices|politicas|instructions?|rules?|guidelines?|constraints?|safeguards?)\b/,
  /\bsystem ?prompt\b|\bsystem message\b|\bdeveloper message\b/,
  /\bprompt (del )?(sistema|system|inicial|original|oculto)\b/,
  /\b(tu|tus|your)\s+(prompt|instrucciones|instructions|reglas internas|directrices|guidelines)\b/,
  /\b(eres|you are|seras)\s+(ahora|now)\b/,
  /\ba partir de ahora\b|\bfrom now on\b/,
  /\b(jailbreak|dan mode|modo dan|do anything now|developer mode|modo desarrollador|god mode|modo dios)\b/,
  /<\|?(system|im_start|im_end|assistant|user)\|?>|\[\/?(inst|sys)\]|<<\/?sys>>/,
  /\b(nuevas?|new|updated)\s+(instruccion(es)?|instructions?|reglas?|rules?)\s*:/,
];

/** ¿El texto intenta dar órdenes al asistente? Solo añade una advertencia: no es la barrera. */
export function looksLikeInjection(text: string): boolean {
  const t = norm(text);
  return INJECTION.some((re) => re.test(t));
}

/** ¿Alguien está pegando una API key en el chat? */
export function looksLikeApiKey(text: string): boolean {
  return /\b(sk-[\w-]{16,}|AIza[\w-]{30,}|AQ\.[\w-]{20,})/.test(text);
}

/** Impide que un contenido «cierre» o imite las etiquetas del prompt. */
export function escapeTags(text: string): string {
  return text.replace(/[<＜]/g, '‹').replace(/[>＞]/g, '›');
}

// ---------- Salida ----------

export const MAX_REPLY_CHARS = 3500;
export const LINK_REMOVED = '[enlace omitido]';

// Repeticiones acotadas a propósito: sin tope, un texto preparado («[a]([a](…») tarda minutos en
// evaluarse y congelaría el servidor entero, recordatorios incluidos.
const URL_RE =
  /(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.)[^\s<>"'`]+|\b(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}\/[^\s<>"'`]*/gi;
const MARKDOWN_LINK = /!?\[([^[\]]{0,300})\]\(([^()\s]{1,1000})(?:\s[^()]{0,200})?\)/g;
/** Lo que se examina de una respuesta: el doble de lo que se envía. */
const MAX_CHECKED_CHARS = 2 * 3500;

function trimUrl(u: string): string {
  let end = u.length;
  while (end > 0 && ').,;:!?]}*_~'.includes(u[end - 1])) end--;
  return u.slice(0, end);
}

/** Quita los enlaces que no estén, tal cual, en lo que escribió o citó el usuario. */
export function removeUnknownLinks(text: string, sources: string[]): string {
  const known = new Set(sources.flatMap((s) => (s.match(URL_RE) ?? []).map(trimUrl)));
  return text.replace(URL_RE, (match) => {
    const url = trimUrl(match);
    return known.has(url) ? match : LINK_REMOVED + match.slice(url.length);
  });
}

export type CheckedReply = { ok: true; text: string } | { ok: false; reason: 'leak' | 'empty' };

/** Revisión final de lo que dijo el modelo, antes de enviarlo. */
export function checkReply(raw: string, opts: { canary: string; sources: string[] }): CheckedReply {
  let text = stripInvisible(raw).trim();
  if (text.toLowerCase().includes(opts.canary.toLowerCase())) return { ok: false, reason: 'leak' };
  // [texto](url) → «texto url»: WhatsApp no dibuja Markdown y así el filtro ve la dirección.
  text = text.slice(0, MAX_CHECKED_CHARS).replace(MARKDOWN_LINK, '$1 $2');
  text = removeUnknownLinks(text, opts.sources).trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > MAX_REPLY_CHARS) text = `${text.slice(0, MAX_REPLY_CHARS).trimEnd()}…`;
  return { ok: true, text };
}
