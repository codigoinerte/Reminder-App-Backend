/** Comandos del chat propio. Se interpretan en código: el modelo nunca los ve ni los decide. */
export type Command =
  | { kind: 'help' }
  | { kind: 'start' }
  | { kind: 'end' }
  | { kind: 'chat'; text: string }
  | { kind: 'config'; args: string }
  | { kind: 'unknown' };

const NAMES: Record<string, 'help' | 'start' | 'end' | 'chat' | 'config'> = {
  ayuda: 'help',
  help: 'help',
  startai: 'start',
  endai: 'end',
  chat: 'chat',
  config: 'config',
};

/** null si el texto no empieza con «/palabra». */
export function parseCommand(text: string): Command | null {
  const m = /^\s*\/([a-záéíóúñ]+)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!m) return null;
  const args = (m[2] ?? '').trim();
  const name = m[1].toLowerCase();
  // hasOwn: «/constructor» no debe resolver a algo heredado del objeto.
  const kind = Object.hasOwn(NAMES, name) ? NAMES[name] : null;
  if (!kind) return { kind: 'unknown' };
  if (kind === 'chat') return { kind, text: args };
  if (kind === 'config') return { kind, args };
  return { kind };
}
