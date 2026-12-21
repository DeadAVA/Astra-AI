/**
 * Contrato entre el núcleo (agente) y cualquier interfaz: terminal, extensión de VS Code o servidor.
 * El agente nunca escribe en pantalla ni lee del teclado: solo llama a estos métodos.
 */

/** Lo que el agente pide aprobar. Cada interfaz decide cómo mostrarlo (diff en texto, visor de VS Code…). */
export type ApprovalRequest =
  | { kind: 'edit'; path: string; before: string | null; after: string }
  | { kind: 'command'; command: string }
  | { kind: 'memory'; content: string; scope: 'proyecto' | 'global' }
  | { kind: 'browser'; action: string; url: string }
  | { kind: 'mcp'; server: string; tool: string; args: string; readOnly: boolean };

export type ApprovalKind = ApprovalRequest['kind'];

export interface TodoItem {
  text: string;
  status: 'pendiente' | 'en curso' | 'hecho';
}

export interface ApprovalAnswer {
  /** "always" = aprobar este tipo de acción el resto de la sesión. */
  answer: 'yes' | 'no' | 'always';
  /** Lo que la persona explicó al rechazar. */
  feedback?: string;
}

export interface AgentUI {
  /** El modelo empezó a trabajar (mostrar "pensando…"). */
  waiting(): void;
  thinking(text: string): void;
  text(text: string): void;
  /** Terminó una respuesta del modelo (con o sin texto). */
  endStream(): void;
  toolStart(label: string): void;
  toolEnd(output: string, isError: boolean): void;
  /** Salida en vivo de un comando. */
  output(text: string): void;
  notice(level: 'info' | 'warn', text: string): void;
  /** Lista de tareas del modelo (como la de Claude Code). */
  todos?(items: TodoItem[]): void;
  approve(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer>;
}
