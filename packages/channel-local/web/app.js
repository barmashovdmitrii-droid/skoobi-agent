import { render } from './markdown.js';
import { errorText, language, texts } from './texts.js';

const KEY_NAME = 'skoobi-chat-key';
const PAGE = 50;
const WAIT_SECONDS = 25;
const RECONNECT_MS = 2000;
const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const PICTURE_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

const $ = (id) => document.getElementById(id);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `props` are element properties; `class` and `on` (click) are shorthands. */
function el(tag, { class: className, on, ...props } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  if (className) node.className = className;
  if (on) node.addEventListener('click', on);
  node.append(...children.filter((child) => child != null && child !== false));
  return node;
}

const button = (text, on, className) => el('button', { type: 'button', class: className, on }, text);

function showError(node, text) {
  node.textContent = text;
  node.hidden = !text;
}

// --- Requests ---------------------------------------------------------------

let key = localStorage.getItem(KEY_NAME);

class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function request(method, path, { json, body = json && JSON.stringify(json) } = {}) {
  const response = await fetch(path, {
    method,
    body,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({}));
  if (response.status === 401 && key) showGate();
  throw new ApiError(response.status, error);
}

const call = async (...args) => (await request(...args)).json();

// --- State ------------------------------------------------------------------

/** Server messages plus local pending messages and text-only drafts after a clear. */
const messages = new Map();
const nodes = new Map();
const turns = new Map();
let activity;
let historyRevision = null;
let newestSeq = 0;
let oldestSeq;
let hasOlder = false;
let loadingOlder = false;
/** Changes when the history is read anew, so that late answers are dropped. */
let epoch = 0;
let attachments = [];
let quoted;
let unread = 0;
let assistant = 'Skoobi';

const position = (message) => message.seq ?? Infinity;
const turnOf = (message) => turns.get(message.id) ?? message;

// --- Messages ---------------------------------------------------------------

const timeFormat = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat(language, {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

function dayName(date) {
  const day = (offset) => new Date(Date.now() - offset * 86_400_000).toDateString();
  if (date.toDateString() === day(0)) return texts.today;
  if (date.toDateString() === day(1)) return texts.yesterday;
  return dayFormat.format(date);
}

const pictureType = (name) => PICTURE_TYPES[name.split('.').pop().toLowerCase()];
const blobUrls = new Map();

/** Files need the key, so a plain link or picture address would not work. */
function fileUrl(file) {
  if (!blobUrls.has(file.id)) {
    const url = request('GET', `/v1/files/${file.id}`)
      .then((response) => response.blob())
      .then((blob) =>
        URL.createObjectURL(new Blob([blob], { type: pictureType(file.name) ?? 'application/octet-stream' })),
      );
    url.catch(() => blobUrls.delete(file.id));
    blobUrls.set(file.id, url);
  }
  return blobUrls.get(file.id);
}

async function download(file) {
  try {
    el('a', { href: await fileUrl(file), download: file.name }).click();
  } catch {
    showError($('composer-error'), texts.fileGone);
  }
}

function fileView(file) {
  const view = button('', () => download(file), 'file');
  view.title = file.name;
  const size = file.size < 1024 * 1024 ? `${Math.ceil(file.size / 1024)} KB` : `${(file.size / 1024 / 1024).toFixed(1)} MB`;
  view.append(el('span', { class: 'file-name' }, file.name), el('small', {}, size));
  if (pictureType(file.name)) {
    fileUrl(file).then(
      (src) => {
        const picture = el('img', { src, alt: file.name });
        picture.addEventListener('load', keepAtEnd);
        // A broken picture stays an ordinary file.
        picture.decode().then(
          () => {
            view.classList.add('picture');
            view.replaceChildren(picture);
            keepAtEnd();
          },
          () => {},
        );
      },
      () => {},
    );
  }
  return view;
}

function snippet(message) {
  const names = (message.files ?? []).map((file) => file.name).join(', ');
  return `${message.role === 'owner' ? texts.you : assistant}: ${message.text || names}`.slice(0, 200);
}

/** An answer right under its question does not need to repeat it. */
function quoteOf(message) {
  const source = message.reply_to && messages.get(message.reply_to);
  if (!source) return undefined;
  if (message.role === 'assistant') {
    const previous = sorted().filter((m) => m.role === 'owner' && position(m) < position(message)).at(-1);
    if (previous === source) return undefined;
  }
  return el('div', { class: 'quoted' }, snippet(source));
}

async function stopQuestion(id) {
  const started = epoch;
  try {
    const turn = await call('POST', `/v1/messages/${id}/stop`);
    if (started === epoch) applyTurn(turn);
  } catch (err) {
    if (started === epoch && !(err instanceof ApiError)) setOffline(true);
  }
}

function statusOf(message) {
  if (message.role !== 'owner') return undefined;
  if (message.local === 'sending') return el('div', { class: 'state' }, texts.sending);
  if (message.local === 'unsent' || message.local === 'draft') {
    const draft = message.local === 'draft';
    const reason = message.problem ? `${texts.unsent}. ${message.problem}` : `${texts.unsent}.`;
    return el(
      'div',
      { class: 'state failed' },
      (draft ? texts.unconfirmed : reason) + ' ',
      draft
        ? button(texts.restore, () => restoreDraft(message), 'link')
        : button(texts.retry, () => deliver(message), 'link'),
      ' ',
      button(texts.remove, () => forget(message), 'link'),
    );
  }
  const { state, error } = turnOf(message);
  if (state === 'queued') {
    const cancel = button(texts.cancelQuestion, () => stopQuestion(message.id), 'link');
    const text = error ? `${texts.onHold}: ${errorText(error)}. ${texts.willRetry} ` : `${texts.queued}. `;
    return el('div', { class: 'state' }, text, cancel);
  }
  if (state === 'failed') return el('div', { class: 'state failed' }, sentence(errorText(error)));
  return undefined;
}

const sentence = (text) => text[0].toUpperCase() + text.slice(1);

function messageView(message) {
  const created = new Date(message.created_at);
  const copy = button(texts.copy, async () => {
    await navigator.clipboard.writeText(message.text);
    copy.textContent = texts.copied;
    setTimeout(() => (copy.textContent = texts.copy), 1500);
  }, 'link');
  return el(
    'article',
    { class: `message ${message.role}` },
    el(
      'div',
      { class: 'bubble' },
      quoteOf(message),
      message.files?.length > 0 && el('div', { class: 'files' }, ...message.files.map(fileView)),
      message.text &&
        el('div', { class: 'text' }, ...(message.role === 'owner' ? [message.text] : render(message.text))),
    ),
    statusOf(message),
    el(
      'div',
      { class: 'tools' },
      el('time', { dateTime: message.created_at, title: created.toLocaleString(language) }, timeFormat.format(created)),
      !message.local && button(texts.reply, () => setQuote(message), 'link'),
      message.text && copy,
    ),
  );
}

const sorted = () => [...messages.values()].sort((a, b) => position(a) - position(b));

/** Only changed messages get a new element: a reader may be selecting text. */
function draw(changed = []) {
  for (const id of changed) nodes.delete(id);
  const list = [];
  let day;
  for (const message of sorted()) {
    const date = new Date(message.created_at);
    if (date.toDateString() !== day) {
      day = date.toDateString();
      const name = `day ${day}`;
      const node = nodes.get(name) ?? el('div', { class: 'day' });
      node.textContent = dayName(date);
      nodes.set(name, node);
      list.push(node);
    }
    if (!nodes.has(message.id)) nodes.set(message.id, messageView(message));
    list.push(nodes.get(message.id));
  }
  const parent = $('messages');
  const wanted = new Set(list);
  for (const node of [...parent.children]) if (!wanted.has(node)) node.remove();
  list.forEach((node, index) => {
    if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] ?? null);
  });
  $('empty').hidden = messages.size > 0;
}

function drawWorking() {
  const running = [...turns.values()].find((turn) => turn.state === 'running');
  const working = Boolean(running || activity?.working);
  $('working').hidden = !working;
  $('progress').textContent = activity?.progress || texts.working;
  $('stop').hidden = !running;
  $('stop').onclick = () => stopQuestion(running.id);
}

function applyTurn(turn) {
  const known = turns.get(turn.id);
  turns.set(turn.id, turn);
  if (known?.state === turn.state && known?.error === turn.error) return;
  if (messages.has(turn.id)) draw([turn.id]);
  drawWorking();
}

function addMessages(added) {
  for (const message of added) messages.set(message.id, message);
  draw(added.map((message) => message.id));
}

// --- Scrolling --------------------------------------------------------------

const scroller = $('scroller');
let atEnd = true;

function keepAtEnd() {
  if (atEnd) scroller.scrollTop = scroller.scrollHeight;
}

function toEnd() {
  atEnd = true;
  $('to-end').hidden = true;
  keepAtEnd();
}

async function loadOlder() {
  if (!hasOlder || loadingOlder) return;
  loadingOlder = true;
  const started = epoch;
  try {
    const page = await call('GET', `/v1/messages?limit=${PAGE}&before=${oldestSeq}`);
    if (started !== epoch) return;
    if (page.activity.historyRevision !== historyRevision) return resetHistory();
    const fromEnd = scroller.scrollHeight - scroller.scrollTop;
    hasOlder = page.messages.length === PAGE;
    oldestSeq = page.messages[0]?.seq ?? oldestSeq;
    addMessages(page.messages);
    scroller.scrollTop = scroller.scrollHeight - fromEnd;
  } catch {
    // The next scroll tries again.
  } finally {
    loadingOlder = false;
  }
}

scroller.addEventListener('scroll', () => {
  atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
  if (atEnd) $('to-end').hidden = true;
  if (scroller.scrollTop < 300) loadOlder();
});
new ResizeObserver(keepAtEnd).observe(scroller);
$('to-end').addEventListener('click', toEnd);

// --- Sending ----------------------------------------------------------------

function setQuote(message) {
  quoted = message;
  $('quote').hidden = !message;
  $('quote-text').textContent = message ? snippet(message) : '';
  if (message) $('text').focus();
}

function drawAttachments() {
  const list = $('attachments');
  list.hidden = attachments.length === 0;
  list.replaceChildren(
    ...attachments.map((item) => {
      const remove = button('×', () => {
        attachments = attachments.filter((other) => other !== item);
        drawAttachments();
      }, 'quiet');
      remove.setAttribute('aria-label', `${texts.remove}: ${item.file.name}`);
      return el('li', { class: item.uploaded ? '' : 'uploading' }, item.file.name, remove);
    }),
  );
  drawSend();
}

function drawSend() {
  $('attach').disabled = historyRevision === null;
  const ready = historyRevision !== null && attachments.every((item) => item.uploaded);
  $('send').disabled = !ready || (!$('text').value.trim() && attachments.length === 0);
}

function attach(files) {
  if (historyRevision === null) return showError($('composer-error'), texts.loading);
  showError($('composer-error'), '');
  for (const file of files) {
    if (attachments.length >= MAX_FILES) {
      showError($('composer-error'), texts.tooManyFiles);
      break;
    }
    if (file.size === 0 || file.size > MAX_FILE_BYTES) {
      showError($('composer-error'), `${texts.tooLarge} ${file.name}`);
      continue;
    }
    const item = { id: crypto.randomUUID(), file, uploaded: false };
    attachments.push(item);
    const params = new URLSearchParams({ name: file.name, historyRevision });
    request('PUT', `/v1/files/${item.id}?${params}`, { body: file }).then(
      () => {
        item.uploaded = true;
        drawAttachments();
      },
      (err) => {
        if (!attachments.includes(item)) return;
        if (err.code === 'history_changed') return resetHistory();
        attachments = attachments.filter((other) => other !== item);
        showError($('composer-error'), `${texts.uploadFailed} ${file.name}`);
        drawAttachments();
      },
    );
  }
  drawAttachments();
}

function forget(message) {
  messages.delete(message.id);
  draw([message.id]);
}

function restoreDraft(message) {
  const input = $('text');
  if (input.value || attachments.length || quoted) return showError($('composer-error'), texts.finishDraft);
  input.value = message.text;
  showError($('composer-error'), message.needsFiles ? texts.attachAgain : '');
  forget(message);
  resizeText();
  drawSend();
  input.focus();
}

/** The id stays the same on a retry, so the engine never runs it twice. */
async function deliver(message) {
  message.local = 'sending';
  message.problem = undefined;
  draw([message.id]);
  const started = epoch;
  try {
    const { seq } = await call('POST', `/v1/messages?historyRevision=${historyRevision}`, {
      json: {
        id: message.id,
        text: message.text,
        ...(message.files.length ? { files: message.files.map((file) => file.id) } : {}),
        ...(message.reply_to ? { reply_to: message.reply_to } : {}),
      },
    });
    if (started !== epoch) return;
    // The stream may have brought it already.
    if (messages.get(message.id) === message) {
      addMessages([{ ...message, local: undefined, seq, state: 'queued' }]);
    }
  } catch (err) {
    if (messages.get(message.id) !== message) return;
    if (err.code === 'history_changed') return resetHistory();
    message.local = 'unsent';
    // Typical for a quote or a file of a chat cleared in another window.
    if (err instanceof ApiError) message.problem = texts.failed;
    draw([message.id]);
  }
}

function submit() {
  drawSend();
  if ($('send').disabled) return;
  const message = {
    id: crypto.randomUUID(),
    role: 'owner',
    text: $('text').value.trim(),
    created_at: new Date().toISOString(),
    files: attachments.map(({ id, file }) => ({ id, name: file.name, size: file.size })),
    reply_to: quoted?.id,
  };
  messages.set(message.id, message);
  $('text').value = '';
  attachments = [];
  setQuote(undefined);
  showError($('composer-error'), '');
  resizeText();
  drawAttachments();
  deliver(message);
  toEnd();
}

function resizeText() {
  const text = $('text');
  text.style.height = 'auto';
  text.style.height = `${text.scrollHeight + 2}px`;
}

$('text').addEventListener('input', () => {
  resizeText();
  drawSend();
});
$('text').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  submit();
});
$('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  submit();
});
$('attach').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', (event) => {
  attach([...event.target.files]);
  event.target.value = '';
});
$('text').addEventListener('paste', (event) => {
  const files = [...event.clipboardData.files];
  if (files.length === 0) return;
  event.preventDefault();
  attach(files);
});
$('quote-remove').addEventListener('click', () => setQuote(undefined));
for (const type of ['dragover', 'drop']) {
  // Also outside the chat area: a missed drop would open the file instead.
  document.addEventListener(type, (event) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (type === 'drop' && !$('chat').hidden) attach([...event.dataTransfer.files]);
  });
}

