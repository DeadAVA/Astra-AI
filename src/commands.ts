import type { Backend } from './backend.js';
import { EFFORTS, EFFORT_SETTINGS, parseEffort } from './effort.js';
import { describeCapabilities, modelGuide } from './ollama.js';
import type { Checkpoints } from './checkpoints.js';
import type { McpManager } from './mcp.js';
import { PERMISSION_MODES, type PermissionMode } from './permissions.js';
import { skillPrompt } from './skills.js';
import { c } from './ui/colors.js';
import type { Terminal } from './ui/terminal.js';

export interface CommandContext {
  backend: Backend;
  term: Terminal;
  /** Puntos de restauración de esta PC (/deshacer). */
  checkpoints?: Checkpoints;
  /** Servidores MCP de esta PC (/mcp). */
  mcp?: McpManager;
  /** Modo de permisos de la terminal (/permisos o Shift+Tab). */
  permission?: { get(): PermissionMode; set(mode: PermissionMode): void };
}

const HELP: [string, string][] = [
  ['/nueva', 'Empezar una conversación nueva'],
  ['/historial', 'Ver las conversaciones de este proyecto'],
  ['/abrir <n>', 'Retomar la conversación número n'],
  ['/memoria', 'Ver lo que Astra recuerda (global y de este proyecto)'],
  ['/recordar <texto>', 'Guardar una preferencia de este proyecto (-g para global)'],
  ['/olvidar <n>', 'Borrar la memoria número n'],
  ['/modelo [nombre]', 'Ver o cambiar el modelo'],
  ['/modelos', 'Listar los modelos instalados en Ollama'],
  ['/esfuerzo [nivel]', 'Ver o cambiar el esfuerzo: bajo, medio, alto, max'],
  ['/skills', 'Ver las skills; /<nombre> usa una'],
  ['/permisos [modo]', 'plan, normal, ediciones o auto (también Shift+Tab)'],
  ['/deshacer', 'Devolver los archivos a como estaban antes del último mensaje'],
  ['/mcp', 'Ver los servidores MCP conectados y sus herramientas'],
  ['/pensar', 'Activar o desactivar el razonamiento (si el modelo lo admite)'],
  ['/verpensar', 'Mostrar u ocultar el razonamiento mientras piensa'],
  ['/razonamiento', 'Ver completo lo que pensó en la última respuesta'],
  ['/salir', 'Salir'],
];

