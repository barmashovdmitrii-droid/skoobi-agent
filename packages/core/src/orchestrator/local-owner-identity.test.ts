import fs from 'fs';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  LOCAL_OWNER_FOLDER,
  LOCAL_OWNER_JID,
} from '@skoobi/shared/local-chat';
import { createTelegramSenderIdentity } from '@skoobi/shared/telegram-identity';

import { validateScheduledMemoryBinding } from './memory-task-scope.js';
import { TenantRegistry } from './tenant-registry.js';
import type { RegisteredGroup, ScheduledTask } from './types.js';

const owner = (args: { chatId: string; fromId: string; botId?: string }) =>
  createTelegramSenderIdentity({
    ownerAllowlist: {
      telegram_user_ids: new Set(['700']),
      telegram_chat_ids: new Set(['700']),
    },
    ...args,
  }).is_owner_sender;

const group: RegisteredGroup = {
  name: 'Owner',
  folder: LOCAL_OWNER_FOLDER,
  trigger: '@Skoobi',
  added_at: '2026-01-01T00:00:00.000Z',
  requiresTrigger: false,
  isMain: true,
};

describe('owner of the chat on this device', () => {
  it('is an owner next to a Telegram allowlist that does not list it', () => {
    expect(owner({ botId: 'local', chatId: '1', fromId: '1' })).toBe(true);
    expect(owner({ botId: 'telegram_default', chatId: '700', fromId: '700' })).toBe(true);
  });

  it('is nobody in any other chat or under any other id', () => {
    expect(owner({ botId: 'telegram_default', chatId: '1', fromId: '1' })).toBe(false);
    expect(owner({ chatId: '1', fromId: '1' })).toBe(false);
    expect(owner({ botId: 'local', chatId: '1', fromId: '2' })).toBe(false);
    expect(owner({ botId: 'local', chatId: '-100', fromId: '1' })).toBe(false);
  });

  it('has its own owner tenant, separate from the Telegram one', () => {
    const registry = TenantRegistry.fromRegisteredGroups({
      [LOCAL_OWNER_JID]: group,
      'tg:1': { ...group, folder: 'telegram_main' },
    });
    const local = registry.resolveTelegramJid(LOCAL_OWNER_JID);
    expect(local).toMatchObject({ folder: LOCAL_OWNER_FOLDER, mode: 'owner', bot_id: 'local' });
    expect(registry.resolveTelegramJid('tg:1')?.tenant_id).not.toBe(local?.tenant_id);
  });

  it('keeps scheduled memory access while a Telegram allowlist is set', () => {
    fs.appendFileSync(process.env.CLAUDECLAW_ENV_FILE!, 'OWNER_TELEGRAM_USER_IDS=700\n');
    const db = new Database(':memory:');
    const bind = (jid: string) =>
      validateScheduledMemoryBinding(
        db,
        {
          id: 'task',
          group_folder: LOCAL_OWNER_FOLDER,
          chat_jid: jid,
          creator_authorization: 'owner_sender',
          creator_identity_id: 'telegram_user_1',
          creator_sender_id: '1',
        } as ScheduledTask,
        null,
        { [jid]: group },
        {
          sourceGroup: LOCAL_OWNER_FOLDER,
          creatorIdentityId: 'telegram_user_1',
          creatorSenderId: '1',
        },
      );
    expect(bind(LOCAL_OWNER_JID)).toMatchObject({ chatJid: LOCAL_OWNER_JID });
    expect(() => bind('tg:1')).toThrow('memory_task_owner_scope_unavailable');
    db.close();
  });
});
