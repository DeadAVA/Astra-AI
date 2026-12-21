import { type ChildProcess, spawn } from 'node:child_process';
import { type Tool, optInt, rejection, str, truncateMiddle } from './types.js';

const isWindows = process.platform === 'win32';

export const runCommandTool: Tool = {
  name: 'run_command',
  description: `Ejecuta un comando en la carpeta del proyecto (con ${isWindows ? 'cmd.exe' : 'sh'}) y devuelve su salida y su código de salida. Úsalo para pruebas, compilar, git, etc. Para encadenar varios usa &&. No uses comandos interactivos. El usuario debe aprobarlo.`,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'El comando a ejecutar.' },
      timeout_seconds: { type: 'integer', description: 'Tiempo máximo en segundos. Por defecto 120, máximo 600.' },
    },
    required: ['command'],
  },
  label(args) {
    const command = String(args.command ?? '');
    const first = command.split(/\r?\n/)[0];
    return `Ejecutar: ${first}${command.includes('\n') ? ' …' : ''}`;
  },
  async run(args, ctx) {
    let command = str(args, 'command').trim();
    // cmd.exe solo ejecuta la primera línea: se encadenan con &&.
    if (isWindows && command.includes('\n')) {
      command = command.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' && ');
    }
    const timeout = optInt(args, 'timeout_seconds', 120, 1, 600);
    const decision = await ctx.approve({ kind: 'command', command });
    if (!decision.approved) return rejection('ejecutar ese comando', decision);

    let last = '\n';
    const result = await execute(command, ctx.root, timeout * 1000, ctx.signal, ctx.maxOutput, (text) => {
      ctx.output(text);
      last = text;
    });
    if (!last.endsWith('\n')) ctx.output('\n');
    return result;
  },
};

function execute(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  maxOutput: number,
  onOutput: (text: string) => void,
): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: !isWindows, // en Linux/macOS, grupo propio para poder detener también a los hijos
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });

    let output = '';
    const collect = (text: string) => {
      onOutput(text);
      if (output.length < maxOutput * 4) output += text;
    };
    child.stdout?.setEncoding('utf8').on('data', collect);
    child.stderr?.setEncoding('utf8').on('data', collect);

    let stopped: string | null = null;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = reason;
      killTree(child);
    };
    const timer = setTimeout(() => stop(`se agotó el tiempo (${timeoutMs / 1000} s)`), timeoutMs);
    const onAbort = () => stop('cancelado por el usuario');
    signal.addEventListener('abort', onAbort, { once: true });

    let finished = false;
    const finish = (status: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const body = truncateMiddle(output.trimEnd(), maxOutput);
      resolve(`${status}\n${body || '(sin salida)'}`);
    };
    child.on('error', (err) => finish(`No se pudo ejecutar: ${err.message}`));
    child.on('close', (code) => finish(stopped ? `Detenido: ${stopped}` : `Código de salida: ${code ?? '?'}`));
  });
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (isWindows) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
}
