/**
 * Rutas CRUD de recordatorios. Protegidas: cada usuario solo ve/edita los
 * suyos (aislados por req.userPhone vía requireAuth).
 */
import { Router } from 'express';
import * as repo from '../repository.js';
import { requireAuth, type AuthedRequest } from '../auth.js';
import { normalizePhone } from '../config.js';
import type { ScheduleInput } from '../types.js';

export const schedulesRouter = Router();
schedulesRouter.use(requireAuth);

const REPEATS = ['once', 'daily', 'weekly', 'monthly', 'custom'];

function validate(body: any): string | null {
  if (!body.title || typeof body.title !== 'string')
    return 'title es obligatorio';
  if (!body.message || typeof body.message !== 'string')
    return 'message es obligatorio';
  if (!body.contactNumber || typeof body.contactNumber !== 'string')
    return 'contactNumber es obligatorio';
  if (!body.scheduleDate) return 'scheduleDate es obligatorio';
  if (isNaN(Date.parse(body.scheduleDate)))
    return 'scheduleDate debe ser una fecha ISO válida';
  if (body.repeatType && !REPEATS.includes(body.repeatType))
    return 'repeatType inválido';

  // Al menos una hora, cada una válida (0–23 / 0–59).
  if (!Array.isArray(body.times) || body.times.length === 0)
    return 'Se requiere al menos una hora (times)';
  for (const t of body.times) {
    const h = Number(t?.hour);
    const m = Number(t?.minute);
    if (!Number.isInteger(h) || h < 0 || h > 23)
      return 'Cada hora debe tener hour entre 0 y 23';
    if (!Number.isInteger(m) || m < 0 || m > 59)
      return 'Cada hora debe tener minute entre 0 y 59';
  }

  // 'custom' exige días de semana.
  if (body.repeatType === 'custom') {
    if (!Array.isArray(body.weekDays) || body.weekDays.length === 0)
      return "repeatType 'custom' requiere al menos un día (weekDays)";
    for (const d of body.weekDays) {
      const n = Number(d);
      if (!Number.isInteger(n) || n < 0 || n > 6)
        return 'weekDays debe contener enteros de 0 (domingo) a 6 (sábado)';
    }
  }
  return null;
}

function toInput(body: any): ScheduleInput {
  return {
    title: String(body.title).trim(),
    message: String(body.message).trim(),
    contactName: String(body.contactName ?? '').trim(),
    // Normaliza a formato internacional (51 + 9 dígitos en Perú). Sin el código
    // de país Evolution responde exists:false y el envío falla.
    contactNumber: normalizePhone(body.contactNumber),
    scheduleDate: new Date(body.scheduleDate).toISOString(),
    repeatType: body.repeatType ?? 'once',
    enabled: body.enabled ?? true,
    weekDays: Array.isArray(body.weekDays)
      ? body.weekDays.map((d: unknown) => Number(d))
      : [],
    sameMessage: body.sameMessage !== false, // default true
    times: (Array.isArray(body.times) ? body.times : []).map((t: any) => ({
      hour: Number(t.hour),
      minute: Number(t.minute),
      message:
        t.message == null ? null : String(t.message),
    })),
    // Variantes opcionales (el repo las ignora si repeatType === 'once').
    messageVariants: Array.isArray(body.messageVariants)
      ? body.messageVariants.map((v: unknown) => String(v))
      : undefined,
  };
}

schedulesRouter.get('/', async (req: AuthedRequest, res) => {
  res.json(await repo.listSchedules(req.userPhone!));
});

schedulesRouter.post('/', async (req: AuthedRequest, res) => {
  const error = validate(req.body);
  if (error) return res.status(400).json({ error });
  const created = await repo.createSchedule(req.userPhone!, toInput(req.body));
  res.status(201).json(created);
});

schedulesRouter.put('/:id', async (req: AuthedRequest, res) => {
  const error = validate(req.body);
  if (error) return res.status(400).json({ error });
  const updated = await repo.updateSchedule(
    req.userPhone!,
    String(req.params.id),
    toInput(req.body)
  );
  if (!updated) return res.status(404).json({ error: 'No encontrado' });
  res.json(updated);
});

schedulesRouter.patch('/:id/enabled', async (req: AuthedRequest, res) => {
  if (typeof req.body.enabled !== 'boolean')
    return res.status(400).json({ error: 'enabled debe ser boolean' });
  const updated = await repo.setEnabled(req.userPhone!, String(req.params.id), req.body.enabled);
  if (!updated) return res.status(404).json({ error: 'No encontrado' });
  res.json(updated);
});

schedulesRouter.delete('/:id', async (req: AuthedRequest, res) => {
  await repo.deleteSchedule(req.userPhone!, String(req.params.id));
  res.status(204).end();
});
