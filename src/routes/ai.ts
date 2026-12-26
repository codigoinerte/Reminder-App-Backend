/** Panel del asistente IA. Cada usuario solo ve y cambia lo suyo; la API key nunca se devuelve. */
import { raw, Router, type Response } from 'express';
import { z } from 'zod';
import * as repo from '../ai/aiRepo.js';
import * as auto from '../ai/autoRepo.js';
import * as documents from '../ai/documentsRepo.js';
import * as groups from '../ai/groupsRepo.js';
import { stripInvisible } from '../ai/guard.js';
import { PDF_ERROR_TEXT, PDF_LIMITS, PdfError, readPdf } from '../ai/pdf.js';
import { AI_ERROR_TEXT, AiError, listModels, MODEL_RE, PROVIDERS, testConnection, type ProviderId } from '../ai/providers.js';
import { syncWebhook } from '../ai/webhook.js';
import { requireAuth, type AuthedRequest } from '../auth.js';
import { aiLimiter, aiProviderLimiter, aiUploadLimiter } from '../middleware/rateLimit.js';
import * as users from '../usersRepo.js';
import { GROUP_JID, parse, phoneSchema } from '../validation.js';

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

// ---------- Respuestas automáticas a contactos ----------

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const autoPreferencesSchema = z.strictObject({
  pauseMinutes: z.int('Pausa inválida').min(5, 'La pausa va de 5 a 1440 minutos').max(1440, 'La pausa va de 5 a 1440 minutos'),
  dailyLimit: z.int('Límite inválido').min(1, 'El límite diario va de 1 a 500').max(500, 'El límite diario va de 1 a 500'),
});
const documentIds = z.array(z.uuid('PDF inválido'), 'PDF inválido').max(documents.MAX_LINKED, `Puedes elegir hasta ${documents.MAX_LINKED} PDF`).default([]);
const contactSchema = z
  .strictObject({
    name: z.string('Nombre inválido').trim().min(1, 'Escribe un nombre').max(100, 'El nombre es muy largo'),
    mode: z.enum(['away', 'ai'], 'Modo inválido'),
    text: z.string('Texto inválido').trim().min(1, 'Escribe el mensaje o el contexto').max(4000, 'El contexto admite hasta 4000 caracteres'),
    enabled: z.boolean('Valor inválido'),
    schedule: z
      .strictObject({
        days: z
          .array(z.int().min(0).max(6), 'Días inválidos')
          .min(1, 'Elige al menos un día')
          .max(7, 'Días inválidos')
          .transform((d) => [...new Set(d)].sort()),
        from: z.string('Hora inválida').regex(HHMM, 'Hora inválida'),
        to: z.string('Hora inválida').regex(HHMM, 'Hora inválida'),
      })
      .refine((s) => s.from !== s.to, 'La hora de inicio y la de fin deben ser distintas')
      .nullable(),
    documentIds,
  })
  .refine((c) => c.mode === 'ai' || c.text.length <= 1000, 'El aviso admite hasta 1000 caracteres');

async function autoState(userId: string) {
  const [s, contacts, usedToday] = await Promise.all([
    repo.getSettings(userId),
    auto.listContacts(userId),
    auto.autoUsage(userId, new Date()),
  ]);
  return {
    enabled: s.autoEnabled,
    consentRequired: s.autoConsentVersion !== auto.AUTO_CONSENT_VERSION,
    consentVersion: auto.AUTO_CONSENT_VERSION,
    pauseMinutes: s.autoPauseMinutes,
    dailyLimit: s.autoDailyLimit,
    usedToday,
    maxContacts: auto.MAX_CONTACTS,
    contacts,
  };
}

aiRouter.get('/auto', async (req: AuthedRequest, res) => {
  res.json(await autoState(req.userPhone!));
});

