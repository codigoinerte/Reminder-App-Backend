/**
 * Rutas CRUD de recordatorios. Protegidas: cada usuario solo ve/edita los
 * suyos (aislados por req.userPhone vía requireAuth).
 *
 * Toda la entrada pasa por los esquemas de `validation.ts` (tipos, largos y formatos).
 */
import { Router } from 'express';
import * as repo from '../repository.js';
import { requireAuth, type AuthedRequest } from '../auth.js';
import { config } from '../config.js';
import { checkGroup } from '../groups.js';
import { apiLimiter, writeLimiter } from '../middleware/rateLimit.js';
import { enabledSchema, parse, scheduleSchema } from '../validation.js';
import type { ScheduleInput } from '../types.js';

export const schedulesRouter = Router();
schedulesRouter.use(requireAuth, apiLimiter, writeLimiter);

/** Los ids son cortos (`sched_…`); uno enorme solo puede ser basura. */
const MAX_ID = 100;
const idOf = (req: AuthedRequest) => String(req.params.id).slice(0, MAX_ID + 1);
const badId = (id: string) => id.length > MAX_ID;

/**
 * Rechaza los grupos donde el usuario no puede escribir. Solo usa la lista ya cargada en
 * memoria (la web la pide antes de mostrar el selector); si aún no se cargó, no bloquea.
 */
function groupError(userId: string, recipients: ScheduleInput['recipients']): string | null {
  for (const r of recipients ?? []) {
    if (r.type === 'group' && checkGroup(userId, r.id) === 'denied') {
      return `No puedes enviar mensajes al grupo «${r.name || 'sin nombre'}»`;
    }
  }
  return null;
}

/** Límites que la web necesita conocer (se configuran en el .env del servidor). */
schedulesRouter.get('/limits', (_req, res) => {
  res.json({ maxRecipients: config.maxRecipients });
});

schedulesRouter.get('/', async (req: AuthedRequest, res) => {
  res.json(await repo.listSchedules(req.userPhone!));
});

schedulesRouter.post('/', async (req: AuthedRequest, res) => {
  const p = parse(scheduleSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const denied = groupError(req.userPhone!, p.data.recipients);
  if (denied) return res.status(400).json({ error: denied });
  const created = await repo.createSchedule(req.userPhone!, p.data as ScheduleInput);
  res.status(201).json(created);
});

schedulesRouter.put('/:id', async (req: AuthedRequest, res) => {
  const id = idOf(req);
  if (badId(id)) return res.status(404).json({ error: 'No encontrado' });
  const p = parse(scheduleSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const denied = groupError(req.userPhone!, p.data.recipients);
  if (denied) return res.status(400).json({ error: denied });
  const updated = await repo.updateSchedule(req.userPhone!, id, p.data as ScheduleInput);
  if (!updated) return res.status(404).json({ error: 'No encontrado' });
  res.json(updated);
});

schedulesRouter.patch('/:id/enabled', async (req: AuthedRequest, res) => {
  const id = idOf(req);
  if (badId(id)) return res.status(404).json({ error: 'No encontrado' });
  const p = parse(enabledSchema, req.body);
  if (!p.ok) return res.status(400).json({ error: p.error });
  const updated = await repo.setEnabled(req.userPhone!, id, p.data.enabled);
  if (!updated) return res.status(404).json({ error: 'No encontrado' });
  res.json(updated);
});

schedulesRouter.delete('/:id', async (req: AuthedRequest, res) => {
  const id = idOf(req);
  if (!badId(id)) await repo.deleteSchedule(req.userPhone!, id);
  res.status(204).end();
});
