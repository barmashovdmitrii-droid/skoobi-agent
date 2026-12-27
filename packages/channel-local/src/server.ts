import crypto from 'crypto';
import fs from 'fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'http';
import type { AddressInfo } from 'net';
import { pipeline } from 'stream';

import {
  MAX_OWNER_MEMORY_CHARS,
  OwnerMemoryError,
  type OwnerMemory,
  type OwnerMemoryErrorCode,
  type OwnerMemoryType,
} from '@skoobi/core/owner-memory';
import { logger } from '@skoobi/shared/logger';

import { MAX_FILE_BYTES } from './files.js';
import type {
  AcceptResult,
  ImportedMessage,
  LocalChatMessage,
  LocalChatTurn,
  OwnerMessage,
  StoredChatFile,
  UploadOutcome,
} from './transcript.js';
import { WindowAccess, windowFile } from './window.js';

export const MAX_MESSAGE_CHARS = 32_000;
const MAX_BODY_BYTES = 256 * 1024;
export const MAX_MESSAGE_FILES = 10;
const MAX_FILE_NAME_CHARS = 255;
/** Old answers may be longer than what the owner can type here. */
const MAX_IMPORT_CHARS = 100_000;
const MAX_IMPORT_MESSAGES = 200;
const MAX_IMPORT_BODY_BYTES = 8 * 1024 * 1024;
const MAX_PAGE = 200;
const DEFAULT_PAGE = 50;
export const MAX_WAIT_SECONDS = 25;
/** One chat window waits at a time; the rest is room for reconnects. */
const MAX_WAITERS = 16;
const MESSAGE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface LocalChatActivity {
  /** Changes on every update; clients send it back to wait for the next one. */
  version: string;
  /** Changes only when the transcript and its files are cleared. */
  historyRevision: number;
  working: boolean;
  /** What the agent is doing right now, if it said so. */
  progress: string | null;
  /** Unfinished questions and the latest finished ones. */
  turns: LocalChatTurn[];
}

export interface LocalChatImport extends ImportedMessage {
  /** Shown to the owner, never given to the model. */
  private: boolean;
}

const MEMORY_ERROR_STATUS: Record<OwnerMemoryErrorCode, number> = {
  not_found: 404,
  id_already_used: 409,
  not_editable: 409,
  busy: 409,
  looks_secret: 422,
  memory_full: 507,
};

export interface LocalChatBackend {
  assistantName: string;
  accept(message: OwnerMessage): AcceptResult;
  /** Undefined for an unknown question; a finished one stays as it is. */
  stop(id: string): LocalChatTurn | undefined;
  after(seq: number, limit: number): LocalChatMessage[];
  before(seq: number | undefined, limit: number): LocalChatMessage[];
  file(id: string): StoredChatFile | undefined;
  upload(
    id: string,
    name: string,
    body: IncomingMessage,
  ): Promise<{ outcome: UploadOutcome; name: string; size: number }>;
  /** Undefined when a named file was not uploaded or is already in use. */
  import(messages: LocalChatImport[]): number | undefined;
  /** False while the agent works or a question waits. */
  clear(): boolean;
  memory(): Pick<OwnerMemory, 'list' | 'add' | 'edit' | 'remove'>;
  activity(): LocalChatActivity;
  /** Calls back once, on the next new message or activity change. */
  onChange(listener: () => void): () => void;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value).digest();
}

function authorized(req: IncomingMessage, keyHashes: Buffer[]): boolean {
  const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(
    req.headers.authorization ?? '',
  );
  // Hashing first gives timingSafeEqual the equal lengths it requires.
  const given = sha256(match?.[1] ?? '');
  return match !== null && keyHashes.some((hash) => crypto.timingSafeEqual(given, hash));
}

/**
 * Web pages can reach 127.0.0.1 too. A page always sends Origin on the
 * requests that matter, and a DNS-rebinding page arrives with its own Host.
 * Only the chat window has this server's own origin. A Unix socket is out of
 * reach of any page.
 */
