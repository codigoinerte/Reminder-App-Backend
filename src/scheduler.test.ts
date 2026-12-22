/**
 * Pruebas del scheduler con repositorio, usuarios y Evolution simulados: se comprueba la
 * lógica (reparto, pausa, reintentos, vencimiento), no el SQL (eso lo cubre la prueba de
 * integración con Postgres real).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./repository.js', () => ({
  findDueTimes: vi.fn(),
  listRecipients: vi.fn(),
  dispatchTime: vi.fn(),
  findDueDeliveries: vi.fn(),
  claimDelivery: vi.fn(),
  finishDelivery: vi.fn(),
  expireStaleDeliveries: vi.fn(),
  failInterruptedDeliveries: vi.fn(),
  purgeOldDeliveries: vi.fn(),
}));
vi.mock('./usersRepo.js', () => ({ getByPhone: vi.fn() }));
vi.mock('./evolution.js', async (orig) => ({
  ...(await orig<typeof import('./evolution.js')>()),
  getConnectionState: vi.fn(),
  sendText: vi.fn(),
}));

import { MAX_LATE_MIN, RETRY_DELAY_SEC, SPREAD_WINDOW_SEC } from './delivery.js';
import * as evolution from './evolution.js';
import * as repo from './repository.js';
import type { DueDelivery, DueTime } from './repository.js';
import { dispatchDue, sendDue, tick } from './scheduler.js';
import * as users from './usersRepo.js';

const NOW = new Date('2026-12-25T15:00:00.000Z');
const noSleep = vi.fn(async () => {});
const deps = { rng: () => 0.5, sleep: noSleep };

const dueTime = (over: Partial<DueTime> = {}): DueTime => ({
  timeId: 't1',
  scheduleId: 's1',
  userId: '51930299310',
  title: 'Tomar agua',
  repeatType: 'daily',
  weekDays: [],
  anchorIso: '2026-12-01T15:00:00.000Z',
  baseMessage: 'Hola {nombre}, a tomar agua',
  slotMessage: null,
  messageVariants: [],
  hour: 15,
  minute: 0,
  lastVariantIndex: null,
  dueAt: NOW,
  ...over,
});

const delivery = (over: Partial<DueDelivery> = {}): DueDelivery => ({
  id: 'd1',
  scheduleId: 's1',
  userId: '51930299310',
  title: 'Tomar agua',
  kind: 'contact',
  jid: '51999111222',
  name: 'Ana',
  text: 'Hola Ana',
  attempts: 0,
  ...over,
});

const recipients = [
  { type: 'contact' as const, id: '51999111222', name: 'Ana Pérez', personalize: true },
  { type: 'contact' as const, id: '51988777666', name: 'Luis', personalize: false },
  { type: 'group' as const, id: '120363000000000001@g.us', name: 'Familia', personalize: false },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(repo.findDueTimes).mockResolvedValue([]);
  vi.mocked(repo.findDueDeliveries).mockResolvedValue([]);
  vi.mocked(repo.expireStaleDeliveries).mockResolvedValue(0);
  vi.mocked(repo.dispatchTime).mockResolvedValue(true);
  vi.mocked(repo.claimDelivery).mockResolvedValue(true);
  vi.mocked(users.getByPhone).mockResolvedValue({ instanceName: 'inst-1' } as never);
  vi.mocked(evolution.getConnectionState).mockResolvedValue('open');
  vi.mocked(evolution.sendText).mockResolvedValue(undefined);
});

describe('dispatchDue: horas → entregas', () => {
  it('crea una entrega por destinatario, repartidas en la ventana de 5 min y con {nombre} resuelto', async () => {
    vi.mocked(repo.findDueTimes).mockResolvedValue([dueTime()]);
    vi.mocked(repo.listRecipients).mockResolvedValue(recipients);

    await dispatchDue(NOW, deps);

    expect(repo.dispatchTime).toHaveBeenCalledTimes(1);
    const [, result, deliveries] = vi.mocked(repo.dispatchTime).mock.calls[0];
    expect(deliveries).toHaveLength(3);

    const byJid = Object.fromEntries(deliveries.map((d) => [d.jid, d]));
    expect(byJid['51999111222'].text).toBe('Hola Ana, a tomar agua'); // personalizado
    expect(byJid['51988777666'].text).toBe('Hola, a tomar agua'); // sin personalizar: marcador fuera
    expect(byJid['120363000000000001@g.us'].text).toBe('Hola, a tomar agua');
    expect(byJid['120363000000000001@g.us'].kind).toBe('group');

    const offsets = deliveries.map((d) => (d.sendAt.getTime() - NOW.getTime()) / 1000).sort((a, b) => a - b);
    expect(offsets[0]).toBeGreaterThanOrEqual(0);
    expect(offsets[2]).toBeLessThan(SPREAD_WINDOW_SEC);
    expect(offsets[1] - offsets[0]).toBeGreaterThanOrEqual(19);
    expect(offsets[2] - offsets[1]).toBeGreaterThanOrEqual(19);
    expect(deliveries.every((d) => !d.status)).toBe(true); // todas 'pending'

    // El ciclo avanzó al día siguiente.
    expect(result.nextRunAt).toBe('2026-12-26T15:00:00.000Z');
  });

  it('un solo destinatario se envía enseguida', async () => {
    vi.mocked(repo.findDueTimes).mockResolvedValue([dueTime()]);
    vi.mocked(repo.listRecipients).mockResolvedValue([recipients[0]]);
    await dispatchDue(NOW, deps);
    const [, , deliveries] = vi.mocked(repo.dispatchTime).mock.calls[0];
    expect(deliveries[0].sendAt).toEqual(NOW);
  });

  it("un recordatorio 'once' queda despachado (sin próxima fecha)", async () => {
    vi.mocked(repo.findDueTimes).mockResolvedValue([dueTime({ repeatType: 'once' })]);
    vi.mocked(repo.listRecipients).mockResolvedValue([recipients[0]]);
    await dispatchDue(NOW, deps);
    expect(vi.mocked(repo.dispatchTime).mock.calls[0][1].nextRunAt).toBeNull();
  });

  it('elige UNA variante por ciclo: todos los destinatarios reciben el mismo texto', async () => {
    vi.mocked(repo.findDueTimes).mockResolvedValue([
      dueTime({ baseMessage: 'Base', messageVariants: ['Variante A', 'Variante B'], lastVariantIndex: 0 }),
    ]);
    vi.mocked(repo.listRecipients).mockResolvedValue(recipients);
    await dispatchDue(NOW, { ...deps, rng: () => 0.9 });
    const [, result, deliveries] = vi.mocked(repo.dispatchTime).mock.calls[0];
    expect(new Set(deliveries.map((d) => d.text)).size).toBe(1);
    expect(result.usedVariantIndex).not.toBe(0); // no repite la del ciclo anterior
  });

  it('si el ciclo venció (servicio detenido más de 2 h) no se envía: queda «omitida» y la serie sigue', async () => {
    const late = new Date(NOW.getTime() - (MAX_LATE_MIN + 1) * 60_000);
    vi.mocked(repo.findDueTimes).mockResolvedValue([dueTime({ dueAt: late })]);
    vi.mocked(repo.listRecipients).mockResolvedValue(recipients);
    await dispatchDue(NOW, deps);
    const [, result, deliveries] = vi.mocked(repo.dispatchTime).mock.calls[0];
    expect(deliveries.every((d) => d.status === 'skipped' && d.error)).toBe(true);
    expect(result.nextRunAt).toBe('2026-12-26T15:00:00.000Z');
  });

  it('un error en una hora no impide despachar las demás', async () => {
    vi.mocked(repo.findDueTimes).mockResolvedValue([dueTime({ timeId: 'a' }), dueTime({ timeId: 'b' })]);
    vi.mocked(repo.listRecipients).mockRejectedValueOnce(new Error('db caída')).mockResolvedValue([recipients[0]]);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await dispatchDue(NOW, deps);
    err.mockRestore();
    expect(repo.dispatchTime).toHaveBeenCalledTimes(1);
    expect(vi.mocked(repo.dispatchTime).mock.calls[0][0].timeId).toBe('b');
  });
});

describe('sendDue: envío de entregas', () => {
  const quiet = () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    return vi.spyOn(console, 'error').mockImplementation(() => {});
  };

  it('envía por la instancia de su dueño y marca enviada', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([
      delivery(),
      delivery({ id: 'd2', kind: 'group', jid: '120363000000000001@g.us', name: 'Familia', text: 'Hola grupo' }),
    ]);
    quiet();
    await sendDue(NOW, deps);
    expect(evolution.sendText).toHaveBeenNthCalledWith(1, 'inst-1', '51999111222', 'Hola Ana');
    expect(evolution.sendText).toHaveBeenNthCalledWith(2, 'inst-1', '120363000000000001@g.us', 'Hola grupo');
    expect(repo.finishDelivery).toHaveBeenCalledWith('d1', { status: 'sent', attempts: 1 });
    expect(repo.finishDelivery).toHaveBeenCalledWith('d2', { status: 'sent', attempts: 1 });
    expect(noSleep).toHaveBeenCalledTimes(1); // separa los envíos que vencen a la vez
  });

  it('WhatsApp desconectado: no intenta nada y todo queda en pausa (sin gastar intentos)', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery(), delivery({ id: 'd2' })]);
    vi.mocked(evolution.getConnectionState).mockResolvedValue('close');
    quiet();
    await sendDue(NOW, deps);
    expect(evolution.sendText).not.toHaveBeenCalled();
    expect(repo.claimDelivery).not.toHaveBeenCalled();
    expect(repo.finishDelivery).not.toHaveBeenCalled();
  });

  it('«conectando» también cuenta como no disponible', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery()]);
    vi.mocked(evolution.getConnectionState).mockResolvedValue('connecting');
    quiet();
    await sendDue(NOW, deps);
    expect(evolution.sendText).not.toHaveBeenCalled();
  });

  it('se cae a mitad del envío: vuelve a la cola SIN gastar intento y corta al usuario', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery(), delivery({ id: 'd2' })]);
    vi.mocked(evolution.getConnectionState).mockResolvedValueOnce('open').mockResolvedValue('close');
    vi.mocked(evolution.sendText).mockRejectedValue(new evolution.EvolutionError(500, '/x', { message: 'Connection Closed' }));
    quiet();
    await sendDue(NOW, deps);
    expect(evolution.sendText).toHaveBeenCalledTimes(1); // no sigue con d2
    expect(repo.finishDelivery).toHaveBeenCalledTimes(1);
    expect(repo.finishDelivery).toHaveBeenCalledWith('d1', { status: 'pending', error: 'WhatsApp desconectado', attempts: 0 });
  });

  it('error pasajero con la sesión abierta: UN reintento a los 2 minutos', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery()]);
    vi.mocked(evolution.sendText).mockRejectedValue(new evolution.EvolutionError(500, '/x', 'boom'));
    quiet();
    await sendDue(NOW, deps);
    expect(repo.finishDelivery).toHaveBeenCalledWith('d1', {
      status: 'pending',
      error: 'Error temporal al enviar',
      attempts: 1,
      sendAt: new Date(NOW.getTime() + RETRY_DELAY_SEC * 1000),
    });
  });

  it('el reintento que también falla termina como fallido (no hay un tercer intento)', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery({ attempts: 1 })]);
    vi.mocked(evolution.sendText).mockRejectedValue(new evolution.EvolutionError(500, '/x', 'boom'));
    quiet();
    await sendDue(NOW, deps);
    expect(repo.finishDelivery).toHaveBeenCalledWith('d1', { status: 'failed', error: 'Error temporal al enviar', attempts: 2 });
  });

  it('error permanente (número sin WhatsApp): falla de inmediato, sin reintento', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery()]);
    vi.mocked(evolution.sendText).mockRejectedValue(
      new evolution.EvolutionError(400, '/x', { response: { message: [{ exists: false }] } })
    );
    quiet();
    await sendDue(NOW, deps);
    expect(repo.finishDelivery).toHaveBeenCalledWith('d1', { status: 'failed', error: 'El número no tiene WhatsApp', attempts: 1 });
  });

  it('un fallo de un destinatario no impide enviar a los siguientes', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery(), delivery({ id: 'd2', jid: '51988777666' })]);
    vi.mocked(evolution.sendText)
      .mockRejectedValueOnce(new evolution.EvolutionError(400, '/x', {}))
      .mockResolvedValueOnce(undefined);
    quiet();
    await sendDue(NOW, deps);
    expect(repo.finishDelivery).toHaveBeenCalledWith('d1', expect.objectContaining({ status: 'failed' }));
    expect(repo.finishDelivery).toHaveBeenCalledWith('d2', { status: 'sent', attempts: 1 });
  });

  it('no envía una entrega que otro proceso ya tomó (evita duplicados)', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery()]);
    vi.mocked(repo.claimDelivery).mockResolvedValue(false);
    quiet();
    await sendDue(NOW, deps);
    expect(evolution.sendText).not.toHaveBeenCalled();
  });

  it('descarta las que llevan más de 2 h esperando', async () => {
    quiet();
    await sendDue(NOW, deps);
    expect(repo.expireStaleDeliveries).toHaveBeenCalledWith(new Date(NOW.getTime() - MAX_LATE_MIN * 60_000));
  });

  it('cada usuario por su instancia, y un usuario desconectado no frena a los demás', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([
      delivery({ id: 'a', userId: 'u1' }),
      delivery({ id: 'b', userId: 'u2' }),
    ]);
    vi.mocked(users.getByPhone).mockImplementation(async (id) => ({ instanceName: `inst-${id}` }) as never);
    vi.mocked(evolution.getConnectionState).mockImplementation(async (inst) => (inst === 'inst-u1' ? 'close' : 'open'));
    quiet();
    await sendDue(NOW, deps);
    expect(evolution.sendText).toHaveBeenCalledTimes(1);
    expect(evolution.sendText).toHaveBeenCalledWith('inst-u2', '51999111222', 'Hola Ana');
  });

  it('si la cuenta ya no existe, las entregas fallan en vez de quedar colgadas', async () => {
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery()]);
    vi.mocked(users.getByPhone).mockResolvedValue(null);
    quiet();
    await sendDue(NOW, deps);
    expect(repo.finishDelivery).toHaveBeenCalledWith('d1', { status: 'failed', error: 'La cuenta ya no existe', attempts: 0 });
  });
});

describe('tick', () => {
  it('despacha y luego envía; un fallo en la primera fase no impide la segunda', async () => {
    vi.mocked(repo.findDueTimes).mockRejectedValue(new Error('db'));
    vi.mocked(repo.findDueDeliveries).mockResolvedValue([delivery()]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await tick(NOW, deps);
    expect(evolution.sendText).toHaveBeenCalledTimes(1);
  });
});
