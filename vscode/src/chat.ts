import { randomBytes } from 'node:crypto';
import path from 'node:path';
import * as vscode from 'vscode';
import { EFFORTS, parseEffort } from '../../src/effort.js';
import type { AgentUI, ApprovalAnswer, ApprovalRequest, TodoItem } from '../../src/events.js';
import { Approver, LocalExecutor } from '../../src/executor.js';
import { describeCapabilities, modelNote } from '../../src/ollama.js';
import { RemoteBackend } from '../../src/remote.js';
import { expandMentions } from '../../src/mentions.js';
import { PERMISSION_MODES, PLAN_FEEDBACK, PLAN_PREFIX, type PermissionMode, autoApproves, parsePermissionMode, planBlocks } from '../../src/permissions.js';
import { skillPrompt } from '../../src/skills.js';
import { renderDiff, renderNewFile } from '../../src/ui/diff.js';
import { describeWorkspace } from '../../src/workspace.js';

const KEY_SECRET = 'astra.apiKey';

/** Contenido de los diffs que se abren con el visor nativo de VS Code. */
export class DiffDocuments implements vscode.TextDocumentContentProvider {
  private docs = new Map<string, string>();

  set(uri: vscode.Uri, content: string): void {
    this.docs.set(uri.toString(), content);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? '';
  }
}

/** Lo que comparten todas las pestañas y el panel lateral. */
export interface Shared {
  context: vscode.ExtensionContext;
  diffs: DiffDocuments;
  /** Abre una pestaña nueva (desde el botón "＋" de una pestaña). */
  openTab: () => void;
  /** Último editor de texto activo (al enfocar el chat, VS Code deja de considerarlo "activo"). */
  lastEditor: () => vscode.TextEditor | undefined;
}

interface Attachment {
  label: string;
  content: string;
}

const MAX_ATTACHMENT = 20_000;
const FENCE = '```';

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (answer: ApprovalAnswer) => void;
}

/** Un chat (en una pestaña o en el panel lateral), con su propia sesión en el servidor. */
export class ChatController {
  readonly approvals = new Map<string, PendingApproval>();
  private backend: RemoteBackend | null = null;
  private executor: LocalExecutor | null = null;
  private connecting: Promise<RemoteBackend> | null = null;
  private turn: AbortController | null = null;
  private server = '';
  private root = '';
  private disposed = false;
  /** Modo de permisos (se recuerda entre sesiones). */
  permission: PermissionMode;

  constructor(
    private shared: Shared,
    private webview: vscode.Webview,
    private mode: 'tab' | 'sidebar',
    private onTitle: (title: string) => void = () => {},
    /** Conversación a reabrir (al restaurar una pestaña después de reiniciar VS Code). */
    private restore: { conversationId: number; title?: string } | null = null,
  ) {
    this.permission = parsePermissionMode(shared.context.globalState.get('astra.permission'));
    const media = vscode.Uri.joinPath(shared.context.extensionUri, 'media');
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    webview.html = html(webview, media, mode);
    webview.onDidReceiveMessage((message: Record<string, unknown>) => {
      this.onMessage(message).catch((err: unknown) => this.post({ type: 'error', message: errorText(err) }));
    });
  }

  post(message: object): void {
    if (!this.disposed) void this.webview.postMessage(message);
  }

  dispose(): void {
    this.turn?.abort();
    this.executor?.mcp.stop();
    this.disposed = true;
  }

  disconnect(): void {
    this.turn?.abort();
    this.backend = null;
  }

  async newChat(): Promise<void> {
    if (this.turn) return;
    if (this.backend) await this.backend.reset();
    this.post({ type: 'cleared' });
    this.onTitle('Astra');
    this.postInfo();
  }

  async reloadKey(): Promise<void> {
    this.backend = null;
    await this.refresh();
  }

  private ready = false;
  private pendingAttach: string | null = null;

  /** Adjunta algo en cuanto el panel esté listo (por ejemplo, al abrirlo desde "Preguntar sobre la selección"). */
  queueAttach(what: string): void {
    if (this.ready) void this.attach(what);
    else this.pendingAttach = what;
  }

