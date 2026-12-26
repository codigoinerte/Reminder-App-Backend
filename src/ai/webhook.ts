/** Registro del webhook en Evolution y tareas periódicas del asistente. */
import { config } from '../config.js';
import * as evolution from '../evolution.js';
import * as repo from './aiRepo.js';
import * as auto from './autoRepo.js';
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

/**
 * Vuelve a registrar los webhooks: se pierden si la instancia se borra y se crea de nuevo.
 * Devuelve false si alguno falló.
 */
export async function syncAll(): Promise<boolean> {
  let ok = true;
  for (const u of await repo.listEnabled()) ok = (await syncWebhook(u.userId, u.instanceName, true)) && ok;
  return ok;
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
  // Al arrancar, Evolution puede tardar más que el backend: si falla, se reintenta pronto.
  const sync = async (): Promise<void> => {
    let ok = false;
    await guard('syncAll', async () => void (ok = await syncAll()))();
    setTimeout(sync, ok ? 10 * MINUTE : MINUTE / 2).unref();
  };
  setInterval(guard('closeIdle', () => closeIdle()), MINUTE).unref();
  setInterval(guard('purge', async () => {
    await auto.purgeOld(new Date());
    await repo.purgeOld(new Date());
  }), 60 * MINUTE).unref();
  void sync();
}
