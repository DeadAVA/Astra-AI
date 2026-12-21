import Anthropic from '@anthropic-ai/sdk';
import type { ChatMessage, ChatRequest, ChatResult, ToolCall } from './ollama.js';

/**
 * Adaptador para la API de Claude (Anthropic), con el SDK oficial.
 * La clave se lee de ASTRA_ANTHROPIC_API_KEY (no de ANTHROPIC_API_KEY, para no interferir con Claude Code).
 */

export const CLAUDE_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];

export function isClaudeModel(model: string): boolean {
  return model.startsWith('claude-');
}

export function claudeKey(): string | undefined {
  return process.env.ASTRA_ANTHROPIC_API_KEY?.trim() || undefined;
}

/** Precios oficiales por millón de tokens (USD): entrada, salida, lectura de caché, escritura de caché (5 min). */
const PRICES: Record<string, [number, number, number, number]> = {
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125],
  'claude-sonnet-5-5': [2, 10, 0.1, 2.5],
  'claude-opus-5-5': [4, 20, 0.2, 5],
};

const EFFORT: Record<string, 'low' | 'medium' | 'high' | 'xhigh'> = { bajo: 'low', medio: 'medium', alto: 'high', max: 'xhigh' };

let client: Anthropic | null = null;
function getClient(): Anthropic {
  const apiKey = claudeKey();
  if (!apiKey) {
    throw new Error('Falta la clave de Claude: define la variable de entorno ASTRA_ANTHROPIC_API_KEY en la PC donde corre el modelo (tu servidor) y reinicia Astra.');
  }
  return (client ??= new Anthropic({ apiKey }));
}

export async function claudeChat(req: ChatRequest): Promise<ChatResult> {
  const anthropic = getClient();
  const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const tools = (req.tools ?? []).map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters as Anthropic.Beta.BetaTool.InputSchema,
    eager_input_streaming: true,
  }));
  // Sonnet y Opus 5.5: si el filtro de seguridad rechaza la petición, la API la reintenta con otro modelo.
  const highTier = /sonnet|opus/.test(req.model);
  const params = {
    model: req.model,
    max_tokens: 64000,
    system,
    messages: toAnthropic(req.messages.filter((m) => m.role !== 'system')),
    ...(tools.length > 0 ? { tools } : {}),
    // Razonamiento adaptativo; si el historial cambió (recortes o resúmenes de Astra), la API descarta
    // los bloques de razonamiento afectados en vez de devolver un error.
    thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    output_config: { effort: EFFORT[req.effort ?? 'medio'] ?? 'medium' },
    cache_control: { type: 'ephemeral' },
    betas: ['thinking-binding-controls-2026-08-01', ...(highTier ? ['server-side-fallback-2026-07-01'] : [])],
    ...(highTier ? { fallbacks: 'default' } : {}),
  };

  const started = Date.now();
  let final: Anthropic.Beta.BetaMessage;
  try {
    const stream = anthropic.beta.messages.stream(params as unknown as Anthropic.Beta.MessageCreateParamsStreaming, { signal: req.signal });
    for await (const event of stream) {
      if (event.type !== 'content_block_delta') continue;
      if (event.delta.type === 'text_delta') req.onText?.(event.delta.text);
      else if (event.delta.type === 'thinking_delta') req.onThinking?.(event.delta.thinking);
    }
    final = await stream.finalMessage();
  } catch (err) {
    if (req.signal?.aborted) throw err;
    if (err instanceof Anthropic.AuthenticationError) throw new Error('La clave de Claude no es válida (revisa ASTRA_ANTHROPIC_API_KEY).');
    if (err instanceof Anthropic.PermissionDeniedError) throw new Error(`Tu cuenta de Claude no tiene acceso a ${req.model}.`);
    if (err instanceof Anthropic.RateLimitError) throw new Error('Claude está limitando las peticiones de tu cuenta: espera un momento o revisa tus límites en la consola de Anthropic.');
    if (err instanceof Anthropic.APIError) throw new Error(`Claude: ${err.message}`);
    throw err;
  }

  if (final.stop_reason === 'refusal') {
    const category = (final as { stop_details?: { category?: string | null } }).stop_details?.category;
    throw new Error(`Claude no quiso responder esta petición${category ? ` (filtro: ${category})` : ''}. Reformúlala o usa otro modelo.`);
  }

  let text = '';
  const toolCalls: ToolCall[] = [];
  const raw: unknown[] = [];
  for (const block of final.content) {
    if (block.type === 'text') text += block.text;
    else if (block.type === 'tool_use') {
      const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : {};
      toolCalls.push({ id: block.id, function: { name: block.name, arguments: input } });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      raw.push(block); // se reenvían sin cambios mientras dure el turno
    }
  }
  if (final.stop_reason === 'max_tokens' && toolCalls.length > 0) {
    throw new Error('La respuesta de Claude se cortó a mitad de una herramienta (límite de tokens). Pídele que lo haga por partes.');
  }

  const u = final.usage;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const price = PRICES[final.model] ?? PRICES[req.model];
  const cost = price ? (u.input_tokens * price[0] + u.output_tokens * price[1] + cacheRead * price[2] + cacheWrite * price[3]) / 1e6 : null;
  const seconds = (Date.now() - started) / 1000;
  return {
    content: text,
    toolCalls,
    outputTokens: u.output_tokens,
    tokensPerSecond: seconds > 0 ? u.output_tokens / seconds : null,
    promptTokens: u.input_tokens + cacheRead + cacheWrite,
    promptMs: null,
    cacheReadTokens: cacheRead,
    costUsd: cost,
    raw: raw.length > 0 ? raw : undefined,
  };
}

