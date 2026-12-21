/** Cliente mínimo para la API nativa de Ollama (por defecto http://localhost:11434). Los modelos claude-* van a Anthropic. */
import { CLAUDE_MODELS, claudeChat, claudeKey, isClaudeModel } from './claude.js';

export interface ToolCall {
  /** Identificador de la llamada (Claude lo exige para emparejar el resultado). */
  id?: string;
  function: { name: string; arguments: Record<string, unknown> | string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  /** En mensajes "tool": qué herramienta produjo el resultado. */
  tool_name?: string;
  /** Imágenes en base64 para modelos con visión (no se guardan en la base de datos). */
  images?: string[];
  /** Mensaje interno de Astra (por ejemplo, una captura): no es un turno del usuario. */
  synthetic?: boolean;
  /** Bloques del proveedor que deben reenviarse tal cual (razonamiento de Claude). No se guardan. */
  raw?: unknown[];
}

export interface ToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: object };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  numCtx: number;
  think?: boolean | 'low' | 'medium' | 'high';
  /** Esfuerzo de Astra (bajo/medio/alto/max): Claude lo usa para su razonamiento. */
  effort?: string;
  keepAlive?: string;
  signal?: AbortSignal;
  onText?: (text: string) => void;
  onThinking?: (text: string) => void;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  outputTokens: number;
  tokensPerSecond: number | null;
  /** Tokens del prompt y cuánto tardó Ollama en leerlos (casi nada si venían de su caché). */
  promptTokens: number | null;
  promptMs: number | null;
  /** Solo Claude: tokens leídos de la caché de prompts y costo estimado de la respuesta (USD). */
  cacheReadTokens?: number;
  costUsd?: number | null;
  raw?: unknown[];
}

export interface InstalledModel {
  name: string;
  size: number;
}

interface StreamChunk {
  message?: { content?: string; thinking?: string; tool_calls?: ToolCall[] };
  done?: boolean;
  eval_count?: number;
  eval_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  error?: string;
}

export class OllamaClient {
  constructor(readonly baseUrl: string) {}

  private url(path: string): string {
    return this.baseUrl.replace(/\/+$/, '') + path;
  }

