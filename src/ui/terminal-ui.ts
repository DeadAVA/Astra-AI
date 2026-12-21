import type { AgentUI, ApprovalAnswer, ApprovalRequest, TodoItem } from '../events.js';
import { c } from './colors.js';
import { renderDiff, renderNewFile } from './diff.js';
import type { Terminal } from './terminal.js';
import { PLAN_FEEDBACK, type PermissionMode, autoApproves, planBlocks } from '../permissions.js';

/** Muestra los eventos del agente en la terminal. */
export class TerminalUI implements AgentUI {
  /** Modo de permisos: se cambia con /permisos o Shift+Tab. */
  permission: PermissionMode = 'normal';

  constructor(private term: Terminal) {}

  waiting(): void {
    this.term.startWaiting();
  }

  thinking(text: string): void {
    this.term.thinking(text);
  }

  text(text: string): void {
    this.term.text(text);
  }

  endStream(): void {
    this.term.endStream();
  }

  toolStart(label: string): void {
    this.term.toolStart(label);
  }

  toolEnd(output: string, isError: boolean): void {
    this.term.toolEnd(output, isError);
  }

  output(text: string): void {
    this.term.write(c.dim(text));
  }

  todos(items: TodoItem[]): void {
    const mark = { pendiente: '☐', 'en curso': '◐', hecho: '☑' } as const;
    this.term.print(c.bold('  Tareas'));
    for (const t of items) {
      const line = `    ${mark[t.status]} ${t.text}`;
      this.term.print(t.status === 'hecho' ? c.dim(line) : t.status === 'en curso' ? c.cyan(line) : line);
    }
  }

  notice(level: 'info' | 'warn', text: string): void {
    if (level === 'warn') this.term.warn(text);
    else this.term.info(text);
  }

  async approve(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
    if (planBlocks(this.permission, request)) {
      this.term.info('  ✋ modo plan: no se hacen cambios (Shift+Tab para cambiar de modo)');
      return { answer: 'no', feedback: PLAN_FEEDBACK };
    }
    if (autoApproves(this.permission, request)) {
      if (request.kind === 'edit') this.term.print(request.before === null ? renderNewFile(request.after) : renderDiff(request.before, request.after));
      this.term.info(`  ✓ aprobado automáticamente (modo ${this.permission})`);
      return { answer: 'yes' };
    }
    if (request.kind === 'edit') {
      this.term.print(request.before === null ? renderNewFile(request.after) : renderDiff(request.before, request.after));
    } else if (request.kind === 'command') {
      // La etiqueta ya muestra la primera línea; los comandos largos se muestran completos.
      if (request.command.includes('\n') || request.command.length > 100) {
        this.term.print(c.dim(`    ${request.command.replace(/\n/g, '\n    ')}`));
      }
    } else if (request.kind === 'mcp') {
      this.term.print(c.magenta(`    ${request.server} → ${request.tool}${request.readOnly ? ' (solo lectura)' : ''}`));
      this.term.print(c.dim(`    ${request.args}`));
    } else if (request.kind === 'browser') {
      this.term.print(c.magenta(`    ${request.action}`));
      this.term.print(c.dim(`    en ${request.url}`));
    } else {
      this.term.print(c.magenta(`    «${request.content}»`));
    }

    const answer = await this.term.confirm(signal);
    if (answer !== 'no' || signal.aborted) return { answer };
    const feedback = (await this.term.ask(c.dim('  ¿Qué debería hacer distinto? (Enter para omitir) '), signal))?.trim();
    return { answer, feedback: feedback || undefined };
  }
}
