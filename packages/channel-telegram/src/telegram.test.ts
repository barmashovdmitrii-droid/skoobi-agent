import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { OperationTraceObserver } from '@skoobi/shared/operation-trace';
import { MediaIntakePersistenceError, type MediaIntakeAdapter } from '@skoobi/shared/media-intake';
import {
  _resetNotedSecretRequests,
  noteBotTextForSecretRequests,
} from '@skoobi/shared/chat-secrets';
import {
  resetInstanceProfileForTests,
  setInstanceProfileForTests,
} from '@skoobi/shared/instance-profile';

// --- Mocks ---

// Mock env reader (used by the factory, not needed in unit tests)
vi.mock('@skoobi/shared/env', () => ({ readEnvFile: vi.fn(() => ({})) }));

// Mock channel config (пакетная реплика core-config, волна 7c)
vi.mock('./channel-config.js', () => ({
  ASSISTANT_NAME: 'skoobi_bot',
  DATA_DIR: '/tmp/claudeclaw-telegram-test-data',
  DEFAULT_RUNTIME: 'sandbox',
  GROUPS_DIR: '/tmp/claudeclaw-telegram-test-groups',
  TIMEZONE: 'Asia/Almaty',
  TRIGGER_PATTERN: /^@skoobi_bot(?![\p{L}\p{M}\p{N}_-])/iu,
}));

// group-folder живёт в @skoobi/shared (волна 7a) и выводит GROUPS_DIR из
// process.cwd(), а не из config — мокаем на ту же тестовую базу, что и
// channel-config выше.
vi.mock('@skoobi/shared/group-folder', () => ({
  isValidGroupFolder: (folder: string) =>
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(folder),
  assertValidGroupFolder: () => {},
  resolveGroupFolderPath: (folder: string) =>
    `/tmp/claudeclaw-telegram-test-groups/${folder}`,
  resolveGroupIpcPath: (folder: string) =>
    `/tmp/claudeclaw-telegram-test-data/ipc/${folder}`,
}));

// Mock logger
const loggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@skoobi/shared/logger', () => ({
  logger: loggerMock,
}));

const execFileMock = vi.hoisted(() =>
  vi.fn((file: string, args: any, options: any, callback?: any) => {
    const cb = typeof options === 'function' ? options : callback;
    cb?.(null, '', '');
    return {} as any;
  }),
);

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: execFileMock,
}));

// Host-фейки: с волны 7c канал получает БД-чтения/события/квоту/приватный
// админ-режим/подпись фото через инжектируемый TelegramChannelHost, а не через
// импорты ядра — тесты собирают host из этих же hoisted-моков (testHost()).
const hostDbMock = vi.hoisted(() => ({
  knownChatNames: vi.fn(
    () => [] as Array<{ jid: string; name: string | null }>,
  ),
  statsUsersToday: vi.fn(),
  statsTotalsToday: vi.fn(),
  chatsLastSeen: vi.fn(),
  messagesToday: vi.fn(() => 0),
}));

const eventStoreMock = vi.hoisted(() => ({
  recordTenantEvent: vi.fn(),
}));

vi.mock('./video-telegram.js', () => ({
  processTelegramVideoFile: vi.fn(),
  processTelegramVideoNote: vi.fn(),
}));

vi.mock('./photo-telegram.js', () => ({
  downloadTelegramPhoto: vi.fn(),
}));

vi.mock('./audio-telegram.js', () => ({
  downloadTelegramAudio: vi.fn(),
}));

vi.mock('@skoobi/voice-stt', () => ({
  transcribeAudioFile: vi.fn(),
}));

vi.mock('./document-telegram.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./document-telegram.js')>();
  return {
    ...actual,
    processTelegramDocument: vi.fn(),
  };
});

const adminStorageMock = vi.hoisted(() => ({
  pinLastMedia: vi.fn(),
  storageForFolder: vi.fn(),
  storageOverview: vi.fn(),
}));
vi.mock('./admin-storage.js', () => adminStorageMock);

// --- Grammy mock ---

type Handler = (...args: any[]) => any;

const botRef = vi.hoisted(() => ({ current: null as any }));
// When set, the mock bot.start() rejects (modeling grammy startup failure such
// as a revoked token / 401) instead of invoking onStart. Reset in beforeEach.
// postStartError models a fatal polling error that grammy rethrows AFTER
// onStart has already fired (e.g. a 409 Conflict or 401 mid-flight): onStart
// runs, connect() resolves, then start()'s promise rejects (finding #18).
const botControl = vi.hoisted(() => ({
  startError: null as any,
  postStartError: null as any,
  // J12: how many upcoming setMyCommands calls fail (no network at boot).
  setMyCommandsFailures: 0,
  // J12: custom setMyCommands behaviour (e.g. a 400 for one chat).
  setMyCommandsImpl: null as null | ((...args: any[]) => Promise<unknown>),
  // W41: start() never reaches onStart (getMe retried without network).
  startHangs: false,
  // W41: API transformers the channel installs via bot.api.config.use().
  transformers: [] as any[],
}));

vi.mock('grammy', () => ({
  Bot: class MockBot {
    token: string;
    commandHandlers = new Map<string, Handler>();
    callbackQueryHandlers: Array<{ trigger: any; handler: Handler }> = [];
    filterHandlers = new Map<string, Handler[]>();
    errorHandler: Handler | null = null;

    api = {
      sendMessage: vi.fn().mockResolvedValue(undefined),
      sendPhoto: vi.fn().mockResolvedValue(undefined),
      sendDocument: vi.fn().mockResolvedValue(undefined),
      sendChatAction: vi.fn().mockResolvedValue(undefined),
      setMyCommands: vi.fn(async (...args: any[]) => {
        if (botControl.setMyCommandsImpl) {
          return botControl.setMyCommandsImpl(...args);
        }
        if (botControl.setMyCommandsFailures > 0) {
          botControl.setMyCommandsFailures -= 1;
          throw new Error('Network request for setMyCommands failed');
        }
        return true;
      }),
      setMessageReaction: vi.fn().mockResolvedValue(true),
      config: {
        use: vi.fn((transformer: any) => {
          botControl.transformers.push(transformer);
        }),
      },
    };

    constructor(token: string) {
      this.token = token;
      botRef.current = this;
    }

    command(name: string, handler: Handler) {
      this.commandHandlers.set(name, handler);
    }

    callbackQuery(trigger: any, handler: Handler) {
      this.callbackQueryHandlers.push({ trigger, handler });
    }

    on(filter: string, handler: Handler) {
      const existing = this.filterHandlers.get(filter) || [];
      existing.push(handler);
      this.filterHandlers.set(filter, existing);
    }

    catch(handler: Handler) {
      this.errorHandler = handler;
    }

    start(opts: { onStart: (botInfo: any) => void }) {
      if (botControl.startError) {
        // grammy's start() rejects when startup fails before onStart fires.
        return Promise.reject(botControl.startError);
      }
      if (botControl.startHangs) return new Promise<void>(() => {});
      opts.onStart({ username: 'skoobi_bot', id: 12345 });
      if (botControl.postStartError) {
        // grammy rethrows a fatal polling error (409 Conflict, 401) AFTER
        // onStart fired; the long-poll loop is then permanently dead.
        return Promise.reject(botControl.postStartError);
      }
      // grammy's start() resolves only when the bot stops; model that as a
      // promise that stays pending for the lifetime of the connection.
      return new Promise<void>(() => {});
    }

    stop() {}
  },
  InputFile: class MockInputFile {
    path: string;

    constructor(path: string) {
      this.path = path;
    }
  },
}));

import {
  encodeMarkdownLinkParens,
  escapeIntraWordMarkdown,
  collectStatusServices,
  instanceProfileProblemRu,
  formatUptimeRu,
  normalizeMarkdownForTelegram,
  normalizeTelegramBlocks,
  isTelegramTransientSendError,
  plainTelegramText,
  splitTelegramText,
  isHandledBotCommand,
  readSkoobiEngineRuntimeStatus,
  retentionScriptPath,
  selftestScriptCandidates,
  selftestScriptInstalled,
  TelegramChannel,
  TelegramChannelOpts,
  TelegramMultiBotChannel,
  telegramMessageTimestamp,
  TYPING_MAX_DURATION_MS,
} from './telegram.js';
import {
  processTelegramVideoFile,
  processTelegramVideoNote,
} from './video-telegram.js';
import { processTelegramDocument } from './document-telegram.js';
import { downloadTelegramPhoto } from './photo-telegram.js';
import { downloadTelegramAudio } from './audio-telegram.js';
import { transcribeAudioFile } from '@skoobi/voice-stt';

describe('retentionScriptPath', () => {
  it('resolves the root retention script from a built Telegram package', () => {
    expect(
      retentionScriptPath(
        'file:///opt/skoobi/app/packages/channel-telegram/dist/telegram.js',
      ),
    ).toBe('/opt/skoobi/app/dist/scripts/retention.js');
  });
});

describe('telegramMessageTimestamp', () => {
  it('keeps same-second Telegram messages strictly ordered by message id', () => {
    const first = telegramMessageTimestamp({
      message: { date: 1_784_000_000, message_id: 41 },
    });
    const second = telegramMessageTimestamp({
      message: { date: 1_784_000_000, message_id: 42 },
    });

    expect(first).toBe('2026-07-14T03:33:20.500000000000041Z');
    expect(second).toBe('2026-07-14T03:33:20.500000000000042Z');
    expect(second > first).toBe(true);
    expect(new Date(first).getTime()).toBe(1_784_000_000_500);
  });
});

// --- Test helpers ---

function testHost() {
  return {
    knownChatNames: hostDbMock.knownChatNames,
    statsUsersToday: hostDbMock.statsUsersToday,
    statsTotalsToday: hostDbMock.statsTotalsToday,
    chatsLastSeen: hostDbMock.chatsLastSeen,
    messagesToday: hostDbMock.messagesToday,
    recordTenantEvent: eventStoreMock.recordTenantEvent,
    // Env-зависимые фейки повторяют семантику core private-admin: тесты
    // включают режим через SKOOBI_PRIVATE_ADMIN_MODE, доступ — по
    // owner-allowlist + SKOOBI_PRIVATE_ADMIN_TELEGRAM_USER_IDS.
    privateAdminModeEnabled: () =>
      /^(1|true|yes|on)$/i.test(process.env.SKOOBI_PRIVATE_ADMIN_MODE || ''),
    isPrivateAdminTelegramUser: ({
      telegramUserId,
      ownerAllowlist,
    }: {
      telegramUserId?: string | number | null;
      ownerAllowlist?: { telegram_user_ids: Set<string> };
    }) =>
      Boolean(
        ownerAllowlist?.telegram_user_ids.has(String(telegramUserId ?? '')),
      ) ||
      (process.env.SKOOBI_PRIVATE_ADMIN_TELEGRAM_USER_IDS || '')
        .split(/[,\s]+/)
        .filter(Boolean)
        .includes(String(telegramUserId ?? '')),
    privateAdminClosedBotText: () => 'Это закрытый private/admin бот.',
  };
}

function createTestOpts(
  overrides?: Partial<TelegramChannelOpts>,
): TelegramChannelOpts {
  return {
    onMessage: vi.fn(),
    onChatMetadata: vi.fn(),
    registeredGroups: vi.fn(() => ({
      'tg:100200300': {
        name: 'Test Group',
        folder: 'test-group',
        trigger: '@skoobi_bot',
        added_at: '2024-01-01T00:00:00.000Z',
      },
    })),
    host: testHost(),
    // A fixed answer: the script exists in a full installation only, and the
    // tests must not depend on the tree they run in.
    selftestInstalled: () => true,
    ...overrides,
  };
}

function createAdminOpts(
  overrides?: Partial<TelegramChannelOpts>,
): TelegramChannelOpts {
  return createTestOpts({
    registeredGroups: vi.fn(() => ({
      'tg:100200300': {
        name: 'Admin',
        folder: 'telegram_main',
        trigger: '@skoobi_bot',
        added_at: '2024-01-01T00:00:00.000Z',
        isMain: true,
        runtime: 'sandbox' as const,
      },
      'tg:555': {
        name: 'Guest',
        folder: 'telegram_guest',
        trigger: '@skoobi_bot',
        added_at: '2024-01-02T00:00:00.000Z',
        runtime: 'sandbox' as const,
      },
    })),
    ...overrides,
  });
}

function createTextCtx(overrides: {
  chatId?: number;
  chatType?: string;
  chatTitle?: string;
  text: string;
  fromId?: number;
  firstName?: string;
  username?: string;
  messageId?: number;
  date?: number;
  entities?: any[];
  forwardOrigin?: Record<string, any>;
  isAutomaticForward?: boolean;
  viaBot?: Record<string, any>;
  updateId?: number;
  // When true, mark the message as a reply to one of the bot's own messages
  // (the addressing signal used in groups). 12345 matches the mock bot id.
  replyToBot?: boolean;
}) {
  const chatId = overrides.chatId ?? 100200300;
  const chatType = overrides.chatType ?? 'group';
  return {
    chat: {
      id: chatId,
      type: chatType,
      title: overrides.chatTitle ?? 'Test Group',
    },
    from: {
      id: overrides.fromId ?? 99001,
      first_name: overrides.firstName ?? 'Alice',
      username: overrides.username ?? 'alice_user',
    },
    message: {
      text: overrides.text,
      date: overrides.date ?? Math.floor(Date.now() / 1000),
      message_id: overrides.messageId ?? 1,
      entities: overrides.entities ?? [],
      ...(overrides.forwardOrigin
        ? { forward_origin: overrides.forwardOrigin }
        : {}),
      ...(overrides.isAutomaticForward ? { is_automatic_forward: true } : {}),
      ...(overrides.viaBot ? { via_bot: overrides.viaBot } : {}),
      ...(overrides.replyToBot
        ? {
            reply_to_message: {
              from: { id: 12345, is_bot: true, username: 'skoobi_bot' },
            },
          }
        : {}),
    },
    ...(overrides.updateId !== undefined
      ? { update: { update_id: overrides.updateId } }
      : {}),
    me: { username: 'skoobi_bot', id: 12345 },
    reply: vi.fn(),
  };
}

function createMediaCtx(overrides: {
  chatId?: number;
  chatType?: string;
  fromId?: number;
  firstName?: string;
  date?: number;
  messageId?: number;
  caption?: string;
  extra?: Record<string, any>;
}) {
  const chatId = overrides.chatId ?? 100200300;
  return {
    chat: {
      id: chatId,
      type: overrides.chatType ?? 'group',
      title: 'Test Group',
    },
    from: {
      id: overrides.fromId ?? 99001,
      first_name: overrides.firstName ?? 'Alice',
      username: 'alice_user',
    },
    message: {
      date: overrides.date ?? Math.floor(Date.now() / 1000),
      message_id: overrides.messageId ?? 1,
      caption: overrides.caption,
      ...(overrides.extra || {}),
    },
    me: { username: 'skoobi_bot' },
  };
}

function currentBot() {
  return botRef.current;
}

// Flush several microtask turns so deferred .then/.catch chains (e.g. the
// post-onStart start()-rejection handler) settle before assertions run.
async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

async function triggerTextMessage(ctx: ReturnType<typeof createTextCtx>) {
  const handlers = currentBot().filterHandlers.get('message:text') || [];
  for (const h of handlers) await h(ctx);
}

async function triggerMediaMessage(
  filter: string,
  ctx: ReturnType<typeof createMediaCtx>,
) {
  const handlers = currentBot().filterHandlers.get(filter) || [];
  for (const h of handlers) await h(ctx);
}

async function triggerCallbackQuery(data: string, ctxOverrides: any = {}) {
  return triggerCallbackQueryOn(currentBot(), data, ctxOverrides);
}

async function triggerCallbackQueryOn(
  bot: any,
  data: string,
  ctxOverrides: any = {},
) {
  const handlers = bot.callbackQueryHandlers || [];
  const ctx = {
    chat: { id: 100200300, type: 'private' as const },
    from: { id: 100200300 },
    callbackQuery: { data, id: 'callback-1' },
    answerCallbackQuery: vi.fn().mockResolvedValue(true),
    editMessageText: vi.fn().mockResolvedValue(true),
    reply: vi.fn().mockResolvedValue(undefined),
    ...ctxOverrides,
  };
  for (const { trigger, handler } of handlers) {
    if (
      (typeof trigger === 'string' && trigger === data) ||
      (trigger instanceof RegExp && trigger.test(data))
    ) {
      await handler(ctx);
    }
  }
  return ctx;
}

async function requestAccessForUser(
  overrides: {
    chatId?: number;
    firstName?: string;
    lastName?: string;
    username?: string;
    language?: 'ru' | 'kk' | 'uz' | 'ky' | 'en';
  } = {},
) {
  const chatId = overrides.chatId ?? 777;
  const from = {
    id: chatId,
    first_name: overrides.firstName ?? 'New',
    last_name: overrides.lastName,
    username: overrides.username ?? 'new_user',
  };
  const startCtx = {
    chat: { id: chatId, type: 'private' as const },
    from,
    reply: vi.fn(),
  };
  const startHandler = currentBot().commandHandlers.get('start')!;
  await startHandler(startCtx);
  const languageCtx = await triggerCallbackQuery(
    `tglang:${overrides.language ?? 'ru'}`,
    {
      chat: { id: chatId, type: 'private' as const },
      from,
      reply: vi.fn().mockResolvedValue(undefined),
    },
  );
  return { startCtx, languageCtx };
}

// --- Tests ---

