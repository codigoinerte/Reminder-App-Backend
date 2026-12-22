/**
 * Código de recuperación de contraseña: 6 dígitos enviados al PROPIO WhatsApp de la cuenta
 * (por su instancia ya vinculada). Recibirlo prueba que la persona controla ese número.
 *
 * En la base solo se guarda un HMAC (con el secreto del JWT y el número), nunca el código.
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

export const RESET_CODE_LENGTH = 6;
/** Vigencia del código. */
export const RESET_TTL_MS = 10 * 60_000;
/** Intentos de verificación por código antes de invalidarlo. */
export const RESET_MAX_ATTEMPTS = 5;

export function generateResetCode(): string {
  return String(randomInt(0, 10 ** RESET_CODE_LENGTH)).padStart(RESET_CODE_LENGTH, '0');
}

export function hashResetCode(phone: string, code: string): string {
  return createHmac('sha256', config.jwtSecret).update(`reset:${phone}:${code}`).digest('hex');
}

/** Comparación en tiempo constante. */
export function resetCodeMatches(phone: string, code: string, storedHash: string): boolean {
  const a = Buffer.from(hashResetCode(phone, code), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
