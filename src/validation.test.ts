import { describe, expect, it } from 'vitest';
import {
  loginSchema,
  newPasswordSchema,
  parse,
  phoneSchema,
  resetSchema,
  scheduleSchema,
} from './validation.js';

const valid = {
  title: 'Tomar agua',
  message: 'Hora de tomar agua',
  contactNumber: '999111222',
  scheduleDate: '2026-12-25T15:00:00.000Z',
  times: [{ hour: 9, minute: 30 }],
};
const error = (patch: object) => {
  const r = parse(scheduleSchema, { ...valid, ...patch });
  return r.ok ? null : r.error;
};

describe('phoneSchema', () => {
  it('normaliza y exige 10 a 15 dígitos', () => {
    expect(parse(phoneSchema, '999 111 222')).toEqual({ ok: true, data: '51999111222' });
    expect(parse(phoneSchema, '+57 300 123 4567')).toEqual({ ok: true, data: '573001234567' });
    expect(parse(phoneSchema, '123').ok).toBe(false);
    expect(parse(phoneSchema, '1'.repeat(16)).ok).toBe(false);
    expect(parse(phoneSchema, { $ne: null }).ok).toBe(false);
    expect(parse(phoneSchema, undefined).ok).toBe(false);
  });
});

describe('contraseñas', () => {
  it('aplica largo mínimo, máximo en bytes y lista de comunes', () => {
    expect(parse(newPasswordSchema, 'corta1')).toMatchObject({ ok: false, error: expect.stringMatching(/al menos 8/) });
    expect(parse(newPasswordSchema, 'Password123')).toMatchObject({ ok: false, error: expect.stringMatching(/común/) });
    expect(parse(newPasswordSchema, 'ñ'.repeat(40))).toMatchObject({ ok: false, error: expect.stringMatching(/larga/) }); // 80 bytes
    expect(parse(newPasswordSchema, 'mi-clave-2026').ok).toBe(true);
    expect(parse(newPasswordSchema, 12345678).ok).toBe(false);
  });

  it('al iniciar sesión no aplica la política, solo exige que exista', () => {
    expect(parse(loginSchema, { number: '999111222', password: 'abc' }).ok).toBe(true);
    expect(parse(loginSchema, { number: '999111222', password: '' }).ok).toBe(false);
    expect(parse(loginSchema, { number: '999111222', password: 'x'.repeat(300) }).ok).toBe(false);
  });

  it('el código de recuperación tiene exactamente 6 dígitos', () => {
    const base = { number: '999111222', password: 'mi-clave-2026' };
    expect(parse(resetSchema, { ...base, code: '123456' }).ok).toBe(true);
    for (const code of ['12345', '1234567', '12345a', '', 123456]) {
      expect(parse(resetSchema, { ...base, code }).ok).toBe(false);
    }
  });
});

describe('scheduleSchema', () => {
  it('acepta un recordatorio mínimo y completa los valores por defecto', () => {
    const r = parse(scheduleSchema, valid);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toMatchObject({
        contactNumber: '51999111222',
        contactName: '',
        repeatType: 'once',
        enabled: true,
        sameMessage: true,
        weekDays: [],
        times: [{ hour: 9, minute: 30, message: null }],
      });
    }
  });

  it('descarta campos que no conoce', () => {
    const r = parse(scheduleSchema, { ...valid, userId: 'otro', isAdmin: true });
    expect(r.ok && 'userId' in r.data).toBe(false);
  });

  it('rechaza textos vacíos o demasiado largos', () => {
    expect(error({ title: '' })).toMatch(/title/);
    expect(error({ title: '   ' })).toMatch(/title/);
    expect(error({ title: 'x'.repeat(101) })).toMatch(/100/);
    expect(error({ message: 'x'.repeat(1001) })).toMatch(/1000/);
    expect(error({ contactName: 'x'.repeat(101) })).toMatch(/contactName/);
    expect(error({ title: 42 })).toMatch(/title/);
    expect(error({ title: { $gt: '' } })).toMatch(/title/);
  });

  it('valida horas, minutos y cantidad de horas', () => {
    expect(error({ times: [] })).toMatch(/al menos una hora/);
    expect(error({ times: undefined })).toMatch(/al menos una hora/);
    expect(error({ times: [{ hour: 24, minute: 0 }] })).toMatch(/hour/);
    expect(error({ times: [{ hour: 1, minute: 60 }] })).toMatch(/minute/);
    expect(error({ times: [{ hour: 1.5, minute: 0 }] })).toMatch(/Hora/);
    expect(error({ times: Array.from({ length: 11 }, (_, i) => ({ hour: i, minute: 0 })) })).toMatch(/Máximo 10/);
  });

  it('valida fecha, repetición y días', () => {
    expect(error({ scheduleDate: 'no es fecha' })).toMatch(/fecha ISO/);
    expect(error({ scheduleDate: undefined })).toMatch(/scheduleDate/);
    expect(error({ repeatType: 'cada-rato' })).toMatch(/repeatType/);
    expect(error({ repeatType: 'custom' })).toMatch(/custom/);
    expect(error({ repeatType: 'custom', weekDays: [7] })).toMatch(/weekDays/);
    expect(error({ repeatType: 'custom', weekDays: [1, 3] })).toBeNull();
  });

  it('limita las variantes', () => {
    expect(error({ messageVariants: Array(11).fill('a') })).toMatch(/Máximo 10/);
    expect(error({ messageVariants: ['x'.repeat(1001)] })).toMatch(/variante/);
    expect(error({ messageVariants: ['a', 'b'] })).toBeNull();
  });

  it('un intento de inyección SQL es solo texto válido (las consultas van parametrizadas)', () => {
    const payload = "'; DROP TABLE schedules;--";
    const r = parse(scheduleSchema, { ...valid, title: payload, message: payload });
    expect(r.ok && r.data.title).toBe(payload);
  });
});

describe('scheduleSchema: destinatarios', () => {
  const { contactNumber: _omit, ...noContact } = valid;
  const rec = { type: 'contact', id: '999 111 222', name: ' Ana ', personalize: true };

  it('normaliza al primer destinatario como contactNumber/contactName', () => {
    const r = parse(scheduleSchema, { ...noContact, recipients: [rec, { type: 'group', id: '120363000000000001@g.us', name: 'Familia' }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.contactNumber).toBe('51999111222');
      expect(r.data.contactName).toBe('Ana');
      expect(r.data.recipients?.[1]).toEqual({ type: 'group', id: '120363000000000001@g.us', name: 'Familia', personalize: false });
    }
  });

  it('acepta el formato antiguo de JID de grupo y rechaza basura', () => {
    const g = (id: string) => parse(scheduleSchema, { ...noContact, recipients: [{ type: 'group', id, name: 'X' }] }).ok;
    expect(g('5199911122-1612345678@g.us')).toBe(true);
    expect(g('120363000000000001@s.whatsapp.net')).toBe(false);
    expect(g('abc@g.us')).toBe(false);
    expect(g("120363000000000001@g.us'; --")).toBe(false);
  });

  it('exige destinatarios o contactNumber', () => {
    expect(parse(scheduleSchema, noContact)).toMatchObject({ ok: false, error: expect.stringMatching(/destinatario/) });
    expect(parse(scheduleSchema, { ...noContact, contactNumber: '12' })).toMatchObject({ ok: false, error: 'Número inválido' });
    expect(parse(scheduleSchema, { ...noContact, contactNumber: '999111222' }).ok).toBe(true);
  });
});