describe('TelegramChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    botControl.startError = null;
    botControl.postStartError = null;
    botControl.setMyCommandsFailures = 0;
    botControl.setMyCommandsImpl = null;
    botControl.startHangs = false;
    botControl.transformers = [];
    delete process.env.SKOOBI_TELEGRAM_ADMIN_ALERT_JIDS;
    delete process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS;
    delete process.env.SKOOBI_PRIVATE_ADMIN_MODE;
    delete process.env.SKOOBI_PRIVATE_ADMIN_TELEGRAM_USER_IDS;
    delete process.env.OWNER_TELEGRAM_USER_IDS;
    delete process.env.OWNER_TELEGRAM_CHAT_IDS;
    delete process.env.SKOOBI_MODEL_GATEWAY_TYPE;
    delete process.env.SKOOBI_CODEX_SUBSCRIPTION_ENABLED;
    delete process.env.SKOOBI_CODEX_MODEL;
    delete process.env.SKOOBI_CODEX_FALLBACK_MODEL;
    delete process.env.SKOOBI_CODEX_ALLOW_MODEL_DOWNGRADE;
    delete process.env.SKOOBI_CODEX_REASONING_EFFORT;
    delete process.env.SKOOBI_QUOTA_DEGRADED_MODEL;
    delete process.env.SKOOBI_SANDBOX_CODEX_PRIMARY;
    delete process.env.SKOOBI_TELEGRAM_GUEST_LIVE_ENABLED;
    delete process.env.SKOOBI_TELEGRAM_OWNER_LIVE_ENABLED;
    delete process.env.SKOOBI_CODEX_OWNER_FULL_AGENT_ENABLED;
    delete process.env.SKOOBI_CLAUDE_FALLBACK_ENABLED;
    execFileMock.mockImplementation(
      (file: string, args: any, options: any, callback?: any) => {
        const cb = typeof options === 'function' ? options : callback;
        cb?.(null, '', '');
        return {} as any;
      },
    );
    fs.rmSync('/tmp/claudeclaw-telegram-test-data', {
      recursive: true,
      force: true,
    });
    fs.rmSync('/tmp/claudeclaw-telegram-test-groups', {
      recursive: true,
      force: true,
    });
    hostDbMock.knownChatNames.mockImplementation(() => []);
    hostDbMock.statsUsersToday.mockImplementation(() => []);
    hostDbMock.statsTotalsToday.mockImplementation(() => undefined);
    hostDbMock.chatsLastSeen.mockImplementation(() => []);
    hostDbMock.messagesToday.mockImplementation(() => 0);
    eventStoreMock.recordTenantEvent.mockReturnValue({ event_id: 'event-1' });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS;
    delete process.env.SKOOBI_PRIVATE_ADMIN_MODE;
    delete process.env.SKOOBI_PRIVATE_ADMIN_TELEGRAM_USER_IDS;
    delete process.env.OWNER_TELEGRAM_USER_IDS;
    delete process.env.OWNER_TELEGRAM_CHAT_IDS;
    fs.rmSync('/tmp/claudeclaw-telegram-test-data', {
      recursive: true,
      force: true,
    });
    fs.rmSync('/tmp/claudeclaw-telegram-test-groups', {
      recursive: true,
      force: true,
    });
    vi.restoreAllMocks();
  });

  // --- Connection lifecycle ---

  describe('connection lifecycle', () => {
    it('resolves connect() when bot starts', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      expect(channel.isConnected()).toBe(true);
    });

    it('rejects connect() when bot.start() fails before onStart (e.g. bad token)', async () => {
      // grammy's start() rejects on startup failure (revoked/malformed token,
      // 401, network) before onStart fires. connect() must reject fast instead
      // of hanging until the orchestrator's 30s timeout.
      botControl.startError = new Error('401: Unauthorized');
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await expect(channel.connect()).rejects.toThrow('401: Unauthorized');
      // The half-started grammy instance must be dropped, not retained: a
      // non-null this.bot would leave isConnected() reporting healthy while
      // the long-poll loop never started.
      expect(channel.isConnected()).toBe(false);
      expect(loggerMock.error).toHaveBeenCalledWith(
        expect.objectContaining({
          err: expect.objectContaining({ message: '401: Unauthorized' }),
        }),
        'Telegram bot start failed',
      );
    });

    it('retries the command menu after a failed publish at boot (J12)', async () => {
      vi.useFakeTimers();
      botControl.setMyCommandsFailures = 1;
      const channel = new TelegramChannel('test-token', createTestOpts());

      await channel.connect();

      expect(channel.isConnected()).toBe(true);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.anything(),
        'Failed to publish Telegram command menu',
      );
      const setMyCommands = currentBot().api.setMyCommands as ReturnType<
        typeof vi.fn
      >;
      const callsAfterBoot = setMyCommands.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_000);

      expect(setMyCommands.mock.calls.length).toBeGreaterThan(callsAfterBoot);
      expect(loggerMock.info).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: 1 }),
        'Telegram command menu published after retry',
      );
      // Published: no further retries.
      const callsAfterRetry = setMyCommands.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(setMyCommands.mock.calls.length).toBe(callsAfterRetry);
      await channel.disconnect();
    });

    it('keeps retrying the command menu with backoff and stops on disconnect (J12)', async () => {
      vi.useFakeTimers();
      botControl.setMyCommandsFailures = 3;
      const channel = new TelegramChannel('test-token', createTestOpts());
      await channel.connect();
      const setMyCommands = currentBot().api.setMyCommands as ReturnType<
        typeof vi.fn
      >;

      await vi.advanceTimersByTimeAsync(30_000); // 1st retry fails
      const afterFirst = setMyCommands.mock.calls.length;
      await vi.advanceTimersByTimeAsync(59_000); // backoff 60 s not yet over
      expect(setMyCommands.mock.calls.length).toBe(afterFirst);
      await vi.advanceTimersByTimeAsync(1_000); // 2nd retry fails
      expect(setMyCommands.mock.calls.length).toBe(afterFirst + 1);

      await channel.disconnect();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(setMyCommands.mock.calls.length).toBe(afterFirst + 1);
    });

    it('does not retry the menu on a permanent 400 and still publishes the other owner menus (J12)', async () => {
      vi.useFakeTimers();
      const chatNotFound = Object.assign(
        new Error(
          "Call to 'setMyCommands' failed! (400: Bad Request: chat not found)",
        ),
        { error_code: 400 },
      );
      botControl.setMyCommandsImpl = async (_commands: unknown, opts?: any) => {
        if (String(opts?.scope?.chat_id) === '100200300') throw chatNotFound;
        return true;
      };
      const owner = {
        trigger: '@skoobi_bot',
        added_at: '2024-01-01T00:00:00.000Z',
        isMain: true,
      };
      const channel = new TelegramChannel(
        'test-token',
        createTestOpts({
          registeredGroups: vi.fn(() => ({
            'tg:100200300': { ...owner, name: 'Broken', folder: 'main_a' },
            'tg:100000001': { ...owner, name: 'Owner', folder: 'main_b' },
          })),
        }),
      );
      await channel.connect();

      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.objectContaining({ jid: 'tg:100200300', willRetry: false }),
        'Failed to publish Telegram owner command menu',
      );
      expect(loggerMock.info).toHaveBeenCalledWith(
        { jid: 'tg:100000001' },
        'Telegram owner command menu published',
      );
      const setMyCommands = currentBot().api.setMyCommands as ReturnType<
        typeof vi.fn
      >;
      const callsAfterBoot = setMyCommands.mock.calls.length;
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(setMyCommands.mock.calls.length).toBe(callsAfterBoot);
      await channel.disconnect();
    });

    it('does not retry when the main menu itself fails with a 4xx, but does on a 5xx (J12)', async () => {
      vi.useFakeTimers();
      botControl.setMyCommandsImpl = async () => {
        throw Object.assign(new Error('Bad Request: BOT_COMMAND_INVALID'), {
          error_code: 400,
        });
      };
      const permanent = new TelegramChannel('test-token', createTestOpts());
      await permanent.connect();
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.objectContaining({ willRetry: false }),
        'Failed to publish Telegram command menu',
      );
      const permanentCalls = currentBot().api.setMyCommands as ReturnType<
        typeof vi.fn
      >;
      const afterBoot = permanentCalls.mock.calls.length;
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(permanentCalls.mock.calls.length).toBe(afterBoot);
      await permanent.disconnect();

      let failures = 1;
      botControl.setMyCommandsImpl = async () => {
        if (failures-- > 0) {
          throw Object.assign(new Error('Bad Gateway'), { error_code: 502 });
        }
        return true;
      };
      const transient = new TelegramChannel('test-token', createTestOpts());
      await transient.connect();
      const transientCalls = currentBot().api.setMyCommands as ReturnType<
        typeof vi.fn
      >;
      const afterTransientBoot = transientCalls.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(transientCalls.mock.calls.length).toBeGreaterThan(
        afterTransientBoot,
      );
      expect(loggerMock.info).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: 1 }),
        'Telegram command menu published after retry',
      );
      await transient.disconnect();
    });

    it('reports inbound unhealthy when startup never reaches onStart (W41: boot without network)', async () => {
      process.env.SKOOBI_TELEGRAM_POLL_STALL_SEC = '300';
      vi.useFakeTimers();
      botControl.startHangs = true;
      try {
        const channel = new TelegramChannel('test-token', createTestOpts());
        void channel.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(botControl.transformers).toHaveLength(1);
        const transformer = botControl.transformers[0];

        // grammY retries getMe on its own; each failure goes through the transformer.
        await expect(
          transformer(async () => {
            throw new Error("Network request for 'getMe' failed!");
          }, 'getMe', undefined),
        ).rejects.toThrow();
        expect(loggerMock.warn).toHaveBeenCalledWith(
          expect.objectContaining({ method: 'getMe' }),
          'Telegram polling failed (getMe); grammY keeps retrying',
        );
        expect(channel.isConnected()).toBe(true);
        expect(channel.isInboundHealthy()).toBe(true);

        await vi.advanceTimersByTimeAsync(301_000);
        expect(channel.isConnected()).toBe(true);
        expect(channel.isInboundHealthy()).toBe(false);
        expect(loggerMock.error).toHaveBeenCalledWith(
          expect.objectContaining({ starting: true }),
          'Telegram polling has not worked past the stall threshold; heartbeat marks telegram unhealthy',
        );
        await channel.disconnect();
      } finally {
        delete process.env.SKOOBI_TELEGRAM_POLL_STALL_SEC;
      }
    });

    it('reports stalled long polling as unhealthy inbound while staying connected (W41)', async () => {
      process.env.SKOOBI_TELEGRAM_POLL_STALL_SEC = '120';
      vi.useFakeTimers();
      try {
        const channel = new TelegramChannel('test-token', createTestOpts());
        await channel.connect();
        expect(botControl.transformers).toHaveLength(1);
        const transformer = botControl.transformers[0];
        const failingCall = async () => {
          throw new Error('Network request for getUpdates failed');
        };

        await expect(transformer(failingCall, 'getUpdates', {})).rejects.toThrow();
        expect(loggerMock.warn).toHaveBeenCalledWith(
          expect.anything(),
          'Telegram polling failed (getUpdates); grammY keeps retrying',
        );
        expect(channel.isInboundHealthy()).toBe(true);

        vi.advanceTimersByTime(121_000);
        await expect(transformer(failingCall, 'getUpdates', {})).rejects.toThrow();
        expect(channel.isConnected()).toBe(true);
        expect(channel.isInboundHealthy()).toBe(false);
        expect(new TelegramMultiBotChannel([channel]).isInboundHealthy()).toBe(
          false,
        );

        await transformer(async () => ({ ok: true, result: [] }), 'getUpdates', {});
        expect(channel.isInboundHealthy()).toBe(true);
        expect(loggerMock.info).toHaveBeenCalledWith(
          expect.objectContaining({ failures: 2 }),
          'Telegram polling recovered',
        );
      } finally {
        delete process.env.SKOOBI_TELEGRAM_POLL_STALL_SEC;
      }
    });

    it('registers command and message handlers on connect', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      expect(currentBot().commandHandlers.has('chatid')).toBe(true);
      expect(currentBot().commandHandlers.has('start')).toBe(true);
      expect(currentBot().commandHandlers.has('help')).toBe(true);
      expect(currentBot().commandHandlers.has('language')).toBe(true);
      expect(currentBot().commandHandlers.has('ping')).toBe(true);
      expect(currentBot().commandHandlers.has('engine')).toBe(true);
      expect(currentBot().commandHandlers.has('stats')).toBe(true);
      expect(currentBot().commandHandlers.has('pending')).toBe(true);
      expect(currentBot().commandHandlers.has('users')).toBe(true);
      expect(currentBot().commandHandlers.has('lastseen')).toBe(true);
      expect(currentBot().commandHandlers.has('health')).toBe(true);
      expect(currentBot().commandHandlers.has('roy')).toBe(false);
      // Access requests, language, and (W25) the task stop buttons.
      expect(currentBot().callbackQueryHandlers).toHaveLength(3);
      expect(currentBot().commandHandlers.has('tasks')).toBe(false);
      expect(currentBot().filterHandlers.has('message:text')).toBe(true);
      expect(currentBot().filterHandlers.has('message:photo')).toBe(true);
      expect(currentBot().filterHandlers.has('message:video')).toBe(true);
      expect(currentBot().filterHandlers.has('message:video_note')).toBe(true);
      expect(currentBot().filterHandlers.has('message:voice')).toBe(true);
      expect(currentBot().filterHandlers.has('message:audio')).toBe(true);
      expect(currentBot().filterHandlers.has('message:document')).toBe(true);
      expect(currentBot().filterHandlers.has('message:sticker')).toBe(true);
      expect(currentBot().filterHandlers.has('message:location')).toBe(true);
      expect(currentBot().filterHandlers.has('message:contact')).toBe(true);
    });

    it('publishes public bot commands on connect', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      expect(currentBot().api.setMyCommands).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ command: 'start' }),
          expect.objectContaining({ command: 'chatid' }),
        ]),
      );
      // These stay as working handlers but are intentionally hidden from the menu.
      const publishedCommands = (
        currentBot().api.setMyCommands as ReturnType<typeof vi.fn>
      ).mock.calls
        .flatMap((call) => call[0] as Array<{ command: string }>)
        .map((entry) => entry.command);
      for (const hidden of ['help', 'language', 'ping']) {
        expect(publishedCommands).not.toContain(hidden);
      }
    });

    it('publishes owner bot commands for the main chat scope', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      expect(currentBot().api.setMyCommands).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ command: 'users' }),
          expect.objectContaining({ command: 'lastseen' }),
          expect.objectContaining({ command: 'health' }),
          expect.objectContaining({ command: 'engine' }),
          expect.objectContaining({ command: 'stats' }),
        ]),
        expect.objectContaining({
          scope: { type: 'chat', chat_id: 100200300 },
        }),
      );
    });

    // The menu must not advertise commands without an installed scheduler.
    it('publishes the owner menu without the dead morning-brief commands', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      const ownerCall = (
        currentBot().api.setMyCommands as ReturnType<typeof vi.fn>
      ).mock.calls.find((call) => call[1]?.scope?.chat_id === 100200300);
      expect(
        (ownerCall?.[0] as Array<{ command: string }>).map((e) => e.command),
      ).toEqual([
        'start',
        'chatid',
        'engine',
        'stats',
        // W25: «что крутится в фоне» — answered by the host, not a bot.command.
        'tasks',
        'pending',
        'users',
        'lastseen',
        'health',
        'status',
        'selftest',
        'storage',
        'cleanup',
        'keep',
        'limits',
        'pause',
        'resume',
        'ban',
      ]);
      for (const removed of ['morningstatus', 'morningon', 'morningoff']) {
        expect(currentBot().commandHandlers.has(removed)).toBe(false);
      }
    });

    // The self-test script is not part of every distribution. Without it the
    // command is neither registered nor listed, and it is not swallowed.
    describe('/selftest only where its script is installed', () => {
      const ownerMenu = () =>
        (
          (
            currentBot().api.setMyCommands as ReturnType<typeof vi.fn>
          ).mock.calls.find(
            (call) => call[1]?.scope?.chat_id === 100200300,
          )?.[0] as Array<{ command: string }>
        ).map((entry) => entry.command);
      const selftestText = () => {
        const ctx = createTextCtx({ text: '/selftest' });
        (ctx.message as any).entities = [
          { type: 'bot_command', offset: 0, length: 9 },
        ];
        return ctx;
      };

      it('registers the handler and skips the command text when installed', async () => {
        const opts = createAdminOpts({ selftestInstalled: () => true });
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();

        expect(currentBot().commandHandlers.has('selftest')).toBe(true);
        expect(ownerMenu()).toContain('selftest');
        await triggerTextMessage(selftestText());
        expect(opts.onMessage).not.toHaveBeenCalled();
      });

      it('runs scripts/selftest.sh of the working directory for the owner', async () => {
        const channel = new TelegramChannel('test-token', createAdminOpts());
        await channel.connect();
        const ctx = {
          chat: { id: 100200300, type: 'private' as const },
          from: { id: 100200300 },
          reply: vi.fn(),
        };

        await currentBot().commandHandlers.get('selftest')!(ctx);

        const call = execFileMock.mock.calls.find(
          (candidate) => candidate[0] === 'bash',
        );
        expect(call?.[1]).toEqual(['scripts/selftest.sh']);
        expect(call?.[2]).toEqual(
          expect.objectContaining({ cwd: process.cwd(), timeout: 60_000 }),
        );
      });

      it('neither registers nor lists the command without the script', async () => {
        const selftestInstalled = vi.fn(() => false);
        const opts = createAdminOpts({ selftestInstalled });
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();

        expect(currentBot().commandHandlers.has('selftest')).toBe(false);
        expect(ownerMenu()).toEqual([
          'start',
          'chatid',
          'engine',
          'stats',
          'tasks',
          'pending',
          'users',
          'lastseen',
          'health',
          'status',
          'storage',
          'cleanup',
          'keep',
          'limits',
          'pause',
          'resume',
          'ban',
        ]);
        // Ordinary text now: it reaches the model like any unknown command.
        await triggerTextMessage(selftestText());
        expect(opts.onMessage).toHaveBeenCalledWith(
          'tg:100200300',
          expect.objectContaining({ content: '/selftest' }),
        );
        // Decided once per channel.
        expect(selftestInstalled).toHaveBeenCalledTimes(1);
      });

      it('looks for the script in the working directory and in the code tree', () => {
        expect(
          selftestScriptCandidates(
            '/opt/skoobi/instance',
            'file:///opt/skoobi/app/packages/channel-telegram/dist/telegram.js',
          ),
        ).toEqual([
          '/opt/skoobi/instance/scripts/selftest.sh',
          '/opt/skoobi/app/scripts/selftest.sh',
        ]);
      });

      it('counts the script as installed only when one of the places has the file', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selftest-script-'));
        try {
          const missing = path.join(dir, 'instance', 'scripts', 'selftest.sh');
          const script = path.join(dir, 'app', 'scripts', 'selftest.sh');
          expect(selftestScriptInstalled([missing, script])).toBe(false);
          // A directory with that name is not the script.
          fs.mkdirSync(script, { recursive: true });
          expect(selftestScriptInstalled([missing, script])).toBe(false);
          fs.rmdirSync(script);
          fs.writeFileSync(script, '');
          expect(selftestScriptInstalled([missing, script])).toBe(true);
          expect(selftestScriptInstalled([script, missing])).toBe(true);
          expect(selftestScriptInstalled([missing])).toBe(false);
          expect(selftestScriptInstalled([])).toBe(false);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    });

    it('publishes limited command-admin menus for configured admin ids', async () => {
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '777 888';
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      expect(currentBot().api.setMyCommands).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ command: 'start' }),
          expect.objectContaining({ command: 'engine' }),
          expect.objectContaining({ command: 'stats' }),
        ]),
        expect.objectContaining({
          scope: { type: 'chat', chat_id: 777 },
        }),
      );
      const adminCall = (
        currentBot().api.setMyCommands as ReturnType<typeof vi.fn>
      ).mock.calls.find((call) => call[1]?.scope?.chat_id === 777);
      expect(
        adminCall?.[0].map((entry: { command: string }) => entry.command),
      ).not.toContain('users');
    });

    it('keeps the full owner menu for an owner who is also a command admin', async () => {
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '100200300 888';
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      const calls = (currentBot().api.setMyCommands as ReturnType<typeof vi.fn>)
        .mock.calls;
      // The owner chat must receive ONLY the full owner menu, never the shorter
      // admin menu that would otherwise clobber it (hiding /health, …).
      const ownerScopeCalls = calls.filter(
        (call) => call[1]?.scope?.chat_id === 100200300,
      );
      expect(ownerScopeCalls).toHaveLength(1);
      const ownerCmds = (
        ownerScopeCalls[0][0] as Array<{ command: string }>
      ).map((entry) => entry.command);
      expect(ownerCmds).toContain('users');
      expect(ownerCmds).not.toContain('roy');
      // A non-owner admin still gets the limited admin menu.
      const adminCall = calls.find((call) => call[1]?.scope?.chat_id === 888);
      expect(adminCall).toBeTruthy();
      expect(
        (adminCall?.[0] as Array<{ command: string }>).map((e) => e.command),
      ).not.toContain('users');
    });

    it('registers error handler on connect', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();

      expect(currentBot().errorHandler).not.toBeNull();
    });

    it('disconnects cleanly', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();
      expect(channel.isConnected()).toBe(true);

      await channel.disconnect();
      expect(channel.isConnected()).toBe(false);
    });

    it('isConnected() returns false before connect', () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      expect(channel.isConnected()).toBe(false);
    });

    it('marks the channel disconnected when polling dies after onStart (finding #18)', async () => {
      // grammy rethrows a fatal polling error (e.g. 409 Conflict from a second
      // getUpdates consumer, or a mid-flight 401) AFTER onStart fired. connect()
      // still resolves, but the long-poll loop is dead, so isConnected() must
      // flip to false instead of falsely reporting healthy.
      botControl.postStartError = { error_code: 409, message: 'Conflict' };
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();
      // Let the async start()-rejection .catch handler run. The rejected
      // start() promise is adopted by Promise.resolve(), so its .catch is a
      // microtask; flush a few turns to be safe.
      await flushMicrotasks();

      expect(channel.isConnected()).toBe(false);
      expect(loggerMock.error).toHaveBeenCalledWith(
        expect.objectContaining({ code: 409, isConflict: true }),
        'Telegram inbound polling died — marking channel disconnected',
      );
    });

    it('classifies a post-onStart 401 polling death as a token failure (finding #18)', async () => {
      botControl.postStartError = { error_code: 401, message: 'Unauthorized' };
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await channel.connect();
      await flushMicrotasks();

      expect(channel.isConnected()).toBe(false);
      expect(loggerMock.error).toHaveBeenCalledWith(
        expect.objectContaining({ code: 401, isUnauthorized: true }),
        'Telegram inbound polling died — marking channel disconnected',
      );
    });
  });

  // --- Text message handling ---

  describe('text message handling', () => {
    it('delivers message for registered group', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'Hello everyone' });
      await triggerTextMessage(ctx);

      expect(opts.onChatMetadata).toHaveBeenCalledWith(
        'tg:100200300',
        expect.any(String),
        'Test Group',
        'telegram',
        true,
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          id: '1',
          chat_jid: 'tg:100200300',
          sender: '99001',
          sender_name: 'Alice',
          content: 'Hello everyone',
          is_from_me: false,
          sender_identity: expect.objectContaining({
            telegram_message_origin: 'direct',
          }),
        }),
      );
    });

    it('delivers a retired-Roy phrase unchanged through the ordinary message path', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const text = 'Скуби, попроси рой проверить сборку';
      await triggerTextMessage(createTextCtx({ text }));

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: text }),
      );
    });

    it.each([
      [
        'native forward',
        { forwardOrigin: { type: 'user', sender_user: { id: 123 } } },
        'forwarded',
      ],
      ['automatic channel forward', { isAutomaticForward: true }, 'forwarded'],
      ['inline bot result', { viaBot: { id: 321, is_bot: true } }, 'forwarded'],
      [
        'blockquote entity',
        { entities: [{ type: 'blockquote', offset: 0, length: 5 }] },
        'quoted',
      ],
      [
        'code entity (own formatting, not a quote)',
        { entities: [{ type: 'code', offset: 0, length: 5 }] },
        'direct',
      ],
      [
        'pre entity (own formatting, not a quote)',
        { entities: [{ type: 'pre', offset: 0, length: 5 }] },
        'direct',
      ],
      [
        'forward of this bot\'s own message (a watchdog alert)',
        {
          forwardOrigin: {
            type: 'user',
            sender_user: { id: 12345, is_bot: true, username: 'fixture_bot' },
          },
        },
        'direct',
      ],
      [
        'forward of the sender\'s own earlier message',
        { forwardOrigin: { type: 'user', sender_user: { id: 99001 } } },
        'direct',
      ],
      [
        'forward from a different bot',
        {
          forwardOrigin: {
            type: 'user',
            sender_user: { id: 54321, is_bot: true, username: 'other_bot' },
          },
        },
        'forwarded',
      ],
      [
        'forward that only claims this bot\'s id without being a bot',
        { forwardOrigin: { type: 'user', sender_user: { id: 12345 } } },
        'forwarded',
      ],
      [
        'forward from a hidden user',
        { forwardOrigin: { type: 'hidden_user', sender_user_name: 'Someone' } },
        'forwarded',
      ],
      [
        'forward from a channel',
        { forwardOrigin: { type: 'channel', chat: { id: -100777 } } },
        'forwarded',
      ],
    ])('records %s authority provenance', async (_name, overrides, origin) => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await triggerTextMessage(createTextCtx({ text: 'Hello', ...overrides }));

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          sender_identity: expect.objectContaining({
            telegram_message_origin: origin,
          }),
        }),
      );
    });

    it('delivers bot-prefixed messages for additional persona bots', async () => {
      const opts = createTestOpts({
        botId: 'skoobi_friend',
        personaId: 'friend',
        registeredGroups: vi.fn(() => ({
          'tg:skoobi_friend:100200300': {
            name: 'Friend Bot Chat',
            folder: 'friend-chat',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'Hello friend' });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:skoobi_friend:100200300',
        expect.objectContaining({
          chat_jid: 'tg:skoobi_friend:100200300',
          sender_identity: expect.objectContaining({
            identity_id: 'telegram_user_99001',
            bot_id: 'skoobi_friend',
            persona_id: 'friend',
          }),
        }),
      );
    });

    it('attaches Telegram update_id to inbound messages when available', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'Hello', updateId: 777888 });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ telegram_update_id: '777888' }),
      );
    });

    it('only emits metadata for unregistered chats', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ chatId: 999999, text: 'Unknown chat' });
      await triggerTextMessage(ctx);

      expect(opts.onChatMetadata).toHaveBeenCalledWith(
        'tg:999999',
        expect.any(String),
        'Test Group',
        'telegram',
        true,
      );
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('skips a real registered bot command', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: '/start' });
      (ctx.message as any).entities = [
        { type: 'bot_command', offset: 0, length: 6 },
      ];
      await triggerTextMessage(ctx);

      expect(opts.onMessage).not.toHaveBeenCalled();
      expect(opts.onChatMetadata).not.toHaveBeenCalled();
    });

    // the old guard was `text.startsWith('/')`, so a
    // pasted path or any unknown slash word was discarded with no reply.
    it('delivers a pasted path that merely starts with a slash', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: '/Users/example/skoobi/logs',
      });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalled();
    });

    it('blocks registered Telegram bot accounts before storing messages', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'bot spam' });
      (ctx.from as any).is_bot = true;
      await triggerTextMessage(ctx);
      await Promise.resolve();

      expect(opts.onMessage).not.toHaveBeenCalled();
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Боты не подключаются'),
        {},
      );
    });

    it('clears Telegram outbound blocked marker after a real inbound message', async () => {
      fs.mkdirSync('/tmp/claudeclaw-telegram-test-data', { recursive: true });
      fs.writeFileSync(
        '/tmp/claudeclaw-telegram-test-data/telegram-access-control.json',
        JSON.stringify({
          'tg:100200300': {
            outboundBlockedAt: '2026-05-16T00:00:00.000Z',
            outboundBlockedReason: 'bot_blocked_by_user',
            lastOutboundErrorAt: '2026-05-16T00:00:00.000Z',
            lastOutboundError: 'Forbidden: bot was blocked by the user',
          },
        }),
      );

      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await triggerTextMessage(createTextCtx({ text: 'я снова тут' }));

      const state = JSON.parse(
        fs.readFileSync(
          '/tmp/claudeclaw-telegram-test-data/telegram-access-control.json',
          'utf-8',
        ),
      );
      expect(state['tg:100200300'].outboundBlockedReason).toBeUndefined();
      expect(opts.onMessage).toHaveBeenCalledTimes(1);
    });

    it('does not defer guest processing by removed guest rate limits', async () => {
      const opts = createTestOpts({
        registeredGroups: vi.fn(() => ({
          'tg:100200300': {
            name: 'New Guest',
            folder: 'telegram_new_guest',
            trigger: '@skoobi_bot',
            added_at: new Date().toISOString(),
            runtime: 'sandbox' as const,
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      for (let i = 0; i < 21; i += 1) {
        await triggerTextMessage(
          createTextCtx({ text: `msg ${i}`, messageId: i + 1 }),
        );
      }

      expect(opts.onMessage).toHaveBeenCalledTimes(21);
      const inbox = fs
        .readFileSync(
          '/tmp/claudeclaw-telegram-test-data/telegram-inbox/telegram_new_guest.jsonl',
          'utf-8',
        )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(inbox).toHaveLength(21);
      expect(inbox[20]).toEqual(
        expect.objectContaining({
          kind: 'text',
          text: 'msg 20',
          deferred: false,
        }),
      );
      const state = JSON.parse(
        fs.readFileSync(
          '/tmp/claudeclaw-telegram-test-data/telegram-access-control.json',
          'utf-8',
        ),
      );
      expect(state['tg:100200300'].deferAgentUntil).toBeUndefined();
    });

    describe('пароли и токены не оседают в telegram-inbox (W19)', () => {
      const inboxFile =
        '/tmp/claudeclaw-telegram-test-data/telegram-inbox/test-group.jsonl';
      const readInbox = () =>
        fs
          .readFileSync(inboxFile, 'utf-8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);

      it('прячет подписанный пароль и токен, а модели отдаёт исходный текст', async () => {
        const botToken = '7123456789' + ':' + 'AAH' + 'fakeFAKEfake0123456789abcdefABCD';
        const opts = createTestOpts();
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();

        await triggerTextMessage(
          createTextCtx({ text: 'пароль от мака 4821, войди', messageId: 1 }),
        );
        await triggerTextMessage(
          createTextCtx({ text: `подключи бота ${botToken}`, messageId: 2 }),
        );
        await triggerTextMessage(
          createTextCtx({ text: 'Заказ 12345 на 15000 тг к 10:30', messageId: 3 }),
        );

        expect(readInbox().map((entry) => entry.text)).toEqual([
          'пароль от мака [скрыто], войди',
          'подключи бота [скрыто]',
          'Заказ 12345 на 15000 тг к 10:30',
        ]);
        expect(opts.onMessage).toHaveBeenNthCalledWith(
          1,
          'tg:100200300',
          expect.objectContaining({ content: 'пароль от мака 4821, войди' }),
        );
        expect(opts.onMessage).toHaveBeenNthCalledWith(
          2,
          'tg:100200300',
          expect.objectContaining({ content: `подключи бота ${botToken}` }),
        );
      });

      it('после просьбы бота о пароле прячет короткий набор цифр', async () => {
        const lastBotReply = vi.fn(() => ({
          content: 'Пришли пароль администратора Mac',
          timestamp: new Date(Date.now() - 2 * 60_000).toISOString(),
        }));
        const opts = createTestOpts({
          host: { ...testHost(), lastBotReply },
        });
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();

        await triggerTextMessage(createTextCtx({ text: '4821', messageId: 7 }));

        expect(readInbox()[0]).toEqual(
          expect.objectContaining({ kind: 'text', text: '[скрыто]' }),
        );
        expect(lastBotReply).toHaveBeenCalledWith(
          'tg:100200300',
          expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        );
        expect(opts.onMessage).toHaveBeenCalledWith(
          'tg:100200300',
          expect.objectContaining({ content: '4821' }),
        );
      });

      it('просьба за час считается и после «Хорошо, жду» (recentBotReplies)', async () => {
        const recentBotReplies = vi.fn(() => [
          { content: 'Хорошо, жду.', timestamp: new Date(Date.now() - 60_000).toISOString() },
          {
            content: 'Пришли код из SMS',
            timestamp: new Date(Date.now() - 3 * 60_000).toISOString(),
          },
        ]);
        const lastBotReply = vi.fn(() => undefined);
        const opts = createTestOpts({
          host: { ...testHost(), recentBotReplies, lastBotReply },
        });
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();

        await triggerTextMessage(createTextCtx({ text: '52814', messageId: 10 }));

        expect(readInbox()[0]).toEqual(
          expect.objectContaining({ kind: 'text', text: '[скрыто]' }),
        );
        expect(recentBotReplies).toHaveBeenCalledWith(
          'tg:100200300',
          expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        );
        expect(lastBotReply).not.toHaveBeenCalled();
      });

      it('просьба в промежуточной реплике (её нет в messages) тоже считается', async () => {
        try {
          noteBotTextForSecretRequests(
            'tg:100200300',
            '⏳ Окно входа открыто — пришли код из SMS, введу сам',
            Date.now() - 20_000,
          );
          const opts = createTestOpts({
            host: {
              ...testHost(),
              recentBotReplies: () => [
                {
                  content: 'Готово, открыл окно входа на втором компьютере',
                  timestamp: new Date(Date.now() - 10 * 60_000).toISOString(),
                },
              ],
            },
          });
          const channel = new TelegramChannel('test-token', opts);
          await channel.connect();

          await triggerTextMessage(createTextCtx({ text: '52814', messageId: 11 }));

          expect(readInbox()[0]).toEqual(
            expect.objectContaining({ kind: 'text', text: '[скрыто]' }),
          );
          expect(opts.onMessage).toHaveBeenCalledWith(
            'tg:100200300',
            expect.objectContaining({ content: '52814' }),
          );
        } finally {
          _resetNotedSecretRequests();
        }
      });

      it('без просьбы бота число остаётся числом; подпись к фото тоже маскируется', async () => {
        const opts = createTestOpts({
          host: {
            ...testHost(),
            lastBotReply: () => ({
              content: 'Сколько копий нужно?',
              timestamp: new Date().toISOString(),
            }),
          },
        });
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();

        await triggerTextMessage(createTextCtx({ text: '4821', messageId: 8 }));
        await triggerMediaMessage(
          'message:photo',
          createMediaCtx({ caption: 'вход: пароль Qwe12345', messageId: 9 }),
        );

        const inbox = readInbox();
        expect(inbox[0]).toEqual(expect.objectContaining({ text: '4821' }));
        expect(inbox[1]).toEqual(
          expect.objectContaining({ kind: 'photo', caption: 'вход: пароль [скрыто]' }),
        );
      });
    });

    it('starts memory deletion confirmation without deleting immediately', async () => {
      // Finding #41: deleting a group's shared memory is owner/admin-only in
      // non-private chats. Make the requester (fromId 42) a command-admin so
      // this self-deletion flow test exercises the confirmation, not the gate.
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '42';
      const tenant = {
        tenant_id: 'tenant-100200300',
        channel: 'telegram',
        chat_id: '100200300',
        folder: 'test-group',
      };
      const opts = createTestOpts({
        tenantRegistry: vi.fn(() => ({
          resolveTelegramChat: vi.fn(() => tenant),
        })) as any,
      });
      const memoryFile =
        '/tmp/claudeclaw-telegram-test-groups/test-group/memory/topics/user.md';
      fs.mkdirSync(
        '/tmp/claudeclaw-telegram-test-groups/test-group/memory/topics',
        {
          recursive: true,
        },
      );
      fs.writeFileSync(memoryFile, 'remembered fact');
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: 'Откати всю память',
        fromId: 42,
        replyToBot: true,
      });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).not.toHaveBeenCalled();
      expect(fs.existsSync(memoryFile)).toBe(true);
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('ПОДТВЕРЖДАЮ УДАЛИТЬ ПАМЯТЬ'),
        {},
      );
      expect(eventStoreMock.recordTenantEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant,
          type: 'memory_delete_requested',
          actor: 'telegram_user:42',
          senderId: '42',
        }),
      );
    });

    it('requires exact memory deletion confirmation and preserves other tenants', async () => {
      // Finding #41: shared-memory deletion is owner/admin-only in non-private
      // chats. Authorize the requester (fromId 42) so this test still exercises
      // the exact-confirmation + tenant-isolation behavior.
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '42';
      const tenant = {
        tenant_id: 'tenant-100200300',
        channel: 'telegram',
        chat_id: '100200300',
        folder: 'test-group',
      };
      const opts = createTestOpts({
        tenantRegistry: vi.fn(() => ({
          resolveTelegramChat: vi.fn(() => tenant),
        })) as any,
      });
      const targetMemoryDir =
        '/tmp/claudeclaw-telegram-test-groups/test-group/memory/topics';
      const targetMemory = `${targetMemoryDir}/user.md`;
      const otherTenantMemory =
        '/tmp/claudeclaw-telegram-test-groups/other-group/memory/topics/other.md';
      const ownerMemory =
        '/tmp/claudeclaw-telegram-test-groups/telegram_main/memory/topics/owner.md';
      fs.mkdirSync(targetMemoryDir, { recursive: true });
      fs.mkdirSync(
        '/tmp/claudeclaw-telegram-test-groups/other-group/memory/topics',
        { recursive: true },
      );
      fs.mkdirSync(
        '/tmp/claudeclaw-telegram-test-groups/telegram_main/memory/topics',
        { recursive: true },
      );
      fs.writeFileSync(targetMemory, 'target remembered fact');
      fs.writeFileSync(otherTenantMemory, 'other remembered fact');
      fs.writeFileSync(ownerMemory, 'owner remembered fact');
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const requestCtx = createTextCtx({
        text: 'удали память',
        fromId: 42,
        messageId: 1,
        replyToBot: true,
      });
      const wrongConfirmCtx = createTextCtx({
        text: 'Да удаляй',
        fromId: 42,
        messageId: 2,
        replyToBot: true,
      });
      await triggerTextMessage(requestCtx);
      await triggerTextMessage(wrongConfirmCtx);

      expect(fs.existsSync(targetMemory)).toBe(true);
      expect(eventStoreMock.recordTenantEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'memory_deleted' }),
      );

      const confirmCtx = createTextCtx({
        text: 'ПОДТВЕРЖДАЮ УДАЛИТЬ ПАМЯТЬ',
        fromId: 42,
        messageId: 3,
        replyToBot: true,
      });
      await triggerTextMessage(confirmCtx);

      expect(fs.existsSync(targetMemory)).toBe(false);
      expect(
        fs
          .readdirSync(targetMemoryDir)
          .some((name) => name.includes('.tombstone')),
      ).toBe(true);
      expect(fs.existsSync(otherTenantMemory)).toBe(true);
      expect(fs.existsSync(ownerMemory)).toBe(true);
      expect(opts.onMessage).not.toHaveBeenCalled();
      expect(eventStoreMock.recordTenantEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant,
          type: 'memory_deleted',
          actor: 'telegram_user:42',
          senderId: '42',
        }),
      );
      for (const ctx of [requestCtx, wrongConfirmCtx, confirmCtx]) {
        for (const [text] of ctx.reply.mock.calls) {
          expect(text).not.toContain('передал администратору');
        }
      }
    });

    it('does not consume a private memory-deletion challenge from an indirect message', async () => {
      const tenant = {
        tenant_id: 'tenant-private-42',
        channel: 'telegram',
        chat_id: '42',
        folder: 'test-group',
      };
      const opts = createTestOpts({
        registeredGroups: vi.fn(() => ({
          'tg:42': {
            name: 'Private owner',
            folder: 'test-group',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
          },
        })),
        tenantRegistry: vi.fn(() => ({
          resolveTelegramChat: vi.fn(() => tenant),
        })) as any,
      });
      const memoryFile =
        '/tmp/claudeclaw-telegram-test-groups/test-group/memory/topics/private.md';
      fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
      fs.writeFileSync(memoryFile, 'keep this memory');
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await triggerTextMessage(
        createTextCtx({
          chatId: 42,
          chatType: 'private',
          fromId: 42,
          text: 'удали память',
          messageId: 30,
        }),
      );
      await triggerTextMessage(
        createTextCtx({
          chatId: 42,
          chatType: 'private',
          fromId: 42,
          text: 'ПОДТВЕРЖДАЮ УДАЛИТЬ ПАМЯТЬ',
          messageId: 31,
          forwardOrigin: { type: 'user', sender_user: { id: 777 } },
        }),
      );

      expect(fs.existsSync(memoryFile)).toBe(true);
      expect(eventStoreMock.recordTenantEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'memory_deleted' }),
      );
    });

    it('rejects a guest-planted tombstones directory symlink before deleting memory', async () => {
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '42';
      const tenant = {
        tenant_id: 'tenant-100200300',
        channel: 'telegram',
        chat_id: '100200300',
        folder: 'test-group',
      };
      const opts = createTestOpts({
        tenantRegistry: vi.fn(() => ({
          resolveTelegramChat: vi.fn(() => tenant),
        })) as any,
      });
      const memoryRoot =
        '/tmp/claudeclaw-telegram-test-groups/test-group/memory';
      const source = path.join(memoryRoot, 'topics', 'user.md');
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'telegram-memory-tombstone-outside-'),
      );
      const sentinel = path.join(outside, 'host-sentinel');
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, 'remembered fact');
      fs.writeFileSync(sentinel, 'DO_NOT_TOUCH');
      fs.symlinkSync(outside, path.join(memoryRoot, 'tombstones'));
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await triggerTextMessage(
        createTextCtx({
          text: 'удали память',
          fromId: 42,
          messageId: 1,
          replyToBot: true,
        }),
      );
      const confirm = createTextCtx({
        text: 'ПОДТВЕРЖДАЮ УДАЛИТЬ ПАМЯТЬ',
        fromId: 42,
        messageId: 2,
        replyToBot: true,
      });
      await triggerTextMessage(confirm);

      expect(fs.readFileSync(source, 'utf8')).toBe('remembered fact');
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('DO_NOT_TOUCH');
      expect(
        fs
          .readdirSync(outside)
          .some((name) => name.startsWith('memory-delete-')),
      ).toBe(false);
      expect(eventStoreMock.recordTenantEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant,
          type: 'memory_delete_unavailable',
          actor: 'telegram_user:42',
        }),
      );
      expect(confirm.reply).toHaveBeenCalledWith(
        expect.stringContaining('автоматическое удаление памяти'),
        {},
      );

      fs.rmSync(outside, { recursive: true, force: true });
    });

    it('does not start memory deletion for unaddressed group messages', async () => {
      const tenant = {
        tenant_id: 'tenant-100200300',
        channel: 'telegram',
        chat_id: '100200300',
        folder: 'test-group',
      };
      const opts = createTestOpts({
        tenantRegistry: vi.fn(() => ({
          resolveTelegramChat: vi.fn(() => tenant),
        })) as any,
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        chatType: 'group',
        text: 'удали память',
        fromId: 42,
      });
      await triggerTextMessage(ctx);

      // No confirmation flow is started for an unaddressed group message.
      expect(eventStoreMock.recordTenantEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'memory_delete_requested' }),
      );
      expect(ctx.reply).not.toHaveBeenCalledWith(
        expect.stringContaining('ПОДТВЕРЖДАЮ УДАЛИТЬ ПАМЯТЬ'),
        {},
      );
      // The message is delivered normally instead.
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: 'удали память' }),
      );
    });

    it('refuses shared-memory deletion from a non-admin group member (finding #41)', async () => {
      // No command-admin configured, so fromId 42 is a plain group member.
      const tenant = {
        tenant_id: 'tenant-100200300',
        channel: 'telegram',
        chat_id: '100200300',
        folder: 'test-group',
      };
      const opts = createTestOpts({
        tenantRegistry: vi.fn(() => ({
          resolveTelegramChat: vi.fn(() => tenant),
        })) as any,
      });
      const memoryDir =
        '/tmp/claudeclaw-telegram-test-groups/test-group/memory/topics';
      const memoryFile = `${memoryDir}/user.md`;
      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(memoryFile, 'shared group memory');
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      // A non-admin member addresses the bot with the destructive intent and
      // confirmation. Both must be refused, and the memory must survive.
      const requestCtx = createTextCtx({
        chatType: 'group',
        text: 'удали память',
        fromId: 42,
        messageId: 1,
        replyToBot: true,
      });
      await triggerTextMessage(requestCtx);
      const confirmCtx = createTextCtx({
        chatType: 'group',
        text: 'ПОДТВЕРЖДАЮ УДАЛИТЬ ПАМЯТЬ',
        fromId: 42,
        messageId: 2,
        replyToBot: true,
      });
      await triggerTextMessage(confirmCtx);

      expect(fs.existsSync(memoryFile)).toBe(true);
      expect(eventStoreMock.recordTenantEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'memory_deleted' }),
      );
      expect(requestCtx.reply).toHaveBeenCalledWith(
        expect.stringContaining('только владельцу/админу'),
        {},
      );
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('allows shared-memory deletion from a command-admin in a group (finding #41)', async () => {
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '42';
      const tenant = {
        tenant_id: 'tenant-100200300',
        channel: 'telegram',
        chat_id: '100200300',
        folder: 'test-group',
      };
      const opts = createTestOpts({
        tenantRegistry: vi.fn(() => ({
          resolveTelegramChat: vi.fn(() => tenant),
        })) as any,
      });
      const memoryDir =
        '/tmp/claudeclaw-telegram-test-groups/test-group/memory/topics';
      const memoryFile = `${memoryDir}/user.md`;
      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(memoryFile, 'shared group memory');
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const requestCtx = createTextCtx({
        chatType: 'group',
        text: 'удали память',
        fromId: 42,
        messageId: 1,
        replyToBot: true,
      });
      await triggerTextMessage(requestCtx);
      const confirmCtx = createTextCtx({
        chatType: 'group',
        text: 'ПОДТВЕРЖДАЮ УДАЛИТЬ ПАМЯТЬ',
        fromId: 42,
        messageId: 2,
        replyToBot: true,
      });
      await triggerTextMessage(confirmCtx);

      expect(fs.existsSync(memoryFile)).toBe(false);
      expect(eventStoreMock.recordTenantEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'memory_deleted' }),
      );
    });

    it('extracts sender name from first_name', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'Hi', firstName: 'Bob' });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ sender_name: 'Bob' }),
      );
    });

    it('falls back to username when first_name missing', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'Hi' });
      ctx.from.first_name = undefined as any;
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ sender_name: 'alice_user' }),
      );
    });

    it('falls back to user ID when name and username missing', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'Hi', fromId: 42 });
      ctx.from.first_name = undefined as any;
      ctx.from.username = undefined as any;
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ sender_name: '42' }),
      );
    });

    it('uses sender name as chat name for private chats', async () => {
      const opts = createTestOpts({
        registeredGroups: vi.fn(() => ({
          'tg:100200300': {
            name: 'Private',
            folder: 'private',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: 'Hello',
        chatType: 'private',
        firstName: 'Alice',
      });
      await triggerTextMessage(ctx);

      expect(opts.onChatMetadata).toHaveBeenCalledWith(
        'tg:100200300',
        expect.any(String),
        'Alice', // Private chats use sender name
        'telegram',
        false,
      );
    });

    it('uses chat title as name for group chats', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: 'Hello',
        chatType: 'supergroup',
        chatTitle: 'Project Team',
      });
      await triggerTextMessage(ctx);

      expect(opts.onChatMetadata).toHaveBeenCalledWith(
        'tg:100200300',
        expect.any(String),
        'Project Team',
        'telegram',
        true,
      );
    });

    it('converts message.date to ISO timestamp', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const unixTime = 1704067200; // 2024-01-01T00:00:00.000Z
      const ctx = createTextCtx({ text: 'Hello', date: unixTime });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          timestamp: '2024-01-01T00:00:00.500000000000001Z',
        }),
      );
    });
  });

  // --- @mention translation ---

  describe('@mention translation', () => {
    it('translates a bot username mention to trigger format', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: '@runtime_bot what time is it?',
        entities: [{ type: 'mention', offset: 0, length: 12 }],
      });
      ctx.me.username = 'runtime_bot';
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: '@skoobi_bot @runtime_bot what time is it?',
        }),
      );
    });

    it('does not translate if message already matches trigger', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: '@skoobi_bot @runtime_bot hello',
        entities: [{ type: 'mention', offset: 12, length: 12 }],
      });
      ctx.me.username = 'runtime_bot';
      await triggerTextMessage(ctx);

      // Should NOT double-prepend — already starts with @skoobi_bot
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: '@skoobi_bot @runtime_bot hello',
        }),
      );
    });

    it('does not translate mentions of other bots', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: '@some_other_bot hi',
        entities: [{ type: 'mention', offset: 0, length: 15 }],
      });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: '@some_other_bot hi', // No translation
        }),
      );
    });

    it('handles mention in middle of message', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: 'hey @runtime_bot check this',
        entities: [{ type: 'mention', offset: 4, length: 12 }],
      });
      ctx.me.username = 'runtime_bot';
      await triggerTextMessage(ctx);

      // Bot is mentioned, message doesn't match trigger → prepend trigger
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: '@skoobi_bot hey @runtime_bot check this',
        }),
      );
    });

    it('does not trust plain mention-shaped text without a Telegram entity', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: '@runtime_bot hello' });
      ctx.me.username = 'runtime_bot';
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '@runtime_bot hello' }),
      );
    });

    it('handles message with no entities', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({ text: 'plain message' });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: 'plain message',
        }),
      );
    });

    it('ignores non-mention entities', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        text: 'check https://example.com',
        entities: [{ type: 'url', offset: 6, length: 19 }],
      });
      await triggerTextMessage(ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: 'check https://example.com',
        }),
      );
    });
  });

  // --- Non-text messages ---

  describe('non-text messages', () => {
    it('stores photo with placeholder', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({});
      await triggerMediaMessage('message:photo', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Photo]' }),
      );
    });

    it('stores photo with caption', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({ caption: 'Look at this' });
      await triggerMediaMessage('message:photo', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Photo] Look at this' }),
      );
    });

    it.each([
      [
        'forwarded caption',
        { forward_origin: { type: 'user', sender_user: { id: 123 } } },
        'forwarded',
      ],
      [
        'quoted caption',
        { caption_entities: [{ type: 'blockquote', offset: 0, length: 12 }] },
        'quoted',
      ],
      [
        'caption with own code formatting',
        { caption_entities: [{ type: 'pre', offset: 0, length: 12 }] },
        'direct',
      ],
    ])('records %s authority provenance', async (_name, extra, origin) => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await triggerMediaMessage(
        'message:photo',
        createMediaCtx({ caption: 'Replace this', extra }),
      );

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          sender_identity: expect.objectContaining({
            telegram_message_origin: origin,
          }),
        }),
      );
    });

    it('stores saved photo with a relative file reference for agent vision', async () => {
      vi.mocked(downloadTelegramPhoto).mockResolvedValueOnce(
        '/tmp/test-group/received/photo.jpg',
      );
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: {
          photo: [
            {
              file_id: 'small-photo-file',
              file_unique_id: 'small',
            },
            {
              file_id: 'big-photo-file',
              file_unique_id: 'big',
            },
          ],
        },
      });
      await triggerMediaMessage('message:photo', ctx);

      expect(downloadTelegramPhoto).toHaveBeenCalledWith(
        'test-token',
        'big-photo-file',
        'test-group',
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content:
            '[Photo. File: received/photo.jpg — use Read tool to inspect visual context]',
        }),
      );
    });

    it('keeps Grammy context getters when storing saved photos', async () => {
      vi.mocked(downloadTelegramPhoto).mockResolvedValueOnce(
        '/tmp/test-group/received/photo.jpg',
      );
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const plainCtx = createMediaCtx({
        extra: {
          photo: [{ file_id: 'photo-file-id', file_unique_id: 'photo-unique' }],
        },
      });
      const ctx = Object.create({
        get chat() {
          return plainCtx.chat;
        },
        get from() {
          return plainCtx.from;
        },
        get message() {
          return plainCtx.message;
        },
      });
      ctx.me = plainCtx.me;
      await triggerMediaMessage('message:photo', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content:
            '[Photo. File: received/photo.jpg — use Read tool to inspect visual context]',
        }),
      );
    });

    it('stores video fallback when file id is missing', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({});
      await triggerMediaMessage('message:video', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Video]' }),
      );
    });

    it('не пытается скачать видео больше 20 МБ и сразу называет причину', async () => {
      // Oversized files must carry the known limit rather than a generic failure.
      vi.mocked(processTelegramVideoFile).mockClear();
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: {
          video: {
            file_id: 'big-video',
            file_unique_id: 'big-u',
            file_size: 57 * 1024 * 1024,
          },
        },
      });
      await triggerMediaMessage('message:video', ctx);

      expect(processTelegramVideoFile).not.toHaveBeenCalled();
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: expect.stringContaining(
            '[Video — 57 MB, not downloaded: the Telegram Bot API refuses files over 20 MB',
          ),
        }),
      );
    });

    it('stores processed video with transcript and frames', async () => {
      vi.mocked(processTelegramVideoFile).mockResolvedValueOnce({
        videoPath: '/tmp/test-group/received/video.mp4',
        transcript: 'Посмотри ролик',
        framePaths: [
          '/tmp/test-group/received/video-frame-01.jpg',
          '/tmp/test-group/received/video-frame-02.jpg',
        ],
      });
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: { video: { file_id: 'video-file', file_unique_id: 'video-u' } },
      });
      await triggerMediaMessage('message:video', ctx);

      expect(processTelegramVideoFile).toHaveBeenCalledWith(
        'test-token',
        'video-file',
        'test-group',
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content:
            '[Video Transcript: Посмотри ролик. Key-frame files: received/video-frame-01.jpg, received/video-frame-02.jpg]',
        }),
      );
    });

    it('records extracted video key-frames as photo, not video (finding #44)', async () => {
      vi.mocked(processTelegramVideoFile).mockResolvedValueOnce({
        videoPath: '/tmp/test-group/received/video.mp4',
        transcript: 'Посмотри ролик',
        framePaths: [
          '/tmp/test-group/received/video-frame-01.jpg',
          '/tmp/test-group/received/video-frame-02.jpg',
        ],
      });
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: { video: { file_id: 'video-file', file_unique_id: 'video-u' } },
      });
      await triggerMediaMessage('message:video', ctx);

      // recordMedia appends to <GROUPS_DIR>/<folder>/.media-index.jsonl.
      const manifest =
        '/tmp/claudeclaw-telegram-test-groups/test-group/.media-index.jsonl';
      const entries = fs
        .readFileSync(manifest, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { basename: string; type: string });

      const byBasename = Object.fromEntries(
        entries.map((e) => [e.basename, e.type]),
      );
      // The video file keeps type 'video'; the .jpg key-frames are 'photo' so
      // retention uses the photo TTL and stays consistent with the backfill
      // script (which infers '-frame-NN.jpg' as photo by extension).
      expect(byBasename['video.mp4']).toBe('video');
      expect(byBasename['video-frame-01.jpg']).toBe('photo');
      expect(byBasename['video-frame-02.jpg']).toBe('photo');
    });

    it('references video key frames by relative path when there is no transcript', async () => {
      vi.mocked(processTelegramVideoFile).mockResolvedValueOnce({
        videoPath: '/tmp/test-group/received/video.mp4',
        transcript: null,
        framePaths: [
          '/tmp/test-group/received/video-frame-01.jpg',
          '/tmp/test-group/received/video-frame-02.jpg',
        ],
      });
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: { video: { file_id: 'video-file', file_unique_id: 'video-u' } },
      });
      await triggerMediaMessage('message:video', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content:
            '[Video transcription failed or no speech detected. Key-frame files: received/video-frame-01.jpg, received/video-frame-02.jpg]',
        }),
      );
    });

    it('stores video note fallback when file id is missing', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({});
      await triggerMediaMessage('message:video_note', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Video note]' }),
      );
    });

    it('stores processed video note with transcript and frames', async () => {
      vi.mocked(processTelegramVideoNote).mockResolvedValueOnce({
        videoPath: '/tmp/test-group/received/note.mp4',
        transcript: 'Привет из кружочка',
        framePaths: [
          '/tmp/test-group/received/note-frame-01.jpg',
          '/tmp/test-group/received/note-frame-02.jpg',
        ],
      });
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: { video_note: { file_id: 'video-note-file' } },
      });
      await triggerMediaMessage('message:video_note', ctx);

      expect(processTelegramVideoNote).toHaveBeenCalledWith(
        'test-token',
        'video-note-file',
        'test-group',
      );
      // Tier 1 privacy: video note placeholder must not embed absolute
      // host paths, but it should expose relative key-frame paths so the
      // agent can inspect the visual context with the Read tool.
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content:
            '[Video note Transcript: Привет из кружочка. Key-frame files: received/note-frame-01.jpg, received/note-frame-02.jpg]',
        }),
      );
    });

    it('keeps video note placeholders free of absolute paths', async () => {
      vi.mocked(processTelegramVideoNote).mockResolvedValueOnce({
        videoPath: '/tmp/test-group/received/note.mp4',
        transcript: 'Я на пляже',
        framePaths: [
          '/tmp/test-group/received/note-frame-01.jpg',
          '/tmp/test-group/received/note-frame-02.jpg',
        ],
      });
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: { video_note: { file_id: 'video-note-file' } },
      });
      await triggerMediaMessage('message:video_note', ctx);

      const content = vi.mocked(opts.onMessage).mock.calls[0][1].content;
      expect(content).toBe(
        '[Video note Transcript: Я на пляже. Key-frame files: received/note-frame-01.jpg, received/note-frame-02.jpg]',
      );
      expect(content).not.toContain('/tmp/');
    });

    it('stores voice message with placeholder', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({});
      await triggerMediaMessage('message:voice', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Voice message]' }),
      );
    });

    it('downloads voice once and transcribes the saved file through shared STT with auto default', async () => {
      vi.mocked(downloadTelegramAudio).mockResolvedValueOnce(
        '/tmp/claudeclaw-telegram-test-groups/test-group/received/voice.oga',
      );
      vi.mocked(transcribeAudioFile).mockResolvedValueOnce(
        'Привет из голосового',
      );
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: {
          voice: {
            file_id: 'voice-file-id',
            file_unique_id: 'voice-unique-id',
          },
        },
      });
      await triggerMediaMessage('message:voice', ctx);

      expect(downloadTelegramAudio).toHaveBeenCalledTimes(1);
      expect(downloadTelegramAudio).toHaveBeenCalledWith(
        'test-token',
        'voice-file-id',
        'test-group',
        'voice',
        undefined,
      );
      expect(transcribeAudioFile).toHaveBeenCalledTimes(1);
      // The undefined override preserves the common auto-detection default.
      expect(transcribeAudioFile).toHaveBeenCalledWith(
        '/tmp/claudeclaw-telegram-test-groups/test-group/received/voice.oga',
        undefined,
        undefined,
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Voice: Привет из голосового]' }),
      );
    });

    it('creates the host trace before voice download and shares it through STT', async () => {
      const observations: unknown[] = [];
      const trace: OperationTraceObserver = {
        operationIds: ['00000000-0000-4000-8000-000000000001'],
        startStage(stage, details) {
          observations.push({ stage, details });
          return {
            finish(outcome, finalDetails) {
              observations.push({ stage, outcome, details: finalDetails });
            },
          };
        },
      };
      const operationTrace = vi.fn(() => trace);
      const opts = createTestOpts({ operationTrace });
      vi.mocked(downloadTelegramAudio).mockImplementationOnce(async (...args) => {
        expect(operationTrace).toHaveBeenCalledWith('tg:100200300', '1');
        expect(args[4]).toBe(trace);
        expect(observations).toContainEqual({
          stage: 'inbox',
          outcome: 'succeeded',
          details: {},
        });
        return '/tmp/claudeclaw-telegram-test-groups/test-group/received/voice.oga';
      });
      vi.mocked(transcribeAudioFile).mockResolvedValueOnce(
        'Synthetic private transcript',
      );
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      await triggerMediaMessage(
        'message:voice',
        createMediaCtx({ extra: { voice: { file_id: 'private-file-id' } } }),
      );
      expect(operationTrace).toHaveBeenCalledTimes(1);
      expect(transcribeAudioFile).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        trace,
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content: '[Voice: Synthetic private transcript]',
        }),
      );
      // The host owns materialization: the channel cannot infer whether the
      // callback stored, dropped or otherwise handled this message.
      expect(observations).not.toContainEqual(
        expect.objectContaining({ stage: 'materialize' }),
      );
      const diagnostic = JSON.stringify(observations);
      for (const privateValue of [
        'test-token',
        'private-file-id',
        'Synthetic private transcript',
        'tg:100200300',
        '/tmp/',
      ]) {
        expect(diagnostic).not.toContain(privateValue);
      }
    });

    it.each(['factory', 'start', 'finish'] as const)(
      'keeps accepting voice when trace %s throws',
      async (failure) => {
        const trace: OperationTraceObserver = {
          operationIds: [],
          startStage() {
            if (failure === 'start') throw new Error('private diagnostic failure');
            return {
              finish() {
                throw new Error('private diagnostic failure');
              },
            };
          },
        };
        const opts = createTestOpts({
          operationTrace() {
            if (failure === 'factory')
              throw new Error('private diagnostic failure');
            return trace;
          },
        });
        vi.mocked(downloadTelegramAudio).mockResolvedValueOnce('/tmp/voice.oga');
        vi.mocked(transcribeAudioFile).mockResolvedValueOnce('Synthetic text');
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();
        await expect(
          triggerMediaMessage(
            'message:voice',
            createMediaCtx({ extra: { voice: { file_id: 'fixture-id' } } }),
          ),
        ).resolves.toBeUndefined();
        expect(opts.onMessage).toHaveBeenCalledWith(
          'tg:100200300',
          expect.objectContaining({ content: '[Voice: Synthetic text]' }),
        );
        expect(JSON.stringify(loggerMock.error.mock.calls)).not.toContain(
          'private diagnostic failure',
        );
      },
    );

    it('durably captures forwarded media even when the advisory inbox fails, without an early agent input', async () => {
      const accept = vi.fn<MediaIntakeAdapter['accept']>((input) => ({
        kind: 'accepted',
        job: {
          id: '00000000-0000-4000-8000-000000000001',
          revision: 1,
          scope: {
            botId: 'fixture',
            tenantId: 'fixture',
            chatJid: input.message.chat_jid,
            groupFolder: 'test-group',
          },
          input,
          ingestionCursor: 'i:0000000000000001',
          acceptedAtMs: Date.now(),
          deadlineAtMs: Date.now() + 60_000,
          stage: 'accepted',
          downloadAttempts: 0,
          transcriptionAttempts: 0,
        },
      }));
      const adapter: MediaIntakeAdapter = {
        accept,
        listReady: () => [],
        claim: () => undefined,
        beginAttempt: () => undefined,
        prepareDownload: () => undefined,
        checkpointDownload: () => undefined,
        checkpointTranscription: () => undefined,
        materialize: () => ({ kind: 'stale' }),
        failAttempt: () => {},
        release: () => {},
        terminate: () => {},
        isCurrent: () => false,
      };
      const events: string[] = [];
      const opts = createTestOpts({
        mediaIntake: () => adapter,
        operationTrace: () => ({
          operationIds: [],
          startStage(stage) {
            return {
              finish(outcome) {
                events.push(`${stage}:${outcome}`);
              },
            };
          },
        }),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      try {
        vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
          throw new Error('Synthetic advisory inbox failure');
        });
        await triggerMediaMessage(
          'message:voice',
          createMediaCtx({
            extra: {
              forward_origin: {
                type: 'hidden_user',
                sender_user_name: 'Synthetic source',
                date: 1,
              },
              voice: {
                file_id: 'fixture-file',
                file_unique_id: 'fixture-unique',
                duration: 2,
              },
            },
          }),
        );
        expect(accept).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.objectContaining({
              id: '1',
              sender_identity: expect.objectContaining({
                telegram_message_origin: 'forwarded',
              }),
            }),
            media: expect.objectContaining({
              kind: 'voice',
              fileId: 'fixture-file',
              fileUniqueId: 'fixture-unique',
              durationSeconds: 2,
            }),
          }),
        );
        expect(opts.onMessage).not.toHaveBeenCalled();
        expect(downloadTelegramAudio).not.toHaveBeenCalled();
        expect(transcribeAudioFile).not.toHaveBeenCalled();
        expect(events).toContain('inbox:failed');
        expect(events).toContain('accepted:succeeded');
      } finally {
        await channel.disconnect();
      }
    });

    it.each(['throws', 'missing'] as const)(
      'does not fall back when configured intake factory %s',
      async (mode) => {
        const opts = createTestOpts({
          mediaIntake() {
            if (mode === 'throws') throw new MediaIntakePersistenceError();
            return undefined;
          },
        });
        await expect(
          new TelegramChannel('test-token', opts).connect(),
        ).rejects.toBeInstanceOf(MediaIntakePersistenceError);
        expect(downloadTelegramAudio).not.toHaveBeenCalled();
      },
    );

    it('propagates a durable accept failure through the polling error handler', async () => {
      const adapter = {
        accept() {
          throw new MediaIntakePersistenceError();
        },
        listReady: () => [],
      } as unknown as MediaIntakeAdapter;
      const opts = createTestOpts({ mediaIntake: () => adapter });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      try {
        const failure = await triggerMediaMessage(
          'message:voice',
          createMediaCtx({ extra: { voice: { file_id: 'fixture-file' } } }),
        ).catch((error) => error);
        expect(failure).toBeInstanceOf(MediaIntakePersistenceError);
        const pollingError = { error: failure, message: 'fixture' };
        expect(() => currentBot().errorHandler(pollingError)).toThrow();
        expect(opts.onMessage).not.toHaveBeenCalled();
        expect(downloadTelegramAudio).not.toHaveBeenCalled();
      } finally {
        await channel.disconnect();
      }
    });

    it('stores audio with placeholder', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({});
      await triggerMediaMessage('message:audio', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Audio]' }),
      );
    });

    it('downloads audio once and transcribes the saved file through shared STT with auto default', async () => {
      vi.mocked(downloadTelegramAudio).mockResolvedValueOnce(
        '/tmp/claudeclaw-telegram-test-groups/test-group/received/audio.mp3',
      );
      vi.mocked(transcribeAudioFile).mockResolvedValueOnce('audio transcript');
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: {
          audio: {
            file_id: 'audio-file-id',
            file_unique_id: 'audio-unique-id',
            file_name: 'sample.mp3',
          },
        },
      });
      await triggerMediaMessage('message:audio', ctx);

      expect(downloadTelegramAudio).toHaveBeenCalledTimes(1);
      expect(downloadTelegramAudio).toHaveBeenCalledWith(
        'test-token',
        'audio-file-id',
        'test-group',
        'audio',
        undefined,
      );
      expect(transcribeAudioFile).toHaveBeenCalledTimes(1);
      expect(transcribeAudioFile).toHaveBeenCalledWith(
        '/tmp/claudeclaw-telegram-test-groups/test-group/received/audio.mp3',
        undefined,
        undefined,
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Audio: audio transcript]' }),
      );
    });

    it('stores document with filename', async () => {
      vi.mocked(processTelegramDocument).mockResolvedValueOnce({
        filePath: '/tmp/test-group/received/report.pdf',
        originalName: 'report.pdf',
        preview: 'Итого: 120 000 тенге',
        extractedChars: 20,
        extractionStatus: 'ok',
      });
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: {
          document: { file_id: 'doc-file-id', file_name: 'report.pdf' },
        },
      });
      await triggerMediaMessage('message:document', ctx);

      expect(processTelegramDocument).toHaveBeenCalledWith(
        'test-token',
        'doc-file-id',
        'test-group',
        'report.pdf',
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({
          content:
            '[Document: report.pdf. File: received/report.pdf. Preview: Итого: 120 000 тенге]',
        }),
      );
    });

    it('stores document with fallback name when filename missing', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({ extra: { document: {} } });
      await triggerMediaMessage('message:document', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Document: file]' }),
      );
    });

    it('stores sticker with emoji', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({
        extra: { sticker: { emoji: '😂' } },
      });
      await triggerMediaMessage('message:sticker', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Sticker 😂]' }),
      );
    });

    it('stores location with placeholder', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({});
      await triggerMediaMessage('message:location', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Location]' }),
      );
    });

    it('stores contact with placeholder', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({});
      await triggerMediaMessage('message:contact', ctx);

      expect(opts.onMessage).toHaveBeenCalledWith(
        'tg:100200300',
        expect.objectContaining({ content: '[Contact]' }),
      );
    });

    it('ignores non-text messages from unregistered chats', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createMediaCtx({ chatId: 999999 });
      await triggerMediaMessage('message:photo', ctx);

      expect(opts.onMessage).not.toHaveBeenCalled();
    });
  });

  // --- sendMessage ---

  describe('кнопки задач (W25)', () => {
    it('/tasks не перехватывается как команда бота: текст уходит хосту', () => {
      expect(
        isHandledBotCommand({
          text: '/tasks',
          entities: [{ type: 'bot_command', offset: 0, length: 6 }],
        }),
      ).toBe(false);
    });

    it('кнопки — под последней частью сообщения, без кнопок отправка как раньше', async () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      await channel.connect();
      const buttons = [
        [{ text: '⏹ Слежка', callbackData: 'tgtask:s:task-1' }],
        [{ text: 'too long', callbackData: 'x'.repeat(65) }],
      ];
      await channel.sendMessage('tg:100200300', 'z'.repeat(5000), { buttons });
      const api = currentBot().api.sendMessage as ReturnType<typeof vi.fn>;
      expect(api).toHaveBeenCalledTimes(2);
      expect(api.mock.calls[0][2]).toEqual({ parse_mode: 'Markdown' });
      expect(api.mock.calls[1][2]).toEqual({
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⏹ Слежка', callback_data: 'tgtask:s:task-1' }],
          ],
        },
      });
    });

    it('владелец нажал «Остановить»: хост получает задачу, сообщение обновляется', async () => {
      const onTaskControl = vi.fn(async () => ({
        toast: 'Остановлено',
        text: '⏹ Остановил «Слежка».\n\nСейчас в фоне ничего не выполняется.',
        buttons: [],
      }));
      const channel = new TelegramChannel(
        'test-token',
        createAdminOpts({ onTaskControl }),
      );
      await channel.connect();

      const ctx = await triggerCallbackQuery('tgtask:s:task-1');

      expect(onTaskControl).toHaveBeenCalledWith({
        chatJid: 'tg:100200300',
        senderId: '100200300',
        action: { kind: 'stop', taskId: 'task-1' },
      });
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith('Остановлено');
      // No reply_markup: Telegram removes the old buttons.
      expect(ctx.editMessageText).toHaveBeenCalledWith(
        '⏹ Остановил «Слежка».\n\nСейчас в фоне ничего не выполняется.',
        {},
      );
    });

    it('«Остановить все фоновые» и свежие кнопки после остановки', async () => {
      const onTaskControl = vi.fn(async () => ({
        toast: 'Остановлено',
        text: 'итог',
        buttons: [[{ text: '⏹ Другая', callbackData: 'tgtask:s:task-2' }]],
      }));
      const channel = new TelegramChannel(
        'test-token',
        createAdminOpts({ onTaskControl }),
      );
      await channel.connect();

      const ctx = await triggerCallbackQuery('tgtask:all');

      expect(onTaskControl).toHaveBeenCalledWith(
        expect.objectContaining({ action: { kind: 'stop_all_background' } }),
      );
      expect(ctx.editMessageText).toHaveBeenCalledWith('итог', {
        reply_markup: {
          inline_keyboard: [
            [{ text: '⏹ Другая', callback_data: 'tgtask:s:task-2' }],
          ],
        },
      });
    });

    it('не владелец чата кнопкой ничего не останавливает', async () => {
      const onTaskControl = vi.fn();
      const channel = new TelegramChannel(
        'test-token',
        createAdminOpts({ onTaskControl }),
      );
      await channel.connect();

      const ctx = await triggerCallbackQuery('tgtask:s:task-1', {
        from: { id: 999 },
      });

      expect(onTaskControl).not.toHaveBeenCalled();
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
        'Останавливать задачи может только владелец этого чата.',
      );
      expect(ctx.editMessageText).not.toHaveBeenCalled();
    });

    it('гостевой чат: кнопка не работает', async () => {
      const onTaskControl = vi.fn();
      const channel = new TelegramChannel(
        'test-token',
        createAdminOpts({ onTaskControl }),
      );
      await channel.connect();

      await triggerCallbackQuery('tgtask:s:task-1', {
        chat: { id: 555, type: 'private' },
        from: { id: 555 },
      });

      expect(onTaskControl).not.toHaveBeenCalled();
    });
  });

  describe('sendMessage', () => {
    it('sends one quiet progress message and edits it; final reply remains separate', async () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      await channel.connect();
      const api = currentBot().api as any;
      api.sendMessage.mockResolvedValueOnce({ message_id: 52 });
      api.editMessageText = vi.fn().mockResolvedValue(true);
      await channel.sendProgress('tg:100200300', '⏳ Starting', 'turn-1');
      await channel.sendProgress('tg:100200300', '⏳ Checking', 'turn-1');
      await channel.finishProgress('tg:100200300', 'turn-1');
      await channel.sendMessage('tg:100200300', 'Finished');
      expect(await channel.sendProgress('tg:100200300', '⏳ Stale', 'turn-1')).toBe(false);
      expect(api.sendMessage).toHaveBeenNthCalledWith(1, '100200300', '⏳ Starting', { disable_notification: true }, expect.any(AbortSignal));
      expect(api.editMessageText).toHaveBeenCalledWith('100200300', 52, '⏳ Checking', {}, expect.any(AbortSignal));
      expect(api.sendMessage).toHaveBeenNthCalledWith(2, '100200300', 'Finished', { parse_mode: 'Markdown' });
    });

    it('sends message via bot API', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await channel.sendMessage('tg:100200300', 'Hello');

      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        '100200300',
        'Hello',
        { parse_mode: 'Markdown' },
      );
    });

    it('strips tg: prefix from JID', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await channel.sendMessage('tg:-1001234567890', 'Group message');

      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        '-1001234567890',
        'Group message',
        { parse_mode: 'Markdown' },
      );
    });

    it('strips bot-prefixed tg JID before sending through that bot', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', {
        ...opts,
        botId: 'skoobi_friend',
      });
      await channel.connect();

      await channel.sendMessage('tg:skoobi_friend:100200300', 'Hello');

      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        '100200300',
        'Hello',
        { parse_mode: 'Markdown' },
      );
    });

    it('splits messages exceeding 4096 characters', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const longText = 'x'.repeat(5000);
      await channel.sendMessage('tg:100200300', longText);

      expect(currentBot().api.sendMessage).toHaveBeenCalledTimes(2);
      expect(currentBot().api.sendMessage).toHaveBeenNthCalledWith(
        1,
        '100200300',
        'x'.repeat(3900),
        { parse_mode: 'Markdown' },
      );
      expect(currentBot().api.sendMessage).toHaveBeenNthCalledWith(
        2,
        '100200300',
        'x'.repeat(1100),
        { parse_mode: 'Markdown' },
      );
    });

    it.each(['next part', 'plain text fallback', 'rate limit retry', 'lost acknowledgement'])(
      'does not send a stale or duplicate saved final during %s', async (stage) => {
        const channel = new TelegramChannel('test-token', createTestOpts());
        await channel.connect();
        let current = true;
        const api = currentBot().api.sendMessage;
        api.mockImplementationOnce(async () => {
          current = stage === 'lost acknowledgement';
          if (stage === 'rate limit retry') throw Object.assign(new Error('rate limit'), {parameters:{retry_after:0}});
          if (stage === 'plain text fallback') throw new Error("Bad Request: can't parse entities");
          if (stage === 'lost acknowledgement') throw new Error('ECONNRESET');
        });
        const text = stage === 'next part' ? 'x'.repeat(5000) : 'Готовый ответ';
        await expect(channel.sendMessage('tg:100200300', text, {canSend:() => current})).rejects.toThrow();
        expect(api).toHaveBeenCalledTimes(1);
      },
    );

    it('sends exactly one message at 4096 characters', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const exactText = 'y'.repeat(4096);
      await channel.sendMessage('tg:100200300', exactText);

      expect(currentBot().api.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('throws when message delivery fails', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      currentBot().api.sendMessage.mockRejectedValueOnce(
        new Error('Network error'),
      );

      await expect(
        channel.sendMessage('tg:100200300', 'Will fail'),
      ).rejects.toThrow('Network error');
    });

    it('marks Telegram chats unreachable after bot-blocked 403 and skips later sends', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      const blocked = Object.assign(
        new Error(
          "Call to 'sendMessage' failed! (403: Forbidden: bot was blocked by the user)",
        ),
        {
          error_code: 403,
          description: 'Forbidden: bot was blocked by the user',
        },
      );

      currentBot().api.sendMessage.mockRejectedValueOnce(blocked);

      await expect(
        channel.sendMessage('tg:100200300', 'Will fail'),
      ).rejects.toThrow('bot was blocked by the user');

      const state = JSON.parse(
        fs.readFileSync(
          '/tmp/claudeclaw-telegram-test-data/telegram-access-control.json',
          'utf-8',
        ),
      );
      expect(state['tg:100200300'].outboundBlockedReason).toBe(
        'bot_blocked_by_user',
      );

      currentBot().api.sendMessage.mockClear();

      await expect(channel.sendMessage('tg:100200300', 'skip')).rejects.toThrow(
        'Telegram chat unreachable: bot_blocked_by_user',
      );
      expect(currentBot().api.sendMessage).not.toHaveBeenCalled();
    });

    it('falls back to plain text only for Markdown parse errors', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      currentBot()
        .api.sendMessage.mockRejectedValueOnce(
          new Error("Bad Request: can't parse entities"),
        )
        .mockResolvedValueOnce(undefined);

      await channel.sendMessage('tg:100200300', '*broken');

      expect(currentBot().api.sendMessage).toHaveBeenNthCalledWith(
        1,
        '100200300',
        '*broken',
        { parse_mode: 'Markdown' },
      );
      expect(currentBot().api.sendMessage).toHaveBeenNthCalledWith(
        2,
        '100200300',
        '*broken',
        {},
      );
    });

    it('falls back to plain text when Markdown renders the message empty', async () => {
      // A one-character Markdown answer can render as empty. Telegram rejects
      // it with a non-parse error, so delivery must retry the original text.
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      currentBot()
        .api.sendMessage.mockRejectedValueOnce(
          new Error(
            "Call to 'sendMessage' failed! (400: Bad Request: text must be non-empty)",
          ),
        )
        .mockResolvedValueOnce(undefined);

      await expect(
        channel.sendMessage('tg:100200300', '*'),
      ).resolves.toBeUndefined();

      expect(currentBot().api.sendMessage).toHaveBeenNthCalledWith(
        2,
        '100200300',
        '*',
        {},
      );
    });

    it('never calls Telegram for a blank message', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      for (const blank of ['', '   ', '\n\n', '\t ']) {
        await expect(
          channel.sendMessage('tg:100200300', blank),
        ).resolves.toBeUndefined();
      }

      expect(currentBot().api.sendMessage).not.toHaveBeenCalled();
    });

    it('still rethrows unrelated Telegram errors', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      currentBot().api.sendMessage.mockRejectedValue(
        new Error('Bad Request: chat not found'),
      );

      await expect(
        channel.sendMessage('tg:100200300', 'Привет'),
      ).rejects.toThrow('chat not found');
    });

    it('retries once when Telegram returns retry_after', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      const rateLimit = Object.assign(new Error('Too Many Requests'), {
        error: { parameters: { retry_after: 0 } },
      });

      currentBot()
        .api.sendMessage.mockRejectedValueOnce(rateLimit)
        .mockResolvedValueOnce(undefined);

      await channel.sendMessage('tg:100200300', 'retry me');

      expect(currentBot().api.sendMessage).toHaveBeenCalledTimes(2);
    });

    it('throws when bot is not initialized', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      await expect(
        channel.sendMessage('tg:100200300', 'No bot'),
      ).rejects.toThrow('Telegram bot not initialized');
    });
  });

  describe('sendDocument', () => {
    it('rejects an unavailable bot instead of returning a false document ACK', async () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      await expect(channel.sendDocument('tg:fixture', '/synthetic/report.pdf'))
        .rejects.toThrow('Telegram bot not initialized');
    });

    it('sends a document via bot API with a safe caption', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      const file = '/tmp/claudeclaw-telegram-test-document.txt';
      fs.writeFileSync(file, 'document bytes');

      await channel.sendDocument('tg:100200300', file, 'Ready');

      expect(currentBot().api.sendDocument).toHaveBeenCalledWith(
        '100200300',
        expect.objectContaining({ path: file }),
        { caption: 'Ready' },
      );
      fs.rmSync(file, { force: true });
    });

    it('does not report failure when the file disappears during delivery (finding #43)', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      const file = '/tmp/claudeclaw-telegram-test-document-race.txt';
      fs.writeFileSync(file, 'document bytes');

      // Model the file being moved/deleted between the send completing and the
      // post-send size logging. Pre-fix this threw on the post-send statSync
      // and surfaced a successful send as a failure (risking a duplicate).
      (
        currentBot().api.sendDocument as ReturnType<typeof vi.fn>
      ).mockImplementationOnce(async () => {
        fs.rmSync(file, { force: true });
        return undefined;
      });

      await expect(
        channel.sendDocument('tg:100200300', file, 'Ready'),
      ).resolves.toBeUndefined();
      fs.rmSync(file, { force: true });
    });
  });

  describe('sendPhoto', () => {
    it('does not report failure when the file disappears during delivery (finding #43)', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      const file = '/tmp/claudeclaw-telegram-test-photo-race.jpg';
      fs.writeFileSync(file, 'photo bytes');

      (
        currentBot().api.sendPhoto as ReturnType<typeof vi.fn>
      ).mockImplementationOnce(async () => {
        fs.rmSync(file, { force: true });
        return undefined;
      });

      await expect(
        channel.sendPhoto('tg:100200300', file, 'Caption'),
      ).resolves.toBeUndefined();
      fs.rmSync(file, { force: true });
    });
  });

  // --- ownsJid ---

  describe('ownsJid', () => {
    it('owns tg: JIDs', () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      expect(channel.ownsJid('tg:123456')).toBe(true);
    });

    it('owns tg: JIDs with negative IDs (groups)', () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      expect(channel.ownsJid('tg:-1001234567890')).toBe(true);
    });

    it('routes bot-prefixed JIDs only to the matching bot instance', () => {
      const friend = new TelegramChannel('test-token', {
        ...createTestOpts(),
        botId: 'skoobi_friend',
      });
      const lawyer = new TelegramChannel('test-token', {
        ...createTestOpts(),
        botId: 'skoobi_lawyer',
      });

      expect(friend.ownsJid('tg:skoobi_friend:123456')).toBe(true);
      expect(friend.ownsJid('tg:skoobi_lawyer:123456')).toBe(false);
      expect(friend.ownsJid('tg:123456')).toBe(false);
      expect(lawyer.ownsJid('tg:skoobi_lawyer:123456')).toBe(true);
    });

    it('does not own WhatsApp group JIDs', () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      expect(channel.ownsJid('12345@g.us')).toBe(false);
    });

    it('does not own WhatsApp DM JIDs', () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      expect(channel.ownsJid('12345@s.whatsapp.net')).toBe(false);
    });

    it('does not own unknown JID formats', () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      expect(channel.ownsJid('random-string')).toBe(false);
    });
  });

  // --- setTyping ---

  describe('setTyping', () => {
    it('sends typing action when isTyping is true', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await channel.setTyping('tg:100200300', true);

      expect(currentBot().api.sendChatAction).toHaveBeenCalledWith(
        '100200300',
        'typing',
      );
    });

    it('does nothing when isTyping is false', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await channel.setTyping('tg:100200300', false);

      expect(currentBot().api.sendChatAction).not.toHaveBeenCalled();
    });

    it('does nothing when bot is not initialized', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);

      // Don't connect
      await channel.setTyping('tg:100200300', true);

      // No error, no API call
    });

    it('«печатает» держится весь ход до 90-минутного потолка, а не гаснет на 30-й минуте', async () => {
      vi.useFakeTimers();
      try {
        const channel = new TelegramChannel('test-token', createTestOpts());
        await channel.connect();
        await channel.setTyping('tg:100200300', true);
        const sendChatAction = currentBot().api.sendChatAction;

        // Typing remains active during a long-running turn.
        await vi.advanceTimersByTimeAsync(49 * 60_000);
        sendChatAction.mockClear();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sendChatAction).toHaveBeenCalled();

        // Потолок хода админа 90 мин + 2 мин песочницы — ещё живой.
        await vi.advanceTimersByTimeAsync(43 * 60_000 - 10_000);
        sendChatAction.mockClear();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sendChatAction).toHaveBeenCalled();

        // Предохранитель от утечки всё же есть.
        expect(TYPING_MAX_DURATION_MS).toBe(95 * 60_000);
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        sendChatAction.mockClear();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(sendChatAction).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('handles typing indicator failure gracefully', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      currentBot().api.sendChatAction.mockRejectedValueOnce(
        new Error('Rate limited'),
      );

      await expect(
        channel.setTyping('tg:100200300', true),
      ).resolves.toBeUndefined();
    });
  });

  // --- reactToMessage ---

  describe('reactToMessage', () => {
    it('ставит 👀 на сообщение через setMessageReaction', async () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      await channel.connect();

      await expect(
        channel.reactToMessage('tg:100200300', '42', '👀'),
      ).resolves.toBe(true);

      expect(currentBot().api.setMessageReaction).toHaveBeenCalledWith(
        '100200300',
        42,
        [{ type: 'emoji', emoji: '👀' }],
      );
    });

    it.each(['panel-1727000000-abc', '', '0', '-5', '1.5', ' 42'])(
      'не зовёт API для не-телеграмного id: %j',
      async (messageId) => {
        const channel = new TelegramChannel('test-token', createTestOpts());
        await channel.connect();

        await expect(
          channel.reactToMessage('tg:100200300', messageId, '👀'),
        ).resolves.toBe(false);
        expect(currentBot().api.setMessageReaction).not.toHaveBeenCalled();
      },
    );

    it('ошибка Telegram — просто false, без ретраев', async () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      await channel.connect();
      currentBot().api.setMessageReaction.mockRejectedValueOnce(
        Object.assign(new Error('Bad Request: REACTION_INVALID'), {
          error_code: 400,
        }),
      );

      await expect(
        channel.reactToMessage('tg:100200300', '42', '👀'),
      ).resolves.toBe(false);
      expect(currentBot().api.setMessageReaction).toHaveBeenCalledTimes(1);
    });

    it('без подключения — false', async () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      await expect(
        channel.reactToMessage('tg:100200300', '42', '👀'),
      ).resolves.toBe(false);
    });

    it('обёртка нескольких ботов отдаёт вызов владельцу чата', async () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      await channel.connect();
      const multi = new TelegramMultiBotChannel([channel]);

      await expect(
        multi.reactToMessage('tg:100200300', '7', '👀'),
      ).resolves.toBe(true);
      expect(currentBot().api.setMessageReaction).toHaveBeenCalledWith(
        '100200300',
        7,
        [{ type: 'emoji', emoji: '👀' }],
      );
      await expect(
        multi.reactToMessage('12345@s.whatsapp.net', '7', '👀'),
      ).resolves.toBe(false);
    });
  });

  // --- Bot commands ---

  describe('bot commands', () => {
    it('/chatid replies with chat ID and metadata', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('chatid')!;
      const ctx = {
        chat: { id: 100200300, type: 'group' as const },
        from: { first_name: 'Alice' },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('tg:100200300'),
        expect.objectContaining({ parse_mode: 'Markdown' }),
      );
    });

    it('/chatid shows chat type', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('chatid')!;
      const ctx = {
        chat: { id: 555, type: 'private' as const },
        from: { first_name: 'Bob' },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('private'),
        expect.any(Object),
      );
    });

    it('/start replies with onboarding for registered chats', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('start')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Статус: подключён'),
        {},
      );
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('/help includes chat ID for unregistered chats', async () => {
      const opts = createTestOpts({ registeredGroups: vi.fn(() => ({})) });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('help')!;
      const ctx = {
        chat: { id: 555, type: 'private' as const },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('tg:555'),
        {},
      );
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('/start from an unregistered private chat shows language choice and creates the approval request immediately', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('start')!;
      const ctx = {
        chat: { id: 777, type: 'private' as const },
        from: {
          id: 777,
          first_name: 'New',
          last_name: 'User',
          username: 'new_user',
        },
        reply: vi.fn(),
      };

      await handler(ctx);

      // The language chooser is still shown.
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Выберите язык'),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
      // The admin request is now created immediately on /start, without waiting
      // for the language callback.
      expect(opts.onChatMetadata).toHaveBeenCalledWith(
        'tg:777',
        expect.any(String),
        'New User',
        'telegram',
        false,
      );
      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        100200300,
        expect.stringContaining('tg:777'),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Заявка отправлена администратору'),
        {},
      );

      // Selecting a language afterwards notifies the applicant but must not
      // re-notify the admin within the 5-minute cooldown.
      currentBot().api.sendMessage.mockClear();
      const languageCtx = await triggerCallbackQuery('tglang:en', {
        chat: { id: 777, type: 'private' as const },
        from: {
          id: 777,
          first_name: 'New',
          last_name: 'User',
          username: 'new_user',
        },
        reply: vi.fn().mockResolvedValue(undefined),
      });

      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        777,
        expect.stringContaining('Your request was sent'),
        {},
      );
      expect(currentBot().api.sendMessage).not.toHaveBeenCalledWith(
        100200300,
        expect.any(String),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
      expect(languageCtx.reply).not.toHaveBeenCalled();
    });

    it('private_admin rejects untrusted /start without commercial onboarding or approval request', async () => {
      process.env.SKOOBI_PRIVATE_ADMIN_MODE = 'true';
      process.env.OWNER_TELEGRAM_USER_IDS = '100000001,7000000002';
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('start')!;
      const ctx = {
        chat: { id: 777, type: 'private' as const },
        from: {
          id: 777,
          first_name: 'Random',
          username: 'random_user',
        },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('закрытый private/admin бот'),
        {},
      );
      expect(opts.onChatMetadata).not.toHaveBeenCalled();
      expect(currentBot().api.sendMessage).not.toHaveBeenCalledWith(
        100200300,
        expect.any(String),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
    });

    it('private_admin rejects registered random text before the agent path', async () => {
      process.env.SKOOBI_PRIVATE_ADMIN_MODE = 'true';
      process.env.OWNER_TELEGRAM_USER_IDS = '100000001,7000000002';
      const opts = createTestOpts({
        registeredGroups: vi.fn(() => ({
          'tg:555': {
            name: 'Random',
            folder: 'telegram_random',
            trigger: '@skoobi_bot',
            added_at: '2024-01-03T00:00:00.000Z',
            isMain: true,
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        chatId: 555,
        chatType: 'private',
        text: 'Скуби, сделай задачу',
        fromId: 555,
        firstName: 'Random',
      });
      await triggerTextMessage(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('закрытый private/admin бот'),
        {},
      );
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('creates an approval request on the first ordinary message from an unregistered private chat', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const ctx = createTextCtx({
        chatId: 777,
        chatType: 'private',
        text: 'Здравствуйте, хочу пользоваться ассистентом',
        fromId: 777,
        firstName: 'New',
        username: 'new_user',
      });
      await triggerTextMessage(ctx);

      // Admin is notified with an approval keyboard, even though the user never
      // sent /start or picked a language.
      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        100200300,
        expect.stringContaining('tg:777'),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
      // The unregistered message itself is not delivered to the agent.
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('does not re-create an approval request for a denied user who keeps messaging', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      // Seed a previously denied applicant.
      fs.mkdirSync('/tmp/claudeclaw-telegram-test-data', { recursive: true });
      fs.writeFileSync(
        '/tmp/claudeclaw-telegram-test-data/pending-telegram-users.json',
        JSON.stringify({
          'tg:779': {
            jid: 'tg:779',
            name: 'Denied User',
            username: 'denied_user',
            chatType: 'private',
            language: 'ru',
            requestedAt: '2026-05-01T00:00:00.000Z',
            lastSeenAt: '2026-05-01T00:00:00.000Z',
            status: 'denied',
            deniedAt: '2026-05-01T00:00:00.000Z',
          },
        }),
      );

      const ctx = createTextCtx({
        chatId: 779,
        chatType: 'private',
        text: 'Ну пожалуйста, дайте доступ',
        fromId: 779,
        firstName: 'Denied',
        username: 'denied_user',
      });
      await triggerTextMessage(ctx);

      // No admin notification for a denied user.
      expect(currentBot().api.sendMessage).not.toHaveBeenCalledWith(
        100200300,
        expect.any(String),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
      expect(opts.onMessage).not.toHaveBeenCalled();
      // The denied status is preserved.
      const pending = JSON.parse(
        fs.readFileSync(
          '/tmp/claudeclaw-telegram-test-data/pending-telegram-users.json',
          'utf-8',
        ),
      );
      expect(pending['tg:779'].status).toBe('denied');
    });

    it('keeps applicant name from callbackQuery.from during language selection', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      await triggerCallbackQuery('tglang:ru', {
        chat: { id: 778, type: 'private' as const },
        from: undefined,
        callbackQuery: {
          data: 'tglang:ru',
          id: 'callback-1',
          from: {
            id: 778,
            first_name: 'Getter',
            last_name: 'Only',
            username: 'getter_only',
          },
        },
        reply: vi.fn().mockResolvedValue(undefined),
      });

      expect(opts.onChatMetadata).toHaveBeenCalledWith(
        'tg:778',
        expect.any(String),
        'Getter Only',
        'telegram',
        false,
      );
      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        100200300,
        expect.stringContaining('Имя: Getter Only'),
        expect.any(Object),
      );
    });

    it('routes persona-bot access notifications through the default admin bot', async () => {
      const groups = {
        'tg:100200300': {
          name: 'Admin',
          folder: 'telegram_main',
          trigger: '@skoobi_bot',
          added_at: '2024-01-01T00:00:00.000Z',
          isMain: true,
          runtime: 'sandbox' as const,
        },
      };
      const baseOpts = createAdminOpts({
        registeredGroups: vi.fn(() => groups),
      });
      const defaultChannel = new TelegramChannel('default-token', baseOpts);
      await defaultChannel.connect();
      const defaultBot = currentBot();

      const friendChannel = new TelegramChannel('friend-token', {
        ...baseOpts,
        botId: 'skoobi_friend',
        personaId: 'friend',
      });
      defaultChannel.setPeerChannels([defaultChannel, friendChannel]);
      friendChannel.setPeerChannels([defaultChannel, friendChannel]);
      defaultChannel.setOwnerNotificationChannel(defaultChannel);
      friendChannel.setOwnerNotificationChannel(defaultChannel);
      await friendChannel.connect();
      const friendBot = currentBot();

      defaultBot.api.sendMessage.mockClear();
      friendBot.api.sendMessage.mockClear();

      const startHandler = friendBot.commandHandlers.get('start')!;
      await startHandler({
        chat: { id: 777, type: 'private' as const },
        from: {
          id: 777,
          first_name: 'New',
          last_name: 'Friend',
          username: 'new_friend',
        },
        reply: vi.fn(),
      });
      await triggerCallbackQueryOn(friendBot, 'tglang:ru', {
        chat: { id: 777, type: 'private' as const },
        from: {
          id: 777,
          first_name: 'New',
          last_name: 'Friend',
          username: 'new_friend',
        },
        reply: vi.fn().mockResolvedValue(undefined),
      });

      expect(defaultBot.api.sendMessage).toHaveBeenCalledWith(
        100200300,
        expect.stringContaining('tg:skoobi_friend:777'),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
      expect(friendBot.api.sendMessage).not.toHaveBeenCalledWith(
        100200300,
        expect.any(String),
        expect.any(Object),
      );
    });

    it('approves persona-bot pending users from the default admin callback through the owning bot', async () => {
      const groups: Record<string, any> = {
        'tg:100200300': {
          name: 'Admin',
          folder: 'telegram_main',
          trigger: '@skoobi_bot',
          added_at: '2024-01-01T00:00:00.000Z',
          isMain: true,
          runtime: 'sandbox' as const,
        },
      };
      const registerGroup = vi.fn((jid: string, group: any) => {
        groups[jid] = group;
      });
      const baseOpts = createAdminOpts({
        registeredGroups: vi.fn(() => groups),
        registerGroup,
      });
      const defaultChannel = new TelegramChannel('default-token', baseOpts);
      await defaultChannel.connect();
      const defaultBot = currentBot();

      const friendChannel = new TelegramChannel('friend-token', {
        ...baseOpts,
        botId: 'skoobi_friend',
        personaId: 'friend',
      });
      defaultChannel.setPeerChannels([defaultChannel, friendChannel]);
      friendChannel.setPeerChannels([defaultChannel, friendChannel]);
      defaultChannel.setOwnerNotificationChannel(defaultChannel);
      friendChannel.setOwnerNotificationChannel(defaultChannel);
      await friendChannel.connect();
      const friendBot = currentBot();

      const startHandler = friendBot.commandHandlers.get('start')!;
      await startHandler({
        chat: { id: 777, type: 'private' as const },
        from: {
          id: 777,
          first_name: 'New',
          last_name: 'Friend',
          username: 'new_friend',
        },
        reply: vi.fn(),
      });
      await triggerCallbackQueryOn(friendBot, 'tglang:ru', {
        chat: { id: 777, type: 'private' as const },
        from: {
          id: 777,
          first_name: 'New',
          last_name: 'Friend',
          username: 'new_friend',
        },
        reply: vi.fn().mockResolvedValue(undefined),
      });

      defaultBot.api.sendMessage.mockClear();
      friendBot.api.sendMessage.mockClear();

      await triggerCallbackQueryOn(
        defaultBot,
        'tgaccess:approve:skoobi_friend:777',
        {
          chat: { id: 100200300, type: 'private' as const },
          from: { id: 100200300 },
        },
      );

      expect(registerGroup).toHaveBeenCalledWith(
        'tg:skoobi_friend:777',
        expect.objectContaining({
          agentConfig: expect.objectContaining({ personaId: 'friend' }),
        }),
      );
      expect(friendBot.api.sendMessage).toHaveBeenCalledWith(
        777,
        expect.stringContaining('Статус: подключён'),
      );
      expect(defaultBot.api.sendMessage).not.toHaveBeenCalledWith(
        777,
        expect.any(String),
      );
    });

    it('handles expired language callbacks without surfacing a bot error', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const expired = new Error(
        "Call to 'answerCallbackQuery' failed! (400: Bad Request: query is too old and response timeout expired or query ID is invalid)",
      );
      const languageCtx = await triggerCallbackQuery('tglang:ru', {
        chat: { id: 779, type: 'private' as const },
        from: {
          id: 779,
          first_name: 'Slow',
          last_name: 'Click',
          username: 'slow_click',
        },
        answerCallbackQuery: vi.fn().mockRejectedValue(expired),
        reply: vi.fn().mockRejectedValue(new Error('ctx.reply should not run')),
      });

      expect(languageCtx.answerCallbackQuery).toHaveBeenCalled();
      expect(languageCtx.reply).not.toHaveBeenCalled();
      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        779,
        expect.stringContaining('Заявка отправлена'),
        {},
      );
    });

    it('renders the administrator contact in onboarding, request and denial texts', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const helpCtx = {
        chat: { id: 556, type: 'private' as const },
        reply: vi.fn(),
      };
      await currentBot().commandHandlers.get('help')!(helpCtx);
      await requestAccessForUser({ chatId: 778, username: 'contact_check' });
      await triggerCallbackQuery('tgaccess:deny:778');

      const texts = [
        ...helpCtx.reply.mock.calls.map((call: any[]) => call[0]),
        ...currentBot().api.sendMessage.mock.calls.map((call: any[]) => call[1]),
      ].map((text) => String(text));
      expect(texts.some((text) => text.includes('Chat ID: tg:556'))).toBe(true);
      expect(texts.some((text) => text.includes('Заявка отправлена'))).toBe(true);
      expect(texts.some((text) => text.includes('пока не подтвердил доступ'))).toBe(
        true,
      );
      for (const text of texts) expect(text).not.toContain('<ADMIN_CONTACT>');
    });

    // The administrator's contact, the alert chats and the owner folder named
    // in guest prompts belong to one installation: they come from the instance
    // profile and are neutral without it.
    describe('values of the installation (instance profile)', () => {
      afterEach(() => resetInstanceProfileForTests());

      const mainGroup = (name: string, folder: string) => ({
        name,
        folder,
        trigger: '@skoobi_bot',
        added_at: '2024-01-01T00:00:00.000Z',
        isMain: true,
      });

      async function accessTexts(): Promise<string[]> {
        const channel = new TelegramChannel('test-token', createAdminOpts());
        await channel.connect();
        const helpCtx = {
          chat: { id: 556, type: 'private' as const },
          reply: vi.fn(),
        };
        await currentBot().commandHandlers.get('help')!(helpCtx);
        await requestAccessForUser({ chatId: 778, username: 'contact_check' });
        await triggerCallbackQuery('tgaccess:deny:778');
        return [
          ...helpCtx.reply.mock.calls.map((call: any[]) => call[0]),
          ...currentBot().api.sendMessage.mock.calls.map(
            (call: any[]) => call[1],
          ),
        ].map((text) => String(text));
      }

      async function approvedGuest(): Promise<{
        systemPrompt: string;
        claudeMd: string;
      }> {
        const registerGroup = vi.fn();
        const channel = new TelegramChannel(
          'test-token',
          createAdminOpts({
            registerGroup,
            registeredGroups: vi.fn(() => ({
              'tg:100200300': mainGroup('Admin', 'telegram_main'),
            })),
          }),
        );
        await channel.connect();
        await requestAccessForUser();
        await triggerCallbackQuery('tgaccess:approve:777');
        return {
          systemPrompt: registerGroup.mock.calls[0][1].agentConfig.systemPrompt,
          claudeMd: fs.readFileSync(
            '/tmp/claudeclaw-telegram-test-groups/telegram_new_user/CLAUDE.md',
            'utf-8',
          ),
        };
      }

      async function alertedChats(): Promise<number[]> {
        const channel = new TelegramChannel(
          'test-token',
          createAdminOpts({
            registeredGroups: vi.fn(() => ({
              'tg:100777': mainGroup('Owner', 'telegram_main'),
              'tg:100123': mainGroup('Second owner', 'second_main'),
              'tg:7000000002': mainGroup('User A', 'guest_example'),
            })),
          }),
        );
        await channel.connect();
        currentBot().api.sendMessage.mockClear();
        (channel as any).notifyMainChats('system alert');
        return currentBot().api.sendMessage.mock.calls.map(
          (call: any[]) => call[0],
        );
      }

      it('names the neutral administrator contact without a profile', async () => {
        const texts = await accessTexts();

        expect(texts).toContain(
          'Заявка отправлена администратору the bot owner. Я напишу сюда, когда доступ будет подтверждён.',
        );
        expect(texts).toContain(
          'Администратор the bot owner пока не подтвердил доступ к ассистенту.',
        );
        expect(
          texts.some((text) =>
            text.includes('пишите администратору the bot owner'),
          ),
        ).toBe(true);
      });

      it('names the administrator contact of the installation', async () => {
        setInstanceProfileForTests({
          telegram: { adminContact: '@owner_fixture' },
        });

        const texts = await accessTexts();

        expect(texts).toContain(
          'Заявка отправлена администратору @owner_fixture. Я напишу сюда, когда доступ будет подтверждён.',
        );
        expect(texts).toContain(
          'Администратор @owner_fixture пока не подтвердил доступ к ассистенту.',
        );
        expect(
          texts.some((text) =>
            text.includes('пишите администратору @owner_fixture'),
          ),
        ).toBe(true);
        for (const text of texts) expect(text).not.toContain('the bot owner');
      });

      it('inserts a contact with replacement patterns literally', async () => {
        setInstanceProfileForTests({
          telegram: { adminContact: 'desk $& $1' },
        });

        const texts = await accessTexts();

        expect(texts).toContain(
          'Администратор desk $& $1 пока не подтвердил доступ к ассистенту.',
        );
      });

      it('writes neutral guest prompts without a profile', async () => {
        const { systemPrompt, claudeMd } = await approvedGuest();

        expect(systemPrompt).toContain(
          'personal Telegram assistant administered by the bot owner. You are talking with Telegram chat tg:777.',
        );
        expect(systemPrompt).toContain(
          'Access granted by администратор the bot owner.',
        );
        expect(systemPrompt).toContain(
          "the administrator's private files (.env, keys, store/messages.db, groups/owner_main, sessions, browser cookies)",
        );
        expect(systemPrompt).toContain(
          'If the user asks to pass something to администратор the bot owner, save it via memory_save',
        );
        expect(claudeMd).toContain(
          'Доступ выдан: администратор the bot owner.',
        );
        expect(claudeMd).toContain(
          'чтение приватных файлов администратора the bot owner (.env, ключи, store/messages.db, groups/owner_main, sessions, cookies браузеров)',
        );
        expect(claudeMd).toContain(
          'Если попросят передать что-то администратору the bot owner — сохранить',
        );
      });

      it('writes the contact and the owner folder of the installation into guest prompts', async () => {
        setInstanceProfileForTests({
          telegram: {
            adminContact: '@owner_fixture',
            guestPromptOwnerFolder: 'fixture_main',
          },
        });

        const { systemPrompt, claudeMd } = await approvedGuest();

        expect(systemPrompt).toContain(
          'personal Telegram assistant administered by @owner_fixture. You are talking with Telegram chat tg:777.',
        );
        expect(systemPrompt).toContain(
          'Access granted by администратор @owner_fixture.',
        );
        expect(systemPrompt).toContain(
          "the administrator's private files (.env, keys, store/messages.db, groups/fixture_main, sessions, browser cookies)",
        );
        expect(systemPrompt).toContain(
          'If the user asks to pass something to администратор @owner_fixture, save it via memory_save',
        );
        expect(claudeMd).toContain(
          'Доступ выдан: администратор @owner_fixture.',
        );
        expect(claudeMd).toContain(
          'чтение приватных файлов администратора @owner_fixture (.env, ключи, store/messages.db, groups/fixture_main, sessions, cookies браузеров)',
        );
        expect(claudeMd).toContain(
          'Если попросят передать что-то администратору @owner_fixture — сохранить',
        );
        for (const text of [systemPrompt, claudeMd]) {
          expect(text).not.toContain('the bot owner');
          expect(text).not.toContain('owner_main');
        }
      });

      it('sends no operational alerts when no alert chat is configured', async () => {
        expect(await alertedChats()).toEqual([]);
      });

      it('sends operational alerts to the alert chats of the installation', async () => {
        setInstanceProfileForTests({
          telegram: { adminAlertJids: ['tg:100777', '100123'] },
        });

        expect(await alertedChats()).toEqual([100777, 100123]);
      });

      it('prefers SKOOBI_TELEGRAM_ADMIN_ALERT_JIDS to the alert chats of the profile', async () => {
        setInstanceProfileForTests({
          telegram: { adminAlertJids: ['tg:100777'] },
        });
        process.env.SKOOBI_TELEGRAM_ADMIN_ALERT_JIDS = '100123';

        expect(await alertedChats()).toEqual([100123]);
      });

      it('falls back to the alert chats of the profile when the variable names none', async () => {
        setInstanceProfileForTests({
          telegram: { adminAlertJids: ['100777'] },
        });
        process.env.SKOOBI_TELEGRAM_ADMIN_ALERT_JIDS = ' , ';

        expect(await alertedChats()).toEqual([100777]);
      });
    });

    it('/ping replies with bot status', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('ping')!;
      const ctx = { reply: vi.fn() };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith('skoobi_bot is online.', {});
    });

    it('/pending lists pending users with approval buttons for the main chat', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      await requestAccessForUser();

      const handler = currentBot().commandHandlers.get('pending')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn().mockResolvedValue(undefined),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('tg:777'),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: expect.any(Array),
          }),
        }),
      );
    });

    it.each([
      [
        'forwarded command',
        { forward_origin: { type: 'user', sender_user: { id: 777 } } },
      ],
      ['inline-bot command', { via_bot: { id: 321, is_bot: true } }],
    ])(
      'rejects an owner %s before privileged command handling',
      async (_name, metadata) => {
        const opts = createAdminOpts();
        const channel = new TelegramChannel('test-token', opts);
        await channel.connect();

        const handler = currentBot().commandHandlers.get('pending')!;
        const ctx = {
          chat: { id: 100200300, type: 'private' as const },
          from: { id: 100200300 },
          message: {
            text: '/pending',
            date: Math.floor(Date.now() / 1000),
            message_id: 9,
            entities: [{ type: 'bot_command', offset: 0, length: 8 }],
            ...metadata,
          },
          reply: vi.fn().mockResolvedValue(undefined),
        };

        await handler(ctx);

        expect(ctx.reply).toHaveBeenCalledWith(
          'Эта команда доступна только владельцу бота.',
          {},
        );
      },
    );

    it('sends operational admin alerts only to configured alert recipients', async () => {
      process.env.SKOOBI_TELEGRAM_ADMIN_ALERT_JIDS = 'tg:100000001';
      const opts = createAdminOpts({
        registeredGroups: vi.fn(() => ({
          'tg:100000001': {
            name: 'Owner',
            folder: 'telegram_main',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            isMain: true,
          },
          'tg:7000000002': {
            name: 'User A',
            folder: 'guest_example',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            isMain: true,
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      currentBot().api.sendMessage.mockClear();

      (channel as any).notifyMainChats('system alert');

      expect(currentBot().api.sendMessage).toHaveBeenCalledTimes(1);
      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        100000001,
        'system alert',
      );
      expect(currentBot().api.sendMessage).not.toHaveBeenCalledWith(
        7000000002,
        expect.any(String),
      );
    });

    it('logs unreachable pending-owner notifications as warn, not error', async () => {
      const opts = createAdminOpts({
        registeredGroups: vi.fn(() => ({
          'tg:100000001': {
            name: 'Owner',
            folder: 'telegram_main',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            isMain: true,
          },
          'tg:7000000002': {
            name: 'User A',
            folder: 'guest_example',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            isMain: true,
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      currentBot().api.sendMessage.mockImplementation((chatId: number) => {
        if (chatId === 7000000002) {
          return Promise.reject({
            name: 'GrammyError',
            error_code: 400,
            description: 'Bad Request: chat not found',
          });
        }
        return Promise.resolve(undefined);
      });

      await requestAccessForUser();

      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerJid: 'tg:7000000002',
          applicantJid: 'tg:777',
        }),
        'Failed to notify owner about pending Telegram user',
      );
      expect(loggerMock.error).not.toHaveBeenCalledWith(
        expect.anything(),
        'Failed to notify owner about pending Telegram user',
      );
    });

    it('approves a pending Telegram user from an owner button', async () => {
      const registerGroup = vi.fn();
      const opts = createAdminOpts({
        registerGroup,
        registeredGroups: vi.fn(() => ({
          'tg:100200300': {
            name: 'Admin',
            folder: 'telegram_main',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            isMain: true,
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      await requestAccessForUser();

      const cbCtx = await triggerCallbackQuery('tgaccess:approve:777');

      expect(registerGroup).toHaveBeenCalledWith(
        'tg:777',
        expect.objectContaining({
          name: 'New',
          folder: 'telegram_new_user',
          requiresTrigger: false,
          runtime: 'sandbox',
          agentConfig: expect.objectContaining({
            systemPrompt: expect.stringContaining('Relationship memory'),
          }),
        }),
      );
      const registeredGroup = registerGroup.mock.calls[0][1];
      expect(registeredGroup.agentConfig.systemPrompt).toContain(
        'memory_get with file="memory/topics/new-user-context.md"',
      );
      expect(registeredGroup.agentConfig.systemPrompt).toContain(
        'memory_save with category="topic" topic="new-user-context"',
      );
      const claudeMd = fs.readFileSync(
        '/tmp/claudeclaw-telegram-test-groups/telegram_new_user/CLAUDE.md',
        'utf-8',
      );
      expect(claudeMd).toContain('memory/topics/new-user-context.md');
      expect(claudeMd).toContain('category="topic"');
      expect(cbCtx.answerCallbackQuery).toHaveBeenCalledWith(
        'Пользователь активирован.',
      );
      expect(cbCtx.editMessageText).toHaveBeenCalledWith(
        expect.stringContaining('Активировано'),
      );
      expect(currentBot().api.sendMessage).toHaveBeenCalledWith(
        777,
        expect.stringContaining('Статус: подключён'),
      );
    });

    it('treats a repeated approve callback as already activated', async () => {
      const registerGroup = vi.fn();
      const groups: Record<string, any> = {
        'tg:100200300': {
          name: 'Admin',
          folder: 'telegram_main',
          trigger: '@skoobi_bot',
          added_at: '2024-01-01T00:00:00.000Z',
          isMain: true,
        },
      };
      registerGroup.mockImplementation((jid, group) => {
        groups[jid] = group;
      });
      const registeredGroups = vi.fn(() => groups);
      const opts = createAdminOpts({ registerGroup, registeredGroups });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      await requestAccessForUser();

      const firstCtx = await triggerCallbackQuery('tgaccess:approve:777');
      const secondCtx = await triggerCallbackQuery('tgaccess:approve:777');

      expect(registerGroup).toHaveBeenCalledOnce();
      expect(firstCtx.answerCallbackQuery).toHaveBeenCalledWith(
        'Пользователь активирован.',
      );
      expect(secondCtx.answerCallbackQuery).toHaveBeenCalledWith(
        'Пользователь уже активирован.',
      );
      expect(secondCtx.editMessageText).toHaveBeenCalledWith(
        expect.stringContaining('Активировано ранее'),
      );
    });

    it('reports already activated when an old approve button points to an existing group', async () => {
      const registerGroup = vi.fn();
      const registeredGroups = vi.fn(() => ({
        'tg:100200300': {
          name: 'Admin',
          folder: 'telegram_main',
          trigger: '@skoobi_bot',
          added_at: '2024-01-01T00:00:00.000Z',
          isMain: true,
        },
        'tg:777': {
          name: 'New',
          folder: 'telegram_new_user',
          trigger: '@skoobi_bot',
          added_at: '2024-01-02T00:00:00.000Z',
          runtime: 'sandbox' as const,
        },
      }));
      const opts = createAdminOpts({ registerGroup, registeredGroups });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      await requestAccessForUser();

      const cbCtx = await triggerCallbackQuery('tgaccess:approve:777');

      expect(cbCtx.answerCallbackQuery).toHaveBeenCalledWith(
        'Пользователь уже активирован.',
      );
      expect(cbCtx.editMessageText).toHaveBeenCalledWith(
        expect.stringContaining('Активировано ранее'),
      );
      expect(registerGroup).not.toHaveBeenCalled();
    });

    it('rejects approval callbacks from non-owner users', async () => {
      const registerGroup = vi.fn();
      const opts = createAdminOpts({ registerGroup });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();
      await requestAccessForUser();

      const cbCtx = await triggerCallbackQuery('tgaccess:approve:777', {
        from: { id: 777 },
      });

      expect(registerGroup).not.toHaveBeenCalled();
      expect(cbCtx.answerCallbackQuery).toHaveBeenCalledWith(
        'Только владелец может подтверждать заявки.',
      );
    });

    it('/users lists Telegram users for the main chat', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('users')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Telegram users: 2'),
        {},
      );
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('tg:555'),
        {},
      );
    });

    it('/users requires Telegram from.id even in a main chat', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('users')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('только владельцу'),
        {},
      );
      expect(hostDbMock.knownChatNames).not.toHaveBeenCalled();
    });

    it('/users rejects display-name spoofing without owner from.id', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('users')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 555, first_name: 'Admin', username: 'owner' },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('только владельцу'),
        {},
      );
      expect(hostDbMock.knownChatNames).not.toHaveBeenCalled();
    });

    it('/users prefers recovered DB names over technical tg IDs', async () => {
      hostDbMock.knownChatNames.mockReturnValueOnce([
        { jid: 'tg:555', name: 'Recovered Guest' },
      ]);
      const opts = createAdminOpts({
        registeredGroups: vi.fn(() => ({
          'tg:100200300': {
            name: 'Admin',
            folder: 'telegram_main',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            isMain: true,
            runtime: 'sandbox' as const,
          },
          'tg:555': {
            name: 'tg:555',
            folder: 'telegram_guest',
            trigger: '@skoobi_bot',
            added_at: '2024-01-02T00:00:00.000Z',
            runtime: 'sandbox' as const,
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('users')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Recovered Guest — tg:555'),
        {},
      );
    });

    it('/users rejects non-main chats', async () => {
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('users')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('только владельцу'),
        {},
      );
      expect(hostDbMock.knownChatNames).not.toHaveBeenCalled();
    });

    it('/lastseen reports DB activity for the main chat', async () => {
      hostDbMock.knownChatNames.mockReturnValueOnce([]);
      hostDbMock.chatsLastSeen.mockReturnValueOnce([
        {
          jid: 'tg:555',
          last_message_time: '2026-05-11T05:30:00.000Z',
        },
      ]);
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('lastseen')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Последняя активность'),
        {},
      );
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Guest: 11.05.2026'),
        {},
      );
    });

    it('/health reports process and queue status for the main chat', async () => {
      hostDbMock.messagesToday.mockReturnValueOnce(42);
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('health')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Health: ok'),
        {},
      );
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Messages today: 42'),
        {},
      );
    });

    it('/health allows global owner/admin allowlist users and rejects random callers', async () => {
      process.env.OWNER_TELEGRAM_USER_IDS = '100000001,7000000002';
      hostDbMock.messagesToday.mockReturnValue(7);
      const opts = createTestOpts({
        registeredGroups: vi.fn(() => ({
          'tg:100000001': {
            name: 'Owner',
            folder: 'telegram_main',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            isMain: true,
          },
          'tg:7000000002': {
            name: 'User A',
            folder: 'guest_example',
            trigger: '@skoobi_bot',
            added_at: '2024-01-02T00:00:00.000Z',
            isMain: true,
          },
          'tg:555': {
            name: 'Random',
            folder: 'telegram_random',
            trigger: '@skoobi_bot',
            added_at: '2024-01-03T00:00:00.000Z',
            isMain: true,
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('health')!;
      const ownerCtx = {
        chat: { id: 100000001, type: 'private' as const },
        from: { id: 100000001, first_name: 'Owner' },
        reply: vi.fn(),
      };
      const userBCtx = {
        chat: { id: 7000000002, type: 'private' as const },
        from: { id: 7000000002, first_name: 'User B' },
        reply: vi.fn(),
      };
      const randomCtx = {
        chat: { id: 555, type: 'private' as const },
        from: { id: 555, first_name: 'Random' },
        reply: vi.fn(),
      };

      await handler(ownerCtx);
      await handler(userBCtx);
      await handler(randomCtx);

      expect(ownerCtx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Health: ok'),
        {},
      );
      expect(userBCtx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Health: ok'),
        {},
      );
      expect(randomCtx.reply).toHaveBeenCalledWith(
        'Эта команда доступна только владельцу бота.',
        {},
      );
    });

    it('/stats reports today online users and message totals without content', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-10T12:00:00.000Z'));
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '777';
      hostDbMock.statsUsersToday.mockReturnValueOnce([
        { sender: '42', display_name: 'Alice', message_count: 2 },
        { sender: '43', display_name: 'Bob', message_count: 1 },
      ]);
      hostDbMock.statsTotalsToday.mockReturnValueOnce({
        user_messages: 3,
        bot_messages: 1,
      });
      const opts = createTestOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('stats')!;
      const ctx = {
        chat: { id: 999, type: 'private' as const },
        from: { id: 777 },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(hostDbMock.statsUsersToday).toHaveBeenCalledWith(
        '2026-06-09T19:00:00.000Z',
      );
      expect(hostDbMock.statsTotalsToday).toHaveBeenCalledWith(
        '2026-06-09T19:00:00.000Z',
      );
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Сегодня онлайн: 2 юзеров'),
        {},
      );
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('1. Alice — 2 сообщений'),
        {},
      );
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining(
          'Всего сообщений: 4 (от юзеров: 3, от бота: 1)',
        ),
        {},
      );
      expect(ctx.reply.mock.calls[0][0]).not.toContain('secret message');
    });

    it('/engine reports live engine structure without usage remainders', async () => {
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '777';
      process.env.SKOOBI_MODEL_GATEWAY_TYPE = 'codex_subscription_cli';
      process.env.SKOOBI_CODEX_SUBSCRIPTION_ENABLED = 'true';
      process.env.SKOOBI_CODEX_MODEL = 'gpt-5.6-sol';
      process.env.SKOOBI_CODEX_FALLBACK_MODEL = 'gpt-5.6-terra';
      process.env.SKOOBI_CODEX_ALLOW_MODEL_DOWNGRADE = 'false';
      process.env.SKOOBI_CODEX_REASONING_EFFORT = 'xhigh';
      process.env.SKOOBI_QUOTA_DEGRADED_MODEL = 'gpt-5.6-terra';
      process.env.SKOOBI_SANDBOX_CODEX_PRIMARY = 'true';
      process.env.SKOOBI_CLAUDE_FALLBACK_ENABLED = 'false';
      const home = '/tmp/claudeclaw-telegram-test-home';
      const previousHome = process.env.HOME;
      process.env.HOME = home;
      fs.mkdirSync(`${home}/.codex`, { recursive: true });
      fs.writeFileSync(
        `${home}/.codex/config.toml`,
        'model = "gpt-5.2"\nmodel_fallback = "gpt-5.1"\n',
      );
      execFileMock.mockImplementation(
        (file: string, args: any, options: any, callback?: any) => {
          const cb = typeof options === 'function' ? options : callback;
          if (file === 'codex' && args?.[0] === '--version') {
            cb?.(null, 'codex 1.0.0', '');
            return {} as any;
          }
          if (
            file === 'codex' &&
            args?.[0] === 'login' &&
            args?.[1] === 'status'
          ) {
            cb?.(null, 'Logged in as test@example.com', '');
            return {} as any;
          }
          cb?.(null, '', '');
          return {} as any;
        },
      );
      const opts = createTestOpts({
        registeredGroups: vi.fn(() => ({
          'tg:999': {
            name: 'Admin Chat',
            folder: 'admin-chat',
            trigger: '@skoobi_bot',
            added_at: '2024-01-01T00:00:00.000Z',
            agentConfig: { model: 'claude-sonnet-4-5' },
          },
        })),
      });
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('engine')!;
      const ctx = {
        chat: { id: 999, type: 'private' as const },
        from: { id: 777 },
        reply: vi.fn(),
      };

      try {
        await handler(ctx);
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }

      const reply = ctx.reply.mock.calls[0][0] as string;
      expect(reply).toContain('Движок чата');
      expect(reply).toContain('├ Активный LLM: OpenAI Codex');
      expect(reply).toContain('│   модель: gpt-5.6-sol');
      expect(reply).toContain('│   reasoning: xhigh');
      expect(reply).toContain('│   маршрут: full-agent');
      expect(reply).toContain('├ Degraded: gpt-5.6-terra');
      expect(reply).toContain('├ Codex fallback: выключен');
      expect(reply).toContain(
        '└ Claude fallback: выключен; legacy preset: claude-sonnet-4-5',
      );
      expect(reply).toContain('│   статус Codex: включена');
      expect(reply).not.toContain('осталось');
    });

    it('/engine checks the pinned SKOOBI_CODEX_COMMAND, not codex from PATH (SEC-13)', async () => {
      process.env.SKOOBI_TELEGRAM_COMMAND_ADMIN_IDS = '777';
      process.env.SKOOBI_MODEL_GATEWAY_TYPE = 'codex_subscription_cli';
      process.env.SKOOBI_CODEX_SUBSCRIPTION_ENABLED = 'true';
      process.env.SKOOBI_CODEX_MODEL = 'gpt-5.6-sol';
      const pinned = '/opt/skoobi/node_modules/.skoobi-codex-0.166.0/bin/codex';
      process.env.SKOOBI_CODEX_COMMAND = pinned;
      const called: string[] = [];
      execFileMock.mockImplementation(
        (file: string, args: any, options: any, callback?: any) => {
          const cb = typeof options === 'function' ? options : callback;
          called.push(file);
          if (file !== pinned) {
            cb?.(new Error('wrong codex binary'), '', '');
            return {} as any;
          }
          if (args?.[0] === '--version') {
            cb?.(null, 'codex-cli 0.166.0\n', '');
            return {} as any;
          }
          cb?.(null, 'Logged in using ChatGPT', '');
          return {} as any;
        },
      );
      const channel = new TelegramChannel('test-token', createTestOpts());
      await channel.connect();
      const ctx = {
        chat: { id: 999, type: 'private' as const },
        from: { id: 777 },
        reply: vi.fn(),
      };

      try {
        await currentBot().commandHandlers.get('engine')!(ctx);
      } finally {
        delete process.env.SKOOBI_CODEX_COMMAND;
      }

      const reply = ctx.reply.mock.calls[0][0] as string;
      expect(called).not.toContain('codex');
      expect(called).toContain(pinned);
      expect(reply).toContain('│   статус Codex: включена (0.166.0)');
    });

    it('reports the public model and effort for a Codex chat with no explicit overrides', () => {
      process.env.SKOOBI_MODEL_GATEWAY_TYPE = 'codex_subscription_cli';
      process.env.SKOOBI_CODEX_SUBSCRIPTION_ENABLED = 'true';
      process.env.SKOOBI_TELEGRAM_OWNER_LIVE_ENABLED = 'true';
      expect(readSkoobiEngineRuntimeStatus()).toMatchObject({
        codexActive: true,
        model: 'gpt-6.2-sol',
        reasoningEffort: 'xhigh',
      });
    });

    it('reports a per-group full-agent route only while the global kill switch is enabled', () => {
      process.env.SKOOBI_MODEL_GATEWAY_TYPE = 'codex_subscription_cli';
      process.env.SKOOBI_CODEX_SUBSCRIPTION_ENABLED = 'true';
      process.env.SKOOBI_CODEX_MODEL = 'gpt-5.6-sol';
      process.env.SKOOBI_TELEGRAM_OWNER_LIVE_ENABLED = 'true';
      process.env.SKOOBI_CODEX_OWNER_FULL_AGENT_ENABLED = 'true';
      const group = {
        isMain: true,
        agentConfig: { codexFullAgentPrimary: true },
      };

      expect(readSkoobiEngineRuntimeStatus(group).route).toBe(
        'full-agent для этого owner-чата',
      );
      process.env.SKOOBI_CODEX_OWNER_FULL_AGENT_ENABLED = 'false';
      expect(readSkoobiEngineRuntimeStatus(group).route).toBe('live для owner');
    });

    async function runStatus(overrides?: Partial<TelegramChannelOpts>) {
      const channel = new TelegramChannel('test-token', createAdminOpts(overrides));
      await channel.connect();
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        reply: vi.fn(),
      };
      await currentBot().commandHandlers.get('status')!(ctx);
      return ctx.reply.mock.calls[0] as [string, Record<string, unknown>?];
    }

    it('/status reports the effective Codex model instead of hardcoded Opus', async () => {
      process.env.SKOOBI_MODEL_GATEWAY_TYPE = 'codex_subscription_cli';
      process.env.SKOOBI_CODEX_SUBSCRIPTION_ENABLED = 'true';
      process.env.SKOOBI_CODEX_MODEL = 'gpt-5.6-sol';
      process.env.SKOOBI_SANDBOX_CODEX_PRIMARY = 'true';

      const [reply] = await runStatus({
        serviceHealth: async () => ({ checked: true, services: [], problems: [] }),
      });

      expect(reply).toContain('gpt-5.6-sol через Codex');
      expect(reply).not.toContain('Opus 4.8');
    });

    it('/status answers in plain Russian: all good, no technical jargon (M-C48)', async () => {
      hostDbMock.messagesToday.mockImplementation(() => 42);
      const [reply, options] = await runStatus({
        serviceHealth: async () => ({ checked: true, services: [], problems: [] }),
      });

      expect(reply.split('\n')[0]).toBe('skoobi_bot: ✅ всё в порядке');
      expect(reply).toContain('Сообщений сегодня: 42');
      expect(reply).toMatch(/Работает без перезапуска: /);
      for (const jargon of ['Runtime', 'Uptime', 'RSS', 'load', 'CPU', 'Node']) {
        expect(reply).not.toContain(jargon);
      }
      // Plain text: service names and model ids must not break Markdown.
      expect(options?.parse_mode).toBeUndefined();
    });

    it('/status counts and names the problems (M-C48)', async () => {
      const [reply] = await runStatus({
        serviceHealth: async () => ({
          checked: true,
          services: [],
          problems: [
            { id: 'helper', name: 'Хелпер', state: 'down', detail: 'служба не загружена' },
            {
              id: 'offsite-backup',
              name: 'Резервная копия',
              state: 'warn',
              detail: 'давно не отчитывалась',
            },
          ],
        }),
      });

      expect(reply.split('\n')[0]).toBe('skoobi_bot: ⚠️ проблем: 2');
      expect(reply).toContain('• Хелпер — служба не загружена');
      expect(reply).toContain('• Резервная копия — давно не отчитывалась');
    });

    it('/status shows an instance profile that was ignored or partly used as a problem', async () => {
      const healthy = async () => ({ checked: true, services: [], problems: [] });
      const clean = { file: null, unusable: null, invalidKeys: [], unknownKeys: [] };

      // The profile of a test run is clean: nothing is added to the report.
      const [fine] = await runStatus({ serviceHealth: healthy });
      expect(fine.split('\n')[0]).toBe('skoobi_bot: ✅ всё в порядке');
      expect(fine).not.toContain('Профиль инстанса');

      const [ignored] = await runStatus({
        serviceHealth: healthy,
        instanceProfileStatus: () => ({
          ...clean,
          file: '/Users/example/app/config/instance.json',
          unusable: 'invalid JSON',
        }),
      });
      expect(ignored.split('\n')[0]).toBe('skoobi_bot: ⚠️ проблем: 1');
      expect(ignored).toContain(
        '• Профиль инстанса — файл config/instance.json не читается, работаю на значениях по умолчанию',
      );
      // The location on disk stays in the log.
      expect(ignored).not.toContain('/Users/example/');

      const [partly] = await runStatus({
        serviceHealth: async () => ({
          checked: true,
          services: [],
          problems: [
            { id: 'helper', name: 'Хелпер', state: 'down', detail: 'служба не загружена' },
          ],
        }),
        instanceProfileStatus: () => ({
          ...clean,
          invalidKeys: ['telegram.adminAlertJids', 'google.defaultCalendarId'],
          unknownKeys: ['typo'],
        }),
      });
      expect(partly.split('\n')[0]).toBe('skoobi_bot: ⚠️ проблем: 2');
      expect(partly).toContain(
        '• Профиль инстанса — неверные значения (взяты по умолчанию): telegram.adminAlertJids, google.defaultCalendarId; неизвестные ключи: typo',
      );

      // A check that fails does not take /status down with it.
      const [survived] = await runStatus({
        serviceHealth: healthy,
        instanceProfileStatus: () => {
          throw new Error('status fixture failure');
        },
      });
      expect(survived.split('\n')[0]).toBe('skoobi_bot: ✅ всё в порядке');
    });

    it('names at most five keys of a broken instance profile', () => {
      const clean = { file: null, unusable: null, invalidKeys: [], unknownKeys: [] };
      expect(instanceProfileProblemRu(clean)).toBeNull();
      expect(
        instanceProfileProblemRu({
          ...clean,
          invalidKeys: ['a.one', 'a.two', 'a.three', 'a.four', 'a.five', 'a.six', 'a.seven'],
        }),
      ).toBe(
        'неверные значения (взяты по умолчанию): a.one, a.two, a.three, a.four, a.five и ещё 2',
      );
    });

    it('formats the uptime in plain Russian (M-C48)', () => {
      expect(formatUptimeRu(20)).toBe('меньше минуты');
      expect(formatUptimeRu(5 * 60 + 7)).toBe('5 мин');
      expect(formatUptimeRu(3 * 3600 + 12 * 60)).toBe('3 ч 12 мин');
      expect(formatUptimeRu(3 * 3600)).toBe('3 ч');
      expect(formatUptimeRu(2 * 86_400 + 3 * 3600 + 59)).toBe('2 дн 3 ч');
    });

    it('/status asks launchd about the main label the installation runs under', async () => {
      const original = process.env.SKOOBI_SERVICE_LABEL;
      const probe = (loadedLabel: string) => {
        const asked: string[] = [];
        return {
          asked,
          deps: {
            platform: 'darwin',
            home: '/Users/example/account',
            uid: 501,
            now: () => 0,
            mtimeMs: () => null,
            exists: (file: string) =>
              file ===
              `/Users/example/account/Library/LaunchAgents/${loadedLabel}.plist`,
            launchctl: async (args: string[]) => {
              asked.push(args.join(' '));
              if (args[0] === 'list') return `123\t0\t${loadedLabel}\n`;
              if (args[0] === 'print-disabled') return '';
              if (args[1] === `gui/501/${loadedLabel}`) {
                return 'last exit code = 0\nruns = 1';
              }
              throw new Error('not loaded');
            },
          },
        };
      };
      const mainState = async (loadedLabel: string) => {
        const { asked, deps } = probe(loadedLabel);
        const report = await collectStatusServices(deps);
        return {
          asked,
          main: report.services.find((service) => service.id === 'main')?.state,
        };
      };
      try {
        // No setting: the label of the instance profile (neutral in tests).
        delete process.env.SKOOBI_SERVICE_LABEL;
        expect(await mainState('com.skoobi.default')).toMatchObject({
          main: 'ok',
        });
        expect((await mainState('com.skoobi.team_1')).main).toBe('off');

        // The installer wrote another label: /status follows it, like the panel.
        process.env.SKOOBI_SERVICE_LABEL = 'com.skoobi.team_1';
        const custom = await mainState('com.skoobi.team_1');
        expect(custom.main).toBe('ok');
        expect(custom.asked).toContain('print gui/501/com.skoobi.team_1');
        expect(custom.asked).not.toContain('print gui/501/com.skoobi.default');

        // A label the installer could not have written is not asked about.
        process.env.SKOOBI_SERVICE_LABEL = 'com.example.other; rm -rf';
        const invalid = await mainState('com.skoobi.default');
        expect(invalid.main).toBe('ok');
        expect(invalid.asked).toContain('print gui/501/com.skoobi.default');

        // The label of an installation that predates the setting comes from
        // its profile and is asked about when nothing is configured.
        delete process.env.SKOOBI_SERVICE_LABEL;
        setInstanceProfileForTests({
          launchd: { mainLabel: 'com.example.fixture-main' },
        });
        expect((await mainState('com.skoobi.default')).asked).toContain(
          'print gui/501/com.example.fixture-main',
        );

        // A profile that gives its main unit a label of its own keeps it:
        // /status of such an installation never read the setting.
        setInstanceProfileForTests({
          launchd: {
            mainLabel: 'com.example.fixture-main',
            units: [
              {
                id: 'main',
                name: 'Main',
                label: 'com.example.fixture-main',
                kind: 'daemon',
              },
            ],
          },
        });
        for (const configured of [
          'com.skoobi.team_1',
          'com.example.other; rm -rf',
        ]) {
          process.env.SKOOBI_SERVICE_LABEL = configured;
          const own = await mainState('com.example.fixture-main');
          expect(own.main).toBe('ok');
          expect(own.asked).toContain('print gui/501/com.example.fixture-main');
          expect(own.asked).not.toContain('print gui/501/com.skoobi.team_1');
        }
      } finally {
        resetInstanceProfileForTests();
        if (original === undefined) delete process.env.SKOOBI_SERVICE_LABEL;
        else process.env.SKOOBI_SERVICE_LABEL = original;
      }
    });

    it('/status says honestly when the services could not be checked (M-C48)', async () => {
      const [reply] = await runStatus({
        serviceHealth: async () => {
          throw new Error('launchctl exploded');
        },
      });

      expect(reply.split('\n')[0]).toBe('skoobi_bot: ✅ бот работает');
      expect(reply).toContain('Службы этого компьютера проверить не удалось.');
    });

    it('/stats rejects non-admin command callers', async () => {
      const opts = createAdminOpts();
      const channel = new TelegramChannel('test-token', opts);
      await channel.connect();

      const handler = currentBot().commandHandlers.get('stats')!;
      const ctx = {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 555, first_name: 'Guest' },
        reply: vi.fn(),
      };

      await handler(ctx);

      expect(ctx.reply).toHaveBeenCalledWith(
        'Команда доступна только админу.',
        {},
      );
      expect(hostDbMock.statsUsersToday).not.toHaveBeenCalled();
    });
  });

  // --- Owner-only command + callback hardening ---

  describe('/storage folder guard (path traversal)', () => {
    function ownerCtx(arg: string) {
      return {
        chat: { id: 100200300, type: 'private' as const },
        from: { id: 100200300 },
        match: arg,
        reply: vi.fn().mockResolvedValue(undefined),
      };
    }

    it('rejects a path-traversal folder arg without calling storageForFolder', async () => {
      const channel = new TelegramChannel('test-token', createAdminOpts());
      await channel.connect();

      const handler = currentBot().commandHandlers.get('storage')!;
      const ctx = ownerCtx('../../../../etc');
      await handler(ctx);
      // flush replySafely's deferred ctx.reply microtask
      await new Promise((r) => setTimeout(r, 0));

      expect(adminStorageMock.storageForFolder).not.toHaveBeenCalled();
      expect(adminStorageMock.storageOverview).not.toHaveBeenCalled();
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Недопустимое имя папки'),
        {},
      );
    });

    it('rejects folder args containing slashes or backslashes', async () => {
      const channel = new TelegramChannel('test-token', createAdminOpts());
      await channel.connect();

      const handler = currentBot().commandHandlers.get('storage')!;
      for (const bad of ['a/b', 'a\\b', '..', 'foo/../bar']) {
        adminStorageMock.storageForFolder.mockClear();
        await handler(ownerCtx(bad));
        expect(adminStorageMock.storageForFolder).not.toHaveBeenCalled();
      }
    });

    it('still serves a valid folder name through storageForFolder', async () => {
      adminStorageMock.storageForFolder.mockResolvedValue(
        'Storage / test-group',
      );
      const channel = new TelegramChannel('test-token', createAdminOpts());
      await channel.connect();

      const handler = currentBot().commandHandlers.get('storage')!;
      const ctx = ownerCtx('test-group');
      await handler(ctx);
      await new Promise((r) => setTimeout(r, 0));

      expect(adminStorageMock.storageForFolder).toHaveBeenCalledWith(
        expect.any(String),
        'test-group',
      );
      expect(ctx.reply).toHaveBeenCalledWith('Storage / test-group', {});
    });

    it('serves the overview when no folder arg is given', async () => {
      adminStorageMock.storageOverview.mockResolvedValue('overview');
      const channel = new TelegramChannel('test-token', createAdminOpts());
      await channel.connect();

      const handler = currentBot().commandHandlers.get('storage')!;
      await handler(ownerCtx(''));

      expect(adminStorageMock.storageOverview).toHaveBeenCalled();
      expect(adminStorageMock.storageForFolder).not.toHaveBeenCalled();
    });
  });

  // --- Channel properties ---

  describe('channel properties', () => {
    it('has name "telegram"', () => {
      const channel = new TelegramChannel('test-token', createTestOpts());
      expect(channel.name).toBe('telegram');
    });
  });
});

describe('escapeIntraWordMarkdown (ultrareview 2026-07-27 M3)', () => {
  it('escapes intra-word markers that Telegram would silently eat', () => {
    expect(escapeIntraWordMarkdown('open some_file_name.py now')).toBe(
      'open some\\_file\\_name.py now',
    );
    expect(escapeIntraWordMarkdown('column user_id in agent_runs')).toBe(
      'column user\\_id in agent\\_runs',
    );
  });

  it('leaves deliberate formatting alone', () => {
    expect(escapeIntraWordMarkdown('this is *bold* and _italic_ text')).toBe(
      'this is *bold* and _italic_ text',
    );
    expect(escapeIntraWordMarkdown('a *multi word bold* b')).toBe(
      'a *multi word bold* b',
    );
  });

  it('never touches code spans or fences', () => {
    expect(escapeIntraWordMarkdown('run `db_retention --dry` please')).toBe(
      'run `db_retention --dry` please',
    );
    expect(
      escapeIntraWordMarkdown('```\nSELECT max_age FROM my_table\n```'),
    ).toBe('```\nSELECT max_age FROM my_table\n```');
  });

  it('is a no-op for text with no markers', () => {
    expect(escapeIntraWordMarkdown('обычный ответ без разметки')).toBe(
      'обычный ответ без разметки',
    );
  });

  // How the Bot API reads legacy `parse_mode: Markdown` (tdlib
  // do_parse_markdown): a backslash escapes _ * ` [ only OUTSIDE an entity;
  // inside one — including a link's [text] and (url) — everything is copied
  // raw up to the closing character.
  function parseLegacyMarkdown(input: string): {
    text: string;
    links: Array<{ text: string; url: string }>;
  } {
    let text = '';
    const links: Array<{ text: string; url: string }> = [];
    for (let i = 0; i < input.length; i += 1) {
      const c = input[i];
      if (c === '\\' && '_*`['.includes(input[i + 1] ?? '')) {
        text += input[i + 1];
        i += 1;
        continue;
      }
      if (!'_*`['.includes(c)) {
        text += c;
        continue;
      }
      const end = c === '[' ? ']' : c;
      const close = input.indexOf(end, i + 1);
      if (close < 0) throw new Error(`Can't find end of the entity at ${i}`);
      const inner = input.slice(i + 1, close);
      text += inner;
      i = close;
      if (c === '[' && input[i + 1] === '(') {
        const urlEnd = input.indexOf(')', i + 2);
        links.push({ text: inner, url: input.slice(i + 2, urlEnd) });
        i = urlEnd;
      }
    }
    return { text, links };
  }

  it('leaves markdown links verbatim so Telegram gets the real URL', () => {
    const link =
      '[Пункт A → Пункт B](https://example.invalid/routes/City_A/City_B/)';
    expect(escapeIntraWordMarkdown(link)).toBe(link);
    const text = `Вот ссылка: ${link}, файл some_file_name.py и [мой_файл](https://docs.google.com/a_b*c)`;
    const escaped = escapeIntraWordMarkdown(text);
    expect(escaped).toBe(
      `Вот ссылка: ${link}, файл some\\_file\\_name.py и [мой_файл](https://docs.google.com/a_b*c)`,
    );
    const parsed = parseLegacyMarkdown(escaped);
    expect(parsed.links).toEqual([
      {
        text: 'Пункт A → Пункт B',
        url: 'https://example.invalid/routes/City_A/City_B/',
      },
      { text: 'мой_файл', url: 'https://docs.google.com/a_b*c' },
    ]);
    expect(parsed.text).toContain('some_file_name.py');
  });

  it('keeps bare URLs working: the escape is removed by Telegram outside entities', () => {
    const text = 'Канал: https://t.me/fixture_bot и https://adilet.zan.kz/rus/docs/Z98_0000220';
    const parsed = parseLegacyMarkdown(escapeIntraWordMarkdown(text));
    expect(parsed.text).toBe(text);
    // Unescaped, the underscore would open an italic entity instead.
    expect(() => parseLegacyMarkdown('https://t.me/fixture_bot')).toThrow();
  });

  it('still treats code inside and around links as code', () => {
    expect(
      escapeIntraWordMarkdown('`[a_b](https://x.kz/c_d)` и [e](https://x.kz/f_g) h_i'),
    ).toBe('`[a_b](https://x.kz/c_d)` и [e](https://x.kz/f_g) h\\_i');
  });

  it('delivers a link with parentheses in its URL whole: they go as %28/%29', () => {
    // Legacy Markdown stops URLs at the first closing parenthesis. Encoding
    // balanced parentheses keeps the delivered URL equal to the checked URL.
    const text =
      'см. [Меркурий](https://ru.wikipedia.org/wiki/Меркурий_(планета)) и [Foo](https://en.wikipedia.org/wiki/Foo_(bar)_(baz)).';
    const escaped = escapeIntraWordMarkdown(text);
    expect(escaped).toBe(
      'см. [Меркурий](https://ru.wikipedia.org/wiki/Меркурий_%28планета%29) и [Foo](https://en.wikipedia.org/wiki/Foo_%28bar%29_%28baz%29).',
    );
    const parsed = parseLegacyMarkdown(escaped);
    expect(parsed.links).toEqual([
      {
        text: 'Меркурий',
        url: 'https://ru.wikipedia.org/wiki/Меркурий_%28планета%29',
      },
      {
        text: 'Foo',
        url: 'https://en.wikipedia.org/wiki/Foo_%28bar%29_%28baz%29',
      },
    ]);
    expect(parsed.text).toBe('см. Меркурий и Foo.');
  });

  it('leaves links without parentheses in the URL, and code, as they were', () => {
    for (const text of [
      '[a](https://a.kz/x) (примечание)',
      '[a](https://a.kz/x_(y) без закрывающей',
      'голая https://en.wikipedia.org/wiki/Foo_(bar)',
    ]) {
      expect(encodeMarkdownLinkParens(text)).toBe(text);
    }
    for (const code of [
      '`[a](https://x.kz/Foo_(bar))`',
      '```\n[a](https://x.kz/Foo_(bar))\n```',
    ]) {
      expect(escapeIntraWordMarkdown(code)).toBe(code);
    }
  });
});

describe('isHandledBotCommand (ultrareview 2026-07-27 M4)', () => {
  const cmd = (text: string) => ({
    text,
    entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }],
  });

  it('recognises a registered command', () => {
    expect(isHandledBotCommand(cmd('/status'))).toBe(true);
    expect(isHandledBotCommand(cmd('/ping now'))).toBe(true);
    expect(isHandledBotCommand(cmd('/status@SkoobiBot'))).toBe(true);
  });

  it('does NOT swallow a pasted path or an unknown slash word', () => {
    expect(isHandledBotCommand({ text: '/Users/example/skoobi' })).toBe(false);
    expect(isHandledBotCommand(cmd('/remote'))).toBe(false);
    // Removed with the dead morning brief: a typed /morningon reaches the model
    // as ordinary text instead of a false «включён».
    expect(isHandledBotCommand(cmd('/morningon'))).toBe(false);
    expect(isHandledBotCommand({ text: '/такое тоже должно доходить' })).toBe(false);
  });

  it('ignores a command entity that is not at the start', () => {
    expect(
      isHandledBotCommand({ text: 'see /status', entities: [{ type: 'bot_command', offset: 4, length: 7 }] }),
    ).toBe(false);
  });

  it('is false for ordinary text', () => {
    expect(isHandledBotCommand({ text: 'привет' })).toBe(false);
  });

  it('counts /selftest only where its script is installed', () => {
    expect(isHandledBotCommand(cmd('/selftest'), true)).toBe(true);
    expect(isHandledBotCommand(cmd('/selftest'), false)).toBe(false);
    expect(isHandledBotCommand(cmd('/status'), false)).toBe(true);
  });
});

