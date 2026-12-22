import { describe, expect, it } from 'vitest';
import { EvolutionError } from './evolution.js';
import {
  classifyFailure,
  describeFailure,
  firstName,
  MIN_GAP_SEC,
  renderText,
  shuffled,
  spreadOffsets,
  SPREAD_WINDOW_SEC,
} from './delivery.js';

/** Generador pseudoaleatorio determinista (mulberry32). */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('spreadOffsets', () => {
  it('un destinatario sale enseguida y ninguno devuelve vacío', () => {
    expect(spreadOffsets(1)).toEqual([0]);
    expect(spreadOffsets(0)).toEqual([]);
  });

  it('reparte dentro de la ventana, en orden y separados al menos 20 s (muchas semillas)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      for (const n of [2, 3, 4, 5]) {
        const o = spreadOffsets(n, SPREAD_WINDOW_SEC, MIN_GAP_SEC, seeded(seed));
        expect(o).toHaveLength(n);
        expect(o[0]).toBeGreaterThanOrEqual(0);
        expect(o[n - 1]).toBeLessThan(SPREAD_WINDOW_SEC);
        for (let i = 1; i < n; i++) expect(o[i] - o[i - 1]).toBeGreaterThanOrEqual(MIN_GAP_SEC - 1); // -1 por el redondeo
      }
    }
  });

  it('con 5 destinatarios usa casi toda la ventana de 5 minutos', () => {
    const last = spreadOffsets(5, SPREAD_WINDOW_SEC, MIN_GAP_SEC, () => 0.999)[4];
    expect(last).toBeGreaterThan(SPREAD_WINDOW_SEC * 0.8);
  });

  it('en los extremos del azar sigue cumpliendo la separación', () => {
    for (const r of [0, 0.9999]) {
      const o = spreadOffsets(5, SPREAD_WINDOW_SEC, MIN_GAP_SEC, () => r);
      for (let i = 1; i < 5; i++) expect(o[i] - o[i - 1]).toBeGreaterThanOrEqual(MIN_GAP_SEC - 1);
    }
  });
});

describe('shuffled', () => {
  it('conserva los elementos y no toca el original', () => {
    const a = [1, 2, 3, 4, 5];
    const b = shuffled(a, seeded(7));
    expect([...b].sort()).toEqual(a);
    expect(a).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('renderText ({nombre})', () => {
  const ana = { name: 'Ana María Pérez', personalize: true };

  it('personalizado: usa el primer nombre en todas las apariciones', () => {
    expect(renderText('Hola {nombre}, ¿cómo estás?', ana)).toBe('Hola Ana, ¿cómo estás?');
    expect(renderText('{nombre}, recuerda: {Nombre}.', ana)).toBe('Ana, recuerda: Ana.');
  });

  it('sin personalizar: quita el marcador y deja el texto limpio, nunca un {nombre} literal', () => {
    const off = { name: 'Ana', personalize: false };
    expect(renderText('Hola {nombre}, ¿cómo estás?', off)).toBe('Hola, ¿cómo estás?');
    expect(renderText('Buenos días {nombre}!', off)).toBe('Buenos días!');
    expect(renderText('{nombre}, ya es hora', off)).toBe('ya es hora');
    expect(renderText('Hola {nombre}', off)).toBe('Hola');
    expect(renderText('Hola {NOMBRE} y {nombre}.', off)).not.toMatch(/\{/);
  });

  it('personalizado pero sin nombre útil (vacío o solo el número) se trata como sin personalizar', () => {
    expect(renderText('Hola {nombre}, ok', { name: '', personalize: true })).toBe('Hola, ok');
    expect(renderText('Hola {nombre}, ok', { name: '+51 999 111 222', personalize: true })).toBe('Hola, ok');
  });

  it('un texto sin marcador no cambia (ni siquiera los espacios)', () => {
    expect(renderText('  Tomar agua  \n  ahora ', ana)).toBe('  Tomar agua  \n  ahora ');
  });

  it('funciona varias veces seguidas (regex global sin estado oculto)', () => {
    for (let i = 0; i < 4; i++) expect(renderText('Hola {nombre}', ana)).toBe('Hola Ana');
  });

  it('firstName', () => {
    expect(firstName('  Luis  Alberto ')).toBe('Luis');
    expect(firstName('51999111222')).toBe('');
    expect(firstName('')).toBe('');
  });
});

describe('clasificación de fallos', () => {
  const evo = (status: number, body: unknown = {}) => new EvolutionError(status, '/message/sendText/x', body);

  it('desconectado manda sobre cualquier otro error', () => {
    expect(classifyFailure(evo(500), false)).toBe('disconnected');
    expect(classifyFailure(evo(400), false)).toBe('disconnected');
    expect(classifyFailure(new Error('fetch failed'), false)).toBe('disconnected');
  });

  it('400 y 404 con la sesión abierta son permanentes; 5xx y red, pasajeros', () => {
    expect(classifyFailure(evo(400), true)).toBe('permanent');
    expect(classifyFailure(evo(404), true)).toBe('permanent');
    expect(classifyFailure(evo(500, { message: 'Connection Closed' }), true)).toBe('transient');
    expect(classifyFailure(new Error('fetch failed'), true)).toBe('transient');
  });

  it('describe el fallo sin filtrar datos internos', () => {
    expect(describeFailure(evo(400, { response: { message: [{ exists: false, number: '1' }] } }), 'permanent')).toBe(
      'El número no tiene WhatsApp'
    );
    expect(describeFailure(evo(400), 'permanent')).toMatch(/rechazó/);
    expect(describeFailure(evo(500, 'apikey=secreta'), 'transient')).toBe('Error temporal al enviar');
    expect(describeFailure(evo(500), 'disconnected')).toBe('WhatsApp desconectado');
    for (const k of ['transient', 'permanent', 'disconnected'] as const) {
      expect(describeFailure(evo(500, 'apikey=secreta'), k)).not.toMatch(/secreta|Evolution/);
    }
  });
});
