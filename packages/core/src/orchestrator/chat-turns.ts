import type { ChannelTurnEnd, ChannelTurnError } from '@skoobi/shared/channel-types';
import {
  classifyProviderFailure,
  isProviderLinkFailure,
  type ProviderFailoverReason,
} from '@skoobi/providers/provider-failover';

const ERROR_CODES: Record<ProviderFailoverReason, ChannelTurnError> = {
  auth_error: 'auth',
  rate_limit: 'limit',
  timeout: 'timeout',
  model_overloaded: 'overloaded',
  circuit_open: 'unavailable',
  unavailable: 'unavailable',
  model_unavailable: 'unavailable',
  policy_blocked: 'internal',
  empty_output: 'internal',
  runtime_error: 'internal',
};

/** Why a turn failed, in the few words a chat window can act on. */
export function chatTurnError(
  error: string | undefined,
  reason: ProviderFailoverReason = classifyProviderFailure(new Error(error ?? '')),
): ChannelTurnError {
  const code = ERROR_CODES[reason];
  const mayBeLink = code === 'unavailable' || code === 'internal';
  return mayBeLink && isProviderLinkFailure(error) ? 'network' : code;
}

interface TurnNotes {
  answered?: boolean;
  stopped?: boolean;
  error?: ChannelTurnError;
}

/**
 * What the engine learned about the turn of each chat while it ran. Only
 * chats whose channel follows turns (Channel.turns) read it back.
 */
export class ChatTurnNotes {
  private readonly notes = new Map<string, TurnNotes>();

  reset(chatJid: string): void {
    this.notes.delete(chatJid);
  }

  answered(chatJid: string): void {
    this.update(chatJid, { answered: true });
  }

  stopped(chatJid: string): void {
    this.update(chatJid, { stopped: true });
  }

  /** A later attempt that went through clears the failure before it. */
  failure(chatJid: string, error: ChannelTurnError | undefined): void {
    this.update(chatJid, { error });
  }

  /**
   * `consumed`: the engine will not read the question again. Until then the
   * question waits for the engine's own retry, unless it gave up on it.
   */
  end(
    chatJid: string,
    input: { consumed: boolean; gaveUp?: boolean },
  ): ChannelTurnEnd {
    const { answered, stopped, error } = this.notes.get(chatJid) ?? {};
    if (stopped) return { state: answered ? 'done' : 'stopped' };
    if (!input.consumed && !input.gaveUp) {
      return { state: 'waiting', ...(error ? { error } : {}) };
    }
    if (!answered && (error || input.gaveUp)) {
      return { state: 'failed', error: error ?? 'internal' };
    }
    return { state: 'done' };
  }

  private update(chatJid: string, change: TurnNotes): void {
    this.notes.set(chatJid, { ...this.notes.get(chatJid), ...change });
  }
}
