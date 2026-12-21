import type { Config } from './config.js';
import type { Store } from './db.js';
import { EFFORT_SETTINGS, type Effort, parseEffort } from './effort.js';
import type { AgentUI } from './events.js';
import { type Approver, type ToolExecutor, type ToolResult, runTool } from './executor.js';
import { type ChatMessage, type ChatResult, type OllamaClient, type ToolCall, type ToolSchema, describeCapabilities, isCloudModel } from './ollama.js';
import { isClaudeModel } from './claude.js';
import { existsSync, readFileSync } from 'node:fs';
import { buildSystemPrompt } from './prompt.js';
import { type Skill, globalSkillsDir, loadSkills, saveSkill, skillFile } from './skills.js';
import { KNOWLEDGE_TOOLS, READ_ONLY_TOOLS, TOOLS, WORKSPACE_TOOLS, toSchema } from './tools/index.js';
import { knowledgeAvailable, saveKnowledge, searchKnowledge } from './knowledge.js';
import type { Args, Tool } from './tools/types.js';
import type { Workspace } from './workspace.js';

/** Estimación aproximada; suficiente para decidir qué mensajes caben. */
const CHARS_PER_TOKEN = 3.5;

const SUMMARY_PROMPT = `Resume esta conversación entre un usuario y Astra (su asistente de programación) para poder continuarla sin el historial completo.
Incluye, en viñetas breves:
- Datos que dio el usuario, copiados tal cual: su nombre, su negocio o proyecto, productos, nombres propios y textos exactos que pidió (entre comillas).
- Su objetivo, decisiones y preferencias.
- Archivos que se leyeron o cambiaron (y qué cambió), comandos importantes y su resultado.
- Lo que quedó pendiente.
Máximo 250 palabras, en el idioma del usuario. No inventes nada que no esté en la conversación.`;

export interface AgentDeps {
  ollama: OllamaClient;
  store: Store;
  ui: AgentUI;
  config: Config;
  /** Dueño del historial y las memorias. */
  user: string;
  /** Descripción actual del proyecto (se pide en cada turno). */
  workspace: () => Workspace;
  /** Quién ejecuta las herramientas del proyecto: esta PC o la del cliente. */
  executor: ToolExecutor;
  approver: Approver;
}

export interface Turn {
  role: 'user' | 'assistant';
  content: string;
}

/** El bucle principal: modelo → herramientas → modelo… hasta que responde sin pedir herramientas. */
export class Agent {
  model = '';
  think: boolean;
  effort: Effort;
  conversationId: number | null = null;

  private capabilities: string[] = [];
  private history: ChatMessage[] = [];
  private droppedNotified = 0;
  private lastPromptTokens = 0;
  private workspace: Workspace | null = null;
  /** Resumen de la parte antigua de la conversación (ya fuera del historial). */
  private summary: string | null = null;
  /** Cuántos mensajes guardados cubre el resumen. */
  private summarizedUpTo = 0;
  /** Contenido de la raíz al empezar la conversación (fijo, para no romper la caché de Ollama). */
  private entriesSnapshot: string | null = null;
  private tools = new Map<string, Tool>(
    TOOLS.filter((tool) => knowledgeAvailable() || !KNOWLEDGE_TOOLS.includes(tool.name)).map((tool) => [tool.name, tool]),
  );

  constructor(private deps: AgentDeps) {
    this.think = deps.config.think;
    this.effort = parseEffort(deps.config.effort) ?? 'medio';
  }

  /** Contexto efectivo: el configurado, o más si el esfuerzo lo pide. */
  get numCtx(): number {
    // Los modelos de la nube no están limitados por tu GPU: usan su propio contexto (cloudNumCtx).
    const base = isClaudeModel(this.model)
      ? (this.deps.config.claudeNumCtx ?? 65536)
      : isCloudModel(this.model)
        ? (this.deps.config.cloudNumCtx ?? 32768)
        : this.deps.config.numCtx;
    return Math.max(base, EFFORT_SETTINGS[this.effort].minCtx);
  }

  get capabilityList(): string[] {
    return [...this.capabilities];
  }

  get supportsTools(): boolean {
    return this.capabilities.includes('tools');
  }

