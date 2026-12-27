import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

import type { ChannelTurnError } from '@skoobi/shared/channel-types';
import type Database from 'better-sqlite3';

export interface LocalChatFile {
  id: string;
  name: string;
  size: number;
}

/** A stored file as the engine sees it. */
export interface StoredChatFile extends LocalChatFile {
  path: string;
  /** Extension of a picture the model can look at, by content. */
  image: string | null;
  /** What was read from a document, or why nothing was. */
  preview: string | null;
  previewStatus: string | null;
}

export interface NewChatFile extends Omit<StoredChatFile, 'path'> {
  sha256: string | null;
}

export interface ImportedMessage {
  id: string;
  role: 'owner' | 'assistant';
  text: string;
  created_at: string;
  reply_to?: string;
  files: string[];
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
  /** An answer: its question. A question: the message the owner quotes. */
  reply_to?: string;
  files?: LocalChatFile[];
}

interface Row {
  seq: number;
  id: string;
  role: 'owner' | 'assistant';
  text: string;
  created_at: string;
  state: LocalChatTurnState | null;
  error: LocalChatTurnError | null;
  reply_to: string | null;
}

interface FileRow {
  id: string;
  name: string;
  size: number;
  image: string | null;
  preview: string | null;
  preview_status: string | null;
}

export interface OwnerMessage {
  id: string;
  text: string;
  files: string[];
  replyTo?: string;
}

export interface AcceptResult {
  outcome: 'accepted' | 'duplicate' | 'conflict' | 'unknown_file' | 'unknown_reply';
  /** 0 for a message that was not stored. */
  seq: number;
}

export type UploadOutcome = 'accepted' | 'duplicate' | 'conflict' | 'history_changed';

export const PARTIAL_UPLOAD_PREFIX = 'part-';

