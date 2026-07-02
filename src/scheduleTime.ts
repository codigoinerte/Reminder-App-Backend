/**
 * Cálculo del próximo disparo de una hora de recordatorio, en UTC.
 *
 * IMPORTANTE — zona horaria: `hour`/`minute` se interpretan en UTC. La app
 * convierte la hora local elegida por el usuario a UTC antes de enviarla (igual
 * que el modelo anterior, que guardaba `schedule_date` como instante UTC vía
 * `toISOString()`). Así el backend queda agnóstico de zona horaria.
 */
import type { RepeatType } from './types.js';

/** Copia `base` y le fija la hora:minuto en UTC (segundos/ms a 0). */
function atUtc(base: Date, hour: number, minute: number): Date {
  const d = new Date(base);
  d.setUTCHours(hour, minute, 0, 0);
  return d;
}

/**
 * Próximo instante (ISO UTC) en que debe dispararse una hora dada.
 *  - 'once': la fecha ancla a hour:minute (instante fijo, aunque quede en el
 *    pasado → el scheduler lo enviará en el próximo tick, como antes).
 *  - repetitivos: primera ocurrencia que cumple el patrón, a hour:minute, y que
 *    sea > `after` (o >= si `inclusive`). Se itera día a día (cubre daily,
 *    weekly por día de semana del ancla, monthly por día del mes del ancla y
 *    custom por conjunto de días de semana).
 */
export function computeNextRun(opts: {
  hour: number;
  minute: number;
  repeatType: RepeatType;
  weekDays: number[];
  anchorIso: string;
  after: Date;
  inclusive?: boolean;
}): string {
  const { hour, minute, repeatType, weekDays, anchorIso, after } = opts;
  const inclusive = opts.inclusive ?? false;
  const anchor = new Date(anchorIso);

  if (repeatType === 'once') {
    return atUtc(anchor, hour, minute).toISOString();
  }

  const anchorWeekday = anchor.getUTCDay();
  const anchorDom = anchor.getUTCDate();
  const passes = (cand: Date) =>
    inclusive
      ? cand.getTime() >= after.getTime()
      : cand.getTime() > after.getTime();

  const start = new Date(after);
  start.setUTCHours(0, 0, 0, 0);

  for (let i = 0; i < 400; i++) {
    const day = new Date(start);
    day.setUTCDate(start.getUTCDate() + i);
    const weekday = day.getUTCDay();

    let valid = false;
    if (repeatType === 'daily') valid = true;
    else if (repeatType === 'weekly') valid = weekday === anchorWeekday;
    else if (repeatType === 'monthly') valid = day.getUTCDate() === anchorDom;
    else if (repeatType === 'custom')
      valid = weekDays.length === 0 ? true : weekDays.includes(weekday);

    if (!valid) continue;
    const cand = atUtc(day, hour, minute);
    if (passes(cand)) return cand.toISOString();
  }

  // Fallback improbable (p. ej. weekDays vacío en custom nunca válido).
  return atUtc(anchor, hour, minute).toISOString();
}
