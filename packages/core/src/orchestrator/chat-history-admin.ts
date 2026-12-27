// What the owner may do to the history of an app's own chat: bring it in from
// another app, and erase it. Memory records are separate (owner-memory.ts).
import fs from 'fs';
import path from 'path';

import type Database from 'better-sqlite3';

import { ASSISTANT_NAME } from './config.js';

export interface ImportedChatMessage {
  /** Id in `messages`; an id that is already there is skipped. */
  id: string;
  fromOwner: boolean;
  content: string;
  timestamp: string;
}

/**
 * Old messages become context and searchable history, never work: without an
 * ingestion position no run picks them up. They carry no sender identity
 * either, so none can serve as proof of something the owner said here.
 */
export function importChatMessages(
  db: Database.Database,
  chatJid: string,
  owner: { id: string; name: string },
  messages: readonly ImportedChatMessage[],
): void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO messages
       (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const withdraw = db.prepare(
    'DELETE FROM message_ingestion WHERE id = ? AND chat_jid = ?',
  );
  db.transaction(() => {
    for (const { id, fromOwner, content, timestamp } of messages) {
      const byAssistant = fromOwner ? 0 : 1;
      const { changes } = insert.run(
        id,
        chatJid,
        fromOwner ? owner.id : ASSISTANT_NAME,
        fromOwner ? owner.name : ASSISTANT_NAME,
        content,
        timestamp,
        byAssistant,
        byAssistant,
      );
      if (changes > 0) withdraw.run(id, chatJid);
    }
  }).immediate();
}

/** Codex keeps the conversation in these; settings and sign-in stay. */
const CODEX_CONVERSATION =
  /^(?:sessions|archived_sessions|generated_images|history\.jsonl|session_index\.jsonl|(?:state|logs)_\d+\.sqlite(?:-wal|-shm)?)$/;

/**
 * Forget the conversation of a chat no run is working in. The append-only
 * event journal and the service logs follow their own retention.
 */
export function clearChatHistory(
  db: Database.Database,
  chat: { jid: string; folder: string },
  dirs: { groupDir: string; codexHome: string },
): void {
  // Files first: the model must not resume a thread the chat no longer shows.
  // rmSync removes a planted symlink itself and never what it points to.
  for (const name of ['.codex-thread-id', '.codex-thread-meta.json', 'conversations']) {
    fs.rmSync(path.join(dirs.groupDir, name), { recursive: true, force: true });
  }
  const codexHome = fs.lstatSync(dirs.codexHome, { throwIfNoEntry: false });
  if (codexHome?.isDirectory()) {
    for (const name of fs.readdirSync(dirs.codexHome)) {
      if (!CODEX_CONVERSATION.test(name)) continue;
      fs.rmSync(path.join(dirs.codexHome, name), { recursive: true, force: true });
    }
  }
  db.transaction(() => {
    db.prepare('DELETE FROM message_metadata WHERE chat_jid = ?').run(chat.jid);
    db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(chat.jid);
    db.prepare('DELETE FROM router_state WHERE key = ?').run(
      'ready_text_final:' + JSON.stringify([chat.jid, chat.folder]),
    );
  }).immediate();
}
