/**
 * Scheduler multi-usuario, multi-hora y multi-destinatario. Cada minuto, en dos fases:
 *
 *  1. dispatchDue: las HORAS (schedule_times) que ya tocan se convierten en ENTREGAS, una por
 *     destinatario, repartidas en una ventana de minutos. En ese momento el ciclo avanza a la
 *     próxima fecha: un fallo de envío nunca detiene un recordatorio repetitivo.
 *  2. sendDue: se envían las entregas que ya vencieron, cada usuario por SU instancia de
 *     Evolution. Si su WhatsApp está desconectado las entregas esperan (sin gastar intentos)
 *     y se reanudan al reconectar; las que esperan demasiado se descartan.
 */
import cron from 'node-cron';
import { config } from './config.js';
import * as repo from './repository.js';
import type { DueDelivery, DueTime } from './repository.js';
import * as users from './usersRepo.js';
import * as evolution from './evolution.js';
import { computeNextRun } from './scheduleTime.js';
import type { RepeatType } from './types.js';
import {
  classifyFailure,
  describeFailure,
  MAX_ATTEMPTS,
  MAX_LATE_MIN,
  renderText,
  RETRY_DELAY_SEC,
  shuffled,
  spreadOffsets,
} from './delivery.js';

/** Desfase máximo (en minutos) que se aplica a la hora de envío en repetitivos. */
const JITTER_MAX_MIN = 5;

/**
 * Elige el texto a enviar. Base = mensaje propio de la hora si existe, si no el
 * del recordatorio. En repetitivos arma un pool con la base + las variantes y
 * elige uno al azar EVITANDO repetir el índice del último envío. En 'once' (o
 * sin variantes) devuelve la base. Devuelve el índice elegido para guardarlo.
 */
function pickMessage(d: DueTime, rng: () => number): { text: string; index: number } {
  const base = d.slotMessage ?? d.baseMessage;
  if (d.repeatType === 'once' || d.messageVariants.length === 0) {
    return { text: base, index: 0 };
  }
  const pool = [base, ...d.messageVariants];
  const last = d.lastVariantIndex;
  const candidates = pool
    .map((_, i) => i)
    .filter((i) => i !== last || pool.length === 1);
  const index = candidates[Math.floor(rng() * candidates.length)];
  return { text: pool[index], index };
}

/**
 * Desfase aleatorio (0..JITTER_MAX_MIN) para el PRÓXIMO envío. Solo repetitivos;
 * 'once' siempre 0. Va hacia adelante para no adelantar nunca el envío.
 */
function nextJitter(repeat: RepeatType, rng: () => number): number {
  if (repeat === 'once') return 0;
  return Math.floor(rng() * (JITTER_MAX_MIN + 1));
}

/** Dependencias inyectables (las pruebas fijan el azar y evitan las esperas reales). */
export type SchedulerDeps = {
  rng?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Fase 1: las horas que ya tocan se convierten en entregas y el ciclo avanza. */
export async function dispatchDue(now: Date, deps: SchedulerDeps = {}): Promise<void> {
  const rng = deps.rng ?? Math.random;
  const due = await repo.findDueTimes(now);
  if (due.length === 0) return;
  console.log(`[scheduler] ${due.length} hora(s) por despachar.`);

  for (const d of due) {
    try {
      const recipients = await repo.listRecipients(d.scheduleId);
      const { text: template, index } = pickMessage(d, rng);
      const lateMin = (now.getTime() - d.dueAt.getTime()) / 60_000;
      const expired = lateMin > MAX_LATE_MIN;

      // Orden aleatorio y reparto en la ventana: el mismo mensaje no sale a todos a la vez.
      const order = shuffled(recipients, rng);
      const offsets = spreadOffsets(order.length, undefined, undefined, rng);
      const deliveries = order.map((r, i) => ({
        kind: r.type,
        jid: r.id,
        name: r.name,
        text: renderText(template, r),
        sendAt: new Date(now.getTime() + offsets[i] * 1000),
        ...(expired ? { status: 'skipped' as const, error: 'No se envió a tiempo (el servicio estuvo detenido)' } : {}),
      }));

      const nextRunAt =
        d.repeatType !== 'once'
          ? computeNextRun({
              hour: d.hour,
              minute: d.minute,
              repeatType: d.repeatType,
              weekDays: d.weekDays,
              anchorIso: d.anchorIso,
              after: now,
              inclusive: false,
            })
          : null;

      await repo.dispatchTime(
        { timeId: d.timeId, scheduleId: d.scheduleId, userId: d.userId },
        { nextRunAt, usedVariantIndex: index, nextJitterMin: nextJitter(d.repeatType, rng) },
        deliveries
      );
    } catch (err) {
      console.error(`[scheduler] error despachando "${d.title}" (user ${d.userId}):`, err);
    }
  }
}

/** Fase 2: envía las entregas vencidas. Cada usuario va por su instancia; los usuarios, en paralelo. */
export async function sendDue(now: Date, deps: SchedulerDeps = {}): Promise<void> {
  const rng = deps.rng ?? Math.random;
  const sleep = deps.sleep ?? realSleep;

  const expired = await repo.expireStaleDeliveries(new Date(now.getTime() - MAX_LATE_MIN * 60_000));
  if (expired > 0) console.log(`[scheduler] ${expired} entrega(s) descartadas por vencidas.`);

  const due = await repo.findDueDeliveries(now);
  if (due.length === 0) return;

  const byUser = new Map<string, DueDelivery[]>();
  for (const d of due) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d]);

  await Promise.all(
    [...byUser].map(async ([userId, list]) => {
      try {
        await sendForUser(userId, list, now, rng, sleep);
      } catch (err) {
        console.error(`[scheduler] error enviando para user ${userId}:`, err);
      }
    })
  );
}

