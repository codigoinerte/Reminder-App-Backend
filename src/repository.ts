/**
 * Acceso a datos de schedules. Todo aislado por user_id (= número del dueño).
 *
 * Modelo multi-hora: un recordatorio (`schedules`) tiene N horas
 * (`schedule_times`). Cada hora lleva su propio estado de envío porque el
 * scheduler opera por hora, no por recordatorio.
 */
import type { TransactionSql } from 'postgres';
import { sql } from './db/client.js';
import { computeNextRun } from './scheduleTime.js';
import {
  rowToSchedule,
  type DeliveryStatus,
  type LastDelivery,
  type RecipientInput,
  type RecipientKind,
  type RepeatType,
  type Schedule,
  type ScheduleInput,
  type ScheduleRecipient,
  type ScheduleRow,
  type ScheduleTimeInput,
  type ScheduleTimeRow,
} from './types.js';

function genId(): string {
  return `sch_${crypto.randomUUID()}`;
}

function genRecipientId(): string {
  return `srcp_${crypto.randomUUID()}`;
}

function genDeliveryId(): string {
  return `dlv_${crypto.randomUUID()}`;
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

type RecipientRow = {
  id: string;
  schedule_id: string;
  kind: RecipientKind;
  jid: string;
  name: string;
  personalize: boolean;
  sort_order: number;
};

/**
 * Destinatarios de varios recordatorios, cada uno con el resultado de su última entrega
 * (para mostrar «enviado» o el error en la web).
 */
async function recipientsByScheduleId(ids: string[]): Promise<Map<string, ScheduleRecipient[]>> {
  const map = new Map<string, ScheduleRecipient[]>();
  if (ids.length === 0) return map;
  const rows = (await sql`
    SELECT * FROM schedule_recipients WHERE schedule_id = ANY(${ids}) ORDER BY sort_order ASC
  `) as RecipientRow[];
  const lastRows = (await sql`
    SELECT DISTINCT ON (schedule_id, jid)
           schedule_id, jid, status, error, COALESCE(sent_at, send_at) AS at
    FROM schedule_deliveries
    WHERE schedule_id = ANY(${ids}) AND status <> 'canceled'
    ORDER BY schedule_id, jid, created_at DESC
  `) as { schedule_id: string; jid: string; status: DeliveryStatus; error: string | null; at: Date }[];
  const last = new Map<string, LastDelivery>();
  for (const l of lastRows) {
    last.set(`${l.schedule_id}|${l.jid}`, { status: l.status, error: l.error, at: new Date(l.at).toISOString() });
  }
  for (const r of rows) {
    const list = map.get(r.schedule_id) ?? [];
    list.push({
      type: r.kind,
      id: r.jid,
      name: r.name,
      personalize: r.personalize,
      lastDelivery: last.get(`${r.schedule_id}|${r.jid}`) ?? null,
    });
    map.set(r.schedule_id, list);
  }
  return map;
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
  const ids = rows.map((r) => r.id);
  const [times, recipients] = await Promise.all([timesByScheduleId(ids), recipientsByScheduleId(ids)]);
  return rows.map((r) => rowToSchedule(r, times.get(r.id) ?? [], recipients.get(r.id) ?? []));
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
  const recipients = (await recipientsByScheduleId([id])).get(id) ?? [];
  return rowToSchedule(rows[0], times, recipients);
}

/**
 * Destinatarios a guardar. Con `recipients` (web) se usan tal cual. Sin él (app antigua) se
 * parte de `contactNumber`/`contactName`, y al EDITAR solo se reemplaza el primero si es una
 * persona: los demás destinatarios (y cualquier grupo) se conservan intactos.
 */
function resolveRecipients(
  input: ScheduleInput,
  current: ScheduleRecipient[] = []
): RecipientInput[] {
  if (input.recipients) return input.recipients;
  const legacy: RecipientInput = {
    type: 'contact',
    id: input.contactNumber,
    name: input.contactName,
    personalize: false,
  };
  if (current.length === 0) return [legacy];
  const [first, ...rest] = current;
  const keep = ({ type, id, name, personalize }: ScheduleRecipient): RecipientInput => ({ type, id, name, personalize });
  if (first.type !== 'contact') return current.map(keep);
  return [{ ...legacy, personalize: first.personalize }, ...rest.map(keep)];
}

async function writeRecipients(
  tx: TransactionSql,
  scheduleId: string,
  recipients: RecipientInput[]
): Promise<void> {
  await tx`DELETE FROM schedule_recipients WHERE schedule_id = ${scheduleId}`;
  let order = 0;
  for (const r of recipients) {
    await tx`
      INSERT INTO schedule_recipients (id, schedule_id, kind, jid, name, personalize, sort_order)
      VALUES (${genRecipientId()}, ${scheduleId}, ${r.type}, ${r.id}, ${r.name}, ${r.personalize}, ${order})
    `;
    order++;
  }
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
  const recipients = resolveRecipients(input);
  const primary = recipients[0];
  const now = new Date();

  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO schedules (
        id, user_id, title, message, contact_name, contact_number,
        schedule_date, repeat_type, week_days, same_message,
        enabled, status, message_variants
      ) VALUES (
        ${id}, ${userId}, ${input.title}, ${input.message}, ${primary.name},
        ${primary.id}, ${input.scheduleDate}, ${input.repeatType},
        ${weekDays}, ${sameMessage},
        ${input.enabled}, ${statusFor(input.enabled)}, ${variants}
      )
    `;
    await writeRecipients(tx, id, recipients);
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
  const recipients = resolveRecipients(input, current.recipients);
  const primary = recipients[0];
  const now = new Date();

  await sql.begin(async (tx) => {
    await tx`
      UPDATE schedules SET
        title            = ${input.title},
        message          = ${input.message},
        contact_name     = ${primary.name},
        contact_number   = ${primary.id},
        schedule_date    = ${input.scheduleDate},
        repeat_type      = ${input.repeatType},
        week_days        = ${weekDays},
        same_message     = ${sameMessage},
        enabled          = ${input.enabled},
        status           = ${statusFor(input.enabled)},
        message_variants = ${variants}
      WHERE id = ${id} AND user_id = ${userId}
    `;
    await writeRecipients(tx, id, recipients);
    // Lo que estaba por enviarse con la configuración anterior ya no vale.
    await tx`
      UPDATE schedule_deliveries SET status = 'canceled'
      WHERE schedule_id = ${id} AND status = 'pending'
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
  if (!enabled) {
    await sql`
      UPDATE schedule_deliveries SET status = 'canceled'
      WHERE schedule_id = ${id} AND status = 'pending'
    `;
  }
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
  repeatType: RepeatType;
  weekDays: number[];
  anchorIso: string;
  baseMessage: string;
  slotMessage: string | null;
  messageVariants: string[];
  hour: number;
  minute: number;
  lastVariantIndex: number | null;
  /** Cuándo le tocaba (próximo disparo + desfase anti-baneo). */
  dueAt: Date;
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
      s.user_id, s.title, s.repeat_type, s.week_days,
      s.schedule_date, s.message AS base_message, s.message_variants,
      st.next_run_at + make_interval(mins => st.next_jitter_min) AS due_at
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
    repeatType: r.repeat_type as RepeatType,
    weekDays: r.week_days ?? [],
    anchorIso: new Date(r.schedule_date).toISOString(),
    baseMessage: r.base_message,
    slotMessage: r.slot_message,
    messageVariants: r.message_variants ?? [],
    hour: r.hour,
    minute: r.minute,
    lastVariantIndex: r.last_variant_index,
    dueAt: new Date(r.due_at),
  }));
}

