/**
 * Rutas de autenticación. Identidad = número de WhatsApp.
 *
 * Flujo de registro (primera vez):
 *   1. POST /auth/connect { number }      -> crea instancia, devuelve pairing code
 *   2. (usuario vincula en WhatsApp; la app hace polling)
 *   3. GET  /auth/state?number=...        -> { state, registered }
 *   4. POST /auth/register { number, password }  (solo si state=open)  -> { token }
 *
 * Flujo de login (siguientes veces):
 *   POST /auth/login { number, password } -> { token }
 *
 * Recuperar contraseña (el código llega al propio WhatsApp de la cuenta):
 *   1. POST /auth/forgot { number }                    -> { ok }
 *   2. POST /auth/reset  { number, code, password }    -> { token }
 */
import { Router, type Response } from 'express';
import * as evolution from '../evolution.js';
import * as users from '../usersRepo.js';
import { hashPassword, verifyPassword, signToken, DUMMY_HASH } from '../auth.js';
import { instanceNameFor } from '../config.js';
import {
  authLimiter,
  connectLimiter,
  forgotLimiter,
  stateLimiter,
} from '../middleware/rateLimit.js';
import { loginLockout, resetCooldown, resetHourly } from '../security/lockout.js';
import {
  generateResetCode,
  hashResetCode,
  resetCodeMatches,
  RESET_MAX_ATTEMPTS,
  RESET_TTL_MS,
} from '../security/resetCode.js';
import {
  loginSchema,
  numberOnlySchema,
  parse,
  registerSchema,
  resetSchema,
} from '../validation.js';

export const authRouter = Router();

/** 429 con `Retry-After`, para que la web muestre cuánto esperar. */
function tooManyRequests(res: Response, seconds: number) {
  res.set('Retry-After', String(Math.max(1, Math.ceil(seconds))));
  return res.status(429).json({ error: 'Demasiados intentos, intenta más tarde' });
}