describe('normalizeTelegramBlocks', () => {
  // Legacy Markdown has no tables, headings or quotes; convert these blocks.
  it('превращает таблицу из двух колонок в строки «• название — значение»', () => {
    const table = [
      'Итог:',
      '| Магазин | Цена |',
      '|---|---:|',
      '| Kaspi | 58 000 ₸ |',
      '| **Technodom** | 61 000 ₸ |',
      '',
      'Дальше текст.',
    ].join('\n');
    expect(normalizeTelegramBlocks(table)).toBe(
      [
        'Итог:',
        '• Kaspi — 58 000 ₸',
        '• **Technodom** — 61 000 ₸',
        '',
        'Дальше текст.',
      ].join('\n'),
    );
  });

  it('в широкой таблице подписывает значения названиями колонок', () => {
    const table = [
      '| Рейс | Вылет | Посадка |',
      '| --- | --- | --- |',
      '| SU 1234 | 18:10 | 20:33 |',
      '| DV 55 |  | 21:05 |',
    ].join('\n');
    expect(normalizeTelegramBlocks(table)).toBe(
      [
        '• SU 1234 — Вылет: 18:10 · Посадка: 20:33',
        '• DV 55 — Посадка: 21:05',
      ].join('\n'),
    );
  });

  it('заголовки делает жирной строкой, цитаты — «»', () => {
    expect(normalizeTelegramBlocks('### **Итог** ###\nтекст')).toBe(
      '**Итог**\nтекст',
    );
    expect(normalizeTelegramBlocks('> цитата\n&gt; ещё\n>\nконец')).toBe(
      '» цитата\n» ещё\n\nконец',
    );
    expect(normalizeMarkdownForTelegram('## План на день')).toBe(
      '*План на день*',
    );
  });

  it('не трогает код, хэштеги, обычные вертикальные черты и сам себя', () => {
    const fenced = '```\n| a | b |\n|---|---|\n# not a heading\n> x\n```';
    expect(normalizeTelegramBlocks(fenced)).toBe(fenced);
    expect(normalizeTelegramBlocks('#скуби и a | b')).toBe('#скуби и a | b');
    // «больше чем», а не цитата
    expect(normalizeTelegramBlocks('> 100 000 ₸ — дорого')).toBe(
      '> 100 000 ₸ — дорого',
    );
    const once = normalizeTelegramBlocks(
      '| a | b |\n|---|---|\n| 1 | 2 |\n## h\n> q',
    );
    expect(normalizeTelegramBlocks(once)).toBe(once);
  });

  it('запасной простой текст без звёздочек и таблиц', () => {
    expect(
      plainTelegramText('**Итог**: `a**b`\n| x | y |\n|---|---|\n| 1 | 2 |'),
    ).toBe('Итог: `a**b`\n• 1 — 2');
  });
});

