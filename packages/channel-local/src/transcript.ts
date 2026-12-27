import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

import type { ChannelTurnError } from '@skoobi/shared/channel-types';
import type Database from 'better-sqlite3';

export interface LocalChatFile {
  name: string;
  size: number;
}

/** `queued` with an error: the engine keeps the question and tries again. */
export type LocalChatTurnState = 'queued' | 'running' | 'done' | 'failed';
export type LocalChatTurnError = ChannelTurnError | 'stopped';

export interface LocalChatTurn {
  id: string;
  state: LocalChatTurnState;
  error?: LocalChatTurnError;
}

export interface LocalChatMessage {
  /** Order of the conversation; the cursor clients page and wait with. */
  seq: number;
  id: string;
  role: 'owner' | 'assistant';
  text: string;
  created_at: string;
  /** Questions only: what became of them. */
  state?: LocalChatTurnState;
  error?: LocalChatTurnError;
  /** Answers only: the question they came with. */
  reply_to?: string;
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
  state: LocalChatTurnState | null;
  error: LocalChatTurnError | null;
  reply_to: string | null;
}

const UNFINISHED = "state IN ('queued', 'running')";
/** Finished questions reported next to the unfinished ones. */
const RECENT_TURNS = 20;

function toMessage(row: Row): LocalChatMessage {
  return {
    seq: row.seq,
    id: row.id,
    role: row.role,
    text: row.text,
    created_at: row.created_at,
    ...(row.state === null ? {} : { state: row.state }),
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.reply_to === null ? {} : { reply_to: row.reply_to }),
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
        file_size INTEGER,
        state TEXT CHECK (state IN ('queued', 'running', 'done', 'failed')),
        error TEXT,
        reply_to TEXT,
        -- 1 once the engine has the question; it gets them one at a time.
        handed_over INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS local_chat_unfinished
        ON local_chat_messages (seq) WHERE state IN ('queued', 'running');
    `);
  }

  /**
   * Store one message from the owner. `deliver` runs in the same transaction,
   * so a message is never half accepted, and a client may safely repeat a
   * request whose answer it never saw.
   */
  acceptOwnerMessage(
    id: string,
    text: string,
    deliver: () => void,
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
        const seq = this.insert({ id, role: 'owner', text, state: 'queued' });
        deliver();
        return { outcome: 'accepted' as const, seq };
      })
      .immediate();
  }

  /** The question the engine has now. */
  openTurn(): LocalChatMessage | undefined {
    return this.firstUnfinished(1);
  }

  /** Give the engine a question: the named one, or the oldest that waits. */
  handOver(deliver: (question: LocalChatMessage) => void, id?: string): void {
    this.db
      .transaction(() => {
        const question =
          id === undefined ? this.firstUnfinished(0) : this.question(id);
        if (!question) return;
        this.db
          .prepare('UPDATE local_chat_messages SET handed_over = 1 WHERE id = ?')
          .run(question.id);
        deliver(question);
      })
      .immediate();
  }

  question(id: string): LocalChatMessage | undefined {
    const row = this.db
      .prepare("SELECT * FROM local_chat_messages WHERE id = ? AND role = 'owner'")
      .get(id) as Row | undefined;
    return row && toMessage(row);
  }

  setTurn(id: string, state: LocalChatTurnState, error?: LocalChatTurnError): void {
    this.db
      .prepare('UPDATE local_chat_messages SET state = ?, error = ? WHERE id = ?')
      .run(state, error ?? null, id);
  }

  /** Questions the engine has not seen are dropped by a «стоп». */
  stopWaitingTurns(): void {
    this.db
      .prepare(
        `UPDATE local_chat_messages SET state = 'failed', error = 'stopped'
         WHERE ${UNFINISHED} AND handed_over = 0`,
      )
      .run();
  }

  /** Everything unfinished and the latest finished questions, oldest first. */
  recentTurns(): LocalChatTurn[] {
    return this.db
      .prepare(
        `SELECT id, state, error FROM local_chat_messages
         WHERE ${UNFINISHED} OR seq IN (
           SELECT seq FROM local_chat_messages WHERE state IS NOT NULL
           ORDER BY seq DESC LIMIT ${RECENT_TURNS}
         )
         ORDER BY seq`,
      )
      .all()
      .map((row) => {
        const { id, state, error } = row as LocalChatTurn & { error: Row['error'] };
        return { id, state, ...(error === null ? {} : { error }) };
      });
  }

  addAssistantMessage(text: string, replyTo?: string): void {
    this.insert({ id: randomUUID(), role: 'assistant', text, replyTo });
  }

  /** Copies the file: the router deletes its own copy right after the send. */
  addAssistantFile(sourcePath: string, caption = '', replyTo?: string): void {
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
        replyTo,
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

  private firstUnfinished(handedOver: 0 | 1): LocalChatMessage | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM local_chat_messages
         WHERE ${UNFINISHED} AND handed_over = ? ORDER BY seq LIMIT 1`,
      )
      .get(handedOver) as Row | undefined;
    return row && toMessage(row);
  }

  private insert(message: {
    id: string;
    role: Row['role'];
    text: string;
    state?: LocalChatTurnState;
    replyTo?: string;
    file?: LocalChatFile;
  }): number {
    const result = this.db
      .prepare(
        `INSERT INTO local_chat_messages
           (id, role, text, created_at, file_name, file_size, state, reply_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.role,
        message.text,
        new Date().toISOString(),
        message.file?.name ?? null,
        message.file?.size ?? null,
        message.state ?? null,
        message.replyTo ?? null,
      );
    return Number(result.lastInsertRowid);
  }
}
