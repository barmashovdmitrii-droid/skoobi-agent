import { randomUUID } from 'crypto';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

import type { RegisteredGroup } from '@skoobi/core/types';
import type {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  SendMessageOptions,
} from '@skoobi/shared/channel-types';
import {
  LOCAL_BOT_ID,
  LOCAL_OWNER_FOLDER,
  LOCAL_OWNER_ID,
  LOCAL_OWNER_JID,
  isLocalOwnerJid,
} from '@skoobi/shared/local-chat';
import { logger } from '@skoobi/shared/logger';
import { createTelegramSenderIdentity } from '@skoobi/shared/telegram-identity';

import {
  createLocalChatServer,
  type LocalChatActivity,
  type LocalChatBackend,
} from './server.js';
import type { LocalChatTranscript } from './transcript.js';

const HOST = '127.0.0.1';
const BIND_RETRY_MS = 5_000;

export interface LocalChannelOptions {
  port: number;
  token: string;
  assistantName: string;
  transcript: LocalChatTranscript;
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
  registerGroup: (jid: string, group: RegisteredGroup) => void;
}

/** The owner's chat on this device: whoever holds the instance token is the owner. */
export class LocalChannel implements Channel {
  readonly name = 'local';

  private server: Server | undefined;
  private listening = false;
  private stopped = false;
  private bindRetry: NodeJS.Timeout | undefined;
  private readonly listeners = new Set<() => void>();

  // Versions of another process must not look current after a restart.
  private readonly bootId = randomUUID().slice(0, 8);
  private revision = 0;
  private working = false;
  private progress: { turnKey: string; text: string } | undefined;

  constructor(private readonly options: LocalChannelOptions) {}

  async connect(): Promise<void> {
    this.ensureRegistered();
    this.stopped = false;
    try {
      await this.listen();
    } catch (err) {
      this.scheduleBindRetry();
      throw err;
    }
  }

  isConnected(): boolean {
    return this.listening;
  }

  ownsJid(jid: string): boolean {
    return isLocalOwnerJid(jid);
  }

  /** The bound port; differs from the configured one only when that is 0. */
  port(): number | undefined {
    return (this.server?.address() as AddressInfo | null | undefined)?.port;
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.listening = false;
    clearTimeout(this.bindRetry);
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    this.notify();
    server.closeAllConnections();
    await closed;
  }

  /** Stored is delivered: the client reads the transcript when it is ready. */
  async sendMessage(
    jid: string,
    text: string,
    options?: SendMessageOptions,
  ): Promise<void> {
    this.assertOwns(jid);
    if (!text.trim()) return;
    if (options?.canSend && !options.canSend()) {
      throw new Error('Local chat message is no longer current');
    }
    this.options.transcript.addAssistantMessage(text);
    this.notify();
  }

  async sendPhoto(jid: string, filePath: string, caption?: string): Promise<void> {
    await this.sendDocument(jid, filePath, caption);
  }

  async sendDocument(
    jid: string,
    filePath: string,
    caption?: string,
  ): Promise<void> {
    this.assertOwns(jid);
    this.options.transcript.addAssistantFile(filePath, caption);
    this.notify();
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    if (!this.ownsJid(jid)) return;
    if (this.working === isTyping && (isTyping || !this.progress)) return;
    this.working = isTyping;
    if (!isTyping) this.progress = undefined;
    this.activityChanged();
  }

  async sendProgress(
    jid: string,
    text: string,
    turnKey: string,
    options?: Pick<SendMessageOptions, 'canSend'>,
  ): Promise<boolean> {
    if (!this.ownsJid(jid) || (options?.canSend && !options.canSend())) {
      return false;
    }
    this.progress = { turnKey, text };
    this.activityChanged();
    return true;
  }

  async finishProgress(jid: string, turnKey: string): Promise<void> {
    if (!this.ownsJid(jid) || this.progress?.turnKey !== turnKey) return;
    this.progress = undefined;
    this.activityChanged();
  }

  private ensureRegistered(): void {
    const existing = this.options.registeredGroups()[LOCAL_OWNER_JID];
    if (existing) {
      if (existing.folder !== LOCAL_OWNER_FOLDER || !existing.isMain) {
        throw new Error(
          'The local chat address is registered for something else; refusing to use it',
        );
      }
      return;
    }
    const now = new Date().toISOString();
    this.options.onChatMetadata(
      LOCAL_OWNER_JID,
      now,
      this.options.assistantName,
      'local',
      false,
    );
    this.options.registerGroup(LOCAL_OWNER_JID, {
      name: 'Owner (this device)',
      folder: LOCAL_OWNER_FOLDER,
      trigger: `@${this.options.assistantName}`,
      added_at: now,
      requiresTrigger: false,
      isMain: true,
      runtime: 'sandbox',
    });
    if (!this.options.registeredGroups()[LOCAL_OWNER_JID]) {
      throw new Error('The local chat could not be registered');
    }
  }

  private accept(id: string, text: string): ReturnType<LocalChatBackend['accept']> {
    const result = this.options.transcript.acceptOwnerMessage(
      id,
      text,
      (createdAt) =>
        this.options.onMessage(LOCAL_OWNER_JID, {
          id: `local-${id}`,
          chat_jid: LOCAL_OWNER_JID,
          sender: LOCAL_OWNER_ID,
          sender_name: 'Owner',
          content: text,
          timestamp: createdAt,
          sender_identity: {
            ...createTelegramSenderIdentity({
              chatId: LOCAL_OWNER_ID,
              fromId: LOCAL_OWNER_ID,
              botId: LOCAL_BOT_ID,
            }),
            telegram_message_origin: 'direct',
          },
        }),
    );
    if (result.outcome === 'accepted') this.notify();
    return result;
  }

  private activity(): LocalChatActivity {
    return {
      version: `${this.bootId}.${this.revision}`,
      working: this.working,
      progress: this.progress?.text ?? null,
    };
  }

  private async listen(): Promise<void> {
    const { transcript } = this.options;
    const server = createLocalChatServer(this.options.token, {
      assistantName: this.options.assistantName,
      accept: (id, text) => this.accept(id, text),
      after: (seq, limit) => transcript.after(seq, limit),
      before: (seq, limit) => transcript.before(seq, limit),
      file: (id) => transcript.file(id),
      activity: () => this.activity(),
      onChange: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, HOST, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (err) => logger.error({ err }, 'Local chat server error'));
    if (this.stopped) {
      server.close();
      return;
    }
    this.server = server;
    this.listening = true;
    logger.info({ port: this.port() }, 'Local chat is listening on 127.0.0.1');
  }

  /** The port can still be held by the previous process during a restart. */
  private scheduleBindRetry(): void {
    if (this.stopped) return;
    this.bindRetry = setTimeout(() => {
      this.listen().catch((err: unknown) => {
        logger.warn({ err }, 'Local chat port is still unavailable');
        this.scheduleBindRetry();
      });
    }, BIND_RETRY_MS);
    this.bindRetry.unref();
  }

  private assertOwns(jid: string): void {
    if (!this.ownsJid(jid)) throw new Error('Not a local chat address');
  }

  private activityChanged(): void {
    this.revision += 1;
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
