import { type ChildProcess, execSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Cliente MCP (Model Context Protocol) por stdio, sin dependencias.
 * Configuración con el mismo formato que Claude:
 *   ~/.astra/mcp.json          → para todos tus proyectos
 *   <proyecto>/.astra/mcp.json → solo ese proyecto (se suman; el del proyecto gana si se repite el nombre)
 *   { "mcpServers": { "nombre": { "command": "npx", "args": ["-y", "paquete"], "env": { "TOKEN": "…" } } } }
 * Las herramientas se ofrecen al modelo como mcp__<servidor>__<herramienta>.
 */

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * Variables que se obtienen ejecutando un comando al arrancar, por ejemplo
   * { "GITHUB_PERSONAL_ACCESS_TOKEN": "gh auth token" }: así el token nunca se guarda en un archivo.
   */
  envFromCommand?: Record<string, string>;
  /** false para desactivarlo sin borrarlo. */
  enabled?: boolean;
  /**
   * Palabras que activan sus herramientas: solo se envían al modelo cuando la conversación las menciona
   * (ahorra contexto). Por defecto, el nombre del servidor.
   */
  keywords?: string[];
}

export interface McpTool {
  /** Nombre completo para el modelo: mcp__servidor__herramienta */
  name: string;
  server: string;
  tool: string;
  description: string;
  parameters: object;
  /** El servidor dice que solo lee (annotations.readOnlyHint). */
  readOnly: boolean;
  keywords: string[];
}

export interface McpCallResult {
  output: string;
  isError: boolean;
  images: string[];
}

const PROTOCOL_VERSION = '2025-06-18';
const INIT_TIMEOUT_MS = 60_000; // npx puede tardar en descargar el paquete la primera vez
const CALL_TIMEOUT_MS = 120_000;

export function loadMcpConfig(root: string, home?: string): Record<string, McpServerConfig> {
  const base = home ?? (process.env.ASTRA_HOME ? path.resolve(process.env.ASTRA_HOME) : path.join(homedir(), '.astra'));
  const merged: Record<string, McpServerConfig> = {};
  for (const file of [path.join(base, 'mcp.json'), path.join(root, '.astra', 'mcp.json')]) {
    if (!existsSync(file)) continue;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as { mcpServers?: Record<string, McpServerConfig> };
      for (const [name, cfg] of Object.entries(data.mcpServers ?? {})) {
        if (cfg && typeof cfg.command === 'string' && cfg.enabled !== false) merged[name] = cfg;
      }
    } catch {
      // un mcp.json roto no debe impedir que Astra arranque; /mcp lo informa
    }
  }
  return merged;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);

class McpServer {
  status: 'iniciando' | 'listo' | 'error' = 'iniciando';
  error = '';
  tools: McpTool[] = [];
  private proc: ChildProcess | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private stderr = '';

  constructor(
    readonly name: string,
    private config: McpServerConfig,
    private cwd: string,
  ) {}