  async version(): Promise<string> {
    const res = await fetch(this.url('/api/version'), { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return ((await res.json()) as { version?: string }).version ?? '?';
  }

  async models(): Promise<InstalledModel[]> {
    const res = await fetch(this.url('/api/tags'));
    if (!res.ok) throw new Error(`Ollama: ${await errorText(res)}`);
    const data = (await res.json()) as { models?: InstalledModel[] };
    const models = (data.models ?? []).map((m) => ({ name: m.name, size: m.size }));
    // Con la clave de Claude definida, sus modelos aparecen junto a los de Ollama.
    if (claudeKey()) for (const name of CLAUDE_MODELS) models.push({ name, size: 0 });
    return models;
  }

  /** Capacidades que informa Ollama: "completion", "tools", "thinking", "vision"… */
  async capabilities(model: string): Promise<string[]> {
    if (isClaudeModel(model)) return ['completion', 'tools', 'thinking', 'vision'];
    const res = await fetch(this.url('/api/show'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
    });
    if (!res.ok) throw new Error(`No pude consultar el modelo ${model}: ${await errorText(res)}`);
    const data = (await res.json()) as { capabilities?: string[] };
    // Las versiones antiguas de Ollama no informan capacidades: suponemos que admite herramientas.
    return data.capabilities ?? ['completion', 'tools'];
  }

  /** Envía la conversación y va entregando el texto a medida que llega. */
  async chat(req: ChatRequest): Promise<ChatResult> {
    if (isClaudeModel(req.model)) return claudeChat(req);
    const res = await fetch(this.url('/api/chat'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: req.model,
        messages: req.messages,
        tools: req.tools && req.tools.length > 0 ? req.tools : undefined,
        think: req.think,
        keep_alive: req.keepAlive,
        stream: true,
        options: { num_ctx: req.numCtx },
      }),
      signal: req.signal,
    });
    if (!res.ok || !res.body) {
      const text = await errorText(res);
      if (isCloudModel(req.model) && (res.status === 401 || res.status === 403 || /unauthori[sz]ed|sign ?in|not signed/i.test(text))) {
        throw new Error(`${req.model} es un modelo de Ollama Cloud y esta PC no ha iniciado sesión: ejecuta "ollama signin".`);
      }
      if (isCloudModel(req.model) && (res.status === 402 || /credit|payment|billing|subscribe/i.test(text))) {
        throw new Error(`Tu cuenta de Ollama Cloud no tiene créditos para ${req.model}: agrégalos o suscríbete en https://ollama.com/plans (o elige un modelo local con /modelo).`);
      }
      if (isCloudModel(req.model) && (res.status === 429 || /quota|limit|concurren/i.test(text))) {
        throw new Error(`Ollama Cloud está limitando las peticiones (${text}). Espera un momento o revisa tu plan en https://ollama.com/plans.`);
      }
      throw new Error(`Ollama: ${text}`);
    }

    const result: ChatResult = { content: '', toolCalls: [], outputTokens: 0, tokensPerSecond: null, promptTokens: null, promptMs: null };
    const handleLine = (line: string) => {
      if (!line.trim()) return;
      const chunk = JSON.parse(line) as StreamChunk;
      if (chunk.error) throw new Error(`Ollama: ${chunk.error}`);
      const message = chunk.message;
      if (message?.thinking) req.onThinking?.(message.thinking);
      if (message?.content) {
        result.content += message.content;
        req.onText?.(message.content);
      }
      if (message?.tool_calls?.length) result.toolCalls.push(...message.tool_calls);
      if (chunk.done) {
        result.outputTokens = chunk.eval_count ?? 0;
        result.promptTokens = chunk.prompt_eval_count ?? null;
        result.promptMs = chunk.prompt_eval_duration ? chunk.prompt_eval_duration / 1e6 : null;
        if (chunk.eval_count && chunk.eval_duration) {
          result.tokensPerSecond = chunk.eval_count / (chunk.eval_duration / 1e9);
        }
      }
    };

    // La respuesta llega como JSON delimitado por saltos de línea (un objeto por línea).
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          handleLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
        }
      }
      handleLine(buffer + decoder.decode());
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
    return result;
  }
}

/** Acepta "qwen3" como "qwen3:latest". */
/** Modelos de Ollama Cloud ("glm-5.3:cloud", "qwen3-coder:480b-cloud"): corren en los servidores de Ollama, no en tu GPU. */
export function isCloudModel(name: string): boolean {
  return /(?::|-)cloud$/i.test(name);
}

export function resolveModel(name: string, installed: string[]): string | undefined {
  if (isClaudeModel(name)) return name;
  if (installed.includes(name)) return name;
  if (isCloudModel(name)) return name; // no se descargan: Ollama los consulta en la nube
  if (!name.includes(':') && installed.includes(`${name}:latest`)) return `${name}:latest`;
  return undefined;
}

const CAPABILITY_NAMES: Record<string, string> = {
  tools: 'herramientas',
  thinking: 'razonamiento',
  vision: 'visión',
  embedding: 'embeddings',
};

/** Para qué conviene cada modelo (medido en una RTX 3060 Ti de 8 GB con 32 GB de RAM). */
/** Para qué sirve cada modelo y en qué tareas rinde bien (según las pruebas hechas con Astra). */
export interface ModelGuide {
  /** Qué es, en pocas palabras. */
  what: string;
  /** Tareas donde funciona muy bien. */
  good: string;
  /** Dónde falla o conviene otro modelo. */
  avoid?: string;
}

