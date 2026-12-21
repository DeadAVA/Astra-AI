import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { BINARY_EXTENSIONS, SKIPPED_IN_SEARCH, displayPath, resolvePath, walkFiles } from './files.js';
import { type Tool, clipLines, optInt, optStr, str } from './types.js';

/**
 * Búsqueda por relevancia (BM25) en el proyecto actual: encuentra el código que trata de un
 * tema aunque no sepas el texto exacto. Se ejecuta en la PC de quien usa Astra, sin red ni GPU.
 */

const WINDOW = 40;
const OVERLAP = 10;
const MAX_FILES = 5000;
const MAX_BYTES = 300_000;
const CACHE_MS = 30_000;

interface Chunk {
  file: string;
  start: number;
  end: number;
  text: string;
  tf: Map<string, number>;
  length: number;
}

interface Index {
  chunks: Chunk[];
  df: Map<string, number>;
  avgLength: number;
  builtAt: number;
}

const cache = new Map<string, Index>();

/** Palabras sin valor para buscar (español e inglés). */
const STOPWORDS = new Set(
  ('de la el en y a los las del se que un una por con para es al lo como su donde cual esta este esto ' +
    'the of and to in is for on it be as at by an or if this that with from are was').split(' '),
);

/** "getUserById" y "user_id" → get, user, by, id. Sin acentos y en minúsculas. */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const words = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9ñ]+/);
  for (const word of words) if (word.length >= 2 && word.length <= 40 && !STOPWORDS.has(word)) tokens.push(word);
  return tokens;
}

function count(tokens: string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  return tf;
}

export async function buildIndex(root: string, signal: AbortSignal): Promise<Index> {
  const chunks: Chunk[] = [];
  const df = new Map<string, number>();
  let files = 0;
  for await (const file of walkFiles(root, root, signal)) {
    if (BINARY_EXTENSIONS.has(path.extname(file).toLowerCase()) || SKIPPED_IN_SEARCH.has(path.basename(file))) continue;
    if (++files > MAX_FILES) break;
    let text: string;
    try {
      if ((await stat(file)).size > MAX_BYTES) continue;
      const buffer = await readFile(file);
      if (buffer.subarray(0, 8000).includes(0)) continue;
      text = buffer.toString('utf8');
    } catch {
      continue;
    }
    const rel = displayPath(root, file);
    const pathTokens = tokenize(rel);
    const lines = text.split(/\r?\n/);
    for (let start = 0; start < Math.max(1, lines.length - OVERLAP); start += WINDOW - OVERLAP) {
      const body = lines.slice(start, start + WINDOW).join('\n');
      if (!body.trim()) continue;
      // La ruta cuenta como parte del fragmento: "auth/login.ts" responde a "login".
      const tokens = [...tokenize(body), ...pathTokens, ...pathTokens];
      const tf = count(tokens);
      for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
      chunks.push({ file: rel, start: start + 1, end: Math.min(lines.length, start + WINDOW), text: body, tf, length: tokens.length });
    }
  }
  const avgLength = chunks.reduce((sum, c) => sum + c.length, 0) / Math.max(1, chunks.length);
  return { chunks, df, avgLength, builtAt: Date.now() };
}

export function rank(index: Index, query: string, k: number): Chunk[] {
  const terms = [...new Set(tokenize(query))];
  const n = index.chunks.length;
  const k1 = 1.2;
  const b = 0.75;
  const scored: { chunk: Chunk; score: number }[] = [];
  for (const chunk of index.chunks) {
    let score = 0;
    for (const term of terms) {
      const tf = chunk.tf.get(term);
      if (!tf) continue;
      const df = index.df.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * chunk.length) / index.avgLength));
    }
    if (score > 0) scored.push({ chunk, score });
  }
  scored.sort((x, y) => y.score - x.score);
  // Fragmentos solapados del mismo archivo: solo el mejor.
  const result: Chunk[] = [];
  for (const { chunk } of scored) {
    if (result.some((r) => r.file === chunk.file && Math.abs(r.start - chunk.start) < WINDOW)) continue;
    result.push(chunk);
    if (result.length === k) break;
  }
  return result;
}

export const codeSearchTool: Tool = {
  name: 'buscar_codigo',
  description:
    'Busca por tema en el código del proyecto actual y devuelve los fragmentos más relevantes, aunque no conozcas el texto exacto (por ejemplo "dónde se valida el login" o "conexión a la base de datos"). Para un texto o nombre exacto usa search.',
  parameters: {
    type: 'object',
    properties: {
      consulta: { type: 'string', description: 'Qué buscar, con palabras clave del tema.' },
      ruta: { type: 'string', description: 'Carpeta donde buscar. Por defecto, todo el proyecto.' },
      cantidad: { type: 'number', description: 'Número de fragmentos (1-12, por defecto 6).' },
    },
    required: ['consulta'],
  },
  label: (args) => `Buscar en el código: ${String(args.consulta ?? '').slice(0, 60)}`,
  async run(args, ctx) {
    const query = str(args, 'consulta');
    const base = resolvePath(ctx.root, optStr(args, 'ruta') ?? '.');
    let index = cache.get(base);
    if (!index || Date.now() - index.builtAt > CACHE_MS) {
      index = await buildIndex(base, ctx.signal);
      cache.set(base, index);
    }
    const found = rank(index, query, optInt(args, 'cantidad', 6, 1, 12));
    if (found.length === 0) return `Sin resultados para "${query}". Prueba con otras palabras o con search.`;
    const prefix = displayPath(ctx.root, base);
    // Repartir el espacio para que quepan todos los fragmentos.
    const budget = Math.max(400, Math.floor(ctx.maxOutput / found.length) - 80);
    const text = found
      .map((c) => {
        const file = prefix === '.' ? c.file : `${prefix}/${c.file}`;
        const body = c.text.length > budget ? `${c.text.slice(0, budget)}\n[…]` : c.text;
        return `${file}:${c.start}-${c.end}\n${body}`;
      })
      .join('\n\n---\n\n');
    return clipLines(text, ctx.maxOutput);
  },
};
