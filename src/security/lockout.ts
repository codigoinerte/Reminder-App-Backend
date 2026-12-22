/**
 * Defensas contra fuerza bruta POR CUENTA (además del límite por IP).
 *
 * El límite por IP no frena un ataque repartido entre muchas IP contra un mismo número;
 * este bloquea la cuenta tras varios fallos seguidos, con espera creciente.
 *
 * Todo vive en memoria (igual que express-rate-limit): vale para un solo contenedor y se
 * reinicia con él. Con varias instancias del backend habría que moverlo a Redis.
 *
 * Compromiso conocido: quien sepa el número de otra persona puede bloquearle el login unos
 * minutos. Por eso restablecer la contraseña con el código de WhatsApp (que prueba que es el
 * dueño) levanta el bloqueo.
 */

type Entry = { fails: number; strikes: number; lockedUntil: number; touched: number };

export type LockoutOptions = {
  /** Fallos seguidos antes de bloquear. */
  maxFails?: number;
  /** Primer bloqueo; cada bloqueo siguiente lo duplica. */
  baseLockMs?: number;
  /** Tope del bloqueo. */
  maxLockMs?: number;
  /** Sin actividad durante este tiempo, la cuenta se olvida. */
  idleMs?: number;
  /** Tope de cuentas recordadas (evita llenar la memoria con números inventados). */
  maxEntries?: number;
  now?: () => number;
};

export class LoginLockout {
  private map = new Map<string, Entry>();
  private maxFails: number;
  private baseLockMs: number;
  private maxLockMs: number;
  private idleMs: number;
  private maxEntries: number;
  private now: () => number;

  constructor(o: LockoutOptions = {}) {
    this.maxFails = o.maxFails ?? 5;
    this.baseLockMs = o.baseLockMs ?? 15 * 60_000;
    this.maxLockMs = o.maxLockMs ?? 4 * 60 * 60_000;
    this.idleMs = o.idleMs ?? 24 * 60 * 60_000;
    this.maxEntries = o.maxEntries ?? 10_000;
    this.now = o.now ?? Date.now;
  }

  /** Segundos que faltan para poder reintentar (0 = no está bloqueada). */
  retryAfter(key: string): number {
    const e = this.map.get(key);
    if (!e) return 0;
    const left = e.lockedUntil - this.now();
    return left > 0 ? Math.ceil(left / 1000) : 0;
  }

  /** Registra un fallo. Devuelve los segundos de bloqueo si este fallo la bloqueó, o 0. */
  fail(key: string): number {
    const t = this.now();
    let e = this.map.get(key);
    if (!e) {
      if (this.map.size >= this.maxEntries) this.evictOldest();
      e = { fails: 0, strikes: 0, lockedUntil: 0, touched: t };
      this.map.set(key, e);
    }
    e.touched = t;
    e.fails += 1;
    if (e.fails < this.maxFails) return 0;

    e.fails = 0;
    e.strikes += 1;
    const lockMs = Math.min(this.baseLockMs * 2 ** (e.strikes - 1), this.maxLockMs);
    e.lockedUntil = t + lockMs;
    return Math.ceil(lockMs / 1000);
  }

  /** Acceso correcto o contraseña restablecida: se olvida todo. */
  reset(key: string): void {
    this.map.delete(key);
  }

  /** Elimina las cuentas sin actividad (se llama de forma periódica). */
  sweep(): void {
    const limit = this.now() - this.idleMs;
    for (const [k, e] of this.map) {
      if (e.touched < limit && e.lockedUntil < this.now()) this.map.delete(k);
    }
  }

  get size(): number {
    return this.map.size;
  }

  private evictOldest(): void {
    const first = this.map.keys().next();
    if (!first.done) this.map.delete(first.value);
  }
}

/**
 * Ventana deslizante: como máximo `limit` eventos por clave en `windowMs`.
 * Sirve para limitar los códigos de recuperación enviados a un mismo número.
 */
export class SlidingWindow {
  private hits = new Map<string, number[]>();

  constructor(
    private limit: number,
    private windowMs: number,
    private now: () => number = Date.now
  ) {}

  /** Segundos de espera hasta que haya cupo (0 = se puede). No registra nada. */
  retryAfter(key: string): number {
    const list = this.recent(key);
    if (list.length < this.limit) return 0;
    return Math.max(1, Math.ceil((list[0] + this.windowMs - this.now()) / 1000));
  }

  record(key: string): void {
    const list = this.recent(key);
    list.push(this.now());
    this.hits.set(key, list);
  }

  sweep(): void {
    for (const k of this.hits.keys()) {
      if (this.recent(k).length === 0) this.hits.delete(k);
    }
  }

  private recent(key: string): number[] {
    const from = this.now() - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > from);
    if (list.length === 0) this.hits.delete(key);
    else this.hits.set(key, list);
    return list;
  }
}

/** Instancias compartidas por las rutas. */
export const loginLockout = new LoginLockout();
/** Un código de recuperación por minuto y 5 por hora para cada número. */
export const resetCooldown = new SlidingWindow(1, 60_000);
export const resetHourly = new SlidingWindow(5, 60 * 60_000);

const sweeper = setInterval(() => {
  loginLockout.sweep();
  resetCooldown.sweep();
  resetHourly.sweep();
}, 10 * 60_000);
sweeper.unref(); // no impide que el proceso termine
