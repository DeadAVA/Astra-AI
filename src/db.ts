import { DatabaseSync } from 'node:sqlite';
import type { ChatMessage } from './ollama.js';

export interface Memory {
  id: number;
  content: string;
  /** null = memoria global del usuario. */
  project: string | null;
  source: 'usuario' | 'asistente';
  createdAt: string;
}

export interface ConversationSummary {
  id: number;
  title: string;
  model: string;
  updatedAt: string;
  /** Número de mensajes escritos por el usuario. */
  turns: number;
}

/** Historial de conversaciones y memorias, guardados en SQLite (~/.astra/astra.db). */
export class Store {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    // WAL + busy_timeout permiten usar Astra en dos terminales a la vez.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    this.migrate();
  }

  private migrate(): void {
    const { user_version } = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (user_version < 1) {
      this.db.exec(`
        BEGIN;
        CREATE TABLE conversations (
          id         INTEGER PRIMARY KEY,
          user       TEXT NOT NULL,
          project    TEXT NOT NULL,
          title      TEXT NOT NULL DEFAULT '',
          model      TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX idx_conversations ON conversations (user, project, updated_at);

        CREATE TABLE messages (
          id              INTEGER PRIMARY KEY,
          conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
          role            TEXT NOT NULL,
          content         TEXT NOT NULL,
          tool_calls      TEXT,
          tool_name       TEXT,
          created_at      TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX idx_messages ON messages (conversation_id, id);

        CREATE TABLE memories (
          id         INTEGER PRIMARY KEY,
          user       TEXT NOT NULL,
          project    TEXT,
          content    TEXT NOT NULL,
          source     TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX idx_memories ON memories (user, project);

        PRAGMA user_version = 1;
        COMMIT;
      `);
    }
    if (user_version < 2) {
      // Usuarios del servidor: solo se guarda el hash de la clave, nunca la clave.
      this.db.exec(`
        BEGIN;
        CREATE TABLE users (
          name       TEXT PRIMARY KEY,
          key_hash   TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        PRAGMA user_version = 2;
        COMMIT;
      `);
    }
    if (user_version < 3) {
      // Resumen automático: los mensajes anteriores a summary_upto ya están resumidos en "summary".
      this.db.exec(`
        BEGIN;
        ALTER TABLE conversations ADD COLUMN summary TEXT;
        ALTER TABLE conversations ADD COLUMN summary_upto INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version = 3;
        COMMIT;
      `);
    }
  }

  summary(conversationId: number): { text: string; upto: number } | undefined {
    const row = this.db.prepare('SELECT summary, summary_upto FROM conversations WHERE id = ?').get(conversationId) as
      | { summary: string | null; summary_upto: number }
      | undefined;
    return row?.summary ? { text: row.summary, upto: row.summary_upto } : undefined;
  }

  setSummary(conversationId: number, text: string, upto: number): void {
    this.db.prepare('UPDATE conversations SET summary = ?, summary_upto = ? WHERE id = ?').run(text, upto, conversationId);
  }

  // ── Usuarios del servidor ───────────────────────────────────────

  /** false si ya existe un usuario con ese nombre. */
  addUser(name: string, keyHash: string): boolean {
    if (this.db.prepare('SELECT 1 FROM users WHERE name = ?').get(name)) return false;
    this.db.prepare('INSERT INTO users (name, key_hash) VALUES (?, ?)').run(name, keyHash);
    return true;
  }

  userByKeyHash(keyHash: string): string | undefined {
    return (this.db.prepare('SELECT name FROM users WHERE key_hash = ?').get(keyHash) as { name: string } | undefined)?.name;
  }

  users(): { name: string; createdAt: string }[] {
    return this.db.prepare('SELECT name, created_at AS createdAt FROM users ORDER BY name').all() as unknown as {
      name: string;
      createdAt: string;
    }[];
  }

  deleteUser(name: string): boolean {
    return Number(this.db.prepare('DELETE FROM users WHERE name = ?').run(name).changes) > 0;
  }

  // ── Conversaciones ──────────────────────────────────────────────

  createConversation(user: string, project: string, model: string, title: string): number {
    const result = this.db
      .prepare('INSERT INTO conversations (user, project, model, title) VALUES (?, ?, ?, ?)')
      .run(user, project, model, title);
    return Number(result.lastInsertRowid);
  }

  addMessage(conversationId: number, message: ChatMessage): void {
    this.db
      .prepare('INSERT INTO messages (conversation_id, role, content, tool_calls, tool_name) VALUES (?, ?, ?, ?, ?)')
      .run(
        conversationId,
        message.role,
        message.content,
        message.tool_calls ? JSON.stringify(message.tool_calls) : null,
        message.tool_name ?? null,
      );
    this.db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(conversationId);
  }

  messages(conversationId: number): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT role, content, tool_calls, tool_name FROM messages WHERE conversation_id = ? ORDER BY id')
      .all(conversationId) as unknown as {
      role: ChatMessage['role'];
      content: string;
      tool_calls: string | null;
      tool_name: string | null;
    }[];
    return rows.map((row) => {
      const message: ChatMessage = { role: row.role, content: row.content };
      if (row.tool_calls) message.tool_calls = JSON.parse(row.tool_calls);
      if (row.tool_name) message.tool_name = row.tool_name;
      return message;
    });
  }

  conversation(id: number, user: string): { id: number; title: string; project: string } | undefined {
    return this.db.prepare('SELECT id, title, project FROM conversations WHERE id = ? AND user = ?').get(id, user) as
      | { id: number; title: string; project: string }
      | undefined;
  }

  conversations(user: string, project: string, limit = 20): ConversationSummary[] {
    return this.db
      .prepare(
        `SELECT c.id, c.title, c.model, c.updated_at AS updatedAt,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user') AS turns
           FROM conversations c
          WHERE c.user = ? AND c.project = ?
          ORDER BY c.updated_at DESC, c.id DESC
          LIMIT ?`,
      )
      .all(user, project, limit) as unknown as ConversationSummary[];
  }

  lastConversationId(user: string, project: string): number | undefined {
    const row = this.db
      .prepare('SELECT id FROM conversations WHERE user = ? AND project = ? ORDER BY updated_at DESC, id DESC LIMIT 1')
      .get(user, project) as { id: number } | undefined;
    return row?.id;
  }

  // ── Memorias ────────────────────────────────────────────────────

  addMemory(user: string, project: string | null, content: string, source: Memory['source']): number {
    const result = this.db
      .prepare('INSERT INTO memories (user, project, content, source) VALUES (?, ?, ?, ?)')
      .run(user, project, content, source);
    return Number(result.lastInsertRowid);
  }

  /** Memorias globales del usuario y las del proyecto indicado. */
  memories(user: string, project: string): Memory[] {
    return this.db
      .prepare(
        `SELECT id, content, project, source, created_at AS createdAt
           FROM memories
          WHERE user = ? AND (project IS NULL OR project = ?)
          ORDER BY project IS NOT NULL, id`,
      )
      .all(user, project) as unknown as Memory[];
  }

  deleteMemory(user: string, id: number): boolean {
    return Number(this.db.prepare('DELETE FROM memories WHERE id = ? AND user = ?').run(id, user).changes) > 0;
  }

  close(): void {
    this.db.close();
  }
}
