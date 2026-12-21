import type { TodoItem } from '../events.js';
import { type Tool, ToolError, str } from './types.js';

const STATUSES = ['pendiente', 'en curso', 'hecho'] as const;

/** Lista de tareas visible para el usuario mientras Astra trabaja (como la de Claude Code). */
export const todoWriteTool: Tool = {
  name: 'todo_write',
  description:
    'Muestra y actualiza tu lista de tareas para trabajos de varios pasos. Envía SIEMPRE la lista completa, con el estado de cada tarea (pendiente, en curso, hecho). Úsala al empezar una tarea de 3 o más pasos y actualízala al terminar cada paso.',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description: 'La lista completa de tareas.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'La tarea, en pocas palabras.' },
            status: { type: 'string', enum: [...STATUSES] },
          },
          required: ['text', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  label: () => 'Actualizar lista de tareas',
  async run(args, ctx) {
    const raw = typeof args.todos === 'string' ? safeParse(args.todos) : args.todos;
    if (!Array.isArray(raw)) throw new ToolError('"todos" debe ser una lista de {text, status}.');
    const items: TodoItem[] = raw
      .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === 'object')
      .map((t) => ({
        text: String(t.text ?? t.content ?? '').slice(0, 200),
        status: STATUSES.includes(t.status as TodoItem['status']) ? (t.status as TodoItem['status']) : 'pendiente',
      }))
      .filter((t) => t.text)
      .slice(0, 30);
    ctx.setTodos?.(items);
    const done = items.filter((t) => t.status === 'hecho').length;
    return `Lista actualizada: ${done} de ${items.length} hechas.`;
  },
};

/** Subagente: investiga el proyecto con herramientas de solo lectura y devuelve un resumen corto. */
export const exploreTool: Tool = {
  name: 'explore',
  description:
    'Lanza un subagente que investiga el proyecto por su cuenta (lee, busca y lista archivos; no puede modificar nada) y te devuelve solo un resumen. Úsalo para preguntas que requieren revisar muchos archivos ("¿dónde se valida el login?"), así no llenas tu contexto.',
  parameters: {
    type: 'object',
    properties: { task: { type: 'string', description: 'Qué debe averiguar, con todo el detalle necesario.' } },
    required: ['task'],
  },
  label: (args) => `Subagente: ${String(args.task ?? '').slice(0, 80)}`,
  async run(args, ctx) {
    if (!ctx.explore) throw new Error('Aquí no se pueden lanzar subagentes.');
    return ctx.explore(str(args, 'task'));
  },
};

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
