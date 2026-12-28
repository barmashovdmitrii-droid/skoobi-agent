import { spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { randomUUID } from 'crypto';

import Database from 'better-sqlite3';
import { chromium, type Browser } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NewMessage } from '@skoobi/shared/channel-types';
import type { RegisteredGroup } from '@skoobi/core/types';

import { localChatConfigFromEnv, type LocalChatAddress } from './config.js';
import { LocalChannel } from './local-channel.js';
import { LocalChatTranscript } from './transcript.js';
import { WindowAccess } from './window.js';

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
  isBusy: vi.fn(() => false),
};
const engineHistory = { import: vi.fn(), clear: vi.fn() };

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
    engineHistory,
    memory: () => {
      throw new Error('not used here');
    },
    receivedDir: path.join(dir, 'received'),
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
  options: {
    body?: unknown;
    raw?: Buffer | PassThrough;
    headers?: Record<string, string>;
    socketPath?: string;
  } = {},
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
    if (options.raw instanceof PassThrough) {
      options.raw.pipe(req);
      return;
    }
    req.end(
      options.body === undefined
        ? options.raw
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
  turnControl.isBusy.mockReset().mockReturnValue(false);
  engineHistory.import.mockReset();
  engineHistory.clear.mockReset();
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
    const [reply] = (await waiting).body.messages;
    expect(reply.text).toBe('готово');

    const { activity } = (await call('GET', '/v1/status')).body;
    const route = `/v1/messages?after=${reply.seq}&wait=20&activity=${activity.version}`;
    const next = call('GET', route);
    await vi.waitFor(() => expect((channel as any).listeners.size).toBe(1));
    await channel.setTyping(JID, true);
    expect((await next).body.activity.working).toBe(true);
    // An outdated version answers at once instead of missing the change.
    const stale = await call('GET', route);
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
    expect(message).toMatchObject({
      text: 'вот отчёт',
      files: [{ name: 'отчёт.txt', size: 20 }],
    });
    const file = await call('GET', `/v1/files/${message.files[0].id}`);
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
    // The same is shown while the run itself waits for the provider.
    channel.turns.paused(JID, 'unavailable');
    expect((await turns())[0]).toEqual({ id: first, state: 'queued', error: 'unavailable' });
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

describe('local chat window', () => {
  const NO_KEY = { Authorization: '' };
  const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
  const redeem = (ticket: unknown) =>
    call('POST', '/v1/window/session', { body: { ticket }, headers: NO_KEY });
  const newTicket = async () =>
    (await call('POST', '/v1/window')).body.ticket as string;

  afterEach(() => vi.useRealTimers());

  it('gives its page to anyone on this computer, but only the listed files', async () => {
    const page = await call('GET', '/', { headers: NO_KEY });
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.raw.toString()).not.toContain(TOKEN);
    const linked = [...page.raw.toString().matchAll(/(?:src|href)="(\/[^"]+)"/g)];
    expect(linked.length).toBeGreaterThan(3);
    for (const [, file] of linked) {
      expect((await call('GET', file, { headers: NO_KEY })).status).toBe(200);
    }
    for (const other of ['/package.json', '/../package.json', '/constructor', '/v1/status']) {
      expect((await call('GET', other, { headers: NO_KEY })).status).toBe(401);
    }
    expect((await call('GET', '/', { headers: { Host: 'example.invalid' } })).status).toBe(403);
  });

  it('trades a ticket for the window key once', async () => {
    expect((await call('POST', '/v1/window', { headers: NO_KEY })).status).toBe(401);
    const ticket = await newTicket();
    const session = await redeem(ticket);
    expect(session.status).toBe(200);
    expect(session.body.key).not.toBe(TOKEN);
    expect((await redeem(ticket)).status).toBe(401);
    for (const bad of ['', 'x', undefined, { a: 1 }]) {
      expect((await redeem(bad)).status).toBe(401);
    }

    const own = `http://127.0.0.1:${channel.port()}`;
    const sent = await call('POST', '/v1/messages', {
      body: { id: randomUUID(), text: 'привет из окна' },
      headers: { ...bearer(session.body.key), Origin: own },
    });
    expect(sent.status).toBe(202);
    for (const Origin of ['http://127.0.0.1:1', `http://localhost:${channel.port()}`]) {
      const foreign = await call('GET', '/v1/messages', {
        headers: { ...bearer(session.body.key), Origin },
      });
      expect(foreign.status).toBe(403);
    }
  });

  it('refuses a late ticket', async () => {
    const ticket = await newTicket();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 1000 });
    expect((await redeem(ticket)).status).toBe(401);
  });

  it('opens from the command line with a link that signs the browser in', async () => {
    const cli = '../../../bin/local-chat.js';
    const { openChatWindow } = await import(/* @vite-ignore */ cli);
    const open = vi.fn(async () => true);
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await openChatWindow({ port: channel.port(), token: TOKEN }, open);
      expect(JSON.stringify(print.mock.calls)).not.toContain(TOKEN);
    } finally {
      print.mockRestore();
    }
    const [url] = open.mock.calls[0] as unknown as [string];
    expect((await redeem(new URL(url).hash.slice(1))).status).toBe(200);
    await expect(
      openChatWindow({ socketPath: '/run/chat.sock', token: TOKEN }, open),
    ).rejects.toThrow('needs a port');
  });

  // The channel works without a browser installation. Exercise the actual page
  // when the project's Playwright Chromium is already available.
  describe.runIf(fs.existsSync(chromium.executablePath()))(
    'browser window',
    () => {
      let browser: Browser;
      beforeEach(async () => {
        browser = await chromium.launch({
          executablePath: chromium.executablePath(),
        });
      });
      afterEach(async () => {
        await browser?.close();
      });

      async function newWindow() {
        const page = await browser.newPage({
          locale: 'ru-RU',
          viewport: { width: 320, height: 640 },
        });
        page.setDefaultTimeout(4000);
        // Keep the one-time fragment out of navigation diagnostics.
        await page.addInitScript(
          (ticket) => {
            const { history } = globalThis as unknown as {
              history: {
                replaceState(data: null, title: string, url: string): void;
              };
            };
            history.replaceState(null, '', '#' + ticket);
          },
          await newTicket(),
        );
        return page;
      }

      async function openWindow() {
        const page = await newWindow();
        const listening = page.waitForRequest('**/v1/messages?after=*');
        await page.goto('http://127.0.0.1:' + channel.port() + '/');
        await listening;
        return page;
      }

      it('forgets cleared messages in another browser profile before showing new ones', async () => {
        await channel.sendMessage(JID, 'до очистки');
        const first = await openWindow();
        const other = await openWindow();
        await other.getByText('до очистки').waitFor();
        await other.locator('#open-clear').click();
        await first.locator('#open-clear').click();
        await first.locator('#clear-confirm').click();
        await first.locator('#empty').waitFor();
        await channel.sendMessage(JID, 'после очистки');
        await other.getByText('после очистки').waitFor();
        expect(await other.locator('#clear').isVisible()).toBe(false);
        expect(await other.locator('article .text').allTextContents()).toEqual([
          'после очистки',
        ]);
      });

      it('keeps draft text but removes deleted uploads and tells the owner', async () => {
        const page = await openWindow();
        await page.locator('#empty').waitFor();
        await page.locator('#text').fill('черновик');
        await page.locator('#file-input').setInputFiles({
          name: 'заметка.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('пример'),
        });
        await page.locator('#attachments li:not(.uploading)').waitFor();
        await page.locator('#open-clear').click();
        await page.locator('#clear-confirm').click();
        await page.locator('#clear').waitFor({ state: 'hidden' });
        await page.locator('#attachments').waitFor({ state: 'hidden' });
        expect(await page.locator('#text').inputValue()).toBe('черновик');
        expect(await page.locator('#composer-error').innerText()).toContain(
          'заново',
        );
      });

      it('waits for the first snapshot before sending or attaching', async () => {
        const page = await newWindow();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        await page.route('**/v1/status', async (route) => {
          await gate;
          await route.continue();
        });
        await page.goto('http://127.0.0.1:' + channel.port() + '/');
        const input = page.locator('#text');
        await input.fill('до первой загрузки');
        const blocked = await page.locator('#send').isDisabled();
        const noFiles = await page.locator('#attach').isDisabled();
        await input.press('Enter');
        await call('DELETE', '/v1/messages');
        const listening = page.waitForRequest('**/v1/messages?after=*');
        release();
        await listening;
        expect([blocked, noFiles, received.length]).toEqual([true, true, 0]);
        expect(await input.inputValue()).toBe('до первой загрузки');
        expect(await page.locator('#send').isEnabled()).toBe(true);
        expect(await page.locator('#attach').isEnabled()).toBe(true);
      });

      it('recovers unconfirmed text after a clear without resending old files or quotes', async () => {
        await channel.sendMessage(JID, 'старый ответ');
        const page = await openWindow();
        await page.getByText('Ответить', { exact: true }).click();
        await page.locator('#file-input').setInputFiles({
          name: 'draft.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('draft'),
        });
        await page.locator('#attachments li:not(.uploading)').waitFor();
        const input = page.locator('#text');
        await input.fill('мой вопрос');
        await page.context().setOffline(true);
        await input.press('Enter');
        await page.getByText('Повторить', { exact: true }).waitFor();
        await input.fill('второй черновик');
        expect((await call('DELETE', '/v1/messages')).status).toBe(200);
        await page.context().setOffline(false);
        await page.getByText('старый ответ', { exact: true }).waitFor({ state: 'hidden' });
        expect(await page.locator('article .text').allTextContents()).toEqual(['мой вопрос']);
        expect(await page.locator('article .file, .quoted').count()).toBe(0);
        const restore = page.getByText('В черновик', { exact: true });
        await restore.click();
        expect(await input.inputValue()).toBe('второй черновик');
        expect(received).toHaveLength(0);
        await input.fill('');
        await restore.click();
        expect(await input.inputValue()).toBe('мой вопрос');
        expect(await page.locator('#composer-error').innerText()).toContain('заново');
        expect(received).toHaveLength(0);
        // Restore can finish while the new history snapshot is still in flight.
        await page.locator('#send:enabled').waitFor();
        await input.press('Enter');
        await page.locator('article .state.failed').waitFor({ state: 'hidden' });
        await vi.waitFor(() => expect(received).toHaveLength(1));
        expect(received[0].content).toBe('мой вопрос');
      }, 12000);

      it('does not run a retry twice if the acknowledgement and clear were missed', async () => {
        const page = await newWindow();
        // Hold back the stream so it cannot acknowledge the message or the clear.
        let resume!: () => void;
        const waiting = new Promise<void>((resolve) => (resume = resolve));
        let loseReply = true;
        await page.route('**/v1/messages*', async (route) => {
          const req = route.request();
          if (new URL(req.url()).searchParams.has('after')) await waiting;
          if (req.method() === 'POST' && loseReply) {
            loseReply = false;
            await route.fetch();
            return route.abort();
          }
          return route.continue();
        });
        await page.goto('http://127.0.0.1:' + channel.port() + '/');
        await page.locator('#open-clear:enabled').waitFor();
        await page.locator('#text').fill('одно поручение');
        await page.locator('#send').click();
        const retry = page.getByText('Повторить', { exact: true });
        await retry.waitFor();
        expect(received).toHaveLength(1);
        channel.turns.ended(JID, { state: 'done' });
        expect((await call('DELETE', '/v1/messages')).status).toBe(200);
        const response = page.waitForResponse((r) => r.request().method() === 'POST');
        await retry.click();
        const status = (await response).status();
        resume();
        expect(status).toBe(409);
        await page.getByText('В черновик', { exact: true }).waitFor();
        expect(received).toHaveLength(1);
        expect((await call('GET', '/v1/messages')).body.messages).toEqual([]);
      });

      it('does not leave the offline banner up for another long poll', async () => {
        const page = await openWindow();
        await page.locator('#empty').waitFor();
        await page.route('**/v1/messages?after=*', (route) => route.abort(), {
          times: 1,
        });
        await channel.sendMessage(JID, 'перед обрывом');
        await page.locator('#offline').waitFor();
        await page
          .locator('#offline')
          .waitFor({ state: 'hidden', timeout: 5500 });
        expect(await page.getByText('перед обрывом').count()).toBe(1);
      }, 12000);

      it('fits the assistant and both actions in a narrow Russian header', async () => {
        const page = await openWindow();
        const items = page.locator('.top > *');
        const overflowing = () =>
          items.evaluateAll(
            (nodes, width) =>
              nodes
                .filter(
                  (node) =>
                    node.scrollWidth > node.clientWidth ||
                    node.getBoundingClientRect().right > width,
                )
                .map((node) => node.id || node.tagName),
            page.viewportSize()!.width,
          );
        expect(await overflowing()).toEqual([]);
        // Linux runners can have a wider fallback font than the Mac.
        await items.evaluateAll((nodes) => {
          for (const node of nodes) node.style.font = '18px monospace';
        });
        expect(await overflowing()).toEqual([]);
      });
    },
  );

  it('keeps the window key until the instance key changes', () => {
    const key = new WindowAccess(TOKEN).key;
    expect(new WindowAccess(TOKEN).key).toBe(key);
    expect(new WindowAccess('u'.repeat(43)).key).not.toBe(key);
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

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(24, 7)]);