  get supportsThinking(): boolean {
    return this.capabilities.includes('thinking');
  }

  get supportsVision(): boolean {
    return this.capabilities.includes('vision');
  }

  get messageCount(): number {
    return this.history.length;
  }

  capabilityLabel(): string {
    return describeCapabilities(this.capabilities);
  }

  async setModel(model: string): Promise<void> {
    this.capabilities = await this.deps.ollama.capabilities(model);
    this.model = model;
  }

  reset(): void {
    this.history = [];
    this.conversationId = null;
    this.droppedNotified = 0;
    this.summary = null;
    this.summarizedUpTo = 0;
    this.entriesSnapshot = null;
  }

  load(id: number): boolean {
    const { store, user } = this.deps;
    if (!store.conversation(id, user)) return false;
    // Lo ya resumido no se vuelve a cargar: se usa el resumen más los mensajes posteriores.
    const saved = store.summary(id);
    this.summary = saved?.text ?? null;
    this.summarizedUpTo = saved?.upto ?? 0;
    this.history = store.messages(id).slice(this.summarizedUpTo);
    this.entriesSnapshot = null;
    this.conversationId = id;
    this.droppedNotified = 0;
    return true;
  }

  /** Skills globales (de donde corre el agente) y del proyecto; las del proyecto tienen prioridad. */
  skills(): Skill[] {
    const byName = new Map<string, Skill>();
    for (const s of loadSkills(globalSkillsDir(this.deps.config.home), 'global')) byName.set(s.name, s);
    for (const s of this.deps.workspace().skills ?? []) byName.set(s.name, s);
    return [...byName.values()];
  }

  /** Últimos mensajes de texto (usuario y asistente) para mostrarlos al retomar. */
  recentTurns(limit: number): Turn[] {
    return this.history
      .filter((m): m is ChatMessage & Turn => (m.role === 'user' || m.role === 'assistant') && m.content.trim() !== '')
      .slice(-limit)
      .map((m) => ({ role: m.role, content: m.content.trim() }));
  }

