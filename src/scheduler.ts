/**
 * Scheduler multi-usuario y multi-hora: cada minuto busca HORAS pendientes de
 * TODOS los usuarios y envía cada una por la instancia de Evolution de su dueño.
 * Cada hora (schedule_times) lleva su propio estado; el recordatorio padre solo
 * aporta el patrón de repetición, el contacto y el mensaje base.
 */
import cron from 'node-cron';
import { config, normalizePhone } from './config.js';
import * as repo from './repository.js';
import type { DueTime } from './repository.js';
import * as users from './usersRepo.js';
import * as evolution from './evolution.js';
import { computeNextRun } from './scheduleTime.js';
import type { RepeatType } from './types.js';

/** Desfase máximo (en minutos) que se aplica a la hora de envío en repetitivos. */
const JITTER_MAX_MIN = 5;

/**
 * Elige el texto a enviar. Base = mensaje propio de la hora si existe, si no el
 * del recordatorio. En repetitivos arma un pool con la base + las variantes y
 * elige uno al azar EVITANDO repetir el índice del último envío. En 'once' (o
 * sin variantes) devuelve la base. Devuelve el índice elegido para guardarlo.
 */
function pickMessage(d: DueTime): { text: string; index: number } {
  const base = d.slotMessage ?? d.baseMessage;
  if (d.repeatType === 'once' || d.messageVariants.length === 0) {
    return { text: base, index: 0 };
  }
  const pool = [base, ...d.messageVariants];
  const last = d.lastVariantIndex;
  const candidates = pool
    .map((_, i) => i)
    .filter((i) => i !== last || pool.length === 1);
  const index = candidates[Math.floor(Math.random() * candidates.length)];
  return { text: pool[index], index };
}

/**
 * Desfase aleatorio (0..JITTER_MAX_MIN) para el PRÓXIMO envío. Solo repetitivos;
 * 'once' siempre 0. Va hacia adelante para no adelantar nunca el envío.
 */
function nextJitter(repeat: RepeatType): number {
  if (repeat === 'once') return 0;
  return Math.floor(Math.random() * (JITTER_MAX_MIN + 1));
}

let running = false;

export async function tick(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const due = await repo.findDueTimes(now);
    if (due.length === 0) return;

    // Cache de instancia por usuario para no consultar users repetidamente.
    const instanceCache = new Map<string, string | null>();
    const instanceFor = async (userId: string): Promise<string | null> => {
      if (instanceCache.has(userId)) return instanceCache.get(userId)!;
      const u = await users.getByPhone(userId).catch(() => null);
      const name = u?.instanceName ?? null;
      instanceCache.set(userId, name);
      return name;
    };

    console.log(`[scheduler] ${due.length} hora(s) por enviar.`);

    for (const d of due) {
      const instanceName = await instanceFor(d.userId);
      let ok = false;

      const { text, index: usedVariantIndex } = pickMessage(d);

      if (!instanceName) {
        console.error(`[scheduler] sin instancia para user ${d.userId}, omito "${d.title}"`);
      } else {
        try {
          // Red de seguridad: normalizamos el número aquí también (datos
          // antiguos sin código de país harían fallar el envío en Evolution).
          const to = normalizePhone(d.contactNumber);
          await evolution.sendText(instanceName, to, text);
          ok = true;
          const hhmm = `${String(d.hour).padStart(2, '0')}:${String(d.minute).padStart(2, '0')}`;
          console.log(`[scheduler] ✅ "${d.title}" @${hhmm}Z -> ${d.contactNumber} (user ${d.userId})`);
        } catch (err) {
          console.error(`[scheduler] ❌ falló "${d.title}" (user ${d.userId}):`, err);
        }
      }

      // Próximo disparo de ESTA hora (null en 'once' → queda como enviada).
      const nextRunAt =
        ok && d.repeatType !== 'once'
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

      await repo.markTimeSent(d.timeId, {
        nextRunAt,
        ok,
        usedVariantIndex: ok ? usedVariantIndex : d.lastVariantIndex,
        nextJitterMin: nextJitter(d.repeatType),
      });
    }
  } catch (err) {
    console.error('[scheduler] error en tick:', err);
  } finally {
    running = false;
  }
}

export function startScheduler(): void {
  if (!cron.validate(config.cronExpression)) {
    throw new Error(`CRON_EXPRESSION inválida: ${config.cronExpression}`);
  }
  cron.schedule(config.cronExpression, () => void tick());
  console.log(`[scheduler] activo (cron: "${config.cronExpression}").`);
}
