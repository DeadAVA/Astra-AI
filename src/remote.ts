import type { Turn } from './agent.js';
import type { Backend, BackendInfo, ModelInfo } from './backend.js';
import type { ConversationSummary, Memory } from './db.js';
import type { Effort } from './effort.js';
import type { Skill } from './skills.js';
import type { AgentUI, ApprovalRequest, TodoItem } from './events.js';
import type { ToolExecutor } from './executor.js';
import type { Args } from './tools/types.js';
import type { Workspace } from './workspace.js';

interface ServerEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * Cliente del servidor Astra: el modelo, el historial y las memorias están en el servidor;
 * las herramientas (archivos y comandos) se ejecutan aquí, en esta PC.
 */
export class RemoteBackend implements Backend {
  private sessionId = '';
  private cached: BackendInfo | null = null;

  constructor(
    private baseUrl: string,
    private apiKey: string,
    private ui: AgentUI,
    private executor: ToolExecutor,
    private workspace: () => Workspace,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  async connect(opts: { model?: string; effort?: string }): Promise<void> {
    const data = (await this.post('/api/sessions', { workspace: this.workspace(), ...opts })) as {
      sessionId: string;
      info: BackendInfo;
    };
    this.sessionId = data.sessionId;
    this.cached = data.info;
  }

  info(): BackendInfo {
    if (!this.cached) throw new Error('No hay conexión con el servidor.');
    return this.cached;
  }

  async send(text: string, signal: AbortSignal, images: string[] = []): Promise<void> {
    // Al interrumpir se avisa al servidor y se sigue leyendo hasta que cierre el turno.
    const onAbort = () => void this.post(this.path('cancel'), {}).catch(() => {});
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(this.baseUrl + this.path('turn'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ text, images, workspace: this.workspace() }),
      });
      if (!res.ok || !res.body) throw new Error(await errorFrom(res));

      let outcome: ServerEvent | null = null;
      for await (const event of readEvents(res.body)) {
        if (event.type === 'done' || event.type === 'error') {
          outcome = event;
          if (event.info) this.cached = event.info as BackendInfo;
          continue;
        }
        if (event.type === 'request') {
          await this.handleRequest(event, signal);
          continue;
        }
        this.dispatch(event);
      }
      if (!outcome) throw new Error('Se cortó la conexión con el servidor.');
      if (outcome.type === 'error') {
        if (outcome.aborted || signal.aborted) throw new DOMException('Interrumpido', 'AbortError');
        throw new Error(String(outcome.message ?? 'Error en el servidor.'));
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private dispatch(e: ServerEvent): void {
    const ui = this.ui;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    switch (e.type) {
      case 'waiting':
        return ui.waiting();
      case 'thinking':
        return ui.thinking(str(e.text));
      case 'text':
        return ui.text(str(e.text));
      case 'endStream':
        return ui.endStream();
      case 'toolStart':
        return ui.toolStart(str(e.label));
      case 'toolEnd':
        return ui.toolEnd(str(e.output), e.isError === true);
      case 'output':
        return ui.output(str(e.text));
      case 'todos':
        return ui.todos?.(Array.isArray(e.items) ? (e.items as TodoItem[]) : []);
      case 'notice':
        return ui.notice(e.level === 'warn' ? 'warn' : 'info', str(e.text));
    }
  }

  /** El servidor pide ejecutar una herramienta o aprobar algo: se hace aquí y se le responde. */
  private async handleRequest(e: ServerEvent, signal: AbortSignal): Promise<void> {
    let result: unknown;
    if (e.kind === 'tool') {
      const args = e.args && typeof e.args === 'object' ? (e.args as Args) : {};
      const maxOutput = typeof e.maxOutput === 'number' ? e.maxOutput : 8000;
      result = await this.executor.run(String(e.name ?? ''), args, maxOutput, signal);
    } else {
      result = await this.ui.approve(e.request as ApprovalRequest, signal);
    }
    await this.post(this.path('respond'), { id: e.id, result }).catch(() => {});
  }

  reset(): Promise<void> {
    return this.call('reset');
  }
  load(id: number): Promise<boolean> {
    return this.call('load', id);
  }
  recentTurns(limit: number): Promise<Turn[]> {
    return this.call('recentTurns', limit);
  }
  setModel(name: string): Promise<boolean> {
    return this.call('setModel', name);
  }
  setEffort(effort: Effort): Promise<void> {
    return this.call('setEffort', effort);
  }
  setThink(on: boolean): Promise<void> {
    return this.call('setThink', on);
  }
  models(): Promise<ModelInfo[]> {
    return this.call('models');
  }
  conversations(): Promise<ConversationSummary[]> {
    return this.call('conversations');
  }
  async lastConversationId(): Promise<number | undefined> {
    return (await this.call<number | null>('lastConversationId')) ?? undefined;
  }
  memories(): Promise<Memory[]> {
    return this.call('memories');
  }
  addMemory(content: string, global: boolean): Promise<number> {
    return this.call('addMemory', content, global);
  }
  deleteMemory(id: number): Promise<boolean> {
    return this.call('deleteMemory', id);
  }
  async skills(): Promise<Skill[]> {
    // Las del proyecto viajan con el workspace; se envía actualizado antes de pedir la lista.
    return this.call('skills', this.workspace());
  }

  private async call<T>(method: string, ...args: unknown[]): Promise<T> {
    const data = (await this.post(this.path('call'), { method, args })) as { result: T; info: BackendInfo };
    this.cached = data.info;
    return data.result;
  }

  private path(action: string): string {
    return `/api/sessions/${this.sessionId}/${action}`;
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' };
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, { method: 'POST', headers: this.headers(), body: JSON.stringify(body) });
    } catch {
      throw new Error(`No puedo conectar con el servidor ${this.baseUrl}.`);
    }
    if (!res.ok) throw new Error(await errorFrom(res));
    return res.json();
  }
}

async function errorFrom(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const message = (JSON.parse(text) as { error?: string }).error;
    if (message) return message;
  } catch {
    // no era JSON (por ejemplo, una página de error de Cloudflare)
  }
  return `El servidor respondió ${res.status}${res.status === 502 || res.status === 530 ? ': ¿está encendido el servidor Astra?' : ''}.`;
}

/** Lee Server-Sent Events: bloques "data: {json}" separados por una línea en blanco. */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) yield JSON.parse(data) as ServerEvent;
    }
  }
}