const UNFINISHED = "state IN ('queued', 'running')";
/** Finished questions reported next to the unfinished ones. */
const RECENT_TURNS = 20;
/** Own messages are numbered from here, so imported ones fit in before them. */
const FIRST_OWN_SEQ = 1_000_000_000;
/** An upload no message came for. */
const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;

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
        state TEXT CHECK (state IN ('queued', 'running', 'done', 'failed')),
        error TEXT,
        reply_to TEXT,
        -- 1 once the engine has the question; it gets them one at a time.
        handed_over INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS local_chat_unfinished
        ON local_chat_messages (seq) WHERE state IN ('queued', 'running');
      INSERT INTO sqlite_sequence (name, seq)
        SELECT 'local_chat_messages', ${FIRST_OWN_SEQ}
        WHERE NOT EXISTS (
          SELECT 1 FROM sqlite_sequence WHERE name = 'local_chat_messages'
        );
      CREATE TABLE IF NOT EXISTS local_chat_history (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO local_chat_history (id, revision) VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS local_chat_files (
        id TEXT PRIMARY KEY,
        -- NULL until the message it was uploaded for arrives.
        message_id TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        -- Tells a repeated upload from another file; NULL for agent files.
        sha256 TEXT,
        image TEXT,
        preview TEXT,
        preview_status TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS local_chat_files_message
        ON local_chat_files (message_id, position);
    `);
  }

  /**
   * Store one message from the owner. `deliver` runs in the same transaction,
   * so a message is never half accepted, and a client may safely repeat a
   * request whose answer it never saw.
   */
  acceptOwnerMessage(
    { id, text, files, replyTo }: OwnerMessage,
    deliver: () => void,
  ): AcceptResult {
    return this.db
      .transaction(() => {
        const existing = this.db
          .prepare('SELECT * FROM local_chat_messages WHERE id = ?')
          .get(id) as Row | undefined;
        if (existing) {
          const same =
            existing.role === 'owner' &&
            existing.text === text &&
            existing.reply_to === (replyTo ?? null) &&
            this.filesOf(id).map((file) => file.id).join() === files.join();
          return {
            outcome: same ? ('duplicate' as const) : ('conflict' as const),
            seq: existing.seq,
          };
        }
        if (replyTo !== undefined && !this.message(replyTo)) {
          return { outcome: 'unknown_reply' as const, seq: 0 };
        }
        if (!files.every((file) => this.isUnused(file))) {
          return { outcome: 'unknown_file' as const, seq: 0 };
        }
        const seq = this.insert({ id, role: 'owner', text, state: 'queued', replyTo });
        this.attach(id, files);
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
    const message = this.message(id);
    return message?.role === 'owner' ? message : undefined;
  }

  message(id: string): LocalChatMessage | undefined {
    const row = this.db
      .prepare('SELECT * FROM local_chat_messages WHERE id = ?')
      .get(id) as Row | undefined;
    return row && this.toMessage(row);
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
    const id = randomUUID();
    const target = path.join(this.preparedFilesDir(), id);
    fs.copyFileSync(sourcePath, target, fs.constants.COPYFILE_EXCL);
    try {
      fs.chmodSync(target, 0o600);
      const { size } = fs.statSync(target);
      this.db
        .transaction(() => {
          this.insert({ id, role: 'assistant', text: caption, replyTo });
          this.insertFile({
            id,
            name: path.basename(sourcePath),
            size,
            sha256: null,
            image: null,
            preview: null,
            previewStatus: null,
          });
          this.attach(id, [id]);
        })
        .immediate();
    } catch (err) {
      fs.rmSync(target, { force: true });
      throw err;
    }
  }

  /** The directory of stored files, created if needed. */
  preparedFilesDir(): string {
    fs.mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    return this.filesDir;
  }

  /** Takes over the received file, or leaves it for the caller to delete. */
  addUpload(file: NewChatFile, receivedPath: string, revision: number): UploadOutcome {
    this.dropAbandonedUploads();
    return this.db
      .transaction(() => {
        // The chat may have been cleared while receiving or previewing the file.
        if (revision !== this.historyRevision()) return 'history_changed' as const;
        const existing = this.db
          .prepare('SELECT name, sha256 FROM local_chat_files WHERE id = ?')
          .get(file.id) as { name: string; sha256: string | null } | undefined;
        if (existing) {
          return existing.sha256 === file.sha256 && existing.name === file.name
            ? ('duplicate' as const)
            : ('conflict' as const);
        }
        this.insertFile(file);
        fs.renameSync(receivedPath, path.join(this.preparedFilesDir(), file.id));
        return 'accepted' as const;
      })
      .immediate();
  }

  /** Uploads left behind, and pieces of ones a crash cut off. */
  dropAbandonedUploads(includePartial = false): void {
    const before = new Date(Date.now() - UPLOAD_LIFETIME_MS).toISOString();
    const abandoned = this.db
      .prepare(
        `DELETE FROM local_chat_files
         WHERE message_id IS NULL AND created_at < ? RETURNING id`,
      )
      .pluck()
      .all(before) as string[];
    for (const id of abandoned) fs.rmSync(path.join(this.filesDir, id), { force: true });
    if (!includePartial || !fs.existsSync(this.filesDir)) return;
    for (const name of fs.readdirSync(this.filesDir)) {
      if (name.startsWith(PARTIAL_UPLOAD_PREFIX)) {
        fs.rmSync(path.join(this.filesDir, name), { force: true });
      }
    }
  }

  /** The path never comes from the client. */
  file(id: string): StoredChatFile | undefined {
    const row = this.db
      .prepare('SELECT * FROM local_chat_files WHERE id = ?')
      .get(id) as FileRow | undefined;
    return row && this.toFile(row);
  }

  filesOf(messageId: string): StoredChatFile[] {
    return (
      this.db
        .prepare('SELECT * FROM local_chat_files WHERE message_id = ? ORDER BY position')
        .all(messageId) as FileRow[]
    ).map((row) => this.toFile(row));
  }

  /**
   * Add messages of another app, oldest first, before everything written here.
   * `deliver` gets the ones that are new and runs in the same transaction.
   */
  importMessages(
    messages: readonly ImportedMessage[],
    deliver: (added: ImportedMessage[]) => void,
  ): { outcome: 'accepted'; imported: number } | { outcome: 'unknown_file' } {
    return this.db
      .transaction(() => {
        const added = messages.filter(({ id }) => !this.message(id));
        if (!added.every(({ files }) => files.every((file) => this.isUnused(file)))) {
          return { outcome: 'unknown_file' as const };
        }
        let seq = this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) FROM local_chat_messages WHERE seq <= ?')
          .pluck()
          .get(FIRST_OWN_SEQ) as number;
        for (const message of added) {
          seq += 1;
          this.insert({
            seq,
            id: message.id,
            role: message.role,
            text: message.text,
            createdAt: message.created_at,
            replyTo: message.reply_to,
          });
          this.attach(message.id, message.files);
        }
        deliver(added);
        return { outcome: 'accepted' as const, imported: added.length };
      })
      .immediate();
  }

  hasUnfinished(): boolean {
    return this.firstUnfinished(0) !== undefined || this.openTurn() !== undefined;
  }

  /** A disconnected window must distinguish a clear from an ordinary restart. */
  historyRevision(): number {
    return this.db
      .prepare('SELECT revision FROM local_chat_history WHERE id = 1')
      .pluck()
      .get() as number;
  }

  /** Numbering goes on, so a client's cursor never points into new messages. */
  clear(): void {
    const files = this.db
      .transaction(() => {
        this.db.prepare('DELETE FROM local_chat_messages').run();
        this.db
          .prepare('UPDATE local_chat_history SET revision = revision + 1')
          .run();
        return this.db
          .prepare('DELETE FROM local_chat_files RETURNING id')
          .pluck()
          .all() as string[];
      })
      .immediate();
    for (const id of files) fs.rmSync(path.join(this.filesDir, id), { force: true });
  }

  /** Oldest first, everything after `seq`. */
  after(seq: number, limit: number): LocalChatMessage[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM local_chat_messages WHERE seq > ? ORDER BY seq LIMIT ?',
        )
        .all(seq, limit) as Row[]
    ).map((row) => this.toMessage(row));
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
      .map((row) => this.toMessage(row));
  }

  private toMessage(row: Row): LocalChatMessage {
    const files = this.filesOf(row.id).map(({ id, name, size }) => ({ id, name, size }));
    return {
      seq: row.seq,
      id: row.id,
      role: row.role,
      text: row.text,
      created_at: row.created_at,
      ...(row.state === null ? {} : { state: row.state }),
      ...(row.error === null ? {} : { error: row.error }),
      ...(row.reply_to === null ? {} : { reply_to: row.reply_to }),
      ...(files.length === 0 ? {} : { files }),
    };
  }

  private toFile(row: FileRow): StoredChatFile {
    return {
      id: row.id,
      name: row.name,
      size: row.size,
      path: path.join(this.filesDir, row.id),
      image: row.image,
      preview: row.preview,
      previewStatus: row.preview_status,
    };
  }

  private firstUnfinished(handedOver: 0 | 1): LocalChatMessage | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM local_chat_messages
         WHERE ${UNFINISHED} AND handed_over = ? ORDER BY seq LIMIT 1`,
      )
      .get(handedOver) as Row | undefined;
    return row && this.toMessage(row);
  }

  private isUnused(fileId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM local_chat_files WHERE id = ? AND message_id IS NULL')
        .get(fileId) !== undefined
    );
  }

  private attach(messageId: string, files: readonly string[]): void {
    const update = this.db.prepare(
      'UPDATE local_chat_files SET message_id = ?, position = ? WHERE id = ?',
    );
    files.forEach((file, position) => update.run(messageId, position, file));
  }

  private insertFile(file: NewChatFile): void {
    this.db
      .prepare(
        `INSERT INTO local_chat_files
           (id, name, size, sha256, image, preview, preview_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        file.id,
        file.name,
        file.size,
        file.sha256,
        file.image,
        file.preview,
        file.previewStatus,
        new Date().toISOString(),
      );
  }

  private insert(message: {
    /** The next own number when omitted. */
    seq?: number;
    id: string;
    role: Row['role'];
    text: string;
    createdAt?: string;
    state?: LocalChatTurnState;
    replyTo?: string;
  }): number {
    const result = this.db
      .prepare(
        `INSERT INTO local_chat_messages
           (seq, id, role, text, created_at, state, reply_to)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.seq ?? null,
        message.id,
        message.role,
        message.text,
        message.createdAt ?? new Date().toISOString(),
        message.state ?? null,
        message.replyTo ?? null,
      );
    return Number(result.lastInsertRowid);
  }
}