const upload = (name: string, raw: Buffer, id: string = randomUUID()) =>
  call('PUT', `/v1/files/${id}?name=${encodeURIComponent(name)}`, {
    raw,
    headers: { 'Content-Length': String(raw.length) },
  });

describe('files in a question', () => {
  it('gives the agent the photo and the document in the form Telegram uses', async () => {
    const photo = (await upload('IMG 1.heic', PNG)).body;
    const report = (await upload('отчёт за июнь.txt', Buffer.from('выручка 42'))).body;
    expect(photo).toMatchObject({ name: 'IMG 1.heic', size: PNG.length, duplicate: false });
    const id = randomUUID();
    const files = [photo.id, report.id];
    const body = { id, text: 'что тут?', files };
    expect((await call('POST', '/v1/messages', { body })).status).toBe(202);

    const { content } = received[0];
    const photoName = `local-${photo.id}.png`;
    const reportName = `local-${report.id}-отчёт за июнь.txt`;
    expect(content).toContain(`[Photo. File: received/${photoName} — use Read tool`);
    expect(content).toContain(`File: received/${reportName}. Preview: выручка 42]`);
    expect(content.endsWith('\nчто тут?')).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'received', photoName))).toEqual(PNG);
    expect(fs.existsSync(path.join(dir, 'received', reportName))).toBe(true);

    const [message] = (await call('GET', '/v1/messages')).body.messages;
    expect(message.files.map((file: { id: string }) => file.id)).toEqual(files);
    expect((await call('GET', `/v1/files/${photo.id}`)).raw).toEqual(PNG);
    // The same request again is one question; other files make it another one.
    expect((await call('POST', '/v1/messages', { body })).body.duplicate).toBe(true);
    const changed = { ...body, files: [photo.id] };
    expect((await call('POST', '/v1/messages', { body: changed })).status).toBe(409);
  });

  it('accepts a file without text and never as a stop command', async () => {
    const { id: file } = (await upload('a.bin', Buffer.from([1, 2]))).body;
    const question = { id: randomUUID(), text: 'стоп', files: [file] };
    await call('POST', '/v1/messages', { body: question });
    expect(received[0].content).toContain('Preview unavailable (unsupported)');
    expect((await call('GET', '/v1/status')).body.activity.turns[0].state).toBe('queued');
    const { id: other } = (await upload('b.bin', Buffer.from([3]))).body;
    const silent = { id: randomUUID(), files: [other] };
    expect((await call('POST', '/v1/messages', { body: silent })).status).toBe(202);
  });

  it('refuses unknown, used and malformed files', async () => {
    const { id: file } = (await upload('a.txt', Buffer.from('a'))).body;
    const post = (files: unknown) =>
      call('POST', '/v1/messages', { body: { id: randomUUID(), text: 'x', files } });
    expect((await post([randomUUID()])).body.error).toBe('unknown_file');
    expect((await post([file, file])).body.error).toBe('invalid_files');
    expect((await post(['../../x'])).body.error).toBe('invalid_files');
    expect((await post([file])).status).toBe(202);
    expect((await post([file])).body.error).toBe('unknown_file');
    expect(received).toHaveLength(1);
  });

  it('checks an upload and lets it be repeated', async () => {
    const id = randomUUID();
    await upload('a.txt', Buffer.from('a'), id);
    expect((await upload('a.txt', Buffer.from('a'), id)).body.duplicate).toBe(true);
    expect((await upload('a.txt', Buffer.from('b'), id)).status).toBe(409);
    expect((await upload('a.txt', Buffer.alloc(0))).body.error).toBe('empty_file');
    expect((await upload(' ', Buffer.from('a'))).body.error).toBe('invalid_name');
    const huge = await call('PUT', `/v1/files/${randomUUID()}?name=a`, {
      headers: { 'Content-Length': String(20 * 1024 * 1024 + 1) },
    }).catch(() => undefined);
    expect(huge?.status).toBe(413);
    expect(fs.readdirSync(path.join(dir, 'files'))).toEqual([id]);
  });

  it('deletes uploads no message came for', async () => {
    const { id } = (await upload('a.txt', Buffer.from('a'))).body;
    fs.writeFileSync(path.join(dir, 'files', 'part-cut-off.txt'), 'x');
    db.prepare("UPDATE local_chat_files SET created_at = '2026-01-01T00:00:00.000Z'").run();
    await channel.disconnect();
    channel = createChannel();
    await channel.connect();
    expect((await call('GET', `/v1/files/${id}`)).status).toBe(404);
    expect(fs.readdirSync(path.join(dir, 'files'))).toEqual([]);
  });

  it('asks the question even if its file is gone', async () => {
    const { id: file } = (await upload('a.txt', Buffer.from('a'))).body;
    fs.rmSync(path.join(dir, 'files', file));
    await call('POST', '/v1/messages', { body: { id: randomUUID(), text: 'x', files: [file] } });
    expect(received[0].content).not.toContain('File:');
    expect(received[0].content).toContain('Document: a.txt');
  });

  it('replaces a link the agent planted instead of writing through it', async () => {
    const { id: file } = (await upload('a.png', PNG)).body;
    const victim = path.join(dir, 'victim');
    fs.writeFileSync(victim, 'keep');
    fs.mkdirSync(path.join(dir, 'received'));
    fs.symlinkSync(victim, path.join(dir, 'received', `local-${file}.png`));
    await call('POST', '/v1/messages', { body: { id: randomUUID(), text: 'x', files: [file] } });
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
  });

  it('quotes the message a question replies to', async () => {
    await channel.sendMessage(JID, 'вариант А или Б');
    const [answer] = (await call('GET', '/v1/messages')).body.messages;
    const ask = (reply_to: string) =>
      call('POST', '/v1/messages', { body: { id: randomUUID(), text: 'второй', reply_to } });
    expect((await ask(randomUUID())).body.error).toBe('unknown_reply_to');
    expect((await ask(answer.id)).status).toBe(202);
    expect(received[0].content).toBe(
      `[In reply to Skoobi, ${answer.created_at}: "вариант А или Б"]\nвторой`,
    );
    expect((await call('GET', '/v1/messages')).body.messages[1].reply_to).toBe(answer.id);
  });
});

