/**
 * Se carga antes que Evolution (NODE_OPTIONS=--require). La versión 2.3.7 hace
 * `console.log(mensaje)` con CADA mensaje recibido, sin importar LOG_LEVEL: el contenido de los
 * chats quedaba en los logs de Docker. Aquí se omiten solo esos objetos; los errores y avisos
 * siguen saliendo.
 */
const isMessage = (v) =>
  v !== null && typeof v === 'object' && v.key !== null && typeof v.key === 'object' && 'remoteJid' in v.key;

const log = console.log.bind(console);
console.log = (...args) => {
  if (!args.some(isMessage)) log(...args);
};
