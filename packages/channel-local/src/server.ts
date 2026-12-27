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

import { logger } from '@skoobi/shared/logger';

import type {
  LocalChatFile,
  LocalChatMessage,
  LocalChatTurn,
} from './transcript.js';

export const MAX_MESSAGE_CHARS = 32_000;
const MAX_BODY_BYTES = 256 * 1024;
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
  working: boolean;
  /** What the agent is doing right now, if it said so. */
  progress: string | null;
  /** Unfinished questions and the latest finished ones. */
  turns: LocalChatTurn[];
}

export interface LocalChatBackend {
  assistantName: string;
  accept(
    id: string,
    text: string,
  ): { outcome: 'accepted' | 'duplicate' | 'conflict'; seq: number };
  /** Undefined for an unknown question; a finished one stays as it is. */
  stop(id: string): LocalChatTurn | undefined;
  after(seq: number, limit: number): LocalChatMessage[];
  before(seq: number | undefined, limit: number): LocalChatMessage[];
  file(id: string): (LocalChatFile & { path: string }) | undefined;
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

function authorized(req: IncomingMessage, tokenHash: Buffer): boolean {
  const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(
    req.headers.authorization ?? '',
  );
  // Hashing first gives timingSafeEqual the equal lengths it requires.
  return match !== null && crypto.timingSafeEqual(sha256(match[1]), tokenHash);
}

/**
 * Web pages can reach 127.0.0.1 too. A page always sends Origin on the
 * requests that matter, and a DNS-rebinding page arrives with its own Host.
 * A Unix socket is out of their reach.
 */
function fromLocalClient(
  req: IncomingMessage,
  address: string | AddressInfo | null,
): boolean {
  if (req.headers.origin !== undefined) return false;
  if (address === null || typeof address === 'string') return true;
  const host = req.headers.host;
  return (
    host === `127.0.0.1:${address.port}` || host === `localhost:${address.port}`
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

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'json_required');
  }
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    throw new HttpError(413, 'too_large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'too_large');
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
  const tokenHash = sha256(token);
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

  async function postMessage(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readJson(req);
    const id = typeof body.id === 'string' ? body.id.toLowerCase() : '';
    if (!MESSAGE_ID.test(id)) throw new HttpError(400, 'invalid_id');
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw new HttpError(400, 'empty_text');
    if (text.length > MAX_MESSAGE_CHARS) throw new HttpError(413, 'too_large');
    const { outcome, seq } = backend.accept(id, text);
    if (outcome === 'conflict') throw new HttpError(409, 'id_already_used');
    sendJson(res, 202, { id, seq, duplicate: outcome === 'duplicate' });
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

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!fromLocalClient(req, server.address())) throw new HttpError(403, 'forbidden');
    if (!authorized(req, tokenHash)) throw new HttpError(401, 'unauthorized');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    const stopRoute = /^POST \/v1\/messages\/([^/]+)\/stop$/.exec(route);
    if (route === 'GET /v1/status') {
      sendJson(res, 200, {
        api: 1,
        assistant: backend.assistantName,
        activity: backend.activity(),
      });
    } else if (route === 'POST /v1/messages') {
      await postMessage(req, res);
    } else if (route === 'GET /v1/messages') {
      await getMessages(url.searchParams, res);
    } else if (stopRoute) {
      postStop(stopRoute[1], res);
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
      logger.error({ err }, 'Local chat request failed');
      sendJson(res, 500, { error: 'internal' });
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
