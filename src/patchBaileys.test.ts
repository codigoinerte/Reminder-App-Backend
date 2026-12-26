import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

type Patch = { file: string; before: string; after: string };
const { patch, PATCHES } = createRequire(import.meta.url)('../evolution/patch-baileys.cjs') as {
  patch: (source: string, item: Patch) => { source: string; result: string };
  PATCHES: [Patch, Patch, Patch];
};
const [loopFix, batchFix, chatFix] = PATCHES;

// Reproduce el bucle de Baileys 7.0.0-rc.9 con el que se pierden los mensajes atrasados.
const LOOP = `
  let isProcessing = false;
  return (type, node) => {
    nodes.push(node);
    if (isProcessing) return;
    isProcessing = true;
    const promise = async () => {
      while (nodes.length) { node = nodes.shift(); await nodeProcessor(node); }
      isProcessing = false;
    };
    promise().catch(error => onUnexpectedError(error, 'processing offline nodes'));
  };`;

async function run(source: string) {
  const done: number[] = [];
  const errors: string[] = [];
  const enqueue = new Function('nodes', 'nodeProcessor', 'onUnexpectedError', source)(
    [],
    async (n: number) => {
      if (n === 2) throw new Error('JSON');
      done.push(n);
    },
    (_e: Error, where: string) => errors.push(where)
  );
  for (const n of [1, 2, 3]) enqueue('message', n);
  await new Promise((r) => setTimeout(r, 5));
  enqueue('message', 4);
  await new Promise((r) => setTimeout(r, 5));
  return { done, errors };
}

describe('parche de Baileys', () => {
  it('sin parche, un aviso defectuoso corta la cola para siempre', async () => {
    expect((await run(LOOP)).done).toEqual([1]);
  });
  it('con parche, solo se salta el defectuoso', async () => {
    const { source, result } = patch(LOOP, loopFix);
    expect(result).toBe('aplicado');
    expect(await run(source)).toEqual({ done: [1, 3, 4], errors: ['processing offline node'] });
    expect(patch(source, loopFix).result).toBe('ya aplicado');
  });
  it('no toca un archivo que no reconoce', () => {
    expect(patch('otra versión', loopFix)).toEqual({ source: 'otra versión', result: 'no aplicable' });
  });
});

describe('lotes de mensajes atrasados', () => {
  const HANDLER = `ws.on('CB:ib,,offline_preview', async (node) => {\n${batchFix.before}`;
  const settle = (ms = 160) => new Promise((r) => setTimeout(r, ms));

  async function connect(source: string, failFirst = false) {
    const ws = Object.assign(new EventEmitter(), { isOpen: true });
    let requests = 0;
    const sendNode = async () => {
      requests += 1;
      if (failFirst && requests === 1) throw new Error('red');
    };
    new Function('ws', 'sendNode', 'logger', source)(ws, sendNode, { warn: () => {} });
    const frames = async (n: number, attrs: object) => {
      for (let i = 0; i < n; i++) ws.emit('frame', { attrs });
      await settle();
    };
    ws.emit('CB:ib,,offline_preview', {});
    await settle(20);
    return { ws, frames, count: () => requests };
  }

  it('sin parche solo pide el primer lote', async () => {
    const c = await connect(HANDLER);
    await c.frames(100, { offline: '0' });
    expect(c.count()).toBe(1);
  });
  it('con parche pide lotes hasta la marca de fin, y no por mensajes en vivo', async () => {
    const { source, result } = patch(HANDLER, batchFix);
    expect(result).toBe('aplicado');
    expect(patch(source, batchFix).result).toBe('ya aplicado');
    const c = await connect(source);
    await c.frames(100, { offline: '0' });
    await c.frames(100, { offline: '0' });
    expect(c.count()).toBe(3);
    await c.frames(5, {});
    expect(c.count()).toBe(3);
    c.ws.emit('CB:ib,,offline', {});
    await c.frames(100, { offline: '0' });
    expect(c.count()).toBe(3);
  });
  it('reintenta si falla la petición y se detiene al cerrar', async () => {
    const c = await connect(patch(HANDLER, batchFix).source, true);
    await settle();
    expect(c.count()).toBe(2);
    c.ws.emit('close');
    await c.frames(1, { offline: '0' });
    expect(c.count()).toBe(2);
  });
});

describe('número del chat en cuentas con @lid', () => {
  const ME = '51900000001@s.whatsapp.net';
  const OTHER = '51999111222@s.whatsapp.net';
  const alt = (source: string, chatId: string, senderAlt: string | undefined, fromMe = true) =>
    new Function(
      'chatId', 'fromMe', 'addressingContext', 'isMe', 'isMeLid', 'isJidGroup',
      `return ({ ${source} }).remoteJidAlt`
    )(chatId, fromMe, { senderAlt }, (j?: string) => j === ME, (j?: string) => j === 'yo@lid', (j: string) => j.endsWith('@g.us'));

  it('sin parche, un mensaje a otra persona puede parecer de mi propio chat', () => {
    expect(alt(chatFix.before, 'otra@lid', ME)).toBe(ME);
  });
  it('con parche, mi número solo aparece si el chat es el mío', () => {
    const { source } = patch(chatFix.before, chatFix);
    expect(alt(source, 'otra@lid', ME)).toBeUndefined();
    expect(alt(source, 'yo@lid', ME)).toBe(ME);
    expect(alt(source, 'otra@lid', OTHER)).toBe(OTHER);
    expect(alt(source, 'otra@lid', OTHER, false)).toBe(OTHER);
  });
});
