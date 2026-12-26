import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('los registros de Evolution no incluyen mensajes ni claves de sesión, pero sí los errores', () => {
  const r = spawnSync(process.execPath, ['--require', './evolution/quiet-messages.cjs', '-e', `
    const session = { currentRatchet: { rootKey: 'CLAVE' }, indexInfo: {}, _chains: {} };
    console.log({ key: { remoteJid: 'x' }, message: { conversation: 'SECRETO' } });
    console.info('Closing session:', session);
    console.warn('Session already closed', session);
    console.error('fallo', new Error('visible'));
    console.log('texto', null, { a: 1 });
  `], { encoding: 'utf8' });
  const out = r.stdout + r.stderr;
  expect(r.status).toBe(0);
  expect(out).not.toMatch(/SECRETO|CLAVE|Closing session/);
  expect(out).toMatch(/visible/);
  expect(out).toMatch(/texto null \{ a: 1 \}/);
});