// --- Memory -----------------------------------------------------------------

const memoryError = (err) =>
  err instanceof ApiError
    ? ({ looks_secret: texts.looksSecret, memory_full: texts.memoryFull }[err.code] ?? texts.failed)
    : texts.offline;

/** Runs one change and shows the list as the engine sees it afterwards. */
async function changeMemory(change) {
  try {
    await change();
    await drawMemory();
    return true;
  } catch (err) {
    showError($('memory-error'), memoryError(err));
    return false;
  }
}

function memoryEditor(item, node) {
  const input = el('textarea', { value: item.text, maxLength: 2000, rows: 3 });
  const always = el('input', { type: 'checkbox', checked: item.type === 'preference' });
  // Decisions and permission notes keep their type unless the box is used.
  let type;
  always.addEventListener('change', () => (type = always.checked ? 'preference' : 'fact'));
  node.replaceChildren(
    input,
    el('label', {}, always, ` ${texts.always}`),
    el(
      'div',
      { class: 'tools' },
      button(texts.save, () => {
        const text = input.value.trim();
        if (text) changeMemory(() => call('PATCH', `/v1/memory/${item.id}`, { json: { text, ...(type ? { type } : {}) } }));
      }, 'link'),
      button(texts.cancel, () => node.replaceWith(memoryView(item)), 'link'),
    ),
  );
  input.focus();
}

