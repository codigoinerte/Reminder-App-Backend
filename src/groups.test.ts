import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./evolution.js', async (orig) => ({
  ...(await orig<typeof import('./evolution.js')>()),
  fetchGroups: vi.fn(),
  getOwnerJid: vi.fn(),
}));

import * as evolution from './evolution.js';
import { canSend, checkGroup, clearGroupsCache, getSendableGroups, toSendableGroups } from './groups.js';

const ME = '51930299310@s.whatsapp.net';
const raw = [
  { id: '120363000000000001@g.us', subject: 'Familia', size: 12, announce: false, participants: [] },
  { id: '120363000000000002@g.us', subject: 'Avisos', size: 900, announce: true, participants: [{ id: '1@lid', phoneNumber: '51911111111@s.whatsapp.net', admin: 'admin' }] },
  { id: '120363000000000003@g.us', subject: 'Mi grupo admin', size: 3, announce: true, participants: [{ id: '2@lid', phoneNumber: ME, admin: 'superadmin' }] },
  { id: '120363000000000004@g.us', subject: 'Miembro raso', size: 5, announce: true, participants: [{ id: '3@lid', phoneNumber: ME, admin: null }] },
  { id: 'no-es-grupo@s.whatsapp.net', subject: 'Intruso', participants: [] },
  { id: '120363000000000005@g.us', subject: '', size: 2, announce: false },
];

beforeEach(() => {
  vi.clearAllMocks();
  clearGroupsCache();
  vi.mocked(evolution.fetchGroups).mockResolvedValue(raw);
  vi.mocked(evolution.getOwnerJid).mockResolvedValue(ME);
});

describe('canSend / toSendableGroups', () => {
  it('abiertos: sí; solo-admins: solo si eres admin o superadmin', () => {
    expect(canSend(raw[0], ME)).toBe(true);
    expect(canSend(raw[1], ME)).toBe(false); // announce y el admin es otro
    expect(canSend(raw[2], ME)).toBe(true);
    expect(canSend(raw[3], ME)).toBe(false); // announce y eres miembro raso
    expect(canSend(raw[1], null)).toBe(false); // sin saber quién eres, no se arriesga
  });

  it('descarta lo que no se puede usar, no es grupo, y ordena por nombre', () => {
    const g = toSendableGroups(raw, ME);
    expect(g.map((x) => x.name)).toEqual(['Familia', 'Grupo sin nombre', 'Mi grupo admin']);
    expect(g.every((x) => x.id.endsWith('@g.us'))).toBe(true);
    expect(g.find((x) => x.name === 'Familia')?.size).toBe(12);
  });
});

describe('caché', () => {
  it('la segunda consulta no vuelve a llamar a Evolution; refresh sí', async () => {
    await getSendableGroups('u1', 'inst');
    await getSendableGroups('u1', 'inst');
    expect(evolution.fetchGroups).toHaveBeenCalledTimes(1);
    await getSendableGroups('u1', 'inst', true);
    expect(evolution.fetchGroups).toHaveBeenCalledTimes(2);
  });

  it('consultas simultáneas comparten una sola petición', async () => {
    await Promise.all([getSendableGroups('u1', 'inst'), getSendableGroups('u1', 'inst'), getSendableGroups('u1', 'inst')]);
    expect(evolution.fetchGroups).toHaveBeenCalledTimes(1);
  });

  it('cada usuario tiene su caché', async () => {
    await getSendableGroups('u1', 'inst1');
    await getSendableGroups('u2', 'inst2');
    expect(evolution.fetchGroups).toHaveBeenCalledTimes(2);
  });

  it('una lista vacía (WhatsApp aún sincronizando) no se cachea: la siguiente consulta vuelve a preguntar', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(evolution.fetchGroups).mockResolvedValueOnce([]);
    expect(await getSendableGroups('u1', 'inst')).toEqual([]);
    expect(await getSendableGroups('u1', 'inst')).toHaveLength(3); // ya sincronizó
    expect(evolution.fetchGroups).toHaveBeenCalledTimes(2);
    expect(checkGroup('u1', '120363000000000001@g.us')).toBe('ok');
  });

  it('un error no se cachea', async () => {
    vi.mocked(evolution.fetchGroups).mockRejectedValueOnce(new Error('Connection Closed'));
    await expect(getSendableGroups('u1', 'inst')).rejects.toThrow();
    expect(await getSendableGroups('u1', 'inst')).toHaveLength(3);
  });

  it('caduca a los 10 minutos', async () => {
    vi.useFakeTimers();
    try {
      await getSendableGroups('u1', 'inst');
      vi.advanceTimersByTime(10 * 60_000 + 1);
      await getSendableGroups('u1', 'inst');
      expect(evolution.fetchGroups).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('checkGroup', () => {
  it('unknown sin lista cargada; ok / denied con ella (incluye grupos que ya no existen)', async () => {
    expect(checkGroup('u1', '120363000000000001@g.us')).toBe('unknown');
    await getSendableGroups('u1', 'inst');
    expect(checkGroup('u1', '120363000000000001@g.us')).toBe('ok');
    expect(checkGroup('u1', '120363000000000004@g.us')).toBe('denied'); // solo-admins y no eres admin
    expect(checkGroup('u1', '120363999999999999@g.us')).toBe('denied'); // ya no está en tu cuenta
    expect(checkGroup('otro', '120363000000000001@g.us')).toBe('unknown');
  });
});
