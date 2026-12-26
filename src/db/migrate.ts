/**
 * Migración multi-usuario. Idempotente: se puede correr varias veces.
 *
 * Modelo:
 *  - users: una fila por NÚMERO de WhatsApp (la identidad). Guarda la instancia
 *    de Evolution (whatsapp-scheduler-{numero}) y el hash de la contraseña.
 *  - schedules: cada recordatorio pertenece a un user_id (= número del dueño).
 */
import { sql } from './client.js';

async function migrate() {
  // --- users ---
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,          -- el número, ej: 51930299310
      phone         TEXT NOT NULL,
      instance_name TEXT NOT NULL,
      instance_id   TEXT,
      instance_hash TEXT,
      password_hash TEXT,
      timezone      TEXT,
      theme         TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;

  // Si la tabla users venía del modelo viejo (singleton), aseguramos columnas.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS instance_name TEXT;`;

  // Recuperación de contraseña: se guarda solo el HMAC del código de 6 dígitos que llega
  // al WhatsApp de la cuenta, su vencimiento y los intentos de verificación gastados.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_code_hash TEXT;`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_expires_at TIMESTAMPTZ;`;
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_attempts INT NOT NULL DEFAULT 0;`;

  // Limpiamos la fila singleton del modelo anterior si existe (no aplica al
  // nuevo esquema y no tiene número/contraseña).
  await sql`DELETE FROM users WHERE id = 'local-user';`;

  // --- schedules ---
  await sql`
    CREATE TABLE IF NOT EXISTS schedules (
      id             TEXT PRIMARY KEY,
      user_id        TEXT NOT NULL DEFAULT '',
      title          TEXT NOT NULL,
      message        TEXT NOT NULL,
      contact_name   TEXT NOT NULL,
      contact_number TEXT NOT NULL,
      schedule_date  TIMESTAMPTZ NOT NULL,
      repeat_type    TEXT NOT NULL DEFAULT 'once',
      enabled        BOOLEAN NOT NULL DEFAULT true,
      status         TEXT NOT NULL DEFAULT 'scheduled',
      message_variants    TEXT[] NOT NULL DEFAULT '{}',
      last_variant_index  INTEGER,
      next_jitter_min     INTEGER NOT NULL DEFAULT 0,
      last_sent_at   TIMESTAMPTZ,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  // Para BD que ya tenía schedules sin user_id.
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT '';`;

  // --- Multi-hora + días personalizados ---
  // week_days: días de la semana (0=domingo..6=sábado) en los que dispara el
  //   recordatorio cuando repeat_type = 'custom'. Vacío para los demás tipos.
  // same_message: si true, todas las horas usan el mensaje base; si false, cada
  //   hora puede tener su propio texto (columna message de schedule_times).
  // schedule_date se conserva como FECHA ANCLA (caso 'once' y fecha de inicio).
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS week_days INT[] NOT NULL DEFAULT '{}';`;
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS same_message BOOLEAN NOT NULL DEFAULT true;`;

  // --- Anti-baneo (solo aplica a recordatorios repetitivos) ---
  // message_variants: textos alternativos; junto con `message` forman el pool
  //   del que el scheduler elige uno al azar en cada envío para no repetir
  //   siempre el mismo texto (huella de bot).
  // last_variant_index: índice del pool usado en el último envío, para evitar
  //   repetir la misma variante dos veces seguidas.
  // next_jitter_min: desfase en minutos (p. ej. -7..+10) que se suma a la hora
  //   ancla SOLO al decidir si ya toca enviar. La hora base (schedule_date) no
  //   deriva: el jitter se recalcula tras cada envío y nunca se acumula.
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS message_variants TEXT[] NOT NULL DEFAULT '{}';`;
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS last_variant_index INTEGER;`;
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS next_jitter_min INTEGER NOT NULL DEFAULT 0;`;

  // --- schedule_times: cada fila = una HORA programable de un recordatorio ---
  // Un recordatorio (schedules) tiene N horas. Cada hora lleva su PROPIO estado
  // de envío (next_run_at, status, jitter, variante) porque el scheduler opera
  // por hora, no por recordatorio. message NULL => hereda schedules.message.
  await sql`
    CREATE TABLE IF NOT EXISTS schedule_times (
      id                 TEXT PRIMARY KEY,
      schedule_id        TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      sort_order         INT NOT NULL DEFAULT 0,       -- orden: hora 1, 2, 3…
      hour               INT NOT NULL,                 -- 0–23
      minute             INT NOT NULL,                 -- 0–59
      message            TEXT,                          -- NULL => hereda del padre
      next_run_at        TIMESTAMPTZ NOT NULL,          -- próximo disparo absoluto
      status             TEXT NOT NULL DEFAULT 'scheduled',
      last_variant_index INT,                           -- rotación anti-baneo por hora
      next_jitter_min    INT NOT NULL DEFAULT 0,
      last_sent_at       TIMESTAMPTZ
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_stimes_due ON schedule_times (status, next_run_at);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_stimes_sched ON schedule_times (schedule_id);`;

  // Back-compat: recordatorios del modelo de una sola hora → crea 1 fila hija
  // con la hora derivada de schedule_date (en UTC, como lo comparaba el
  // scheduler viejo) y next_run_at = schedule_date. Idempotente: solo para
  // schedules que aún no tienen horas.
  await sql`
    INSERT INTO schedule_times (
      id, schedule_id, sort_order, hour, minute, message,
      next_run_at, status, last_variant_index, next_jitter_min, last_sent_at
    )
    SELECT
      'stime_' || s.id, s.id, 0,
      EXTRACT(HOUR   FROM s.schedule_date AT TIME ZONE 'UTC')::int,
      EXTRACT(MINUTE FROM s.schedule_date AT TIME ZONE 'UTC')::int,
      NULL,
      s.schedule_date, s.status, s.last_variant_index, s.next_jitter_min, s.last_sent_at
    FROM schedules s
    WHERE NOT EXISTS (
      SELECT 1 FROM schedule_times st WHERE st.schedule_id = s.id
    );
  `;

  // Índices: el scheduler busca por (enabled, status, fecha) entre TODOS los
  // usuarios; la app lista por user_id.
  await sql`CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules (enabled, status, schedule_date);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_schedules_user ON schedules (user_id);`;

  // --- Varios destinatarios (personas y grupos) por recordatorio ---
  // schedules.contact_number/contact_name se conservan como el destinatario PRINCIPAL
  // (el primero) para que la app antigua siga funcionando.
  // jid: número internacional (51999999999) si kind='contact', o el JID del grupo (…@g.us).
  await sql`
    CREATE TABLE IF NOT EXISTS schedule_recipients (
      id          TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL DEFAULT 'contact',   -- 'contact' | 'group'
      jid         TEXT NOT NULL,
      name        TEXT NOT NULL DEFAULT '',
      personalize BOOLEAN NOT NULL DEFAULT false,    -- reemplaza {nombre} por el nombre
      sort_order  INT NOT NULL DEFAULT 0
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_srecip_sched ON schedule_recipients (schedule_id);`;
  // Recordatorios existentes: una fila con su contacto actual (idempotente).
  await sql`
    INSERT INTO schedule_recipients (id, schedule_id, kind, jid, name, sort_order)
    SELECT 'srcp_' || s.id, s.id, 'contact', s.contact_number, s.contact_name, 0
    FROM schedules s
    WHERE NOT EXISTS (SELECT 1 FROM schedule_recipients r WHERE r.schedule_id = s.id);
  `;

  // --- Cola de entregas: un mensaje a un destinatario en un ciclo ---
  // Al llegar la hora de un recordatorio se crea una entrega por destinatario, repartidas
  // en una ventana de minutos (send_at). El scheduler envía las que ya vencieron y guarda
  // el resultado. El texto ya va renderizado (con {nombre} resuelto). time_id no es FK:
  // las horas se recrean al editar y no debe perderse el historial.
  await sql`
    CREATE TABLE IF NOT EXISTS schedule_deliveries (
      id          TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      time_id     TEXT NOT NULL,
      user_id     TEXT NOT NULL,
      kind        TEXT NOT NULL,
      jid         TEXT NOT NULL,
      name        TEXT NOT NULL DEFAULT '',
      text        TEXT NOT NULL,
      send_at     TIMESTAMPTZ NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',   -- pending|sending|sent|failed|skipped|canceled
      attempts    INT NOT NULL DEFAULT 0,
      error       TEXT,
      sent_at     TIMESTAMPTZ,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_sdeliv_due ON schedule_deliveries (status, send_at);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_sdeliv_last ON schedule_deliveries (schedule_id, jid, created_at DESC);`;

  // --- Asistente IA (src/ai) ---
  // Todo cuelga de users con ON DELETE CASCADE: al eliminar la cuenta no queda nada.
  await sql`
    CREATE TABLE IF NOT EXISTS ai_settings (
      user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      enabled         BOOLEAN NOT NULL DEFAULT false,
      provider        TEXT,                              -- proveedor activo
      instructions    TEXT NOT NULL DEFAULT '',
      hourly_limit    INT NOT NULL DEFAULT 20,
      daily_limit     INT NOT NULL DEFAULT 100,
      consent_version TEXT,
      consent_at      TIMESTAMPTZ,
      webhook_ok      BOOLEAN NOT NULL DEFAULT false,
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  // key_enc: API key cifrada (AES-256-GCM) y ligada a su usuario y proveedor.
  await sql`
    CREATE TABLE IF NOT EXISTS ai_provider_keys (
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider   TEXT NOT NULL,
      key_enc    TEXT NOT NULL,
      last4      TEXT NOT NULL,
      model      TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, provider)
    );
  `;
  // Una conversación abierta por usuario. Al borrarla se va su historial (cifrado).
  await sql`
    CREATE TABLE IF NOT EXISTS ai_sessions (
      user_id          TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      id               TEXT NOT NULL,                     -- distingue una sesión de la siguiente
      started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS ai_messages (
      id          BIGSERIAL PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES ai_sessions(user_id) ON DELETE CASCADE,
      role        TEXT NOT NULL,                          -- 'user' | 'assistant'
      content_enc TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_ai_messages_user ON ai_messages (user_id, id DESC);`;
  // IDs de mensajes ya atendidos o enviados por el bot (sin su texto): evita duplicados y bucles.
  await sql`
    CREATE TABLE IF NOT EXISTS ai_seen_messages (
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, message_id)
    );
  `;
  // Consultas por hora ('2026-12-26T15') y por día ('2026-12-26'), en UTC.
  await sql`
    CREATE TABLE IF NOT EXISTS ai_usage (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bucket  TEXT NOT NULL,
      count   INT NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, bucket)
    );
  `;

  // Respuestas automáticas a contactos elegidos.
  await sql`
    ALTER TABLE ai_settings
      ADD COLUMN IF NOT EXISTS auto_enabled         BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS auto_consent_version TEXT,
      ADD COLUMN IF NOT EXISTS auto_consent_at      TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS auto_pause_minutes   INT NOT NULL DEFAULT 60,
      ADD COLUMN IF NOT EXISTS auto_daily_limit     INT NOT NULL DEFAULT 50;
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS ai_contacts (
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      phone        TEXT NOT NULL,
      name         TEXT NOT NULL,
      mode         TEXT NOT NULL,                   -- 'away' (texto fijo) | 'ai'
      body         TEXT NOT NULL,                   -- el aviso, o el contexto para la IA
      enabled      BOOLEAN NOT NULL DEFAULT true,
      days         INT[],                           -- NULL = siempre
      from_time    TEXT,
      to_time      TEXT,
      paused_until TIMESTAMPTZ,                     -- el usuario respondió a mano
      last_away_at TIMESTAMPTZ,
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, phone)
    );
  `;
  // Conversación con cada contacto: cifrada y borrada al día siguiente.
  await sql`
    CREATE TABLE IF NOT EXISTS ai_contact_messages (
      id          BIGSERIAL PRIMARY KEY,
      user_id     TEXT NOT NULL,
      phone       TEXT NOT NULL,
      role        TEXT NOT NULL,
      content_enc TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      FOREIGN KEY (user_id, phone) REFERENCES ai_contacts (user_id, phone) ON DELETE CASCADE
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_ai_contact_messages ON ai_contact_messages (user_id, phone, id DESC);`;

  // PDF del usuario: solo su texto, cifrado y en fragmentos. El archivo no se guarda.
  await sql`
    CREATE TABLE IF NOT EXISTS ai_documents (
      id         UUID PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      pages      INT NOT NULL,
      own_chat   BOOLEAN NOT NULL DEFAULT false,    -- usarlo en el chat propio
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_ai_documents_user ON ai_documents (user_id);`;
  await sql`
    CREATE TABLE IF NOT EXISTS ai_document_chunks (
      id          BIGSERIAL PRIMARY KEY,
      document_id UUID NOT NULL REFERENCES ai_documents(id) ON DELETE CASCADE,
      page        INT NOT NULL,
      content_enc TEXT NOT NULL
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_ai_document_chunks ON ai_document_chunks (document_id, id);`;
  await sql`ALTER TABLE ai_contacts ADD COLUMN IF NOT EXISTS document_ids UUID[] NOT NULL DEFAULT '{}';`;

  // Grupos donde la IA contesta, solo a mensajes que empiezan con /chat.
  await sql`
    ALTER TABLE ai_settings
      ADD COLUMN IF NOT EXISTS groups_enabled         BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS groups_consent_version TEXT,
      ADD COLUMN IF NOT EXISTS groups_consent_at      TIMESTAMPTZ;
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS ai_groups (
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id     TEXT NOT NULL,
      name         TEXT NOT NULL,
      who          TEXT NOT NULL DEFAULT 'me',      -- 'me' | 'members'
      body         TEXT NOT NULL DEFAULT '',        -- información para la IA
      enabled      BOOLEAN NOT NULL DEFAULT true,
      document_ids UUID[] NOT NULL DEFAULT '{}',
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, group_id)
    );
  `;

  console.log('✅ Migración multi-usuario completada.');
}

migrate()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Error en migración:', err);
    process.exit(1);
  });
