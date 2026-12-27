import { randomUUID } from 'crypto';
import fs from 'fs';
import type { Server } from 'http';
import net, { type AddressInfo } from 'net';
import path from 'path';

import type { RegisteredGroup } from '@skoobi/core/types';
import type {
  Channel,
  ChannelTurnControl,
  ChannelTurnEnd,
  ChannelTurns,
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
  localMessageId,
} from '@skoobi/shared/local-chat';
import { logger } from '@skoobi/shared/logger';
import { createTelegramSenderIdentity } from '@skoobi/shared/telegram-identity';

import type { LocalChatAddress } from './config.js';
import {
  createLocalChatServer,
  type LocalChatActivity,
  type LocalChatBackend,
} from './server.js';
import type {
  LocalChatMessage,
  LocalChatTranscript,
  LocalChatTurn,
} from './transcript.js';

const HOST = '127.0.0.1';
const RETRY_MS = 5_000;

export interface LocalChannelOptions {
  address: LocalChatAddress;
  token: string;
  assistantName: string;
  transcript: LocalChatTranscript;
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
  registerGroup: (jid: string, group: RegisteredGroup) => void;
  turnControl: ChannelTurnControl;
}

/** Free a socket path left behind by a crash; never one that is in use. */
async function removeStaleSocket(socketPath: string): Promise<void> {
  const stat = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSocket()) throw new Error('The local chat socket path is a file');
  const inUse = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
  if (inUse) throw new Error('The local chat socket is in use');
  fs.unlinkSync(socketPath);
}

/** The owner's chat on this device: whoever holds the instance token is the owner. */
export class LocalChannel implements Channel {
  readonly name = 'local';

  /** The engine gets one question at a time, so every answer has an owner. */
  readonly turns: ChannelTurns = {
    open: (jid) => {
      const question = this.ownsJid(jid) && this.options.transcript.openTurn();
      return question ? localMessageId(question.id) : undefined;
    },
    started: (jid) => {
      const question = this.ownsJid(jid) && this.options.transcript.openTurn();
      if (!question) return;
      this.options.transcript.setTurn(question.id, 'running');
      this.activityChanged();
    },
    ended: (jid, end) => {
      if (this.ownsJid(jid)) this.turnEnded(end);
    },
  };

