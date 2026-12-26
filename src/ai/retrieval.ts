/** Divide documentos en fragmentos y elige los relacionados con una pregunta (BM25, sin servicios externos). */
export type Chunk = { document: string; page: number; text: string };

const CHUNK_CHARS = 900;
const OVERLAP = 120;
/** Hasta aquí (unas 4 páginas) se envían completos: así la IA puede resumir un CV o una lista corta. */
export const WHOLE_CHARS = 15_000;
const TOP = 6;

/** Fragmentos de una página, cortados donde termina una línea o frase si se puede. */
export function splitPage(text: string): string[] {
  const t = text.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  const out: string[] = [];
  let start = 0;
  while (start < t.length) {
    let end = Math.min(start + CHUNK_CHARS, t.length);
    if (end < t.length) {
      const piece = t.slice(start, end);
      const cut = Math.max(piece.lastIndexOf('\n'), piece.lastIndexOf('. ') + 1, 0) || piece.lastIndexOf(' ');
      if (cut > CHUNK_CHARS / 2) end = start + cut;
    }
    const chunk = t.slice(start, end).trim();
    if (chunk) out.push(chunk);
    if (end >= t.length) break;
    start = end - OVERLAP;
  }
  return out;
}

const STOP = new Set(
  ('a al algo ante como con cual cuales cuando de del desde donde el ella en entre era es esa ese eso esta este esto ' +
    'ha hay la las le les lo los mas me mi muy no nos o para pero por porque que quien se ser si sin sobre son su sus ' +
    'te tiene tu tus un una uno y ya yo the of and to in is for on hola gracias favor puedo puedes quiero dime saber')
    .split(' ')
);

/** Palabras sin tildes ni plural, para que «envíos» encuentre «envio». */
export function words(text: string): string[] {
  const plain = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return (plain.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w)))
    .map((w) => (w.length > 4 ? w.replace(/(?<=[^aeiou])es$|s$/, '') : w));
}

export function pickChunks(chunks: Chunk[], query: string): Chunk[] {
  if (chunks.reduce((n, c) => n + c.text.length, 0) <= WHOLE_CHARS) return chunks;
  const terms = [...new Set(words(query))].slice(0, 40);
  const wanted = new Set(terms);
  const docs = chunks.map((c) => {
    const all = words(c.text);
    const count = new Map<string, number>();
    for (const w of all) if (wanted.has(w)) count.set(w, (count.get(w) ?? 0) + 1);
    return { length: all.length, count };
  });
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const scores = new Array<number>(chunks.length).fill(0);
  for (const term of terms) {
    const tf = docs.map((d) => d.count.get(term) ?? 0);
    const df = tf.filter(Boolean).length;
    if (!df) continue;
    const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
    tf.forEach((f, i) => {
      if (f) scores[i] += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * docs[i].length) / avg));
    });
  }
  const best = scores
    .map((score, i) => ({ score, i }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP)
    .map((x) => x.i);
  // Nada coincide («¿de qué trata?»): el comienzo de cada documento.
  if (best.length === 0) {
    const seen = new Map<string, number>();
    chunks.forEach((c, i) => {
      const n = seen.get(c.document) ?? 0;
      if (n < 2 && best.length < TOP) best.push(i);
      seen.set(c.document, n + 1);
    });
  }
  return best.sort((a, b) => a - b).map((i) => chunks[i]);
}
