import { describe, expect, it } from 'vitest';
import { LoginLockout, SlidingWindow } from './lockout.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('LoginLockout', () => {
  it('bloquea al 5.º fallo seguido y avisa cuánto esperar', () => {
    const c = clock();
    const l = new LoginLockout({ now: c.now });
    for (let i = 0; i < 4; i++) expect(l.fail('519')).toBe(0);
    expect(l.retryAfter('519')).toBe(0);
    expect(l.fail('519')).toBe(15 * 60);
    expect(l.retryAfter('519')).toBe(15 * 60);
  });

  it('la espera baja con el tiempo y termina', () => {
    const c = clock();
    const l = new LoginLockout({ now: c.now });
    for (let i = 0; i < 5; i++) l.fail('519');
    c.advance(10 * 60_000);
    expect(l.retryAfter('519')).toBe(5 * 60);
    c.advance(5 * 60_000);
    expect(l.retryAfter('519')).toBe(0);
  });

  it('cada bloqueo dura el doble, con un tope', () => {
    const c = clock();
    const l = new LoginLockout({ now: c.now, maxLockMs: 40 * 60_000 });
    const lock = () => {
      let s = 0;
      for (let i = 0; i < 5; i++) s = l.fail('519');
      c.advance(s * 1000);
      return s;
    };
    expect(lock()).toBe(15 * 60);
    expect(lock()).toBe(30 * 60);
    expect(lock()).toBe(40 * 60); // tope
    expect(lock()).toBe(40 * 60);
  });

  it('un acceso correcto lo borra todo', () => {
    const l = new LoginLockout();
    for (let i = 0; i < 4; i++) l.fail('519');
    l.reset('519');
    for (let i = 0; i < 4; i++) expect(l.fail('519')).toBe(0); // vuelve a contar desde cero
  });

  it('cada número cuenta por separado', () => {
    const l = new LoginLockout();
    for (let i = 0; i < 5; i++) l.fail('a');
    expect(l.retryAfter('a')).toBeGreaterThan(0);
    expect(l.retryAfter('b')).toBe(0);
  });

  it('olvida las cuentas inactivas y limita la memoria', () => {
    const c = clock();
    const l = new LoginLockout({ now: c.now, maxEntries: 3, idleMs: 1000 });
    ['a', 'b', 'c', 'd'].forEach((k) => l.fail(k));
    expect(l.size).toBe(3); // 'a' se descartó para no crecer sin tope
    c.advance(2000);
    l.sweep();
    expect(l.size).toBe(0);
  });
});

describe('SlidingWindow', () => {
  it('permite `limit` eventos por ventana y dice cuándo habrá cupo', () => {
    const c = clock();
    const w = new SlidingWindow(2, 60_000, c.now);
    expect(w.retryAfter('k')).toBe(0);
    w.record('k');
    w.record('k');
    expect(w.retryAfter('k')).toBe(60);
    c.advance(45_000);
    expect(w.retryAfter('k')).toBe(15);
    c.advance(15_001);
    expect(w.retryAfter('k')).toBe(0);
  });
});
