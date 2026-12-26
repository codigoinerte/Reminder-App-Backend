/** Registro del webhook en Evolution y tareas periódicas del asistente. */
import { config } from '../config.js';
import * as evolution from '../evolution.js';
import * as repo from './aiRepo.js';
import { closeIdle } from './pipeline.js';
import { webhookSecretFor } from './secrets.js';

/** Enciende o apaga el webhook de una instancia. Nunca lanza: devuelve si quedó aplicado. */
export async function syncWebhook(userId: string, instanceName: string, enabled: boolean): Promise<boolean> {
  let ok = true;
  try {
    await evolution.setWebhook(instanceName, {
      enabled,
      url: config.ai.webhookUrl,
      secret: webhookSecretFor(instanceName),
    });
  } catch (err) {
    ok = false;
    console.warn('[ai] no se pudo configurar el webhook:', (err as { status?: number })?.status ?? (err as Error)?.name);
  }
  await repo.setWebhookOk(userId, ok && enabled);
  return ok;
}

/** Vuelve a registrar los webhooks: se pierden si la instancia se borra y se crea de nuevo. */
export async function syncAll(): Promise<void> {
  for (const u of await repo.listEnabled()) await syncWebhook(u.userId, u.instanceName, true);
}

const MINUTE = 60_000;

/** Cada tarea se protege sola: un fallo aquí no puede afectar a los recordatorios. */
export function startAiJobs(): void {
  const guard = (name: string, fn: () => Promise<void>) => {
    let running = false;
    return async () => {
      if (running) return;
      running = true;
      try {
        await fn();
      } catch (err) {
        console.error(`[ai] error en ${name}:`, (err as Error)?.name);
      } finally {
        running = false;
      }
    };
  };
  const sync = guard('syncAll', syncAll);
  setInterval(guard('closeIdle', () => closeIdle()), MINUTE).unref();
  setInterval(sync, 10 * MINUTE).unref();
  setInterval(guard('purge', () => repo.purgeOld(new Date())), 60 * MINUTE).unref();
  void sync();
}
