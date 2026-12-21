import { c } from './colors.js';

const CONTEXT = 2;
const MAX_LINES = 120;
/** Límite de la tabla del diff (filas × columnas) para no gastar demasiada memoria. */
const MAX_CELLS = 4_000_000;

type Op = { kind: ' ' | '-' | '+'; text: string; oldLine: number; newLine: number };

/** Diff por líneas con algo de contexto, para que el usuario vea exactamente qué cambia. */
export function renderDiff(before: string, after: string): string {
  const a = toLines(before);
  const b = toLines(after);
  const ops = diffLines(a, b);

  const visible = new Uint8Array(ops.length);
  let changes = 0;
  ops.forEach((op, k) => {
    if (op.kind === ' ') return;
    changes++;
    for (let d = -CONTEXT; d <= CONTEXT; d++) if (k + d >= 0 && k + d < ops.length) visible[k + d] = 1;
  });
  if (changes === 0) return c.dim('    (sin cambios)');

  const width = String(Math.max(a.length, b.length)).length;
  const num = (n: number) => String(n + 1).padStart(width);
  const separator = c.dim(`    ${' '.repeat(width)} ⋯`);
  const out: string[] = [];
  ops.forEach((op, k) => {
    if (!visible[k]) {
      if (out.length > 0 && out[out.length - 1] !== separator) out.push(separator);
      return;
    }
    if (op.kind === '-') out.push(c.red(`    ${num(op.oldLine)} - ${op.text}`));
    else if (op.kind === '+') out.push(c.green(`    ${num(op.newLine)} + ${op.text}`));
    else out.push(c.dim(`    ${num(op.newLine)}   ${op.text}`));
  });
  if (out[out.length - 1] === separator) out.pop();
  return limit(out);
}

export function renderNewFile(content: string): string {
  const lines = toLines(content);
  const width = String(lines.length).length;
  return limit([
    c.dim('    (archivo nuevo)'),
    ...lines.map((line, i) => c.green(`    ${String(i + 1).padStart(width)} + ${line}`)),
  ]);
}

function diffLines(a: string[], b: string[]): Op[] {
  // Prefijo y sufijo comunes: casi todos los cambios son locales y así la tabla es pequeña.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ kind: ' ', text: a[i], oldLine: i, newLine: i });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  if (n * m <= MAX_CELLS) {
    // Subsecuencia común más larga (programación dinámica, desde el final).
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] = midA[i] === midB[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        ops.push({ kind: ' ', text: midA[i], oldLine: start + i, newLine: start + j });
        i++;
        j++;
      } else if (i < n && (j === m || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
        ops.push({ kind: '-', text: midA[i], oldLine: start + i, newLine: start + j });
        i++;
      } else {
        ops.push({ kind: '+', text: midB[j], oldLine: start + i, newLine: start + j });
        j++;
      }
    }
  } else {
    for (let i = 0; i < n; i++) ops.push({ kind: '-', text: midA[i], oldLine: start + i, newLine: start });
    for (let j = 0; j < m; j++) ops.push({ kind: '+', text: midB[j], oldLine: endA, newLine: start + j });
  }

  for (let k = 0; k < a.length - endA; k++) {
    ops.push({ kind: ' ', text: a[endA + k], oldLine: endA + k, newLine: endB + k });
  }
  return ops;
}

function toLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function limit(lines: string[]): string {
  if (lines.length <= MAX_LINES) return lines.join('\n');
  return [...lines.slice(0, MAX_LINES), c.dim(`    … ${lines.length - MAX_LINES} líneas más`)].join('\n');
}