  private server: Server | undefined;
  private listening = false;
  private stopped = false;
  private bindRetry: NodeJS.Timeout | undefined;
  private handOverRetry: NodeJS.Timeout | undefined;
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
    // A turn cut off by a restart is the engine's to run again.
    const interrupted = this.options.transcript.openTurn();
    if (interrupted) this.options.transcript.setTurn(interrupted.id, 'queued');
    this.handOverNext();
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
    const address = this.server?.address();
    return (address as AddressInfo | undefined)?.port;
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.listening = false;
    clearTimeout(this.bindRetry);
    clearTimeout(this.handOverRetry);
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
    this.options.transcript.addAssistantMessage(text, this.runningTurnId());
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
    this.options.transcript.addAssistantFile(
      filePath,
      caption,
      this.runningTurnId(),
    );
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
    const { transcript, turnControl } = this.options;
    const isStop = turnControl.isStopText(text);
    const waiting = transcript.openTurn();
    const result = transcript.acceptOwnerMessage(id, text, () => {
      if (isStop) {
        // The engine answers it past the question it is busy with.
        transcript.setTurn(id, 'done');
        transcript.stopWaitingTurns();
        transcript.handOver((message) => this.deliver(message), id);
      } else if (!waiting) {
        transcript.handOver((message) => this.deliver(message));
      }
    });
    if (result.outcome === 'accepted') {
      // As in any chat, writing again is a reason to retry what is on hold.
      if (!isStop && waiting?.state === 'queued') {
        turnControl.retry(LOCAL_OWNER_JID);
      }
      this.activityChanged();
    }
    return result;
  }

  private stop(id: string): LocalChatTurn | undefined {
    const { transcript, turnControl } = this.options;
    const question = transcript.question(id);
    if (!question) return undefined;
    if (transcript.openTurn()?.id === id) {
      turnControl.stop(LOCAL_OWNER_JID);
    } else if (question.state === 'queued') {
      transcript.setTurn(id, 'failed', 'stopped');
      this.activityChanged();
    }
    return transcript.recentTurns().find((turn) => turn.id === id) ?? {
      id,
      state: question.state ?? 'done',
      ...(question.error ? { error: question.error } : {}),
    };
  }

  private deliver(question: LocalChatMessage): void {
    this.options.onMessage(LOCAL_OWNER_JID, {
      id: localMessageId(question.id),
      chat_jid: LOCAL_OWNER_JID,
      sender: LOCAL_OWNER_ID,
      sender_name: 'Owner',
      content: question.text,
      timestamp: question.created_at,
      sender_identity: {
        ...createTelegramSenderIdentity({
          chatId: LOCAL_OWNER_ID,
          fromId: LOCAL_OWNER_ID,
          botId: LOCAL_BOT_ID,
        }),
        telegram_message_origin: 'direct',
      },
    });
  }

  private turnEnded(end: ChannelTurnEnd): void {
    const { transcript } = this.options;
    const question = transcript.openTurn();
    if (!question) return;
    if (end.state === 'waiting') {
      transcript.setTurn(question.id, 'queued', end.error);
    } else if (end.state === 'stopped') {
      transcript.setTurn(question.id, 'failed', 'stopped');
    } else {
      transcript.setTurn(
        question.id,
        end.state,
        end.state === 'failed' ? end.error : undefined,
      );
    }
    this.working = false;
    this.progress = undefined;
    this.activityChanged();
    this.handOverNext();
  }

  private handOverNext(): void {
    const { transcript } = this.options;
    clearTimeout(this.handOverRetry);
    if (this.stopped || transcript.openTurn()) return;
    try {
      transcript.handOver((message) => this.deliver(message));
    } catch (err) {
      logger.error({ err }, 'The next local chat question was not handed over');
      this.handOverRetry = setTimeout(() => this.handOverNext(), RETRY_MS);
      this.handOverRetry.unref();
    }
  }

  private runningTurnId(): string | undefined {
    const question = this.options.transcript.openTurn();
    return question?.state === 'running' ? question.id : undefined;
  }

  private activity(): LocalChatActivity {
    return {
      version: `${this.bootId}.${this.revision}`,
      working: this.working,
      progress: this.progress?.text ?? null,
      turns: this.options.transcript.recentTurns(),
    };
  }

  private async listen(): Promise<void> {
    const { transcript, address } = this.options;
    if ('socketPath' in address) {
      fs.mkdirSync(path.dirname(address.socketPath), { recursive: true, mode: 0o700 });
      await removeStaleSocket(address.socketPath);
    }
    const server = createLocalChatServer(this.options.token, {
      assistantName: this.options.assistantName,
      accept: (id, text) => this.accept(id, text),
      stop: (id) => this.stop(id),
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
      server.once('listening', () => {
        server.off('error', reject);
        resolve();
      });
      if ('port' in address) server.listen(address.port, HOST);
      else server.listen(address.socketPath);
    });
    if ('socketPath' in address) fs.chmodSync(address.socketPath, 0o600);
    server.on('error', (err) => logger.error({ err }, 'Local chat server error'));
    if (this.stopped) {
      server.close();
      return;
    }
    this.server = server;
    this.listening = true;
    logger.info({ address }, 'Local chat is listening on this device');
  }

  /** The address can still be held by the previous process during a restart. */
  private scheduleBindRetry(): void {
    if (this.stopped) return;
    this.bindRetry = setTimeout(() => {
      this.listen().catch((err: unknown) => {
        logger.warn({ err }, 'Local chat address is still unavailable');
        this.scheduleBindRetry();
      });
    }, RETRY_MS);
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