const MODEL_GUIDES: Array<[RegExp, ModelGuide]> = [
  [/^claude-haiku/, { what: 'Claude (API) · rápido y muy barato (~$0.01 por tarea)', good: 'el día a día: arreglar bugs, leer proyectos, GitHub, páginas web completas', avoid: 'diseños finos: revisa detalles (dejó un botón sin texto)' }],
  [/^claude-sonnet/, { what: 'Claude (API) · muy capaz (~$0.05–0.10 por tarea)', good: 'tareas largas o delicadas, refactors grandes, diseño que debe quedar bien a la primera' }],
  [/^claude-opus/, { what: 'Claude (API) · el más capaz y el más caro', good: 'lo más difícil: arquitectura, bugs que nadie encuentra, planes grandes', avoid: 'tareas simples: gasta de más' }],
  [/^glm-/, { what: 'Ollama Cloud · rápido y fiable', good: 'todo terreno: código, GitHub, páginas web (pasó las 3 pruebas, la más rápida)' }],
  [/^kimi-/, { what: 'Ollama Cloud · lento pero muy cuidadoso', good: 'diseño y páginas web: hizo el mejor rediseño', avoid: 'cuando tienes prisa (tardó 9 min en el MVP)' }],
  [/^deepseek-v/, { what: 'Ollama Cloud · preciso', good: 'código y análisis; usó todas las imágenes reales en el rediseño' }],
  [/^qwen3-coder/, { what: 'local · el mejor local para código (~39 tok/s)', good: 'arreglar bugs y editar archivos sin internet ni costo', avoid: 'datos externos (GitHub) y diseño: inventa' }],
  [/^qwen3-vl/, { what: 'local · ve imágenes (~24 tok/s)', good: 'leer capturas, revisar cómo se ve una página en el navegador', avoid: 'editar mucho código' }],
  [/^qwen3:/, { what: 'local · rápido y cabe entero en la GPU (~50–65 tok/s)', good: 'preguntas rápidas, cambios pequeños, explicar código', avoid: 'proyectos grandes o tareas de muchos pasos' }],
  [/^gpt-oss:120b/, { what: 'local · grande y lento en esta PC (no cabe en la GPU)', good: 'razonar un plan con calma', avoid: 'trabajo con herramientas: muy lento' }],
  [/^gpt-oss/, { what: 'local · razona por niveles', good: 'planear y analizar antes de programar' }],
  [/^gemma3/, { what: 'local · pequeño, ve imágenes', good: 'describir capturas y respuestas cortas', avoid: 'usar herramientas' }],
  [/^moondream/, { what: 'local · visión muy pequeño', good: 'describir una imagen', avoid: 'todo lo demás: no usa herramientas' }],
  [/embed/, { what: 'solo embeddings', good: 'búsqueda semántica (no conversa)', avoid: 'chatear: no sirve' }],
  [/^deepseek-r1/, { what: 'local · razona mucho', good: 'preguntas de lógica o matemáticas', avoid: 'usar herramientas: no las maneja bien' }],
  [/^qwen2\.5|^qwen:|^mistral/, { what: 'local · generación anterior', good: 'conversar', avoid: 'Astra: hay modelos más nuevos que usan mejor las herramientas' }],
];

export function modelGuide(name: string): ModelGuide | undefined {
  const n = name.toLowerCase();
  const found = MODEL_GUIDES.find(([re]) => re.test(n));
  if (found) return found[1];
  if (isCloudModel(n)) return { what: 'Ollama Cloud · modelo grande, se cobra por uso', good: 'tareas que no caben en la GPU' };
  return undefined;
}

/** Una línea (para listas compactas como el selector de VS Code). */
export function modelNote(name: string): string {
  const g = modelGuide(name);
  return g ? `${g.what} — ideal para ${g.good}` : '';
}

export function describeCapabilities(capabilities: string[]): string {
  const names = capabilities.map((cap) => CAPABILITY_NAMES[cap]).filter(Boolean);
  return names.length > 0 ? `(${names.join(', ')})` : '(solo texto)';
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    return (JSON.parse(text) as { error?: string }).error ?? text;
  } catch {
    return text || `HTTP ${res.status}`;
  }
}