/** Paso 1: crear instancia del usuario y devolver el pairing code. */
authRouter.post('/connect', connectLimiter, async (req, res) => {
  const p = parse(numberOnlySchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const phone = p.data.number;
  const instanceName = instanceNameFor(phone);
  const result = await evolution.createInstance(instanceName, phone);

  await users
    .upsertInstance({
      phone,
      instanceName,
      instanceId: result.instanceId ?? null,
      instanceHash: result.instanceHash ?? null,
    })
    .catch(() => {});

  res.json({
    pairingCode: result.pairingCode ?? null,
    state: result.state,
  });
});

/**
 * Cancelar la vinculación en curso: borra la instancia temporal en Evolution
 * para que Baileys DEJE de reintentar conectarse de inmediato (en vez de
 * esperar a DEL_TEMP_INSTANCES en el próximo restart).
 *
 * Sin auth a propósito: un usuario nuevo aún no tiene token cuando cancela.
 * Solo borramos si la instancia NO está 'open' (no tumbamos una sesión activa).
 */
authRouter.post('/cancel', connectLimiter, async (req, res) => {
  const p = parse(numberOnlySchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const instanceName = instanceNameFor(p.data.number);
  const state = await evolution.getConnectionState(instanceName);
  if (state !== 'open') {
    await evolution.deleteInstance(instanceName).catch(() => {});
  }
  res.json({ ok: true });
});

/**
 * Estado de vinculación + si el usuario ya tiene contraseña (registrado).
 * La web lo necesita para decidir entre «iniciar sesión» y «crear cuenta»; el cupo propio
 * (stateLimiter) frena la enumeración de números sin cortar el polling de la vinculación.
 */
authRouter.get('/state', stateLimiter, async (req, res) => {
  const p = parse(numberOnlySchema, { number: req.query?.number });
  if (!p.ok) return res.status(400).json({ error: p.error });
  const phone = p.data.number;
  const state = await evolution.getConnectionState(instanceNameFor(phone));
  const registered = await users.hasPassword(phone).catch(() => false);
  res.json({ state, registered });
});

/** Paso final del registro: fija la contraseña. Requiere instancia 'open'. */
authRouter.post('/register', authLimiter, async (req, res) => {
  const p = parse(registerSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const { number: phone, password } = p.data;

  const user = await users.getByPhone(phone);
  if (!user) {
    return res.status(400).json({ error: 'Primero vincula tu WhatsApp' });
  }
  if (user.passwordHash) {
    return res.status(409).json({ error: 'Este número ya está registrado. Inicia sesión.' });
  }

  // Verificamos que la instancia esté realmente conectada antes de registrar:
  // así solo el dueño del WhatsApp puede crear la cuenta.
  const state = await evolution.getConnectionState(user.instanceName);
  if (state !== 'open') {
    return res.status(403).json({ error: 'WhatsApp aún no está vinculado' });
  }

  await users.setPassword(phone, await hashPassword(password));
  res.json({ token: signToken(phone), phone });
});

/**
 * Login con número + contraseña.
 *  - Mismo mensaje y mismo tiempo de respuesta si la cuenta no existe o la contraseña falla.
 *  - Tras 5 fallos seguidos la CUENTA se bloquea (espera creciente), venga de la IP que venga.
 */
authRouter.post('/login', authLimiter, async (req, res) => {
  const p = parse(loginSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const { number: phone, password } = p.data;

  // Se mira el bloqueo ANTES de comparar: durante el bloqueo ni la contraseña correcta entra.
  const wait = loginLockout.retryAfter(phone);
  if (wait > 0) return tooManyRequests(res, wait);

  const user = await users.getByPhone(phone);
  const matches = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user?.passwordHash || !matches) {
    const locked = loginLockout.fail(phone);
    if (locked > 0) return tooManyRequests(res, locked);
    return res.status(401).json({ error: 'Número o contraseña incorrectos' });
  }

  loginLockout.reset(phone);
  res.json({ token: signToken(phone), phone });
});

const RESET_TEXT = (code: string) =>
  `Tu código para restablecer tu contraseña de Recordatorios es *${code}*. ` +
  `Caduca en ${RESET_TTL_MS / 60_000} minutos. Si no lo pediste tú, ignora este mensaje.`;

/**
 * Recuperar contraseña, paso 1: envía un código de 6 dígitos al PROPIO WhatsApp de la
 * cuenta, por su instancia vinculada. Recibirlo prueba que controla el número.
 *
 * Si el número no tiene cuenta responde igual que si todo fue bien (no revela nada);
 * si la cuenta existe pero su WhatsApp está desconectado no hay cómo enviarlo y se avisa.
 */
authRouter.post('/forgot', forgotLimiter, async (req, res) => {
  const p = parse(numberOnlySchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const phone = p.data.number;

  const user = await users.getByPhone(phone);
  if (!user?.passwordHash) return res.json({ ok: true });

  const wait = Math.max(resetCooldown.retryAfter(phone), resetHourly.retryAfter(phone));
  if (wait > 0) return tooManyRequests(res, wait);

  const state = await evolution.getConnectionState(user.instanceName);
  if (state !== 'open') {
    return res.status(409).json({
      error: 'Tu WhatsApp no está conectado, por lo que no podemos enviarte el código.',
    });
  }

  const code = generateResetCode();
  try {
    await evolution.sendText(user.instanceName, phone, RESET_TEXT(code));
  } catch (err) {
    console.error('[auth/forgot] no se pudo enviar el código:', (err as Error).message);
    return res.status(502).json({ error: 'No se pudo enviar el código. Inténtalo de nuevo.' });
  }

  await users.saveResetCode(phone, hashResetCode(phone, code), new Date(Date.now() + RESET_TTL_MS));
  resetCooldown.record(phone);
  resetHourly.record(phone);
  res.json({ ok: true });
});

/**
 * Recuperar contraseña, paso 2: con el código correcto fija la contraseña nueva, levanta el
 * bloqueo por intentos y abre sesión. Cada código admite 5 intentos y dura 10 minutos.
 */
authRouter.post('/reset', authLimiter, async (req, res) => {
  const p = parse(resetSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const { number: phone, code, password } = p.data;
  const invalid = () => res.status(400).json({ error: 'Código incorrecto o vencido' });

  const user = await users.getByPhone(phone);
  const state = user?.passwordHash ? await users.getResetState(phone) : null;
  if (!state?.codeHash || !state.expiresAt || state.expiresAt.getTime() < Date.now()) {
    return invalid();
  }

  // El intento se cuenta ANTES de comparar y de forma atómica en la base: así, aunque lleguen
  // muchas peticiones a la vez, solo se evalúan 5 como máximo.
  const attempt = await users.bumpResetAttempts(phone);
  if (attempt === 0 || attempt > RESET_MAX_ATTEMPTS) {
    await users.clearResetCode(phone);
    return invalid();
  }
  if (!resetCodeMatches(phone, code, state.codeHash)) {
    if (attempt >= RESET_MAX_ATTEMPTS) await users.clearResetCode(phone);
    return invalid();
  }

  await users.setPassword(phone, await hashPassword(password));
  await users.clearResetCode(phone);
  loginLockout.reset(phone);
  res.json({ token: signToken(phone), phone });
});