function fromLocalClient(
  req: IncomingMessage,
  address: string | AddressInfo | null,
): boolean {
  const { host, origin } = req.headers;
  if (address === null || typeof address === 'string') return origin === undefined;
  return (
    (host === `127.0.0.1:${address.port}` ||
      host === `localhost:${address.port}`) &&
    (origin === undefined || origin === `http://${host}`)
  );
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

async function readJson(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'json_required');
  }
  if (Number(req.headers['content-length']) > maxBytes) {
    throw new HttpError(413, 'too_large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'too_large');
    chunks.push(chunk);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json');
  }
  return parsed as Record<string, unknown>;
}

function uuid(value: unknown, code: string): string {
  const id = typeof value === 'string' ? value.toLowerCase() : '';
  if (!MESSAGE_ID.test(id)) throw new HttpError(400, code);
  return id;
}

function fileIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_FILES) {
    throw new HttpError(400, 'invalid_files');
  }
  const ids = value.map((id) => uuid(id, 'invalid_files'));
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'invalid_files');
  return ids;
}

function messageText(value: unknown, files: string[], maxChars: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text && files.length === 0) throw new HttpError(400, 'empty_text');
  if (text.length > maxChars) throw new HttpError(413, 'too_large');
  return text;
}

function importedMessage(raw: unknown): LocalChatImport {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'invalid_message');
  const message = raw as Record<string, unknown>;
  const { role } = message;
  if (role !== 'owner' && role !== 'assistant') throw new HttpError(400, 'invalid_role');
  const created =
    typeof message.created_at === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(message.created_at)
      ? Date.parse(message.created_at)
      : NaN;
  // Also false for NaN.
  if (!(created <= Date.now())) throw new HttpError(400, 'invalid_created_at');
  if (message.private !== undefined && typeof message.private !== 'boolean') {
    throw new HttpError(400, 'invalid_private');
  }
  const files = fileIds(message.files);
  return {
    id: uuid(message.id, 'invalid_id'),
    role,
    text: messageText(message.text, files, MAX_IMPORT_CHARS),
    created_at: new Date(created).toISOString(),
    ...(message.reply_to === undefined
      ? {}
      : { reply_to: uuid(message.reply_to, 'invalid_reply_to') }),
    files,
    private: message.private === true,
  };
}

function memoryText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new HttpError(400, 'empty_text');
  if (text.length > MAX_OWNER_MEMORY_CHARS) throw new HttpError(413, 'too_large');
  return text;
}

function memoryType(value: unknown): OwnerMemoryType | undefined {
  if (value === undefined || value === 'fact' || value === 'preference') return value;
  throw new HttpError(400, 'invalid_type');
}

function integerParam(
  params: URLSearchParams,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!/^\d{1,16}$/.test(raw) || value < min || value > max) {
    throw new HttpError(400, `invalid_${name}`);
  }
  return value;
}

