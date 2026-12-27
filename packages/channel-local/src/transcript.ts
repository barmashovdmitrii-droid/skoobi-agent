import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

import type Database from 'better-sqlite3';

export interface LocalChatFile {
  name: string;
  size: number;
}

export interface LocalChatMessage {
  /** Order of the conversation; the cursor clients page and wait with. */
  seq: number;
  id: string;
  role: 'owner' | 'assistant';
  text: string;
  created_at: string;
  file?: LocalChatFile;
}

interface Row {
  seq: number;
  id: string;
  role: 'owner' | 'assistant';
  text: string;
  created_at: string;
  file_name: string | null;
  file_size: number | null;
}

function toMessage(row: Row): LocalChatMessage {
  return {
    seq: row.seq,
    id: row.id,
    role: row.role,
    text: row.text,
    created_at: row.created_at,
    ...(row.file_name === null
      ? {}
      : { file: { name: row.file_name, size: row.file_size ?? 0 } }),
  };
}

/**
 * What the person sees in the chat. A messenger keeps this on its servers;
 * here the instance database does. It is separate from the engine's `messages`
 * table, which holds what the model may read, misses some host notices and
 * is pruned on its own schedule.
 */
export class LocalChatTranscript {
  constructor(
    private readonly db: Database.Database,
    private readonly filesDir: string,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_chat_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('owner', 'assistant')),
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        file_name TEXT,
        file_size INTEGER
      )
    `);
  }

  /**
   * Accept one message from the owner. `deliver` hands it to the engine in the
   * same transaction, so a message is either in both places or in neither, and
   * a client may safely repeat a request whose answer it never saw.
   */
  acceptOwnerMessage(
    id: string,
    text: string,
    deliver: (createdAt: string) => void,
  ): { outcome: 'accepted' | 'duplicate' | 'conflict'; seq: number } {
    return this.db
      .transaction(() => {
        const existing = this.db
          .prepare('SELECT seq, role, text FROM local_chat_messages WHERE id = ?')
          .get(id) as Pick<Row, 'seq' | 'role' | 'text'> | undefined;
        if (existing) {
          const same = existing.role === 'owner' && existing.text === text;
          return {
            outcome: same ? ('duplicate' as const) : ('conflict' as const),
            seq: existing.seq,
          };
        }
        const createdAt = new Date().toISOString();
        const seq = this.insert({ id, role: 'owner', text, createdAt });
        deliver(createdAt);
        return { outcome: 'accepted' as const, seq };
      })
      .immediate();
  }

  addAssistantMessage(text: string): void {
    this.insert({
      id: randomUUID(),
      role: 'assistant',
      text,
      createdAt: new Date().toISOString(),
    });
  }

  /** Copies the file: the router deletes its own copy right after the send. */
  addAssistantFile(sourcePath: string, caption = ''): void {
    fs.mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const target = this.filePath(id);
    fs.copyFileSync(sourcePath, target, fs.constants.COPYFILE_EXCL);
    try {
      fs.chmodSync(target, 0o600);
      this.insert({
        id,
        role: 'assistant',
        text: caption,
        createdAt: new Date().toISOString(),
        file: {
          name: path.basename(sourcePath),
          size: fs.statSync(target).size,
        },
      });
    } catch (err) {
      fs.rmSync(target, { force: true });
      throw err;
    }
  }

  /** The file of a stored message; the path never comes from the client. */
  file(id: string): (LocalChatFile & { path: string }) | undefined {
    const row = this.db
      .prepare(
        'SELECT id, file_name, file_size FROM local_chat_messages WHERE id = ? AND file_name IS NOT NULL',
      )
      .get(id) as { id: string; file_name: string; file_size: number } | undefined;
    if (!row) return undefined;
    return {
      name: row.file_name,
      size: row.file_size,
      path: this.filePath(row.id),
    };
  }

  /** Oldest first, everything after `seq`. */
  after(seq: number, limit: number): LocalChatMessage[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM local_chat_messages WHERE seq > ? ORDER BY seq LIMIT ?',
        )
        .all(seq, limit) as Row[]
    ).map(toMessage);
  }

  /** Oldest first, the last `limit` messages before `seq` (or the newest). */
  before(seq: number | undefined, limit: number): LocalChatMessage[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM local_chat_messages WHERE seq < ? ORDER BY seq DESC LIMIT ?',
        )
        .all(seq ?? Number.MAX_SAFE_INTEGER, limit) as Row[]
    )
      .reverse()
      .map(toMessage);
  }

  private filePath(id: string): string {
    return path.join(this.filesDir, id);
  }

  private insert(message: {
    id: string;
    role: Row['role'];
    text: string;
    createdAt: string;
    file?: LocalChatFile;
  }): number {
    const result = this.db
      .prepare(
        `INSERT INTO local_chat_messages (id, role, text, created_at, file_name, file_size)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.role,
        message.text,
        message.createdAt,
        message.file?.name ?? null,
        message.file?.size ?? null,
      );
    return Number(result.lastInsertRowid);
  }
}
