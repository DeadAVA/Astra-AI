import type { ApprovalRequest, TodoItem } from '../events.js';
import type { Skill } from '../skills.js';
import type { KnowledgeResult } from '../knowledge.js';

export type { ApprovalKind, ApprovalRequest } from '../events.js';

export type Args = Record<string, unknown>;

export interface Decision {
  approved: boolean;
  /** Lo que el usuario explicó al rechazar, si escribió algo. */
  feedback?: string;
}

export interface ToolContext {
  root: string;
  signal: AbortSignal;
  /** Máximo de caracteres que una herramienta debería devolver al modelo. */
  maxOutput: number;
  /** Pide aprobación a la persona; la interfaz decide cómo mostrar el cambio. */
  approve(request: ApprovalRequest): Promise<Decision>;
  /** Muestra salida en vivo (por ejemplo, la de un comando). */
  output(text: string): void;
  /** Antes de cambiar un archivo: guarda su estado para /deshacer (null = no existía). */
  recordChange?(absPath: string, before: string | null): void;
  /** Lista de tareas (todo_write); solo donde corre el agente. */
  setTodos?(items: TodoItem[]): void;
  /** Subagente explorador (explore); solo donde corre el agente. */
  explore?(task: string): Promise<string>;
  /** Guarda una memoria; solo existe donde corre el agente (no en la PC del cliente). */
  saveMemory?(content: string, global: boolean): number;
  /** Skills disponibles (globales y del proyecto); solo donde corre el agente. */
  skills?(): Skill[];
  /** Ruta y contenido actual de una skill global (null si no existe). */
  skillPath?(name: string): { path: string; before: string | null };
  saveSkill?(name: string, content: string): void;
  /** Base de conocimiento del servidor (RAG); solo donde corre el agente y existe el servicio. */
  knowledge?: {
    search(query: string, k: number, signal: AbortSignal): Promise<KnowledgeResult[]>;
    save(title: string, text: string, signal: AbortSignal): Promise<string>;
  };
}

export interface Tool {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, object>; required?: string[] };
  /** Una línea para mostrar en pantalla cuando se usa la herramienta. */
  label(args: Args): string;
  /** Texto para el modelo; opcionalmente con imágenes (JPEG/PNG en base64) para modelos con visión. */
  run(args: Args, ctx: ToolContext): Promise<string | { output: string; images?: string[] }>;
}

/** Error que se devuelve al modelo como texto para que pueda corregirse. */
export class ToolError extends Error {}

export function str(args: Args, key: string, opts: { allowEmpty?: boolean } = {}): string {
  const value = args[key];
  if (typeof value === 'string' && (opts.allowEmpty || value.length > 0)) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new ToolError(`Falta el parámetro "${key}" (texto).`);
}

export function optStr(args: Args, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** Los modelos pequeños a veces mandan números como texto ("10"): se aceptan. */
export function optInt(args: Args, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function optBool(args: Args, key: string): boolean {
  const value = args[key];
  return value === true || value === 'true';
}

export function rejection(action: string, decision: Decision): string {
  return decision.feedback
    ? `El usuario rechazó ${action} y dijo: "${decision.feedback}". Sigue su indicación.`
    : `El usuario rechazó ${action}. No lo repitas; pregúntale qué prefiere.`;
}

/** Recorta por líneas completas. */
export function clipLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  return `${text.slice(0, cut > 0 ? cut : max)}\n[… recortado: ${text.length - max} caracteres más]`;
}

/** Recorta conservando principio y final (en la salida de comandos los errores suelen estar al final). */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${text.length - max} caracteres omitidos …]\n${text.slice(-tail)}`;
}
