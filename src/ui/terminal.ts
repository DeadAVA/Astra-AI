import * as readline from 'node:readline';
import { c, colorsEnabled } from './colors.js';

export type Answer = 'yes' | 'no' | 'always';

/**
 * Entrada y salida de la terminal.
 * Las líneas se encolan, así funciona igual con el teclado que con entrada redirigida (pipe).
 */
export class Terminal {
  readonly interactive = Boolean(process.stdin.isTTY);
  /** Se llama con Ctrl+C. Si devuelve true, ya se atendió (por ejemplo, interrumpiendo al modelo). */
  onInterrupt: (() => boolean) | null = null;
  /** Shift+Tab (cambiar el modo de permisos, como en Claude Code). */
  onShiftTab: (() => void) | null = null;
  showThinking = false;

  private rl: readline.Interface;
  private queue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private closed = false;
  private lastSigint = 0;
  private stream: 'idle' | 'thinking' | 'text' = 'idle';
  private skipLeadingSpace = false;
  private lastChar = '\n';
  private spinner: NodeJS.Timeout | null = null;
  private spinnerStart = 0;
  /** Razonamiento de la respuesta en curso y de la última (para /razonamiento). */
  private thinkBuf = '';
  private thinkStart = 0;
  lastThinking = '';

  constructor() {
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: this.interactive,
      historySize: 200,
    });
    this.rl.on('line', (line) => {
      const waiter = this.waiter;
      if (waiter) {
        this.waiter = null;
        waiter(line);
      } else {
        this.queue.push(line);
      }
    });
    this.rl.on('close', () => {
      this.closed = true;
      const waiter = this.waiter;
      this.waiter = null;
      waiter?.(null);
    });
    this.rl.on('SIGINT', () => this.handleSigint());
    if (this.interactive) {
      process.stdin.on('keypress', (_s: string, key: { name?: string; shift?: boolean } | undefined) => {
        if (key?.name === 'tab' && key.shift) this.onShiftTab?.();
      });
    }
  }

  // ── Entrada ─────────────────────────────────────────────────────

  /** Pide una línea. Devuelve null si se cerró la entrada o si `signal` se canceló. */
  ask(prompt: string, signal?: AbortSignal): Promise<string | null> {
    const queued = this.queue.shift();
    if (queued !== undefined) {
      this.write(`${prompt}${queued}\n`);
      return Promise.resolve(queued);
    }
    if (this.closed || signal?.aborted) return Promise.resolve(null);

    return new Promise((resolve) => {
      const onAbort = () => {
        if (this.waiter !== finish) return;
        this.waiter = null;
        this.clearInput();
        this.write('\n');
        resolve(null);
      };
      const finish = (line: string | null) => {
        signal?.removeEventListener('abort', onAbort);
        if (line !== null && !this.interactive) this.write(`${line}\n`);
        resolve(line);
      };
      this.waiter = finish;
      signal?.addEventListener('abort', onAbort, { once: true });
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    });
  }

  /** Pregunta sí / no / todas. Enter sin escribir nada cuenta como "no". */
  async confirm(signal?: AbortSignal): Promise<Answer> {
    // No usar como respuesta algo que se escribió antes de ver la pregunta.
    if (this.interactive) this.queue.length = 0;
    for (;;) {
      const answer = await this.ask(`${c.yellow('  ¿Aprobar?')} ${c.dim('[s]í · [N]o · [t]odas en esta sesión')} `, signal);
      if (answer === null) return 'no';
      const a = answer.trim().toLowerCase();
      if (['s', 'si', 'sí', 'y', 'yes'].includes(a)) return 'yes';
      if (['t', 'todas', 'todo', 'siempre'].includes(a)) return 'always';
      if (['', 'n', 'no'].includes(a)) return 'no';
      this.print(c.dim('  Responde s, n o t.'));
    }
  }

  private handleSigint(): void {
    if (this.onInterrupt?.()) return;
    if (this.rl.line.length > 0) {
      this.clearInput();
      return;
    }
    const now = Date.now();
    if (now - this.lastSigint < 2000) {
      this.write('\n');
      this.rl.close();
      return;
    }
    this.lastSigint = now;
    this.write(`\n${c.dim('(Ctrl+C otra vez o /salir para salir)')}\n`);
    this.rl.prompt();
  }

  private clearInput(): void {
    if (!this.interactive) return;
    this.rl.write(null, { ctrl: true, name: 'e' });
    this.rl.write(null, { ctrl: true, name: 'u' });
  }

  /** Escribe una línea de aviso sin romper lo que el usuario está escribiendo. */
  status(text: string): void {
    this.write(this.interactive ? `\r\x1b[2K${text}\n` : `${text}\n`);
    if (this.waiter) this.rl.prompt(true);
  }

  close(): void {
    this.rl.close();
  }

  // ── Salida ──────────────────────────────────────────────────────

  write(text: string): void {
    if (!text) return;
    process.stdout.write(text);
    this.lastChar = text[text.length - 1];
  }

  print(text = ''): void {
    this.write(`${text}\n`);
  }

  info(text: string): void {
    this.print(c.dim(text));
  }

  warn(text: string): void {
    this.print(c.yellow(text));
  }

  error(text: string): void {
    this.print(c.red(text));
  }

  /** Indicador animado "pensando… Ns" hasta que llega la respuesta (incluye la carga del modelo). */
  startWaiting(): void {
    if (!this.interactive || !colorsEnabled || this.spinner) return;
    const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
    this.spinnerStart = Date.now();
    let i = 0;
    const draw = () => {
      const seconds = Math.floor((Date.now() - this.spinnerStart) / 1000);
      const head = `pensando… ${seconds}s`;
      // Como Claude Code: debajo del indicador se ve en qué va pensando, no solo "pensando…".
      const preview = this.thinkBuf ? thinkingPreview(this.thinkBuf) : 'Ctrl+C para interrumpir';
      const width = Math.max(20, (process.stdout.columns || 100) - head.length - 6);
      const tail = preview.length > width ? `${preview.slice(0, width - 1)}…` : preview;
      process.stdout.write(`\r\x1b[2K${c.magenta(frames[i++ % frames.length])} ${c.dim(`${head} · ${tail}`)}`);
    };
    draw();
    this.spinner = setInterval(draw, 100);
  }

  stopWaiting(): void {
    if (!this.spinner) return;
    clearInterval(this.spinner);
    this.spinner = null;
    process.stdout.write('\r\x1b[2K');
  }

  /** Razonamiento del modelo: en vivo bajo el indicador y, al terminar, una línea que queda en el historial. */
  thinking(text: string): void {
    if (!this.thinkBuf) this.thinkStart = this.spinner ? this.spinnerStart : Date.now();
    this.thinkBuf += text;
    if (!this.showThinking) {
      this.stream = 'thinking';
      this.startWaiting();
      return;
    }
    this.stopWaiting();
    if (this.stream === 'idle') {
      this.stream = 'thinking';
      this.write(c.dim('✻ '));
    }
    this.write(c.dim(text));
  }

  /** Cierra el bloque de razonamiento dejando constancia, como "✻ Thought for 5s" en Claude Code. */
  private endThinking(): void {
    this.stopWaiting();
    const buf = this.thinkBuf.trim();
    this.thinkBuf = '';
    if (!buf) return;
    const seconds0 = Math.max(1, Math.round((Date.now() - this.thinkStart) / 1000));
    this.lastThinking = `${this.lastThinking}\n\n✻ (${seconds0}s)\n${buf}`.trim().slice(-20000);
    const seconds = Math.max(1, Math.round((Date.now() - this.thinkStart) / 1000));
    if (this.showThinking) {
      this.write(this.lastChar === '\n' ? '\n' : '\n\n');
      return;
    }
    const summary = thinkingSummary(buf);
    const width = Math.max(30, (process.stdout.columns || 100) - 22);
    const line = summary.length > width ? `${summary.slice(0, width - 1)}…` : summary;
    this.print(c.dim(`✻ Pensó ${seconds}s${line ? ` · ${line}` : ''}`));
  }

  /** Texto de la respuesta, a medida que llega. */
  text(text: string): void {
    if (this.stream !== 'text') {
      if (this.stream === 'thinking') this.endThinking();
      this.stopWaiting();
      this.stream = 'text';
      this.skipLeadingSpace = true;
    }
    if (this.skipLeadingSpace) {
      text = text.replace(/^\s+/, '');
      if (!text) return;
      this.skipLeadingSpace = false;
    }
    this.write(text);
  }

  endStream(): void {
    if (this.stream === 'thinking') this.endThinking();
    this.stopWaiting();
    if (this.stream === 'text' && this.lastChar !== '\n') this.write('\n');
    this.stream = 'idle';
  }

  toolStart(label: string): void {
    if (this.stream === 'thinking') this.endThinking();
    this.stopWaiting();
    this.stream = 'idle';
    this.print(`${c.cyan('●')} ${label}`);
  }

  toolEnd(output: string, isError: boolean): void {
    const first = output.split('\n', 1)[0] ?? '';
    const width = Math.max(40, (process.stdout.columns || 100) - 6);
    const line = first.length > width ? `${first.slice(0, width - 1)}…` : first;
    this.print(isError ? c.red(`  └ ${line}`) : c.dim(`  └ ${line}`));
  }
}

/** Última idea completa del razonamiento (lo que se ve en vivo bajo "pensando…"). */
function thinkingPreview(text: string): string {
  const clean = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  const parts = clean.split(/(?<=[.!?:])\s+/).filter((p) => p.length > 3);
  return parts.at(-1) ?? clean;
}

/** Resumen de una línea para el historial: el título del resumen de Claude o la primera frase. */
function thinkingSummary(text: string): string {
  const heading = /^\s*\*\*(.+?)\*\*/m.exec(text);
  if (heading) return heading[1].trim();
  const clean = text.replace(/\s+/g, ' ').trim();
  return (/^(.+?[.!?])(\s|$)/.exec(clean)?.[1] ?? clean);
}
