'use strict';
/**
 * Corrige tres fallos de Baileys 7.0.0-rc.9 (incluido en Evolution 2.3.7). Con los dos primeros, tras un rato desconectado WhatsApp figura conectado y envía, pero no vuelve a recibir nada:
 *
 * 1. Un aviso atrasado defectuoso (p. ej. un cambio de participantes de un grupo) corta el bucle de
 *    atrasados y `isProcessing` queda en true. Aquí se registra el error y se sigue con el siguiente.
 * 2. Solo se pide un lote de 100 atrasados, y WhatsApp retiene el resto, incluido lo nuevo. Aquí se
 *    piden lotes hasta la marca de fin. Adaptado de la corrección oficial:
 *    https://github.com/WhiskeySockets/Baileys/pull/3014
 * 3. En cuentas con `@lid`, el número del chat puede salir del emisor: un mensaje tuyo a otra persona
 *    parecería de tu propio chat. Aquí ese número se omite si el destinatario real no eres tú, y la IA
 *    lo descarta. `AI_TRUST_LID_SELF_CHAT=true` depende de este punto.
 *
 * Solo cambia un archivo si encuentra exactamente el texto esperado. Al actualizar Evolution a una
 * versión con Baileys corregido, quitar este parche.
 */
const fs = require('node:fs');

const DIR = '/evolution/node_modules/baileys/lib/';

const PATCHES = [
  {
    file: 'Socket/messages-recv.js',
    before: 'await nodeProcessor(node);',
    after: "await nodeProcessor(node).catch(error => onUnexpectedError(error, 'processing offline node'));",
  },
  {
    file: 'Socket/socket.js',
    before: `        await sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
        });
    });
`,
    after: `        stopOfflineCatchUp();
        offlineCatchUpActive = true;
        await requestOfflineBatch();
    });
    let offlineCatchUpActive = false;
    let offlineBatchTimer;
    const stopOfflineCatchUp = () => {
        offlineCatchUpActive = false;
        clearTimeout(offlineBatchTimer);
    };
    const scheduleOfflineBatch = () => {
        clearTimeout(offlineBatchTimer);
        offlineBatchTimer = setTimeout(() => {
            if (offlineCatchUpActive && ws.isOpen) {
                void requestOfflineBatch();
            }
        }, 100);
    };
    const requestOfflineBatch = async () => {
        try {
            await sendNode({
                tag: 'ib',
                attrs: {},
                content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
            });
        }
        catch (error) {
            logger.warn({ error }, 'failed to request offline batch');
            if (offlineCatchUpActive && ws.isOpen) {
                scheduleOfflineBatch();
            }
        }
    };
    ws.on('frame', (frame) => {
        if (offlineCatchUpActive && frame?.attrs?.offline !== undefined) {
            scheduleOfflineBatch();
        }
    });
    ws.on('CB:ib,,offline', stopOfflineCatchUp);
    ws.on('close', stopOfflineCatchUp);
`,
  },
  {
    file: 'Utils/decode-wa-message.js',
    before: 'remoteJidAlt: !isJidGroup(chatId) ? addressingContext.senderAlt : undefined,',
    after:
      'remoteJidAlt: !isJidGroup(chatId) && !(fromMe && isMe(addressingContext.senderAlt) && !isMe(chatId) && !isMeLid(chatId)) ? addressingContext.senderAlt : undefined,',
  },
];

function patch(source, { before, after }) {
  if (source.includes(after)) return { source, result: 'ya aplicado' };
  if (source.split(before).length !== 2) return { source, result: 'no aplicable' };
  return { source: source.replace(before, () => after), result: 'aplicado' };
}

module.exports = { patch, PATCHES };

for (const item of PATCHES) {
  try {
    const path = DIR + item.file;
    if (!fs.existsSync(path)) continue;
    const { source, result } = patch(fs.readFileSync(path, 'utf8'), item);
    if (result === 'aplicado') {
      // Escribir aparte y renombrar: otro proceso nunca ve el archivo a medias.
      const tmp = `${path}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, source);
      fs.renameSync(tmp, path);
    }
    // stderr: hay procesos auxiliares cuya salida estándar se interpreta.
    if (result !== 'ya aplicado') console.error(`[patch-baileys] ${item.file}: ${result}`);
  } catch (error) {
    console.error(`[patch-baileys] ${item.file}: no se pudo aplicar:`, error.message);
  }
}
