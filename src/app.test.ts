/**
 * Pruebas de la API completa con supertest. La base de datos y Evolution están simuladas
 * (un Map en memoria y vi.fn); lo demás es el código real: validación, límites, bloqueo,
 * bcrypt, JWT, CORS y helmet.
 */
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakeUser = {
  id: string;
  phone: string;
  instanceName: string;
  instanceId: string | null;
  instanceHash: string | null;
  passwordHash: string | null;
  timezone: string | null;
  theme: string | null;
  reset: { codeHash: string | null; expiresAt: Date | null; attempts: number };
};

const store = vi.hoisted(() => ({ users: new Map<string, unknown>() }));
const users = () => store.users as Map<string, FakeUser>;

vi.mock('./usersRepo.js', () => ({
  getByPhone: async (p: string) => users().get(p) ?? null,
  hasPassword: async (p: string) => !!users().get(p)?.passwordHash,
  setPassword: async (p: string, h: string) => {
    users().get(p)!.passwordHash = h;
  },
  upsertInstance: async () => {},
  saveResetCode: async (p: string, codeHash: string, expiresAt: Date) => {
    users().get(p)!.reset = { codeHash, expiresAt, attempts: 0 };
  },
  getResetState: async (p: string) => {
    const r = users().get(p)?.reset;
    return r ? { ...r } : null;
  },
  bumpResetAttempts: async (p: string) => {
    const u = users().get(p);
    if (!u?.reset.codeHash) return 0;
    return ++u.reset.attempts;
  },
  clearResetCode: async (p: string) => {
    users().get(p)!.reset = { codeHash: null, expiresAt: null, attempts: 0 };
  },
  deleteUser: async () => {},
  listAll: async () => [],
}));
vi.mock('./evolution.js', () => ({
  getConnectionState: vi.fn(),
  sendText: vi.fn(),
  createInstance: vi.fn(),
  deleteInstance: vi.fn(),
  logout: vi.fn(),
  findContacts: vi.fn(),
  fetchGroups: vi.fn(),
  getOwnerJid: vi.fn(),
}));
vi.mock('./repository.js', () => ({
  listSchedules: vi.fn(async () => []),
  createSchedule: vi.fn(async (_u: string, input: unknown) => ({ id: 'sched_1', ...(input as object) })),
  updateSchedule: vi.fn(async () => null),
  setEnabled: vi.fn(async () => null),
  deleteSchedule: vi.fn(),
  deleteAllForUser: vi.fn(),
}));

const PHONE = '51930299310';
const GOOD = 'mi-clave-2026';

// Las rutas guardan límites en memoria a nivel de módulo: se recargan en cada prueba.
let app: import('express').Express;
let evolution: typeof import('./evolution.js');
let repository: typeof import('./repository.js');
let signToken: typeof import('./auth.js').signToken;

async function load(corsOrigins: string[] = []) {
  vi.resetModules();
  const mod = await import('./app.js');
  evolution = await import('./evolution.js');
  repository = await import('./repository.js');
  ({ signToken } = await import('./auth.js'));
  app = mod.createApp(corsOrigins);
}

async function addUser(withPassword = true, phone = PHONE): Promise<FakeUser> {
  const u: FakeUser = {
    id: phone,
    phone,
    instanceName: `whatsapp-scheduler-${phone}`,
    instanceId: null,
    instanceHash: null,
    passwordHash: withPassword ? await bcrypt.hash(GOOD, 4) : null,
    timezone: null,
    theme: null,
    reset: { codeHash: null, expiresAt: null, attempts: 0 },
  };
  users().set(phone, u);
  return u;
}

beforeEach(async () => {
  vi.clearAllMocks(); // los contadores de llamadas no se arrastran entre pruebas
  users().clear();
  await load();
  vi.mocked(evolution.getConnectionState).mockResolvedValue('open');
  vi.mocked(evolution.sendText).mockResolvedValue(undefined);
});

const login = (password: string, number = '930299310', ip?: string) => {
  const r = request(app).post('/auth/login');
  if (ip) r.set('X-Forwarded-For', ip);
  return r.send({ number, password });
};

