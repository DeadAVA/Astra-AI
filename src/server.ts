import { createHash, randomBytes } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { Agent } from './agent.js';
import { LocalBackend } from './backend.js';
import type { Config } from './config.js';
import type { Store } from './db.js';
import { parseEffort } from './effort.js';
import type { AgentUI, ApprovalAnswer, ApprovalRequest, TodoItem } from './events.js';
import { Approver, type ToolExecutor, type ToolResult } from './executor.js';
import { type OllamaClient, resolveModel } from './ollama.js';
import type { Args } from './tools/types.js';
import { type Workspace, sanitizeWorkspace } from './workspace.js';
import { learningRoutes } from './learning.js';

/** Cloudflare corta las conexiones sin datos tras ~100 s: se manda una señal mucho antes. */
const HEARTBEAT_MS = 15_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const SESSION_IDLE_MS = 6 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER = 5;

export const KEY_PREFIX = 'astra_';

export function newApiKey(): string {
  return KEY_PREFIX + randomBytes(24).toString('base64url');
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export interface ServerOptions {
  config: Config;
  store: Store;
  ollama: OllamaClient;
  host: string;
  port: number;
  version: string;
  log: (message: string) => void;
}

type PendingKind = 'tool' | 'approval';

/** Una conversación abierta desde un cliente. El agente vive aquí; las herramientas corren en el cliente. */
class Session {
  readonly id = randomBytes(16).toString('hex');
  lastUsed = Date.now();
  readonly agent: Agent;
  readonly backend: LocalBackend;
  turn: AbortController | null = null;
  private stream: ServerResponse | null = null;
  private pending = new Map<string, { kind: PendingKind; maxOutput: number; resolve: (value: unknown) => void }>();

  constructor(
    readonly user: string,
    public workspace: Workspace,
    opts: ServerOptions,
    effort: string,
  ) {
    const ui = new SessionUI(this);
    const approver = new Approver(ui);
    const executor: ToolExecutor = {
      run: (name: string, args: Args, maxOutput: number, signal: AbortSignal) =>
        this.request<ToolResult>('tool', { name, args, maxOutput }, maxOutput, signal, { output: 'Cancelado por el usuario.', isError: true }),
    };
    this.agent = new Agent({
      ollama: opts.ollama,
      store: opts.store,
      ui,
      config: { ...opts.config, effort, user },
      user,
      workspace: () => this.workspace,
      executor,
      approver,
    });
    this.backend = new LocalBackend(this.agent, opts.store, opts.ollama, user, () => this.workspace.projectKey, opts.config.cloudModels);
  }

  attach(stream: ServerResponse | null): void {
    this.stream = stream;
  }

  emit(event: object): void {
    if (this.stream && !this.stream.writableEnded) this.stream.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  /** Pide algo al cliente (ejecutar una herramienta o aprobar algo) y espera su respuesta. */
  request<T>(kind: PendingKind, payload: object, maxOutput: number, signal: AbortSignal, fallback: T): Promise<T> {
    if (signal.aborted || !this.stream) return Promise.resolve(fallback);
    const id = randomBytes(8).toString('hex');
    return new Promise<T>((resolve) => {
      const onAbort = () => {
        this.pending.delete(id);
        resolve(fallback);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        kind,
        maxOutput,
        resolve: (value) => {
          signal.removeEventListener('abort', onAbort);
          this.pending.delete(id);
          resolve(value as T);
        },
      });
      this.emit({ type: 'request', id, kind, ...payload });
    });
  }

  /** Respuesta del cliente; se valida porque viene de otra máquina. */
  respond(id: string, value: unknown): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    const v = (value ?? {}) as Record<string, unknown>;
    if (entry.kind === 'tool') {
      const output = typeof v.output === 'string' ? v.output.slice(0, entry.maxOutput * 2) : 'Error: respuesta inválida del cliente.';
      // Hasta 2 capturas de como mucho ~3 MB cada una.
      const images = Array.isArray(v.images)
        ? v.images.filter((img): img is string => typeof img === 'string' && img.length < 4_000_000 && /^[A-Za-z0-9+/=]+$/.test(img)).slice(0, 2)
        : undefined;
      entry.resolve({ output, isError: v.isError === true || typeof v.output !== 'string', images } satisfies ToolResult);
    } else {
      const answer = v.answer === 'yes' || v.answer === 'always' ? v.answer : 'no';
      const feedback = typeof v.feedback === 'string' && v.feedback.trim() ? v.feedback.slice(0, 2000) : undefined;
      entry.resolve({ answer, feedback } satisfies ApprovalAnswer);
    }
    return true;
  }
}

