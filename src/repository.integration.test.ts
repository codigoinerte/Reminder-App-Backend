/**
 * Integración con Postgres REAL (ver scripts/test-integration.sh): SQL del repositorio,
 * compatibilidad con la app antigua, cola de entregas y el scheduler completo de punta a
 * punta (solo Evolution está simulado).
 */
import { execSync } from 'node:child_process';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./evolution.js', async (orig) => ({
  ...(await orig<typeof import('./evolution.js')>()),
  getConnectionState: vi.fn(),
  sendText: vi.fn(),
}));

import { sql } from './db/client.js';
import * as evolution from './evolution.js';
import * as repo from './repository.js';
import { tick } from './scheduler.js';
import type { ScheduleInput } from './types.js';

const enabled = !!process.env.TEST_DATABASE_URL;
const USER = '51900000001';
const GROUP = '120363000000000001@g.us';

const input = (over: Partial<ScheduleInput> = {}): ScheduleInput => ({
  title: 'Aviso',
  message: 'Hola {nombre}, reunión',
  contactName: 'Ana',
  contactNumber: '51999111222',
  scheduleDate: '2026-12-25T15:00:00.000Z',
  repeatType: 'daily',
  enabled: true,
  times: [{ hour: 15, minute: 0 }],
  ...over,
});
const multi: ScheduleInput['recipients'] = [
  { type: 'contact', id: '51999111222', name: 'Ana Pérez', personalize: true },
  { type: 'contact', id: '51988777666', name: 'Luis', personalize: false },
  { type: 'group', id: GROUP, name: 'Familia', personalize: false },
];

const q = async <T = any>(strings: TemplateStringsArray, ...v: any[]) => (await sql(strings, ...v)) as unknown as T[];