describe('login', () => {
  it('entra con la contraseña correcta', async () => {
    await addUser();
    const res = await login(GOOD);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ phone: PHONE, token: expect.any(String) });
  });

  it('responde igual si la cuenta no existe o la contraseña falla', async () => {
    await addUser();
    const wrong = await login('otra-clave-1');
    const unknown = await login('otra-clave-1', '911111111');
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
    expect(wrong.body.error).toBe('Número o contraseña incorrectos');
  });

  it('compara contra un hash falso si la cuenta no existe (mismo costo)', async () => {
    const spy = vi.spyOn(bcrypt, 'compare');
    await login('otra-clave-1', '911111111');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('rechaza entradas mal formadas con 400', async () => {
    expect((await login('')).status).toBe(400);
    expect((await login('x', '12')).status).toBe(400);
    expect((await request(app).post('/auth/login').send({ number: { $ne: 1 }, password: 'x' })).status).toBe(400);
  });

  it('bloquea la CUENTA tras 5 fallos y el bloqueo no depende de la IP', async () => {
    await addUser();
    for (let i = 1; i <= 4; i++) {
      expect((await login('mala-clave-1', '930299310', `10.0.0.${i}`)).status).toBe(401);
    }
    const fifth = await login('mala-clave-1', '930299310', '10.0.0.5');
    expect(fifth.status).toBe(429);
    expect(Number(fifth.headers['retry-after'])).toBe(15 * 60);

    // Ni la contraseña correcta, ni desde otra IP, entra durante el bloqueo.
    const correct = await login(GOOD, '930299310', '10.0.0.99');
    expect(correct.status).toBe(429);
  });

  it('también bloquea números que no existen (no se puede distinguir)', async () => {
    for (let i = 0; i < 4; i++) await login('x-clave-123', '922222222', `10.1.0.${i}`);
    const res = await login('x-clave-123', '922222222', '10.1.0.9');
    expect(res.status).toBe(429);
  });

  it('un acceso correcto reinicia la cuenta de fallos', async () => {
    await addUser();
    for (let i = 0; i < 4; i++) await login('mala-clave-1');
    expect((await login(GOOD)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login('mala-clave-1')).status).toBe(401);
  });

  it('el límite por IP también corta con Retry-After', async () => {
    for (let i = 0; i < 10; i++) await login('x-clave-123', `9${String(i).padStart(8, '0')}`);
    const res = await login('x-clave-123', '977777777');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });
});

describe('registro', () => {
  it('rechaza contraseñas cortas, comunes o demasiado largas', async () => {
    await addUser(false);
    const reg = (password: string) => request(app).post('/auth/register').send({ number: PHONE, password });
    expect((await reg('corta1')).body.error).toMatch(/al menos 8/);
    expect((await reg('password123')).body.error).toMatch(/común/);
    expect((await reg('ñ'.repeat(40))).body.error).toMatch(/larga/);
    expect(users().get(PHONE)!.passwordHash).toBeNull();
  });

  it('crea la cuenta si WhatsApp está vinculado', async () => {
    await addUser(false);
    const res = await request(app).post('/auth/register').send({ number: PHONE, password: GOOD });
    expect(res.status).toBe(200);
    expect(users().get(PHONE)!.passwordHash).toBeTruthy();
  });

  it('exige WhatsApp vinculado', async () => {
    await addUser(false);
    vi.mocked(evolution.getConnectionState).mockResolvedValue('close');
    const res = await request(app).post('/auth/register').send({ number: PHONE, password: GOOD });
    expect(res.status).toBe(403);
  });
});

