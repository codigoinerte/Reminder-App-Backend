/** Enciende la IA en una prueba (los secretos son de mentira) y la vuelve a apagar. */
import { config, loadAiConfig } from '../config.js';

export const AI_ENV = {
  AI_ENABLED: 'true',
  SECRETS_MASTER_KEY: 'ab'.repeat(32),
  EVOLUTION_WEBHOOK_SECRET: 'secreto-de-webhook-de-prueba-con-largo-suficiente',
};
export const aiOn = (extra: Record<string, string> = {}) => {
  config.ai = loadAiConfig({ ...AI_ENV, ...extra });
};
export const aiOff = () => {
  config.ai = loadAiConfig({});
};
