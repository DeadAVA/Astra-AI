import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Tool, ToolError, clipLines, optBool, optInt, optStr, rejection, str } from './types.js';

/** Carpetas que no se recorren al listar ni al buscar. */
export const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache',
  '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', 'target', '.idea', '.vs', '.gradle', 'obj',
]);

export const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip', '.gz', '.tar', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.jar', '.pyc', '.woff', '.woff2', '.ttf', '.otf',
  '.mp3', '.mp4', '.wav', '.mov', '.avi', '.db', '.sqlite',
]);

/** Archivos que solo meten ruido en las búsquedas. */
export const SKIPPED_IN_SEARCH = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb']);

const MAX_FILE_BYTES = 2_000_000;

// ── Rutas ─────────────────────────────────────────────────────────

/** Convierte una ruta del modelo en absoluta y comprueba que esté dentro del proyecto. */
export function resolvePath(root: string, input: string): string {
  const inside = (candidate: string) => {
    const rel = path.relative(root, candidate);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  let abs = path.resolve(root, input);
  // Muchos modelos escriben "/src/x.ts" queriendo decir "relativo al proyecto".
  if (!inside(abs) && /^[\\/][^\\/]/.test(input)) abs = path.resolve(root, input.slice(1));
  if (!inside(abs)) {
    throw new ToolError(`"${input}" está fuera del proyecto (${root}). Solo puedo trabajar dentro del proyecto.`);
  }
  return abs;
}

/** Ruta relativa al proyecto, con barras normales. */
export function displayPath(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/') || '.';
}

async function readTextFile(abs: string, shown: string): Promise<string> {
  const info = await stat(abs).catch(() => null);
  if (!info) throw new ToolError(`No existe el archivo ${shown}.`);
  if (info.isDirectory()) throw new ToolError(`${shown} es una carpeta; usa list_dir.`);
  if (info.size > MAX_FILE_BYTES) throw new ToolError(`${shown} es demasiado grande (${Math.round(info.size / 1024)} KB).`);
  const buffer = await readFile(abs);
  if (buffer.subarray(0, 8000).includes(0)) throw new ToolError(`${shown} parece un archivo binario.`);
  return buffer.toString('utf8');
}

// ── read_file ─────────────────────────────────────────────────────

export const readFileTool: Tool = {
  name: 'read_file',
  description: 'Lee un archivo de texto del proyecto. En archivos largos usa offset y limit para leer por partes.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Ruta relativa a la raíz del proyecto.' },
      offset: { type: 'integer', description: 'Línea desde la que empezar (1 = la primera). Opcional.' },
      limit: { type: 'integer', description: 'Cuántas líneas leer como máximo. Opcional, por defecto 400.' },
    },
    required: ['path'],
  },
  label: (args) => `Leer ${String(args.path ?? '')}`,
  async run(args, ctx) {
    const abs = resolvePath(ctx.root, str(args, 'path'));
    const shown = displayPath(ctx.root, abs);
    const lines = (await readTextFile(abs, shown)).replace(/\r\n/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (lines.length === 0) return `${shown} está vacío.`;

    const start = optInt(args, 'offset', 1, 1, lines.length);
    const limit = optInt(args, 'limit', 400, 1, 2000);
    const picked: string[] = [];
    let size = 0;
    for (let i = start - 1; i < lines.length && picked.length < limit; i++) {
      const line = lines[i].length > ctx.maxOutput ? `${lines[i].slice(0, ctx.maxOutput)} […]` : lines[i];
      if (picked.length > 0 && size + line.length + 1 > ctx.maxOutput) break;
      picked.push(line);
      size += line.length + 1;
    }
    const end = start - 1 + picked.length;
    let out = `${shown} · líneas ${start}-${end} de ${lines.length}\n${picked.join('\n')}`;
    if (end < lines.length) out += `\n[… faltan ${lines.length - end} líneas: usa offset=${end + 1} para seguir leyendo]`;
    return out;
  },
};

// ── list_dir ──────────────────────────────────────────────────────

