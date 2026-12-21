import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chromeLink } from './bridge.js';
import { Checkpoints } from './checkpoints.js';
import { McpManager } from './mcp.js';
import { runCommandTool } from './tools/shell.js';
import type { AgentUI, ApprovalKind, ApprovalRequest } from './events.js';
import { WORKSPACE_TOOLS } from './tools/index.js';
import type { Args, Decision, Tool, ToolContext } from './tools/types.js';

export interface ToolResult {
  output: string;
  isError: boolean;
  /** Capturas en base64 (por ejemplo, del navegador). */
  images?: string[];
}

/**
 * Ejecuta las herramientas que tocan el proyecto (archivos y comandos).
 * En local corren aquí mismo; con servidor, el servidor se las pide a la PC del usuario.
 */
export interface ToolExecutor {
  run(name: string, args: Args, maxOutput: number, signal: AbortSignal): Promise<ToolResult>;
}

/** Recuerda las aprobaciones "todas en esta sesión" y pregunta el resto a la interfaz. */
export class Approver {
  private always = new Set<ApprovalKind>();

  constructor(private ui: AgentUI) {}

  async approve(request: ApprovalRequest, signal: AbortSignal): Promise<Decision> {
    if (this.always.has(request.kind)) {
      this.ui.notice('info', '  (aprobado: elegiste "todas" en esta sesión)');
      return { approved: true };
    }
    const { answer, feedback } = await this.ui.approve(request, signal);
    if (answer === 'always') this.always.add(request.kind);
    if (answer !== 'no') return { approved: true };
    // Lo que la persona explique le llega al modelo como corrección.
    return { approved: false, feedback: signal.aborted ? undefined : feedback };
  }
}

export class LocalExecutor implements ToolExecutor {
  constructor(
    private root: string,
    private approver: Approver,
    private ui: AgentUI,
  ) {
    // El puente con la extensión de Chrome se abre desde ya, para que tenga tiempo de conectarse.
    chromeLink.start();
    this.checkpoints = new Checkpoints(root);
    this.mcp = new McpManager(root);
  }

  /** Puntos de restauración de esta PC (/deshacer), guardados en disco. */
  readonly checkpoints: Checkpoints;
  /** Servidores MCP configurados para este proyecto (corren en esta PC). */
  readonly mcp: McpManager;

  async run(name: string, args: Args, maxOutput: number, signal: AbortSignal): Promise<ToolResult> {
    if (name.startsWith('mcp__')) return this.runMcp(name, args, maxOutput, signal);
    const tool = WORKSPACE_TOOLS.get(name);
    if (!tool) {
      // El servidor ofrece una herramienta que este Astra no conoce: este lado está desactualizado.
      this.ui.notice('warn', `Tu Astra no tiene la herramienta "${name}" que pide el servidor: recarga VS Code o actualiza Astra.`);
      return { output: `Error: la herramienta "${name}" no está disponible en la PC del usuario (versión antigua de Astra).`, isError: true };
    }
    let changed = false;
    const result = await runTool(tool, args, {
      root: this.root,
      signal,
      maxOutput,
      approve: (request) => this.approver.approve(request, signal),
      output: (text) => this.ui.output(text),
      recordChange: (file, before) => {
        changed = true;
        this.checkpoints.record(file, before);
      },
    });
    if (changed && !result.isError) {
      const hook = await this.runHook('despuesDeEditar', maxOutput, signal);
      if (hook) result.output += `\n\nHook "despuesDeEditar" (${hook.command}):\n${hook.output}`;
    }
    return result;
  }

  /** Herramienta de un servidor MCP: pide aprobación (salvo las de solo lectura en modo automático). */
  private async runMcp(name: string, args: Args, maxOutput: number, signal: AbortSignal): Promise<ToolResult> {
    await this.mcp.start();
    const tool = this.mcp.find(name);
    if (!tool) return { output: `Error: la herramienta MCP "${name}" no está disponible (revisa /mcp).`, isError: true };
    const decision = await this.approver.approve(
      { kind: 'mcp', server: tool.server, tool: tool.tool, args: JSON.stringify(args).slice(0, 1500), readOnly: tool.readOnly },
      signal,
    );
    if (!decision.approved) {
      return {
        output: decision.feedback ? `El usuario rechazó usar ${tool.tool} y dijo: "${decision.feedback}".` : `El usuario rechazó usar ${tool.tool}.`,
        isError: false,
      };
    }
    try {
      const result = await this.mcp.call(tool, args, signal);
      const output = result.output.length > maxOutput ? `${result.output.slice(0, maxOutput)}\n[… recortado]` : result.output;
      return { output: result.isError ? `Error de ${tool.server}: ${output}` : output, isError: result.isError, images: result.images.slice(0, 2) };
    } catch (err) {
      return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  }

  /**
   * Hooks del proyecto (.astra/hooks.json), por ejemplo {"despuesDeEditar": "npm run lint"}.
   * Pasan por la misma aprobación que cualquier comando: un repositorio ajeno no puede ejecutar nada solo.
   */
  private async runHook(event: string, maxOutput: number, signal: AbortSignal): Promise<{ command: string; output: string } | null> {
    const file = path.join(this.root, '.astra', 'hooks.json');
    if (!existsSync(file)) return null;
    let command: unknown;
    try {
      command = (JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as Record<string, unknown>)[event];
    } catch {
      return { command: '(hooks.json)', output: 'hooks.json no es JSON válido.' };
    }
    if (typeof command !== 'string' || !command.trim()) return null;
    this.ui.toolStart(`Hook ${event}: ${command}`);
    const result = await runTool(runCommandTool, { command }, {
      root: this.root,
      signal,
      maxOutput: Math.min(maxOutput, 4000),
      approve: (request) => this.approver.approve(request, signal),
      output: (text) => this.ui.output(text),
    });
    this.ui.toolEnd(result.output, result.isError);
    return { command, output: result.output };
  }
}

/** Ejecuta una herramienta convirtiendo cualquier error en texto para el modelo. */
export async function runTool(tool: Tool, args: Args, ctx: ToolContext): Promise<ToolResult> {
  if (ctx.signal.aborted) return { output: 'Cancelado por el usuario.', isError: true };
  try {
    const result = await tool.run(args, ctx);
    return typeof result === 'string' ? { output: result, isError: false } : { output: result.output, isError: false, images: result.images };
  } catch (err) {
    return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}
