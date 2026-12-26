/** Horario en que un contacto recibe respuestas automáticas, en la zona horaria del usuario. */
export type AutoSchedule = {
  /** 0 = domingo … 6 = sábado. */
  days: number[];
  /** «HH:MM». Si `to` es menor que `from`, termina al día siguiente. */
  from: string;
  to: string;
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function local(now: Date, timezone: string | null): { day: number; minute: number } {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  let parts;
  try {
    parts = format(timezone ?? 'America/Lima');
  } catch {
    parts = format('America/Lima');
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { day: DAYS.indexOf(get('weekday')), minute: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** Sin horario = siempre. */
export function isWithin(schedule: AutoSchedule | null, now: Date, timezone: string | null): boolean {
  if (!schedule) return true;
  const { day, minute } = local(now, timezone);
  const from = minutes(schedule.from);
  const to = minutes(schedule.to);
  const on = (d: number) => schedule.days.includes((d + 7) % 7);
  if (from < to) return on(day) && minute >= from && minute < to;
  return (on(day) && minute >= from) || (on(day - 1) && minute < to);
}
