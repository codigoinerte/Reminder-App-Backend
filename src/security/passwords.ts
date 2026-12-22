/**
 * Política de contraseñas. La lista de comunes es la MISMA que usa la web
 * (reminder-web/src/lib/password.ts): la web la aplica por comodidad, esta es la defensa real.
 */
export const PASSWORD_MIN = 8;
/** bcrypt solo usa los primeros 72 BYTES: más largo se ignoraría en silencio. */
export const PASSWORD_MAX_BYTES = 72;

export const COMMON_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', '123123123', '11111111', '00000000', '87654321',
  'password', 'password1', 'password123', 'passw0rd', 'qwerty123', 'qwertyuiop', 'qwerty12',
  'abc12345', 'abcd1234', 'iloveyou', 'admin123', 'welcome1', 'letmein1', 'monkey123',
  'contraseña', 'contrasena', 'contraseña1', 'contrasena1', 'contrasena123', 'peru1234',
  'whatsapp', 'whatsapp1', 'whatsapp123', 'recordatorio', 'recordatorios',
]);

export function isCommonPassword(password: string): boolean {
  return COMMON_PASSWORDS.has(password.toLowerCase());
}
