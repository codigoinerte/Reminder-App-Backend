/**
 * Acceso a datos de schedules. Todo aislado por user_id (= número del dueño).
 *
 * Modelo multi-hora: un recordatorio (`schedules`) tiene N horas
 * (`schedule_times`). Cada hora lleva su propio estado de envío porque el
 * scheduler opera por hora, no por recordatorio.
 */
import { sql } from './db/client.js';
import { computeNextRun } from './scheduleTime.js';
import {
  rowToSchedule,
  type RepeatType,
  type Schedule,
  type ScheduleInput,
  type ScheduleRow,
  type ScheduleTimeInput,
  type ScheduleTimeRow,
} from './types.js';

function genId(): string {
  return `sch_${crypto.randomUUID()}`;
}

function genTimeId(): string {
  return `stime_${crypto.randomUUID()}`;
}

function statusFor(enabled: boolean): Schedule['status'] {
  return enabled ? 'scheduled' : 'disabled';
}

/**
 * Las variantes SOLO aplican a recordatorios repetitivos. En 'once' se ignoran
 * (vacías) para que el mensaje sea exactamente el que fijó el usuario.
 */
function variantsFor(input: ScheduleInput): string[] {
  if (input.repeatType === 'once') return [];
  return (input.messageVariants ?? [])
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/** Días de semana solo aplican a 'custom'; en otros tipos se guardan vacíos. */
function weekDaysFor(input: ScheduleInput): number[] {
  if (input.repeatType !== 'custom') return [];
  return (input.weekDays ?? [])
    .map((d) => Number(d))
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
}

/** Carga las horas de varios recordatorios agrupadas por schedule_id. */
async function timesByScheduleId(
  ids: string[]
): Promise<Map<string, ScheduleTimeRow[]>> {
  const map = new Map<string, ScheduleTimeRow[]>();
  if (ids.length === 0) return map;
  const rows = (await sql`
    SELECT * FROM schedule_times
    WHERE schedule_id = ANY(${ids})
    ORDER BY sort_order ASC
  `) as ScheduleTimeRow[];
  for (const r of rows) {
    const list = map.get(r.schedule_id) ?? [];
    list.push(r);
    map.set(r.schedule_id, list);
  }
  return map;
}

export async function listSchedules(userId: string): Promise<Schedule[]> {
  const rows = (await sql`
    SELECT * FROM schedules WHERE user_id = ${userId} ORDER BY schedule_date ASC
  `) as ScheduleRow[];
  const times = await timesByScheduleId(rows.map((r) => r.id));
  return rows.map((r) => rowToSchedule(r, times.get(r.id) ?? []));
}

/** Obtiene un schedule (con sus horas) validando que pertenezca al usuario. */
export async function getSchedule(
  userId: string,
  id: string
): Promise<Schedule | null> {
  const rows = (await sql`
    SELECT * FROM schedules WHERE id = ${id} AND user_id = ${userId}
  `) as ScheduleRow[];
  if (!rows[0]) return null;
  const times = (await sql`
    SELECT * FROM schedule_times WHERE schedule_id = ${id} ORDER BY sort_order ASC
  `) as ScheduleTimeRow[];
  return rowToSchedule(rows[0], times);
}

/**
 * Normaliza las horas del input: entero válido, mensaje propio solo si
 * sameMessage === false. Devuelve al menos... nada: la validación de ≥1 hora
 * vive en la ruta.
 */
function normalizeTimes(
  input: ScheduleInput
): { hour: number; minute: number; message: string | null }[] {
  const same = input.sameMessage ?? true;
  return (input.times ?? []).map((t: ScheduleTimeInput) => {
    const msg = same ? null : (t.message ?? '').trim() || null;
    return {
      hour: Math.max(0, Math.min(23, Math.trunc(Number(t.hour)))),
      minute: Math.max(0, Math.min(59, Math.trunc(Number(t.minute)))),
      message: msg,
    };
  });
}

export async function createSchedule(
  userId: string,
  input: ScheduleInput
): Promise<Schedule> {
  const id = genId();
  const variants = variantsFor(input);
  const weekDays = weekDaysFor(input);
  const sameMessage = input.sameMessage ?? true;
  const times = normalizeTimes(input);
  const now = new Date();

  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO schedules (
        id, user_id, title, message, contact_name, contact_number,
        schedule_date, repeat_type, week_days, same_message,
        enabled, status, message_variants
      ) VALUES (
        ${id}, ${userId}, ${input.title}, ${input.message}, ${input.contactName},
        ${input.contactNumber}, ${input.scheduleDate}, ${input.repeatType},
        ${weekDays}, ${sameMessage},
        ${input.enabled}, ${statusFor(input.enabled)}, ${variants}
      )
    `;
    let order = 0;
    for (const t of times) {
      const nextRunAt = computeNextRun({
        hour: t.hour,
        minute: t.minute,
        repeatType: input.repeatType,
        weekDays,
        anchorIso: input.scheduleDate,
        after: now,
        inclusive: true,
      });
      await tx`
        INSERT INTO schedule_times (
          id, schedule_id, sort_order, hour, minute, message,
          next_run_at, status
        ) VALUES (
          ${genTimeId()}, ${id}, ${order}, ${t.hour}, ${t.minute}, ${t.message},
          ${nextRunAt}, 'scheduled'
        )
      `;
      order++;
    }
  });

  return (await getSchedule(userId, id))!;
}

export async function updateSchedule(
  userId: string,
  id: string,
  input: ScheduleInput
): Promise<Schedule | null> {
  const current = await getSchedule(userId, id);
  if (!current) return null;

  const variants = variantsFor(input);
  const weekDays = weekDaysFor(input);
  const sameMessage = input.sameMessage ?? true;
  const times = normalizeTimes(input);
  const now = new Date();

  await sql.begin(async (tx) => {
    await tx`
      UPDATE schedules SET
        title            = ${input.title},
        message          = ${input.message},
        contact_name     = ${input.contactName},
        contact_number   = ${input.contactNumber},
        schedule_date    = ${input.scheduleDate},
        repeat_type      = ${input.repeatType},
        week_days        = ${weekDays},
        same_message     = ${sameMessage},
        enabled          = ${input.enabled},
        status           = ${statusFor(input.enabled)},
        message_variants = ${variants}
      WHERE id = ${id} AND user_id = ${userId}
    `;
    // Reemplazamos el set de horas (borra e inserta, recomputando next_run_at).
    await tx`DELETE FROM schedule_times WHERE schedule_id = ${id}`;
    let order = 0;
    for (const t of times) {
      const nextRunAt = computeNextRun({
        hour: t.hour,
        minute: t.minute,
        repeatType: input.repeatType,
        weekDays,
        anchorIso: input.scheduleDate,
        after: now,
        inclusive: true,
      });
      await tx`
        INSERT INTO schedule_times (
          id, schedule_id, sort_order, hour, minute, message,
          next_run_at, status
        ) VALUES (
          ${genTimeId()}, ${id}, ${order}, ${t.hour}, ${t.minute}, ${t.message},
          ${nextRunAt}, 'scheduled'
        )
      `;
      order++;
    }
  });

  return getSchedule(userId, id);
}

export async function setEnabled(
  userId: string,
  id: string,
  enabled: boolean
): Promise<Schedule | null> {
  const rows = (await sql`
    UPDATE schedules
    SET enabled = ${enabled}, status = ${statusFor(enabled)}
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING id
  `) as { id: string }[];
  if (!rows[0]) return null;
  return getSchedule(userId, id);
}

export async function deleteSchedule(
  userId: string,
  id: string
): Promise<void> {
  // schedule_times cae por ON DELETE CASCADE.
  await sql`DELETE FROM schedules WHERE id = ${id} AND user_id = ${userId}`;
}

export async function deleteAllForUser(userId: string): Promise<void> {
  await sql`DELETE FROM schedules WHERE user_id = ${userId}`;
}

/** Una hora lista para enviar, con los datos del recordatorio padre. */
export type DueTime = {
  timeId: string;
  scheduleId: string;
  userId: string;
  title: string;
  contactNumber: string;
  repeatType: RepeatType;
  weekDays: number[];
  anchorIso: string;
  baseMessage: string;
  slotMessage: string | null;
  messageVariants: string[];
  hour: number;
  minute: number;
  lastVariantIndex: number | null;
};

/**
 * Horas de TODOS los usuarios que ya deben enviarse. El desfase anti-baneo
 * (next_jitter_min) se suma a la hora ancla al comparar; la base no deriva.
 */
export async function findDueTimes(now: Date): Promise<DueTime[]> {
  const rows = (await sql`
    SELECT
      st.id AS time_id, st.schedule_id, st.hour, st.minute,
      st.message AS slot_message, st.last_variant_index,
      s.user_id, s.title, s.contact_number, s.repeat_type, s.week_days,
      s.schedule_date, s.message AS base_message, s.message_variants
    FROM schedule_times st
    JOIN schedules s ON s.id = st.schedule_id
    WHERE s.enabled = true
      AND st.status = 'scheduled'
      AND st.next_run_at + make_interval(mins => st.next_jitter_min) <= ${now.toISOString()}
    ORDER BY st.next_run_at ASC
  `) as any[];
  return rows.map((r) => ({
    timeId: r.time_id,
    scheduleId: r.schedule_id,
    userId: r.user_id,
    title: r.title,
    contactNumber: r.contact_number,
    repeatType: r.repeat_type as RepeatType,
    weekDays: r.week_days ?? [],
    anchorIso: new Date(r.schedule_date).toISOString(),
    baseMessage: r.base_message,
    slotMessage: r.slot_message,
    messageVariants: r.message_variants ?? [],
    hour: r.hour,
    minute: r.minute,
    lastVariantIndex: r.last_variant_index,
  }));
}

/**
 * Marca el resultado del envío de UNA hora. Para repetitivos avanza a la
 * próxima fecha y guarda el índice de variante usado y el nuevo jitter. Para
 * 'once' solo fija el estado final.
 */
export async function markTimeSent(
  timeId: string,
  result: {
    nextRunAt: string | null;
    ok: boolean;
    usedVariantIndex?: number | null;
    nextJitterMin?: number;
  }
): Promise<void> {
  const { nextRunAt, ok, usedVariantIndex = null, nextJitterMin = 0 } = result;
  if (nextRunAt) {
    await sql`
      UPDATE schedule_times
      SET next_run_at = ${nextRunAt},
          status = 'scheduled',
          last_sent_at = now(),
          last_variant_index = ${usedVariantIndex},
          next_jitter_min = ${nextJitterMin}
      WHERE id = ${timeId}
    `;
  } else {
    await sql`
      UPDATE schedule_times
      SET status = ${ok ? 'sent' : 'failed'}, last_sent_at = now()
      WHERE id = ${timeId}
    `;
  }
}