export const listDirTool: Tool = {
  name: 'list_dir',
  description: 'Lista los archivos y carpetas del proyecto en forma de árbol.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Carpeta relativa a la raíz del proyecto. Por defecto ".".' },
      depth: { type: 'integer', description: 'Niveles de profundidad, de 1 a 4. Por defecto 2.' },
    },
  },
  label: (args) => `Listar ${String(args.path ?? '.')}`,
  async run(args, ctx) {
    const abs = resolvePath(ctx.root, optStr(args, 'path') ?? '.');
    const shown = displayPath(ctx.root, abs);
    const info = await stat(abs).catch(() => null);
    if (!info) throw new ToolError(`No existe la carpeta ${shown}.`);
    if (!info.isDirectory()) throw new ToolError(`${shown} es un archivo; usa read_file.`);

    const depth = optInt(args, 'depth', 2, 1, 4);
    const MAX_ENTRIES = 300;
    const lines: string[] = [];
    let truncated = false;
    const walk = async (dir: string, level: number): Promise<void> => {
      const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
        .filter((e) => e.name !== '.git')
        .sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
      for (const entry of entries) {
        if (lines.length >= MAX_ENTRIES) {
          truncated = true;
          return;
        }
        const indent = '  '.repeat(level);
        if (entry.isDirectory()) {
          const skipped = IGNORED_DIRS.has(entry.name);
          lines.push(`${indent}${entry.name}/${skipped ? ' (no se recorre)' : ''}`);
          if (!skipped && level + 1 < depth) await walk(path.join(dir, entry.name), level + 1);
        } else {
          lines.push(`${indent}${entry.name}`);
        }
      }
    };
    await walk(abs, 0);

    if (lines.length === 0) return `${shown}/ está vacía.`;
    let out = `${shown}/ · ${lines.length} elementos\n${lines.join('\n')}`;
    if (truncated) out += `\n[… lista recortada a ${MAX_ENTRIES} elementos]`;
    return clipLines(out, ctx.maxOutput);
  },
};

// ── search ────────────────────────────────────────────────────────

export const searchTool: Tool = {
  name: 'search',
  description: 'Busca un texto o una expresión regular en los archivos del proyecto. Devuelve líneas con el formato archivo:línea: contenido.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Texto o expresión regular a buscar.' },
      path: { type: 'string', description: 'Carpeta o archivo donde buscar. Por defecto, todo el proyecto.' },
      include: { type: 'string', description: 'Filtrar archivos con un patrón, por ejemplo "*.ts" o "src/**/*.py". Opcional.' },
      ignore_case: { type: 'boolean', description: 'No distinguir mayúsculas de minúsculas.' },
    },
    required: ['pattern'],
  },
  label: (args) => `Buscar "${String(args.pattern ?? '')}"${args.include ? ` en ${String(args.include)}` : ''}`,
  async run(args, ctx) {
    const pattern = str(args, 'pattern');
    const flags = optBool(args, 'ignore_case') ? 'i' : '';
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, flags);
    } catch {
      regex = new RegExp(escapeRegex(pattern), flags); // no era una expresión válida: buscar el texto literal
    }
    const base = resolvePath(ctx.root, optStr(args, 'path') ?? '.');
    const include = optStr(args, 'include');
    const accepts = include ? globMatcher(include) : null;

    const MAX_MATCHES = 100;
    const MAX_FILES = 20_000;
    const matches: string[] = [];
    let scanned = 0;
    let truncated = false;

    search: for await (const file of walkFiles(base, ctx.root, ctx.signal)) {
      const rel = displayPath(ctx.root, file);
      if (accepts && !accepts(rel)) continue;
      if (BINARY_EXTENSIONS.has(path.extname(file).toLowerCase()) || SKIPPED_IN_SEARCH.has(path.basename(file))) continue;
      if (++scanned > MAX_FILES) {
        truncated = true;
        break;
      }
      let text: string;
      try {
        if ((await stat(file)).size > 1_000_000) continue;
        const buffer = await readFile(file);
        if (buffer.subarray(0, 8000).includes(0)) continue;
        text = buffer.toString('utf8');
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!regex.test(lines[i])) continue;
        const line = lines[i].trim();
        matches.push(`${rel}:${i + 1}: ${line.length > 200 ? `${line.slice(0, 200)}…` : line}`);
        if (matches.length >= MAX_MATCHES) {
          truncated = true;
          break search;
        }
      }
    }

    if (matches.length === 0) return `Sin coincidencias para "${pattern}"${include ? ` en ${include}` : ''}.`;
    const header = `${matches.length} coincidencias${truncated ? ' (hay más; afina la búsqueda)' : ''}`;
    return clipLines(`${header}\n${matches.join('\n')}`, ctx.maxOutput);
  },
};