describe('recuperar contraseña', () => {
  /** Pide el código y devuelve el que se «envió» por WhatsApp. */
  async function requestCode(): Promise<string> {
    const res = await request(app).post('/auth/forgot').send({ number: '930299310' });
    expect(res.status).toBe(200);
    const text = vi.mocked(evolution.sendText).mock.calls.at(-1)![2];
    return /\*(\d{6})\*/.exec(text)![1];
  }
  const reset = (code: string, password = 'clave-nueva-77', number = '930299310') =>
    request(app).post('/auth/reset').send({ number, code, password });

  it('envía el código al propio WhatsApp de la cuenta y no lo guarda en claro', async () => {
    const u = await addUser();
    const code = await requestCode();
    expect(evolution.sendText).toHaveBeenCalledWith(u.instanceName, PHONE, expect.stringContaining(code));
    expect(code).toMatch(/^\d{6}$/);
    expect(u.reset.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(u.reset)).not.toContain(code);
    expect(u.reset.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it('con el código correcto cambia la contraseña, abre sesión y levanta el bloqueo', async () => {
    await addUser();
    for (let i = 0; i < 5; i++) await login('mala-clave-1');
    expect((await login(GOOD)).status).toBe(429);

    const res = await reset(await requestCode());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ phone: PHONE, token: expect.any(String) });

    expect((await login('clave-nueva-77')).status).toBe(200);
    expect((await login(GOOD)).status).toBe(401);
  });

  it('el código sirve una sola vez', async () => {
    await addUser();
    const code = await requestCode();
    expect((await reset(code)).status).toBe(200);
    expect((await reset(code, 'otra-clave-88')).status).toBe(400);
  });

  it('un código incorrecto da un error genérico', async () => {
    await addUser();
    const code = await requestCode();
    const wrong = code === '000000' ? '000001' : '000000';
    const res = await reset(wrong);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Código incorrecto o vencido');
  });

  it('a los 5 intentos fallidos el código se invalida, aunque luego llegue el correcto', async () => {
    await addUser();
    const code = await requestCode();
    const wrong = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) expect((await reset(wrong)).status).toBe(400);
    expect((await reset(code)).status).toBe(400);
  });

  it('peticiones en paralelo no dan más de 5 intentos', async () => {
    const u = await addUser();
    const code = await requestCode();
    const wrong = code === '000000' ? '000001' : '000000';
    await Promise.all(Array.from({ length: 8 }, () => reset(wrong)));
    expect(u.reset.codeHash).toBeNull(); // invalidado
    expect((await reset(code)).status).toBe(400);
  });

  it('un código vencido no sirve', async () => {
    const u = await addUser();
    const code = await requestCode();
    u.reset.expiresAt = new Date(Date.now() - 1000);
    expect((await reset(code)).status).toBe(400);
  });

  it('rechaza contraseñas débiles y códigos mal formados antes de gastar intentos', async () => {
    const u = await addUser();
    const code = await requestCode();
    expect((await reset(code, 'password123')).body.error).toMatch(/común/);
    expect((await reset('12345')).body.error).toMatch(/6 dígitos/);
    expect(u.reset.attempts).toBe(0);
    expect((await reset(code)).status).toBe(200);
  });

  it('solo un código por minuto por número', async () => {
    await addUser();
    await requestCode();
    const again = await request(app).post('/auth/forgot').send({ number: '930299310' });
    expect(again.status).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    expect(evolution.sendText).toHaveBeenCalledTimes(1);
  });

  it('no envía nada si el número no tiene cuenta, y responde igual', async () => {
    const res = await request(app).post('/auth/forgot').send({ number: '911111111' });
    expect(res.status).toBe(200);
    expect(evolution.sendText).not.toHaveBeenCalled();
    expect((await reset('123456', 'clave-nueva-77', '911111111')).status).toBe(400);
  });

  it('avisa si el WhatsApp de la cuenta está desconectado', async () => {
    await addUser();
    vi.mocked(evolution.getConnectionState).mockResolvedValue('close');
    const res = await request(app).post('/auth/forgot').send({ number: '930299310' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/no está conectado/);
    expect(evolution.sendText).not.toHaveBeenCalled();
  });

  it('si el envío falla responde 502 y no guarda ningún código', async () => {
    const u = await addUser();
    vi.mocked(evolution.sendText).mockRejectedValue(new Error('Evolution caído'));
    const res = await request(app).post('/auth/forgot').send({ number: '930299310' });
    expect(res.status).toBe(502);
    expect(res.body.error).not.toMatch(/Evolution/);
    expect(u.reset.codeHash).toBeNull();
  });

  it('el límite por IP corta los pedidos de código repetidos', async () => {
    for (let i = 0; i < 5; i++) await request(app).post('/auth/forgot').send({ number: `91111111${i}` });
    const res = await request(app).post('/auth/forgot').send({ number: '911111119' });
    expect(res.status).toBe(429);
  });
});

describe('/auth/state', () => {
  it('no gasta el cupo de connect: el polling no impide crear instancias', async () => {
    vi.mocked(evolution.getConnectionState).mockResolvedValue('close');
    for (let i = 0; i < 40; i++) {
      expect((await request(app).get('/auth/state').query({ number: '930299310' })).status).toBe(200);
    }
    vi.mocked(evolution.createInstance).mockResolvedValue({ state: 'connecting', pairingCode: 'ABCD-1234' } as never);
    expect((await request(app).post('/auth/connect').send({ number: '930299310' })).status).toBe(200);
  });

  it('valida el número', async () => {
    expect((await request(app).get('/auth/state').query({ number: 'abc' })).status).toBe(400);
    expect((await request(app).get('/auth/state')).status).toBe(400);
  });
});

describe('recordatorios', () => {
  const body = {
    title: 'Tomar agua',
    message: 'Hora de tomar agua',
    contactNumber: '999111222',
    scheduleDate: '2026-12-25T15:00:00.000Z',
    times: [{ hour: 9, minute: 30 }],
  };
  const auth = () => ({ Authorization: `Bearer ${signToken(PHONE)}` });
  const post = (b: object) => request(app).post('/schedules').set(auth()).send(b);

  it('exige sesión', async () => {
    expect((await request(app).get('/schedules')).status).toBe(401);
    expect((await request(app).post('/schedules').send(body)).status).toBe(401);
    expect((await request(app).get('/whatsapp/status')).status).toBe(401);
  });

  it('guarda un intento de inyección SQL como texto, sin tocar nada', async () => {
    const payload = "'; DROP TABLE schedules;--";
    const res = await post({ ...body, title: payload, message: payload });
    expect(res.status).toBe(201);
    const [owner, input] = vi.mocked(repository.createSchedule).mock.calls[0];
    expect(owner).toBe(PHONE);
    expect(input.title).toBe(payload);
    expect(input.message).toBe(payload);
  });

  it('normaliza el número del contacto y fija el dueño desde el token', async () => {
    await post({ ...body, userId: 'otra-persona' });
    const [owner, input] = vi.mocked(repository.createSchedule).mock.calls[0];
    expect(owner).toBe(PHONE);
    expect(input.contactNumber).toBe('51999111222');
    expect(input).not.toHaveProperty('userId');
  });

  it('rechaza datos inválidos con 400 y un mensaje claro', async () => {
    const bad = async (patch: object) => (await post({ ...body, ...patch })).status;
    expect(await bad({ title: 'x'.repeat(101) })).toBe(400);
    expect(await bad({ message: 'x'.repeat(1001) })).toBe(400);
    expect(await bad({ times: [{ hour: 24, minute: 0 }] })).toBe(400);
    expect(await bad({ times: [] })).toBe(400);
    expect(await bad({ repeatType: 'custom' })).toBe(400);
    expect(await bad({ messageVariants: Array(11).fill('a') })).toBe(400);
    expect(await bad({ title: { $gt: '' } })).toBe(400);
    expect(repository.createSchedule).not.toHaveBeenCalled();
  });

  it('PATCH enabled exige un booleano', async () => {
    const res = await request(app).patch('/schedules/abc/enabled').set(auth()).send({ enabled: 'si' });
    expect(res.status).toBe(400);
  });

  it('limita las escrituras por usuario (30 por minuto)', async () => {
    for (let i = 0; i < 30; i++) expect((await post(body)).status).toBe(201);
    const res = await post(body);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    // Las lecturas tienen su propio cupo, y otro usuario no se ve afectado.
    expect((await request(app).get('/schedules').set(auth())).status).toBe(200);
    const other = { Authorization: `Bearer ${signToken('51911111111')}` };
    expect((await request(app).post('/schedules').set(other).send(body)).status).toBe(201);
  });

  it('limita todas las peticiones por usuario (120 por minuto)', async () => {
    for (let i = 0; i < 120; i++) await request(app).get('/schedules').set(auth());
    expect((await request(app).get('/schedules').set(auth())).status).toBe(429);
  });

  it('limita la reconexión de WhatsApp', async () => {
    await addUser();
    vi.mocked(evolution.getConnectionState).mockResolvedValue('open');
    for (let i = 0; i < 6; i++) expect((await request(app).post('/whatsapp/reconnect').set(auth())).status).toBe(200);
    expect((await request(app).post('/whatsapp/reconnect').set(auth())).status).toBe(429);
  });
});

describe('cabeceras y CORS', () => {
  it('helmet: nosniff, sin X-Powered-By', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('con CORS_ORIGINS solo responde a los orígenes listados y expone Retry-After', async () => {
    await load(['https://mi-web.vercel.app']);
    const ok = await request(app).get('/health').set('Origin', 'https://mi-web.vercel.app');
    expect(ok.headers['access-control-allow-origin']).toBe('https://mi-web.vercel.app');

    const bad = await request(app).get('/health').set('Origin', 'https://sitio-malo.com');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();

    const pre = await request(app)
      .options('/auth/login')
      .set('Origin', 'https://mi-web.vercel.app')
      .set('Access-Control-Request-Method', 'POST');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('https://mi-web.vercel.app');

    const exposed = await request(app).get('/health').set('Origin', 'https://mi-web.vercel.app');
    expect(exposed.headers['access-control-expose-headers']).toContain('Retry-After');
  });

  it('la app móvil (sin Origin) sigue funcionando con CORS restringido', async () => {
    await load(['https://mi-web.vercel.app']);
    expect((await request(app).get('/health')).status).toBe(200);
  });

  it('sin CORS_ORIGINS acepta cualquier origen (compatible con lo anterior)', async () => {
    const res = await request(app).get('/health').set('Origin', 'https://cualquiera.com');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });
});

describe('errores', () => {
  it('JSON mal formado da 400, no 500', async () => {
    const res = await request(app).post('/auth/login').set('Content-Type', 'application/json').send('{"number": ');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('JSON inválido');
  });

  it('un cuerpo enorme da 413', async () => {
    const res = await request(app).post('/auth/login').send({ number: '930299310', password: 'x'.repeat(20_000) });
    expect(res.status).toBe(413);
  });
});

describe('varios destinatarios y grupos', () => {
  const GROUP_OK = '120363000000000001@g.us';
  const GROUP_ADMIN_ONLY = '120363000000000002@g.us';
  const ME = '51930299310@s.whatsapp.net';
  const body = {
    title: 'Aviso',
    message: 'Hola {nombre}, reunión mañana',
    scheduleDate: '2026-12-25T15:00:00.000Z',
    times: [{ hour: 9, minute: 30 }],
  };
  const auth = () => ({ Authorization: `Bearer ${signToken(PHONE)}` });
  const post = (b: object) => request(app).post('/schedules').set(auth()).send({ ...body, ...b });
  const rec = (over: object = {}) => ({ type: 'contact', id: '999111222', name: 'Ana Pérez', personalize: true, ...over });

  beforeEach(async () => {
    await addUser();
    vi.mocked(evolution.getOwnerJid).mockResolvedValue(ME);
    vi.mocked(evolution.fetchGroups).mockResolvedValue([
      { id: GROUP_OK, subject: 'Familia', size: 12, announce: false, participants: [] },
      { id: GROUP_ADMIN_ONLY, subject: 'Avisos', size: 900, announce: true, participants: [{ id: 'x@lid', phoneNumber: '51911111111@s.whatsapp.net', admin: 'admin' }] },
    ]);
  });

  it('acepta personas y grupos; el primero pasa a ser contactNumber/contactName; normaliza el número', async () => {
    const res = await post({ recipients: [rec(), { type: 'group', id: GROUP_OK, name: 'Familia', personalize: false }] });
    expect(res.status).toBe(201);
    const [, input] = vi.mocked(repository.createSchedule).mock.calls[0];
    expect(input.contactNumber).toBe('51999111222');
    expect(input.contactName).toBe('Ana Pérez');
    expect(input.recipients).toEqual([
      { type: 'contact', id: '51999111222', name: 'Ana Pérez', personalize: true },
      { type: 'group', id: GROUP_OK, name: 'Familia', personalize: false },
    ]);
  });

  it('máximo 5 destinatarios, sin repetidos y al menos uno', async () => {
    const many = Array.from({ length: 6 }, (_, i) => rec({ id: `99911122${i}` }));
    expect((await post({ recipients: many })).body.error).toMatch(/Máximo 5/);
    expect((await post({ recipients: many.slice(0, 5) })).status).toBe(201);
    expect((await post({ recipients: [rec(), rec({ id: '51999111222' })] })).body.error).toMatch(/repetidos/);
    expect((await post({ recipients: [] })).body.error).toMatch(/al menos un destinatario/);
    expect((await post({})).body.error).toMatch(/al menos un destinatario/);
  });

  it('rechaza ids inválidos (número corto, grupo mal formado, tipo desconocido)', async () => {
    expect((await post({ recipients: [rec({ id: '123' })] })).body.error).toBe('Número inválido');
    expect((await post({ recipients: [rec({ type: 'group', id: '51999111222' })] })).body.error).toBe('Grupo inválido');
    expect((await post({ recipients: [rec({ type: 'group', id: "1'; DROP TABLE x;--@g.us" })] })).status).toBe(400);
    expect((await post({ recipients: [rec({ type: 'canal' })] })).status).toBe(400);
  });

  it('GET /schedules/limits informa el máximo configurado (la web lo usa para su selector)', async () => {
    expect((await request(app).get('/schedules/limits')).status).toBe(401);
    const res = await request(app).get('/schedules/limits').set(auth());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ maxRecipients: 5 });
  });

  it('la app antigua (solo contactNumber) sigue funcionando y no manda recipients', async () => {
    const res = await post({ contactNumber: '999111222', contactName: 'Mamá' });
    expect(res.status).toBe(201);
    const [, input] = vi.mocked(repository.createSchedule).mock.calls[0];
    expect(input.contactNumber).toBe('51999111222');
    expect(input.contactName).toBe('Mamá');
    expect(input.recipients).toBeUndefined();
  });

  describe('GET /whatsapp/groups', () => {
    const get = (q = '') => request(app).get(`/whatsapp/groups${q}`).set(auth());

    it('exige sesión', async () => {
      expect((await request(app).get('/whatsapp/groups')).status).toBe(401);
    });

    it('devuelve solo los grupos donde puedes escribir', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.groups).toEqual([{ id: GROUP_OK, name: 'Familia', size: 12 }]);
    });

    it('usa la caché y «refresh=1» la renueva', async () => {
      await get();
      await get();
      expect(evolution.fetchGroups).toHaveBeenCalledTimes(1);
      await get('?refresh=1');
      expect(evolution.fetchGroups).toHaveBeenCalledTimes(2);
    });

    it('409 si WhatsApp está desconectado y 503 si Evolution aún sincroniza', async () => {
      vi.mocked(evolution.getConnectionState).mockResolvedValueOnce('close');
      const closed = await get();
      expect(closed.status).toBe(409);
      expect(closed.body.groups).toEqual([]);

      vi.mocked(evolution.fetchGroups).mockRejectedValueOnce(new Error('Connection Closed'));
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const syncing = await get();
      err.mockRestore();
      expect(syncing.status).toBe(503);
      expect(syncing.body.error).not.toMatch(/Connection Closed/);
    });
  });

  describe('grupos donde no puedes escribir', () => {
    const adminOnly = { type: 'group', id: GROUP_ADMIN_ONLY, name: 'Avisos', personalize: false };

    it('se rechazan si la lista ya se cargó (el usuario la pidió para elegir)', async () => {
      await request(app).get('/whatsapp/groups').set(auth());
      const res = await post({ recipients: [rec(), adminOnly] });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('No puedes enviar mensajes al grupo «Avisos»');
      expect(repository.createSchedule).not.toHaveBeenCalled();
    });

    it('también un grupo del que ya saliste', async () => {
      await request(app).get('/whatsapp/groups').set(auth());
      const gone = { type: 'group', id: '120363999999999999@g.us', name: 'Viejo', personalize: false };
      expect((await post({ recipients: [gone] })).status).toBe(400);
    });

    it('un grupo permitido pasa', async () => {
      await request(app).get('/whatsapp/groups').set(auth());
      expect((await post({ recipients: [{ type: 'group', id: GROUP_OK, name: 'Familia', personalize: false }] })).status).toBe(201);
    });

    it('sin la lista cargada no bloquea (no espera 10 s en cada guardado)', async () => {
      expect((await post({ recipients: [adminOnly] })).status).toBe(201);
      expect(evolution.fetchGroups).not.toHaveBeenCalled();
    });
  });
});

