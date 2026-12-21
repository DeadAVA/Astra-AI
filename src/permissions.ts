import type { ApprovalRequest } from './events.js';

/**
 * Modos de permiso (como los de Claude Code):
 *   plan      → solo investiga y propone un plan; no cambia nada
 *   normal    → pregunta todo
 *   ediciones → acepta solo las ediciones de archivos; pregunta comandos, navegador y memorias
 *   auto      → acepta ediciones, memorias y abrir sitios, y comandos de solo lectura o pruebas;
 *               sigue preguntando comandos que pueden cambiar o borrar cosas, y clics/escritura en formularios
 */
export type PermissionMode = 'plan' | 'normal' | 'ediciones' | 'auto';

export const PERMISSION_MODES: { id: PermissionMode; label: string; description: string }[] = [
  { id: 'plan', label: 'Modo plan', description: 'Investiga y propone un plan; no cambia nada hasta que lo apruebes' },
  { id: 'normal', label: 'Pedir permiso', description: 'Pregunta antes de cada edición, comando o acción' },
  { id: 'ediciones', label: 'Aceptar ediciones', description: 'Edita archivos sin preguntar; pregunta comandos y navegador' },
  { id: 'auto', label: 'Automático', description: 'Solo pregunta lo arriesgado: comandos que cambian cosas y formularios' },
];

/** Orden al pulsar Shift+Tab. */
export const PERMISSION_CYCLE: PermissionMode[] = ['normal', 'ediciones', 'auto', 'plan'];

export function parsePermissionMode(value: unknown): PermissionMode {
  return value === 'ediciones' || value === 'auto' || value === 'plan' ? value : 'normal';
}

/** Comandos que solo leen o ejecutan pruebas/compilación, sin encadenar ni redirigir nada. */
export function isSafeCommand(command: string): boolean {
  const c = command.trim();
  if (/[;&|><`]|\$\(/.test(c)) return false;
  return /^(git (status|diff|log|show|branch)|npm (test|run (test|lint|build|check))|npx (tsc|vitest|jest)|node --test|pnpm (test|build)|yarn (test|build)|pytest|python -m pytest|cargo (test|build|check)|go (test|build|vet)|dir|ls|type|cat|tsc)\b/i.test(c);
}

export function autoApproves(mode: PermissionMode, request: ApprovalRequest): boolean {
  if (mode === 'normal' || mode === 'plan') return false;
  if (request.kind === 'edit') return true;
  if (mode === 'ediciones') return false;
  if (request.kind === 'memory') return true;
  if (request.kind === 'command') return isSafeCommand(request.command);
  // MCP: solo las herramientas que el propio servidor marca como de solo lectura.
  if (request.kind === 'mcp') return request.readOnly;
  // Navegador: abrir sitios sí; clics en botones y escribir en formularios, no.
  return request.kind === 'browser' && request.action.startsWith('Abrir ');
}

/** En modo plan se rechaza todo lo que cambia algo; solo se permiten comandos de solo lectura y abrir sitios. */
export function planBlocks(mode: PermissionMode, request: ApprovalRequest): boolean {
  if (mode !== 'plan') return false;
  if (request.kind === 'command') return !isSafeCommand(request.command) || /^(npm|pnpm|yarn|cargo|go|npx)\b/i.test(request.command.trim());
  if (request.kind === 'browser') return !request.action.startsWith('Abrir ');
  if (request.kind === 'mcp') return !request.readOnly;
  return true;
}

export const PLAN_FEEDBACK =
  'Estás en MODO PLAN: no modifiques archivos ni ejecutes nada que cambie el sistema. Investiga lo necesario, escribe un plan numerado y espera a que el usuario lo apruebe.';

/** Instrucción que se antepone a los mensajes en modo plan. */
export const PLAN_PREFIX =
  '[MODO PLAN] Investiga lo justo (normalmente basta con leer 2 a 4 archivos; no repitas listados ni lecturas) y responde con un plan numerado de los cambios que harías, indicando los archivos afectados. No edites archivos ni ejecutes comandos que cambien cosas: el usuario revisará el plan y luego cambiará de modo para que lo ejecutes.\n\n';
