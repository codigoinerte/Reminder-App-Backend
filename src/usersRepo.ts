/**
 * Acceso a la tabla `users`. Una fila por NÚMERO de WhatsApp (la identidad).
 */
import { sql } from './db/client.js';

export type UserRecord = {
  id: string; // = phone
  phone: string;
  instanceName: string;
  instanceId: string | null;
  instanceHash: string | null;
  passwordHash: string | null;
  timezone: string | null;
  theme: string | null;
};

type UserRow = {
  id: string;
  phone: string;
  instance_name: string;
  instance_id: string | null;
  instance_hash: string | null;
  password_hash: string | null;
  timezone: string | null;
  theme: string | null;
};

function rowToUser(r: UserRow): UserRecord {
  return {
    id: r.id,
    phone: r.phone,
    instanceName: r.instance_name,
    instanceId: r.instance_id,
    instanceHash: r.instance_hash,
    passwordHash: r.password_hash,
    timezone: r.timezone,
    theme: r.theme,
  };
}

export async function getByPhone(phone: string): Promise<UserRecord | null> {
  const rows = (await sql`SELECT * FROM users WHERE id = ${phone}`) as UserRow[];
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function getByInstanceName(instanceName: string): Promise<UserRecord | null> {
  const rows = (await sql`SELECT * FROM users WHERE instance_name = ${instanceName} LIMIT 2`) as UserRow[];
  // Dos usuarios con la misma instancia sería un error de datos: mejor no atender a ninguno.
  return rows.length === 1 ? rowToUser(rows[0]) : null;
}

/**
 * Crea/actualiza la instancia del usuario tras pedir el pairing code.
 * No toca la contraseña (eso es paso aparte).
 */
export async function upsertInstance(data: {
  phone: string;
  instanceName: string;
  instanceId?: string | null;
  instanceHash?: string | null;
}): Promise<void> {
  await sql`
    INSERT INTO users (id, phone, instance_name, instance_id, instance_hash)
    VALUES (${data.phone}, ${data.phone}, ${data.instanceName},
            ${data.instanceId ?? null}, ${data.instanceHash ?? null})
    ON CONFLICT (id) DO UPDATE SET
      instance_name = EXCLUDED.instance_name,
      instance_id   = COALESCE(EXCLUDED.instance_id, users.instance_id),
      instance_hash = COALESCE(EXCLUDED.instance_hash, users.instance_hash)
  `;
}

export async function setPassword(
  phone: string,
  passwordHash: string
): Promise<void> {
  await sql`UPDATE users SET password_hash = ${passwordHash} WHERE id = ${phone}`;
}

/** Estado del código de recuperación de una cuenta. */
export type ResetState = { codeHash: string | null; expiresAt: Date | null; attempts: number };

export async function saveResetCode(phone: string, codeHash: string, expiresAt: Date): Promise<void> {
  await sql`
    UPDATE users
       SET reset_code_hash = ${codeHash}, reset_expires_at = ${expiresAt}, reset_attempts = 0
     WHERE id = ${phone}`;
}

export async function getResetState(phone: string): Promise<ResetState | null> {
  const rows = (await sql`
    SELECT reset_code_hash, reset_expires_at, reset_attempts FROM users WHERE id = ${phone}`) as {
    reset_code_hash: string | null;
    reset_expires_at: Date | null;
    reset_attempts: number;
  }[];
  const r = rows[0];
  if (!r) return null;
  return { codeHash: r.reset_code_hash, expiresAt: r.reset_expires_at, attempts: r.reset_attempts };
}

/** Cuenta un intento de verificación (atómico) y devuelve el total; 0 si no hay código activo. */
export async function bumpResetAttempts(phone: string): Promise<number> {
  const rows = (await sql`
    UPDATE users SET reset_attempts = reset_attempts + 1
     WHERE id = ${phone} AND reset_code_hash IS NOT NULL
    RETURNING reset_attempts`) as { reset_attempts: number }[];
  return rows[0]?.reset_attempts ?? 0;
}

export async function clearResetCode(phone: string): Promise<void> {
  await sql`
    UPDATE users
       SET reset_code_hash = NULL, reset_expires_at = NULL, reset_attempts = 0
     WHERE id = ${phone}`;
}

export async function hasPassword(phone: string): Promise<boolean> {
  const u = await getByPhone(phone);
  return !!u?.passwordHash;
}

export async function deleteUser(phone: string): Promise<void> {
  await sql`DELETE FROM users WHERE id = ${phone}`;
}

/** Todos los usuarios (para el scheduler multi-usuario). */
export async function listAll(): Promise<UserRecord[]> {
  const rows = (await sql`SELECT * FROM users`) as UserRow[];
  return rows.map(rowToUser);
}
