/**
 * Proveedores de IA. Las direcciones son fijas: el usuario elige proveedor y modelo, nunca una
 * URL (así el servidor no puede usarse para llamar a otros sitios).
 *
 * Los mensajes de error del proveedor NO se muestran ni se registran: algunos repiten la API key.
 */
import type { ChatMessage } from './prompt.js';

export const PROVIDERS = ['openrouter', 'openai', 'gemini', 'anthropic'] as const;
export type ProviderId = (typeof PROVIDERS)[number];
export const PROVIDER_NAMES: Record<ProviderId, string> = {
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  gemini: 'Gemini',
  anthropic: 'Anthropic',
};

export type AiErrorCode =
  | 'invalid_key'
  | 'no_credit'
  | 'rate_limited'
  | 'bad_model'
  | 'timeout'
  | 'unavailable'
  | 'blocked'
  | 'empty';

export const AI_ERROR_TEXT: Record<AiErrorCode, string> = {
  invalid_key: 'El proveedor rechazó la API key. Revísala en el panel.',
  no_credit: 'Tu cuenta del proveedor no tiene saldo o alcanzó su tope de gasto.',
  rate_limited: 'El proveedor está limitando las consultas. Intenta en unos minutos.',
  bad_model: 'El proveedor no aceptó el modelo elegido. Cámbialo en el panel.',
  timeout: 'El proveedor tardó demasiado en responder. Intenta de nuevo.',
  unavailable: 'El proveedor no está disponible ahora. Intenta de nuevo.',
  blocked: 'El proveedor no quiso responder esa consulta.',
  empty: 'El modelo no devolvió una respuesta. Prueba con otra pregunta u otro modelo.',
};

export class AiError extends Error {
  constructor(public code: AiErrorCode, public status = 0) {
    super(`ai:${code}${status ? ` (${status})` : ''}`);
    this.name = 'AiError';
  }
}

export type ChatRequest = { apiKey: string; model: string; system: string; messages: ChatMessage[] };

const TIMEOUT_MS = 60_000;
/** Incluye los tokens de razonamiento de los modelos que razonan. */
const MAX_OUTPUT_TOKENS = 4000;

const BASE: Record<ProviderId, string> = {
  openrouter: 'https://openrouter.ai/api/v1',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  anthropic: 'https://api.anthropic.com/v1',
};

function headers(provider: ProviderId, apiKey: string): Record<string, string> {
  return provider === 'anthropic'
    ? { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
}

function classify(status: number, body: any): AiErrorCode {
  const err = (Array.isArray(body) ? body[0] : body)?.error ?? {};
  const hint = `${err.code ?? ''} ${err.type ?? ''} ${err.status ?? ''} ${err.message ?? ''} ${err.details?.error_code ?? ''}`.toLowerCase();
  if (status === 402 || /insufficient_quota|billing|spend_limit/.test(hint)) return 'no_credit';
  if (status === 401 || /api[ _]key/.test(hint)) return 'invalid_key';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 404 || (status === 400 && /model/.test(hint))) return 'bad_model';
  if (status === 403) return 'invalid_key';
  return 'unavailable';
}

async function call(provider: ProviderId, path: string, apiKey: string, body?: unknown): Promise<any> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${BASE[provider]}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: headers(provider, apiKey),
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    throw new AiError((err as Error)?.name === 'TimeoutError' ? 'timeout' : 'unavailable');
  }
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new AiError('unavailable', res.status);
  }
  if (!res.ok) throw new AiError(classify(res.status, json), res.status);
  // OpenRouter puede responder 200 con el error dentro.
  const inner = json?.error ?? json?.choices?.[0]?.error;
  if (inner) {
    const status = Number(inner.code) || 502;
    throw new AiError(classify(status, { error: inner }), status);
  }
  return json;
}

/** Una respuesta de texto. El modelo no recibe herramientas: no puede hacer nada más. */
export async function chat(provider: ProviderId, req: ChatRequest): Promise<string> {
  let text = '';
  let reason: string | undefined;

  if (provider === 'anthropic') {
    const json = await call(provider, '/messages', req.apiKey, {
      model: req.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: req.system,
      messages: req.messages,
    });
    text = (Array.isArray(json?.content) ? json.content : [])
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join('');
    reason = json?.stop_reason;
  } else {
    const json = await call(provider, '/chat/completions', req.apiKey, {
      model: req.model,
      messages: [{ role: 'system', content: req.system }, ...req.messages],
      // OpenAI retiró max_tokens: sus modelos de razonamiento lo rechazan.
      ...(provider === 'openai'
        ? { max_completion_tokens: MAX_OUTPUT_TOKENS, store: false }
        : { max_tokens: MAX_OUTPUT_TOKENS }),
    });
    const choice = json?.choices?.[0];
    text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    reason = choice?.finish_reason;
  }

  if (reason === 'refusal' || reason === 'content_filter') throw new AiError('blocked');
  if (!text.trim()) throw new AiError('empty');
  return text;
}

/** Comprueba clave, saldo y modelo con una consulta mínima. Lanza AiError si algo falla. */
export async function testConnection(provider: ProviderId, apiKey: string, model: string): Promise<void> {
  await chat(provider, {
    apiKey,
    model,
    system: 'Responde solo: OK',
    messages: [{ role: 'user', content: 'OK' }],
  });
}

export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/@~-]{0,119}$/;

/** Modelos de texto disponibles, para sugerirlos en el panel. */
export async function listModels(provider: ProviderId, apiKey: string): Promise<string[]> {
  const json = await call(provider, provider === 'anthropic' ? '/models?limit=100' : '/models', apiKey);
  const ids: string[] = (Array.isArray(json?.data) ? json.data : [])
    .map((m: any) => String(m?.id ?? '').replace(/^models\//, ''))
    .filter((id: string) => MODEL_RE.test(id));
  const keep: Partial<Record<ProviderId, RegExp>> = { openai: /^(gpt-|o\d|chatgpt-)/, gemini: /^gemini-/ };
  const skip = /embed|tts|audio|image|realtime|transcribe|whisper|moderation|live/i;
  const re = keep[provider];
  return ids.filter((id) => !re || (re.test(id) && !skip.test(id))).sort().slice(0, 1000);
}
