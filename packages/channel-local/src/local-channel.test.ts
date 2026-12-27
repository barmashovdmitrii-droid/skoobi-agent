import { spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NewMessage } from '@skoobi/shared/channel-types';
import type { RegisteredGroup } from '@skoobi/core/types';

import { localChatConfigFromEnv, type LocalChatAddress } from './config.js';
import { LocalChannel } from './local-channel.js';
import { LocalChatTranscript } from './transcript.js';

const TOKEN = 't'.repeat(43);
const JID = 'tg:local:1';

let dir: string;
let db: Database.Database;
let groups: Record<string, RegisteredGroup>;
let received: NewMessage[];
let channel: LocalChannel;
const turnControl = {
  isStopText: (text: string) => text === 'стоп',
  stop: vi.fn(),
  retry: vi.fn(),
};

function createChannel(
  onMessage?: (jid: string, message: NewMessage) => void,
  address: LocalChatAddress = { port: 0 },
): LocalChannel {
  return new LocalChannel({
    address,
    token: TOKEN,
    assistantName: 'Skoobi',
    transcript: new LocalChatTranscript(db, path.join(dir, 'files')),
    onMessage: onMessage ?? ((_jid, message) => received.push(message)),
    onChatMetadata: vi.fn(),
    registeredGroups: () => groups,
    registerGroup: (jid, group) => {
      groups[jid] = group;
    },
    turnControl,
  });
}

interface Reply {
  status: number;
  body: any;
  raw: Buffer;
  headers: http.IncomingHttpHeaders;
}

function call(
  method: string,
  route: string,
  options: { body?: unknown; headers?: Record<string, string>; socketPath?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...(options.socketPath
          ? { socketPath: options.socketPath }
          : { host: '127.0.0.1', port: channel.port() }),
        method,
        path: route,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          ...(options.body === undefined
            ? {}
            : { 'Content-Type': 'application/json' }),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const json = String(res.headers['content-type']).startsWith('application/json');
          resolve({
            status: res.statusCode ?? 0,
            body: json ? JSON.parse(raw.toString('utf8')) : undefined,
            raw,
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(
      options.body === undefined
        ? undefined
        : typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body),
    );
  });
}

const send = (text: string, id: string = randomUUID()) =>
  call('POST', '/v1/messages', { body: { id, text } });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skoobi-local-chat-'));
  db = new Database(path.join(dir, 'messages.db'));
  groups = {};
  received = [];
  turnControl.stop.mockReset();
  turnControl.retry.mockReset();
  channel = createChannel();
  await channel.connect();
});