// ── find_files ────────────────────────────────────────────────────

export const findFilesTool: Tool = {
  name: 'find_files',
  description: 'Busca archivos por nombre o patrón (por ejemplo "hola.py", "*.ts" o "src/**/*.test.js") y devuelve sus rutas.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Nombre o patrón de archivo.' },
      path: { type: 'string', description: 'Carpeta donde buscar. Por defecto, todo el proyecto.' },
    },
    required: ['pattern'],
  },
  label: (args) => `Buscar archivos "${String(args.pattern ?? '')}"`,
  async run(args, ctx) {
    const pattern = str(args, 'pattern');
    const accepts = globMatcher(pattern);
    const base = resolvePath(ctx.root, optStr(args, 'path') ?? '.');
    const MAX_RESULTS = 200;
    const found: string[] = [];
    let truncated = false;
    for await (const file of walkFiles(base, ctx.root, ctx.signal)) {
      const rel = displayPath(ctx.root, file);
      if (!accepts(rel)) continue;
      found.push(rel);
      if (found.length >= MAX_RESULTS) {
        truncated = true;
        break;
      }
    }
    if (found.length === 0) return `No hay archivos que coincidan con "${pattern}".`;
    const header = `${found.length} ${found.length === 1 ? 'archivo' : 'archivos'}${truncated ? ' (hay más; afina el patrón)' : ''}`;
    return clipLines(`${header}\n${found.join('\n')}`, ctx.maxOutput);
  },
};

export async function* walkFiles(start: string, root: string, signal: AbortSignal): AsyncGenerator<string> {
  const info = await stat(start).catch(() => null);
  if (!info) throw new ToolError(`No existe ${displayPath(root, start)}.`);
  if (info.isFile()) {
    yield start;
    return;
  }
  const pending = [start];
  while (pending.length > 0) {
    if (signal.aborted) return;
    const dir = pending.pop()!;
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((x, y) => x.name.localeCompare(y.name));
    const subdirs: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) subdirs.push(full);
      } else if (entry.isFile()) {
        yield full;
      }
    }
    pending.push(...subdirs.reverse()); // así se recorren en orden alfabético
  }
}

