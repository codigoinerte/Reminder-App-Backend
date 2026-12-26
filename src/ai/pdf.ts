/**
 * Lee el texto de un PDF. El archivo es de origen desconocido: se procesa en un PROCESO aparte, con
 * memoria y tiempo limitados, para que uno dañado o preparado no detenga los recordatorios.
 *
 * Un hilo no basta: un PDF de 1 MB puede inflarse a 1 GB en búferes que `resourceLimits` no cuenta, y
 * el contenedor entero se reiniciaba. Aquí hay dos barreras: se vigila la memoria del proceso y, si
 * creciera de golpe, el proceso ya se ofreció como primera víctima (oom_score_adj).
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { stripInvisible } from './guard.js';

export const PDF_LIMITS = { bytes: 10 * 1024 * 1024, pages: 200, chars: 300_000, ms: 20_000, rss: 260 * 1024 * 1024 };

export type PdfProblem = 'invalid' | 'password' | 'pages' | 'chars' | 'empty' | 'timeout' | 'memory' | 'busy';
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
  memory: 'El PDF es demasiado complejo para procesarlo. Prueba con uno más simple.',
  busy: 'Se está procesando otro PDF. Inténtalo en un momento.',
};

const LIB = pathToFileURL(createRequire(import.meta.url).resolve('unpdf')).href;

// Texto y no un archivo aparte: así funciona igual con tsx, vitest y dist/.
const CHILD = `
const fs = require('node:fs');
try { fs.writeFileSync('/proc/self/oom_score_adj', '1000'); } catch {}
const [lib, maxPages, maxChars] = process.argv.slice(1);
const done = (r) => process.stdout.write(JSON.stringify(r), () => process.exit(0));
(async () => {
  const { getDocumentProxy } = await import(lib);
  const pdf = await getDocumentProxy(new Uint8Array(fs.readFileSync(0)), { isEvalSupported: false, verbosity: 0 });
  if (pdf.numPages > Number(maxPages)) return { error: 'pages' };
  const out = [];
  let total = 0;
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const { items } = await page.getTextContent();
    let text = '';
    for (const it of items) if (typeof it.str === 'string') text += it.str + (it.hasEOL ? '\\n' : '');
    total += text.length;
    if (total > Number(maxChars)) return { error: 'chars' };
    out.push(text);
    page.cleanup();
  }
  return { pages: out };
})().then(done, (e) => done({ error: e && e.name === 'PasswordException' ? 'password' : 'invalid' }));`;

let running = false;

/** Texto de cada página. Uno a la vez: dos archivos grandes juntos agotarían la memoria. */
export async function readPdf(file: Buffer, limits = PDF_LIMITS): Promise<string[]> {
  if (file.subarray(0, 5).toString('latin1') !== '%PDF-') throw new PdfError('invalid');
  if (running) throw new PdfError('busy');
  running = true;
  try {
    const pages = (await runChild(file, limits)).map((t) => stripInvisible(t).trim());
    if (pages.join('').replace(/\s/g, '').length < 20) throw new PdfError('empty');
    return pages;
  } finally {
    running = false;
  }
}

/** Memoria del proceso, o 0 si ya terminó (o no es Linux). */
function rssOf(pid: number): number {
  try {
    return Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096;
  } catch {
    return 0;
  }
}

function runChild(file: Buffer, limits: typeof PDF_LIMITS): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--max-old-space-size=160', '-e', CHILD, LIB, String(limits.pages), String(limits.chars)],
      // Sin las claves del entorno, y sin su salida de errores: podría incluir texto del documento.
      { env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] }
    );
    let problem: PdfProblem | null = null;
    const kill = (p: PdfProblem) => {
      problem ??= p;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => kill('timeout'), limits.ms);
    const watch = setInterval(() => {
      if (child.pid && rssOf(child.pid) > limits.rss) kill('memory');
    }, 20);
    const out: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > limits.chars * 8) return kill('chars');
      out.push(d);
    });
    child.stdin.on('error', () => {}); // se cerró antes de leerlo todo
    child.on('error', () => (problem ??= 'invalid'));
    // 'close' llega cuando terminó del todo: hasta entonces su memoria sigue ocupada.
    child.on('close', (_code, signal) => {
      clearTimeout(timer);
      clearInterval(watch);
      if (!problem && signal) problem = 'memory'; // lo cerró el sistema
      if (problem) return reject(new PdfError(problem));
      try {
        const r = JSON.parse(Buffer.concat(out).toString('utf8')) as { pages?: string[]; error?: PdfProblem };
        if (r.pages) resolve(r.pages);
        else reject(new PdfError(r.error ?? 'invalid'));
      } catch {
        reject(new PdfError('invalid'));
      }
    });
    child.stdin.end(file);
  });
}