describe('history of another app', () => {
  const old = (role: string, text: string, day: number, extra = {}) => ({
    id: randomUUID(),
    role,
    text,
    created_at: `2026-11-0${day}T10:00:00Z`,
    ...extra,
  });
  const importAll = (messages: unknown[]) =>
    call('POST', '/v1/import', { body: { messages } });

  it('comes before own messages, once, and starts no work', async () => {
    await send('новый вопрос');
    const first = [old('owner', 'старый вопрос', 1), old('assistant', 'старый ответ', 1)];
    const second = [old('owner', 'ещё один', 2)];
    expect((await importAll(first)).body).toEqual({ imported: 2, duplicates: 0 });
    expect((await importAll([...first, ...second])).body).toEqual({ imported: 1, duplicates: 2 });
    const { messages } = (await call('GET', '/v1/messages')).body;
    expect(messages.map((m: { text: string }) => m.text)).toEqual([
      'старый вопрос',
      'старый ответ',
      'ещё один',
      'новый вопрос',
    ]);
    expect(messages[0]).toMatchObject({ created_at: '2026-11-01T10:00:00.000Z' });
    expect(messages[0].state).toBeUndefined();
    expect(received).toHaveLength(1);
    expect(engineHistory.import.mock.calls.flat(2).map((m: any) => m.content)).toEqual([
      'старый вопрос',
      'старый ответ',
      'ещё один',
    ]);
  });

  it('keeps private messages and file contents from the model', async () => {
    const { id: file } = (await upload('скан.pdf.txt', Buffer.from('тайна'))).body;
    await importAll([
      old('owner', 'личное', 1, { private: true }),
      old('owner', 'посмотри', 2, { files: [file] }),
    ]);
    expect(engineHistory.import.mock.calls.flat(2).map((m: any) => m.content)).toEqual([
      '[Document: скан.pdf.txt] посмотри',
    ]);
    const { messages } = (await call('GET', '/v1/messages')).body;
    expect(messages[0].text).toBe('личное');
    expect(messages[1].files[0].id).toBe(file);
  });

  it('adds nothing when one message is wrong or the engine refuses', async () => {
    const good = old('owner', 'a', 1);
    for (const [bad, error] of [
      [old('system', 'b', 1), 'invalid_role'],
      [{ ...old('owner', 'b', 1), created_at: '2999-01-01T00:00:00Z' }, 'invalid_created_at'],
      [{ ...old('owner', 'b', 1), created_at: 'вчера' }, 'invalid_created_at'],
      [old('owner', ' ', 1), 'empty_text'],
      [old('owner', 'b', 1, { private: 'yes' }), 'invalid_private'],
      [old('owner', 'b', 1, { files: [randomUUID()] }), 'unknown_file'],
      [good, 'invalid_id'],
    ] as const) {
      const reply = await importAll([good, bad]);
      expect([reply.status, reply.body.error]).toEqual([400, error]);
    }
    engineHistory.import.mockImplementation(() => {
      throw new Error('disk full');
    });
    expect((await importAll([good])).status).toBe(500);
    expect((await call('GET', '/v1/messages')).body.messages).toEqual([]);
  });
});

