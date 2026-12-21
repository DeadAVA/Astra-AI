import type { Agent, Turn } from './agent.js';
import type { ConversationSummary, Memory, Store } from './db.js';
import type { Effort } from './effort.js';
import type { Skill } from './skills.js';
import { type OllamaClient, resolveModel } from './ollama.js';

export interface BackendInfo {
  model: string;
  capabilities: string[];
  effort: Effort;
  think: boolean;
  numCtx: number;
  conversationId: number | null;
  messageCount: number;
  user: string;
}

export interface ModelInfo {
  name: string;
  size: number;
  capabilities: string[];
}

/**
 * Todo lo que la terminal (y luego la extensión) puede pedirle a Astra.
 * LocalBackend lo hace en esta PC; RemoteBackend se lo pide al servidor.
 */
export interface Backend {
  info(): BackendInfo;
  /** images: capturas pegadas por el usuario (base64), para modelos con visión. */
  send(text: string, signal: AbortSignal, images?: string[]): Promise<void>;
  reset(): Promise<void>;
  load(id: number): Promise<boolean>;
  recentTurns(limit: number): Promise<Turn[]>;
  /** false si el modelo no está instalado. */
  setModel(name: string): Promise<boolean>;
  setEffort(effort: Effort): Promise<void>;
  setThink(on: boolean): Promise<void>;
  models(): Promise<ModelInfo[]>;
  conversations(): Promise<ConversationSummary[]>;
  lastConversationId(): Promise<number | undefined>;
  memories(): Promise<Memory[]>;
  addMemory(content: string, global: boolean): Promise<number>;
  deleteMemory(id: number): Promise<boolean>;
  skills(): Promise<Skill[]>;
}

export class LocalBackend implements Backend {
  constructor(
    private agent: Agent,
    private store: Store,
    private ollama: OllamaClient,
    private user: string,
    private projectKey: () => string,
    /** Modelos de Ollama Cloud que se ofrecen aunque no estén descargados. */
    private cloudModels: string[] = [],
  ) {}

  info(): BackendInfo {
    const a = this.agent;
    return {
      model: a.model,
      capabilities: a.capabilityList,
      effort: a.effort,
      think: a.think,
      numCtx: a.numCtx,
      conversationId: a.conversationId,
      messageCount: a.messageCount,
      user: this.user,
    };
  }

  send(text: string, signal: AbortSignal, images: string[] = []): Promise<void> {
    return this.agent.send(text, signal, images);
  }

  async reset(): Promise<void> {
    this.agent.reset();
  }

  async load(id: number): Promise<boolean> {
    return this.agent.load(id);
  }

  async recentTurns(limit: number): Promise<Turn[]> {
    return this.agent.recentTurns(limit);
  }

  async setModel(name: string): Promise<boolean> {
    const model = resolveModel(name, (await this.ollama.models()).map((m) => m.name));
    if (!model) return false;
    await this.agent.setModel(model);
    return true;
  }

  async setEffort(effort: Effort): Promise<void> {
    this.agent.effort = effort;
  }

  async setThink(on: boolean): Promise<void> {
    this.agent.think = on;
  }

  async models(): Promise<ModelInfo[]> {
    const models = await this.ollama.models();
    for (const name of this.cloudModels) if (!models.some((m) => m.name === name)) models.push({ name, size: 0 });
    const caps = await Promise.all(models.map((m) => this.ollama.capabilities(m.name).catch(() => [] as string[])));
    return models.map((m, i) => ({ name: m.name, size: m.size, capabilities: caps[i] }));
  }

  async conversations(): Promise<ConversationSummary[]> {
    return this.store.conversations(this.user, this.projectKey(), 20);
  }

  async lastConversationId(): Promise<number | undefined> {
    return this.store.lastConversationId(this.user, this.projectKey());
  }

  async memories(): Promise<Memory[]> {
    return this.store.memories(this.user, this.projectKey());
  }

  async addMemory(content: string, global: boolean): Promise<number> {
    return this.store.addMemory(this.user, global ? null : this.projectKey(), content, 'usuario');
  }

  async deleteMemory(id: number): Promise<boolean> {
    return this.store.deleteMemory(this.user, id);
  }

  async skills(): Promise<Skill[]> {
    return this.agent.skills();
  }
}
