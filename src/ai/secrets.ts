/**
 * Cifrado reversible (AES-256-GCM) de API keys e historial, y el secreto del webhook.
 *
 * `context` va autenticado (AAD): un valor cifrado copiado a la fila de otro usuario o de otro
 * proveedor no se puede descifrar.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function encrypt(plain: string, context: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', config.ai.masterKey, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
}

/** Lanza si el valor fue alterado, si el contexto no coincide o si cambió la clave maestra. */
export function decrypt(stored: string, context: string): string {
  const [version, payload] = stored.split('.');
  if (version !== VERSION || !payload) throw new Error('formato cifrado desconocido');
  const raw = Buffer.from(payload, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', config.ai.masterKey, raw.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
}

/** Cada instancia recibe su propio secreto: conocer el de una no sirve para otra. */
export function webhookSecretFor(instanceName: string): string {
  return createHmac('sha256', config.ai.webhookSecret).update(instanceName).digest('hex');
}

export function webhookSecretMatches(instanceName: string, received: unknown): boolean {
  if (typeof received !== 'string') return false;
  const a = Buffer.from(webhookSecretFor(instanceName));
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}
