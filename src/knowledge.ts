/**
 * Cliente de la base de conocimiento (RAG) del servicio de aprendizaje.
 *
 * Solo está disponible donde corre el agente y existe ASTRA_LEARNING_TOKEN (el servidor
 * Astra instalado con install-learning.sh). El navegador nunca llega aquí.
 */
const UPSTREAM = process.env.ASTRA_LEARNING_URL ?? 'http://127.0.0.1:7861';

export interface KnowledgeResult {
  name: string;
  title: string;
  path: string;
  text: string;
  origin: 'local' | 'user' | 'claude';
  kind: string;
  url: string | null;
  score: number;
}

export function knowledgeAvailable(): boolean {
  return /^[A-Za-z0-9_-]{32,128}$/.test(process.env.ASTRA_LEARNING_TOKEN ?? '');
}

async function call<T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(30_000);
  let response: Response;
  try {
    response = await fetch(UPSTREAM + '/learning/knowledge' + route, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + (process.env.ASTRA_LEARNING_TOKEN ?? ''), 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
  } catch {
    throw new Error('No se pudo conectar con la base de conocimiento (servicio astra-learning).');
  }
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(data.error ?? `La base de conocimiento respondió HTTP ${response.status}.`);
  return data as T;
}

export async function searchKnowledge(query: string, k: number, signal?: AbortSignal): Promise<KnowledgeResult[]> {
  const data = await call<{ results: KnowledgeResult[] }>('/search', { query, k }, signal);
  return data.results;
}

export async function saveKnowledge(title: string, text: string, origin: 'local' | 'claude', signal?: AbortSignal): Promise<string> {
  const data = await call<{ id: string }>('/notes', { title, text, origin }, signal);
  return data.id;
}
