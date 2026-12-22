/**
 * Tipos del backend. La forma de `Schedule` (camelCase) coincide con lo que
 * la app espera. Las filas de Postgres vienen en snake_case y se mapean.
 */

export type RepeatType = 'once' | 'daily' | 'weekly' | 'monthly' | 'custom';
export type ScheduleStatus = 'scheduled' | 'sent' | 'failed' | 'disabled';

/** A quién se envía: una persona (id = número 51999999999) o un grupo (id = JID `…@g.us`). */
export type RecipientKind = 'contact' | 'group';

/** Destinatario tal como llega en la petición. */
export type RecipientInput = {
  type: RecipientKind;
  id: string;
  name: string;
  /** Si true, `{nombre}` del mensaje se reemplaza por el primer nombre; si no, se quita. */
  personalize: boolean;
};

/** Estado de una entrega (un mensaje a un destinatario en un ciclo). */
export type DeliveryStatus =
  | 'pending' // esperando su hora (o a que WhatsApp se reconecte)
  | 'sending'
  | 'sent'
  | 'failed'
  | 'skipped' // venció esperando (WhatsApp desconectado demasiado tiempo)
  | 'canceled'; // el recordatorio se editó o se pausó antes de enviarse

export type LastDelivery = {
  status: DeliveryStatus;
  error: string | null;
  /** Cuándo se envió, o cuándo le tocaba si aún no. */
  at: string;
};

export type ScheduleRecipient = RecipientInput & { lastDelivery: LastDelivery | null };

/** Una hora programada dentro de un recordatorio (fila de schedule_times). */
export type ScheduleTime = {
  id: string;
  sortOrder: number;
  hour: number; // 0–23
  minute: number; // 0–59
  /** Texto propio de esta hora. NULL => usa el mensaje base del recordatorio. */
  message: string | null;
};

export type Schedule = {
  id: string;
  userId: string;
  title: string;
  message: string;
  contactName: string;
  contactNumber: string;
  /** ISO. Fecha ancla / de inicio (y hora exacta en el caso 'once'). */
  scheduleDate: string;
  repeatType: RepeatType;
  /** Días de semana (0=domingo..6=sábado). Solo aplica a repeatType 'custom'. */
  weekDays: number[];
  /** Si true, todas las horas usan `message`; si false, cada hora su propio texto. */
  sameMessage: boolean;
  /** Horas programadas (≥1). Cada una con su estado propio en el scheduler. */
  times: ScheduleTime[];
  enabled: boolean;
  status: ScheduleStatus;
  /** Textos alternativos (solo repetitivos). Pool junto con `message`. */
  messageVariants: string[];
  /** Destinatarios (≥1). `contactName`/`contactNumber` son el primero (compatibilidad con la app). */
  recipients: ScheduleRecipient[];
  lastSentAt: string | null;
  createdAt: string;
};

export type ScheduleRow = {
  id: string;
  user_id: string;
  title: string;
  message: string;
  contact_name: string;
  contact_number: string;
  schedule_date: string | Date;
  repeat_type: RepeatType;
  week_days: number[] | null;
  same_message: boolean;
  enabled: boolean;
  status: ScheduleStatus;
  message_variants: string[] | null;
  last_variant_index: number | null;
  next_jitter_min: number | null;
  last_sent_at: string | Date | null;
  created_at: string | Date;
};

export type ScheduleTimeRow = {
  id: string;
  schedule_id: string;
  sort_order: number;
  hour: number;
  minute: number;
  message: string | null;
  next_run_at: string | Date;
  status: ScheduleStatus;
  last_variant_index: number | null;
  next_jitter_min: number | null;
  last_sent_at: string | Date | null;
};

const toIso = (v: string | Date | null): string | null =>
  v == null ? null : new Date(v).toISOString();

export function rowToScheduleTime(r: ScheduleTimeRow): ScheduleTime {
  return {
    id: r.id,
    sortOrder: r.sort_order,
    hour: r.hour,
    minute: r.minute,
    message: r.message,
  };
}

export function rowToSchedule(
  r: ScheduleRow,
  times: ScheduleTimeRow[] = [],
  recipients: ScheduleRecipient[] = []
): Schedule {
  return {
    id: r.id,
    userId: r.user_id,
    title: r.title,
    message: r.message,
    contactName: r.contact_name,
    contactNumber: r.contact_number,
    scheduleDate: toIso(r.schedule_date)!,
    repeatType: r.repeat_type,
    weekDays: r.week_days ?? [],
    sameMessage: r.same_message ?? true,
    times: times
      .slice()
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(rowToScheduleTime),
    enabled: r.enabled,
    status: r.status,
    messageVariants: r.message_variants ?? [],
    recipients,
    lastSentAt: toIso(r.last_sent_at),
    createdAt: toIso(r.created_at)!,
  };
}

/** Una hora en el payload de creación/edición. */
export type ScheduleTimeInput = {
  hour: number;
  minute: number;
  /** Override opcional; solo se usa si sameMessage === false. */
  message?: string | null;
};

export type ScheduleInput = {
  title: string;
  message: string;
  contactName: string;
  contactNumber: string;
  scheduleDate: string;
  repeatType: RepeatType;
  enabled: boolean;
  /** Días de semana (0–6); obligatorio y no vacío si repeatType === 'custom'. */
  weekDays?: number[];
  /** Toggle "mismo mensaje en todas las horas" (default true). */
  sameMessage?: boolean;
  /** Horas del recordatorio (≥1 obligatorio). */
  times: ScheduleTimeInput[];
  /** Textos alternativos opcionales (solo se usan si repeatType ≠ 'once'). */
  messageVariants?: string[];
  /**
   * Destinatarios. Si falta (app antigua) se usa solo `contactNumber`/`contactName`, y al
   * editar solo se toca el primero: los demás destinatarios se conservan.
   */
  recipients?: RecipientInput[];
};