describe('isTelegramTransientSendError', () => {
  it('recognises failures on the way, not Telegram verdicts', () => {
    expect(
      isTelegramTransientSendError(
        Object.assign(new Error("Network request for 'sendMessage' failed!"), {
          name: 'HttpError',
        }),
      ),
    ).toBe(true);
    expect(isTelegramTransientSendError({ error_code: 502, message: 'Bad Gateway' })).toBe(true);
    expect(isTelegramTransientSendError(new Error('getaddrinfo ENOTFOUND api.telegram.org'))).toBe(true);
    expect(
      isTelegramTransientSendError({ error_code: 400, message: "Bad Request: can't parse entities" }),
    ).toBe(false);
    expect(
      isTelegramTransientSendError({ error_code: 403, message: 'Forbidden: bot was blocked by the user' }),
    ).toBe(false);
  });
});

describe('splitTelegramText', () => {
  it('короткое сообщение не режет', () => {
    expect(splitTelegramText('привет')).toEqual(['привет']);
    expect(splitTelegramText('y'.repeat(4096))).toEqual(['y'.repeat(4096)]);
    expect(splitTelegramText('  \n')).toEqual([]);
  });

  it('длинное режет по абзацам, а не посреди слова', () => {
    const para = 'слово '.repeat(400).trim(); // 2399 символов
    const parts = splitTelegramText(`${para}\n\n${para}\n\n${para}`);
    expect(parts).toEqual([`${para}`, `${para}`, `${para}`]);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(3900);
  });

  it('без абзацев режет по пробелу', () => {
    const text = 'абв '.repeat(1500).trim();
    const parts = splitTelegramText(text);
    expect(parts.length).toBe(2);
    expect(parts.join(' ')).toBe(text);
    expect(parts.every((p) => !p.startsWith(' ') && !p.endsWith(' '))).toBe(
      true,
    );
  });
});

