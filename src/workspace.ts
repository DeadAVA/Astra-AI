import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { projectKeyOf } from './project.js';
import { type Skill, loadSkills, sanitizeSkills } from './skills.js';

/** Notas del proyecto que Astra lee siempre (como un README para el asistente). */
export const NOTES_FILE = 'ASTRA.md';
const MAX_NOTES_CHARS = 6000;

/**
 * Lo que el modelo necesita saber del proyecto. Se calcula en la PC donde están los archivos
 * (que puede no ser la del servidor) y viaja con cada turno.
 */
export interface Workspace {
  root: string;
  projectKey: string;
  /** Sistema operativo y shell donde se ejecutan los comandos. */
  system: string;
  /** Contenido de la raíz, en una línea. */
  entries: string;
  /** Contenido de ASTRA.md, si existe. */
  notes: string | null;
  /** Skills del proyecto (.astra/skills). */
  skills: Skill[];
  /** Herramientas de los servidores MCP que corren en la PC del usuario. */
  mcpTools?: { name: string; description: string; parameters: object; keywords?: string[] }[];
}

export function describeWorkspace(root: string): Workspace {
  return {
    root,
    projectKey: projectKeyOf(root),
    system: systemName(),
    entries: rootEntries(root),
    notes: projectNotes(root),
    skills: loadSkills(path.join(root, '.astra', 'skills'), 'proyecto'),
  };
}

/** Valida un Workspace recibido por la red (viene de otra máquina: no se confía en él). */
export function sanitizeWorkspace(value: unknown): Workspace | null {
  if (!value || typeof value !== 'object') return null;
  const w = value as Record<string, unknown>;
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : null);
  const root = text(w.root, 1000);
  const projectKey = text(w.projectKey, 1000);
  if (!root || !projectKey) return null;
  return {
    root,
    projectKey,
    system: text(w.system, 200) ?? 'desconocido',
    entries: text(w.entries, 5000) ?? '',
    notes: text(w.notes, MAX_NOTES_CHARS + 100),
    skills: sanitizeSkills(w.skills),
    mcpTools: sanitizeMcpTools(w.mcpTools),
  };
}

function sanitizeMcpTools(value: unknown): Workspace['mcpTools'] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === 'object')
    .filter((t) => typeof t.name === 'string' && /^mcp__[A-Za-z0-9_-]{1,100}$/.test(t.name))
    .slice(0, 100)
    .map((t) => ({
      name: String(t.name),
      description: typeof t.description === 'string' ? t.description.slice(0, 1000) : '',
      parameters: t.parameters && typeof t.parameters === 'object' ? (t.parameters as object) : { type: 'object', properties: {} },
      keywords: Array.isArray(t.keywords) ? t.keywords.filter((k): k is string => typeof k === 'string').slice(0, 20).map((k) => k.slice(0, 40).toLowerCase()) : [],
    }));
}

function systemName(): string {
  if (process.platform === 'win32') return 'Windows (los comandos se ejecutan con cmd.exe)';
  if (process.platform === 'darwin') return 'macOS (los comandos se ejecutan con sh)';
  return `${process.platform} (los comandos se ejecutan con sh)`;
}

function rootEntries(root: string): string {
  try {
    const names = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.name !== '.git')
      .sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (names.length === 0) return '(carpeta vacía)';
    if (names.length <= 40) return names.join(', ');
    return `${names.slice(0, 40).join(', ')}, … (${names.length - 40} más)`;
  } catch {
    return '(no se pudo leer)';
  }
}

function projectNotes(root: string): string | null {
  const file = path.join(root, NOTES_FILE);
  if (!existsSync(file)) return null;
  try {
    const text = readFileSync(file, 'utf8').trim();
    return text.length > MAX_NOTES_CHARS ? `${text.slice(0, MAX_NOTES_CHARS)}\n[… recortado]` : text;
  } catch {
    return null;
  }
}
