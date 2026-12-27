// The owner's own view of what the agent remembers: list, add, correct and
// delete. It covers both stores the prompt is built from, the structured
// records and the signed notes in the chat's memory files.
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import {
  MAX_MEMORY_FILE_READ_BYTES,
  extractVerifiedMemoryEntries,
} from '@skoobi/memory';
import type Database from 'better-sqlite3';

import { ensureMemoryProvenanceKeyPair } from './memory-provenance.js';
import {
  MemoryStateError,
  mutateMemoryState,
  readMemoryStatePage,
  type MemoryFactType,
  type MemoryStateRecord,
  type MemoryStateScope,
  type MemoryStateSource,
} from './memory-state-store.js';

/** Also the longest quote a record can cite, and the text is its own quote. */
export const MAX_OWNER_MEMORY_CHARS = 2000;

/** A preference goes into every question, a fact into related ones. */
export type OwnerMemoryType = 'fact' | 'preference';

export interface OwnerMemoryItem {
  id: string;
  kind: 'fact' | 'project' | 'note';
  text: string;
  updated_at: string;
  /** Facts only. */
  type?: MemoryFactType;
  /** Title of a project, or of the project a fact belongs to. */
  project?: string;
  /** Projects only. */
  status?: string;
  valid_until?: string;
}

export type OwnerMemoryErrorCode =
  | 'not_found'
  | 'id_already_used'
  | 'not_editable'
  | 'looks_secret'
  | 'memory_full'
  | 'busy';

export class OwnerMemoryError extends Error {
  constructor(readonly code: OwnerMemoryErrorCode) {
    super(`Owner memory: ${code}`);
    this.name = 'OwnerMemoryError';
  }
}

type FactRecord = Extract<MemoryStateRecord, { kind: 'fact' }>;
type RecordRef = { kind: 'fact' | 'project'; projectKey: string | null; key: string };

interface NoteCopy {
  file: string;
  entryId: string;
}

interface Note {
  id: string;
  content: string;
  createdAt: string;
  copies: NoteCopy[];
}

const NOTE_ID = /^note\.[0-9a-f]{32}$/;

function recordId({ kind, projectKey, key }: RecordRef): string {
  return `${kind}.${Buffer.from(JSON.stringify([projectKey, key])).toString('base64url')}`;
}

function noteId(content: string, createdAt: string): string {
  const digest = createHash('sha256').update(`${createdAt}\n${content}`).digest('hex');
  return `note.${digest.slice(0, 32)}`;
}

export class OwnerMemory {
  constructor(
    private readonly options: {
      db: Database.Database;
      scope: MemoryStateScope;
      groupFolder: string;
      groupDir: string;
      /** Holds the key the notes are signed with. */
      dataDir: string;
    },
  ) {}