function memoryView(item) {
  const isProject = item.kind === 'project';
  const labels = [
    isProject ? texts.project : item.kind === 'note' && texts.note,
    item.type === 'preference' && texts.always.toLowerCase(),
    !isProject && item.project,
    new Date(item.updated_at).toLocaleDateString(language),
  ];
  const remove = button(texts.delete, () => {
    if (remove.dataset.sure) {
      changeMemory(() => call('DELETE', `/v1/memory/${item.id}`));
      return;
    }
    remove.dataset.sure = 'yes';
    remove.textContent = isProject ? texts.deleteProject : texts.deleteSure;
    remove.classList.add('failed');
  }, 'link');
  const node = el(
    'li',
    {},
    isProject && el('strong', {}, item.project),
    el('div', { class: 'text' }, item.text),
    el(
      'div',
      { class: 'tools' },
      el('span', {}, labels.filter(Boolean).join(' · ')),
      !isProject && button(texts.edit, () => memoryEditor(item, node), 'link'),
      remove,
    ),
  );
  return node;
}

async function drawMemory() {
  const { items } = await call('GET', '/v1/memory');
  showError($('memory-error'), '');
  $('memory-items').replaceChildren(
    ...(items.length ? items.map(memoryView) : [el('li', { class: 'empty' }, texts.memoryEmpty)]),
  );
}

