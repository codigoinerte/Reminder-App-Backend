/**
 * Esquemas de validación de entrada (zod). Defensa en profundidad: las consultas SQL ya van
 * parametrizadas, pero aquí se acota el tipo, el largo y el formato de todo lo que llega.
 *
 * Los límites coinciden con reminder-web/src/lib/limits.ts.
 */
import { z } from 'zod';
import { normalizePhone } from './config.js';
import { MAX_RECIPIENTS } from './delivery.js';
import { isCommonPassword, PASSWORD_MAX_BYTES, PASSWORD_MIN } from './security/passwords.js';

export const LIMITS = {
  title: 100,
  message: 1000,
  contactName: 100,
  times: 10,
  variants: 10,
} as const;

/** Número de WhatsApp: se normaliza (9 dígitos de Perú -> 51 + dígitos) y debe tener 10–15 dígitos. */
export const phoneSchema = z.preprocess(
  (v) => (typeof v === 'string' || typeof v === 'number' ? normalizePhone(v) : ''),
  z.string().regex(/^\d{10,15}$/, 'Número inválido')
);

/** Contraseña NUEVA (registro y recuperación): largo, bytes y lista de comunes. */
export const newPasswordSchema = z
  .string('La contraseña es obligatoria')
  .min(PASSWORD_MIN, `La contraseña debe tener al menos ${PASSWORD_MIN} caracteres`)
  .refine(
    (v) => Buffer.byteLength(v, 'utf8') <= PASSWORD_MAX_BYTES,
    `La contraseña es demasiado larga (máximo ${PASSWORD_MAX_BYTES} bytes)`
  )
  .refine((v) => !isCommonPassword(v), 'Esa contraseña es muy común. Elige otra más difícil de adivinar.');

/** Contraseña al iniciar sesión: sin política (solo se compara), pero con tope de tamaño. */
const loginPasswordSchema = z.string('La contraseña es obligatoria').min(1, 'La contraseña es obligatoria').max(256);

export const loginSchema = z.object({ number: phoneSchema, password: loginPasswordSchema });
export const registerSchema = z.object({ number: phoneSchema, password: newPasswordSchema });
export const numberOnlySchema = z.object({ number: phoneSchema });
export const resetSchema = z.object({
  number: phoneSchema,
  code: z.string('El código es obligatorio').regex(/^\d{6}$/, 'El código tiene 6 dígitos'),
  password: newPasswordSchema,
});

const hour = z.coerce.number('Hora inválida').int('Hora inválida').min(0, 'hour debe estar entre 0 y 23').max(23, 'hour debe estar entre 0 y 23');
const minute = z.coerce.number('Minuto inválido').int('Minuto inválido').min(0, 'minute debe estar entre 0 y 59').max(59, 'minute debe estar entre 0 y 59');
const text = (max: number, what: string) =>
  z.string(`${what} es obligatorio`).trim().min(1, `${what} es obligatorio`).max(max, `${what} no puede superar ${max} caracteres`);

/** JID de grupo: dígitos (y un guion en los antiguos) + @g.us. */
const GROUP_JID = /^\d{8,20}(-\d{4,20})?@g\.us$/;

const recipientSchema = z
  .object({
    type: z.enum(['contact', 'group'], 'Tipo de destinatario inválido'),
    id: z.string('Falta el destinatario').trim().max(60, 'Destinatario inválido'),
    name: z.string().trim().max(LIMITS.contactName, `El nombre no puede superar ${LIMITS.contactName} caracteres`).default(''),
    personalize: z.boolean().default(false),
  })
  .superRefine((r, ctx) => {
    const ok = r.type === 'group' ? GROUP_JID.test(r.id) : /^\d{10,15}$/.test(normalizePhone(r.id));
    if (!ok) ctx.addIssue({ code: 'custom', message: r.type === 'group' ? 'Grupo inválido' : 'Número inválido', path: ['id'] });
  })
  .transform((r) => (r.type === 'contact' ? { ...r, id: normalizePhone(r.id) } : r));

export const scheduleSchema = z
  .object({
    title: text(LIMITS.title, 'title'),
    message: text(LIMITS.message, 'message'),
    contactName: z.string().trim().max(LIMITS.contactName, `contactName no puede superar ${LIMITS.contactName} caracteres`).default(''),
    // Con `recipients` (web) no hace falta; la app antigua solo envía contactNumber/contactName.
    contactNumber: z.unknown().optional(),
    recipients: z
      .array(recipientSchema, 'recipients debe ser una lista')
      .min(1, 'Elige al menos un destinatario')
      .max(MAX_RECIPIENTS, `Máximo ${MAX_RECIPIENTS} destinatarios por recordatorio`)
      .refine((l) => new Set(l.map((r) => `${r.type}:${r.id}`)).size === l.length, 'Hay destinatarios repetidos')
      .optional(),
    scheduleDate: z
      .string('scheduleDate es obligatorio')
      .refine((v) => !Number.isNaN(Date.parse(v)), 'scheduleDate debe ser una fecha ISO válida')
      .transform((v) => new Date(v).toISOString()),
    repeatType: z
      .enum(['once', 'daily', 'weekly', 'monthly', 'custom'], 'repeatType inválido')
      .default('once'),
    enabled: z.boolean().default(true),
    weekDays: z
      .array(z.coerce.number().int().min(0, 'weekDays debe contener enteros de 0 (domingo) a 6 (sábado)').max(6, 'weekDays debe contener enteros de 0 (domingo) a 6 (sábado)'))
      .max(7, 'weekDays tiene demasiados días')
      .default([]),
    sameMessage: z.boolean().default(true),
    times: z
      .array(
        z.object({
          hour,
          minute,
          message: z.string().max(LIMITS.message, `El mensaje de una hora no puede superar ${LIMITS.message} caracteres`).nullish().transform((v) => v ?? null),
        }),
        'Se requiere al menos una hora (times)'
      )
      .min(1, 'Se requiere al menos una hora (times)')
      .max(LIMITS.times, `Máximo ${LIMITS.times} horas por recordatorio`),
    messageVariants: z
      .array(z.string().max(LIMITS.message, `Cada variante no puede superar ${LIMITS.message} caracteres`))
      .max(LIMITS.variants, `Máximo ${LIMITS.variants} variantes`)
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.repeatType === 'custom' && v.weekDays.length === 0) {
      ctx.addIssue({ code: 'custom', message: "repeatType 'custom' requiere al menos un día (weekDays)", path: ['weekDays'] });
    }
    if (!v.recipients) {
      const n = phoneSchema.safeParse(v.contactNumber);
      if (!n.success) {
        ctx.addIssue({
          code: 'custom',
          message: v.contactNumber === undefined ? 'Elige al menos un destinatario' : 'Número inválido',
          path: ['contactNumber'],
        });
      }
    }
  })
  // El primer destinatario es también contactNumber/contactName (compatibilidad con la app).
  .transform(({ contactNumber, ...v }) => {
    const first = v.recipients?.[0];
    return {
      ...v,
      contactNumber: first ? first.id : (phoneSchema.parse(contactNumber) as string),
      contactName: first ? first.name : v.contactName,
    };
  });

export const enabledSchema = z.object({ enabled: z.boolean('enabled debe ser boolean') });

export type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** Valida y devuelve el primer error en español (nunca detalles internos). */
export function parse<S extends z.ZodType>(schema: S, data: unknown): ParseResult<z.output<S>> {
  const r = schema.safeParse(data ?? {});
  if (r.success) return { ok: true, data: r.data };
  return { ok: false, error: r.error.issues[0]?.message ?? 'Datos inválidos' };
}