describe.skipIf(!enabled)('repositorio con Postgres real', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await sql`DELETE FROM schedules WHERE user_id = ${USER}`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await sql`INSERT INTO users (id, phone, instance_name) VALUES (${USER}, ${USER}, ${'inst-' + USER})`;
  });
  afterAll(async () => {
    await sql`DELETE FROM schedules WHERE user_id = ${USER}`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await sql.end({ timeout: 2 });
  });

  describe('destinatarios y compatibilidad con la app antigua', () => {
    it('crea con varios destinatarios; el primero queda como contactNumber/contactName', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi, contactNumber: '51999111222', contactName: 'Ana Pérez' }));
      expect(s.recipients.map((r) => [r.type, r.id, r.personalize])).toEqual([
        ['contact', '51999111222', true],
        ['contact', '51988777666', false],
        ['group', GROUP, false],
      ]);
      expect(s.contactNumber).toBe('51999111222');
      expect(s.contactName).toBe('Ana Pérez');
      expect(s.recipients.every((r) => r.lastDelivery === null)).toBe(true);
    });

    it('crear SIN recipients (app antigua) deja un único destinatario', async () => {
      const s = await repo.createSchedule(USER, input());
      expect(s.recipients).toMatchObject([{ type: 'contact', id: '51999111222', name: 'Ana', personalize: false }]);
    });

    it('editar SIN recipients cambia solo el primero y conserva el resto (incluidos grupos)', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi }));
      const u = await repo.updateSchedule(USER, s.id, input({ title: 'Nuevo título', contactNumber: '51955555555', contactName: 'Nuevo' }));
      expect(u!.title).toBe('Nuevo título');
      expect(u!.contactNumber).toBe('51955555555');
      expect(u!.recipients.map((r) => r.id)).toEqual(['51955555555', '51988777666', GROUP]);
      expect(u!.recipients[0].personalize).toBe(true); // conserva el interruptor
    });

    it('editar SIN recipients un recordatorio cuyo primer destinatario es un GRUPO no lo destruye', async () => {
      const s = await repo.createSchedule(
        USER,
        input({ contactNumber: GROUP, contactName: 'Familia', recipients: [{ type: 'group', id: GROUP, name: 'Familia', personalize: false }] })
      );
      const u = await repo.updateSchedule(USER, s.id, input({ title: 'X', contactNumber: '51999111222', contactName: 'Otro' }));
      expect(u!.recipients).toMatchObject([{ type: 'group', id: GROUP }]);
      expect(u!.contactNumber).toBe(GROUP);
    });

    it('editar CON recipients los reemplaza', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi }));
      const u = await repo.updateSchedule(USER, s.id, input({ recipients: [multi![2]], contactNumber: GROUP, contactName: 'Familia' }));
      expect(u!.recipients.map((r) => r.id)).toEqual([GROUP]);
    });

    it('la migración rellena los recordatorios antiguos sin destinatarios, y es idempotente', async () => {
      await sql`
        INSERT INTO schedules (id, user_id, title, message, contact_name, contact_number, schedule_date)
        VALUES ('sch_legacy', ${USER}, 'Viejo', 'msg', 'Mamá', '51977000000', now())`;
      const run = () =>
        execSync('npx tsx src/db/migrate.ts', { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL }, stdio: 'pipe' });
      run();
      run();
      const rows = await q`SELECT kind, jid, name FROM schedule_recipients WHERE schedule_id = 'sch_legacy'`;
      expect(rows).toEqual([{ kind: 'contact', jid: '51977000000', name: 'Mamá' }]);
    }, 60_000);

    it('borrar el recordatorio borra sus destinatarios y entregas', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi }));
      const [t] = await q`SELECT id FROM schedule_times WHERE schedule_id = ${s.id}`;
      await repo.dispatchTime({ timeId: t.id, scheduleId: s.id, userId: USER }, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [
        { kind: 'contact', jid: '51999111222', name: 'Ana', text: 'x', sendAt: new Date() },
      ]);
      await repo.deleteSchedule(USER, s.id);
      expect(await q`SELECT 1 FROM schedule_recipients WHERE schedule_id = ${s.id}`).toHaveLength(0);
      expect(await q`SELECT 1 FROM schedule_deliveries WHERE schedule_id = ${s.id}`).toHaveLength(0);
    });

    it('aísla por usuario: otro usuario no ve ni edita los destinatarios', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi }));
      expect(await repo.getSchedule('51900000002', s.id)).toBeNull();
      expect(await repo.updateSchedule('51900000002', s.id, input())).toBeNull();
    });
  });

  describe('cola de entregas', () => {
    const timeOf = async (id: string) => (await q`SELECT id FROM schedule_times WHERE schedule_id = ${id}`)[0].id as string;
    const d = (jid: string, sendAt: Date, extra = {}) => ({ kind: 'contact' as const, jid, name: 'N', text: 'hola', sendAt, ...extra });

    it('dispatchTime es atómico: avanza el ciclo, crea las entregas y no se puede repetir', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi }));
      const timeId = await timeOf(s.id);
      const ctx = { timeId, scheduleId: s.id, userId: USER };
      const next = '2026-12-26T15:00:00.000Z';

      expect(await repo.dispatchTime(ctx, { nextRunAt: next, usedVariantIndex: 1, nextJitterMin: 3 }, [d('a', new Date()), d('b', new Date())])).toBe(true);
      expect(await repo.dispatchTime(ctx, { nextRunAt: next, usedVariantIndex: 1, nextJitterMin: 3 }, [d('c', new Date())])).toBe(true); // repetitivo: sigue 'scheduled'
      const [t] = await q`SELECT status, next_run_at, next_jitter_min, last_variant_index FROM schedule_times WHERE id = ${timeId}`;
      expect(t.status).toBe('scheduled');
      expect(new Date(t.next_run_at).toISOString()).toBe(next);
      expect(t.next_jitter_min).toBe(3);
    });

    it("en 'once' la hora queda despachada y un segundo despacho no duplica entregas", async () => {
      const s = await repo.createSchedule(USER, input({ repeatType: 'once', recipients: multi }));
      const timeId = await timeOf(s.id);
      const ctx = { timeId, scheduleId: s.id, userId: USER };
      expect(await repo.dispatchTime(ctx, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [d('a', new Date())])).toBe(true);
      expect(await repo.dispatchTime(ctx, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [d('b', new Date())])).toBe(false);
      expect(await q`SELECT 1 FROM schedule_deliveries WHERE schedule_id = ${s.id}`).toHaveLength(1);
    });

    it('findDueDeliveries: solo pendientes vencidas de recordatorios activos, en orden', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi }));
      const timeId = await timeOf(s.id);
      const now = new Date('2026-12-25T15:10:00.000Z');
      const at = (min: number) => new Date(now.getTime() + min * 60_000);
      await repo.dispatchTime({ timeId, scheduleId: s.id, userId: USER }, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [
        d('futura', at(2)),
        d('vencida2', at(-1)),
        d('vencida1', at(-5)),
        d('omitida', at(-5), { status: 'skipped', error: 'x' }),
      ]);
      expect((await repo.findDueDeliveries(now)).map((x) => x.jid)).toEqual(['vencida1', 'vencida2']);

      await repo.setEnabled(USER, s.id, false); // pausar cancela las pendientes
      expect(await repo.findDueDeliveries(now)).toHaveLength(0);
      expect((await q`SELECT status FROM schedule_deliveries WHERE jid = 'futura'`)[0].status).toBe('canceled');
    });

    it('claimDelivery solo se concede una vez; finishDelivery guarda resultado y reintento', async () => {
      const s = await repo.createSchedule(USER, input());
      const timeId = await timeOf(s.id);
      await repo.dispatchTime({ timeId, scheduleId: s.id, userId: USER }, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [d('a', new Date(Date.now() - 1000))]);
      const [due] = await repo.findDueDeliveries(new Date());
      expect(await repo.claimDelivery(due.id)).toBe(true);
      expect(await repo.claimDelivery(due.id)).toBe(false);

      const retryAt = new Date(Date.now() + 120_000);
      await repo.finishDelivery(due.id, { status: 'pending', error: 'Error temporal al enviar', attempts: 1, sendAt: retryAt });
      const [r] = await q`SELECT status, attempts, error, send_at, sent_at FROM schedule_deliveries WHERE id = ${due.id}`;
      expect([r.status, r.attempts, r.error]).toEqual(['pending', 1, 'Error temporal al enviar']);
      expect(new Date(r.send_at).getTime()).toBe(retryAt.getTime());
      expect(r.sent_at).toBeNull();

      await repo.finishDelivery(due.id, { status: 'sent', attempts: 2 });
      const [ok] = await q`SELECT status, sent_at, send_at FROM schedule_deliveries WHERE id = ${due.id}`;
      expect(ok.status).toBe('sent');
      expect(ok.sent_at).not.toBeNull();
      expect(new Date(ok.send_at).getTime()).toBe(retryAt.getTime()); // sin sendAt no se toca
    });

    it('expireStaleDeliveries, failInterruptedDeliveries y purgeOldDeliveries', async () => {
      const s = await repo.createSchedule(USER, input());
      const timeId = await timeOf(s.id);
      const now = Date.now();
      await repo.dispatchTime({ timeId, scheduleId: s.id, userId: USER }, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [
        d('vieja', new Date(now - 3 * 3600_000)),
        d('reciente', new Date(now - 10 * 60_000)),
      ]);
      expect(await repo.expireStaleDeliveries(new Date(now - 2 * 3600_000))).toBe(1);
      const rows = await q`SELECT jid, status FROM schedule_deliveries WHERE schedule_id = ${s.id} ORDER BY jid`;
      expect(rows).toEqual([{ jid: 'reciente', status: 'pending' }, { jid: 'vieja', status: 'skipped' }]);

      const [rec] = await repo.findDueDeliveries(new Date());
      await repo.claimDelivery(rec.id);
      expect(await repo.failInterruptedDeliveries()).toBeGreaterThanOrEqual(1);
      expect((await q`SELECT status FROM schedule_deliveries WHERE id = ${rec.id}`)[0].status).toBe('failed');

      await sql`UPDATE schedule_deliveries SET created_at = now() - interval '40 days' WHERE jid = 'vieja'`;
      await repo.purgeOldDeliveries(30);
      expect(await q`SELECT 1 FROM schedule_deliveries WHERE jid = 'vieja'`).toHaveLength(0);
      expect(await q`SELECT 1 FROM schedule_deliveries WHERE jid = 'reciente'`).toHaveLength(1);
    });

    it('editar el recordatorio cancela lo pendiente; lastDelivery muestra lo último por destinatario', async () => {
      const s = await repo.createSchedule(USER, input({ recipients: multi }));
      const timeId = await timeOf(s.id);
      const past = new Date(Date.now() - 60_000);
      await repo.dispatchTime({ timeId, scheduleId: s.id, userId: USER }, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [
        d('51999111222', past),
        d('51988777666', past),
      ]);
      const [a, b] = await repo.findDueDeliveries(new Date());
      await repo.finishDelivery(a.id, { status: a.jid === '51999111222' ? 'sent' : 'failed', error: a.jid === '51999111222' ? null : 'El número no tiene WhatsApp', attempts: 1 });
      await repo.finishDelivery(b.id, { status: b.jid === '51999111222' ? 'sent' : 'failed', error: b.jid === '51999111222' ? null : 'El número no tiene WhatsApp', attempts: 1 });

      const listed = (await repo.listSchedules(USER))[0];
      const byId = Object.fromEntries(listed.recipients.map((r) => [r.id, r.lastDelivery]));
      expect(byId['51999111222']).toMatchObject({ status: 'sent', error: null });
      expect(byId['51988777666']).toMatchObject({ status: 'failed', error: 'El número no tiene WhatsApp' });
      expect(byId[GROUP]).toBeNull();

      await repo.dispatchTime({ timeId, scheduleId: s.id, userId: USER }, { nextRunAt: null, usedVariantIndex: 0, nextJitterMin: 0 }, [d(GROUP, new Date(Date.now() + 60_000))]).catch(() => {});
      await sql`INSERT INTO schedule_deliveries (id, schedule_id, time_id, user_id, kind, jid, name, text, send_at) VALUES ('dlv_p', ${s.id}, ${timeId}, ${USER}, 'group', ${GROUP}, 'F', 'x', now() + interval '1 hour')`;
      await repo.updateSchedule(USER, s.id, input({ title: 'Editado', recipients: multi }));
      expect((await q`SELECT status FROM schedule_deliveries WHERE id = 'dlv_p'`)[0].status).toBe('canceled');
      expect((await repo.getSchedule(USER, s.id))!.recipients.find((r) => r.id === GROUP)!.lastDelivery).toBeNull(); // las canceladas no cuentan
    });
  });

  describe('scheduler de punta a punta (Postgres real, Evolution simulado)', () => {
    const sent = () => vi.mocked(evolution.sendText).mock.calls.map(([, jid, text]) => [jid, text]);
    const noSleep = { sleep: async () => {} };
    const quiet = () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
    };

    async function scheduleDue(over: Partial<ScheduleInput> = {}) {
      const due = new Date(Date.now() - 60_000);
      const s = await repo.createSchedule(
        USER,
        input({ repeatType: 'once', scheduleDate: due.toISOString(), times: [{ hour: due.getUTCHours(), minute: due.getUTCMinutes() }], recipients: multi, ...over })
      );
      return s;
    }

    it('reparte en 5 min, personaliza solo a quien corresponde y registra el resultado por destinatario', async () => {
      quiet();
      vi.mocked(evolution.getConnectionState).mockResolvedValue('open');
      vi.mocked(evolution.sendText).mockResolvedValue(undefined);
      const s = await scheduleDue();
      const t0 = new Date();

      await tick(t0, noSleep); // hora despachada: se crean las 3 entregas
      expect(await q`SELECT status FROM schedule_deliveries WHERE schedule_id = ${s.id}`).toHaveLength(3);
      const offs = (await q`SELECT send_at FROM schedule_deliveries WHERE schedule_id = ${s.id} ORDER BY send_at`).map(
        (r) => (new Date(r.send_at).getTime() - t0.getTime()) / 1000
      );
      expect(offs[2]).toBeLessThan(300);
      expect(offs[1] - offs[0]).toBeGreaterThanOrEqual(19);

      // Pasados los 5 minutos ya vencieron todas: se envían (una sola vez cada una).
      await tick(new Date(t0.getTime() + 301_000), noSleep);
      await tick(new Date(t0.getTime() + 362_000), noSleep);
      expect(sent()).toHaveLength(3);
      expect(Object.fromEntries(sent())).toEqual({
        '51999111222': 'Hola Ana, reunión', // personalizado
        '51988777666': 'Hola, reunión', // sin personalizar: marcador fuera
        [GROUP]: 'Hola, reunión',
      });

      const listed = (await repo.listSchedules(USER))[0];
      expect(listed.recipients.map((r) => r.lastDelivery?.status)).toEqual(['sent', 'sent', 'sent']);
      expect((await q`SELECT status FROM schedule_times WHERE schedule_id = ${s.id}`)[0].status).toBe('sent');
    });

    it('con WhatsApp desconectado todo espera; al reconectar se envía; lo vencido se descarta', async () => {
      quiet();
      vi.mocked(evolution.sendText).mockResolvedValue(undefined);
      vi.mocked(evolution.getConnectionState).mockResolvedValue('close');
      const s = await scheduleDue({ recipients: [multi![0], multi![1]] });
      const t0 = new Date();

      await tick(t0, noSleep);
      await tick(new Date(t0.getTime() + 400_000), noSleep); // ya vencidas, pero sin conexión
      expect(evolution.sendText).not.toHaveBeenCalled();
      expect((await q`SELECT status, attempts FROM schedule_deliveries WHERE schedule_id = ${s.id}`).every((r) => r.status === 'pending' && r.attempts === 0)).toBe(true);

      vi.mocked(evolution.getConnectionState).mockResolvedValue('open'); // se reconecta
      await tick(new Date(t0.getTime() + 500_000), noSleep);
      expect(evolution.sendText).toHaveBeenCalledTimes(2);

      // Otro recordatorio que espera más de 2 h sin conexión: se omite en vez de llegar tarde.
      const s2 = await scheduleDue({ title: 'Otro', recipients: [multi![0]] });
      vi.mocked(evolution.getConnectionState).mockResolvedValue('close');
      await tick(t0, noSleep);
      vi.mocked(evolution.getConnectionState).mockResolvedValue('open');
      await tick(new Date(t0.getTime() + 3 * 3600_000), noSleep);
      const [r] = await q`SELECT status, error FROM schedule_deliveries WHERE schedule_id = ${s2.id}`;
      expect(r.status).toBe('skipped');
      expect(r.error).toMatch(/No se envió a tiempo/);
      expect(evolution.sendText).toHaveBeenCalledTimes(2); // sin envíos extra
    });

    it('un fallo pasajero se reintenta una vez; el recordatorio repetitivo sigue programado', async () => {
      quiet();
      vi.mocked(evolution.getConnectionState).mockResolvedValue('open');
      vi.mocked(evolution.sendText).mockRejectedValue(new evolution.EvolutionError(500, '/x', 'boom'));
      const due = new Date(Date.now() - 60_000);
      const s = await repo.createSchedule(
        USER,
        input({ repeatType: 'daily', scheduleDate: due.toISOString(), times: [{ hour: due.getUTCHours(), minute: due.getUTCMinutes() }], recipients: [multi![0]] })
      );
      // Un diario con la hora de hace un minuto se programa para mañana: se adelanta para que toque ya.
      await sql`UPDATE schedule_times SET next_run_at = now() - interval '1 minute' WHERE schedule_id = ${s.id}`;
      const t0 = new Date();

      await tick(t0, noSleep);
      await tick(new Date(t0.getTime() + 5_000), noSleep); // primer intento: falla
      let [dl] = await q`SELECT status, attempts, error FROM schedule_deliveries WHERE schedule_id = ${s.id}`;
      expect([dl.status, dl.attempts]).toEqual(['pending', 1]);

      await tick(new Date(t0.getTime() + 5_000 + 125_000), noSleep); // reintento a los 2 min: falla otra vez
      [dl] = await q`SELECT status, attempts, error FROM schedule_deliveries WHERE schedule_id = ${s.id}`;
      expect([dl.status, dl.attempts, dl.error]).toEqual(['failed', 2, 'Error temporal al enviar']);
      expect(evolution.sendText).toHaveBeenCalledTimes(2);

      // La serie NO se detuvo: la hora sigue programada para mañana.
      const [t] = await q`SELECT status, next_run_at FROM schedule_times WHERE schedule_id = ${s.id}`;
      expect(t.status).toBe('scheduled');
      expect(new Date(t.next_run_at).getTime()).toBeGreaterThan(t0.getTime());
    });

    it('un número sin WhatsApp falla de inmediato y no impide enviar a los demás', async () => {
      quiet();
      vi.mocked(evolution.getConnectionState).mockResolvedValue('open');
      vi.mocked(evolution.sendText).mockImplementation(async (_i, jid) => {
        if (jid === '51988777666') throw new evolution.EvolutionError(400, '/x', { response: { message: [{ exists: false }] } });
      });
      const s = await scheduleDue();
      const t0 = new Date();
      await tick(t0, noSleep);
      await tick(new Date(t0.getTime() + 302_000), noSleep);
      const listed = (await repo.getSchedule(USER, s.id))!;
      const st = Object.fromEntries(listed.recipients.map((r) => [r.id, r.lastDelivery]));
      expect(st['51999111222']).toMatchObject({ status: 'sent' });
      expect(st['51988777666']).toMatchObject({ status: 'failed', error: 'El número no tiene WhatsApp' });
      expect(st[GROUP]).toMatchObject({ status: 'sent' });
      expect(evolution.sendText).toHaveBeenCalledTimes(3); // sin reintentos del permanente
    });
  });
});
