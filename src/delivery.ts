/**
 * Lógica pura de las entregas (sin base de datos ni red): reparto de los envíos en una
 * ventana de tiempo, personalización con {nombre} y clasificación de errores de Evolution.
 */
import { EvolutionError } from './evolution.js';

/** Ventana en la que se reparten los envíos de un mismo ciclo (anti-baneo). */
export const SPREAD_WINDOW_SEC = 5 * 60;
/** Separación mínima entre dos envíos del mismo ciclo. */
export const MIN_GAP_SEC = 20;
/** Un solo reintento, a los 2 minutos (intentos totales = 2). */
export const MAX_ATTEMPTS = 2;
export const RETRY_DELAY_SEC = 2 * 60;
/**
 * Con WhatsApp desconectado las entregas esperan, pero si pasa más de esto desde la hora que
 * les tocaba se descartan: enviar «buenos días» a las 9 pm ya no sirve (y al reconectar
 * llegaría una avalancha de mensajes viejos).
 */
export const MAX_LATE_MIN = 120;
/** Máximo de destinatarios por recordatorio. */
export const MAX_RECIPIENTS = 5;

/**
 * Instantes de envío (segundos desde la hora del recordatorio) para `n` destinatarios, en
 * orden de envío. La ventana se divide en `n` tramos iguales y en cada uno se elige un
 * momento al azar, dejando al menos `minGap` segundos hasta el siguiente.
 * Con un solo destinatario se envía enseguida.
 */
export function spreadOffsets(
  n: number,
  windowSec = SPREAD_WINDOW_SEC,
  minGap = MIN_GAP_SEC,
  rng: () => number = Math.random
): number[] {
  if (n <= 1) return n === 1 ? [0] : [];
  const slot = windowSec / n;
  const room = Math.max(0, slot - minGap);
  return Array.from({ length: n }, (_, i) => Math.round(i * slot + rng() * room));
}

/** Mezcla (Fisher–Yates) sin alterar el original. */
export function shuffled<T>(items: T[], rng: () => number = Math.random): T[] {
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Primer nombre de un contacto; vacío si no hay nombre útil (por ejemplo, solo el número). */
export function firstName(name: string): string {
  const n = name.trim();
  if (!n || /^[\d\s+()-]+$/.test(n)) return '';
  return n.split(/\s+/)[0];
}

const TOKEN = /\{nombre\}/gi;

/**
 * Resuelve `{nombre}` para un destinatario.
 *  - personalize y con nombre: «Hola {nombre}, …» → «Hola Ana, …».
 *  - si no: el marcador se quita limpiamente («Hola, …»), nunca sale un `{nombre}` literal.
 */
export function renderText(template: string, recipient: { name: string; personalize: boolean }): string {
  if (!TOKEN.test(template)) return template;
  TOKEN.lastIndex = 0;
  const name = recipient.personalize ? firstName(recipient.name) : '';
  if (name) return template.replace(TOKEN, name);
  return template
    .replace(/\s*\{nombre\}/gi, '') // quita el marcador y el espacio previo
    .replace(/\s+([,.;:!?])/g, '$1') // «Hola ,» → «Hola,»
    .replace(/^[\s,;:.\-–]+/, '') // «, hola» al inicio
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export type FailureKind = 'disconnected' | 'permanent' | 'transient';

/**
 * Clasifica un fallo de envío. `connected` es el estado de la instancia DESPUÉS del fallo:
 *  - desconectada → no se reintenta ni se gasta un intento; la entrega espera la reconexión.
 *  - 400/404 con el número inexistente, etc. → permanente (reintentar no cambia nada).
 *  - lo demás (5xx, red) → pasajero: se reintenta una vez.
 */
export function classifyFailure(err: unknown, connected: boolean): FailureKind {
  if (!connected) return 'disconnected';
  if (err instanceof EvolutionError && (err.status === 400 || err.status === 404)) return 'permanent';
  return 'transient';
}

/** Texto corto y sin datos internos para mostrar al usuario. */
export function describeFailure(err: unknown, kind: FailureKind): string {
  if (kind === 'disconnected') return 'WhatsApp desconectado';
  if (kind === 'permanent') {
    const body = err instanceof EvolutionError ? JSON.stringify(err.body) : '';
    if (/exists"?\s*:\s*false/i.test(body)) return 'El número no tiene WhatsApp';
    return 'WhatsApp rechazó el mensaje (revisa que el contacto o el grupo siga disponible)';
  }
  return 'Error temporal al enviar';
}