describe('clearing the chat', () => {
  it('notifies separate clients of a clear even across a restart, not a failed clear', async () => {
    const activity = async () => (await call('GET', '/v1/status')).body.activity;
    const first = await activity();
    await channel.sendMessage(JID, 'прошлое');
    const before = await activity();
    expect(before.historyRevision).toBe(first.historyRevision);

    turnControl.isBusy.mockReturnValue(true);
    expect((await call('DELETE', '/v1/messages')).status).toBe(409);
    expect((await activity()).historyRevision).toBe(before.historyRevision);
    turnControl.isBusy.mockReturnValue(false);
    expect((await call('DELETE', '/v1/messages')).status).toBe(200);
    const cleared = await activity();
    expect(cleared.historyRevision).not.toBe(before.historyRevision);

    await channel.disconnect();
    channel = createChannel();
    await channel.connect();
    await channel.sendMessage(JID, 'новое');
    const { body } = await call('GET', '/v1/messages?after=0');
    expect(body.activity.version).not.toBe(cleared.version);
    expect(body.activity.historyRevision).toBe(cleared.historyRevision);
    expect(body.messages.map((m: any) => m.text)).toEqual(['новое']);
  });

  it('rejects a late confirmation for an already cleared history', async () => {
    const { body } = await call('GET', '/v1/messages');
    const path = '/v1/messages?historyRevision=' + body.activity.historyRevision;
    expect((await call('DELETE', path)).status).toBe(200);
    await channel.sendMessage(JID, 'new conversation');
    const late = await call('DELETE', path);
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('history_changed');
    const page = await call('GET', '/v1/messages');
    expect(page.body.messages.map((message: { text: string }) => message.text))
      .toEqual(['new conversation']);
  });

  it('rejects a delayed retry and file from a cleared window', async () => {
    const { body } = await call('GET', '/v1/messages');
    const revision = 'historyRevision=' + body.activity.historyRevision;
    const message = { id: randomUUID(), text: 'сделай один раз' };
    const retry = () => call('POST', '/v1/messages?' + revision, { body: message });
    expect((await retry()).status).toBe(202);
    channel.turns.ended(JID, { state: 'done' });
    expect((await call('DELETE', '/v1/messages')).status).toBe(200);
    const late = await retry();
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('history_changed');
    expect(received).toHaveLength(1);
    const file = '/v1/files/' + randomUUID() + '?name=late.txt&' + revision;
    expect((await call('PUT', file, { raw: Buffer.from('a') })).status).toBe(409);
  });

  it('discards a file still arriving during a clear, including its partial data', async () => {
    const id = randomUUID();
    const raw = new PassThrough();
    const files = path.join(dir, 'files');
    const pending = call('PUT', '/v1/files/' + id + '?name=late.txt', {
      raw,
      headers: { 'Content-Length': '2' },
    });
    raw.write('a');
    try {
      await vi.waitFor(() => expect(fs.readdirSync(files)).toHaveLength(1));
      expect((await call('DELETE', '/v1/messages')).status).toBe(200);
    } finally {
      raw.end('b');
    }
    const late = await pending;
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('history_changed');
    expect(fs.readdirSync(files)).toEqual([]);
    expect((await call('GET', '/v1/files/' + id)).status).toBe(404);
  });

  it('waits for the work to end and then removes messages and files', async () => {
    const { id: file } = (await upload('a.png', PNG)).body;
    const body = { id: randomUUID(), text: 'x', files: [file] };
    const { seq } = (await call('POST', '/v1/messages', { body })).body;
    const own = path.join(dir, 'received', 'agent-notes.txt');
    fs.writeFileSync(own, 'mine');
    expect((await call('DELETE', '/v1/messages')).body).toEqual({ error: 'busy' });
    channel.turns.ended(JID, { state: 'done' });
    turnControl.isBusy.mockReturnValue(true);
    expect((await call('DELETE', '/v1/messages')).status).toBe(409);
    expect(engineHistory.clear).not.toHaveBeenCalled();

    turnControl.isBusy.mockReturnValue(false);
    expect((await call('DELETE', '/v1/messages')).body).toEqual({ cleared: true });
    expect(engineHistory.clear).toHaveBeenCalledOnce();
    expect((await call('GET', '/v1/messages')).body.messages).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'files'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'received'))).toEqual(['agent-notes.txt']);
    expect((await send('снова')).body.seq).toBeGreaterThan(seq);
  });

  it('keeps the chat when the engine could not forget it', async () => {
    await channel.sendMessage(JID, 'ответ');
    engineHistory.clear.mockImplementation(() => {
      throw new Error('locked');
    });
    expect((await call('DELETE', '/v1/messages')).status).toBe(500);
    expect((await call('GET', '/v1/messages')).body.messages).toHaveLength(1);
  });
});