/** Ejecuta un comando que empieza por "/". Devuelve "exit" para salir, o un mensaje que hay que enviar al modelo (skills). */
export async function handleCommand(input: string, ctx: CommandContext): Promise<'exit' | { send: string } | void> {
  const { backend, term } = ctx;
  const info = backend.info();
  const body = input.slice(1).trim();
  const space = body.search(/\s/);
  const name = (space === -1 ? body : body.slice(0, space)).toLowerCase();
  const arg = space === -1 ? '' : body.slice(space + 1).trim();

  switch (name) {
    case 'ayuda':
    case 'help':
    case '?':
      for (const [command, text] of HELP) term.print(`  ${c.cyan(command.padEnd(20))} ${text}`);
      term.info('  Ctrl+C interrumpe al asistente; dos veces seguidas sale.');
      return;

    case 'salir':
    case 'exit':
    case 'quit':
      return 'exit';

    case 'nueva':
    case 'new':
      await backend.reset();
      term.info('Conversación nueva.');
      return;

    case 'historial':
    case 'history': {
      const rows = await backend.conversations();
      if (rows.length === 0) {
        term.info('Todavía no hay conversaciones en este proyecto.');
        return;
      }
      for (const row of rows) {
        const turns = `${row.turns} ${row.turns === 1 ? 'mensaje' : 'mensajes'}`;
        const current = row.id === info.conversationId ? c.cyan(' (actual)') : '';
        term.print(`  ${c.bold(`#${row.id}`.padEnd(5))} ${c.dim(timeAgo(row.updatedAt).padEnd(15))} ${row.title || '(sin título)'} ${c.dim(`· ${turns}`)}${current}`);
      }
      term.info('  /abrir <n> para retomar una.');
      return;
    }

    case 'abrir':
    case 'open': {
      const id = Number(arg.replace(/^#/, ''));
      if (!Number.isInteger(id) || id <= 0) {
        term.warn('Uso: /abrir <número>  (los números aparecen en /historial)');
        return;
      }
      if (!(await backend.load(id))) {
        term.warn(`No encontré la conversación #${id}.`);
        return;
      }
      term.info(`Conversación #${id} retomada (${backend.info().messageCount} mensajes).`);
      await printRecent(backend, term);
      return;
    }

    case 'memoria':
    case 'memory': {
      const memories = await backend.memories();
      if (memories.length === 0) {
        term.info('Todavía no hay memorias. Usa /recordar <texto>, o corrige al asistente y te propondrá guardarlo.');
        return;
      }
      const global = memories.filter((m) => m.project === null);
      const local = memories.filter((m) => m.project !== null);
      if (global.length > 0) {
        term.print(c.bold('Global'));
        for (const m of global) term.print(`  ${c.dim(`#${m.id}`.padEnd(5))} ${m.content}`);
      }
      if (local.length > 0) {
        term.print(c.bold('Este proyecto'));
        for (const m of local) term.print(`  ${c.dim(`#${m.id}`.padEnd(5))} ${m.content}`);
      }
      term.info('  /olvidar <n> para borrar una.');
      return;
    }

    case 'recordar':
    case 'remember': {
      const flag = /^(-g|--global)(\s+|$)/.exec(arg);
      const text = flag ? arg.slice(flag[0].length).trim() : arg;
      if (!text) {
        term.warn('Uso: /recordar [-g] <texto>');
        return;
      }
      const id = await backend.addMemory(text, Boolean(flag));
      term.info(`Guardado como memoria #${id} (${flag ? 'global' : 'de este proyecto'}).`);
      return;
    }

    case 'olvidar':
    case 'forget': {
      const id = Number(arg.replace(/^#/, ''));
      if (!Number.isInteger(id) || id <= 0) {
        term.warn('Uso: /olvidar <número>  (los números aparecen en /memoria)');
        return;
      }
      if (await backend.deleteMemory(id)) term.info(`Memoria #${id} borrada.`);
      else term.warn(`No encontré la memoria #${id}.`);
      return;
    }

    case 'modelo':
    case 'model': {
      if (!arg) {
        term.print(`Modelo actual: ${c.bold(info.model)} ${c.dim(describeCapabilities(info.capabilities))}`);
        term.info('  /modelo <nombre> para cambiarlo; /modelos para ver los instalados.');
        return;
      }
      if (!(await backend.setModel(arg))) {
        term.warn(`"${arg}" no está instalado. Descárgalo con: ollama pull ${arg}`);
        return;
      }
      const now = backend.info();
      term.info(`Ahora uso ${now.model} ${describeCapabilities(now.capabilities)}.`);
      if (!now.capabilities.includes('tools')) term.warn('Este modelo no admite herramientas: solo podrá conversar.');
      return;
    }

    case 'modelos':
    case 'models': {
      for (const m of await backend.models()) {
        const size = (m.size > 0 ? `${(m.size / 1e9).toFixed(1)} GB` : 'nube').padStart(8);
        const current = m.name === info.model ? c.cyan(' (actual)') : '';
        const guide = modelGuide(m.name);
        term.print(`  ${c.bold(m.name.padEnd(34))} ${c.dim(size)}  ${c.dim(describeCapabilities(m.capabilities))}${current}`);
        if (guide) {
          term.print(c.dim(`      ${guide.what}`));
          term.print(`      ${c.green('✓')} ${guide.good}`);
          if (guide.avoid) term.print(`      ${c.yellow('✗')} ${c.dim(guide.avoid)}`);
        }
      }
      term.info('  Para Astra conviene un modelo con "herramientas" que quepa en la memoria de la GPU.');
      return;
    }

    case 'esfuerzo':
    case 'effort': {
      if (!arg) {
        term.print(`Esfuerzo actual: ${c.bold(info.effort)}`);
        for (const level of EFFORTS) {
          const mark = level === info.effort ? c.cyan(' (actual)') : '';
          term.print(`  ${c.cyan(level.padEnd(6))} ${c.dim(EFFORT_SETTINGS[level].description)}${mark}`);
        }
        term.info('  /esfuerzo <nivel> para cambiarlo.');
        return;
      }
      const level = parseEffort(arg);
      if (!level) {
        term.warn('Niveles: bajo, medio, alto, max');
        return;
      }
      await backend.setEffort(level);
      const now = backend.info();
      term.info(`Esfuerzo ${level}: ${EFFORT_SETTINGS[level].description} · contexto ${now.numCtx} tokens.`);
      if (level !== 'bajo' && !now.capabilities.includes('thinking')) {
        term.info(`  (${now.model} no razona: el esfuerzo cambia los pasos y las instrucciones, no el razonamiento)`);
      }
      return;
    }

    case 'razonamiento':
    case 'pensamiento':
      if (!term.lastThinking) term.info('Todavía no hay razonamiento en esta sesión (algunos modelos no razonan).');
      else term.print(c.dim(term.lastThinking));
      return;

    case 'verpensar':
      term.showThinking = !term.showThinking;
      term.info(term.showThinking ? 'Ahora verás el razonamiento del modelo mientras piensa.' : 'Razonamiento compacto: lo verás en vivo junto a "pensando…" y quedará una línea "✻ Pensó Ns" (/razonamiento lo muestra completo).');
      return;

    case 'pensar':
    case 'think':
      if (!info.capabilities.includes('thinking')) {
        term.info(`${info.model} no tiene modo de razonamiento.`);
        return;
      }
      await backend.setThink(!info.think);
      term.info(!info.think ? 'Razonamiento activado (más lento, suele responder mejor).' : 'Razonamiento desactivado (más rápido).');
      return;

    case 'permisos':
    case 'modo': {
      const permission = ctx.permission;
      if (!permission) return;
      const wanted = PERMISSION_MODES.find((m) => m.id === arg.toLowerCase() || m.label.toLowerCase() === arg.toLowerCase());
      if (wanted) permission.set(wanted.id);
      else if (arg) {
        term.warn('Modos: plan, normal, ediciones, auto');
        return;
      }
      for (const m of PERMISSION_MODES) {
        const mark = m.id === permission.get() ? c.cyan(' (actual)') : '';
        term.print(`  ${c.cyan(m.id.padEnd(10))} ${m.label} ${c.dim(`· ${m.description}`)}${mark}`);
      }
      term.info('  /permisos <modo> para cambiarlo, o Shift+Tab.');
      return;
    }

    case 'deshacer':
    case 'undo': {
      const undone = ctx.checkpoints?.undo();
      if (!undone) {
        term.info('No hay cambios de Astra para deshacer en esta sesión.');
        return;
      }
      term.info(`Deshecho: «${undone.label}». Archivos restaurados:`);
      for (const f of undone.files) term.print(`  ↺ ${f}`);
      const left = ctx.checkpoints?.available ?? 0;
      if (left > 0) term.info(`  (/deshacer otra vez para retroceder ${left} ${left === 1 ? 'mensaje' : 'mensajes'} más)`);
      return;
    }

    case 'mcp': {
      const servers = ctx.mcp?.status() ?? [];
      if (servers.length === 0) {
        term.info('No hay servidores MCP. Configúralos en ~/.astra/mcp.json o .astra/mcp.json, con el mismo formato que Claude:');
        term.print(c.dim('  { "mcpServers": { "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "…" } } } }'));
        return;
      }
      for (const s of servers) {
        term.print(`  ${s.status === 'listo' ? c.green('●') : c.red('●')} ${c.bold(s.name)} ${c.dim(s.status === 'listo' ? `${s.tools} herramientas` : s.error)}`);
        if (s.status === 'listo') for (const t of ctx.mcp!.tools().filter((t) => t.server === s.name)) term.print(c.dim(`      ${t.tool}${t.readOnly ? ' (solo lectura)' : ''}`));
      }
      return;
    }

    case 'skills': {
      const skills = await backend.skills();
      if (skills.length === 0) {
        term.info('Todavía no hay skills. Pídele a Astra: "créame una skill para…", o crea ~/.astra/skills/<nombre>/SKILL.md.');
        return;
      }
      for (const s of skills) term.print(`  ${c.cyan(`/${s.name}`.padEnd(22))} ${s.description} ${c.dim(`(${s.scope})`)}`);
      term.info('  Escribe /<nombre> [detalles] para usar una; Astra también las usa solo cuando encajan.');
      return;
    }

    default: {
      // ¿Es el nombre de una skill? Entonces se envía al modelo con sus instrucciones.
      const skill = (await backend.skills()).find((s) => s.name === name);
      if (skill) {
        term.info(`Usando la skill ${skill.name}…`);
        return { send: skillPrompt(skill, arg) };
      }
      term.warn(`Comando desconocido: /${name}. Escribe /ayuda (o /skills para ver las skills).`);
    }
  }
}

/** Muestra los últimos intercambios de la conversación, para recordar dónde se quedó. */
export async function printRecent(backend: Backend, term: Terminal, limit = 6): Promise<void> {
  const turns = await backend.recentTurns(limit);
  if (turns.length === 0) return;
  term.print(c.dim('  ── últimos mensajes ──'));
  for (const t of turns) {
    const text = t.content.replace(/\s+/g, ' ');
    const short = text.length > 300 ? `${text.slice(0, 300)}…` : text;
    term.print(t.role === 'user' ? `${c.cyan('  › ')}${short}` : c.dim(`    ${short}`));
  }
  term.print(c.dim('  ─────────────────────'));
}

/** SQLite guarda las fechas en UTC con el formato "AAAA-MM-DD HH:MM:SS". */
function timeAgo(utc: string): string {
  const date = new Date(`${utc.replace(' ', 'T')}Z`);
  const seconds = (Date.now() - date.getTime()) / 1000;
  if (seconds < 60) return 'hace un momento';
  if (seconds < 3600) return `hace ${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) return `hace ${Math.floor(seconds / 3600)} h`;
  if (seconds < 7 * 86_400) return `hace ${Math.floor(seconds / 86_400)} d`;
  return date.toLocaleDateString('es');
}
