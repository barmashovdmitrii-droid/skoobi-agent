import path from 'path';

import { readEnvFile } from '@skoobi/shared/env';

export const DEFAULT_LOCAL_CHAT_PORT = 3120;
/** 32 random bytes in base64url or hex; anything shorter is refused. */
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;

/** sun_path holds 104 bytes on macOS and 108 on Linux, with the final zero. */
const MAX_SOCKET_PATH_BYTES = 103;

export type LocalChatAddress = { port: number } | { socketPath: string };

export type LocalChatConfig =
  | { state: 'disabled' }
  | { state: 'invalid'; reason: string }
  | { state: 'enabled'; address: LocalChatAddress; token: string };

/**
 * Read from the instance .env only, never from process.env: the environment
 * is inherited by child processes, while .env is hidden from guest sandboxes.
 */
export function localChatConfigFromEnv(): LocalChatConfig {
  const env = readEnvFile([
    'SKOOBI_LOCAL_CHAT_ENABLED',
    'SKOOBI_LOCAL_CHAT_PORT',
    'SKOOBI_LOCAL_CHAT_SOCKET',
    'SKOOBI_LOCAL_CHAT_TOKEN',
  ]);
  if (!/^(?:1|true|yes|on)$/i.test(env.SKOOBI_LOCAL_CHAT_ENABLED ?? '')) {
    return { state: 'disabled' };
  }
  const token = env.SKOOBI_LOCAL_CHAT_TOKEN ?? '';
  if (!TOKEN.test(token)) {
    return {
      state: 'invalid',
      reason: 'SKOOBI_LOCAL_CHAT_TOKEN is missing or too short',
    };
  }
  const socketPath = env.SKOOBI_LOCAL_CHAT_SOCKET;
  if (socketPath) {
    if (
      !path.isAbsolute(socketPath) ||
      Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES
    ) {
      return {
        state: 'invalid',
        reason: `SKOOBI_LOCAL_CHAT_SOCKET must be an absolute path of at most ${MAX_SOCKET_PATH_BYTES} bytes`,
      };
    }
    return { state: 'enabled', address: { socketPath }, token };
  }
  const rawPort = env.SKOOBI_LOCAL_CHAT_PORT;
  const port = rawPort === undefined ? DEFAULT_LOCAL_CHAT_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return {
      state: 'invalid',
      reason: 'SKOOBI_LOCAL_CHAT_PORT must be between 1024 and 65535',
    };
  }
  return { state: 'enabled', address: { port }, token };
}
