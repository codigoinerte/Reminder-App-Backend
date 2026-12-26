/** Panel del asistente IA. Cada usuario solo ve y cambia lo suyo; la API key nunca se devuelve. */
import { Router, type Response } from 'express';
import { z } from 'zod';
import * as repo from '../ai/aiRepo.js';
import { AI_ERROR_TEXT, AiError, listModels, MODEL_RE, PROVIDERS, testConnection, type ProviderId } from '../ai/providers.js';
import { syncWebhook } from '../ai/webhook.js';
import { requireAuth, type AuthedRequest } from '../auth.js';
import { aiLimiter, aiProviderLimiter } from '../middleware/rateLimit.js';
import * as users from '../usersRepo.js';
import { parse } from '../validation.js';

/** Al cambiar lo que se acepta al encender la IA, subir esta versión (y el texto en la web). */
export const AI_CONSENT_VERSION = '2026-12-26';

export const aiRouter = Router();
aiRouter.use(requireAuth, aiLimiter);

const preferencesSchema = z.strictObject({
  instructions: z.string('Instrucciones inválidas').max(2000, 'Las instrucciones admiten hasta 2000 caracteres'),
  hourlyLimit: z.int('Límite inválido').min(1, 'El límite por hora va de 1 a 60').max(60, 'El límite por hora va de 1 a 60'),
  dailyLimit: z.int('Límite inválido').min(1, 'El límite diario va de 1 a 500').max(500, 'El límite diario va de 1 a 500'),
});
const providerSchema = z.strictObject({
  apiKey: z
    .string('API key inválida')
    .trim()
    .regex(/^[\x21-\x7e]{16,400}$/, 'API key inválida')
    .optional(),
  model: z.string('Escribe un modelo').trim().regex(MODEL_RE, 'Nombre de modelo inválido'),
});
const enabledSchema = z.strictObject({
  enabled: z.boolean('Valor inválido'),
  consentVersion: z.string().max(40).optional(),
});
const activeSchema = z.strictObject({ provider: z.enum(PROVIDERS, 'Proveedor inválido') });

const providerOf = (req: AuthedRequest): ProviderId | null =>
  PROVIDERS.find((p) => p === req.params.provider) ?? null;
const badProvider = (res: Response) => res.status(404).json({ error: 'Proveedor desconocido' });

async function state(userId: string) {
  const [s, providers, usage] = await Promise.all([
    repo.getSettings(userId),
    repo.listProviders(userId),
    repo.getUsage(userId, new Date()),
  ]);
  return {
    enabled: s.enabled,
    provider: s.provider,
    instructions: s.instructions,
    hourlyLimit: s.hourlyLimit,
    dailyLimit: s.dailyLimit,
    webhookOk: s.webhookOk,
    consentRequired: s.consentVersion !== AI_CONSENT_VERSION,
    consentVersion: AI_CONSENT_VERSION,
    providers,
    usage,
  };
}

aiRouter.get('/settings', async (req: AuthedRequest, res) => {
  res.json(await state(req.userPhone!));
});

aiRouter.put('/settings', async (req: AuthedRequest, res) => {
  const p = parse(preferencesSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  await repo.savePreferences(req.userPhone!, p.data);
  res.json(await state(req.userPhone!));
});

aiRouter.put('/active', async (req: AuthedRequest, res) => {
  const p = parse(activeSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  if (!(await repo.setActiveProvider(req.userPhone!, p.data.provider))) {
    return res.status(409).json({ error: 'Primero guarda la API key de ese proveedor' });
  }
  res.json(await state(req.userPhone!));
});

aiRouter.put('/enabled', async (req: AuthedRequest, res) => {
  const p = parse(enabledSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const userId = req.userPhone!;
  const user = await users.getByPhone(userId);
  if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

  if (p.data.enabled) {
    const s = await repo.getSettings(userId);
    if (s.consentVersion !== AI_CONSENT_VERSION && p.data.consentVersion !== AI_CONSENT_VERSION) {
      return res.status(409).json({ error: 'Debes aceptar las condiciones del asistente IA' });
    }
    if (!s.provider) return res.status(409).json({ error: 'Primero configura un proveedor' });
    await repo.enable(userId, AI_CONSENT_VERSION);
  } else {
    await repo.disable(userId);
  }
  await syncWebhook(userId, user.instanceName, p.data.enabled);
  res.json(await state(userId));
});

aiRouter.put('/providers/:provider', async (req: AuthedRequest, res) => {
  const provider = providerOf(req);
  if (!provider) return badProvider(res);
  const p = parse(providerSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  if (p.data.apiKey) {
    await repo.saveProvider(req.userPhone!, provider, p.data.apiKey, p.data.model);
  } else if (!(await repo.updateModel(req.userPhone!, provider, p.data.model))) {
    return res.status(400).json({ error: 'Falta la API key' });
  }
  res.json(await state(req.userPhone!));
});

aiRouter.delete('/providers/:provider', async (req: AuthedRequest, res) => {
  const provider = providerOf(req);
  if (!provider) return badProvider(res);
  await repo.deleteProvider(req.userPhone!, provider);
  res.json(await state(req.userPhone!));
});

/** Ejecuta algo con la clave guardada y traduce el fallo a un texto propio. */
async function withKey(
  req: AuthedRequest,
  res: Response,
  fn: (provider: ProviderId, c: { apiKey: string; model: string }) => Promise<unknown>
) {
  const provider = providerOf(req);
  if (!provider) return badProvider(res);
  const credentials = await repo.getCredentials(req.userPhone!, provider);
  if (!credentials) return res.status(409).json({ error: 'Primero guarda la API key de ese proveedor' });
  try {
    res.json(await fn(provider, credentials));
  } catch (err) {
    if (!(err instanceof AiError)) throw err;
    // 422 y no 401: un 401 cerraría la sesión del usuario en la web.
    res.status(422).json({ error: AI_ERROR_TEXT[err.code], code: err.code });
  }
}

aiRouter.post('/providers/:provider/test', aiProviderLimiter, (req: AuthedRequest, res) =>
  withKey(req, res, async (provider, c) => {
    await testConnection(provider, c.apiKey, c.model);
    return { ok: true };
  })
);

aiRouter.get('/providers/:provider/models', aiProviderLimiter, (req: AuthedRequest, res) =>
  withKey(req, res, async (provider, c) => ({ models: await listModels(provider, c.apiKey) }))
);