  /** Procesa un mensaje del usuario. Lanza un error de cancelación si se interrumpe. */
  async send(text: string, signal: AbortSignal, images: string[] = []): Promise<void> {
    const { ui, ollama, config, store, user } = this.deps;
    const workspace = this.deps.workspace();
    this.workspace = workspace;
    this.record({ role: 'user', content: text });
    // Imágenes pegadas por el usuario: solo para los modelos con visión, y no se guardan en la base de datos.
    if (images.length > 0) {
      if (this.supportsVision) this.history[this.history.length - 1].images = images.slice(0, 4);
      else ui.notice('warn', `${this.model} no puede ver imágenes: elige un modelo con visión (👁), por ejemplo qwen3-vl:8b.`);
    }

    // Caché: las instrucciones del sistema se mantienen idénticas mientras no cambien memorias, skills o notas,
    // así Ollama reutiliza lo ya procesado en vez de releer todo el historial en cada mensaje.
    this.entriesSnapshot ??= workspace.entries;
    const system: ChatMessage = {
      role: 'system',
      content: buildSystemPrompt({
        workspace: { ...workspace, entries: this.entriesSnapshot },
        user,
        withTools: this.supportsTools,
        knowledge: this.tools.has('buscar_conocimiento'),
        memories: store.memories(user, workspace.projectKey),
        skills: this.skills(),
        effortInstruction: EFFORT_SETTINGS[this.effort].instruction,
      }),
    };
    const tools = this.supportsTools ? [...[...this.tools.values()].map(toSchema), ...this.mcpSchemas(workspace)] : undefined;
    const maxSteps = EFFORT_SETTINGS[this.effort].maxSteps;

    // Ayudas para modelos pequeños: no repetir la misma llamada, y cerrar antes de quedarse sin pasos.
    const seen = new Set<string>();
    let repeats = 0;
    let nudged = false;
    let turnCost = 0;
    for (let step = 0; step < maxSteps; step++) {
      const lastStep = step === maxSteps - 1 || repeats >= 3;
      if (!nudged && (step === maxSteps - 3 || repeats >= 3)) {
        nudged = true;
        this.history.push({
          role: 'user',
          synthetic: true,
          content: '[Astra] Te quedan muy pocos pasos. No uses más herramientas: responde ya al usuario con lo que averiguaste (o con el plan, si estás en modo plan).',
        });
      }
      const messages = await this.fitContext(system, tools, signal);
      ui.waiting();
      const textFilter = new ToolCallTextFilter((t) => ui.text(t));
      const result = await ollama
        .chat({
          model: this.model,
          messages,
          // En el último paso (o si el modelo está dando vueltas) se le quitan las herramientas para que responda.
          tools: lastStep ? undefined : tools,
          numCtx: this.numCtx,
          think: this.thinkValue(),
          effort: this.effort,
          keepAlive: config.keepAlive,
          signal,
          onText: (t) => textFilter.push(t),
          onThinking: (t) => ui.thinking(t),
        })
        .finally(() => {
          textFilter.flush();
          ui.endStream();
        });

      // Algunos modelos (qwen3-coder) a veces escriben la llamada como texto: se rescata y se ejecuta igual.
      if (result.toolCalls.length === 0 && tools) {
        const rescued = parseTextToolCalls(result.content);
        if (rescued.calls.length > 0) {
          result.toolCalls = rescued.calls;
          result.content = rescued.text;
        }
      }
      const calls = result.toolCalls;
      turnCost += result.costUsd ?? 0;
      this.record({
        role: 'assistant',
        content: result.content,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
        ...(result.raw ? { raw: result.raw } : {}),
      });
      if (calls.length === 0) {
        if (!result.content.trim()) ui.notice('info', '(el modelo no respondió nada)');
        this.showStats(result, turnCost);
        return;
      }

      const images: string[] = [];
      for (const call of calls) {
        // Llamada idéntica a una anterior de este mismo mensaje: no se repite (los modelos chicos entran en bucle).
        const signature = `${call.function?.name}:${JSON.stringify(parseToolArgs(call.function?.arguments))}`;
        if (seen.has(signature)) {
          repeats++;
          ui.notice('info', `  ↻ llamada repetida (${call.function?.name}); le pido al modelo que avance`);
          this.record({
            role: 'tool',
            content: 'Ya hiciste exactamente esta misma llamada antes en este mensaje y el resultado no cambió. No la repitas: usa la información que ya tienes y avanza, o responde al usuario.',
            tool_name: call.function?.name ?? '',
          });
          continue;
        }
        seen.add(signature);
        const result = await this.runToolCall(call, signal);
        // Si algo cambió (una edición, un comando), volver a leer o probar ya no es una repetición inútil.
        if (!result.isError && /^(edit_file|write_file|run_command|browser)$/.test(call.function?.name ?? '')) seen.clear();
        let output = result.output;
        if (result.images?.length) {
          if (this.supportsVision) images.push(...result.images);
          else output += '\n(El modelo actual no puede ver imágenes: usa action=read para leer la página como texto.)';
        }
        this.record({ role: 'tool', content: output, tool_name: call.function?.name ?? '' });
      }
      signal.throwIfAborted();
      // Las capturas se mandan solo en la siguiente llamada y no se guardan: ocupan mucho contexto.
      this.dropImages();
      if (images.length > 0) {
        this.history.push({ role: 'user', content: 'Captura de pantalla de la página (parte visible):', images, synthetic: true });
      }
    }
    ui.notice('warn', `Me detuve tras ${maxSteps} pasos seguidos (esfuerzo ${this.effort}). Escribe "continúa" si quieres que siga.`);
  }

  /** Valor de "think" para Ollama según el modelo y el esfuerzo. */
  private thinkValue(): boolean | 'low' | 'medium' | 'high' | undefined {
    if (!this.supportsThinking) return undefined;
    const level = EFFORT_SETTINGS[this.effort].think;
    if (!this.think || level === false) return false;
    // gpt-oss acepta niveles; los demás (qwen3, deepseek-r1…) solo sí/no.
    return this.model.startsWith('gpt-oss') ? level : true;
  }

