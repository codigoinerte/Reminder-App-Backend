/**
 * Cliente de Evolution API (canal WHATSAPP-BAILEYS).
 *
 * Multi-usuario: cada función recibe el `instanceName` del usuario
 * (whatsapp-scheduler-{numero}). La app nunca habla con Evolution directamente.
 */
import { config } from './config.js';

const { baseUrl, apiKey } = config.evolution;

/** Error HTTP de Evolution, con el estado y el cuerpo para poder clasificarlo. */
export class EvolutionError extends Error {
  constructor(
    public status: number,
    public path: string,
    public body: unknown
  ) {
    super(`Evolution ${status} en ${path}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.name = 'EvolutionError';
  }
}

async function evo<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      apikey: apiKey,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  const body = text ? safeJson(text) : undefined;
  if (!res.ok) {
    throw new EvolutionError(res.status, path, body);
  }
  return body as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export type ConnectionState = 'connecting' | 'open' | 'close' | 'unknown';

export type CreateInstanceResult = {
  pairingCode?: string;
  instanceId?: string;
  instanceHash?: string;
  state: ConnectionState;
};

/**
 * Crea la instancia del usuario pasando su número para obtener el pairing code.
 * Si ya existe, recupera el code vía connect.
 */
export async function createInstance(
  instanceName: string,
  number: string
): Promise<CreateInstanceResult> {
  let res: any;
  try {
    res = await evo<any>('/instance/create', {
      method: 'POST',
      body: JSON.stringify({
        instanceName,
        integration: 'WHATSAPP-BAILEYS',
        qrcode: true,
        number,
      }),
    });
  } catch {
    const code = await connect(instanceName, number);
    return { pairingCode: code ?? undefined, state: 'connecting' };
  }

  return {
    pairingCode: res?.qrcode?.pairingCode ?? undefined,
    instanceId: res?.instance?.instanceId ?? undefined,
    instanceHash:
      res?.hash?.apikey ?? res?.hash ?? res?.instance?.hash ?? undefined,
    state: (res?.instance?.state as ConnectionState) ?? 'connecting',
  };
}

/** Recupera el pairing code de una instancia existente no conectada. */
export async function connect(
  instanceName: string,
  number: string
): Promise<string | null> {
  try {
    const res = await evo<any>(
      `/instance/connect/${encodeURIComponent(instanceName)}?number=${encodeURIComponent(number)}`
    );
    return res?.pairingCode ?? res?.code ?? null;
  } catch {
    return null;
  }
}

export async function getConnectionState(
  instanceName: string
): Promise<ConnectionState> {
  try {
    const res = await evo<any>(
      `/instance/connectionState/${encodeURIComponent(instanceName)}`
    );
    return (res?.instance?.state as ConnectionState) ?? 'unknown';
  } catch {
    return 'close';
  }
}

export async function logout(instanceName: string): Promise<void> {
  await evo<void>(`/instance/logout/${encodeURIComponent(instanceName)}`, {
    method: 'DELETE',
  });
}

export async function deleteInstance(instanceName: string): Promise<void> {
  await evo<void>(`/instance/delete/${encodeURIComponent(instanceName)}`, {
    method: 'DELETE',
  });
}

export type WhatsAppContact = {
  /** Número en formato internacional sin "+" ni sufijo, ej. "51999999999". */
  number: string;
  /** Nombre para mostrar (pushName del contacto). */
  name: string;
};

/**
 * Lista los contactos de WhatsApp sincronizados de la instancia. Requiere que
 * Evolution tenga DATABASE_SAVE_DATA_CONTACTS=true y que la sesión haya
 * sincronizado (al (re)conectar WhatsApp envía la lista inicial).
 *
 * Filtra SOLO personas: descarta grupos (@g.us / isGroup), el contacto oficial
 * "WhatsApp" (0@s.whatsapp.net) y cualquier jid sin número usable. Mapea
 * remoteJid -> número y ordena por nombre.
 */
export async function findContacts(
  instanceName: string
): Promise<WhatsAppContact[]> {
  const raw = await evo<any>(
    `/chat/findContacts/${encodeURIComponent(instanceName)}`,
    { method: 'POST', body: '{}' }
  );
  const arr: any[] = Array.isArray(raw) ? raw : (raw?.contacts ?? raw?.data ?? []);

  const contacts: WhatsAppContact[] = [];
  for (const c of arr) {
    const jid = String(c?.remoteJid ?? c?.id ?? '');
    if (c?.isGroup || !jid.endsWith('@s.whatsapp.net')) continue;
    const number = jid.slice(0, jid.indexOf('@'));
    if (!number || number === '0' || number.length < 8) continue;
    const name = String(c?.pushName ?? c?.name ?? c?.verifiedName ?? '').trim() || number;
    contacts.push({ number, name });
  }

  contacts.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  return contacts;
}

/** Envía un mensaje de texto. number en formato 51999999999 (sin + ni @). */
export async function sendText(
  instanceName: string,
  number: string,
  text: string
): Promise<void> {
  await evo<unknown>(
    `/message/sendText/${encodeURIComponent(instanceName)}`,
    {
      method: 'POST',
      body: JSON.stringify({ number, text }),
    }
  );
}

/** Grupo tal como lo devuelve Evolution (solo los campos que usamos). */
export type RawGroup = {
  id: string;
  subject?: string;
  size?: number;
  /** true = solo los administradores pueden escribir. */
  announce?: boolean;
  isCommunity?: boolean;
  participants?: { id?: string; phoneNumber?: string; admin?: string | null }[];
};

/** JID del propio usuario (para saber si es admin de un grupo). */
export async function getOwnerJid(instanceName: string): Promise<string | null> {
  const res = await evo<any>(`/instance/fetchInstances?instanceName=${encodeURIComponent(instanceName)}`);
  const first = Array.isArray(res) ? res[0] : res;
  return first?.ownerJid ?? first?.instance?.owner ?? null;
}

/**
 * Todos los grupos de la cuenta, con participantes (hace falta para saber si el usuario es
 * administrador). Lento (~10 s): se cachea en groups.ts.
 */
export async function fetchGroups(instanceName: string): Promise<RawGroup[]> {
  const res = await evo<any>(
    `/group/fetchAllGroups/${encodeURIComponent(instanceName)}?getParticipants=true`
  );
  // Una respuesta que no es lista no es «cero grupos»: es un fallo (se avisa como 503).
  if (!Array.isArray(res)) throw new Error('Respuesta inesperada de Evolution al listar grupos');
  return res;
}

/**
 * Responde citando un mensaje del chat y devuelve el id del mensaje enviado.
 * linkPreview va en false: con vista previa, Evolution abriría por su cuenta cualquier enlace
 * que escribiera la IA (una vía para sacar datos).
 */
export async function sendReply(
  instanceName: string,
  number: string,
  text: string,
  quoted?: { id: string; remoteJid: string; text: string; fromMe?: boolean; participant?: string }
): Promise<string | null> {
  const res = await evo<any>(`/message/sendText/${encodeURIComponent(instanceName)}`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      number,
      text,
      linkPreview: false,
      ...(quoted
        ? {
            quoted: {
              key: {
                id: quoted.id,
                remoteJid: quoted.remoteJid,
                fromMe: quoted.fromMe ?? true,
                ...(quoted.participant ? { participant: quoted.participant } : {}),
              },
              message: { conversation: quoted.text },
            },
          }
        : {}),
    }),
  });
  return typeof res?.key?.id === 'string' ? res.key.id : null;
}

/** Activa o apaga el aviso de mensajes entrantes (webhook) de UNA instancia. */
export async function setWebhook(
  instanceName: string,
  opts: { enabled: boolean; url: string; secret: string }
): Promise<void> {
  await evo<unknown>(`/webhook/set/${encodeURIComponent(instanceName)}`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      webhook: {
        enabled: opts.enabled,
        url: opts.url,
        headers: { 'x-webhook-secret': opts.secret },
        byEvents: false,
        base64: false,
        events: ['MESSAGES_UPSERT'],
      },
    }),
  });
}