  private async onMessage(m: Record<string, unknown>): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        if (this.pendingAttach) {
          await this.attach(this.pendingAttach);
          this.pendingAttach = null;
        }
        return this.refresh();
      case 'send':
        return this.send(
          String(m.text ?? ''),
          Array.isArray(m.attachments) ? (m.attachments as Attachment[]) : [],
          Array.isArray(m.images) ? (m.images as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 4) : [],
        );
      case 'mcpStatus': {
        const servers = this.executor?.mcp.status() ?? [];
        const text = servers.length
          ? servers.map((s) => `${s.status === 'listo' ? '●' : '○'} ${s.name}: ${s.status === 'listo' ? `${s.tools} herramientas` : s.status === 'iniciando' ? 'iniciando…' : s.error}`).join('\n')
          : 'No hay servidores MCP. Configúralos en ~/.astra/mcp.json o .astra/mcp.json (mismo formato que Claude).';
        this.post({ type: 'notice', level: 'info', text });
        return;
      }
      case 'undo': {
        const undone = this.executor?.checkpoints.undo();
        if (!undone) {
          this.post({ type: 'notice', level: 'info', text: 'No hay cambios de Astra para deshacer en esta sesión.' });
          return;
        }
        const files = undone.files.map((f) => vscode.workspace.asRelativePath(f, false)).join(', ');
        this.post({ type: 'notice', level: 'warn', text: `↺ Deshecho «${undone.label}»: ${files}` });
        return;
      }
      case 'setPermission':
        this.permission = parsePermissionMode(m.mode);
        await this.shared.context.globalState.update('astra.permission', this.permission);
        this.post({ type: 'permission', mode: this.permission, modes: PERMISSION_MODES });
        return;
      case 'attach':
        return this.attach(String(m.what ?? ''));
      case 'skillsList': {
        const skills = await (await this.connect()).skills();
        this.post({ type: 'skillsList', skills: skills.map((x) => ({ name: x.name, description: x.description, scope: x.scope })) });
        return;
      }
      case 'stop':
        this.turn?.abort();
        return;
      case 'new':
        // En una pestaña, "＋" abre otra pestaña (como Claude); en el panel lateral, limpia.
        if (this.mode === 'tab') this.shared.openTab();
        else await this.newChat();
        return;
      case 'title':
        this.onTitle(String(m.title ?? 'Astra'));
        return;
      case 'setKey':
        await vscode.commands.executeCommand('astra.setKey');
        return;
      case 'setModel': {
        const backend = await this.connect();
        if (!(await backend.setModel(String(m.name ?? '')))) this.post({ type: 'error', message: `El modelo ${String(m.name)} no está instalado en el servidor.` });
        this.postInfo();
        return;
      }
      case 'setEffort': {
        const effort = parseEffort(String(m.level ?? ''));
        if (!effort) return;
        await (await this.connect()).setEffort(effort);
        this.postInfo();
        return;
      }
      case 'history': {
        const rows = await (await this.connect()).conversations();
        this.post({ type: 'conversations', rows });
        return;
      }
      case 'open': {
        const backend = await this.connect();
        if (!(await backend.load(Number(m.id)))) {
          this.post({ type: 'error', message: 'No encontré esa conversación.' });
          return;
        }
        this.post({ type: 'cleared' });
        this.post({ type: 'recent', turns: await backend.recentTurns(30) });
        if (typeof m.title === 'string' && m.title) this.onTitle(m.title);
        this.postInfo();
        return;
      }
      case 'approvalAnswer': {
        const pending = this.approvals.get(String(m.id));
        const answer = m.answer === 'yes' || m.answer === 'always' ? m.answer : 'no';
        const feedback = typeof m.feedback === 'string' && m.feedback.trim() ? m.feedback.trim() : undefined;
        pending?.resolve({ answer, feedback });
        return;
      }
      case 'openDiff':
        return this.openDiff(String(m.id));
    }
  }

  private async refresh(): Promise<void> {
    try {
      const backend = await this.connect();
      const restore = this.restore;
      this.restore = null;
      if (restore && (await backend.load(restore.conversationId))) {
        this.post({ type: 'cleared' });
        this.post({ type: 'recent', turns: await backend.recentTurns(30), title: restore.title });
        if (restore.title) this.onTitle(restore.title);
      }
      this.postInfo();
      this.post({ type: 'permission', mode: this.permission, modes: PERMISSION_MODES });
      const models = await backend.models();
      this.post({
        type: 'models',
        models: models.map((x) => ({
          name: x.name,
          description: [modelNote(x.name), describeCapabilities(x.capabilities).replace(/[()]/g, ''), x.size > 0 ? `${(x.size / 1e9).toFixed(1)} GB` : ''].filter(Boolean).join(' · '),
          tools: x.capabilities.includes('tools'),
          vision: x.capabilities.includes('vision'),
        })),
      });
    } catch (err) {
      this.post({ type: 'error', message: errorText(err), needsKey: /clave/i.test(errorText(err)) });
    }
  }

  private postInfo(): void {
    if (!this.backend) return;
    this.post({ type: 'info', info: this.backend.info(), efforts: EFFORTS, server: this.server, root: this.root });
  }

  /** Adjunta el archivo abierto, la selección o un archivo elegido de la lista. */
  private async attach(what: string): Promise<void> {
    const editor = this.shared.lastEditor();
    const rel = (uri: vscode.Uri) => vscode.workspace.asRelativePath(uri, false);
    let attachment: Attachment | null = null;
    if (what === 'selection' || what === 'file') {
      if (!editor) {
        this.post({ type: 'error', message: 'No hay ningún archivo abierto en el editor.' });
        return;
      }
      const doc = editor.document;
      const sel = editor.selection;
      if (what === 'selection' && !sel.isEmpty) {
        attachment = { label: `${rel(doc.uri)}:${sel.start.line + 1}-${sel.end.line + 1}`, content: doc.getText(sel) };
      } else {
        attachment = { label: rel(doc.uri), content: doc.getText() };
      }
    } else if (what === 'pick') {
      const files = await vscode.workspace.findFiles('**/*', '{**/node_modules/**,**/.git/**,**/dist/**,**/out/**}', 3000);
      const picked = await vscode.window.showQuickPick(
        files.map((uri) => ({ label: rel(uri), uri })).sort((a, b) => a.label.localeCompare(b.label)),
        { title: 'Adjuntar archivo a Astra', placeHolder: 'Escribe para buscar…' },
      );
      if (!picked) return;
      attachment = { label: picked.label, content: new TextDecoder().decode(await vscode.workspace.fs.readFile(picked.uri)) };
    }
    if (!attachment) return;
    if (attachment.content.length > MAX_ATTACHMENT) {
      attachment.content = `${attachment.content.slice(0, MAX_ATTACHMENT)}\n[… recortado: el archivo es más largo; pídele a Astra que lo lea por partes]`;
    }
    this.post({ type: 'attached', attachment });
  }

  private async send(text: string, attachments: Attachment[] = [], images: string[] = []): Promise<void> {
    if (!text.trim() || this.turn) return;
    const typed = text;
    const files = attachments
      .filter((a) => a && typeof a.label === 'string' && typeof a.content === 'string')
      .map((a) => `Adjunto: ${a.label}\n${FENCE}\n${a.content.slice(0, MAX_ATTACHMENT + 200)}\n${FENCE}`);
    if (files.length > 0) text = `${text}\n\n${files.join('\n\n')}`;
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (folder) {
      const expanded = expandMentions(text, folder);
      if (expanded.attached.length > 0) this.post({ type: 'notice', level: 'info', text: `📎 ${expanded.attached.join(', ')}` });
      text = expanded.text;
    }
    if (this.permission === 'plan' && !text.startsWith('/')) text = PLAN_PREFIX + text;
    const backend = await this.connect();

    // /skills lista las skills; /<nombre> [detalles] usa una.
    if (text.startsWith('/')) {
      const [name, ...rest] = text.slice(1).trim().split(/\s+/);
      const skills = await backend.skills();
      if (name.toLowerCase() === 'skills') {
        const list = skills.map((s) => `/${s.name} — ${s.description} (${s.scope})`).join('\n');
        this.post({ type: 'notice', level: 'info', text: list || 'Todavía no hay skills. Pídele a Astra: "créame una skill para…".' });
        return;
      }
      const skill = skills.find((s) => s.name === name.toLowerCase());
      if (skill) {
        this.post({ type: 'notice', level: 'info', text: `Usando la skill ${skill.name}…` });
        text = skillPrompt(skill, rest.join(' '));
      }
    }
    const turn = new AbortController();
    this.turn = turn;
    this.post({ type: 'busy', busy: true });
    try {
      this.executor?.checkpoints.startTurn(typed);
      await backend.send(text, turn.signal, images);
    } catch (err) {
      if (turn.signal.aborted) {
        this.post({ type: 'notice', level: 'warn', text: '(interrumpido)' });
      } else {
        // Si el servidor se reinició, la sesión ya no existe: se abre otra en el próximo mensaje.
        if (/sesión no existe/i.test(errorText(err))) this.backend = null;
        this.post({ type: 'error', message: errorText(err) });
      }
    } finally {
      this.turn = null;
      this.post({ type: 'busy', busy: false });
      this.postInfo();
    }
  }

  private connect(): Promise<RemoteBackend> {
    if (this.backend) return Promise.resolve(this.backend);
    this.connecting ??= this.openSession().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async openSession(): Promise<RemoteBackend> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new Error('Abre una carpeta de proyecto (Archivo → Abrir carpeta) para usar Astra.');
    const root = folder.uri.fsPath;
    const config = vscode.workspace.getConfiguration('astra');
    const server = config.get<string>('server') || 'http://127.0.0.1:7860';

    const secrets = this.shared.context.secrets;
    let key = await secrets.get(KEY_SECRET);
    if (!key) {
      key = await askKey();
      if (!key) throw new Error('Falta tu clave del servidor. Usa el botón "Configurar clave".');
      await secrets.store(KEY_SECRET, key);
    }

    const ui = new WebviewUI(this);
    const executor = new LocalExecutor(root, new Approver(ui), ui);
    this.executor = executor;
    // MCP: los servidores corren en esta PC; sus herramientas viajan con la descripción del proyecto.
    await executor.mcp.start();
    for (const s of executor.mcp.status()) {
      if (s.status !== 'listo') this.post({ type: 'notice', level: 'warn', text: `MCP ${s.name}: ${s.error}` });
    }
    const backend = new RemoteBackend(server, key, ui, executor, () => ({
      ...describeWorkspace(root),
      mcpTools: executor.mcp.tools().map((t) => ({ name: t.name, description: `[MCP ${t.server}] ${t.description}`, parameters: t.parameters, keywords: t.keywords })),
    }));
    await backend.connect({ model: config.get<string>('model') || undefined, effort: config.get<string>('effort') || undefined });
    this.backend = backend;
    this.server = server;
    this.root = root;
    return backend;
  }

  private async openDiff(id: string): Promise<void> {
    const pending = this.approvals.get(id);
    if (!pending || pending.request.kind !== 'edit') return;
    const { path: file, before, after } = pending.request;
    const name = path.basename(file);
    const left = vscode.Uri.from({ scheme: 'astra-diff', path: `/${id}/antes/${name}` });
    const right = vscode.Uri.from({ scheme: 'astra-diff', path: `/${id}/propuesto/${name}` });
    this.shared.diffs.set(left, before ?? '');
    this.shared.diffs.set(right, after);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${file} (cambio propuesto por Astra)`, {
      preview: true,
      viewColumn: vscode.ViewColumn.Beside,
    });
  }
}

/** Panel lateral (ícono de Astra en la barra de actividades). */
export class SidebarProvider implements vscode.WebviewViewProvider {
  controller: ChatController | null = null;

  constructor(private shared: Shared) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.controller = new ChatController(this.shared, view.webview, 'sidebar');
    view.onDidDispose(() => this.controller?.dispose());
  }
}

/** Lleva los eventos del agente al webview y espera allí las aprobaciones. */
class WebviewUI implements AgentUI {
  constructor(private chat: ChatController) {}

  waiting(): void {
    this.chat.post({ type: 'waiting' });
  }
  thinking(text: string): void {
    this.chat.post({ type: 'thinking', text });
  }
  text(text: string): void {
    this.chat.post({ type: 'text', text });
  }
  endStream(): void {
    this.chat.post({ type: 'endStream' });
  }
  toolStart(label: string): void {
    this.chat.post({ type: 'toolStart', label });
  }
  toolEnd(output: string, isError: boolean): void {
    this.chat.post({ type: 'toolEnd', output: output.split('\n', 1)[0] ?? '', isError });
  }
  output(text: string): void {
    this.chat.post({ type: 'output', text });
  }
  notice(level: 'info' | 'warn', text: string): void {
    this.chat.post({ type: 'notice', level, text: text.trim() });
  }
  todos(items: TodoItem[]): void {
    this.chat.post({ type: 'todos', items });
  }

  approve(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
    if (planBlocks(this.chat.permission, request)) {
      this.chat.post({ type: 'notice', level: 'info', text: '✋ Modo plan: no se hacen cambios. Cambia de modo para ejecutar el plan.' });
      return Promise.resolve({ answer: 'no', feedback: PLAN_FEEDBACK });
    }
    // En "Aceptar ediciones" o "Automático", lo seguro se aprueba solo (y se avisa en el chat).
    if (autoApproves(this.chat.permission, request)) {
      const what =
        request.kind === 'edit'
          ? `edición de ${request.path}`
          : request.kind === 'command'
            ? request.command
            : request.kind === 'browser'
              ? request.action
              : request.kind === 'mcp'
                ? `${request.server} → ${request.tool}`
                : 'memoria';
      this.chat.post({ type: 'notice', level: 'info', text: `✓ aprobado automáticamente: ${what}` });
      return Promise.resolve({ answer: 'yes' });
    }
    const id = randomBytes(8).toString('hex');
    const approvals = this.chat.approvals;
    return new Promise((resolve) => {
      const finish = (answer: ApprovalAnswer) => {
        signal.removeEventListener('abort', onAbort);
        approvals.delete(id);
        resolve(answer);
      };
      const onAbort = () => {
        this.chat.post({ type: 'approvalClosed', id });
        finish({ answer: 'no' });
      };
      if (signal.aborted) return resolve({ answer: 'no' });
      signal.addEventListener('abort', onAbort, { once: true });
      approvals.set(id, { request, resolve: finish });

      const message: Record<string, unknown> = { type: 'approval', id, kind: request.kind };
      if (request.kind === 'edit') {
        message.path = request.path;
        message.isNew = request.before === null;
        message.diff = request.before === null ? renderNewFile(request.after) : renderDiff(request.before, request.after);
      } else if (request.kind === 'command') {
        message.command = request.command;
      } else if (request.kind === 'mcp') {
        message.action = `${request.server} → ${request.tool}${request.readOnly ? ' (solo lectura)' : ''}`;
        message.command = request.args;
      } else if (request.kind === 'browser') {
        message.action = request.action;
        message.url = request.url;
      } else {
        message.content = request.content;
        message.scope = request.scope;
      }
      this.chat.post(message);
    });
  }
}

export async function askKey(): Promise<string | undefined> {
  const key = await vscode.window.showInputBox({
    title: 'Astra',
    prompt: 'Tu clave del servidor Astra (te la da quien administra el servidor)',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim().startsWith('astra_') ? null : 'La clave empieza con "astra_"'),
  });
  return key?.trim() || undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function html(webview: vscode.Webview, media: vscode.Uri, mode: 'tab' | 'sidebar'): string {
  const nonce = randomBytes(16).toString('base64');
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css'));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js'));
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Astra</title>
</head>
<body class="${mode}">
  <div class="topbar">
    <span id="title">Nueva conversación</span>
    <button id="history" class="icon" title="Historial">⟲</button>
    <button id="new" class="icon" title="${mode === 'tab' ? 'Nueva conversación en otra pestaña' : 'Nueva conversación'}">＋</button>
  </div>
  <div id="historyPanel" hidden></div>
  <main id="log"></main>
  <div class="composer-wrap">
    <div id="popup" class="popup" hidden></div>
    <div class="composer">
      <div id="chips" class="chips"></div>
      <textarea id="input" rows="1" placeholder="Pregúntale a Astra…  (Enter envía · Shift+Enter nueva línea · / comandos)"></textarea>
      <div class="bar">
        <button id="attach" class="tool" title="Adjuntar archivo o selección">＋</button>
        <button id="slash" class="tool" title="Comandos y skills">/</button>
        <button id="modelBtn" class="pill" title="Modelo y esfuerzo"></button>
        <span class="spacer"></span>
        <button id="modeBtn" class="tool mode" title="Permisos"></button>
        <button id="stop" class="round stop" title="Detener (Esc)" hidden>■</button>
        <button id="send" class="round" title="Enviar (Enter)">↑</button>
      </div>
    </div>
    <div id="status"></div>
  </div>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}
