// Registers the local chat with the engine (side effect of the import).
import path from 'path';

import { registerChannel } from '@skoobi/core/channel-registry';
import { ASSISTANT_NAME, STORE_DIR } from '@skoobi/core/config';
import { getDb } from '@skoobi/core/db';
import { logger } from '@skoobi/shared/logger';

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
  if (!opts.registerGroup || !opts.turnControl) {
    throw new Error('Local chat needs a host that registers groups and runs turns');
  }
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
    registerGroup: opts.registerGroup,
    turnControl: opts.turnControl,
  });
});