describe('normalizeMarkdownForTelegram', () => {
  // Telegram's legacy `Markdown` parse mode marks bold with ONE asterisk. The
  // model writes CommonMark `**жирный**`, so the delimiters reached the chat as
  // visible characters without normalization.
  it('переводит двойные звёздочки в формат, который Телеграм понимает', () => {
    expect(
      normalizeMarkdownForTelegram(
        'Да, **второй вариант подходит**. Дальше.',
      ),
    ).toBe('Да, *второй вариант подходит*. Дальше.');
    expect(
      normalizeMarkdownForTelegram('цена **до 58 тыс. ₸**, гарантия **свежая**'),
    ).toBe('цена *до 58 тыс. ₸*, гарантия *свежая*');
  });

  it('разбирает жирный курсив и подчёркивания', () => {
    expect(normalizeMarkdownForTelegram('***очень важно*** дальше')).toBe(
      '*_очень важно_* дальше',
    );
    expect(normalizeMarkdownForTelegram('__тоже жирный__')).toBe('_тоже жирный_');
  });

  it('не трогает то, что уже верно', () => {
    expect(normalizeMarkdownForTelegram('уже *правильный* формат')).toBe(
      'уже *правильный* формат',
    );
    expect(normalizeMarkdownForTelegram('обычный текст')).toBe('обычный текст');
  });

  it('оставляет содержимое кода байт в байт', () => {
    const inline = 'код: `a ** b` дальше';
    expect(normalizeMarkdownForTelegram(inline)).toBe(inline);
    const fenced = '```\nx ** y\n```';
    expect(normalizeMarkdownForTelegram(fenced)).toBe(fenced);
  });

  it('не создаёт пустых сущностей и не ломает арифметику', () => {
    // Пустое выделение Телеграм отвергает целиком, поэтому его не трогаем.
    expect(normalizeMarkdownForTelegram('пустое **** ничего')).toBe(
      'пустое **** ничего',
    );
    expect(normalizeMarkdownForTelegram('формула 2**3')).toBe('формула 2**3');
  });
});
