import * as vscode from 'vscode';
import { chromeLink } from '../../src/bridge.js';
import { ChatController, DiffDocuments, type Shared, askKey } from './chat.js';

const KEY_SECRET = 'astra.apiKey';

interface TabState {
  conversationId?: number | null;
  title?: string;
}

export function activate(context: vscode.ExtensionContext): void {
  const tabs = new Set<ChatController>();
  let lastTab: ChatController | null = null;
  let lastEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');

  // El puente con la extensión de Chrome se abre al arrancar VS Code, no al primer mensaje.
  chromeLink.start();

  /** Conecta una pestaña (nueva o restaurada) con su propio chat. */
  const setUpTab = (panel: vscode.WebviewPanel, state?: TabState) => {
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    panel.iconPath = vscode.Uri.joinPath(media, 'astra.svg');
    const setTitle = (title: string) => {
      panel.title = title.length > 32 ? `${title.slice(0, 31)}…` : title;
    };
    if (state?.title) setTitle(state.title);
    const restore = state?.conversationId ? { conversationId: state.conversationId, title: state.title } : null;
    const controller = new ChatController(shared, panel.webview, 'tab', setTitle, restore);
    tabs.add(controller);
    lastTab = controller;
    panel.onDidChangeViewState(() => {
      if (panel.active) lastTab = controller;
    });
    panel.onDidDispose(() => {
      controller.dispose();
      tabs.delete(controller);
      if (lastTab === controller) lastTab = [...tabs].pop() ?? null;
    });
    return controller;
  };

  /** Cada pestaña del editor es una conversación independiente, como en Claude Code. */
  const openTab = () => {
    const panel = vscode.window.createWebviewPanel('astra.tab', 'Astra', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    return setUpTab(panel);
  };

  const shared: Shared = { context, diffs: new DiffDocuments(), openTab, lastEditor: () => lastEditor };

  // Acceso rápido en la barra de estado (abajo a la derecha).
  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = '✦ Astra';
  statusItem.tooltip = 'Abrir Astra en una pestaña (Ctrl+Alt+A)';
  statusItem.command = 'astra.open';
  statusItem.show();

  context.subscriptions.push(
    statusItem,
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) lastEditor = editor;
    }),
    // Clic derecho → "Astra: Preguntar sobre la selección" (como "Highlight code and ask" de Claude).
    vscode.commands.registerCommand('astra.askSelection', () => {
      const target = lastTab ?? openTab();
      target.queueAttach('selection');
    }),
    // Al reabrir VS Code, las pestañas de Astra vuelven con su conversación.
    vscode.window.registerWebviewPanelSerializer('astra.tab', {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
        setUpTab(panel, (state ?? {}) as TabState);
      },
    }),
    vscode.workspace.registerTextDocumentContentProvider('astra-diff', shared.diffs),
    vscode.commands.registerCommand('astra.open', openTab),
    vscode.commands.registerCommand('astra.newChat', openTab),
    vscode.commands.registerCommand('astra.setKey', async () => {
      const key = await askKey();
      if (!key) return;
      await context.secrets.store(KEY_SECRET, key);
      for (const chat of tabs) await chat.reloadKey();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('astra.server')) for (const chat of tabs) chat.disconnect();
    }),
  );
}

export function deactivate(): void {}