aiRouter.put('/auto', async (req: AuthedRequest, res) => {
  const p = parse(enabledSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const userId = req.userPhone!;
  if (p.data.enabled) {
    const s = await repo.getSettings(userId);
    if (!s.enabled) return res.status(409).json({ error: 'Primero enciende el asistente IA' });
    if (s.autoConsentVersion !== auto.AUTO_CONSENT_VERSION && p.data.consentVersion !== auto.AUTO_CONSENT_VERSION) {
      return res.status(409).json({ error: 'Debes aceptar las condiciones de las respuestas automáticas' });
    }
  }
  await auto.setAuto(userId, p.data.enabled);
  res.json(await autoState(userId));
});

aiRouter.put('/auto/settings', async (req: AuthedRequest, res) => {
  const p = parse(autoPreferencesSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  await auto.savePreferences(req.userPhone!, p.data);
  res.json(await autoState(req.userPhone!));
});

aiRouter.put('/auto/contacts/:phone', async (req: AuthedRequest, res) => {
  const phone = parse(phoneSchema, req.params.phone);
  if (!phone.ok) return res.status(400).json({ error: phone.error });
  if (phone.data === req.userPhone) return res.status(400).json({ error: 'Ese es tu propio número' });
  const p = parse(contactSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  if (!(await auto.saveContact(req.userPhone!, phone.data, p.data))) {
    return res.status(409).json({ error: `Puedes tener hasta ${auto.MAX_CONTACTS} contactos` });
  }
  res.json(await autoState(req.userPhone!));
});

aiRouter.delete('/auto/contacts/:phone', async (req: AuthedRequest, res) => {
  await auto.deleteContact(req.userPhone!, String(req.params.phone));
  res.json(await autoState(req.userPhone!));
});

aiRouter.post('/auto/contacts/:phone/resume', async (req: AuthedRequest, res) => {
  await auto.resume(req.userPhone!, String(req.params.phone));
  res.json(await autoState(req.userPhone!));
});

// ---------- IA en grupos ----------

const groupIdSchema = z.string('Grupo inválido').max(60, 'Grupo inválido').regex(GROUP_JID, 'Grupo inválido');
const groupSchema = z.strictObject({
  name: z.string('Nombre inválido').trim().min(1, 'Escribe un nombre').max(100, 'El nombre es muy largo'),
  who: z.enum(['me', 'members'], 'Valor inválido'),
  text: z.string('Texto inválido').trim().max(4000, 'La información admite hasta 4000 caracteres'),
  enabled: z.boolean('Valor inválido'),
  documentIds,
});

async function groupsState(userId: string) {
  const [s, list] = await Promise.all([repo.getSettings(userId), groups.listGroups(userId)]);
  return {
    enabled: s.groupsEnabled,
    consentRequired: s.groupsConsentVersion !== groups.GROUPS_CONSENT_VERSION,
    consentVersion: groups.GROUPS_CONSENT_VERSION,
    maxGroups: groups.MAX_GROUPS,
    groups: list,
  };
}

aiRouter.get('/groups', async (req: AuthedRequest, res) => {
  res.json(await groupsState(req.userPhone!));
});

aiRouter.put('/groups', async (req: AuthedRequest, res) => {
  const p = parse(enabledSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const userId = req.userPhone!;
  if (p.data.enabled) {
    const s = await repo.getSettings(userId);
    if (!s.enabled) return res.status(409).json({ error: 'Primero enciende el asistente IA' });
    if (s.groupsConsentVersion !== groups.GROUPS_CONSENT_VERSION && p.data.consentVersion !== groups.GROUPS_CONSENT_VERSION) {
      return res.status(409).json({ error: 'Debes aceptar las condiciones de la IA en grupos' });
    }
  }
  await groups.setGroups(userId, p.data.enabled);
  res.json(await groupsState(userId));
});

aiRouter.put('/groups/:groupId', async (req: AuthedRequest, res) => {
  const groupId = parse(groupIdSchema, req.params.groupId);
  if (!groupId.ok) return res.status(400).json({ error: groupId.error });
  const p = parse(groupSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  if (!(await groups.saveGroup(req.userPhone!, { groupId: groupId.data, ...p.data }))) {
    return res.status(409).json({ error: `Puedes tener hasta ${groups.MAX_GROUPS} grupos` });
  }
  res.json(await groupsState(req.userPhone!));
});

aiRouter.delete('/groups/:groupId', async (req: AuthedRequest, res) => {
  await groups.deleteGroup(req.userPhone!, String(req.params.groupId));
  res.json(await groupsState(req.userPhone!));
});

// ---------- PDF ----------

const idSchema = z.uuid('PDF inválido');
const nameSchema = z
  .string('Falta el nombre del archivo')
  .max(500, 'El nombre es muy largo')
  .transform((n) => stripInvisible(n).replace(/\s+/g, ' ').trim().slice(0, 120))
  .refine((n) => n.length > 0, 'Falta el nombre del archivo');

const documentsState = async (userId: string) => ({
  maxDocuments: documents.MAX_DOCUMENTS,
  maxLinked: documents.MAX_LINKED,
  documents: await documents.listDocuments(userId),
});

aiRouter.get('/documents', async (req: AuthedRequest, res) => {
  res.json(await documentsState(req.userPhone!));
});

aiRouter.post(
  '/documents',
  aiUploadLimiter,
  // Sin descompresión: un archivo pequeño no puede inflarse en memoria.
  raw({ type: 'application/pdf', limit: PDF_LIMITS.bytes, inflate: false }),
  async (req: AuthedRequest, res) => {
    const name = parse(nameSchema, req.query.name);
    if (!name.ok) return res.status(400).json({ error: name.error });
    if (!Buffer.isBuffer(req.body)) return res.status(415).json({ error: 'Solo se admiten archivos PDF' });
    const userId = req.userPhone!;
    const full = `Puedes tener hasta ${documents.MAX_DOCUMENTS} PDF`;
    if ((await documents.countDocuments(userId)) >= documents.MAX_DOCUMENTS) return res.status(409).json({ error: full });
    try {
      const pages = await readPdf(req.body);
      if (!(await documents.saveDocument(userId, name.data, pages))) return res.status(409).json({ error: full });
    } catch (err) {
      if (!(err instanceof PdfError)) throw err;
      return res.status(err.code === 'busy' ? 503 : 422).json({ error: PDF_ERROR_TEXT[err.code], code: err.code });
    }
    res.status(201).json(await documentsState(userId));
  }
);

aiRouter.put('/documents/:id', async (req: AuthedRequest, res) => {
  const id = parse(idSchema, req.params.id);
  const p = parse(z.strictObject({ ownChat: z.boolean('Valor inválido') }), req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const result = id.ok ? await documents.setOwnChat(req.userPhone!, id.data, p.data.ownChat) : 'missing';
  if (result === 'missing') return res.status(404).json({ error: 'Ese PDF no existe' });
  if (result === 'full') return res.status(409).json({ error: `Puedes usar hasta ${documents.MAX_LINKED} PDF en tu chat` });
  res.json(await documentsState(req.userPhone!));
});

aiRouter.delete('/documents/:id', async (req: AuthedRequest, res) => {
  const id = parse(idSchema, req.params.id);
  if (id.ok) await documents.deleteDocument(req.userPhone!, id.data);
  res.json(await documentsState(req.userPhone!));
});