  /**
   * Definiciones de las herramientas MCP para el modelo. Si ocupan mucho contexto (con 8k tokens,
   * un servidor como el de GitHub no cabe), se ofrecen "diferidas", como hace Claude: una lista corta
   * de nombres y dos herramientas para ver los detalles de una (mcp_describe) y usarla (mcp_call).
   */
  private mcpSchemas(workspace: Workspace): ToolSchema[] {
    // Solo los servidores de los que se está hablando: "hola" no necesita las herramientas de GitHub.
    const userText = this.history
      .filter((m) => m.role === 'user' && !m.synthetic)
      .slice(-6)
      .map((m) => m.content.toLowerCase())
      .join(' ');
    const usedServers = new Set(
      this.history.flatMap((m) => (m.tool_calls ?? []).map((c) => c.function?.name ?? '')).filter((n) => n.startsWith('mcp__')).map((n) => n.split('__')[1]),
    );
    const list = (workspace.mcpTools ?? []).filter((t) => {
      const server = t.name.split('__')[1];
      const keywords = t.keywords?.length ? t.keywords : [server.toLowerCase()];
      return usedServers.has(server) || keywords.some((k) => userText.includes(k));
    });
    if (list.length === 0) return [];
    // Los modelos pequeños usan mucho mejor las herramientas que ven directamente: se compactan
    // (descripciones cortas) y se ofrecen tal cual mientras quepan en ~25% del contexto.
    const compact: ToolSchema[] = list.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description.replace(/^\[MCP ([^\]]+)\]\s*/, '[$1] ').split(/(?<=\.)\s/)[0].slice(0, 140),
        parameters: compactSchema(t.parameters) as object,
      },
    }));
    if (JSON.stringify(compact).length / CHARS_PER_TOKEN <= this.numCtx * 0.25) return compact;
    const catalog = list
      .map((t) => {
        const [, server, tool] = t.name.split('__');
        const summary = t.description.replace(/^\[MCP [^\]]+\]\s*/, '').split(/(?<=\.)\s/)[0].slice(0, 90);
        return `- ${tool} (${server}): ${summary}`;
      })
      .join('\n');
    return [
      {
        type: 'function',
        function: {
          name: 'mcp_call',
          description: `Usa una herramienta de un servicio externo (MCP). Si no conoces sus parámetros, consúltalos antes con mcp_describe. Disponibles:\n${catalog}`,
          parameters: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: 'Nombre de la herramienta, por ejemplo "list_issues".' },
              arguments: { type: 'object', description: 'Sus parámetros, según mcp_describe.' },
            },
            required: ['tool'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'mcp_describe',
          description: 'Muestra la descripción y los parámetros de una herramienta de la lista de mcp_call.',
          parameters: { type: 'object', properties: { tool: { type: 'string' } }, required: ['tool'] },
        },
      },
    ];
  }

  private async runMcp(fullName: string, args: Args, signal: AbortSignal): Promise<ToolResult> {
    const { ui, executor } = this.deps;
    const [, server, tool] = fullName.split('__');
    const shown = JSON.stringify(args);
    ui.toolStart(`MCP ${server}: ${tool}${shown !== '{}' ? ` ${shown.length > 120 ? `${shown.slice(0, 119)}…` : shown}` : ''}`);
    const result = await executor.run(fullName, args, Math.max(4000, Math.floor(this.numCtx * 1.2)), signal);
    ui.toolEnd(result.output, result.isError);
    return result;
  }

  private dropImages(): void {
    for (const message of this.history) {
      if (message.images) {
        delete message.images;
        message.content = '[captura de pantalla anterior, ya no disponible]';
      }
    }
  }

  private async runToolCall(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    const { ui, approver, executor, store, user } = this.deps;
    if (signal.aborted) return { output: 'Cancelado por el usuario.', isError: true };

    const name = call.function?.name ?? '';
    // Herramientas MCP: corren en la PC del usuario, a través del ejecutor.
    // Herramientas MCP diferidas: ver los detalles de una (mcp_describe) o usarla (mcp_call).
    const mcpTools = this.workspace?.mcpTools ?? [];
    if (name === 'mcp_describe' || name === 'mcp_call') {
      const args = parseToolArgs(call.function.arguments);
      const wanted = String(args.tool ?? '');
      const target = mcpTools.find((t) => t.name === wanted || t.name.endsWith(`__${wanted}`));
      if (!target) {
        const message = `Error: no existe la herramienta MCP "${wanted}". Disponibles: ${mcpTools.map((t) => t.name.split('__').pop()).join(', ')}.`;
        ui.toolStart(`MCP: ${wanted || '(sin nombre)'}`);
        ui.toolEnd(message, true);
        return { output: message, isError: true };
      }
      if (name === 'mcp_describe') {
        ui.toolStart(`MCP: ver ${target.name.split('__').pop()}`);
        const output = `${target.name.split('__').pop()}: ${target.description}\nParámetros (JSON Schema): ${JSON.stringify(target.parameters)}`;
        ui.toolEnd(output, false);
        return { output, isError: false };
      }
      const inner = typeof args.arguments === 'string' ? parseToolArgs(args.arguments) : ((args.arguments as Args) ?? {});
      return this.runMcp(target.name, inner, signal);
    }
    if (name.startsWith('mcp__') && mcpTools.some((t) => t.name === name)) {
      return this.runMcp(name, parseToolArgs(call.function.arguments), signal);
    }
    const tool = this.tools.get(name);
    if (!tool) {
      const message = `Error: no existe la herramienta "${name}". Las disponibles son: ${[...this.tools.keys()].join(', ')}.`;
      ui.toolStart(name || '(sin nombre)');
      ui.toolEnd(message, true);
      return { output: message, isError: true };
    }

    const args = parseToolArgs(call.function.arguments);
    let label: string;
    try {
      label = tool.label(args);
    } catch {
      label = tool.name;
    }
    ui.toolStart(label);

    // ~1/3 del contexto como máximo por resultado de herramienta.
    const maxOutput = Math.max(4000, Math.floor(this.numCtx * 1.2));
    const workspace = this.workspace!;
    let result: ToolResult;
    if (WORKSPACE_TOOLS.has(name)) {
      result = await executor.run(name, args, maxOutput, signal);
    } else {
      result = await runTool(tool, args, {
        root: workspace.root,
        signal,
        maxOutput,
        approve: (request) => approver.approve(request, signal),
        output: (text) => ui.output(text),
        saveMemory: (content, global) => store.addMemory(user, global ? null : workspace.projectKey, content, 'asistente'),
        skills: () => this.skills(),
        skillPath: (name) => {
          const file = skillFile(globalSkillsDir(this.deps.config.home), name);
          return { path: file, before: existsSync(file) ? readFileSync(file, 'utf8') : null };
        },
        saveSkill: (name, content) => {
          saveSkill(globalSkillsDir(this.deps.config.home), name, content);
        },
        setTodos: (items) => ui.todos?.(items),
        explore: (task) => this.explore(task, signal),
        knowledge: knowledgeAvailable()
          ? {
              search: (query, k, s) => searchKnowledge(query, k, s),
              // Lo que guarda Claude queda marcado: se consulta, pero nunca se usa para entrenar.
              save: (title, text, s) => saveKnowledge(title, text, isClaudeModel(this.model) ? 'claude' : 'local', s),
            }
          : undefined,
      });
    }
    ui.toolEnd(result.output, result.isError);
    return result;
  }

  /** Guarda el mensaje en memoria y en la base de datos (la conversación se crea con el primer mensaje). */
  private record(message: ChatMessage): void {
    const { store, user } = this.deps;
    if (this.conversationId === null) {
      const title = message.content.replace(/\s+/g, ' ').trim().slice(0, 80);
      this.conversationId = store.createConversation(user, this.workspace!.projectKey, this.model, title);
    }
    this.history.push(message);
    store.addMessage(this.conversationId, message);
  }

  /**
   * Elige los mensajes que caben en num_ctx, dejando espacio para la respuesta.
   * Si no caben, resume los más antiguos (como hace Claude) en vez de olvidarlos.
   */
  private async fitContext(system: ChatMessage, tools: ToolSchema[] | undefined, signal: AbortSignal): Promise<ChatMessage[]> {
    const { ui } = this.deps;
    const numCtx = this.numCtx;
    const reserve = Math.min(2048, Math.floor(numCtx / 4));
    const fixed = estimateTokens(system) + (tools ? Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN) : 0);
    const budget = Math.max(512, numCtx - reserve - fixed);

    let fit = fitToBudget(this.history, budget - this.summaryTokens());
    if (fit.dropped > 0 && this.conversationId !== null && (await this.compact(fit.dropped, signal))) {
      fit = fitToBudget(this.history, budget - this.summaryTokens());
    }
    if (fit.dropped > this.droppedNotified) {
      ui.notice('info', `(contexto lleno: dejo fuera ${fit.dropped} mensajes antiguos; /nueva empieza de cero)`);
      this.droppedNotified = fit.dropped;
    }
    // El resumen va dentro de las instrucciones del sistema: los modelos le prestan más atención ahí.
    const withSummary: ChatMessage = this.summary
      ? {
          ...system,
          content: `${system.content}\n\n# Resumen de la conversación anterior\nEsta conversación empezó antes; esto es lo que pasó (úsalo para responder):\n${this.summary}`,
        }
      : system;
    this.lastPromptTokens = fixed + this.summaryTokens() + fit.kept.reduce((sum, m) => sum + estimateTokens(m), 0);
    return [withSummary, ...fit.kept];
  }

  private summaryTokens(): number {
    return this.summary ? Math.ceil(this.summary.length / CHARS_PER_TOKEN) + 20 : 0;
  }

  /** Resume los `count` mensajes más antiguos (junto con el resumen previo) y los saca del contexto. */
  private async compact(count: number, signal: AbortSignal): Promise<boolean> {
    const { ui, ollama, config, store } = this.deps;
    const old = this.history.slice(0, count);
    ui.notice('info', '(resumiendo la conversación anterior para liberar contexto…)');
    // El espacio se reparte entre todos los mensajes: los datos importantes suelen estar al principio.
    const maxChars = Math.floor(this.numCtx * 2.2);
    const perMessage = Math.max(200, Math.floor((maxChars - (this.summary?.length ?? 0)) / Math.max(1, old.length)));
    const transcript = old
      .map((m) => {
        const who = m.role === 'user' ? 'Usuario' : m.role === 'assistant' ? 'Astra' : `Resultado de ${m.tool_name || 'herramienta'}`;
        let text = m.content.slice(0, m.role === 'tool' ? Math.min(400, perMessage) : perMessage);
        if (m.tool_calls) text += ` [usó: ${m.tool_calls.map((t) => t.function?.name).join(', ')}]`;
        return `${who}: ${text}`;
      })
      .join('\n\n');
    const input = `${this.summary ? `Resumen previo:\n${this.summary}\n\n` : ''}Conversación:\n${transcript}`;
    try {
      const result = await ollama.chat({
        model: this.model,
        messages: [
          { role: 'system', content: SUMMARY_PROMPT },
          { role: 'user', content: input.length > maxChars ? input.slice(-maxChars) : input },
        ],
        numCtx: this.numCtx,
        think: this.supportsThinking ? false : undefined,
        keepAlive: config.keepAlive,
        signal,
      });
      const summary = result.content.trim().slice(0, 4000);
      if (!summary) return false;
      this.summary = summary;
      // Las capturas internas no están en la base de datos: no cuentan para la posición guardada.
      this.summarizedUpTo += old.filter((m) => !m.synthetic).length;
      this.history = this.history.slice(count);
      this.droppedNotified = 0;
      store.setSummary(this.conversationId!, summary, this.summarizedUpTo);
      return true;
    } catch (err) {
      if (signal.aborted) throw err;
      return false; // si el resumen falla, se descartan los mensajes como antes
    }
  }

  /**
   * Subagente explorador: una conversación aparte, con herramientas de solo lectura,
   * que investiga y devuelve un resumen corto (su historial no ocupa el contexto principal).
   */
  private async explore(task: string, signal: AbortSignal): Promise<string> {
    const { ollama, config, executor, ui } = this.deps;
    const tools = READ_ONLY_TOOLS.map((name) => this.tools.get(name)!).map(toSchema);
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: `Eres un subagente de Astra que investiga un proyecto en ${this.workspace?.root}. Usa las herramientas de solo lectura para averiguar lo que te piden. Al terminar, responde con un resumen breve (máximo 200 palabras) con los hallazgos concretos: archivos, líneas y conclusiones. No inventes nada que no hayas leído.`,
      },
      { role: 'user', content: task },
    ];
    const maxOutput = Math.max(3000, Math.floor(this.numCtx * 0.8));
    for (let step = 0; step < 8; step++) {
      const result = await ollama.chat({
        model: this.model,
        messages,
        tools,
        numCtx: this.numCtx,
        think: this.supportsThinking ? false : undefined,
        keepAlive: config.keepAlive,
        signal,
      });
      messages.push({ role: 'assistant', content: result.content, ...(result.toolCalls.length ? { tool_calls: result.toolCalls } : {}) });
      if (result.toolCalls.length === 0) return result.content.trim().slice(0, 4000) || 'El subagente no encontró nada.';
      for (const call of result.toolCalls) {
        const name = call.function?.name ?? '';
        const args = parseToolArgs(call.function?.arguments);
        let output: string;
        if (!READ_ONLY_TOOLS.includes(name)) {
          output = 'Error: el subagente solo puede leer.';
        } else {
          ui.notice('info', `    ↳ ${this.tools.get(name)?.label(args) ?? name}`);
          output = (await executor.run(name, args, maxOutput, signal)).output;
        }
        messages.push({ role: 'tool', content: output, tool_name: name });
      }
      signal.throwIfAborted();
    }
    return 'El subagente llegó a su límite de pasos sin una conclusión clara.';
  }

  private showStats(result: ChatResult, turnCost = 0): void {
    const used = this.lastPromptTokens + result.outputTokens;
    const parts = [`~${formatK(used)}/${formatK(this.numCtx)} tokens de contexto`, `esfuerzo ${this.effort}`];
    // Caché de Ollama: cuánto del prompt no tuvo que volver a procesar.
    // Ollama informa todos los tokens aunque vengan de su caché: lo que revela la caché es el tiempo.
    // Sin caché, una GPU como la 3060 Ti lee ~2.500 tokens/s; con caché, decenas de miles.
    if (result.promptTokens && result.promptMs !== null && result.promptTokens > 500) {
      const cached = result.promptMs < result.promptTokens * 0.1;
      parts.push(`contexto leído en ${Math.round(result.promptMs)} ms${cached ? ' (caché ✓)' : ''}`);
    }
    if (result.tokensPerSecond) parts.push(`${result.tokensPerSecond.toFixed(0)} tok/s`);
    // Claude: cuánto vino de la caché de prompts y cuánto costó todo el mensaje (con sus pasos).
    if (result.cacheReadTokens !== undefined && result.promptTokens) {
      parts.push(`caché ${Math.round((result.cacheReadTokens / result.promptTokens) * 100)}%`);
    }
    if (turnCost > 0) parts.push(`≈ $${turnCost < 0.01 ? turnCost.toFixed(4) : turnCost.toFixed(3)}`);
    this.deps.ui.notice('info', `  ${parts.join(' · ')}`);
  }
}