/**
 * Convierte el historial de Astra al formato de Anthropic:
 * - los resultados de herramientas van en un mensaje de usuario con bloques tool_result (emparejados por id);
 * - los bloques de razonamiento solo se reenvían en el turno actual (quitar los más antiguos está permitido).
 */
export function toAnthropic(list: ChatMessage[]): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  let lastUser = -1;
  list.forEach((m, i) => {
    if (m.role === 'user' && !m.synthetic) lastUser = i;
  });

  let pending: string[] = [];
  let results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
  const closeToolRound = () => {
    for (const id of pending) results.push({ type: 'tool_result', tool_use_id: id, content: '(sin resultado)', is_error: true });
    pending = [];
    if (results.length > 0) out.push({ role: 'user', content: results });
    results = [];
  };

  list.forEach((m, i) => {
    if (m.role === 'tool') {
      const id = pending.shift();
      if (id) results.push({ type: 'tool_result', tool_use_id: id, content: m.content || '(vacío)' });
      else {
        closeToolRound();
        out.push({ role: 'user', content: `Resultado de ${m.tool_name || 'herramienta'}:\n${m.content}` });
      }
      return;
    }
    closeToolRound();

    if (m.role === 'user') {
      const blocks: Anthropic.Beta.BetaContentBlockParam[] = (m.images ?? []).map((data) => ({
        type: 'image',
        source: { type: 'base64', media_type: data.startsWith('/9j/') ? 'image/jpeg' : 'image/png', data },
      }));
      blocks.push({ type: 'text', text: m.content || '(vacío)' });
      out.push({ role: 'user', content: blocks.length === 1 ? m.content || '(vacío)' : blocks });
      return;
    }

    // assistant
    const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
    if (i > lastUser && Array.isArray(m.raw)) blocks.push(...(m.raw as Anthropic.Beta.BetaContentBlockParam[]));
    if (m.content.trim()) blocks.push({ type: 'text', text: m.content });
    (m.tool_calls ?? []).forEach((call, k) => {
      const id = call.id ?? `toolu_astra_${i}_${k}`;
      const args = call.function.arguments;
      const input = typeof args === 'string' ? safeJson(args) : args;
      blocks.push({ type: 'tool_use', id, name: call.function.name, input: input ?? {} });
      pending.push(id);
    });
    if (blocks.length === 0) blocks.push({ type: 'text', text: '(sin respuesta)' });
    out.push({ role: 'assistant', content: blocks });
  });
  closeToolRound();
  return out;
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
