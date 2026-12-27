import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearChatHistory, importChatMessages } from './chat-history-admin.js';
import {
  INITIAL_INGESTION_CURSOR,
  _initTestDatabase,
  getDb,
  getMessagesSince,
  getRecentConversationMessages,
  getRouterState,
  setRouterState,
  storeChatMetadata,
  storeMessage,
} from './db.js';

const JID = 'tg:local:1';
const OWNER = { id: '1', name: 'Owner' };
let dir: string;

beforeEach(() => {
  _initTestDatabase();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skoobi-chat-history-'));
  for (const jid of [JID, 'tg:5']) storeChatMetadata(jid, '2026-11-01T00:00:00.000Z');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const question = (jid: string, id: string) =>
  storeMessage({
    id,
    chat_jid: jid,
    sender: '1',
    sender_name: 'Owner',
    content: `вопрос ${id}`,
    timestamp: '2026-12-01T00:00:00.000Z',
    is_from_me: false,
  });

const old = (id: string, fromOwner: boolean, day: number) => ({
  id,
  fromOwner,
  content: `старое ${id}`,
  timestamp: `2026-11-0${day}T00:00:00.000Z`,
});

const recent = (jid = JID) => getRecentConversationMessages(jid, '').map((m) => m.id);

describe('imported messages', () => {
  it('are context in order of their dates and never work', () => {
    question(JID, 'new');
    importChatMessages(getDb(), JID, OWNER, [old('a', true, 1), old('b', false, 2)]);
    importChatMessages(getDb(), JID, OWNER, [old('a', true, 1)]);
    expect(recent()).toEqual(['a', 'b', 'new']);
    expect(getMessagesSince(JID, INITIAL_INGESTION_CURSOR, 'Skoobi').map((m) => m.id)).toEqual(['new']);
    const [asked, answered] = getRecentConversationMessages(JID, '');
    expect(asked.sender_identity).toBeUndefined();
    expect(Boolean(asked.is_bot_message)).toBe(false);
    expect(Boolean(answered.is_bot_message)).toBe(true);
  });

  it('do not withdraw a message that is already there', () => {
    question(JID, 'new');
    importChatMessages(getDb(), JID, OWNER, [old('new', true, 1)]);
    expect(getMessagesSince(JID, INITIAL_INGESTION_CURSOR, 'Skoobi').map((m) => m.id)).toEqual(['new']);
  });
});

describe('clearing', () => {
  it('forgets this conversation only and keeps memory and sign-in', () => {
    question(JID, 'mine');
    question('tg:5', 'other');
    const key = `ready_text_final:${JSON.stringify([JID, 'local_owner'])}`;
    setRouterState(key, '{}');
    const groupDir = path.join(dir, 'group');
    const codexHome = path.join(dir, 'codex');
    const kept = [
      path.join(groupDir, 'memory', 'a.md'),
      path.join(codexHome, 'auth.json'),
      path.join(codexHome, 'config.toml'),
    ];
    const forgotten = [
      path.join(groupDir, '.codex-thread-id'),
      path.join(groupDir, '.codex-thread-meta.json'),
      path.join(groupDir, 'conversations', 'a.md'),
      path.join(codexHome, 'sessions', '2026', 'rollout.jsonl'),
      path.join(codexHome, 'history.jsonl'),
      path.join(codexHome, 'state_5.sqlite-wal'),
    ];
    for (const file of [...kept, ...forgotten]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    }
    const clear = () =>
      clearChatHistory(getDb(), { jid: JID, folder: 'local_owner' }, { groupDir, codexHome });
    clear();
    clear();
    expect(recent()).toEqual([]);
    expect(recent('tg:5')).toEqual(['other']);
    expect(getRouterState(key)).toBeUndefined();
    expect(kept.every((file) => fs.existsSync(file))).toBe(true);
    expect(forgotten.some((file) => fs.existsSync(file))).toBe(false);
  });

  it('works for a chat Codex has not served yet', () => {
    clearChatHistory(
      getDb(),
      { jid: JID, folder: 'local_owner' },
      { groupDir: path.join(dir, 'none'), codexHome: path.join(dir, 'none') },
    );
    expect(recent()).toEqual([]);
  });
});