$('open-memory').addEventListener('click', () => {
  $('memory').showModal();
  changeMemory(() => {});
});
$('memory-add').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = $('memory-text').value.trim();
  if (!text) return;
  const json = { id: crypto.randomUUID(), text, type: $('memory-always').checked ? 'preference' : 'fact' };
  if (await changeMemory(() => call('POST', '/v1/memory', { json }))) event.target.reset();
});

// --- Clearing ---------------------------------------------------------------

$('open-clear').addEventListener('click', () => {
  showError($('clear-error'), '');
  $('clear').showModal();
});
$('clear-confirm').addEventListener('click', async () => {
  const started = epoch;
  $('clear-confirm').disabled = true;
  try {
    await call('DELETE', `/v1/messages?historyRevision=${historyRevision}`);
    // The long poll may have seen the clear before this response.
    if (started === epoch) resetHistory();
  } catch (err) {
    if (started !== epoch) return;
    if (err.code === 'history_changed') {
      resetHistory();
      return;
    }
    const text = err.code === 'busy' ? texts.clearBusy : err instanceof ApiError ? texts.failed : texts.offline;
    showError($('clear-error'), text);
  } finally {
    $('clear-confirm').disabled = false;
  }
});
for (const node of document.querySelectorAll('[data-close]')) {
  node.addEventListener('click', () => node.closest('dialog').close());
}