/** "*.ts", "src/**\/*.py", "*.{js,jsx}", ".py" o un trozo del nombre. */
function globMatcher(glob: string): (rel: string) => boolean {
  let pattern = glob.trim().replace(/\\/g, '/');
  if (!/[*?{]/.test(pattern)) pattern = pattern.startsWith('.') ? `*${pattern}` : `*${pattern}*`;
  const regex = new RegExp(`^${globToRegex(pattern)}$`, 'i');
  const matchFullPath = pattern.includes('/');
  return (rel) => regex.test(matchFullPath ? rel : rel.slice(rel.lastIndexOf('/') + 1));
}

function globToRegex(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '{' && glob.indexOf('}', i) > i) {
      const close = glob.indexOf('}', i);
      out += `(?:${glob.slice(i + 1, close).split(',').map(escapeRegex).join('|')})`;
      i = close;
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

// ── edit_file ─────────────────────────────────────────────────────

export const editFileTool: Tool = {
  name: 'edit_file',
  description:
    'Reemplaza un fragmento exacto de un archivo existente. old_string debe copiarse tal cual del archivo (con su indentación) y aparecer una sola vez; incluye líneas vecinas si hace falta para que sea único. El usuario verá el cambio y debe aprobarlo.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Ruta relativa a la raíz del proyecto.' },
      old_string: { type: 'string', description: 'Texto exacto que se va a reemplazar.' },
      new_string: { type: 'string', description: 'Texto nuevo que lo sustituye.' },
      replace_all: { type: 'boolean', description: 'Reemplazar todas las apariciones. Por defecto false.' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  label: (args) => `Editar ${String(args.path ?? '')}`,
  async run(args, ctx) {
    const abs = resolvePath(ctx.root, str(args, 'path'));
    const shown = displayPath(ctx.root, abs);
    const before = await readTextFile(abs, shown);

    // Respetar los finales de línea del archivo (CRLF es habitual en Windows).
    const crlf = before.includes('\r\n');
    const eol = (s: string) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s.replace(/\r\n/g, '\n'));
    const oldText = eol(str(args, 'old_string'));
    const newText = eol(str(args, 'new_string', { allowEmpty: true }));
    if (oldText === newText) throw new ToolError('old_string y new_string son iguales: no hay nada que cambiar.');

    let count = before.split(oldText).length - 1;
    let target = oldText;
    if (count === 0) {
      // Los modelos chicos a veces copian mal espacios o sangría: se busca el bloque ignorando eso,
      // pero solo se usa si aparece exactamente una vez (nunca se adivina entre varias opciones).
      const loose = findIgnoringWhitespace(before, oldText);
      if (loose === null) {
        throw new ToolError(`No encontré old_string en ${shown}. Vuelve a leer el archivo y copia el fragmento exacto, con la misma indentación.`);
      }
      target = loose;
      count = 1;
    }
    const all = optBool(args, 'replace_all');
    if (count > 1 && !all) {
      throw new ToolError(`old_string aparece ${count} veces en ${shown}. Añade líneas vecinas para que sea único, o usa replace_all.`);
    }
    const after = all ? before.split(target).join(newText) : before.replace(target, () => newText);

    const decision = await ctx.approve({ kind: 'edit', path: shown, before, after });
    if (!decision.approved) return rejection(`la edición de ${shown}`, decision);
    ctx.recordChange?.(abs, before);
    await writeFile(abs, after, 'utf8');
    return `Editado ${shown} (${count} ${count === 1 ? 'reemplazo' : 'reemplazos'}).`;
  },
};

/**
 * Busca un bloque de líneas igual a `wanted` sin tener en cuenta espacios al inicio/final de cada línea.
 * Devuelve el texto exacto del archivo si hay una única coincidencia; si no hay o hay varias, null.
 */
export function findIgnoringWhitespace(text: string, wanted: string): string | null {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const want = wanted.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim());
  while (want.length > 0 && want[0] === '') want.shift();
  while (want.length > 0 && want[want.length - 1] === '') want.pop();
  if (want.length === 0) return null;
  const matches: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (want.every((w, j) => lines[i + j].trim() === w)) matches.push(i);
  }
  if (matches.length !== 1) return null;
  return lines.slice(matches[0], matches[0] + want.length).join(eol);
}

// ── write_file ────────────────────────────────────────────────────

export const writeFileTool: Tool = {
  name: 'write_file',
  description:
    'Crea un archivo nuevo, o reemplaza por completo uno existente, con el contenido indicado. Para cambios parciales usa edit_file. El usuario verá el cambio y debe aprobarlo.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Ruta relativa a la raíz del proyecto.' },
      content: { type: 'string', description: 'Contenido completo del archivo.' },
    },
    required: ['path', 'content'],
  },
  label: (args) => `Escribir ${String(args.path ?? '')}`,
  async run(args, ctx) {
    const abs = resolvePath(ctx.root, str(args, 'path'));
    const shown = displayPath(ctx.root, abs);
    let content = str(args, 'content', { allowEmpty: true });

    let before: string | null = null;
    if (existsSync(abs)) {
      before = await readTextFile(abs, shown);
      if (before.includes('\r\n')) content = content.replace(/\r?\n/g, '\r\n');
      if (before === content) return `${shown} ya tiene exactamente ese contenido; no hice cambios.`;
    }

    const decision = await ctx.approve({ kind: 'edit', path: shown, before, after: content });
    if (!decision.approved) return rejection(`escribir ${shown}`, decision);
    ctx.recordChange?.(abs, before);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
    const lineCount = content.replace(/\r?\n$/, '').split('\n').length;
    return `${before === null ? 'Creado' : 'Reescrito'} ${shown} (${lineCount} líneas).`;
  },
};