/**
 * Deja de mostrar el texto en cuanto empieza una llamada escrita como texto (<function=…> o <tool_call>):
 * se ejecuta igual (parseTextToolCalls), pero no se enseña el marcado crudo. Retiene el final de cada
 * trozo que podría ser el comienzo de un marcador partido entre dos trozos.
 */
export class ToolCallTextFilter {
  private static readonly MARKERS = ['<function=', '<tool_call>'];
  private pending = '';
  private hidden = false;

  constructor(private readonly out: (text: string) => void) {}

  push(text: string): void {
    if (this.hidden) return;
    const buffer = this.pending + text;
    const at = Math.min(...ToolCallTextFilter.MARKERS.map((m) => buffer.indexOf(m)).map((i) => (i < 0 ? Infinity : i)));
    if (at !== Infinity) {
      this.hidden = true;
      this.pending = '';
      const before = buffer.slice(0, at).trimEnd();
      if (before) this.out(before);
      return;
    }
    let keep = 0;
    for (const m of ToolCallTextFilter.MARKERS) {
      for (let n = Math.min(m.length - 1, buffer.length); n > keep; n--) {
        if (buffer.endsWith(m.slice(0, n))) {
          keep = n;
          break;
        }
      }
    }
    this.pending = buffer.slice(buffer.length - keep);
    const shown = buffer.slice(0, buffer.length - keep);
    if (shown) this.out(shown);
  }

