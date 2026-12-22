import { afterEach, describe, expect, it, vi } from 'vitest';

const load = async (max?: string) => {
  vi.resetModules();
  if (max === undefined) delete process.env.MAX_RECIPIENTS;
  else process.env.MAX_RECIPIENTS = max;
  return (await import('./config.js')).config.maxRecipients;
};

describe('MAX_RECIPIENTS (.env)', () => {
  afterEach(() => {
    delete process.env.MAX_RECIPIENTS;
    vi.resetModules();
  });

  it('por defecto 5 (sin la variable o vacía)', async () => {
    expect(await load()).toBe(5);
    expect(await load('')).toBe(5);
    expect(await load('  ')).toBe(5);
  });

  it('toma el valor configurado dentro de 1 a 10', async () => {
    expect(await load('1')).toBe(1);
    expect(await load('8')).toBe(8);
    expect(await load('10')).toBe(10);
  });

  it('un valor inválido detiene el arranque con un mensaje claro', async () => {
    for (const bad of ['0', '11', '-2', '3.5', 'abc', '5 personas']) {
      await expect(load(bad)).rejects.toThrow(/MAX_RECIPIENTS debe ser un entero entre 1 y 10/);
    }
  });

  it('la validación del recordatorio usa el límite configurado', async () => {
    vi.resetModules();
    process.env.MAX_RECIPIENTS = '2';
    const { scheduleSchema, parse } = await import('./validation.js');
    const rec = (i: number) => ({ type: 'contact', id: `5199911122${i}`, name: 'x' });
    const base = { title: 'T', message: 'm', scheduleDate: '2026-12-25T15:00:00.000Z', times: [{ hour: 9, minute: 0 }] };
    expect(parse(scheduleSchema, { ...base, recipients: [rec(1), rec(2)] }).ok).toBe(true);
    expect(parse(scheduleSchema, { ...base, recipients: [rec(1), rec(2), rec(3)] })).toMatchObject({
      ok: false,
      error: 'Máximo 2 destinatarios por recordatorio',
    });
  });
});
