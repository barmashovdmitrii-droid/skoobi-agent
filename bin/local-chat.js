// Terminal client of the chat on this device (packages/channel-local).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import readline from 'node:readline';

const WAIT_SECONDS = 25;
const RECONNECT_MS = 2000;

export class LocalChatError extends Error {}

function request(settings, method, route, body, signal) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        ...(settings.socketPath
          ? { socketPath: settings.socketPath }
          : { host: '127.0.0.1', port: settings.port }),
        method,
        path: route,
        signal,
        timeout: (WAIT_SECONDS + 15) * 1000,
        headers: {
          Authorization: `Bearer ${settings.token}`,
          ...(payload === undefined
            ? {}
            : {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }),
        },
      },
      (res) => {
        const chunks = [];
        res.on('error', reject);
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          let data;
          try {
            data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new LocalChatError('The local chat port answers, but not as Skoobi'));
            return;
          }
          if (res.statusCode === 401) {
            reject(
              new LocalChatError(
                'The running service has another chat key; run: skoobi restart',
              ),
            );
          } else if (res.statusCode >= 400) {
            reject(new LocalChatError(`Local chat refused: ${data.error}`));
          } else resolve(data);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Text from the agent may quote anything; keep it from driving the terminal. */
function printable(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function format(message, assistant) {
  const who = message.role === 'owner' ? 'You' : assistant;
  const files = (message.files ?? []).map((file) => `[file: ${file.name}] `).join('');
  return printable(`${who}: ${files}${message.text}`);
}

export async function localChatStatus(settings) {
  return request(settings, 'GET', '/v1/status');
}

async function connect(settings) {
  try {
    return await localChatStatus(settings);
  } catch (err) {
    if (err instanceof LocalChatError) throw err;
    throw new LocalChatError(
      'Skoobi is not reachable on this device; run: skoobi start',
    );
  }
}

function browserCommand(url) {
  if (process.platform === 'darwin') return ['open', url];
  // WSL has no desktop of its own: the page opens in the Windows browser.
  if (/microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'))) {
    return ['powershell.exe', '-NoProfile', '-Command', `Start-Process '${url}'`];
  }
  return ['xdg-open', url];
}

function openBrowser(url) {
  return new Promise((resolve) => {
    const [command, ...args] = browserCommand(url);
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => resolve(false));
    child.on('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

/** The link works once and for two minutes, so it is safe to print. */
export async function openChatWindow(settings, open = openBrowser) {
  if (settings.socketPath) {
    throw new LocalChatError(
      'The chat window needs a port, and this chat uses a socket (SKOOBI_LOCAL_CHAT_SOCKET)',
    );
  }
  await connect(settings);
  const { ticket } = await request(settings, 'POST', '/v1/window', {});
  const url = `http://127.0.0.1:${settings.port}/#${ticket}`;
  const opened = await open(url);
  console.log(
    `${opened ? 'The chat window is opening. If it does not appear, open' : 'Open'} this link within two minutes:`,
  );
  console.log(url);
}

function waitRoute(after, activity) {
  const seen = activity ? `&activity=${encodeURIComponent(activity.version)}` : '';
  return `/v1/messages?after=${after}&wait=${WAIT_SECONDS}${seen}`;
}

/** Send one message, print the answer and stop once the agent is done. */
export async function askLocalChat(settings, text, print = console.log) {
  const { assistant } = await connect(settings);
  const sent = await request(settings, 'POST', '/v1/messages', {
    id: randomUUID(),
    text,
  });
  let after = sent.seq;
  let activity;
  for (;;) {
    const page = await request(settings, 'GET', waitRoute(after, activity));
    activity = page.activity;
    for (const message of page.messages) {
      after = message.seq;
      if (message.role === 'assistant') print(format(message, assistant));
    }
    const turn = activity.turns.find(({ id }) => id === sent.id);
    // Queued with an error: the agent said so and tries again by itself.
    const waiting = turn?.state === 'queued' && !turn.error;
    if (waiting || turn?.state === 'running') continue;
    // The turn may have ended between its last message and this page.
    const rest = await request(settings, 'GET', `/v1/messages?after=${after}`);
    if (rest.messages.length > 0) {
      activity = undefined;
      continue;
    }
    if (turn?.error) {
      throw new LocalChatError(
        turn.state === 'failed'
          ? `No answer: ${turn.error}`
          : `No answer yet: ${turn.error}; the question stays in the queue`,
      );
    }
    return;
  }
}

/** Interactive chat: history first, then the conversation until Ctrl+D. */
export async function openLocalChat(settings) {
  const { assistant } = await connect(settings);
  const history = await request(settings, 'GET', '/v1/messages?limit=20');
  let after = 0;
  for (const message of history.messages) {
    after = message.seq;
    console.log(format(message, assistant));
  }
  console.log('Type a message and press Enter. Ctrl+D closes the chat.');

  const terminal = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '> ',
  });
  const stop = new AbortController();
  const sentHere = new Set();
  const show = (line) => {
    readline.clearLine(process.stdout, 0);
    process.stdout.write(`\r${line}\n`);
    terminal.prompt(true);
  };

  const listen = (async () => {
    let activity;
    while (!stop.signal.aborted) {
      try {
        const page = await request(
          settings,
          'GET',
          waitRoute(after, activity),
          undefined,
          stop.signal,
        );
        activity = page.activity;
        for (const message of page.messages) {
          after = message.seq;
          if (!sentHere.delete(message.id)) show(format(message, assistant));
        }
      } catch (err) {
        if (stop.signal.aborted) return;
        if (err instanceof LocalChatError) show(err.message);
        activity = undefined;
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
      }
    }
  })();

  terminal.prompt();
  for await (const line of terminal) {
    const text = line.trim();
    if (text) {
      const id = randomUUID();
      sentHere.add(id);
      try {
        await request(settings, 'POST', '/v1/messages', { id, text });
      } catch (err) {
        sentHere.delete(id);
        show(
          `Not sent: ${err instanceof LocalChatError ? err.message : 'Skoobi is not reachable'}`,
        );
      }
    }
    terminal.prompt();
  }
  stop.abort();
  await listen;
}