/** Destinatarios de un recordatorio, en orden. */
export async function listRecipients(scheduleId: string): Promise<RecipientInput[]> {
  const rows = (await sql`
    SELECT kind, jid, name, personalize FROM schedule_recipients
    WHERE schedule_id = ${scheduleId} ORDER BY sort_order ASC
  `) as { kind: RecipientKind; jid: string; name: string; personalize: boolean }[];
  return rows.map((r) => ({ type: r.kind, id: r.jid, name: r.name, personalize: r.personalize }));
}

/** Una entrega por crear: un mensaje (ya con {nombre} resuelto) a un destinatario. */
export type NewDelivery = {
  kind: RecipientKind;
  jid: string;
  name: string;
  text: string;
  sendAt: Date;
  /** 'skipped' si el ciclo ya venció y no debe enviarse (por defecto 'pending'). */
  status?: 'pending' | 'skipped';
  error?: string;
};

/**
 * Cierra el ciclo de UNA hora y crea sus entregas, todo en una transacción: avanza a la
 * próxima fecha (repetitivos) o la da por despachada ('once'), y encola un envío por
 * destinatario. El ciclo avanza aunque luego un envío falle: un error nunca detiene la serie.
 * Devuelve false si otra ejecución ya la había despachado.
 */
export async function dispatchTime(
  d: { timeId: string; scheduleId: string; userId: string },
  result: { nextRunAt: string | null; usedVariantIndex: number | null; nextJitterMin: number },
  deliveries: NewDelivery[]
): Promise<boolean> {
  return sql.begin(async (tx) => {
    const moved = result.nextRunAt
      ? ((await tx`
          UPDATE schedule_times
          SET next_run_at = ${result.nextRunAt}, status = 'scheduled', last_sent_at = now(),
              last_variant_index = ${result.usedVariantIndex}, next_jitter_min = ${result.nextJitterMin}
          WHERE id = ${d.timeId} AND status = 'scheduled'
          RETURNING id
        `) as { id: string }[])
      : ((await tx`
          UPDATE schedule_times SET status = 'sent', last_sent_at = now()
          WHERE id = ${d.timeId} AND status = 'scheduled'
          RETURNING id
        `) as { id: string }[]);
    if (!moved[0]) return false;
    for (const x of deliveries) {
      await tx`
        INSERT INTO schedule_deliveries (id, schedule_id, time_id, user_id, kind, jid, name, text, send_at, status, error)
        VALUES (${genDeliveryId()}, ${d.scheduleId}, ${d.timeId}, ${d.userId}, ${x.kind}, ${x.jid},
                ${x.name}, ${x.text}, ${x.sendAt.toISOString()}, ${x.status ?? 'pending'}, ${x.error ?? null})
      `;
    }
    return true;
  });
}

