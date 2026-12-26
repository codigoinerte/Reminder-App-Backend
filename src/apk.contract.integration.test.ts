/**
 * Contrato con el APK publicado (app/src/api/client.ts). El APK no se actualiza a la par del
 * servidor, así que estas pruebas fijan lo que envía y lo que espera recibir: si una falla,
 * el cambio rompe teléfonos ya instalados. API y Postgres reales; solo Evolution es simulada.
 */
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./evolution.js', async (orig) => ({
  ...(await orig<typeof import('./evolution.js')>()),
  getConnectionState: vi.fn(async () => 'open'),
  createInstance: vi.fn(async () => ({ pairingCode: 'ABCD1234', state: 'connecting' })),
  deleteInstance: vi.fn(async () => {}),
  logout: vi.fn(async () => {}),
  sendText: vi.fn(async () => {}),
  findContacts: vi.fn(async () => [{ number: '51999111222', name: 'Ana' }]),
}));

import { createApp } from './app.js';
import { signToken } from './auth.js';
import { sql } from './db/client.js';
import * as evolution from './evolution.js';
import { aiOff, aiOn } from './test/ai.js';

const enabled = !!process.env.TEST_DATABASE_URL;
const PHONE = '51900000077';
const PASSWORD = 'clave-del-apk-26';
const GROUP = '120363000000000001@g.us';

/** Cuerpo EXACTO que arma el APK al guardar: sin `recipients`, que no conoce. */
const apkInput = (over: object = {}) => ({
  title: 'Pagar luz',
  message: 'Recuerda pagar',
  contactName: 'Ana',
  contactNumber: '51999111222',
  scheduleDate: '2027-01-15T15:00:00.000Z',
  repeatType: 'daily',
  enabled: true,
  weekDays: [],
  sameMessage: true,
  times: [{ hour: 15, minute: 0, message: null }],
  messageVariants: [],
  ...over,
});

const scheduleShape = {
  id: expect.any(String),
  title: expect.any(String),
  message: expect.any(String),
  contactName: expect.any(String),
  contactNumber: expect.stringMatching(/^\d+$/),
  scheduleDate: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
  repeatType: expect.any(String),
  weekDays: expect.any(Array),
  sameMessage: expect.any(Boolean),
  times: expect.any(Array),
  enabled: expect.any(Boolean),
  messageVariants: expect.any(Array),
  lastSentAt: null,
  status: expect.any(String),
  createdAt: expect.any(String),
};

describe.skipIf(!enabled).each([
  ['IA apagada', aiOff],
  ['IA encendida', aiOn],
])('contrato con el APK (%s)', (_name, ai) => {
  let app: import('express').Express;
  const auth = () => ({ Authorization: `Bearer ${signToken(PHONE)}` });

  beforeEach(async () => {
    vi.clearAllMocks();
    ai();
    app = createApp([]);
    await sql`DELETE FROM schedules WHERE user_id = ${PHONE}`;
    await sql`DELETE FROM users WHERE id = ${PHONE}`;
    await sql`INSERT INTO users (id, phone, instance_name, password_hash)
              VALUES (${PHONE}, ${PHONE}, ${'whatsapp-scheduler-' + PHONE}, ${await bcrypt.hash(PASSWORD, 4)})`;
  });
  afterAll(async () => {
    await sql`DELETE FROM schedules WHERE user_id = ${PHONE}`;
    await sql`DELETE FROM users WHERE id = ${PHONE}`;
    aiOff();
  });

  it('entrar: { token, phone }, y error 401 con texto', async () => {
    const ok = await request(app).post('/auth/login').send({ number: PHONE, password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ token: expect.any(String), phone: PHONE });
    const bad = await request(app).post('/auth/login').send({ number: PHONE, password: 'otra-clave' });
    expect(bad.status).toBe(401);
    expect(bad.body.error).toEqual(expect.any(String));
  });

  it('estado de la vinculación: { state, registered }', async () => {
    const res = await request(app).get(`/auth/state?number=${PHONE}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'open', registered: true });
  });

  it('crear, listar, editar, pausar y borrar', async () => {
    const created = await request(app).post('/schedules').set(auth()).send(apkInput());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject(scheduleShape);
    expect(created.body.times[0]).toMatchObject({ id: expect.any(String), sortOrder: 0, hour: 15, minute: 0, message: null });

    const list = await request(app).get('/schedules').set(auth());
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject(scheduleShape);

    const id = created.body.id;
    const edited = await request(app).put(`/schedules/${id}`).set(auth()).send(apkInput({ title: 'Pagar agua' }));
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ ...scheduleShape, title: 'Pagar agua' });

    const paused = await request(app).patch(`/schedules/${id}/enabled`).set(auth()).send({ enabled: false });
    expect(paused.status).toBe(200);
    expect(paused.body.enabled).toBe(false);

    const gone = await request(app).delete(`/schedules/${id}`).set(auth());
    expect(gone.status).toBe(204);
    expect(gone.text).toBe('');
  });

  it('editar desde el APK conserva los grupos y personas añadidos en la web', async () => {
    const recipients = [
      { type: 'contact', id: '51999111222', name: 'Ana', personalize: true },
      { type: 'group', id: GROUP, name: 'Familia', personalize: false },
    ];
    const web = await request(app).post('/schedules').set(auth()).send(apkInput({ recipients }));
    expect(web.status).toBe(201);
    const res = await request(app).put(`/schedules/${web.body.id}`).set(auth()).send(apkInput({ title: 'Otro' }));
    expect(res.status).toBe(200);
    expect(res.body.recipients.map((r: { id: string }) => r.id)).toEqual(['51999111222', GROUP]);
  });

  it('WhatsApp: estado, contactos, reconectar (sin cuerpo), cerrar sesión y borrar cuenta', async () => {
    const status = await request(app).get('/whatsapp/status').set(auth());
    expect(status.body).toEqual({ instanceName: `whatsapp-scheduler-${PHONE}`, phone: PHONE, state: 'open' });

    const contacts = await request(app).get('/whatsapp/contacts').set(auth());
    expect(contacts.body).toEqual({ contacts: [{ number: '51999111222', name: 'Ana' }] });

    vi.mocked(evolution.getConnectionState).mockResolvedValueOnce('close');
    const rec = await request(app).post('/whatsapp/reconnect').set(auth());
    expect(rec.status).toBe(200);
    expect(rec.body).toEqual({ pairingCode: 'ABCD1234', state: 'connecting' });

    expect((await request(app).delete('/whatsapp/logout').set(auth())).status).toBe(204);
    expect((await request(app).delete('/whatsapp/account').set(auth())).status).toBe(204);
    expect(await sql`SELECT 1 FROM users WHERE id = ${PHONE}`).toHaveLength(0);
  });

  it('sin sesión responde 401 (el APK vuelve al login)', async () => {
    expect((await request(app).get('/schedules')).status).toBe(401);
    expect((await request(app).get('/whatsapp/status').set({ Authorization: 'Bearer x' })).status).toBe(401);
  });
});

afterAll(() => sql.end({ timeout: 2 }));
