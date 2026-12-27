// Registers the local chat with the engine (side effect of the import).
import path from 'path';

import { registerChannel } from '@skoobi/core/channel-registry';
import { clearChatHistory, importChatMessages } from '@skoobi/core/chat-history-admin';
import { ASSISTANT_NAME, DATA_DIR, STORE_DIR } from '@skoobi/core/config';
import { getDb } from '@skoobi/core/db';
import { OwnerMemory } from '@skoobi/core/owner-memory';
import { codexHomeDirFor } from '@skoobi/core/runtimes/sandbox-runner';
import { resolveGroupFolderPath } from '@skoobi/shared/group-folder';
import {
  LOCAL_OWNER_FOLDER,
  LOCAL_OWNER_ID,
  LOCAL_OWNER_JID,
} from '@skoobi/shared/local-chat';
import { logger } from '@skoobi/shared/logger';
import { defaultTelegramIdentityId } from '@skoobi/shared/telegram-jid';

import { localChatConfigFromEnv } from './config.js';
import { LocalChannel } from './local-channel.js';
import { LocalChatTranscript } from './transcript.js';

registerChannel('local', (opts) => {
  const config = localChatConfigFromEnv();
  if (config.state === 'disabled') return null;
  if (config.state === 'invalid') {
    logger.error(
      { reason: config.reason },
      'Local chat is not started; run `skoobi chat enable`',
    );
    return null;
  }
  const { registerGroup, turnControl, tenantRegistry } = opts;
  if (!registerGroup || !turnControl || !tenantRegistry) {
    throw new Error('Local chat needs a host that registers groups and runs turns');
  }
  const groupDir = resolveGroupFolderPath(LOCAL_OWNER_FOLDER);
  return new LocalChannel({
    address: config.address,
    token: config.token,
    assistantName: ASSISTANT_NAME,
    // store/ is denied to guest sandboxes, so the files are out of their reach.
    transcript: new LocalChatTranscript(
      getDb(),
      path.join(STORE_DIR, 'local-chat-files'),
    ),
    onMessage: opts.onMessage,
    onChatMetadata: opts.onChatMetadata,
    registeredGroups: opts.registeredGroups,
    registerGroup,
    turnControl,
    receivedDir: path.join(groupDir, 'received'),
    engineHistory: {
      import: (messages) =>
        importChatMessages(
          getDb(),
          LOCAL_OWNER_JID,
          { id: LOCAL_OWNER_ID, name: 'Owner' },
          messages,
        ),
      clear: () =>
        clearChatHistory(
          getDb(),
          { jid: LOCAL_OWNER_JID, folder: LOCAL_OWNER_FOLDER },
          { groupDir, codexHome: codexHomeDirFor(LOCAL_OWNER_FOLDER) },
        ),
    },
    // The scope a question gets, resolved the same way at the time of use.
    memory: () => {
      const tenant = tenantRegistry().resolveTelegramJid(LOCAL_OWNER_JID);
      if (!tenant) throw new Error('The local chat has no tenant yet');
      return new OwnerMemory({
        db: getDb(),
        scope: {
          chatJid: LOCAL_OWNER_JID,
          identityId: defaultTelegramIdentityId(LOCAL_OWNER_ID),
          tenantId: tenant.tenant_id,
        },
        groupFolder: LOCAL_OWNER_FOLDER,
        groupDir,
        dataDir: DATA_DIR,
      });
    },
  });
});
