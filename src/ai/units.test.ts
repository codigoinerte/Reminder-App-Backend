/** Piezas sueltas: configuración, cifrado, comandos, lectura del webhook y proveedores. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAiConfig } from '../config.js';
import { AI_ENV, aiOff, aiOn } from '../test/ai.js';
import { parseCommand } from './commands.js';
import { BOT_MARK } from './guard.js';
import { describeEvent, MAX_AGE_SEC, readEvent, toSelfMessage } from './incoming.js';
import { AiError, chat, listModels, MODEL_RE, type ProviderId } from './providers.js';
import { decrypt, encrypt, webhookSecretFor, webhookSecretMatches } from './secrets.js';

beforeEach(() => aiOn());
afterEach(() => {
  aiOff();
  vi.unstubAllGlobals();
});

describe('configuración', () => {
  it('apagada por defecto y sin exigir variables nuevas', () => {
    expect(loadAiConfig({}).enabled).toBe(false);
    expect(loadAiConfig({ AI_ENABLED: '1' }).enabled).toBe(false);
  });
  it('encendida exige secretos fuertes', () => {
    expect(() => loadAiConfig({ ...AI_ENV, SECRETS_MASTER_KEY: 'corta' })).toThrow(/SECRETS_MASTER_KEY/);
    expect(() => loadAiConfig({ ...AI_ENV, EVOLUTION_WEBHOOK_SECRET: 'x' })).toThrow(/EVOLUTION_WEBHOOK_SECRET/);
    expect(loadAiConfig(AI_ENV).trustLidSelfChat).toBe(false);
  });
});

describe('cifrado', () => {
  it('ida y vuelta, y nunca produce dos veces lo mismo', () => {
    const a = encrypt('sk-secreta-ñ', 'c');
    expect(a).not.toContain('secreta');
    expect(a).not.toBe(encrypt('sk-secreta-ñ', 'c'));
    expect(decrypt(a, 'c')).toBe('sk-secreta-ñ');
  });
  it('falla con otro contexto (fila copiada), alterado, truncado o con otra clave maestra', () => {
    const a = encrypt('x', 'key:usuario1:openai');
    expect(() => decrypt(a, 'key:usuario2:openai')).toThrow();
    const raw = Buffer.from(a.slice(3), 'base64');
    raw[raw.length - 1] ^= 1;
    expect(() => decrypt(`v1.${raw.toString('base64')}`, 'key:usuario1:openai')).toThrow();
    expect(() => decrypt(`v1.${raw.subarray(0, 14).toString('base64')}`, 'key:usuario1:openai')).toThrow();
    expect(() => decrypt('basura', 'c')).toThrow();
    aiOn({ SECRETS_MASTER_KEY: 'cd'.repeat(32) });
    expect(() => decrypt(a, 'key:usuario1:openai')).toThrow();
  });
  it('el secreto del webhook es distinto por instancia', () => {
    expect(webhookSecretMatches('a', webhookSecretFor('a'))).toBe(true);
    expect(webhookSecretMatches('a', webhookSecretFor('b'))).toBe(false);
    for (const bad of [undefined, '', ['x'], 'x'.repeat(64)]) expect(webhookSecretMatches('a', bad)).toBe(false);
  });
});

describe('comandos', () => {
  it.each([
    ['/startai', { kind: 'start' }],
    ['  /STARTAI  ', { kind: 'start' }],
    ['/endai', { kind: 'end' }],
    ['/ayuda', { kind: 'help' }],
    ['/chat ¿qué es\nel IGV?', { kind: 'chat', text: '¿qué es\nel IGV?' }],
    ['/chat', { kind: 'chat', text: '' }],
    ['/config 2', { kind: 'config', args: '2' }],
    ['/constructor', { kind: 'unknown' }],
    ['/chatear hola', { kind: 'unknown' }],
  ])('%s', (text, expected) => expect(parseCommand(text)).toEqual(expected));
  it.each(['hola', 'usa /startai luego', '/', '/ chat', '1/2 taza', '/home/fredy', ''])('no es comando: «%s»', (t) =>
    expect(parseCommand(t)).toBeNull()
  );
});

describe('lectura del webhook', () => {
  const ME = '51900000001';
  const now = new Date('2026-12-26T15:00:00Z');
  const item = (over: any = {}) => ({
    key: { id: 'M1', remoteJid: `${ME}@s.whatsapp.net`, fromMe: true, ...over.key },
    message: { conversation: 'hola' },
    messageTimestamp: now.getTime() / 1000,
    ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'key')),
  });
  const read = (over?: any, trust = false) => {
    const ev = readEvent({ event: 'messages.upsert', instance: 'i', data: item(over) });
    return ev && !Array.isArray(ev.data) ? toSelfMessage(ev.data, ME, now, trust) : null;
  };

  it('acepta un mensaje propio en el chat propio', () => {
    expect(read()).toEqual({ id: 'M1', remoteJid: `${ME}@s.whatsapp.net`, text: 'hola', quoted: null, quotedUnsupported: false, certain: true });
    expect(read({ key: { remoteJid: `${ME}:12@s.whatsapp.net` } })).not.toBeNull();
  });
  it.each([
    ['de otra persona', { key: { fromMe: false } }],
    ['mío, a otra persona', { key: { remoteJid: '51999111222@s.whatsapp.net' } }],
    ['en un grupo', { key: { remoteJid: '120363000000000001@g.us' } }],
    ['estado', { key: { remoteJid: 'status@broadcast' } }],
    ['@lid sin número', { key: { remoteJid: '123456789012345@lid' } }],
    ['número parecido', { key: { remoteJid: `1${ME}@s.whatsapp.net` } }],
    ['dominio falso', { key: { remoteJid: `${ME}@s.whatsapp.net.malo` } }],
    ['viejo', { messageTimestamp: now.getTime() / 1000 - MAX_AGE_SEC - 1 }],
    ['sin fecha válida', { messageTimestamp: 'x' }],
    ['del bot', { message: { conversation: `${BOT_MARK}hola` } }],
  ])('descarta: %s', (_n, over) => expect(read(over)).toBeNull());

  it('con @lid marca que no hay certeza, salvo que se haya comprobado', () => {
    const lid = { key: { addressingMode: 'lid', remoteJidAlt: `${ME}@s.whatsapp.net` } };
    expect(read(lid)?.certain).toBe(false);
    expect(read(lid, true)?.certain).toBe(true);
  });
  it('lee el mensaje citado y distingue lo que no es texto', () => {
    const cited = (quotedMessage: object) => read({ contextInfo: { quotedMessage } });
    expect(cited({ conversation: 'original' })).toMatchObject({ quoted: 'original', quotedUnsupported: false });
    expect(cited({ extendedTextMessage: { text: 'largo' } })?.quoted).toBe('largo');
    expect(cited({ audioMessage: { url: 'x' } })).toMatchObject({ quoted: null, quotedUnsupported: true });
    expect(read({ message: { extendedTextMessage: { text: 'a', contextInfo: { quotedMessage: { conversation: 'b' } } } } })).toMatchObject({ text: 'a', quoted: 'b' });
  });
  it('mensajes temporales y pies de foto', () => {
    expect(read({ message: { ephemeralMessage: { message: { extendedTextMessage: { text: '/chat a' } } } } })?.text).toBe('/chat a');
    expect(read({ message: { imageMessage: { caption: 'pie' } } })?.text).toBe('pie');
    expect(read({ message: { audioMessage: {} } })?.text).toBe('');
  });
  it('el diagnóstico no contiene texto, números ni identificadores', () => {
    const out = describeEvent(
      { event: 'messages.upsert', instance: 'i', data: item({ key: { id: 'ID-PRIVADO', remoteJid: '51999111222@s.whatsapp.net', participant: '777@lid' }, message: { conversation: '/chat secreto', 'raro 51999111222': 1 } }) },
      ME,
      now
    );
    expect(JSON.parse(out)).toMatchObject({ esquema: 'ok', mio: true, chat: 's.whatsapp.net', comando: true, tipos: ['conversation'] });
    expect(out).not.toMatch(/secreto|999111|PRIVADO|777|51900000001/);
    for (const bad of [null, 'x', [], { data: [] }]) expect(() => describeEvent(bad, null, now)).not.toThrow();
  });
  it('ignora otros eventos y cuerpos mal formados sin lanzar', () => {
    for (const b of [null, [], 'x', {}, { event: 'send.message', instance: 'i', data: item() }, { event: 'messages.upsert', instance: 'i', data: { key: { id: { $ne: 1 } } } }]) {
      expect(readEvent(b)).toBeNull();
    }
  });
});

describe('proveedores', () => {
  const KEY = 'sk-super-secreta-123456';
  const req = { apiKey: KEY, model: 'm', system: 's', messages: [{ role: 'user' as const, content: 'hola' }] };
  const stub = (status: number, body: unknown) => {
    const f = vi.fn(async (_url: string, _init: any) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', f);
    return f;
  };
  const openaiOk = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
  const code = (p: ProviderId) => chat(p, req).then(() => 'ok', (e: AiError) => e.code);

  it('llama a la dirección fija de cada uno, sin herramientas y sin seguir redirecciones', async () => {
    const hosts = { openrouter: 'openrouter.ai', openai: 'api.openai.com', gemini: 'generativelanguage.googleapis.com' } as const;
    for (const [p, host] of Object.entries(hosts)) {
      const f = stub(200, openaiOk);
      expect(await chat(p as ProviderId, req)).toBe('ok');
      const [url, init] = f.mock.calls[0];
      expect(new URL(url).host).toBe(host);
      expect(url).not.toContain(KEY);
      expect(init.redirect).toBe('error');
      const body = JSON.parse(init.body);
      expect(body.tools).toBeUndefined();
      expect(body.messages[0]).toEqual({ role: 'system', content: 's' });
      expect('max_completion_tokens' in body).toBe(p === 'openai');
    }
  });
  it('Anthropic: formato propio', async () => {
    const f = stub(200, { content: [{ type: 'thinking', thinking: 'no' }, { type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    expect(await chat('anthropic', req)).toBe('ok');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.headers['x-api-key']).toBe(KEY);
    expect(JSON.parse(init.body).system).toBe('s');
  });
  // Los tres primeros cuerpos son respuestas reales de cada proveedor a una clave inválida.
  it.each([
    ['openai', 401, { error: { message: `Incorrect API key provided: ${KEY}`, code: 'invalid_api_key' } }, 'invalid_key'],
    ['gemini', 400, [{ error: { code: 400, message: 'Please pass a valid API key', status: 'INVALID_ARGUMENT' } }], 'invalid_key'],
    ['anthropic', 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'invalid_key'],
    ['openai', 429, { error: { code: 'insufficient_quota' } }, 'no_credit'],
    ['openrouter', 402, { error: { code: 402, message: 'x' } }, 'no_credit'],
    ['openrouter', 429, { error: { code: 429, message: 'x' } }, 'rate_limited'],
    ['openrouter', 200, { error: { code: 502, message: 'x' } }, 'unavailable'],
    ['openrouter', 200, { choices: [{ error: { code: 429, message: 'x' } }] }, 'rate_limited'],
    ['openai', 404, { error: { code: 'model_not_found' } }, 'bad_model'],
    ['openai', 500, '<html>caído</html>', 'unavailable'],
    ['openai', 200, { choices: [{ message: { content: '' }, finish_reason: 'length' }] }, 'empty'],
    ['openai', 200, { choices: [{ message: { content: null }, finish_reason: 'content_filter' }] }, 'blocked'],
    ['openai', 200, {}, 'empty'],
  ] as const)('%s %i → %#', async (p, status, body, expected) => {
    stub(status, body);
    expect(await code(p)).toBe(expected);
  });
  it('el error nunca incluye la clave que repite el proveedor', async () => {
    stub(401, { error: { message: `Incorrect API key provided: ${KEY}` } });
    const err = await chat('openai', req).catch((e) => e);
    expect(`${err.message} ${err.stack} ${JSON.stringify(err)}`).not.toContain(KEY);
  });
  it('tiempo agotado y red caída', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error(), { name: 'TimeoutError' }); }));
    expect(await code('openai')).toBe('timeout');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect(await code('openai')).toBe('unavailable');
  });
  it('lista modelos de texto y descarta nombres raros', async () => {
    stub(200, { data: [{ id: 'gpt-x' }, { id: 'gpt-x-tts' }, { id: 'whisper-1' }, { id: 'gpt <script>' }, {}] });
    expect(await listModels('openai', KEY)).toEqual(['gpt-x']);
    stub(200, { data: [{ id: 'models/gemini-y' }] });
    expect(await listModels('gemini', KEY)).toEqual(['gemini-y']);
  });
  it('el nombre del modelo no admite inyecciones', () => {
    for (const ok of ['openrouter/auto', 'meta-llama/llama-4:free', 'gpt-5.1']) expect(MODEL_RE.test(ok)).toBe(true);
    for (const bad of ["x'; DROP TABLE users;--", 'a b', '../x', '', 'x\ny', 'x"']) expect(MODEL_RE.test(bad)).toBe(false);
  });
});
