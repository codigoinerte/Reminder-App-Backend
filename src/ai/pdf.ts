/**
 * Lee el texto de un PDF. El archivo es de origen desconocido: se procesa en un hilo aparte, con
 * memoria y tiempo limitados, para que uno dañado o preparado no detenga los recordatorios.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { stripInvisible } from './guard.js';

export const PDF_LIMITS = { bytes: 10 * 1024 * 1024, pages: 200, chars: 300_000, ms: 20_000 };

export type PdfProblem = 'invalid' | 'password' | 'pages' | 'chars' | 'empty' | 'timeout' | 'busy';
export class PdfError extends Error {
  constructor(readonly code: PdfProblem) {
    super(code);
  }
}
export const PDF_ERROR_TEXT: Record<PdfProblem, string> = {
  invalid: 'No se pudo leer el archivo. Comprueba que sea un PDF válido.',
  password: 'El PDF tiene contraseña. Quítasela y vuelve a subirlo.',
  pages: `El PDF supera las ${PDF_LIMITS.pages} páginas. Divídelo en partes.`,
  chars: 'El PDF tiene demasiado texto. Divídelo en partes.',
  empty: 'El PDF no tiene texto que se pueda leer. Puede ser un documento escaneado.',
  timeout: 'El PDF tardó demasiado en procesarse. Prueba con uno más simple.',
  busy: 'Se está procesando otro PDF. Inténtalo en un momento.',
};

const LIB = pathToFileURL(createRequire(import.meta.url).resolve('unpdf')).href;

// Texto y no un archivo aparte: así funciona igual con tsx, vitest y dist/.
const WORKER = `
const { workerData: d, parentPort } = require('node:worker_threads');
(async () => {
  const { getDocumentProxy } = await import(d.lib);
  const pdf = await getDocumentProxy(d.data, { isEvalSupported: false, verbosity: 0 });
  if (pdf.numPages > d.pages) return { error: 'pages' };
  const out = [];
  let total = 0;
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const { items } = await page.getTextContent();
    let text = '';
    for (const it of items) if (typeof it.str === 'string') text += it.str + (it.hasEOL ? '\\n' : '');
    total += text.length;
    if (total > d.chars) return { error: 'chars' };
    out.push(text);
    page.cleanup();
  }
  return { pages: out };
})().then(
  (r) => parentPort.postMessage(r),
  (e) => parentPort.postMessage({ error: e && e.name === 'PasswordException' ? 'password' : 'invalid' })
);`;

let running = false;

/** Texto de cada página. Uno a la vez: dos archivos grandes juntos agotarían la memoria. */
export async function readPdf(file: Buffer, limits = PDF_LIMITS): Promise<string[]> {
  if (file.subarray(0, 5).toString('latin1') !== '%PDF-') throw new PdfError('invalid');
  if (running) throw new PdfError('busy');
  running = true;
  try {
    const pages = (await runWorker(new Uint8Array(file), limits)).map((t) => stripInvisible(t).trim());
    if (pages.join('').replace(/\s/g, '').length < 20) throw new PdfError('empty');
    return pages;
  } finally {
    running = false;
  }
}

function runWorker(data: Uint8Array, limits: typeof PDF_LIMITS): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, {
      eval: true,
      env: {}, // sin acceso a las claves del entorno
      execArgv: [],
      stdout: true, // los avisos del lector podrían incluir texto del documento
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 256 },
      workerData: { lib: LIB, data, pages: limits.pages, chars: limits.chars },
    });
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return; // al terminar el hilo llega también 'exit'
      done = true;
      clearTimeout(timer);
      // Se espera a que termine: hasta entonces su memoria sigue ocupada.
      void worker.terminate().then(fn, fn);
    };
    const timer = setTimeout(() => finish(() => reject(new PdfError('timeout'))), limits.ms);
    worker.once('message', (r: { pages?: string[]; error?: PdfProblem }) =>
      finish(() => (r.pages ? resolve(r.pages) : reject(new PdfError(r.error ?? 'invalid'))))
    );
    worker.once('error', () => finish(() => reject(new PdfError('invalid'))));
    worker.once('exit', () => finish(() => reject(new PdfError('invalid'))));
  });
}