afterEach(async () => {
  await channel.disconnect();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('local chat conversation', () => {
  it('registers itself as the owner chat and hands messages over as the owner', async () => {
    expect(groups[JID]).toMatchObject({
      folder: 'local_owner',
      isMain: true,
      requiresTrigger: false,
      runtime: 'sandbox',
    });
    const id = randomUUID();
    const reply = await send('  привет  ', id);
    expect(reply.status).toBe(202);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: `local-${id}`,
      chat_jid: JID,
      sender: '1',
      content: 'привет',
      sender_identity: {
        bot_id: 'local',
        chat_id: '1',
        identity_id: 'telegram_user_1',
        is_owner_sender: true,
        telegram_message_origin: 'direct',
      },
    });
  });

  it('refuses an address that belongs to something else', async () => {
    await channel.disconnect();
    groups[JID] = { ...groups[JID], folder: 'someone_else' };
    channel = createChannel();
    await expect(channel.connect()).rejects.toThrow('refusing to use it');
  });

  it('runs a repeated request once and refuses a reused id', async () => {
    const id = randomUUID();
    const first = await send('сделай', id);
    const again = await send('сделай', id);
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ id, seq: first.body.seq, duplicate: true });
    expect((await send('другое', id)).status).toBe(409);
    expect(received).toHaveLength(1);
  });

  it('keeps no message the engine did not accept', async () => {
    await channel.disconnect();
    let fail = true;
    channel = createChannel((_jid, message) => {
      if (fail) throw new Error('storage failure');
      received.push(message);
    });
    await channel.connect();
    const id = randomUUID();
    expect((await send('важное', id)).status).toBe(500);
    expect((await call('GET', '/v1/messages')).body.messages).toEqual([]);
    fail = false;
    expect((await send('важное', id)).body.duplicate).toBe(false);
    expect(received).toHaveLength(1);
  });

  it('keeps the conversation after a restart', async () => {
    await send('вопрос');
    await channel.sendMessage(JID, 'ответ');
    await channel.disconnect();
    channel = createChannel();
    await channel.connect();
    const { body } = await call('GET', '/v1/messages');
    expect(body.messages.map((m: any) => [m.role, m.text])).toEqual([
      ['owner', 'вопрос'],
      ['assistant', 'ответ'],
    ]);
  });

  it('pages back through history and forward from a cursor', async () => {
    for (let i = 1; i <= 5; i += 1) await channel.sendMessage(JID, `m${i}`);
    const texts = async (route: string) =>
      (await call('GET', route)).body.messages.map((m: any) => m.text);
    const newest = (await call('GET', '/v1/messages?limit=2')).body.messages;
    expect(newest.map((m: any) => m.text)).toEqual(['m4', 'm5']);
    expect(await texts(`/v1/messages?limit=2&before=${newest[0].seq}`)).toEqual(['m2', 'm3']);
    expect(await texts(`/v1/messages?after=${newest[0].seq}`)).toEqual(['m5']);
    expect((await call('GET', '/v1/messages?limit=1000')).status).toBe(400);
    expect((await call('GET', '/v1/messages?after=-1')).status).toBe(400);
  });

  it('wakes a waiting client on a reply and on activity', async () => {
    const waiting = call('GET', '/v1/messages?after=0&wait=20');
    await vi.waitFor(() => expect((channel as any).listeners.size).toBe(1));
    await channel.sendMessage(JID, 'готово');
    expect((await waiting).body.messages[0].text).toBe('готово');

    const { activity } = (await call('GET', '/v1/status')).body;
    const next = call('GET', `/v1/messages?after=1&wait=20&activity=${activity.version}`);
    await vi.waitFor(() => expect((channel as any).listeners.size).toBe(1));
    await channel.setTyping(JID, true);
    expect((await next).body.activity.working).toBe(true);
    // An outdated version answers at once instead of missing the change.
    const stale = await call('GET', `/v1/messages?after=1&wait=20&activity=${activity.version}`);
    expect(stale.body.activity.working).toBe(true);
  });

  it('shows progress only for its own turn and clears it at the end', async () => {
    const progress = async () => (await call('GET', '/v1/status')).body.activity.progress;
    expect(await channel.sendProgress(JID, 'Ищу файл', 'turn-2')).toBe(true);
    await channel.finishProgress(JID, 'turn-1');
    expect(await progress()).toBe('Ищу файл');
    await channel.finishProgress(JID, 'turn-2');
    expect(await progress()).toBeNull();
  });

  it('does not deliver a reply that is no longer current', async () => {
    await expect(
      channel.sendMessage(JID, 'старое', { canSend: () => false }),
    ).rejects.toThrow('no longer current');
    await expect(channel.sendMessage('tg:5', 'чужое')).rejects.toThrow('Not a local chat');
    expect((await call('GET', '/v1/messages')).body.messages).toEqual([]);
  });

  it('keeps its own copy of a delivered file', async () => {
    const source = path.join(dir, 'отчёт.txt');
    fs.writeFileSync(source, 'содержимое');
    await channel.sendDocument(JID, source, 'вот отчёт');
    fs.rmSync(source);
    const [message] = (await call('GET', '/v1/messages')).body.messages;
    expect(message).toMatchObject({ text: 'вот отчёт', file: { name: 'отчёт.txt' } });
    const file = await call('GET', `/v1/files/${message.id}`);
    expect(file.raw.toString('utf8')).toBe('содержимое');
    expect(file.headers['content-type']).toBe('application/octet-stream');
    expect((await call('GET', '/v1/files/..%2F..%2Fmessages.db')).status).toBe(404);
    expect((await call('GET', `/v1/files/${randomUUID()}`)).status).toBe(404);
  });

  it('releases waiting clients when it stops', async () => {
    const waiting = call('GET', '/v1/messages?after=0&wait=20').catch(() => 'closed');
    await vi.waitFor(() => expect((channel as any).listeners.size).toBe(1));
    await channel.disconnect();
    await waiting;
    expect(channel.isConnected()).toBe(false);
  });
});

