/**
 * Se carga antes que Evolution (NODE_OPTIONS=--require). Evita que lleguen a los logs de Docker,
 * sin importar LOG_LEVEL, dos cosas que la versión 2.3.7 imprime con `console`:
 *  - CADA mensaje recibido (`console.log(mensaje)`): el contenido de los chats.
 *  - Las sesiones de cifrado que cierra libsignal (`console.info('Closing session:', sesión)`),
 *    con sus claves privadas.
 * Los errores y avisos siguen saliendo.
 */
const isObject = (v) => v !== null && typeof v === 'object';
const isMessage = (v) => isObject(v) && isObject(v.key) && 'remoteJid' in v.key;
const isSession = (v) => isObject(v) && ('currentRatchet' in v || '_chains' in v);

for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    if (!args.some((v) => isMessage(v) || isSession(v))) original(...args);
  };
}