  async start(): Promise<void> {
    try {
      const isWindows = process.platform === 'win32';
      const args = this.config.args ?? [];
      const env: Record<string, string> = { ...(process.env as Record<string, string>), ...this.config.env };
      for (const [name, command] of Object.entries(this.config.envFromCommand ?? {})) {
        try {
          env[name] = execSync(command, { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        } catch {
          throw new Error(`no pude obtener ${name} con "${command}" (¿iniciaste sesión?)`);
        }
        if (!env[name]) throw new Error(`"${command}" no devolvió nada para ${name}`);
      }
      // En Windows, "npx", "uvx", etc. son .cmd: se lanzan a través de cmd.exe.
      const proc = isWindows
        ? spawn([this.config.command, ...args].map(quoteWin).join(' '), { shell: true, cwd: this.cwd, env, windowsHide: true })
        : spawn(this.config.command, args, { cwd: this.cwd, env });
      this.proc = proc;
      proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => this.onData(chunk));
      proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        this.stderr = (this.stderr + chunk).slice(-2000);
      });
      proc.on('error', (err) => this.fail(`no se pudo ejecutar: ${err.message}`));
      proc.on('exit', (code) => this.fail(`se cerró (código ${code ?? '?'})${this.stderr ? `: ${this.stderr.trim().split('\n').pop()}` : ''}`));

      await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'astra', version: '0.7.0' },
      }, INIT_TIMEOUT_MS);
      this.notify('notifications/initialized');

      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const page = (await this.request('tools/list', cursor ? { cursor } : {}, INIT_TIMEOUT_MS)) as {
          tools?: { name: string; description?: string; inputSchema?: object; annotations?: { readOnlyHint?: boolean } }[];
          nextCursor?: string;
        };
        for (const t of page.tools ?? []) {
          tools.push({
            name: `mcp__${safeName(this.name)}__${safeName(t.name)}`,
            server: this.name,
            tool: t.name,
            description: (t.description ?? '').slice(0, 1000),
            parameters: t.inputSchema ?? { type: 'object', properties: {} },
            readOnly: t.annotations?.readOnlyHint === true,
            keywords: (this.config.keywords?.length ? this.config.keywords : [this.name]).map((k) => String(k).toLowerCase()),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      this.tools = tools;
      this.status = 'listo';
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    }
  }

  async call(tool: string, args: object, signal: AbortSignal): Promise<McpCallResult> {
    if (this.status !== 'listo') return { output: `El servidor MCP "${this.name}" no está disponible: ${this.error}`, isError: true, images: [] };
    const onAbort = () => this.notify('notifications/cancelled', { reason: 'cancelado por el usuario' });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = (await this.request('tools/call', { name: tool, arguments: args }, CALL_TIMEOUT_MS, signal)) as {
        content?: { type: string; text?: string; data?: string; mimeType?: string; resource?: { text?: string; uri?: string } }[];
        structuredContent?: unknown;
        isError?: boolean;
      };
      const texts: string[] = [];
      const images: string[] = [];
      for (const part of result.content ?? []) {
        if (part.type === 'text' && part.text) texts.push(part.text);
        else if (part.type === 'image' && part.data) images.push(part.data);
        else if (part.type === 'resource' && part.resource) texts.push(part.resource.text ?? `[recurso ${part.resource.uri ?? ''}]`);
      }
      if (texts.length === 0 && result.structuredContent !== undefined) texts.push(JSON.stringify(result.structuredContent, null, 2));
      return { output: texts.join('\n\n') || '(sin resultado)', isError: result.isError === true, images };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  stop(): void {
    try {
      this.proc?.kill();
    } catch {
      // ya cerrado
    }
  }

  private fail(message: string): void {
    if (this.status === 'error') return;
    if (this.status === 'listo' && !message) return;
    this.status = 'error';
    this.error = message;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`MCP ${this.name}: ${message}`));
    }
    this.pending.clear();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // algunos servidores escriben logs por stdout
      }
      if (msg.id !== undefined && !msg.method) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message ?? 'error del servidor MCP'));
        else p.resolve(msg.result);
      } else if (msg.id !== undefined && msg.method) {
        // Petición del servidor (ping, sampling…): respondemos lo mínimo.
        this.write({ jsonrpc: '2.0', id: msg.id, ...(msg.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'no soportado por Astra' } }) });
      }
    }
  }

  private request(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.name}: "${method}" no respondió en ${timeoutMs / 1000} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      signal?.addEventListener(
        'abort',
        () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new DOMException('Cancelado', 'AbortError'));
        },
        { once: true },
      );
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params?: object): void {
    this.write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  private write(message: object): void {
    this.proc?.stdin?.write(`${JSON.stringify(message)}\n`);
  }
}

function quoteWin(arg: string): string {
  return /^[A-Za-z0-9_@./:=+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

/** Todos los servidores MCP configurados para un proyecto. Se arrancan una vez y se reutilizan. */
export class McpManager {
  private servers = new Map<string, McpServer>();
  private starting: Promise<void> | null = null;

  constructor(private root: string) {}

  /** Arranca los servidores configurados (en paralelo). Seguro de llamar varias veces. */
  start(): Promise<void> {
    this.starting ??= (async () => {
      const config = loadMcpConfig(this.root);
      for (const [name, cfg] of Object.entries(config)) this.servers.set(name, new McpServer(name, cfg, this.root));
      await Promise.all([...this.servers.values()].map((s) => s.start()));
    })();
    return this.starting;
  }

  tools(): McpTool[] {
    return [...this.servers.values()].flatMap((s) => (s.status === 'listo' ? s.tools : []));
  }

  find(name: string): McpTool | undefined {
    return this.tools().find((t) => t.name === name);
  }

  status(): { name: string; status: string; error: string; tools: number }[] {
    return [...this.servers.values()].map((s) => ({ name: s.name, status: s.status, error: s.error, tools: s.tools.length }));
  }

  call(tool: McpTool, args: object, signal: AbortSignal): Promise<McpCallResult> {
    return this.servers.get(tool.server)!.call(tool.tool, args, signal);
  }

  stop(): void {
    for (const s of this.servers.values()) s.stop();
  }
}
