import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Controla Chrome o Edge con el protocolo de depuración (CDP), sin dependencias.
 * Usa un perfil propio (~/.astra/navegador): no ve tus contraseñas ni tus sesiones.
 */

export interface PageSnapshot {
  url: string;
  title: string;
  text: string;
  elements: string[];
  scroll: number;
  height: number;
  viewport: number;
}

export interface ElementInfo {
  x: number;
  y: number;
  kind: string;
  label: string;
  isLink: boolean;
}

/** Lo que sabe hacer cualquier navegador de Astra: la ventana propia (CDP) o tu Chrome (extensión). */
export interface BrowserDriver {
  /** Descripción para el modelo y el usuario: dónde está navegando. */
  readonly where: string;
  open(url: string): Promise<PageSnapshot>;
  snapshot(): Promise<PageSnapshot>;
  element(id: number): Promise<ElementInfo | null>;
  click(id: number): Promise<PageSnapshot>;
  type(id: number, text: string, submit: boolean): Promise<PageSnapshot>;
  scroll(direction: 'up' | 'down'): Promise<PageSnapshot>;
  back(): Promise<PageSnapshot>;
  screenshot(): Promise<string>;
}

/** Tu propio Chrome, a través de la extensión "Astra" (pestañas en el grupo morado "Astra"). */
export class ExtensionBrowser implements BrowserDriver {
  readonly where = 'tu Chrome (grupo de pestañas "Astra")';

  constructor(private call: <T>(method: string, params?: object, timeoutMs?: number) => Promise<T>) {}

  open(url: string): Promise<PageSnapshot> {
    return this.call('open', { url });
  }
  snapshot(): Promise<PageSnapshot> {
    return this.call('snapshot');
  }
  element(id: number): Promise<ElementInfo | null> {
    return this.call('element', { id });
  }
  click(id: number): Promise<PageSnapshot> {
    return this.call('click', { id });
  }
  type(id: number, text: string, submit: boolean): Promise<PageSnapshot> {
    return this.call('type', { id, text, submit });
  }
  scroll(direction: 'up' | 'down'): Promise<PageSnapshot> {
    return this.call('scroll', { direction });
  }
  back(): Promise<PageSnapshot> {
    return this.call('back');
  }
  screenshot(): Promise<string> {
    return this.call('screenshot');
  }
}