describe('local chat turns', () => {
  const turns = async () => (await call('GET', '/v1/status')).body.activity.turns;
  const stop = (id: string) => call('POST', `/v1/messages/${id}/stop`);
  const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];

  it('gives the engine one question at a time and ties the answers to them', async () => {
    await send('первый', first);
    await send('второй', second);
    expect(received.map((m) => m.content)).toEqual(['первый']);
    expect(channel.turns.open(JID)).toBe(`local-${first}`);

    channel.turns.started(JID);
    expect(await turns()).toEqual([
      { id: first, state: 'running' },
      { id: second, state: 'queued' },
    ]);
    await channel.sendMessage(JID, 'ответ');
    channel.turns.ended(JID, { state: 'done' });
    expect(received.map((m) => m.content)).toEqual(['первый', 'второй']);

    const { messages } = (await call('GET', '/v1/messages')).body;
    expect(messages).toMatchObject([
      { id: first, state: 'done' },
      { id: second, state: 'queued' },
      { text: 'ответ', reply_to: first },
    ]);
  });

  it('does not take an unrelated notice for an answer', async () => {
    await send('вопрос', first);
    await channel.sendMessage(JID, 'напоминание');
    expect((await call('GET', '/v1/messages')).body.messages[1].reply_to).toBeUndefined();
  });

  it('reports why a question failed and goes on with the next', async () => {
    await send('первый', first);
    await send('второй', second);
    channel.turns.started(JID);
    channel.turns.ended(JID, { state: 'failed', error: 'limit' });
    expect((await turns())[0]).toEqual({ id: first, state: 'failed', error: 'limit' });
    expect(received).toHaveLength(2);
  });

  it('keeps a question on hold and retries it when the person writes again', async () => {
    await send('первый', first);
    channel.turns.started(JID);
    channel.turns.ended(JID, { state: 'waiting', error: 'auth' });
    expect(await turns()).toEqual([{ id: first, state: 'queued', error: 'auth' }]);
    await send('второй', second);
    expect(received).toHaveLength(1);
    expect(turnControl.retry).toHaveBeenCalledWith(JID);
    channel.turns.started(JID);
    expect((await turns())[0]).toEqual({ id: first, state: 'running' });
  });

  it('stops the running question through the engine and a waiting one at once', async () => {
    await send('первый', first);
    await send('второй', second);
    await send('третий', third);
    channel.turns.started(JID);

    expect((await stop(second)).body).toEqual({ id: second, state: 'failed', error: 'stopped' });
    expect(turnControl.stop).not.toHaveBeenCalled();

    expect((await stop(first)).body).toEqual({ id: first, state: 'running' });
    expect(turnControl.stop).toHaveBeenCalledWith(JID);
    channel.turns.ended(JID, { state: 'stopped' });
    expect((await stop(first)).body).toEqual({ id: first, state: 'failed', error: 'stopped' });
    expect(turnControl.stop).toHaveBeenCalledTimes(1);
    expect(received.map((m) => m.content)).toEqual(['первый', 'третий']);

    expect((await stop(randomUUID())).status).toBe(404);
    expect((await stop('nonsense')).status).toBe(404);
  });

  it('hands a typed «стоп» over at once and drops the questions behind it', async () => {
    await send('первый', first);
    await send('второй', second);
    channel.turns.started(JID);
    await send('стоп', third);
    expect(received.map((m) => m.content)).toEqual(['первый', 'стоп']);
    expect(await turns()).toEqual([
      { id: first, state: 'running' },
      { id: second, state: 'failed', error: 'stopped' },
      { id: third, state: 'done' },
    ]);
  });

  it('goes on after a restart where it stopped', async () => {
    await send('первый', first);
    await send('второй', second);
    channel.turns.started(JID);
    await channel.disconnect();
    channel = createChannel();
    await channel.connect();
    // The engine still has the first one and runs it again by itself.
    expect(received).toHaveLength(1);
    expect((await turns())[0]).toEqual({ id: first, state: 'queued' });
    channel.turns.ended(JID, { state: 'done' });
    expect(received).toHaveLength(2);
  });
});

describe('local chat socket', () => {
  it('serves the owner on a private socket and takes over a stale one', async () => {
    await channel.disconnect();
    const socketPath = path.join(dir, 'run', 'chat.sock');
    channel = createChannel(undefined, { socketPath });
    await channel.connect();
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    expect((await call('GET', '/v1/status', { socketPath })).status).toBe(200);
    expect(
      (await call('GET', '/v1/status', { socketPath, headers: { Authorization: '' } })).status,
    ).toBe(401);

    const second = createChannel(undefined, { socketPath });
    await expect(second.connect()).rejects.toThrow('in use');
    await second.disconnect();
    expect((await call('GET', '/v1/status', { socketPath })).status).toBe(200);

    // A killed process leaves its socket file behind.
    const stale = path.join(dir, 'run', 'stale.sock');
    spawnSync(process.execPath, [
      '-e',
      "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
      stale,
    ]);
    expect(fs.existsSync(stale)).toBe(true);
    await channel.disconnect();
    channel = createChannel(undefined, { socketPath: stale });
    await channel.connect();
    expect((await call('GET', '/v1/status', { socketPath: stale })).status).toBe(200);
  });

  it('never replaces a file', async () => {
    await channel.disconnect();
    const socketPath = path.join(dir, 'notes.txt');
    fs.writeFileSync(socketPath, 'важное');
    channel = createChannel(undefined, { socketPath });
    await expect(channel.connect()).rejects.toThrow('is a file');
    expect(fs.readFileSync(socketPath, 'utf8')).toBe('важное');
  });
});