  /** Newest first. */
  list(): OwnerMemoryItem[] {
    const { projects, facts } = this.records();
    const titles = new Map(projects.map((p) => [p.projectKey, p.card.title]));
    const items: OwnerMemoryItem[] = [
      ...facts.map((fact) => this.factItem(fact, titles)),
      ...projects.map((project) => ({
        id: recordId(project),
        kind: 'project' as const,
        text: project.card.goal,
        updated_at: project.updatedAt,
        project: project.card.title,
        status: project.card.status,
      })),
      ...this.notes().map((note) => ({
        id: note.id,
        kind: 'note' as const,
        text: note.content,
        updated_at: note.createdAt,
      })),
    ];
    return items.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  /** `uuid` comes from the client: a repeated request adds nothing. */
  add(uuid: string, text: string, type: OwnerMemoryType = 'fact'): OwnerMemoryItem {
    return this.addFact(`owner-${uuid}`, text, type);
  }

  edit(id: string, text: string, type?: OwnerMemoryType): OwnerMemoryItem {
    if (NOTE_ID.test(id)) {
      const note = this.note(id);
      // A signed note is history and cannot be reworded, so the correction
      // becomes a fact. It comes first: a failure in between leaves both.
      const fact = this.addFact(id.replace('.', '-'), text, type ?? 'fact');
      this.removeNote(note);
      return fact;
    }
    const record = this.record(id);
    if (record.kind !== 'fact') throw new OwnerMemoryError('not_editable');
    this.mutate(text, { explicitRemember: true }, {
      kind: 'fact_upsert',
      expectedRevision: record.revision,
      projectKey: record.projectKey,
      key: record.key,
      value: text,
      factType: type ?? record.factType,
      validUntil: record.validUntil,
    });
    return this.item(id);
  }

  /** A project takes its facts with it. */
  remove(id: string): void {
    if (NOTE_ID.test(id)) {
      this.removeNote(this.note(id));
      return;
    }
    const record = this.record(id);
    this.mutate('Deleted by the owner in the app', { explicitForget: true }, {
      kind: 'forget',
      expectedRevision: record.revision,
      target: record.kind,
      projectKey: record.projectKey,
      ...(record.kind === 'fact' ? { key: record.key } : {}),
    });
  }

  private addFact(key: string, text: string, type: OwnerMemoryType): OwnerMemoryItem {
    const id = recordId({ kind: 'fact', projectKey: null, key });
    try {
      this.mutate(text, { explicitRemember: true }, {
        kind: 'fact_upsert',
        expectedRevision: 0,
        projectKey: null,
        key,
        value: text,
        factType: type,
      });
    } catch (err) {
      if (!(err instanceof MemoryStateError) || err.code !== 'revision_conflict') throw err;
      const existing = this.records().facts.find((fact) => recordId(fact) === id);
      if (existing?.value !== text || existing.factType !== type) {
        throw new OwnerMemoryError('id_already_used');
      }
    }
    return this.item(id);
  }

  /** The owner acts directly, so the text itself is the quoted source. */
  private mutate(
    quote: string,
    intent: Pick<MemoryStateSource, 'explicitRemember' | 'explicitForget'>,
    operation: DistributiveOmit<Parameters<typeof mutateMemoryState>[2], 'operationId'>,
  ): void {
    const actionId = `app-${randomUUID()}`;
    try {
      mutateMemoryState(
        this.options.db,
        this.options.scope,
        { ...operation, operationId: actionId },
        {
          kind: 'direct_user',
          at: new Date().toISOString(),
          messageId: actionId,
          quote,
          ...intent,
        },
      );
    } catch (err) {
      if (err instanceof MemoryStateError) {
        if (err.code === 'credential_content') throw new OwnerMemoryError('looks_secret');
        if (err.code === 'scope_limit') throw new OwnerMemoryError('memory_full');
      }
      throw err;
    }
  }

  private records(): {
    projects: Array<Extract<MemoryStateRecord, { kind: 'project' }>>;
    facts: FactRecord[];
  } {
    const { db, scope } = this.options;
    // One moment for every page, or a record could be missed or doubled.
    return db.transaction(() => {
      const now = new Date().toISOString();
      const projects = [];
      const facts = [];
      let cursor: string | undefined;
      do {
        const page = readMemoryStatePage(db, scope, { cursor, now });
        projects.push(...page.projects);
        facts.push(...page.facts);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return { projects, facts };
    })();
  }

  private record(id: string): MemoryStateRecord {
    const { projects, facts } = this.records();
    const record = [...facts, ...projects].find((item) => recordId(item) === id);
    if (!record) throw new OwnerMemoryError('not_found');
    return record;
  }

  private item(id: string): OwnerMemoryItem {
    const item = this.list().find((candidate) => candidate.id === id);
    if (!item) throw new OwnerMemoryError('not_found');
    return item;
  }

  private factItem(fact: FactRecord, titles: Map<string, string>): OwnerMemoryItem {
    const project = fact.projectKey === null ? undefined : titles.get(fact.projectKey);
    return {
      id: recordId(fact),
      kind: 'fact',
      text: fact.value,
      updated_at: fact.updatedAt,
      type: fact.factType,
      ...(project === undefined ? {} : { project }),
      ...(fact.validUntil === null ? {} : { valid_until: fact.validUntil }),
    };
  }

  private note(id: string): Note {
    const note = this.notes().find((candidate) => candidate.id === id);
    if (!note) throw new OwnerMemoryError('not_found');
    return note;
  }

  private notes(): Note[] {
    const root = path.join(this.options.groupDir, 'memory');
    const files = noteFiles(root);
    if (files.length === 0) return [];
    const { publicKeyPem } = ensureMemoryProvenanceKeyPair(this.options.dataDir);
    const notes = new Map<string, Note>();
    for (const file of files) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      const entries = extractVerifiedMemoryEntries(
        readNoteFile(file).text,
        publicKeyPem,
        `group:${this.options.groupFolder}:memory/${rel}`,
      );
      for (const { payload } of entries) {
        const { created_at: created } = payload.metadata;
        const createdAt = typeof created === 'string' ? created : payload.stamp;
        const id = noteId(payload.content, createdAt);
        const note = notes.get(id) ?? { id, content: payload.content, createdAt, copies: [] };
        note.copies.push({ file, entryId: payload.entry_id });
        notes.set(id, note);
      }
    }
    return [...notes.values()];
  }

  private removeNote(note: Note): void {
    for (const { file, entryId } of note.copies) removeNoteLine(file, entryId);
    // Summaries drawn from the notes would keep the removed words.
    fs.rmSync(path.join(this.options.groupDir, 'memory', 'curated'), {
      recursive: true,
      force: true,
    });
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Markdown files under `root`; the agent writes here, so links are skipped. */
function noteFiles(root: string, depth = 0): string[] {
  if (depth > 5 || !fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) return noteFiles(full, depth + 1);
    return entry.isFile() && entry.name.endsWith('.md') ? [full] : [];
  });
}

function readNoteFile(file: string): { text: string; stat: fs.Stats } {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    // The prompt reads no more than this either.
    if (!stat.isFile() || stat.size > MAX_MEMORY_FILE_READ_BYTES) {
      return { text: '', stat };
    }
    return { text: fs.readFileSync(fd, 'utf8'), stat };
  } finally {
    fs.closeSync(fd);
  }
}

/** A signed note is one line; rewrite the file without it. */
function removeNoteLine(file: string, entryId: string): void {
  const { text, stat } = readNoteFile(file);
  const kept = text.split('\n').filter((line) => signedEntryId(line) !== entryId);
  const temporary = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, kept.join('\n'), { flag: 'wx', mode: stat.mode & 0o777 });
    // The agent may have added a note meanwhile; the owner can try again.
    const latest = fs.lstatSync(file);
    if (
      latest.ino !== stat.ino ||
      latest.size !== stat.size ||
      latest.mtimeMs !== stat.mtimeMs
    ) {
      throw new OwnerMemoryError('busy');
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function signedEntryId(line: string): string | undefined {
  const payload = /<!--\s*skoobi_memory_v2=([A-Za-z0-9_-]+)\./.exec(line)?.[1];
  if (!payload) return undefined;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).entry_id;
  } catch {
    return undefined;
  }
}