export function findBrowser(): string | undefined {
  const env = process.env;
  const candidates =
    process.platform === 'win32'
      ? [
          `${env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
          `${env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
          `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
          `${env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
          `${env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((p) => !p.includes('undefined') && existsSync(p));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Listener = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

export class Browser implements BrowserDriver {
  readonly where = 'una ventana propia de Chrome (perfil de Astra, sin tus sesiones)';
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private listeners = new Set<Listener>();
  private starting: Promise<void> | null = null;

  /** Abre el navegador (o se conecta al que ya está abierto) la primera vez que se usa. */
  private ready(): Promise<void> {
    if (this.ws && this.sessionId) return Promise.resolve();
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<void> {
    const profile = path.join(process.env.ASTRA_HOME ? path.resolve(process.env.ASTRA_HOME) : path.join(homedir(), '.astra'), 'navegador');
    mkdirSync(profile, { recursive: true });
    const portFile = path.join(profile, 'DevToolsActivePort');

    // Si quedó abierto de una sesión anterior, se reutiliza.
    if (!(await this.tryConnect(portFile))) {
      const exe = findBrowser();
      if (!exe) throw new Error('No encontré Chrome ni Edge instalados.');
      rmSync(portFile, { force: true });
      this.proc = spawn(
        exe,
        ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'],
        { stdio: 'ignore', detached: process.platform !== 'win32' },
      );
      this.proc.unref();
      for (let i = 0; i < 150 && !existsSync(portFile); i++) await sleep(100);
      await sleep(200);
      if (!(await this.tryConnect(portFile))) throw new Error('El navegador no abrió su puerto de control.');
    }

    const { targetInfos } = (await this.send('Target.getTargets')) as { targetInfos: { targetId: string; type: string; url: string }[] };
    let targetId = targetInfos.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'))?.targetId;
    if (!targetId) targetId = ((await this.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string }).targetId;
    await this.send('Target.activateTarget', { targetId });
    const { sessionId } = (await this.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string };
    this.sessionId = sessionId;
    await this.cmd('Page.enable');
    await this.cmd('Runtime.enable');
  }

  private async tryConnect(portFile: string): Promise<boolean> {
    if (!existsSync(portFile)) return false;
    const [port, wsPath] = readFileSync(portFile, 'utf8').trim().split('\n');
    if (!port || !wsPath) return false;
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
      const timer = setTimeout(() => {
        ws.close();
        resolve(false);
      }, 3000);
      ws.onopen = () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve(true);
      };
      ws.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
      ws.onmessage = (event) => this.onMessage(String(event.data));
      ws.onclose = () => this.reset();
    });
  }

  private reset(): void {
    this.ws = null;
    this.sessionId = null;
    for (const p of this.pending.values()) p.reject(new Error('Se cerró el navegador.'));
    this.pending.clear();
  }

  private onMessage(raw: string): void {
    const msg = JSON.parse(raw) as { id?: number; result?: Record<string, unknown>; error?: { message: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result ?? {});
    } else if (msg.method) {
      for (const listener of this.listeners) listener(msg.method, msg.params ?? {}, msg.sessionId);
    }
  }

  private send(method: string, params: object = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const ws = this.ws;
    if (!ws) return Promise.reject(new Error('El navegador no está conectado.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`El navegador no respondió a ${method}.`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  private cmd(method: string, params: object = {}): Promise<Record<string, unknown>> {
    return this.send(method, params, this.sessionId ?? undefined);
  }

  private waitFor(method: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const listener: Listener = (m, _p, sessionId) => {
        if (m === method && sessionId === this.sessionId) done(true);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(value);
      };
      this.listeners.add(listener);
    });
  }

  private async evaluate<T>(expression: string): Promise<T> {
    const r = (await this.cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'Error en la página.');
    return r.result?.value as T;
  }

  // ── Acciones ────────────────────────────────────────────────────

  async open(url: string): Promise<PageSnapshot> {
    await this.ready();
    const loaded = this.waitFor('Page.loadEventFired', 20_000);
    const r = (await this.cmd('Page.navigate', { url })) as { errorText?: string };
    if (r.errorText) throw new Error(`No pude abrir ${url}: ${r.errorText}`);
    await loaded;
    await sleep(800); // dar tiempo a que el JavaScript de la página termine de pintar
    return this.snapshot();
  }

  async snapshot(): Promise<PageSnapshot> {
    await this.ready();
    return this.evaluate<PageSnapshot>(SNAPSHOT_SCRIPT);
  }

  async element(id: number): Promise<ElementInfo | null> {
    await this.ready();
    return this.evaluate<ElementInfo | null>(`(() => {
      const el = document.querySelector('[data-astra="${id}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      const label = (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.title || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, kind: tag, label, isLink: tag === 'a' };
    })()`);
  }

  async click(id: number): Promise<PageSnapshot> {
    const el = await this.element(id);
    if (!el) throw new Error(`No existe el elemento [${id}]. Usa action=read para ver los números actuales.`);
    const navigated = this.waitFor('Page.loadEventFired', 4000);
    await this.mouseClick(el.x, el.y);
    await Promise.race([navigated, sleep(1200)]);
    await sleep(500);
    return this.snapshot();
  }

  async type(id: number, text: string, submit: boolean): Promise<PageSnapshot> {
    const el = await this.element(id);
    if (!el) throw new Error(`No existe el elemento [${id}]. Usa action=read para ver los números actuales.`);
    await this.mouseClick(el.x, el.y);
    // Vaciar el campo antes de escribir.
    await this.evaluate(`(() => {
      const el = document.querySelector('[data-astra="${id}"]');
      if (el && 'value' in el) { el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
    })()`);
    await this.cmd('Input.insertText', { text });
    if (submit) {
      const navigated = this.waitFor('Page.loadEventFired', 6000);
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await this.cmd('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key });
      await this.cmd('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      await Promise.race([navigated, sleep(1500)]);
      await sleep(500);
    }
    return this.snapshot();
  }

  async scroll(direction: 'up' | 'down'): Promise<PageSnapshot> {
    await this.ready();
    await this.evaluate(`window.scrollBy(0, ${direction === 'up' ? -1 : 1} * window.innerHeight * 0.8)`);
    await sleep(400);
    return this.snapshot();
  }

  async back(): Promise<PageSnapshot> {
    await this.ready();
    const loaded = this.waitFor('Page.loadEventFired', 8000);
    await this.evaluate('history.back()');
    await Promise.race([loaded, sleep(2000)]);
    await sleep(500);
    return this.snapshot();
  }

  /** Captura de la parte visible, en JPEG base64. */
  async screenshot(): Promise<string> {
    await this.ready();
    const { data } = (await this.cmd('Page.captureScreenshot', { format: 'jpeg', quality: 60 })) as { data: string };
    return data;
  }

  private async mouseClick(x: number, y: number): Promise<void> {
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
}

/** Se ejecuta dentro de la página: numera los elementos con los que se puede interactuar. */
const SNAPSHOT_SCRIPT = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  document.querySelectorAll('[data-astra]').forEach((e) => e.removeAttribute('data-astra'));
  const selector = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [contenteditable=true]';
  const elements = [];
  let n = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= 150 || !visible(el)) continue;
    n++;
    el.setAttribute('data-astra', String(n));
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    const type = tag === 'input' ? (el.type || 'text') : '';
    let kind = role || tag;
    if (tag === 'a') kind = 'enlace';
    else if (tag === 'button' || role === 'button' || type === 'submit' || type === 'button') kind = 'botón';
    else if (type === 'checkbox' || type === 'radio') kind = type;
    else if (tag === 'input') kind = 'campo ' + type;
    else if (tag === 'textarea') kind = 'campo de texto';
    else if (tag === 'select') kind = 'lista';
    const value = type === 'password' ? '' : (el.value || '');
    const label = (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.title || el.getAttribute('alt') || value || el.name || '')
      .replace(/\\s+/g, ' ').trim().slice(0, 80);
    const href = tag === 'a' ? ' → ' + (el.getAttribute('href') || '').slice(0, 80) : '';
    const filled = tag !== 'a' && value && type !== 'submit' && type !== 'button' ? ' (contiene: "' + value.slice(0, 40) + '")' : '';
    elements.push('[' + n + '] ' + kind + ' "' + label + '"' + href + filled);
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 8000);
  return {
    url: location.href,
    title: document.title,
    text,
    elements,
    scroll: Math.round(window.scrollY),
    height: document.documentElement.scrollHeight,
    viewport: window.innerHeight,
  };
})()`;