async function sendForUser(
  userId: string,
  list: DueDelivery[],
  now: Date,
  rng: () => number,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  const user = await users.getByPhone(userId).catch(() => null);
  if (!user) {
    for (const d of list) {
      await repo.finishDelivery(d.id, { status: 'failed', error: 'La cuenta ya no existe', attempts: d.attempts });
    }
    return;
  }

  // Sin WhatsApp conectado no se intenta nada: todo queda en espera hasta que se reconecte.
  if ((await evolution.getConnectionState(user.instanceName)) !== 'open') {
    console.log(`[scheduler] ⏸ user ${userId}: WhatsApp desconectado, ${list.length} entrega(s) en pausa.`);
    return;
  }

  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    // Si varias vencieron a la vez (p. ej. tras reconectar) se separan unos segundos.
    if (i > 0) await sleep(1500 + Math.floor(rng() * 1500));
    if (!(await repo.claimDelivery(d.id))) continue;

    try {
      await evolution.sendText(user.instanceName, d.jid, d.text);
      await repo.finishDelivery(d.id, { status: 'sent', attempts: d.attempts + 1 });
      console.log(`[scheduler] ✅ "${d.title}" -> ${d.kind === 'group' ? 'grupo ' + d.name : d.jid} (user ${userId})`);
    } catch (err) {
      const connected = (await evolution.getConnectionState(user.instanceName)) === 'open';
      const kind = classifyFailure(err, connected);
      const error = describeFailure(err, kind);
      console.error(`[scheduler] ❌ "${d.title}" -> ${d.jid} (${kind}):`, (err as Error).message);

      if (kind === 'disconnected') {
        // No cuenta como intento: vuelve a la cola y se corta el envío de este usuario.
        await repo.finishDelivery(d.id, { status: 'pending', error, attempts: d.attempts });
        return;
      }
      const attempts = d.attempts + 1;
      if (kind === 'transient' && attempts < MAX_ATTEMPTS) {
        await repo.finishDelivery(d.id, {
          status: 'pending',
          error,
          attempts,
          sendAt: new Date(now.getTime() + RETRY_DELAY_SEC * 1000),
        });
      } else {
        await repo.finishDelivery(d.id, { status: 'failed', error, attempts });
      }
    }
  }
}

let running = false;

export async function tick(now = new Date(), deps: SchedulerDeps = {}): Promise<void> {
  if (running) return;
  running = true;
  try {
    await dispatchDue(now, deps).catch((err) => console.error('[scheduler] error al despachar:', err));
    await sendDue(now, deps).catch((err) => console.error('[scheduler] error al enviar:', err));
  } finally {
    running = false;
  }
}

export async function startScheduler(): Promise<void> {
  if (!cron.validate(config.cronExpression)) {
    throw new Error(`CRON_EXPRESSION inválida: ${config.cronExpression}`);
  }
  // Lo que quedó «enviándose» al apagarse no se reenvía (podría duplicarse).
  const interrupted = await repo.failInterruptedDeliveries().catch(() => 0);
  if (interrupted > 0) console.warn(`[scheduler] ${interrupted} entrega(s) interrumpidas por un reinicio.`);

  const purge = () => void repo.purgeOldDeliveries(30).catch(() => {});
  purge();
  setInterval(purge, 6 * 60 * 60_000).unref();

  cron.schedule(config.cronExpression, () => void tick());
  console.log(`[scheduler] activo (cron: "${config.cronExpression}").`);
}