  flush(): void {
    if (!this.hidden && this.pending) this.out(this.pending);
    this.pending = '';
  }
}

/**
 * Llamadas a herramientas escritas como texto en vez de en el formato de Ollama:
 *   <function=nombre><parameter=clave>valor</parameter></function>   (estilo qwen3-coder)
 *   <tool_call>{"name": "...", "arguments": {...}}</tool_call>        (estilo hermes/qwen)
 */
export function parseTextToolCalls(content: string): { calls: ToolCall[]; text: string } {
  const calls: ToolCall[] = [];
  let text = content;
  for (const m of content.matchAll(/<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/g)) {
    const args: Record<string, unknown> = {};
    for (const p of m[2].matchAll(/<parameter=([\w.-]+)>\s*([\s\S]*?)\s*<\/parameter>/g)) {
      try {
        args[p[1]] = JSON.parse(p[2]);
      } catch {
        args[p[1]] = p[2];
      }
    }
    calls.push({ function: { name: m[1], arguments: args } });
    text = text.replace(m[0], '');
  }
  for (const m of content.matchAll(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g)) {
    try {
      const parsed = JSON.parse(m[1]) as { name?: string; arguments?: Record<string, unknown> };
      if (parsed.name) {
        calls.push({ function: { name: parsed.name, arguments: parsed.arguments ?? {} } });
        text = text.replace(m[0], '');
      }
    } catch {
      // no era JSON válido
    }
  }
  return { calls, text: calls.length > 0 ? text.replace(/<\/?tool_call>/g, '').trim() : content };
}