// --- Connection -------------------------------------------------------------

function setOffline(offline) {
  $('offline').hidden = !offline;
  $('offline').textContent = offline ? texts.offline : '';
}

function setActivity(next) {
  activity = next;
  for (const turn of next.turns) applyTurn(turn);
  drawWorking();
}

function drawTitle() {
  document.title = unread > 0 ? `(${unread}) ${assistant}` : assistant;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  unread = 0;
  drawTitle();
});

function resetHistory() {
  // A confirmation in another window was for the previous chat.
  $('clear').close();
  epoch += 1;
  historyRevision = null;
  $('open-clear').disabled = true;
  activity = undefined;
  newestSeq = 0;
  oldestSeq = undefined;
  hasOlder = false;
  unread = 0;
  // Keep only unconfirmed local text. A lost acknowledgement is not a reason
  // to run a question again with its old id, files or quote in the new chat.
  let hadFiles = attachments.length > 0;
  for (const [id, message] of messages) {
    if (message.local && message.files?.length) hadFiles = true;
    if (message.local && message.text) {
      const { role, text, created_at } = message;
      const needsFiles = Boolean(message.needsFiles || message.files?.length);
      messages.set(id, { id, role, text, created_at, local: 'draft', needsFiles });
    } else {
      messages.delete(id);
    }
  }
  nodes.clear();
  turns.clear();
  for (const url of blobUrls.values()) url.then((value) => URL.revokeObjectURL(value), () => {});
  blobUrls.clear();
  setQuote(undefined);
  attachments = [];
  drawAttachments();
  if (hadFiles) showError($('composer-error'), texts.attachAgain);
  drawTitle();
  drawWorking();
  draw();
  toEnd();
}