/** Reenvía los eventos del agente al cliente como Server-Sent Events. */
class SessionUI implements AgentUI {
  constructor(private session: Session) {}
  waiting(): void {
    this.session.emit({ type: 'waiting' });
  }
  thinking(text: string): void {
    this.session.emit({ type: 'thinking', text });
  }
  text(text: string): void {
    this.session.emit({ type: 'text', text });
  }
  endStream(): void {
    this.session.emit({ type: 'endStream' });
  }
  toolStart(label: string): void {
    this.session.emit({ type: 'toolStart', label });
  }
  toolEnd(output: string, isError: boolean): void {
    // El cliente solo muestra un resumen: no hace falta mandar el resultado completo.
    this.session.emit({ type: 'toolEnd', output: output.slice(0, 500), isError });
  }
  output(text: string): void {
    this.session.emit({ type: 'output', text });
  }
  todos(items: TodoItem[]): void {
    this.session.emit({ type: 'todos', items });
  }
  notice(level: 'info' | 'warn', text: string): void {
    this.session.emit({ type: 'notice', level, text });
  }
  approve(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
    return this.session.request<ApprovalAnswer>('approval', { request }, 0, signal, { answer: 'no' });
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function startServer(opts: ServerOptions): Promise<void> {
  const { store, ollama, config, log } = opts;
  const sessions = new Map<string, Session>();

  // Limpieza de sesiones abandonadas.
  setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) if (!s.turn && now - s.lastUsed > SESSION_IDLE_MS) sessions.delete(id);
  }, 10 * 60 * 1000).unref();

  const authenticate = (req: IncomingMessage): string => {
    const header = req.headers.authorization ?? '';
    const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const user = key.startsWith(KEY_PREFIX) ? store.userByKeyHash(hashKey(key)) : undefined;
    if (!user) throw new HttpError(401, 'Clave inválida o ausente.');
    return user;
  };

  const sessionFor = (id: string, user: string): Session => {
    const session = sessions.get(id);
    if (!session || session.user !== user) throw new HttpError(404, 'La sesión no existe o expiró. Vuelve a abrir Astra.');
    session.lastUsed = Date.now();
    return session;
  };

  const createSession = async (user: string, body: Record<string, unknown>) => {
    const workspace = sanitizeWorkspace(body.workspace);
    if (!workspace) throw new HttpError(400, 'Falta la descripción del proyecto.');
    const own = [...sessions.values()].filter((s) => s.user === user).sort((a, b) => a.lastUsed - b.lastUsed);
    while (own.length >= MAX_SESSIONS_PER_USER) {
      const oldest = own.shift()!;
      oldest.turn?.abort();
      sessions.delete(oldest.id);
    }
    const installed = (await ollama.models()).map((m) => m.name);
    const wanted = typeof body.model === 'string' && body.model ? body.model : config.model;
    const model = resolveModel(wanted, installed);
    if (!model) throw new HttpError(400, `El modelo "${wanted}" no está instalado en el servidor. Disponibles: ${installed.join(', ')}`);
    const effort = (typeof body.effort === 'string' && parseEffort(body.effort)) || parseEffort(config.effort) || 'medio';
    const session = new Session(user, workspace, opts, effort);
    await session.agent.setModel(model);
    sessions.set(session.id, session);
    log(`${user} abrió una sesión (${model}, ${workspace.root})`);
    return { sessionId: session.id, info: session.backend.info() };
  };

  const runTurn = async (session: Session, body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => {
    if (session.turn) throw new HttpError(409, 'Ya hay una respuesta en curso en esta sesión.');
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 100_000) throw new HttpError(400, 'Mensaje vacío o demasiado largo.');
    const workspace = sanitizeWorkspace(body.workspace);
    if (workspace) session.workspace = workspace;

    const controller = new AbortController();
    session.turn = controller;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': conectado\n\n');
    session.attach(res);
    const heartbeat = setInterval(() => res.write(': sigo vivo\n\n'), HEARTBEAT_MS);
    // Si el cliente se desconecta a mitad de la respuesta, se cancela el turno.
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void req;

    try {
      // Hasta 4 imágenes en base64 (el cuerpo completo ya está limitado a 8 MB).
      const images = Array.isArray(body.images)
        ? body.images.filter((img): img is string => typeof img === 'string' && /^[A-Za-z0-9+/=]+$/.test(img)).slice(0, 4)
        : [];
      await session.agent.send(text, controller.signal, images);
      session.emit({ type: 'done', info: session.backend.info() });
    } catch (err) {
      session.emit({
        type: 'error',
        aborted: controller.signal.aborted,
        message: err instanceof Error ? err.message : String(err),
        info: session.backend.info(),
      });
    } finally {
      clearInterval(heartbeat);
      session.turn = null;
      session.lastUsed = Date.now();
      session.attach(null);
      res.end();
    }
  };

  /** Operaciones de los comandos con "/": cada una valida sus argumentos. */
  const call = async (session: Session, method: unknown, args: unknown[]): Promise<unknown> => {
    const b = session.backend;
    const int = (v: unknown) => {
      if (!Number.isInteger(v) || (v as number) <= 0) throw new HttpError(400, 'Número inválido.');
      return v as number;
    };
    const text = (v: unknown, max: number) => {
      if (typeof v !== 'string' || !v.trim() || v.length > max) throw new HttpError(400, 'Texto inválido.');
      return v.trim();
    };
    switch (method) {
      case 'reset':
        return b.reset();
      case 'load':
        return b.load(int(args[0]));
      case 'recentTurns':
        return b.recentTurns(Math.min(50, int(args[0])));
      case 'setModel':
        return b.setModel(text(args[0], 200));
      case 'setEffort': {
        const effort = parseEffort(String(args[0] ?? ''));
        if (!effort) throw new HttpError(400, 'Esfuerzo inválido.');
        return b.setEffort(effort);
      }
      case 'setThink':
        return b.setThink(args[0] === true);
      case 'models':
        return b.models();
      case 'conversations':
        return b.conversations();
      case 'lastConversationId':
        return (await b.lastConversationId()) ?? null;
      case 'memories':
        return b.memories();
      case 'addMemory':
        return b.addMemory(text(args[0], 2000), args[1] === true);
      case 'deleteMemory':
        return b.deleteMemory(int(args[0]));
      case 'skills': {
        const workspace = sanitizeWorkspace(args[0]);
        if (workspace) session.workspace = workspace;
        return b.skills();
      }
      default:
        throw new HttpError(400, 'Operación desconocida.');
    }
  };

  const learning = learningRoutes({ store, hashKey, keyPrefix: KEY_PREFIX, home: config.home, log });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/api/health') return sendJson(res, 200, { ok: true, version: opts.version });
    if (await learning(req, res, url)) return;
    if (req.method !== 'POST') throw new HttpError(404, 'No encontrado.');

    const user = authenticate(req);
    const body = await readJson(req);
    if (url.pathname === '/api/sessions') return sendJson(res, 200, await createSession(user, body));

    const match = /^\/api\/sessions\/([0-9a-f]{32})\/(turn|respond|cancel|call)$/.exec(url.pathname);
    if (!match) throw new HttpError(404, 'No encontrado.');
    const session = sessionFor(match[1], user);
    switch (match[2]) {
      case 'turn':
        return runTurn(session, body, req, res);
      case 'respond':
        return sendJson(res, 200, { ok: session.respond(String(body.id ?? ''), body.result) });
      case 'cancel':
        session.turn?.abort();
        return sendJson(res, 200, { ok: true });
      case 'call': {
        // Mientras responde se puede cambiar modelo o esfuerzo y consultar listas; cambiar de conversación, no.
        if (session.turn && (body.method === 'reset' || body.method === 'load')) {
          throw new HttpError(409, 'Espera a que termine la respuesta en curso para cambiar de conversación.');
        }
        const result = await call(session, body.method, Array.isArray(body.args) ? body.args : []);
        return sendJson(res, 200, { result: result ?? null, info: session.backend.info() });
      }
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log(`Error: ${err instanceof Error ? err.message : String(err)}`);
      if (res.headersSent) return res.end();
      sendJson(res, status, { error: status === 500 ? 'Error interno del servidor.' : (err as Error).message });
    });
  });
  server.requestTimeout = 0; // los turnos pueden durar varios minutos

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Petición demasiado grande.');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, 'JSON inválido.');
  }
}