/** Entrega lista para enviarse. */
export type DueDelivery = {
  id: string;
  scheduleId: string;
  userId: string;
  title: string;
  kind: RecipientKind;
  jid: string;
  name: string;
  text: string;
  attempts: number;
};

/** Entregas pendientes cuya hora ya llegó (solo de recordatorios activos). */
export async function findDueDeliveries(now: Date, limit = 200): Promise<DueDelivery[]> {
  const rows = (await sql`
    SELECT d.id, d.schedule_id, d.user_id, s.title, d.kind, d.jid, d.name, d.text, d.attempts
    FROM schedule_deliveries d
    JOIN schedules s ON s.id = d.schedule_id
    WHERE d.status = 'pending' AND d.send_at <= ${now.toISOString()} AND s.enabled = true
    ORDER BY d.send_at ASC
    LIMIT ${limit}
  `) as any[];
  return rows.map((r) => ({
    id: r.id,
    scheduleId: r.schedule_id,
    userId: r.user_id,
    title: r.title,
    kind: r.kind,
    jid: r.jid,
    name: r.name,
    text: r.text,
    attempts: r.attempts,
  }));
}

/** Reserva la entrega para enviarla (evita duplicados). false si otro proceso ya la tomó. */
export async function claimDelivery(id: string): Promise<boolean> {
  const rows = (await sql`
    UPDATE schedule_deliveries SET status = 'sending'
    WHERE id = ${id} AND status = 'pending' RETURNING id
  `) as { id: string }[];
  return rows.length > 0;
}

/** Guarda el resultado de un intento. Para reintentar: status 'pending' con un nuevo sendAt. */
export async function finishDelivery(
  id: string,
  r: { status: DeliveryStatus; error?: string | null; attempts: number; sendAt?: Date }
): Promise<void> {
  await sql`
    UPDATE schedule_deliveries SET
      status   = ${r.status},
      error    = ${r.error ?? null},
      attempts = ${r.attempts},
      send_at  = COALESCE(${r.sendAt ? r.sendAt.toISOString() : null}::timestamptz, send_at),
      sent_at  = CASE WHEN ${r.status} = 'sent' THEN now() ELSE sent_at END
    WHERE id = ${id}
  `;
}

/** Descarta las pendientes que llevan demasiado esperando (WhatsApp desconectado, etc.). */
export async function expireStaleDeliveries(cutoff: Date): Promise<number> {
  const rows = (await sql`
    UPDATE schedule_deliveries
    SET status = 'skipped', error = 'No se envió a tiempo (WhatsApp desconectado)'
    WHERE status = 'pending' AND send_at < ${cutoff.toISOString()}
    RETURNING id
  `) as { id: string }[];
  return rows.length;
}

/** Al arrancar: lo que quedó «enviándose» pudo o no haber salido; no se reenvía para no duplicar. */
export async function failInterruptedDeliveries(): Promise<number> {
  const rows = (await sql`
    UPDATE schedule_deliveries
    SET status = 'failed', error = 'Interrumpido por un reinicio del servicio'
    WHERE status = 'sending' RETURNING id
  `) as { id: string }[];
  return rows.length;
}

/** Borra el historial de entregas antiguo. */
export async function purgeOldDeliveries(days = 30): Promise<void> {
  await sql`DELETE FROM schedule_deliveries WHERE created_at < now() - make_interval(days => ${days})`;
}