describe('local chat access', () => {
  it.each([
    ['no key', { Authorization: '' }, 401],
    ['a wrong key', { Authorization: `Bearer ${'x'.repeat(43)}` }, 401],
    ['a web page', { Origin: 'https://example.invalid' }, 403],
    ['an opaque web page', { Origin: 'null' }, 403],
    ['a rebound host name', { Host: 'example.invalid' }, 403],
  ])('refuses %s', async (_name, headers, status) => {
    const reply = await call('POST', '/v1/messages', {
      body: { id: randomUUID(), text: 'привет' },
      headers: headers as unknown as Record<string, string>,
    });
    expect(reply.status).toBe(status);
    expect(received).toEqual([]);
    expect((await call('GET', '/v1/messages', { headers: headers as unknown as Record<string, string> })).status).toBe(status);
  });

  it('listens on the loopback interface only', () => {
    expect((channel as any).server.address().address).toBe('127.0.0.1');
  });

  it.each([
    ['a bad id', { id: '../1', text: 'x' }, 400],
    ['an empty text', { id: randomUUID(), text: ' ' }, 400],
    ['a text that is not a string', { id: randomUUID(), text: { a: 1 } }, 400],
    ['a list', [], 400],
    ['broken JSON', '{', 400],
    ['a long text', { id: randomUUID(), text: 'x'.repeat(32_001) }, 413],
    ['a huge body', { id: randomUUID(), text: 'x'.repeat(300_000) }, 413],
  ])('refuses %s', async (_name, body, status) => {
    expect((await call('POST', '/v1/messages', { body })).status).toBe(status);
    expect(received).toEqual([]);
  });

  it('accepts only JSON, which a web form cannot send', async () => {
    const reply = await call('POST', '/v1/messages', {
      body: { id: randomUUID(), text: 'x' },
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(reply.status).toBe(415);
  });
});

describe('local chat settings', () => {
  const write = (text: string) =>
    fs.writeFileSync(process.env.CLAUDECLAW_ENV_FILE!, text);

  it('is off by default and needs a strong key', () => {
    expect(localChatConfigFromEnv()).toEqual({ state: 'disabled' });
    write('SKOOBI_LOCAL_CHAT_ENABLED=true\nSKOOBI_LOCAL_CHAT_TOKEN=short\n');
    expect(localChatConfigFromEnv().state).toBe('invalid');
    write(`SKOOBI_LOCAL_CHAT_ENABLED="true"\nSKOOBI_LOCAL_CHAT_TOKEN="${TOKEN}"\n`);
    expect(localChatConfigFromEnv()).toEqual({
      state: 'enabled',
      address: { port: 3120 },
      token: TOKEN,
    });
    write(`SKOOBI_LOCAL_CHAT_ENABLED=true\nSKOOBI_LOCAL_CHAT_TOKEN=${TOKEN}\nSKOOBI_LOCAL_CHAT_PORT=80\n`);
    expect(localChatConfigFromEnv().state).toBe('invalid');
  });

  it('prefers a socket to the port and refuses a path that cannot be bound', () => {
    const enabled = `SKOOBI_LOCAL_CHAT_ENABLED=true\nSKOOBI_LOCAL_CHAT_TOKEN=${TOKEN}\n`;
    write(`${enabled}SKOOBI_LOCAL_CHAT_SOCKET=/run/skoobi/chat.sock\n`);
    expect(localChatConfigFromEnv()).toMatchObject({
      address: { socketPath: '/run/skoobi/chat.sock' },
    });
    for (const bad of ['chat.sock', `/${'x'.repeat(120)}`]) {
      write(`${enabled}SKOOBI_LOCAL_CHAT_SOCKET=${bad}\n`);
      expect(localChatConfigFromEnv().state).toBe('invalid');
    }
  });

  it('never takes the key from the process environment', () => {
    vi.stubEnv('SKOOBI_LOCAL_CHAT_ENABLED', 'true');
    vi.stubEnv('SKOOBI_LOCAL_CHAT_TOKEN', TOKEN);
    expect(localChatConfigFromEnv()).toEqual({ state: 'disabled' });
    vi.unstubAllEnvs();
  });
});
