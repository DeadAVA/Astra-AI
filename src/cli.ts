#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Agent } from './agent.js';
import { type Backend, LocalBackend } from './backend.js';
import { handleCommand, printRecent } from './commands.js';
import { type Config, loadConfig } from './config.js';
import { Store } from './db.js';
import { parseEffort } from './effort.js';
import { Approver, LocalExecutor } from './executor.js';
import { OllamaClient, describeCapabilities, resolveModel } from './ollama.js';
import { findProjectRoot } from './project.js';
import { RemoteBackend } from './remote.js';
import { hashKey, newApiKey, startServer } from './server.js';
import { c } from './ui/colors.js';
import { banner } from './ui/banner.js';
import { PERMISSION_CYCLE, PERMISSION_MODES, PLAN_PREFIX, type PermissionMode } from './permissions.js';
import { expandMentions } from './mentions.js';
import { installAutostart, removeAutostart } from './autostart.js';
import { Terminal } from './ui/terminal.js';
import { TerminalUI } from './ui/terminal-ui.js';
import { describeWorkspace } from './workspace.js';

const VERSION = '0.9.0';

const HELP = `Astra: asistente de programación local (Ollama)

Uso:
  astra [opciones]                 Abrir Astra en el proyecto actual
  astra servidor [--puerto 7860]   Servir Astra a otras PCs (por ejemplo, detrás de cloudflared)
  astra servidor --al-iniciar      Que el servidor arranque solo al encender la PC (--quitar-inicio lo quita)
  astra usuario crear <nombre>     Crear un usuario del servidor y mostrar su clave
  astra usuario lista              Ver los usuarios del servidor
  astra usuario borrar <nombre>    Quitarle el acceso a un usuario

Opciones:
  -m, --modelo <nombre>   Modelo de Ollama (por defecto, el de la configuración)
  -e, --esfuerzo <nivel>  bajo, medio, alto o max (cuánto razona y verifica)
  -c, --continuar         Seguir con la última conversación de este proyecto
  -u, --usuario <nombre>  Perfil local: historial y memorias separados por persona
      --ctx <tokens>      Tamaño del contexto (num_ctx), por ejemplo 16384
      --servidor <url>    Conectarse a un servidor Astra (por ejemplo https://ia.astra.us.kg)
      --clave <clave>     Tu clave para ese servidor
      --local             Ignorar el servidor de la configuración y usar esta PC
  -h, --ayuda             Mostrar esta ayuda
  -v, --version           Mostrar la versión

Configuración y datos: ~/.astra (config.json y astra.db). Cambia la carpeta con ASTRA_HOME.
Dentro de Astra, escribe /ayuda para ver los comandos.`;

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        modelo: { type: 'string', short: 'm' },
        usuario: { type: 'string', short: 'u' },
        continuar: { type: 'boolean', short: 'c' },
        esfuerzo: { type: 'string', short: 'e' },
        ctx: { type: 'string' },
        servidor: { type: 'string' },
        clave: { type: 'string' },
        local: { type: 'boolean' },
        puerto: { type: 'string' },
        host: { type: 'string' },
        'al-iniciar': { type: 'boolean' },
        'quitar-inicio': { type: 'boolean' },
        ayuda: { type: 'boolean', short: 'h' },
        help: { type: 'boolean' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (err) {
    console.error(`${(err as Error).message}\nUsa astra --ayuda para ver las opciones.`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.ayuda || values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    console.log(VERSION);
    return 0;
  }

  const config = loadConfig({
    model: values.modelo,
    user: values.usuario,
    numCtx: values.ctx === undefined ? undefined : Number(values.ctx),
    effort: values.esfuerzo,
    server: values.local ? '' : values.servidor,
    apiKey: values.clave,
    port: values.puerto === undefined ? undefined : Number(values.puerto),
  });
  if (!parseEffort(config.effort)) {
    console.error(c.red(`Esfuerzo no válido: "${config.effort}". Usa bajo, medio, alto o max.`));
    return 2;
  }

  const [command, ...rest] = positionals;
  if ((command === 'servidor' || command === 'server') && values['al-iniciar']) {
    console.log(installAutostart(config.port));
    return 0;
  }
  if ((command === 'servidor' || command === 'server') && values['quitar-inicio']) {
    console.log(removeAutostart());
    return 0;
  }
  if (command === 'servidor' || command === 'server') return runServer(config, values.host ?? '127.0.0.1');
  if (command === 'usuario' || command === 'user') return manageUsers(config, rest);
  if (command) {
    console.error(`No conozco "${command}". Usa astra --ayuda.`);
    return 2;
  }
  return runInteractive(config, { modelFlag: values.modelo, continueLast: values.continuar === true });
}

// ── Sesión interactiva (local o con servidor) ─────────────────────

async function runInteractive(config: Config, opts: { modelFlag?: string; continueLast: boolean }): Promise<number> {
  const root = findProjectRoot(process.cwd());
  // Las herramientas MCP corren en esta PC y viajan con la descripción del proyecto (también al servidor).
  const workspace = () => ({
    ...describeWorkspace(root),
    mcpTools: executor.mcp.tools().map((t) => ({ name: t.name, description: `[MCP ${t.server}] ${t.description}`, parameters: t.parameters, keywords: t.keywords })),
  });
  const term = new Terminal();
  term.showThinking = config.showThinking;
  const ui = new TerminalUI(term);
  // Las herramientas siempre corren en esta PC, donde están los archivos.
  const executor = new LocalExecutor(root, new Approver(ui), ui);
  await executor.mcp.start();

  let backend: Backend;
  let store: Store | null = null;
  if (config.server) {
    if (!config.apiKey) {
      term.error('Falta tu clave del servidor: usa --clave o pon "apiKey" en ~/.astra/config.json.');
      term.close();
      return 1;
    }
    const remote = new RemoteBackend(config.server, config.apiKey, ui, executor, workspace);
    try {
      await remote.connect({ model: opts.modelFlag, effort: config.effort });
    } catch (err) {
      term.error(describeError(err));
      term.close();
      return 1;
    }
    backend = remote;
  } else {
    const ollama = new OllamaClient(config.ollamaUrl);
    const model = await checkOllama(ollama, config.model);
    if (!model) {
      term.close();
      return 1;
    }
    store = new Store(path.join(config.home, 'astra.db'));
    const agent = new Agent({ ollama, store, ui, config, user: config.user, workspace, executor, approver: new Approver(ui) });
    await agent.setModel(model);
    const projectKey = workspace().projectKey;
    backend = new LocalBackend(agent, store, ollama, config.user, () => projectKey, config.cloudModels);
  }

  const info = backend.info();
  term.print();
  term.print(banner({ version: VERSION, model: info.model, effort: info.effort, user: info.user, root, server: config.server || undefined }));
  term.print(c.dim(`  ${describeCapabilities(info.capabilities)} · /ayuda comandos · /skills skills · Ctrl+C interrumpe`));
  for (const s of executor.mcp.status()) {
    if (s.status === 'listo') term.info(`  MCP ${s.name}: ${s.tools} herramientas`);
    else term.warn(`  MCP ${s.name}: ${s.error}`);
  }
  const undoable = executor.checkpoints.available;
  if (undoable > 0) term.info(`  ${undoable} ${undoable === 1 ? 'punto' : 'puntos'} de restauración guardados (/deshacer)`);
  if (!info.capabilities.includes('tools')) {
    term.warn(`  ${info.model} no admite herramientas: podrá conversar, pero no leer ni editar archivos.`);
  }
  if (opts.continueLast) {
    const last = await backend.lastConversationId();
    if (last !== undefined && (await backend.load(last))) {
      term.info(`  Continuando la conversación #${last} (${backend.info().messageCount} mensajes).`);
      await printRecent(backend, term);
    } else term.info('  No hay conversaciones anteriores en este proyecto.');
  }
  term.print();

  let turn: AbortController | null = null;
  // Modos de permiso: /permisos o Shift+Tab (normal → ediciones → auto → normal).
  const permission = {
    get: () => ui.permission,
    set: (mode: PermissionMode) => {
      ui.permission = mode;
      const m = PERMISSION_MODES.find((x) => x.id === mode)!;
      term.status(c.cyan(`  ⏵ ${m.label}`) + c.dim(` · ${m.description} (Shift+Tab para cambiar)`));
    },
  };
  term.onShiftTab = () => {
    permission.set(PERMISSION_CYCLE[(PERMISSION_CYCLE.indexOf(ui.permission) + 1) % PERMISSION_CYCLE.length]);
  };

  term.onInterrupt = () => {
    if (!turn) return false;
    turn.abort();
    return true;
  };

  for (;;) {
    const line = await term.ask(c.cyan('› '));
    if (line === null) break;
    const input = line.trim();
    if (!input) continue;

    let message = input;
    if (input.startsWith('/')) {
      let result: Awaited<ReturnType<typeof handleCommand>>;
      try {
        result = await handleCommand(input, { backend, term, permission, checkpoints: executor.checkpoints, mcp: executor.mcp });
      } catch (err) {
        term.error(describeError(err));
        continue;
      }
      if (result === 'exit') break;
      if (!result) continue;
      message = result.send; // una skill: se envía al modelo con sus instrucciones
    }

    // @archivo adjunta archivos; en modo plan se pide un plan en vez de cambios.
    const expanded = expandMentions(message, root);
    if (expanded.attached.length > 0) term.info(`  📎 ${expanded.attached.join(', ')}`);
    message = (ui.permission === 'plan' ? PLAN_PREFIX : '') + expanded.text;
    executor.checkpoints.startTurn(input);

    turn = new AbortController();
    try {
      await backend.send(message, turn.signal);
    } catch (err) {
      if (turn.signal.aborted) term.warn('(interrumpido)');
      else term.error(describeError(err));
    } finally {
      turn = null;
    }
    term.print();
  }

  executor.mcp.stop();
  term.close();
  store?.close();
  return 0;
}

/** Comprueba Ollama y el modelo; devuelve el nombre exacto del modelo o undefined (ya avisó). */
async function checkOllama(ollama: OllamaClient, wanted: string): Promise<string | undefined> {
  try {
    await ollama.version();
  } catch {
    console.error(c.red(`No puedo conectar con Ollama en ${ollama.baseUrl}.`));
    console.error('Abre la aplicación de Ollama o ejecuta: ollama serve');
    return undefined;
  }
  const installed = (await ollama.models()).map((m) => m.name);
  const model = resolveModel(wanted, installed);
  if (!model) {
    console.error(c.red(`El modelo "${wanted}" no está instalado en Ollama.`));
    console.error(`Descárgalo con: ollama pull ${wanted}`);
    if (installed.length > 0) console.error(`O elige uno instalado con -m: ${installed.join(', ')}`);
  }
  return model;
}

// ── Servidor ──────────────────────────────────────────────────────

async function runServer(config: Config, host: string): Promise<number> {
  if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535) {
    console.error(c.red(`Puerto no válido: ${config.port}`));
    return 2;
  }
  const ollama = new OllamaClient(config.ollamaUrl);
  const model = await checkOllama(ollama, config.model);
  if (!model) return 1;
  const store = new Store(path.join(config.home, 'astra.db'));
  const log = (message: string) => console.log(`${c.dim(new Date().toLocaleTimeString('es'))} ${message}`);
  try {
    await startServer({ config, store, ollama, host, port: config.port, version: VERSION, log });
  } catch (err) {
    console.error(c.red(`No pude abrir el puerto ${config.port}: ${(err as Error).message}`));
    return 1;
  }

  const users = store.users();
  console.log(`${c.bold(c.magenta('✦ Astra servidor'))} ${c.dim(VERSION)}`);
  console.log(`${c.dim('  escuchando ')}http://${host}:${config.port}`);
  console.log(`${c.dim('  modelo     ')}${model} ${c.dim('(cada cliente puede pedir otro instalado)')}`);
  console.log(`${c.dim('  usuarios   ')}${users.length > 0 ? users.map((u) => u.name).join(', ') : c.yellow('ninguno: crea uno con "astra usuario crear <nombre>"')}`);
  console.log(c.dim('  Ctrl+C para detener'));
  return new Promise<number>(() => {}); // sigue sirviendo hasta que se detenga el proceso
}