export function createLocalChatServer(
  token: string,
  backend: LocalChatBackend,
): Server {
  const windowAccess = new WindowAccess(token);
  const keyHashes = [sha256(token), sha256(windowAccess.key)];
  let waiters = 0;

  function waitForChange(res: ServerResponse, seconds: number): Promise<void> {
    if (waiters >= MAX_WAITERS) throw new HttpError(429, 'too_many_waiters');
    waiters += 1;
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        unsubscribe();
        res.off('close', done);
        waiters -= 1;
        resolve();
      };
      const timer = setTimeout(done, seconds * 1000);
      const unsubscribe = backend.onChange(done);
      res.on('close', done);
    });
  }

  // An old window must not act on a new conversation after a clear.
  function checkHistory(params: URLSearchParams): void {
    const expected = integerParam(params, 'historyRevision', 0, Number.MAX_SAFE_INTEGER);
    if (expected !== undefined && expected !== backend.activity().historyRevision) {
      throw new HttpError(409, 'history_changed');
    }
  }

  async function postMessage(
    params: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readJson(req);
    checkHistory(params);
    const id = uuid(body.id, 'invalid_id');
    const files = fileIds(body.files);
    const text = messageText(body.text, files, MAX_MESSAGE_CHARS);
    const replyTo =
      body.reply_to === undefined ? undefined : uuid(body.reply_to, 'invalid_reply_to');
    const { outcome, seq } = backend.accept({ id, text, files, replyTo });
    if (outcome === 'conflict') throw new HttpError(409, 'id_already_used');
    if (outcome === 'unknown_file') throw new HttpError(400, 'unknown_file');
    if (outcome === 'unknown_reply') throw new HttpError(400, 'unknown_reply_to');
    sendJson(res, 202, { id, seq, duplicate: outcome === 'duplicate' });
  }

  async function postImport(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const { messages } = await readJson(req, MAX_IMPORT_BODY_BYTES);
    if (!Array.isArray(messages) || messages.length > MAX_IMPORT_MESSAGES) {
      throw new HttpError(400, 'invalid_messages');
    }
    const parsed = messages.map(importedMessage);
    if (new Set(parsed.map(({ id }) => id)).size !== parsed.length) {
      throw new HttpError(400, 'invalid_id');
    }
    const imported = backend.import(parsed);
    if (imported === undefined) throw new HttpError(400, 'unknown_file');
    sendJson(res, 200, { imported, duplicates: parsed.length - imported });
  }

  async function putFile(
    rawId: string,
    params: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const id = uuid(rawId, 'invalid_id');
    const name = params.get('name') ?? '';
    if (!name.trim() || name.length > MAX_FILE_NAME_CHARS) {
      throw new HttpError(400, 'invalid_name');
    }
    // Known in advance, so a refusal reaches the client before the upload.
    const length = req.headers['content-length'];
    if (length === undefined) throw new HttpError(411, 'length_required');
    if (Number(length) === 0) throw new HttpError(400, 'empty_file');
    if (Number(length) > MAX_FILE_BYTES) throw new HttpError(413, 'too_large');
    checkHistory(params);
    const { outcome, ...file } = await backend.upload(id, name, req);
    if (outcome === 'history_changed') throw new HttpError(409, outcome);
    if (outcome === 'conflict') throw new HttpError(409, 'id_already_used');
    sendJson(res, 200, { id, ...file, duplicate: outcome === 'duplicate' });
  }

  async function handleMemory(
    method: string | undefined,
    id: string | undefined,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (id === undefined && method === 'GET') {
      sendJson(res, 200, { items: backend.memory().list() });
    } else if (id === undefined && method === 'POST') {
      const body = await readJson(req);
      const item = backend
        .memory()
        .add(uuid(body.id, 'invalid_id'), memoryText(body.text), memoryType(body.type));
      sendJson(res, 200, item);
    } else if (id !== undefined && method === 'PATCH') {
      const body = await readJson(req);
      const item = backend
        .memory()
        .edit(id, memoryText(body.text), memoryType(body.type));
      sendJson(res, 200, item);
    } else if (id !== undefined && method === 'DELETE') {
      backend.memory().remove(id);
      sendJson(res, 200, { id, deleted: true });
    } else {
      throw new HttpError(404, 'not_found');
    }
  }

  async function getMessages(
    params: URLSearchParams,
    res: ServerResponse,
  ): Promise<void> {
    const limit = integerParam(params, 'limit', 1, MAX_PAGE) ?? DEFAULT_PAGE;
    const after = integerParam(params, 'after', 0, Number.MAX_SAFE_INTEGER);
    if (after === undefined) {
      const before = integerParam(params, 'before', 1, Number.MAX_SAFE_INTEGER);
      sendJson(res, 200, {
        messages: backend.before(before, limit),
        activity: backend.activity(),
      });
      return;
    }
    const wait = integerParam(params, 'wait', 0, MAX_WAIT_SECONDS) ?? 0;
    const seen = params.get('activity');
    let messages = backend.after(after, limit);
    if (
      wait > 0 &&
      messages.length === 0 &&
      (seen === null || seen === backend.activity().version)
    ) {
      await waitForChange(res, wait);
      if (res.destroyed) return;
      messages = backend.after(after, limit);
    }
    sendJson(res, 200, { messages, activity: backend.activity() });
  }

  function postStop(id: string, res: ServerResponse): void {
    const turn = MESSAGE_ID.test(id) ? backend.stop(id) : undefined;
    if (!turn) throw new HttpError(404, 'not_found');
    sendJson(res, 202, turn);
  }

  function getFile(id: string, res: ServerResponse): void {
    const file = MESSAGE_ID.test(id) ? backend.file(id) : undefined;
    if (!file) throw new HttpError(404, 'not_found');
    let fd: number;
    try {
      fd = fs.openSync(
        file.path,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
    } catch {
      throw new HttpError(404, 'not_found');
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Content-Length': fs.fstatSync(fd).size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    pipeline(fs.createReadStream('', { fd }), res, () => {
      // A client that hung up mid-download is not an error.
    });
  }

  async function postWindowSession(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const { ticket } = await readJson(req, 1024);
    const key = typeof ticket === 'string' ? windowAccess.redeem(ticket) : undefined;
    if (!key) throw new HttpError(401, 'invalid_ticket');
    sendJson(res, 200, { key });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!fromLocalClient(req, server.address())) throw new HttpError(403, 'forbidden');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    const page = req.method === 'GET' ? windowFile(url.pathname) : undefined;
    if (page) {
      res.writeHead(200, page.headers);
      res.end(page.content);
      return;
    }
    if (route === 'POST /v1/window/session') {
      await postWindowSession(req, res);
      return;
    }
    if (!authorized(req, keyHashes)) throw new HttpError(401, 'unauthorized');
    const stopRoute = /^POST \/v1\/messages\/([^/]+)\/stop$/.exec(route);
    const memoryRoute = /^\/v1\/memory(?:\/([\w.-]+))?$/.exec(url.pathname);
    if (route === 'GET /v1/status') {
      sendJson(res, 200, {
        api: 1,
        assistant: backend.assistantName,
        activity: backend.activity(),
      });
    } else if (route === 'POST /v1/window') {
      sendJson(res, 200, { ticket: windowAccess.issueTicket() });
    } else if (route === 'POST /v1/messages') {
      await postMessage(url.searchParams, req, res);
    } else if (route === 'GET /v1/messages') {
      await getMessages(url.searchParams, res);
    } else if (stopRoute) {
      postStop(stopRoute[1], res);
    } else if (route === 'DELETE /v1/messages') {
      checkHistory(url.searchParams);
      if (!backend.clear()) throw new HttpError(409, 'busy');
      sendJson(res, 200, { cleared: true });
    } else if (route === 'POST /v1/import') {
      await postImport(req, res);
    } else if (memoryRoute) {
      await handleMemory(req.method, memoryRoute[1], req, res);
    } else if (route.startsWith('PUT /v1/files/')) {
      const id = url.pathname.slice('/v1/files/'.length);
      await putFile(id, url.searchParams, req, res);
    } else if (route.startsWith('GET /v1/files/')) {
      getFile(url.pathname.slice('/v1/files/'.length), res);
    } else {
      throw new HttpError(404, 'not_found');
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        // The rest of a refused body is never read, so drop the connection.
        if (!req.complete) res.setHeader('Connection', 'close');
        sendJson(res, err.status, { error: err.code });
        return;
      }
      if (err instanceof OwnerMemoryError) {
        sendJson(res, MEMORY_ERROR_STATUS[err.code], { error: err.code });
        return;
      }
      logger.error({ err }, 'Local chat request failed');
      sendJson(res, 500, { error: 'internal' });
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