async function readHistory() {
  const started = epoch;
  const page = await call('GET', `/v1/messages?limit=${PAGE}`);
  if (started !== epoch) return;
  historyRevision = page.activity.historyRevision;
  drawSend();
  $('open-clear').disabled = false;
  newestSeq = page.messages.at(-1)?.seq ?? 0;
  oldestSeq = page.messages[0]?.seq;
  hasOlder = page.messages.length === PAGE;
  addMessages(page.messages);
  setActivity(page.activity);
  toEnd();
}

async function follow() {
  for (;;) {
    const started = epoch;
    try {
      if (historyRevision === null) {
        await readHistory();
        setOffline(false);
        continue;
      }
      // Probe immediately on reconnect, even when there are no new messages.
      const wait = activity ? WAIT_SECONDS : 0;
      const seen = activity ? `&activity=${encodeURIComponent(activity.version)}` : '';
      const page = await call('GET', `/v1/messages?after=${newestSeq}&wait=${wait}${seen}`);
      if (started !== epoch) continue;
      setOffline(false);
      // A clear in any browser invalidates both the cursor and pending uploads.
      if (page.activity.historyRevision !== historyRevision) {
        resetHistory();
        continue;
      }
      if (page.messages.length > 0) {
        newestSeq = page.messages.at(-1).seq;
        addMessages(page.messages);
        const answers = page.messages.filter((message) => message.role === 'assistant').length;
        if (document.hidden) unread += answers;
        drawTitle();
        if (!atEnd && answers > 0) $('to-end').hidden = false;
      }
      setActivity(page.activity);
      keepAtEnd();
    } catch {
      if (!key) return;
      setOffline(true);
      // After a restart the versions start anew.
      activity = undefined;
      await pause(RECONNECT_MS);
    }
  }
}

// --- Start ------------------------------------------------------------------

function showGate() {
  key = null;
  localStorage.removeItem(KEY_NAME);
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('chat').hidden = true;
  $('gate').hidden = false;
}

/** The link from `skoobi chat window` ends in a ticket that works once. */
async function redeemTicket() {
  const ticket = location.hash.slice(1);
  if (!ticket) return;
  history.replaceState(null, '', '/');
  try {
    const session = await fetch('/v1/window/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    if (session.ok) {
      ({ key } = await session.json());
      localStorage.setItem(KEY_NAME, key);
    }
  } catch {
    // An older key may still work; otherwise the page explains what to do.
  }
}

async function start() {
  document.documentElement.lang = language;
  for (const node of document.querySelectorAll('[data-text]')) node.textContent = texts[node.dataset.text];
  for (const node of document.querySelectorAll('[data-placeholder]')) {
    node.placeholder = texts[node.dataset.placeholder];
    node.setAttribute('aria-label', node.placeholder);
  }
  for (const node of document.querySelectorAll('[data-label]')) {
    node.title = texts[node.dataset.label];
    node.setAttribute('aria-label', node.title);
  }
  await redeemTicket();
  if (!key) {
    showGate();
    return;
  }
  $('open-clear').disabled = true;
  $('chat').hidden = false;
  drawSend();
  for (;;) {
    try {
      ({ assistant } = await call('GET', '/v1/status'));
      $('assistant').textContent = assistant;
      drawTitle();
      await readHistory();
      break;
    } catch {
      if (!key) return;
      setOffline(true);
      await pause(RECONNECT_MS);
    }
  }
  setOffline(false);
  $('text').focus();
  await follow();
}

// A second link pasted into an open window only changes the hash.
window.addEventListener('hashchange', () => location.reload());
start();
