import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_FILE = 20_000;
const FENCE = '```';

/**
 * Menciones con @: "revisa @src/app.js" adjunta el contenido de ese archivo al mensaje.
 * Solo archivos de texto dentro del proyecto; lo que no exista se deja tal cual.
 */
export function expandMentions(text: string, root: string): { text: string; attached: string[] } {
  const attached: string[] = [];
  const blocks: string[] = [];
  for (const match of text.matchAll(/(?:^|\s)@([^\s@,;:!?()"']+)/g)) {
    const rel = match[1].replace(/[.]+$/, '');
    const abs = path.resolve(root, rel);
    const inside = path.relative(root, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || attached.includes(rel)) continue;
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      const buffer = readFileSync(abs);
      if (buffer.subarray(0, 8000).includes(0)) continue; // binario
      let content = buffer.toString('utf8');
      if (content.length > MAX_FILE) content = `${content.slice(0, MAX_FILE)}\n[… recortado: usa read_file con offset para ver el resto]`;
      blocks.push(`Adjunto: ${rel}\n${FENCE}\n${content}\n${FENCE}`);
      attached.push(rel);
    } catch {
      // ilegible: se ignora
    }
  }
  return { text: blocks.length > 0 ? `${text}\n\n${blocks.join('\n\n')}` : text, attached };
}