function manageUsers(config: Config, args: string[]): number {
  const [action, rawName] = args;
  const store = new Store(path.join(config.home, 'astra.db'));
  try {
    const name = (rawName ?? '').trim().toLowerCase();
    const validName = /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name);
    switch (action) {
      case 'crear':
      case 'create': {
        if (!validName) {
          console.error('Uso: astra usuario crear <nombre>  (letras, números, punto, guion; máx. 32)');
          return 2;
        }
        const key = newApiKey();
        if (!store.addUser(name, hashKey(key))) {
          console.error(c.red(`Ya existe el usuario "${name}". Bórralo primero si quieres darle una clave nueva.`));
          return 1;
        }
        console.log(`Usuario ${c.bold(name)} creado. Su clave (solo se muestra esta vez):\n`);
        console.log(`  ${c.green(key)}\n`);
        console.log('Para conectarse desde su PC:');
        console.log(c.dim(`  astra --servidor https://ia.astra.us.kg --clave ${key}`));
        console.log(c.dim('o en su ~/.astra/config.json: "server" y "apiKey".'));
        return 0;
      }
      case 'lista':
      case 'list': {
        const users = store.users();
        if (users.length === 0) console.log('No hay usuarios. Crea uno con: astra usuario crear <nombre>');
        for (const u of users) console.log(`  ${u.name.padEnd(20)} ${c.dim(`creado ${u.createdAt} UTC`)}`);
        return 0;
      }
      case 'borrar':
      case 'delete': {
        if (!validName) {
          console.error('Uso: astra usuario borrar <nombre>');
          return 2;
        }
        if (store.deleteUser(name)) console.log(`Usuario ${name} borrado: su clave ya no funciona. Su historial se conserva.`);
        else console.error(`No existe el usuario "${name}".`);
        return 0;
      }
      default:
        console.error('Uso: astra usuario crear|lista|borrar <nombre>');
        return 2;
    }
  } finally {
    store.close();
  }
}

function describeError(err: unknown): string {
  if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
    return 'Se perdió la conexión con Ollama. ¿Sigue abierto?';
  }
  return err instanceof Error ? err.message : String(err);
}

main().then(
  (code) => {
    process.exitCode = code;
    // Por si alguna conexión abierta mantiene vivo el proceso.
    setTimeout(() => process.exit(code), 500).unref();
  },
  (err: unknown) => {
    console.error(c.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  },
);