/** JSON Schema más corto: descripciones de una frase y sin ejemplos ni metadatos. */
function compactSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(compactSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['examples', 'default', 'title', '$schema', 'additionalProperties'].includes(key)) continue;
    out[key] = key === 'description' && typeof value === 'string' ? value.split(/(?<=\.)\s/)[0].slice(0, 80) : compactSchema(value);
  }
  return out;
}

function parseToolArgs(raw: unknown): Args {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Args;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Args;
    } catch {
      // argumentos ilegibles: la herramienta avisará de lo que falta
    }
  }
  return {};
}

function estimateTokens(message: ChatMessage): number {
  let chars = message.content.length;
  if (message.tool_calls) chars += JSON.stringify(message.tool_calls).length;
  // Cada imagen ocupa del orden de mil tokens en los modelos con visión.
  return Math.ceil(chars / CHARS_PER_TOKEN) + 4 + (message.images?.length ?? 0) * 1000;
}

/**
 * Conserva los mensajes más recientes que caben en `budget` tokens.
 * Siempre empieza en un mensaje del usuario para no partir una cadena de herramientas.
 */
export function fitToBudget(history: ChatMessage[], budget: number): { kept: ChatMessage[]; dropped: number } {
  let total = 0;
  let start = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    const tokens = estimateTokens(history[i]);
    if (total + tokens > budget) break;
    total += tokens;
    start = i;
  }
  const isTurnStart = (m: ChatMessage) => m.role === 'user' && !m.synthetic;
  while (start < history.length && !isTurnStart(history[start])) start++;
  if (start < history.length || history.length === 0) return { kept: history.slice(start), dropped: start };

  // Ni siquiera el turno actual cabe entero: se conserva y se vacían los resultados de herramientas más antiguos.
  const lastUser = Math.max(0, history.findLastIndex(isTurnStart));
  const kept = history.slice(lastUser).map((m) => ({ ...m }));
  let sum = kept.reduce((s, m) => s + estimateTokens(m), 0);
  for (let i = 1; i < kept.length - 1 && sum > budget; i++) {
    if (kept[i].role !== 'tool' || kept[i].content.length < 200) continue;
    sum -= estimateTokens(kept[i]);
    kept[i].content = '[resultado omitido para ahorrar contexto; vuelve a usar la herramienta si lo necesitas]';
    sum += estimateTokens(kept[i]);
  }
  return { kept, dropped: lastUser };
}

function formatK(n: number): string {
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024}k`; // 8192 → "8k", como suele decirse
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
