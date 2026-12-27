import { readEnvFile } from '@skoobi/shared/env';

export const DEFAULT_LOCAL_CHAT_PORT = 3120;
/** 32 random bytes in base64url or hex; anything shorter is refused. */
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;

export type LocalChatConfig =
  | { state: 'disabled' }
  | { state: 'invalid'; reason: string }
  | { state: 'enabled'; port: number; token: string };

/**
 * Read from the instance .env only, never from process.env: the environment
 * is inherited by child processes, while .env is hidden from guest sandboxes.
 */
export function localChatConfigFromEnv(): LocalChatConfig {
  const env = readEnvFile([
    'SKOOBI_LOCAL_CHAT_ENABLED',
    'SKOOBI_LOCAL_CHAT_PORT',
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
  const rawPort = env.SKOOBI_LOCAL_CHAT_PORT;
  const port = rawPort === undefined ? DEFAULT_LOCAL_CHAT_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return {
      state: 'invalid',
      reason: 'SKOOBI_LOCAL_CHAT_PORT must be between 1024 and 65535',
    };
  }
  return { state: 'enabled', port, token };
}
