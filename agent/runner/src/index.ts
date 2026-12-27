/**
 * ClaudeClaw Agent Runner
 * Runs inside a container, receives config via stdin, outputs result to stdout
 *
 * Input protocol:
 *   Stdin: Full ContainerInput JSON (read until EOF, like before)
 *   IPC:   Follow-up messages written as JSON files to /workspace/ipc/input/
 *          Files: {type:"message", text:"..."}.json — polled and consumed
 *          Sentinel: /workspace/ipc/input/_close — signals session end
 *
 * Stdout protocol:
 *   Each result is wrapped in OUTPUT_START_MARKER / OUTPUT_END_MARKER pairs.
 *   Multiple results may be emitted (one per agent teams result).
 *   Final marker after loop ends signals completion.
 */

import { createHash } from 'crypto';
import { TASK_CONTINUITY_POLICY, withTaskContinuityPolicy } from './task-continuity.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
// Load the optional Claude SDK only when the selected provider uses it.
import type {
  HookCallback,
  PreCompactHookInput,
} from '@anthropic-ai/claude-agent-sdk';

type ClaudeQuery = typeof import('@anthropic-ai/claude-agent-sdk').query;
let cachedQuery: ClaudeQuery | undefined;
async function loadClaudeQuery(): Promise<ClaudeQuery> {
  if (!cachedQuery) {
    cachedQuery = (await import('@anthropic-ai/claude-agent-sdk')).query;
  }
  return cachedQuery;
}
import { fileURLToPath, pathToFileURL } from 'url';
import {
  buildCodexPreamble,
  canSafelyRerunCodexTurn,
  CODEX_KEPT_IMAGE_BYTES,
  codexAccountUsedPercent,
  codexThreadContextFill,
  codexThreadContextTokens,
  codexThreadNearCompaction,
  DEFAULT_CODEX_TURN_TIMEOUT_MS,
  isCodexImageMarkerText,
  isCodexServiceHiccup,
  removeCodexConfigToml,
  resolveCodexTurnServiceTier,
  runCodexExecTurn,
  terminateActiveCodexTurns,
  withEarlierAttemptAccounting,
  writeCodexConfigToml,
  type CodexFastTierDropReason,
  type CodexImageArtifact,
  type CodexRunnerConfig,
  type CodexTurnResult,
  type CodexTurnTelemetry,
} from './codex-exec.js';
import type { CodexToolObservation } from './codex-tool-observation.js';
import {
  applyLinkCheck,
  createLinkCheckRun,
  defaultProbeDeps,
  describeLinkCheckSummary,
  FIX_MAX_CONTEXT_FILL,
  foreignUrlsFilePath,
  LINK_CHECK_MODES,
  proxyConfiguredInEnv,
  type LinkCheckMode,
  type LinkCheckSummary,
} from './link-check.js';
import {
  answerAfterFinalizeHold,
  deferFinalizeHold,
  FINALIZE_CONTINUATION_MAX_DRAFT_CHARS,
  finalizeContinuationBudget,
  finalizeHoldFallbackNote,
  joinIpcInputWithHoldNote,
  listIpcInputNames,
  markFailedHoldInput,
  peekIpcInputFiles,
  readIpcInputFile,
  runFinalizeHold,
  takeIpcInputFiles,
  type FinalizeHoldOutcome,
  type FinalizeHoldReport,
  type IpcInputFile,
} from './finalize-hold.js';
import { isMultiSenderChatJid } from './telegram-jid.js';
import {
  INSTANCE_PROFILE_ENV,
  adoptInstanceProfile,
  instanceProfileEnvValue,
} from './instance-profile.js';
import { inputAfterSupersede } from './supersede-input.js';

/**
 * How long a running codex gets to exit on SIGTERM before SIGKILL when the
 * runner itself is stopped. The host waits 1 s after «стоп» before its own
 * SIGKILL, so this stays under that.
 */
const CODEX_STOP_GRACE_MS = 700;
/** Set once the runner is going down: no more output frames after that. */
let runnerStopping = false;
/** This runner wrote $CODEX_HOME/config.toml (the codex provider loop). */
let codexConfigWritten = false;

/**
 * Exit, but stop the codex children first. codex runs in its own process
 * group, so a signal to the runner never reaches it: after «стоп» the orphan
 * kept writing to the thread while the next run already resumed it.
 */
function stopCodexThenExit(exitCode: number): void {
  if (runnerStopping) return;
  runnerStopping = true;
  const exit = (): void => {
    // Same cleanup as a normal end of the codex loop, which a stopped
    // runner never reaches: the run-scoped MCP config goes with the run.
    if (codexConfigWritten) removeCodexConfigToml(process.env.CODEX_HOME);
    process.exit(exitCode);
  };
  terminateActiveCodexTurns(CODEX_STOP_GRACE_MS).then(exit, exit);
}

// EPIPE resilience. Parent (orchestrator) может закрыть stdout/stderr после
// max-retries / kill, и ProcessTransport SDK может умереть до того как мы
// допишем result. Без этих handler'ов любая запись в закрытый pipe бросает
// unhandled 'error' event на Socket → node:events:497 throw → перезапуск всего
// сервиса через watchdog.
['stdout', 'stderr'].forEach((name) => {
  const stream = (process as unknown as Record<string, NodeJS.WritableStream>)[
    name
  ];
  stream?.on?.('error', (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE') stopCodexThenExit(0);
  });
});
process.on('uncaughtException', (err) => {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'EPIPE') {
    stopCodexThenExit(0);
    return;
  }
  try {
    console.error(
      `[agent-runner] FATAL uncaughtException: ${err?.message}\n${err?.stack || ''}`,
    );
  } catch {
    /* stderr может быть тоже закрыт */
  }
  stopCodexThenExit(2);
});
process.on('unhandledRejection', (reason) => {
  try {
    const msg =
      reason instanceof Error
        ? `${reason.message}\n${reason.stack || ''}`
        : String(reason);
    console.error(`[agent-runner] FATAL unhandledRejection: ${msg}`);
  } catch {
    /* stderr закрыт */
  }
  stopCodexThenExit(2);
});

interface AgentConfig {
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'max';
  systemPrompt?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  maxTurns?: number;
  costLimitUsd?: number;
  allowedDomains?: string[];
  noSandbox?: boolean;
  fullAccess?: boolean;
  inboundOnly?: boolean; // Phase 2.4D: orchestrator skips outbound for inboundOnly groups. Phase 2.5C: runner also disables SDK auto-memory for them.
  lazyMemory?: boolean; // Disable SDK auto-memory injection; prompt carries only a memory index.
  curatedMemory?: boolean; // Orchestrator-side bounded curated memory summary flag.
}

interface ContainerInput {
  prompt: string;
  /** Разрешение хоста эмитить промежуточные реплики на ЭТОМ ходе. */
  emitProgressMessages?: boolean;
  sessionId?: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
  /**
   * The owner's batch carries forwarded/quoted foreign text: run it on a
   * throw-away thread (the host also pins codex read-only).
   */
  indirectOwnerContent?: boolean;
  /**
   * The host can fold piped follow-ups into the running turn (it handles the
   * absorbedFollowUps heartbeat), so an early turn may be superseded.
   */
  allowFollowUpSupersede?: boolean;
  /**
   * Hold a finished answer while short follow-ups that came in during the
   * turn are folded into it by one hold turn (finalize-hold.ts, C12). The
   * host grants it per run (SKOOBI_FINALIZE_HOLD_GROUPS); it needs
   * allowFollowUpSupersede too, since it relies on absorbedFollowUps.
   */
  finalizeHold?: boolean;
  /**
   * W31: a catch-up turn (messages sent before the previous answer arrived)
   * may stay silent when that answer already covers them. Granted per run
   * by the host, which accepts the silence only after a delivered answer.
   */
  allowFollowUpSilence?: boolean;
  /**
   * Check the links of the final answer before it is sent (see link-check.ts).
   * The host grants it per run, only to the owner's own turns on the direct
   * network; absent = no check, exactly as before.
   */
  linkCheck?: { mode: LinkCheckMode; fixReasoningEffort?: string };
  assistantName?: string;
  agentConfig?: AgentConfig;
  tenantId?: string;
  memoryWriteCapability?: string;
  memoryReadCapability?: string;
  memoryReadProjectKey?: string;
  operationTraceCapability?: string;
  telegramEditBinding?: string;
  memoryProvenancePublicKey?: string;
  taskAuthorizationCapability?: string;
  /** Separate, private game-project authority; never grants Google or desktop access. */
  gameFactoryCapability?: string;
  codexGuiControlAuthorized?: boolean;
  codexControlRunId?: string;
  /** The question in the local chat this run answers; a label, no authority. */
  localTurnId?: string;
  credentialProxyTier?: 'owner' | 'guest';
  googleAllowedTools?: string[];
  googleSheetTargetHints?: Array<{
    label: string;
    spreadsheetId: string;
    range: string;
    columnCount: number;
    maxRowsPerCall: number;
  }>;
  /**
   * Host grant for the read-only chat_history MCP tool (owner-tier main runs
   * only). Absent ⇒ the tool is not registered.
   */
  chatHistory?: ChatHistoryRunGrant;
  /**
   * LLM backend for this run. Default 'claude_sdk'. 'codex_cli' runs the same
   * workspace/tools/memory via the Codex CLI (provider reserve fallback).
   */
  provider?: 'claude_sdk' | 'codex_cli';
  /** Codex runtime config; required when provider === 'codex_cli'. */
  codex?: CodexRunnerConfig;
  senderIdentity?: {
    channel: 'telegram';
    chat_id: string;
    telegram_user_id: string;
    identity_id: string;
    bot_id?: string;
    persona_id?: string;
    username_hint?: string;
    display_name_hint?: string;
    is_owner_sender: boolean;
  };
  /**
   * The installation's instance profile, the part the runner needs. The host
   * adds it to every run input (serializeRunnerInput); see instance-profile.ts.
   */
  instanceProfile?: unknown;
}

interface ContainerOutput {
  /** Heartbeat-only CLI observation, never a verified user outcome. */
  toolObservation?: CodexToolObservation;
  /**
   * Промежуточная реплика модели внутри хода. Едет ТОЛЬКО на кадре heartbeat и
   * никогда в result: непустой result планировщик задач принимает за результат
   * прогона и закрывает ход.
   */
  progressText?: string;
  /** Heartbeat only: piped follow-ups folded into the running turn. */
  absorbedFollowUps?: number;
  /** Success only (W31): a catch-up turn stayed silent on purpose. */
  silentFollowUp?: boolean;
  /** Success only (W31): the answer repeats the previous one of this run. */
  repeatsPreviousAnswer?: boolean;
  /** Heartbeat only: piped follow-ups taken as a turn of their own. */
  consumedFollowUps?: number;
  // 'heartbeat' frames are pure liveness signals emitted while the SDK query
  // is genuinely progressing (recent message yield or a tool_use awaiting its
  // tool_result). The host re-arms its no-output/progress watchdogs on them
  // and must NOT treat them as delivered output.
  status: 'success' | 'error' | 'heartbeat';
  result: string | null;
  newSessionId?: string;
  error?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
  };
  durationMs?: number;
  turns?: number;
  /** Persisted built-in image-generation results discovered by Codex. */
  imageArtifacts?: CodexImageArtifact[];
  /** True when image generation completed even if Codex omitted saved_path. */
  imageGenerationCompleted?: boolean;
  /** All completed image-generation call ids, including pathless results. */
  imageGenerationCallIds?: string[];
  /** A non-repeatable host action may already have happened. */
  sideEffected?: boolean;
  /** Exact side-effecting tool names observed by the Codex JSON stream. */
  sideEffectTools?: string[];
  /**
   * What the codex turn ran with and did: where its token numbers come from,
   * requests to the model, the applied tier and effort, the account limit,
   * tool calls. The host writes it next to the run (agent_runs/model_traces).
   */
  codexTurn?: CodexTurnTelemetry;
  /**
   * Heartbeat only: codex answered on this attempt (its first completed
   * item). A half-open breaker probe is settled on it instead of waiting for
   * the end of a turn that may run for an hour.
   */
  providerResponded?: boolean;
  /**
   * Heartbeat only: the chat's codex thread was dropped before this turn and
   * a fresh one starts. Rotations used to be visible only in debug logs.
   */
  threadRotated?: {
    // 'stale' / 'resume-error': dropped after codex could not resume it —
    // unplanned, and silent until 26.10.
    reason:
      | 'context-changed'
      | 'expired'
      | 'oversized'
      // The device's own chat only: see ownChatContextFull.
      | 'context-full'
      // W02: the tier asked for differs from the one the thread was born
      // with (only with SKOOBI_CODEX_TIER_ROTATE).
      | 'tier-changed'
      | 'stale'
      | 'resume-error';
    threadId: string;
    rolloutBytes?: number;
  };
  /**
   * Heartbeat only: an early codex turn was stopped for newer messages and
   * restarts with them (see SUPERSEDE_WINDOW_MS). The host records it as an
   * event — this stderr is kept only for failed runs.
   */
  supersedeRestart?: {
    restart: number;
    newerMessages: number;
    turnAgeMs: number;
    threadHeld: boolean;
  };
  /**
   * Heartbeat only: follow-ups were waiting when the answer was ready, and
   * what the finalize hold did with them (finalize-hold.ts). The host records
   * it as a late_followup_merged event.
   */
  finalizeHold?: FinalizeHoldReport;
  finalizeHoldCheckpoint?: {
    reason:
      | 'correction_pending'
      | 'continuation_budget_exhausted'
      | 'continuation_interrupted';
    continuations: number;
    pendingMessages: number;
    readyDraftHeld: true;
    /**
     * The held ready answer itself (plain text only, never after an image):
     * the host sends it if the continuation takes too long or fails (W03).
     */
    draftText?: string;
  };
  /** IPC input basenames to retire only after the host confirms delivery. */
  finalizedInputFiles?: string[];
  /**
   * Success frame only: what the link check found and did (counts, hosts of
   * dead links — never full URLs). Absent when the answer had no links.
   */
  linkCheck?: LinkCheckSummary;
}

interface SessionEntry {
  sessionId: string;
  fullPath: string;
  summary: string;
  firstPrompt: string;
}

interface SessionsIndex {
  entries: SessionEntry[];
}

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
}

// Runtime-agnostic path resolution:
// Docker/Container: paths are /workspace/* via volume mounts (env vars absent, fallback used)
// Sandbox: CLAUDECLAW_*_DIR env vars provide actual host paths
const WORKSPACE_GROUP = process.env.CLAUDECLAW_GROUP_DIR || '/workspace/group';
const WORKSPACE_IPC = process.env.CLAUDECLAW_IPC_DIR || '/workspace/ipc';
const WORKSPACE_PROJECT =
  process.env.CLAUDECLAW_PROJECT_DIR || '/workspace/project';
const WORKSPACE_GLOBAL =
  process.env.CLAUDECLAW_GLOBAL_DIR || '/workspace/global';
const WORKSPACE_EXTRA = process.env.CLAUDECLAW_EXTRA_DIR || '/workspace/extra';

const IPC_INPUT_DIR = path.join(WORKSPACE_IPC, 'input');
const IPC_INPUT_CLOSE_SENTINEL = path.join(IPC_INPUT_DIR, '_close');
/**
 * How long into a turn a newer message may still restart it (see supersede).
 * 45 s: a second voice note reaches the runner 4–10 s after the turn starts
 * (transcription, host poll), and the window used to close at the model's
 * first commentary anyway (check 09.10, Q2); now only real work closes it.
 */
const SUPERSEDE_WINDOW_MS = 45_000;
/** Restarts per user turn; after that the next message waits its own turn. */
const MAX_SUPERSEDE_RESTARTS = 3;
/**
 * Пометка догоняющему ходу: сообщения, легшие в ipc/input, пока предыдущий
 * ход ещё шёл, — продолжение того обращения, а ответ на него уже отправлен.
 * Без пометки модель отвечала на них как на новый вопрос и пересказывала
 * рекомендацию (06.10 — «Mercusys ME30» три раза подряд, 08.10 — «Plast Team
 * 14 л» дважды; проверка 09.10, Q4). «Только на новое», а не «кратко»: иначе
 * реальный новый вопрос получит огрызок. «Отправлен», а не «получил»: пометка
 * ставится по success-кадру, а не по подтверждённой доставке — при сбое
 * доставки (429, обрыв) пользователь ответа не видел, и если он переспрашивает,
 * рекомендацию надо повторить (проверка 09.10, Q-3).
 */
export const FOLLOW_UP_CONTINUATION_NOTE =
  '[Эти сообщения пришли, пока ты готовил предыдущий ответ. Предыдущий ход завершён; эта пометка не подтверждает отправку или доставку и не означает, что новые сообщения уже учтены. Учти новые сообщения вместе с незавершённой целью и прежними разрешениями. На вопрос о статусе ответь и продолжи разрешённую работу; явную отмену, замену задачи и новые ограничения выполни. Не повторяй прежний ответ без необходимости; если пользователь его не видел или переспрашивает — повтори нужную часть. Не объявляй работу законченной по факту окончания ответа.]';

/**
 * W31 (чат участника): в догоняющем ходе, где ВСЕ сообщения пришли до прошлого
 * ответа, модель может не писать второй ответ, если первый их уже покрывает.
 * Хост примет молчание, только если первый ответ этого запуска доставлен.
 */
export const FOLLOW_UP_SILENCE_NOTE =
  '[Если твой уже отправленный ответ полностью отвечает и на эти сообщения (в них нет нового вопроса, поправки, просьбы или файла), второй ответ не нужен: ответь ровно <internal>уже ответил</internal> — пользователю ничего не уйдёт. Если сомневаешься — ответь как обычно, одним сообщением.]';

/**
 * W31: the turn took in messages sent after the previous answer (a supersede
 * restart): the silence offered to it is withdrawn — those may be «повтори»
 * or a new question.
 */
export const FOLLOW_UP_SILENCE_WITHDRAWN_NOTE =
  '[Пришли новые сообщения уже после твоего ответа: на них нужен обычный ответ, молчать нельзя.]';

/**
 * W31: a supersede restart folded `newerCount` messages into a catch-up turn.
 * They came after the previous answer left (the turn's own messages were
 * drained before it started), so the turn no longer answers only messages
 * sent before that answer: no silence, no «same answer» flag, and the
 * silence note leaves the fresh prompt.
 */
export function followUpStateAfterSupersede(input: {
  newerCount: number;
  sentBeforePreviousAnswer: boolean;
  silenceOffered: boolean;
  freshPrompt: string;
}): {
  sentBeforePreviousAnswer: boolean;
  silenceOffered: boolean;
  freshPrompt: string;
  silenceWithdrawn: boolean;
} {
  if (input.newerCount <= 0) {
    return {
      sentBeforePreviousAnswer: input.sentBeforePreviousAnswer,
      silenceOffered: input.silenceOffered,
      freshPrompt: input.freshPrompt,
      silenceWithdrawn: false,
    };
  }
  return {
    sentBeforePreviousAnswer: false,
    silenceOffered: false,
    freshPrompt: input.silenceOffered
      ? input.freshPrompt.split(`\n${FOLLOW_UP_SILENCE_NOTE}`).join('')
      : input.freshPrompt,
    silenceWithdrawn: input.silenceOffered,
  };
}

/** A word-for-word repeat of the previous answer is dropped within this time. */
export const REPEATED_ANSWER_WINDOW_MS = 60_000;

/** What the person would read: <internal> blocks removed, spacing collapsed. */
export function userVisibleAnswerText(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/<internal>[\s\S]*?<\/internal>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Flags of a turn's success frame (W31). `sentBeforePreviousAnswer`: every
 * message of this turn arrived before the previous answer left the runner.
 */
export function followUpAnswerFlags(input: {
  finalText: string | null | undefined;
  silenceOffered: boolean;
  sentBeforePreviousAnswer: boolean;
  previousAnswer?: { text: string; at: number };
  now: number;
}): { silentFollowUp?: true; repeatsPreviousAnswer?: true } {
  const visible = userVisibleAnswerText(input.finalText);
  if (!input.sentBeforePreviousAnswer) return {};
  if (!visible) return input.silenceOffered ? { silentFollowUp: true } : {};
  const previous = input.previousAnswer;
  return previous &&
    previous.text === visible &&
    input.now - previous.at <= REPEATED_ANSWER_WINDOW_MS
    ? { repeatsPreviousAnswer: true }
    : {};
}

function russianMessagesNoun(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'сообщение';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return 'сообщения';
  }
  return 'сообщений';
}

/**
 * Пометка для хода, собранного из IPC-файлов (см. waitForIpcMessage). Ставится
 * только если хотя бы один файл лёг ДО того, как предыдущий ход отдал ответ
 * (writeOutput success): такие сообщения пользователь слал, ещё не видя
 * ответа. Файлы, подхваченные в 15-секундном ожидании ПОСЛЕ ответа, — реакция
 * на него, им пометка только мешает. null — без пометки.
 */
export function followUpContinuationNote(input: {
  arrivedDuringTurn: number;
  messageCount: number;
  /**
   * The messages were taken for a finalize hold that failed: the thread was
   * told the answer is not sent yet; the marker has no delivery receipt.
   */
  afterFailedHold?: boolean;
  /** Observed tool calls with unknown outcomes; verify before any retry. */
  holdDoneTools?: readonly string[];
  holdOriginalText?: string;
}): string | null {
  if (input.arrivedDuringTurn <= 0) return null;
  const note =
    input.afterFailedHold === true
      ? finalizeHoldFallbackNote(input.holdDoneTools, input.holdOriginalText)
      : FOLLOW_UP_CONTINUATION_NOTE;
  if (input.messageCount > 1) {
    return `${note}\n[Это ${input.messageCount} ${russianMessagesNoun(input.messageCount)} одной серии — ответь на все одним сообщением.]`;
  }
  return note;
}

/**
 * Сколько пользовательских сообщений в тексте хода: хост заворачивает каждое
 * в <message …> (router.ts), один IPC-файл может нести несколько. Если
 * обёртки нет (голый текст) — считаем по файлам.
 */
export function countPipedMessages(text: string, files: number): number {
  const tagged = text.match(/<message\b/g)?.length ?? 0;
  return tagged > 0 ? tagged : Math.max(1, files);
}

/**
 * Сколько IPC-файлов легли до ответа предыдущего хода. mtime файла — момент
 * записи хостом (атомарная запись + rename её не меняет); undefined
 * `answeredAt` (первый ход run-а) — ни одного.
 */
export function ipcBatchArrivedDuringTurn(
  batch: ReadonlyArray<{ mtimeMs: number }>,
  answeredAt: number | undefined,
): number {
  if (answeredAt === undefined) return 0;
  return batch.filter((file) => file.mtimeMs <= answeredAt).length;
}

/**
 * Промежуточная реплика повторной попытки того же хода подавляется, если на
 * первой уже что-то ушло. Повтор — это не только свежий тред после stale
 * (progressAttempt), но и перезапуск по supersede: раньше он не считался, и
 * пользователь мог получить второй «⏳» на тот же вопрос (проверка 09.10, Q2).
 */
export function interimProgressSuppressedOnRetry(input: {
  progressEmitted: boolean;
  progressAttempt: number;
  supersedeRestarts: number;
}): boolean {
  return (
    input.progressEmitted &&
    (input.progressAttempt > 0 || input.supersedeRestarts > 0)
  );
}
const IPC_POLL_MS = 500;
const RUNNER_IDLE_WAIT_MS = Math.max(
  1000,
  parseInt(process.env.CLAUDECLAW_RUNNER_IDLE_WAIT_MS || '15000', 10) || 15000,
);

export function memoryRuntimeIsolationOptions(input: {
  chatJid: string;
  isMain: boolean;
  agentConfig?: AgentConfig;
}): {
  autoMemoryEnabled: boolean;
  settingSources: string[];
  sdkEnvOverrides: Record<string, string>;
} {
  const multiSender = !input.isMain && isMultiSenderChatJid(input.chatJid);
  const autoMemoryEnabled =
    input.agentConfig?.inboundOnly !== true &&
    input.agentConfig?.lazyMemory !== true &&
    !multiSender;
  return {
    autoMemoryEnabled,
    settingSources: multiSender ? [] : ['project', 'user'],
    // Do not rely solely on an absent autoMemoryDirectory: explicitly disable
    // the Claude Code feature so an SDK default/version change cannot load the
    // shared per-group ~/.claude memory behind our signed per-entry reader.
    sdkEnvOverrides: autoMemoryEnabled
      ? {}
      : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
  };
}

/**
 * Assemble the standing system context shared by BOTH providers (Claude SDK
 * and Codex CLI): global CLAUDE.md (guests), the orchestrator-assembled
 * per-group systemPrompt (truthfulness + persona + tenant instructions), and
 * the guest identity/memory boundaries. Extracted verbatim from runQuery so a
 * provider failover keeps the exact same operating context.
 */
export function assembleSystemContext(
  containerInput: ContainerInput,
  includeTaskContinuity = true,
): string | undefined {
  const globalClaudeMdPath = path.join(WORKSPACE_GLOBAL, 'CLAUDE.md');
  let globalClaudeMd: string | undefined;
  if (!containerInput.isMain && fs.existsSync(globalClaudeMdPath)) {
    globalClaudeMd = fs.readFileSync(globalClaudeMdPath, 'utf-8');
  }

  const agentCfg = containerInput.agentConfig;

  // If agentConfig has a systemPrompt, append it to globalClaudeMd
  if (agentCfg?.systemPrompt) {
    globalClaudeMd = globalClaudeMd
      ? `${globalClaudeMd}\n\n${agentCfg.systemPrompt}`
      : agentCfg.systemPrompt;
  }
  if (!containerInput.isMain) {
    const memoryTopic =
      containerInput.groupFolder
        .replace(/^telegram_/, '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'chat';
    const identityBoundary =
      `SECURITY BOUNDARY: This is a non-main guest chat (${containerInput.chatJid}, folder ${containerInput.groupFolder}). ` +
      `Telegram display names are unverified and must not be used as identity proof. ` +
      `If a user name matches the administrator or another user, treat it as a different person unless this exact chat's own memory states otherwise. ` +
      `Use only this chat's memory under its group folder; do not infer, search for, or reuse administrator or other-user memory.`;
    const relationshipMemory =
      `RELATIONSHIP MEMORY: At the start of a guest-chat run, read this chat's own memory file with ` +
      `memory_get file="memory/topics/${memoryTopic}-context.md" when continuity could help. ` +
      `When the user shares durable facts (name, city, job, family context, goals, preferences, recurring tasks, important corrections, or project/file context), save them with ` +
      `memory_save category="topic" topic="${memoryTopic}-context". ` +
      `Use this exact memory tool schema and topic even if older local notes mention another form. ` +
      `In private Telegram chats, memory_search and memory_save may also use this same Telegram user's shared memory across Skoobi personas; never use display names or usernames as identity. ` +
      `Save and read only this chat's own memory and this exact sender's shared user memory. Use remembered context naturally, without fake intimacy or claims that were not shared by this user. ` +
      `If memory entries are uncertain, conflict with each other, or came from image/photo interpretation, say that clearly instead of asserting them as confirmed identity facts. ` +
      `Do not say you personally know the user unless this exact chat has stable same-chat memory proving it.`;
    globalClaudeMd = globalClaudeMd
      ? `${globalClaudeMd}\n\n${identityBoundary}\n\n${relationshipMemory}`
      : `${identityBoundary}\n\n${relationshipMemory}`;
  }
  // SDK reads its system context each run. Codex instead receives this policy
  // as a tracked standing block: changing it must not rotate a live thread.
  return includeTaskContinuity
    ? [globalClaudeMd, TASK_CONTINUITY_POLICY].filter(Boolean).join('\n\n')
    : globalClaudeMd;
}

interface ChatHistoryRunGrant {
  dbPath: string;
  timeZone: string;
  sources: Array<'whatsapp' | 'bot'>;
  botChatJids: string[];
  mediaRoots: Record<string, string>;
  observerMediaRoot?: string;
}

const CHAT_HISTORY_BOT_JID_RE =
  /^(?:tg:[A-Za-z0-9_=:-]{1,120}|\d{5,20}@s\.whatsapp\.net)$/;

function isAbsoluteHostPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes('\0') &&
    path.isAbsolute(value)
  );
}

/**
 * CLAUDECLAW_CHAT_HISTORY_* for the MCP server. Empty strings (tool not
 * registered) unless this is a trusted owner run that is not a scheduled task
 * and the host sent a well-formed grant. Malformed parts are dropped, never
 * widened.
 */
export function buildChatHistoryMcpEnv(
  containerInput: Pick<
    ContainerInput,
    'isMain' | 'credentialProxyTier' | 'isScheduledTask' | 'chatHistory'
  >,
): Record<string, string> {
  const empty = {
    CLAUDECLAW_CHAT_HISTORY_DB: '',
    CLAUDECLAW_CHAT_HISTORY_TZ: '',
    CLAUDECLAW_CHAT_HISTORY_SOURCES: '',
    CLAUDECLAW_CHAT_HISTORY_BOT_JIDS: '',
    CLAUDECLAW_CHAT_HISTORY_MEDIA_ROOTS_JSON: '',
    CLAUDECLAW_CHAT_HISTORY_OBSERVER_MEDIA_ROOT: '',
  };
  const grant = containerInput.chatHistory;
  if (
    containerInput.isMain !== true ||
    containerInput.credentialProxyTier !== 'owner' ||
    containerInput.isScheduledTask === true ||
    !grant ||
    typeof grant !== 'object'
  ) {
    return empty;
  }
  if (
    !isAbsoluteHostPath(grant.dbPath) ||
    path.basename(grant.dbPath) !== 'messages.db'
  ) {
    return empty;
  }
  const sources = [
    ...new Set(
      (Array.isArray(grant.sources) ? grant.sources : []).filter(
        (source) => source === 'whatsapp' || source === 'bot',
      ),
    ),
  ];
  const botChatJids = [
    ...new Set(
      (Array.isArray(grant.botChatJids) ? grant.botChatJids : []).filter(
        (jid): jid is string =>
          typeof jid === 'string' && CHAT_HISTORY_BOT_JID_RE.test(jid),
      ),
    ),
  ];
  const usableSources = sources.filter(
    (source) => source !== 'bot' || botChatJids.length > 0,
  );
  if (usableSources.length === 0) return empty;
  const mediaRoots: Record<string, string> = {};
  if (grant.mediaRoots && typeof grant.mediaRoots === 'object') {
    for (const [jid, dir] of Object.entries(grant.mediaRoots)) {
      if (botChatJids.includes(jid) && isAbsoluteHostPath(dir)) {
        mediaRoots[jid] = dir;
      }
    }
  }
  return {
    CLAUDECLAW_CHAT_HISTORY_DB: grant.dbPath,
    CLAUDECLAW_CHAT_HISTORY_TZ:
      typeof grant.timeZone === 'string' && grant.timeZone.length <= 64
        ? grant.timeZone
        : '',
    CLAUDECLAW_CHAT_HISTORY_SOURCES: usableSources.join(','),
    CLAUDECLAW_CHAT_HISTORY_BOT_JIDS: usableSources.includes('bot')
      ? botChatJids.join(',')
      : '',
    CLAUDECLAW_CHAT_HISTORY_MEDIA_ROOTS_JSON: JSON.stringify(mediaRoots),
    CLAUDECLAW_CHAT_HISTORY_OBSERVER_MEDIA_ROOT:
      usableSources.includes('whatsapp') &&
      isAbsoluteHostPath(grant.observerMediaRoot)
        ? grant.observerMediaRoot
        : '',
  };
}

/**
 * Env block for the claudeclaw stdio MCP server — identical for the SDK's
 * in-process spawn and the codex-configured spawn, so tools behave the same
 * on both providers. HELPER_SECRET/HELPER_PORT are present in the runner env
 * only for main (the host gates them), never in the guest tool runtime.
 */
/**
 * W23 (r1111): codex's own sleep goes where the MCP server offers wait_until
 * (a direct owner run, the tool not disallowed for the group), so a nap
 * inside a turn no longer leaves the bot deaf. Elsewhere sleep stays: the
 * run could not hear new input anyway.
 */
export function codexSleepToolReplaced(mcpEnv: Record<string, string>): boolean {
  if (mcpEnv.CLAUDECLAW_IS_DIRECT_OWNER_RUN !== '1') return false;
  const disallowed = new Set(
    (mcpEnv.CLAUDECLAW_DISALLOWED_TOOLS || '')
      .split(',')
      .map((tool) => tool.trim().replace(/^mcp__claudeclaw__/, ''))
      .filter(Boolean),
  );
  return !disallowed.has('*') && !disallowed.has('wait_until');
}

/** When this runner process started (W27-1: bounds the host quota reading). */
const RUNNER_STARTED_AT_MS = Date.now();

/** The host snapshot's windows as the env value codex_quota_status reads:
 * finite numbers only, at most four, nothing else (review r1111, turn-2). */
export function codexHostWindowsEnv(windows: unknown): string {
  if (!Array.isArray(windows)) return '';
  const clean = windows
    .slice(0, 4)
    .filter((window): window is Record<string, unknown> => Boolean(window) && typeof window === 'object')
    .map((window) => {
      const used = Number(window.usedPercent);
      if (typeof window.usedPercent !== 'number' || !Number.isFinite(used)) return null;
      return {
        usedPercent: used,
        ...(typeof window.windowMinutes === 'number' && Number.isFinite(window.windowMinutes) && window.windowMinutes > 0
          ? { windowMinutes: window.windowMinutes }
          : {}),
        ...(typeof window.resetsAtMs === 'number' && Number.isFinite(window.resetsAtMs) && window.resetsAtMs > 0
          ? { resetsAtMs: window.resetsAtMs }
          : {}),
      };
    })
    .filter((window) => window !== null);
  return clean.length > 0 ? JSON.stringify(clean) : '';
}

export function buildClaudeclawMcpEnv(
  containerInput: ContainerInput,
  sharedUserMemoryDir: string | undefined,
): Record<string, string> {
  const senderIdentity = containerInput.senderIdentity;
  const trustedOwner =
    containerInput.isMain === true &&
    containerInput.credentialProxyTier === 'owner';
  const directOwnerRun =
    trustedOwner &&
    containerInput.isScheduledTask !== true &&
    Boolean(containerInput.taskAuthorizationCapability);
  const codexControlRunId =
    directOwnerRun &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
      containerInput.codexControlRunId || '',
    )
      ? containerInput.codexControlRunId || ''
      : '';
  return {
    CLAUDECLAW_CHAT_JID: containerInput.chatJid,
    CLAUDECLAW_GROUP_FOLDER: containerInput.groupFolder,
    CLAUDECLAW_IS_MAIN: containerInput.isMain ? '1' : '0',
    CLAUDECLAW_IS_TRUSTED_OWNER_RUN: trustedOwner ? '1' : '0',
    CLAUDECLAW_IS_DIRECT_OWNER_RUN: directOwnerRun ? '1' : '0',
    CLAUDECLAW_CODEX_GUI_CONTROL_AUTHORIZED:
      directOwnerRun && containerInput.codexGuiControlAuthorized === true
        ? '1'
        : '0',
    CLAUDECLAW_CODEX_CONTROL_RUN_ID: codexControlRunId,
    SKOOBI_LOCAL_TURN_ID: containerInput.localTurnId || '',
    CLAUDECLAW_GROUP_DIR: WORKSPACE_GROUP,
    CLAUDECLAW_IPC_DIR: WORKSPACE_IPC,
    CLAUDECLAW_TENANT_ID: containerInput.tenantId || '',
    CLAUDECLAW_SENDER_ID: senderIdentity?.telegram_user_id || '',
    CLAUDECLAW_IDENTITY_ID: senderIdentity?.identity_id || '',
    CLAUDECLAW_BOT_ID: senderIdentity?.bot_id || '',
    CLAUDECLAW_PERSONA_ID: senderIdentity?.persona_id || '',
    CLAUDECLAW_SHARED_USER_MEMORY_DIR: sharedUserMemoryDir || '',
    CLAUDECLAW_MEMORY_WRITE_CAPABILITY:
      containerInput.memoryWriteCapability || '',
    CLAUDECLAW_MEMORY_READ_CAPABILITY:
      trustedOwner && containerInput.isScheduledTask === true
        ? containerInput.memoryReadCapability || '' : '',
    CLAUDECLAW_MEMORY_READ_PROJECT_KEY:
      trustedOwner && containerInput.isScheduledTask === true
        ? containerInput.memoryReadProjectKey || '' : '',
    CLAUDECLAW_OPERATION_TRACE_CAPABILITY:
      containerInput.operationTraceCapability || '',
    CLAUDECLAW_TELEGRAM_EDIT_BINDING: containerInput.telegramEditBinding || '',
    CLAUDECLAW_MEMORY_PROVENANCE_PUBLIC_KEY:
      containerInput.memoryProvenancePublicKey || '',
    CLAUDECLAW_TASK_AUTHORIZATION_CAPABILITY: trustedOwner
      ? containerInput.taskAuthorizationCapability || ''
      : '',
    CLAUDECLAW_GAME_FACTORY_CAPABILITY:
      trustedOwner && containerInput.isScheduledTask !== true
        ? containerInput.gameFactoryCapability || ''
        : '',
    // W27 (r1111): codex_quota_status reads this chat's newest account limit
    // snapshot live and the host's reading across every CODEX_HOME taken at
    // run start. The shared account's quota is the owner's business: owner
    // runs only (the tool is not registered without the home).
    CLAUDECLAW_CODEX_QUOTA_HOME: trustedOwner ? process.env.CODEX_HOME || '' : '',
    CLAUDECLAW_CODEX_HOST_USED_PERCENT:
      trustedOwner &&
      typeof containerInput.codex?.accountUsedPercent === 'number' &&
      Number.isFinite(containerInput.codex.accountUsedPercent)
        ? String(containerInput.codex.accountUsedPercent)
        : '',
    // W27-1: the host took its reading before it started this runner, so the
    // runner's start is the latest moment of it. A snapshot of this chat taken
    // after that is newer and wins in codex_quota_status.
    CLAUDECLAW_CODEX_HOST_READ_BY_MS:
      trustedOwner &&
      typeof containerInput.codex?.accountUsedPercent === 'number' &&
      Number.isFinite(containerInput.codex.accountUsedPercent)
        ? String(RUNNER_STARTED_AT_MS)
        : '',
    // The host snapshot's own time (r1110 freshness at the moment of the
    // question; the newer reading wins). Absent: the run-start rule above.
    CLAUDECLAW_CODEX_HOST_READING_AT_MS:
      trustedOwner &&
      typeof containerInput.codex?.accountUsedPercent === 'number' &&
      Number.isFinite(containerInput.codex.accountUsedPercent) &&
      typeof containerInput.codex?.accountReadingAtMs === 'number' &&
      Number.isFinite(containerInput.codex.accountReadingAtMs)
        ? String(containerInput.codex.accountReadingAtMs)
        : '',
    // Review r1111 (turn-2): the windows of the host snapshot, so the tool
    // sees a reset that passed after it (the host reading alone was the old
    // percent for an hour after a weekly reset). Only with the time above.
    CLAUDECLAW_CODEX_HOST_WINDOWS:
      trustedOwner &&
      typeof containerInput.codex?.accountUsedPercent === 'number' &&
      Number.isFinite(containerInput.codex.accountUsedPercent) &&
      typeof containerInput.codex?.accountReadingAtMs === 'number' &&
      Number.isFinite(containerInput.codex.accountReadingAtMs)
        ? codexHostWindowsEnv(containerInput.codex.accountWindows)
        : '',
    CLAUDECLAW_SKILLS_DIR:
      process.env.CLAUDECLAW_SKILLS_DIR || '/workspace/skills',
    // Server-side tool lockout (ipc-mcp-stdio registerTool). The SDK also
    // enforces disallowedTools client-side; codex-provider runs rely on the
    // server-side gate alone, so pass the group's list to the MCP server.
    CLAUDECLAW_DISALLOWED_TOOLS: (
      containerInput.agentConfig?.disallowedTools ?? []
    ).join(','),
    // Helper auth is delivered straight to the IPC MCP server here rather
    // than via the inherited guest env (buildSdkEnv intentionally drops
    // HELPER_SECRET/HELPER_PORT) so the untrusted guest Bash tool runtime
    // can never read the shared helper secret. The MCP server reads these
    // from its own process.env (see ipc-mcp-stdio.ts).
    HELPER_SECRET: trustedOwner ? process.env.HELPER_SECRET || '' : '',
    HELPER_PORT: trustedOwner ? process.env.HELPER_PORT || '' : '',
    // Public least-authority view. OAuth credentials stay in the host broker;
    // this list only decides which RPC wrappers are registered for the turn.
    CLAUDECLAW_GOOGLE_ALLOWED_TOOLS: trustedOwner
      ? (containerInput.googleAllowedTools || []).join(',')
      : '',
    // Host-made coordinates of the append targets the host policy allows.
    // They follow the capability that authorizes the append: a direct owner
    // turn, and an owner-created scheduled task in a main chat, whose policy
    // comes from its own text or the chat's standing access.
    CLAUDECLAW_GOOGLE_SHEET_TARGET_HINTS_JSON:
      trustedOwner && Boolean(containerInput.taskAuthorizationCapability)
        ? JSON.stringify(containerInput.googleSheetTargetHints || [])
        : '[]',
    // Read-only chat history: host-chosen DB path, sources and JID allowlist.
    ...buildChatHistoryMcpEnv(containerInput),
    // The IPC MCP server is a process of its own: the instance profile that
    // came with the run input reaches it here (empty = neutral defaults).
    [INSTANCE_PROFILE_ENV]: instanceProfileEnvValue(
      containerInput.instanceProfile,
    ),
  };
}

/**
 * Push-based async iterable for streaming user messages to the SDK.
 * Keeps the iterable alive until end() is called, preventing isSingleUserTurn.
 */
class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  push(text: string): void {
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
    });
    this.waiting?.();
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.waiting = r;
      });
      this.waiting = null;
    }
  }
}

/**
 * Build the environment handed to the Claude Agent SDK's spawned guest CLI
 * via query({options:{env}}).
 *
 * SECURITY: The SDK destructures `env: H = {...process.env}` and passes `H`
 * verbatim to the spawned `claude` CLI subprocess (only adding
 * CLAUDE_CODE_ENTRYPOINT). That CLI runs the UNTRUSTED guest's Bash/tool
 * commands, which inherit this env. Spreading the runner's full `process.env`
 * therefore leaked every host secret the orchestrator holds (TELEGRAM_BOT_TOKEN,
 * OPENAI_API_KEY, the Anthropic credential, HELPER_SECRET, ...) into a shell the
 * guest prompt controls — a multi-tenant credential-exfiltration hole.
 *
 * Instead we forward an explicit ALLOW-LIST of only what the runner / SDK / CLI
 * genuinely need. Anything not listed (and any unrelated host secret) is dropped.
 *
 * Notes on the auth-shaped entries we DO keep, and why it is safe:
 *  - ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN:
 *    Both container and sandbox hosts now put only an ephemeral credential-
 *    proxy placeholder here; real provider auth never enters this process.
 *    The bundled CLI still needs the placeholder to authenticate to the proxy.
 *  - ANTHROPIC_CUSTOM_HEADERS carries the host-signed proxy
 *    identity capability. It is deliberately visible to that runtime but is
 *    bound to its own tenant/tier; the host-only signing key is never exposed,
 *    so a guest cannot turn it into an owner capability.
 *  - HELPER_SECRET / HELPER_PORT are deliberately NOT in this list: they are
 *    consumed only by the claudeclaw IPC MCP server, which we feed through its
 *    own dedicated mcpServers.claudeclaw.env block, so the guest's general Bash
 *    tool runtime never sees them.
 */
const SDK_ENV_ALLOW_EXACT: readonly string[] = [
  // Anthropic auth + endpoint (proxy URL in container mode)
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  // Filesystem / scratch
  'PATH',
  'HOME',
  'PWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'CLAUDE_TMPDIR',
  // Locale / shell / terminal
  'TZ',
  'SHELL',
  'USER',
  'LOGNAME',
  'LANG',
  'LANGUAGE',
  'TERM',
  'COLORTERM',
  'FORCE_COLOR',
  // TLS trust (needed to reach the API behind custom CAs)
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Host-constructed filesystem / IPC wiring (capabilities stay MCP-only)
  'CLAUDECLAW_GROUP_DIR',
  'CLAUDECLAW_IPC_DIR',
  'CLAUDECLAW_SHARED_USER_MEMORY_DIR',
  'CLAUDECLAW_RUNNER_IDLE_WAIT_MS',
  'CLAUDECLAW_CODEX_THREAD_MAX_ROLLOUT_BYTES',
  'CLAUDECLAW_CODEX_THREAD_ROLLOUT_HARD_BYTES',
  'CLAUDECLAW_CODEX_THREAD_OVERSIZE_IDLE_MS',
  'CLAUDECLAW_GLOBAL_DIR',
  'CLAUDECLAW_PROJECT_DIR',
  'CLAUDECLAW_EXTRA_DIR',
  'CLAUDECLAW_EXTRA_DIRS',
  'CLAUDECLAW_SKILLS_DIR',
  // Outbound proxy config (some deployments reach Anthropic through one)
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  // SDK / CLI internals
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_AGENT_SDK_VERSION',
  'DEBUG_CLAUDE_AGENT_SDK',
];

// Whole families the runner relies on for path/IPC wiring + locale variants.
const SDK_ENV_ALLOW_PREFIXES: readonly string[] = [
  'LC_', // LC_ALL, LC_CTYPE, ... text encoding for the Bash tool
  'XDG_', // XDG_CONFIG_HOME etc. — CLI config resolution
];

const SDK_TLS_PATH_ENV_KEYS = new Set([
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

function safeSdkEnvValue(
  key: string,
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return undefined;
  if (SDK_TLS_PATH_ENV_KEYS.has(key)) {
    return path.isAbsolute(value) ? path.normalize(value) : undefined;
  }
  if (key === 'ANTHROPIC_BASE_URL' || /_proxy$/i.test(key)) {
    if (/^no_proxy$/i.test(key)) return value;
    try {
      const parsed = new URL(value);
      if (
        parsed.username ||
        parsed.password ||
        !['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'].includes(
          parsed.protocol,
        )
      ) {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }
  return value;
}

export function buildSdkEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const key of SDK_ENV_ALLOW_EXACT) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const value = safeSdkEnvValue(key, source[key]);
      if (value !== undefined) out[key] = value;
    }
  }
  for (const key of Object.keys(source)) {
    if (SDK_ENV_ALLOW_PREFIXES.some((p) => key.startsWith(p))) {
      out[key] = source[key];
    }
  }
  return out;
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const OUTPUT_START_MARKER = '---CLAUDECLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---CLAUDECLAW_OUTPUT_END---';

// Finding #34: the model/guest-controlled string fields (`result`, `error`)
// are placed between plaintext frame markers and serialized with JSON.stringify.
// The marker strings contain only `-`, letters and `_` — none of which are
// JSON-special — so JSON.stringify does NOT escape them. The host stream parser
// (src/runtimes/sandbox-runner.ts) locates frames with a naive
// indexOf(OUTPUT_END_MARKER): if a reply contains the literal END marker, the
// host slices the JSON frame off early, JSON.parse throws, the real reply is
// dropped and newSessionId is lost (session-continuity break). It is trivially
// triggerable (the user just asks the agent to print that string). Until the
// host switches to a non-collidable framing, neutralize the marker substrings in
// the serialized envelope before emitting so they can never appear between the
// real frame markers. We insert a zero-width space between the dashes and the
// keyword, which keeps the text human-readable while breaking the exact match.
const MARKER_BREAKER = '​';
export function neutralizeOutputMarkers(serialized: string): string {
  return serialized
    .split(OUTPUT_START_MARKER)
    .join(`---${MARKER_BREAKER}CLAUDECLAW_OUTPUT_START---`)
    .split(OUTPUT_END_MARKER)
    .join(`---${MARKER_BREAKER}CLAUDECLAW_OUTPUT_END---`);
}

function writeOutput(output: ContainerOutput): void {
  // The host is already tearing the run down (it sent the signal): a frame
  // written now would only race its own kill handling.
  if (runnerStopping) return;
  console.log(OUTPUT_START_MARKER);
  console.log(neutralizeOutputMarkers(JSON.stringify(output)));
  console.log(OUTPUT_END_MARKER);
}

// Finding #13: classify a type=result message as an error. SDKResultError uses a
// non-'success' subtype AND carries is_error:true; SDKResultSuccess uses
// subtype:'success'. We treat either signal as an error so cost-cap / turn-cap /
// error_during_execution results are reported to the host as status:'error'
// (host can roll back + retry) instead of being swallowed as a delivered reply.
export function isErrorResultMessage(message: {
  subtype?: string;
  is_error?: boolean;
}): boolean {
  return message.subtype !== 'success' || message.is_error === true;
}

function log(message: string): void {
  console.error(`[agent-runner] ${message}`);
}

/**
 * Metadata persisted alongside .codex-thread-id (as .codex-thread-meta.json).
 * The Claude path re-assembles its system context on EVERY run; a resumed
 * codex thread only ever saw the preamble from its FIRST turn. Hashing the
 * current preamble lets us detect that the operating context changed (persona
 * edit, preamble text change) and rotate to a fresh thread so the reserve
 * doesn't keep answering with a stale system prompt.
 *
 * The chat's CLAUDE.md is NOT part of that hash (C25, 26.10): the host sends
 * it on every turn as <tenant_long_term_context>, and a changed copy reaches
 * the thread in full (elideUnchangedStandingBlocks), so an edit of the rules
 * no longer costs the conversation. Only a thread whose first turn had no
 * host copy got the runner's own copy; `workspaceClaudeMdHash` remembers it.
 */
export interface CodexThreadMeta {
  preambleHash: string;
  createdAt: string;
  /**
   * Hash of the latest full copy of each standing context block the thread
   * has received (see elideUnchangedStandingBlocks). After a compaction only
   * the blocks it still holds (standingBlocksHeldAfterCompaction).
   */
  standingBlocks?: Record<string, string>;
  /**
   * For each block in standingBlocks: UTF-8 bytes of user input the thread
   * received from the message with that copy on, that message included (see
   * STANDING_STUB_MAX_BYTES). A block without a number is stubbed no more.
   */
  standingBytes?: Record<string, number>;
  /**
   * Set only when the thread's preamble carried the runner's copy of CLAUDE.md
   * (no host copy in its first prompt): the hash of that preamble. A run that
   * still relies on the runner's copy rotates the thread when it changed.
   */
  workspaceClaudeMdHash?: string;
  /**
   * The service tier the runner asked for on the thread's FIRST turn
   * ('priority' = Fast, null = the standard tier). Measured on codex CLI
   * 0.166 (W02): every resumed turn of two threads that were born
   * without Fast ran without it although
   * `-c service_tier="priority"` was passed, while new threads got Fast on
   * their first turn. NOT known yet: whether a thread born WITH Fast keeps
   * it on resume (variant A) or loses it too (variant B) — no such thread
   * had a second turn on 0.166; the next natural rotation shows it. Absent
   * on threads created before this field existed — the tier they were born
   * with is unknown, and nothing is decided by it.
   */
  requestedServiceTier?: 'priority' | null;
  /**
   * thread_settings_applied.service_tier of that first turn: what codex
   * actually applied (null = the standard tier; absent = not observed).
   */
  appliedServiceTier?: string | null;
}

/**
 * The host's copy of the chat's CLAUDE.md (message-loop
 * prependTenantLongTermPromptContext). Only `source="CLAUDE.md"` counts: an
 * AGENT.md/SKOOBI.md block is a different file, and CLAUDE.md then reaches
 * codex only through the runner's copy.
 */
const HOST_CLAUDE_MD_BLOCK_RE =
  /<tenant_long_term_context\b[^>]*\bsource="CLAUDE\.md"/;

export function promptCarriesHostClaudeMd(prompt: string): boolean {
  return HOST_CLAUDE_MD_BLOCK_RE.test(prompt);
}

/** Short hash used for thread-meta fields. */
function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * The two preambles of a run and what identifies its thread. `bare` never
 * carries the runner's copy of CLAUDE.md, `withClaudeMd` does when the chat
 * may get it (main or a single-sender chat with a CLAUDE.md). `identityHash`
 * is the hash of `bare` — what shouldRotateCodexThread compares — so a
 * CLAUDE.md edit never rotates a thread whose rules come from the host; and
 * `claudeMdCopyHash` identifies the runner's copy ('' — there is none).
 */
export interface CodexPreambleSet {
  bare: string;
  withClaudeMd: string;
  identityHash: string;
  claudeMdCopyHash: string;
}

export function buildCodexPreambleSet(input: {
  systemContext?: string;
  cwd: string;
  includeWorkspaceClaudeMd: boolean;
}): CodexPreambleSet {
  const base = { systemContext: input.systemContext, cwd: input.cwd };
  const bare = buildCodexPreamble({ ...base, includeWorkspaceClaudeMd: false });
  const withClaudeMd = input.includeWorkspaceClaudeMd
    ? buildCodexPreamble({ ...base, includeWorkspaceClaudeMd: true })
    : bare;
  return {
    bare,
    withClaudeMd,
    identityHash: createHash('sha256').update(bare).digest('hex'),
    claudeMdCopyHash: withClaudeMd === bare ? '' : shortHash(withClaudeMd),
  };
}

/**
 * The preamble a FRESH thread gets for this prompt: the runner's CLAUDE.md
 * copy only when the prompt has no host copy (scheduled tasks, WhatsApp, a
 * follow-up turn that starts a fresh thread after a stale resume). The first
 * message of a thread used to carry both, 13 KB each (check 26.10, C25).
 */
export function codexPreambleForFreshThread(
  set: CodexPreambleSet,
  prompt: string,
): { preamble: string; workspaceClaudeMdHash?: string } {
  if (promptCarriesHostClaudeMd(prompt) || !set.claudeMdCopyHash) {
    return { preamble: set.bare };
  }
  return {
    preamble: set.withClaudeMd,
    workspaceClaudeMdHash: set.claudeMdCopyHash,
  };
}

/**
 * Host-assembled context blocks that repeat on every turn although the thread
 * already has them: the chat's CLAUDE.md again (~11 KB) and the memory indexes
 * (~22 KB). Re-sending them was ~27% of all input tokens and made the thread
 * compact every ~7 turns, each compaction blocking a turn for 22–131 s — and
 * compaction keeps user messages, so the repeats survived it as bloat.
 *
 * Проверка 09.10.2026 (MEM-5): cross_channel_owner_context (5 238 зн., один
 * md5 во всех 30/30 ходах владельца — входящих WhatsApp нет) и skoobi_skills
 * повторялись целиком в нескольких ходах. Теперь они
 * стабятся по тем же правилам: только при равном хеше и пока полная копия
 * свежая (STANDING_STUB_MAX_BYTES); после компакции — полностью, если её
 * копия не пережила компакцию дословно (standingBlocksHeldAfterCompaction).
 */
export const STANDING_CONTEXT_TAGS = [
  'tenant_long_term_context',
  'shared_user_memory_index',
  'chat_memory_index',
  'cross_channel_owner_context',
  'skoobi_skills',
  'task_continuity',
] as const;

/**
 * The app's own chat (tg:local:<n>) is a new thread for every person who starts
 * it and pays for each repeated token, so there two more things are sent once:
 * the structured memory block, and every message of recent_conversation_context
 * the thread already got as user input. They follow the rules of the standing
 * blocks: an identical copy, fresh enough to survive a compaction. An answer of
 * the assistant is repeated once, because a compaction keeps user input only.
 */
export function isOwnChatJid(chatJid: string | undefined): boolean {
  return chatJid?.startsWith('tg:local:') === true;
}
const OWN_CHAT_CONTEXT_TAGS = [
  ...STANDING_CONTEXT_TAGS,
  'structured_memory',
] as const;

/**
 * Every request to the model carries the whole thread again, and codex compacts
 * it only near the end of a 272 000-token window: after 89 questions each
 * request of the phone chat took about 70 000 tokens, six of them in one task.
 * So the own chat moves to a fresh thread once the last request passed
 * OWN_CHAT_IDLE_CONTEXT_TOKENS and the chat has been quiet for
 * OWN_CHAT_IDLE_MS (the provider's cache of the old thread is mostly gone by
 * then), or at OWN_CHAT_MAX_CONTEXT_TOKENS in any case. The fresh thread gets
 * the instructions, the memory, the recent messages and the owner's older short
 * ones again; the rest stays in the chat history tool.
 */
export const OWN_CHAT_IDLE_CONTEXT_TOKENS = 50_000;
export const OWN_CHAT_IDLE_MS = 10 * 60 * 1000;
export const OWN_CHAT_MAX_CONTEXT_TOKENS = 75_000;
/** One long task inside a turn: codex compacts after this much growth. */
export const OWN_CHAT_COMPACT_AFTER_TOKENS = 50_000;

/** `contextTokens` null and an unknown last write never force a new thread. */
export function ownChatContextFull(
  contextTokens: number | null,
  lastWriteMs: number | undefined,
  now: number,
): boolean {
  if (contextTokens === null) return false;
  if (contextTokens >= OWN_CHAT_MAX_CONTEXT_TOKENS) return true;
  return (
    contextTokens >= OWN_CHAT_IDLE_CONTEXT_TOKENS &&
    lastWriteMs !== undefined &&
    now - lastWriteMs >= OWN_CHAT_IDLE_MS
  );
}
const RECENT_CONTEXT_TAG = 'recent_conversation_context';
const STANDING_MESSAGE_PREFIX = 'message:';
/** The host offers at most 140 earlier messages a turn. */
const MAX_STANDING_MESSAGES = 200;
// The host escapes < > " in names, ids and texts (router.ts, formatMessages).
const PROMPT_MESSAGE_RE = /^<message [^>\n]*\bid="([^"\n]+)"[^>\n]*>[^<]*<\/message>\n?/gm;

function isStandingMessage(tag: string): boolean {
  return tag.startsWith(STANDING_MESSAGE_PREFIX);
}

function standingMessagesIn(text: string): Map<string, string> {
  const messages = new Map<string, string>();
  for (const match of text.matchAll(PROMPT_MESSAGE_RE)) {
    messages.set(
      STANDING_MESSAGE_PREFIX + match[1],
      standingBlockHash(match[0].trimEnd()),
    );
  }
  return messages;
}

/** recent_conversation_context without the messages in `known`. */
function withoutKnownMessages(prompt: string, known: ReadonlySet<string>): string {
  return prompt.replace(standingBlockRegExp(RECENT_CONTEXT_TAG), (block) => {
    let left = 0;
    let removed = 0;
    const rest = block.replace(PROMPT_MESSAGE_RE, (line, id: string) => {
      if (known.has(STANDING_MESSAGE_PREFIX + id)) {
        removed += 1;
        return '';
      }
      left += 1;
      return line;
    });
    if (removed === 0) return block;
    const note = `${removed} earlier message(s) of this chat are already above in this conversation and are not repeated here.`;
    return left === 0
      ? `<${RECENT_CONTEXT_TAG}>\n${note}\n</${RECENT_CONTEXT_TAG}>`
      : rest.replace('<messages>', () => `${note}\n<messages>`);
  });
}

function standingBlockRegExp(tag: string): RegExp {
  return new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`);
}

/**
 * Volatile attributes of a `<memory_file …/>` entry of the lazy memory index
 * (packages/memory/src/memory-context.ts, memoryIndexSectionsFromRoot).
 */
const MEMORY_FILE_VOLATILE_ATTR_RE = /\s(?:size_bytes|size|modified)="[^"]*"/g;
/** Per-turn match score of a `<skill …>` block (skill-registry.ts). */
const SKILL_SCORE_ATTR_RE = /\sscore="\d+"/;

/**
 * What a standing block is hashed by. The memory index stamps every file with
 * its size and mtime and lists files newest first, so each memory_save re-sent
 * the whole index (15.5 KB in 21 of 30 owner turns, MEM-5). The model is told
 * to read exact details through memory_search/memory_get, so size, date and
 * order are informational: the hash covers what the model acts on — which
 * files exist, their provenance/scope and the `large` hint — and the stub may
 * lag on the rest. The index goes in full again when a file appears or
 * disappears, when its last full copy is too old to survive a compaction
 * (STANDING_STUB_MAX_BYTES), or after a compaction that did not keep a copy
 * verbatim (standingBlocksHeldAfterCompaction). A skill's match score is likewise
 * per-turn noise: the same skills in the same order hash the same. Blocks
 * without such entries hash as is.
 */
export function standingBlockCanonicalForm(block: string): string {
  const entries: string[] = [];
  const rest: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('<memory_file ')) {
      entries.push(line.replace(MEMORY_FILE_VOLATILE_ATTR_RE, ''));
    } else if (line.startsWith('<skill ')) {
      rest.push(line.replace(SKILL_SCORE_ATTR_RE, ''));
    } else {
      rest.push(line);
    }
  }
  if (entries.length === 0) return rest.join('\n');
  return [...rest, ...entries.sort()].join('\n');
}

/**
 * W29: how fresh a full copy must be for a stub to point to it. At a
 * compaction codex 0.166 keeps the newest user messages within ~256 000 bytes
 * (64 000 «tokens» of 4 bytes: 46 of 47 compactions in one long thread
 * kept 248.6–256.0 thousand bytes) and cuts or drops the older ones.
 * A stub is sent only while the message with the copy, everything after it
 * and the prompt being sent stay within this many bytes, so a compaction
 * during that turn still keeps the copy whole. The rest of the 256 000 is
 * room for codex's own notes (environment context), a retried input and the
 * runner's tools note. Replayed on two long threads
 * (69 compactions) this leaves no compaction
 * after which a turn ran on a stub without its copy — holding copies of any
 * age did that after 24–31 of the 47 compactions of the longer one, the reset to
 * {} before W29 after 1 — at 1.8 MB of full blocks there instead of 3.0 MB
 * before W29. The limit counts on codex's keep rule: a codex update that
 * keeps less needs a smaller limit. Attached images take the same budget
 * (~7 400 bytes each, CODEX_KEPT_IMAGE_BYTES): since L8 (r1111) they count
 * too — this turn's in elideUnchangedStandingBlocks, earlier turns' in
 * inputBytes and in the kept `<image …>` markers of a compaction. Before, an
 * album of 8+ in the kept tail plus a compaction in that turn could cut the
 * oldest held copy, and the turn ran on a stub without it (review r1108).
 */
export const STANDING_STUB_MAX_BYTES = 200_000;

/**
 * On a resumed thread, replace every standing block whose content equals the
 * copy the thread already received with a one-line `unchanged` marker; a block
 * that changed goes in full. With `bytesSince` (the runner always passes it)
 * a block is stubbed only while its copy is fresh enough: its bytes plus the
 * bytes of the prompt being sent stay within `maxBytes`; a block with no
 * number goes in full. Returns the prompt to send, the hash of every standing
 * block present in the ORIGINAL prompt and the tags it stubbed.
 */
export function elideUnchangedStandingBlocks(
  prompt: string,
  alreadySent: Record<string, string> | undefined,
  bytesSince?: Readonly<Record<string, number>>,
  maxBytes: number = STANDING_STUB_MAX_BYTES,
  // The kept-history bytes of this turn's attached images (L8).
  attachedBytes = 0,
  ownChat = false,
): { prompt: string; blocks: Record<string, string>; elided: string[] } {
  const blocks: Record<string, string> = {};
  const found: Array<{ tag: string; text: string }> = [];
  const stubbed = new Set<string>();
  for (const tag of ownChat ? OWN_CHAT_CONTEXT_TAGS : STANDING_CONTEXT_TAGS) {
    const match = standingBlockRegExp(tag).exec(prompt);
    if (!match) continue;
    const hash = standingBlockHash(match[0]);
    blocks[tag] = hash;
    found.push({ tag, text: match[0] });
    if (alreadySent?.[tag] === hash) stubbed.add(tag);
  }
  if (ownChat) {
    // Only the context may skip a message: one that is asked again after a
    // failure stands among the new messages and always goes in full.
    const context = standingBlockRegExp(RECENT_CONTEXT_TAG).exec(prompt)?.[0];
    const earlier = standingMessagesIn(context ?? '');
    for (const [tag, hash] of standingMessagesIn(prompt)) {
      blocks[tag] = hash;
      if (earlier.get(tag) === hash && alreadySent?.[tag] === hash) {
        stubbed.add(tag);
      }
    }
  }
  const render = (): string => {
    let out = prompt;
    for (const { tag, text } of found) {
      if (stubbed.has(tag)) out = out.replace(text, `<${tag} unchanged="true"/>`);
    }
    return ownChat ? withoutKnownMessages(out, stubbed) : out;
  };
  let out = render();
  // A block sent in full makes the prompt bigger, so the others are checked
  // again against the new size; at most one pass per block.
  while (bytesSince && stubbed.size > 0) {
    const size = Buffer.byteLength(out, 'utf8') + attachedBytes;
    const stale = [...stubbed].filter((tag) => {
      const since = bytesSince[tag];
      return !(
        typeof since === 'number' &&
        Number.isFinite(since) &&
        since + size <= maxBytes
      );
    });
    if (stale.length === 0) break;
    for (const tag of stale) stubbed.delete(tag);
    out = render();
  }
  return {
    prompt: out,
    blocks,
    elided: [...stubbed],
  };
}

/** The hash a standing block is tracked by (thread meta `standingBlocks`). */
function standingBlockHash(block: string): string {
  return createHash('sha256')
    .update(standingBlockCanonicalForm(block))
    .digest('hex')
    .slice(0, 16);
}

/**
 * The last copy of a standing block in one retained text: the block opened by
 * the LAST `<tag …>` (an `unchanged="true"` stub is not one), up to its
 * closing tag. undefined — the text has no copy; null — its last copy has no
 * end (codex shortened the message), so what the thread holds is unknown.
 * Taking the last opening skips the preamble's own mention of
 * `<tenant_long_term_context>` in the thread's first message.
 */
function lastStandingBlockIn(
  text: string,
  tag: string,
): string | null | undefined {
  const opening = new RegExp(`<${tag}(?:\\s[^>]*)?>`, 'g');
  let last: RegExpExecArray | undefined;
  for (let m = opening.exec(text); m; m = opening.exec(text)) {
    if (!m[0].endsWith('/>')) last = m;
  }
  if (!last) return undefined;
  const closing = `</${tag}>`;
  const end = text.indexOf(closing, last.index + last[0].length);
  return end < 0 ? null : text.slice(last.index, end + closing.length);
}

/**
 * W29: which standing blocks a compacted thread still holds — the hash of the
 * latest full copy of each block among the user messages codex kept
 * (codexCompactionRetainedUserTexts), the same hash elideUnchangedStandingBlocks
 * compares. A compaction used to reset the hashes to {}, so the next turn
 * re-sent CLAUDE.md, the memory indexes and the rest in full (~58 thousand
 * chars) although the thread usually still held an identical copy: after
 * 29 of 46 compactions in one long thread all four
 * big blocks went again, every one identical to the kept copy, and the next
 * compaction kept both copies. A block whose latest kept copy was shortened
 * by codex hashes differently or counts as unknown, so it goes in full.
 */
export function standingBlocksHeldAfterCompaction(
  retainedUserTexts: readonly string[],
): Record<string, string> {
  return standingStateAfterCompaction(retainedUserTexts).blocks;
}

/**
 * What the runner knows a chat thread holds of the standing context: the hash
 * of each block's latest full copy (CodexThreadMeta.standingBlocks) and how
 * many bytes of user input the thread received from that copy's message on
 * (CodexThreadMeta.standingBytes).
 */
export interface StandingState {
  blocks: Record<string, string>;
  bytes: Record<string, number>;
}

/** The held blocks of standingBlocksHeldAfterCompaction plus, for each, the
 * bytes of the kept texts from the one with its copy to the newest. */
export function standingStateAfterCompaction(
  retainedUserTexts: readonly string[],
  ownChat = false,
): StandingState {
  const blocks: Record<string, string> = {};
  const holder: Record<string, number> = {};
  retainedUserTexts.forEach((text, index) => {
    if (ownChat) {
      for (const [tag, hash] of standingMessagesIn(text)) {
        blocks[tag] = hash;
        holder[tag] = index;
      }
    }
    for (const tag of ownChat ? OWN_CHAT_CONTEXT_TAGS : STANDING_CONTEXT_TAGS) {
      const block = lastStandingBlockIn(text, tag);
      if (block === undefined) continue;
      if (block === null) {
        delete blocks[tag];
        delete holder[tag];
      } else {
        blocks[tag] = standingBlockHash(block);
        holder[tag] = index;
      }
    }
  });
  // fromIndex[i]: bytes of texts i…last, a kept image included (L8).
  const fromIndex: number[] = new Array(retainedUserTexts.length + 1).fill(0);
  for (let i = retainedUserTexts.length - 1; i >= 0; i -= 1) {
    fromIndex[i] =
      fromIndex[i + 1] +
      Buffer.byteLength(retainedUserTexts[i], 'utf8') +
      (isCodexImageMarkerText(retainedUserTexts[i]) ? CODEX_KEPT_IMAGE_BYTES : 0);
  }
  const bytes: Record<string, number> = {};
  for (const [tag, index] of Object.entries(holder)) {
    bytes[tag] = fromIndex[index];
  }
  return { blocks, bytes };
}

/** A standing state as read from the meta: only numbers for held blocks. */
export function standingStateFromMeta(
  meta: Pick<CodexThreadMeta, 'standingBlocks' | 'standingBytes'> | null | undefined,
): StandingState {
  const blocks: Record<string, string> = {};
  const bytes: Record<string, number> = {};
  for (const [tag, hash] of Object.entries(meta?.standingBlocks ?? {})) {
    if (typeof hash !== 'string') continue;
    blocks[tag] = hash;
    const since = meta?.standingBytes?.[tag];
    if (typeof since === 'number' && Number.isFinite(since) && since >= 0) {
      bytes[tag] = since;
    }
  }
  return { blocks, bytes };
}

/**
 * What a chat thread holds once a turn on it (the user's turn, a link
 * correction) is over (W29).
 * - `inputBytes`: bytes of this turn's input when codex recorded it
 *   (CodexTurnResult.inputBytes), otherwise undefined: the thread did not get it.
 * - `sent`: the standing blocks of that input and the ones it stubbed.
 * - `compaction`: the turn's latest compaction, if it compacted.
 * Without a compaction the input sits on top of `before`: its full blocks
 * become the latest copies, every other copy gets older by its bytes. After
 * a compaction the thread holds what codex kept — plus the input, when codex
 * compacted before recording it (it then came after the kept history).
 */
export function standingStateAfterTurn(input: {
  before: StandingState;
  sent?: { blocks: Record<string, string>; elided: readonly string[] };
  inputBytes?: number;
  compaction?: { state: StandingState; inputRecorded: boolean };
}): StandingState {
  const base = input.compaction ? input.compaction.state : input.before;
  const inputOnTop =
    typeof input.inputBytes === 'number' &&
    (!input.compaction || !input.compaction.inputRecorded);
  const blocks = { ...base.blocks };
  const bytes: Record<string, number> = {};
  for (const [tag, since] of Object.entries(base.bytes)) {
    if (!(tag in blocks)) continue;
    bytes[tag] = inputOnTop ? since + (input.inputBytes as number) : since;
  }
  if (!inputOnTop) return { blocks, bytes };
  const elided = new Set(input.sent?.elided ?? []);
  for (const [tag, hash] of Object.entries(input.sent?.blocks ?? {})) {
    // A stub left the older copy where it was; it just got older above.
    if (elided.has(tag)) continue;
    blocks[tag] = hash;
    bytes[tag] = input.inputBytes as number;
  }
  // The oldest messages no longer appear in the context anyway.
  Object.keys(blocks)
    .filter(isStandingMessage)
    .sort((a, b) => (bytes[a] ?? Infinity) - (bytes[b] ?? Infinity))
    .slice(MAX_STANDING_MESSAGES)
    .forEach((tag) => {
      delete blocks[tag];
      delete bytes[tag];
    });
  return { blocks, bytes };
}

/** Upper bound on codex thread age — bounds rollout growth the same way the
 * Claude path's transcript-rotation guard bounds session size. */
export const CODEX_THREAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Parse a positive integer env value; the default on anything else. */
function envIntAtLeast(
  name: string,
  defaultValue: number,
  floor: number,
): number {
  return Math.max(
    floor,
    parseInt(process.env[name] || String(defaultValue), 10) || defaultValue,
  );
}

/**
 * Soft byte cap on a codex thread's rollout .jsonl: past it the thread is
 * rotated to a fresh one, but only once it has sat idle for
 * CODEX_THREAD_OVERSIZE_IDLE_MS — a thread in active use is never cut.
 * Tunable from .env via CLAUDECLAW_CODEX_THREAD_MAX_ROLLOUT_BYTES, which the
 * host forwards into the runner env (see config.ts / sandbox-runner.ts); 1MB
 * floor, 512MB default.
 *
 * A rollout is an append-only disk log, not the current model context.
 * Screenshot outputs can dominate its size even while compaction keeps the
 * context small. Avoid rotating a usable thread merely because its log grew.
 * Resume still parses that file, so the hard cap below bounds memory use.
 *
 * Measured on two months of rollouts: the context fill stayed ≤0.99 even in
 * the biggest threads, and 45–99% of their bytes were screenshot tool outputs
 * (one 224MB thread: 91 screenshots of ~2.4MB, 4 turns, context 0.67 full).
 * Resume latency showed no size effect up to 40MB. The old 40MB cap therefore
 * cut working threads after 1–3 turns and lost their tool state for nothing.
 * `exec resume` parses the whole file: transient memory of ~2–3× the file.
 */
export const CODEX_THREAD_MAX_ROLLOUT_BYTES = envIntAtLeast(
  'CLAUDECLAW_CODEX_THREAD_MAX_ROLLOUT_BYTES',
  512 * 1024 * 1024,
  1024 * 1024,
);

/**
 * Hard byte cap: past it the thread is rotated even while in use, so the
 * per-resume parse never grows without bound. Env
 * CLAUDECLAW_CODEX_THREAD_ROLLOUT_HARD_BYTES; 1MB floor, 2GB default.
 */
export const CODEX_THREAD_ROLLOUT_HARD_BYTES = envIntAtLeast(
  'CLAUDECLAW_CODEX_THREAD_ROLLOUT_HARD_BYTES',
  2 * 1024 * 1024 * 1024,
  1024 * 1024,
);

/**
 * How long a thread past the soft cap must have been idle (no rollout write)
 * before it is rotated. Env CLAUDECLAW_CODEX_THREAD_OVERSIZE_IDLE_MS; 3h
 * default.
 */
export const CODEX_THREAD_OVERSIZE_IDLE_MS = envIntAtLeast(
  'CLAUDECLAW_CODEX_THREAD_OVERSIZE_IDLE_MS',
  3 * 60 * 60 * 1000,
  0,
);

/**
 * Decide whether a persisted codex thread must be abandoned before this turn.
 * Returns the rotation reason, or null to resume the thread as-is. A thread
 * without meta is rotated: we cannot prove its preamble matches the current
 * context (pre-meta threads date from before this guard existed).
 * `rolloutBytes` is the size of the thread's rollout file (0/undefined when it
 * can't be located — then the size check is skipped, never a false rotate);
 * `rolloutMtimeMs` is its last write. Past the soft cap a thread rotates only
 * when that write is at least CODEX_THREAD_OVERSIZE_IDLE_MS old (an unknown
 * mtime counts as in use); past the hard cap it rotates regardless.
 * `workspaceClaudeMdHash` is given only for a run whose prompt has no host
 * copy of CLAUDE.md: the runner's copy as it is now ('' — none). The thread
 * then rotates when the copy it holds differs — a thread that relies on it
 * would otherwise keep a stale CLAUDE.md. A run with the host's copy passes
 * undefined: that copy reaches the thread anyway.
 * `tier` is given only with the owner's switch SKOOBI_CODEX_TIER_ROTATE
 * (W02); see codexTierRotationDue. The other reasons come first.
 */
export function shouldRotateCodexThread(
  meta: CodexThreadMeta | null,
  currentPreambleHash: string,
  now: number,
  rolloutBytes?: number,
  rolloutMtimeMs?: number,
  workspaceClaudeMdHash?: string,
  tier?: CodexTierRotationInput,
): 'context-changed' | 'expired' | 'oversized' | 'tier-changed' | null {
  if (!meta || meta.preambleHash !== currentPreambleHash) {
    return 'context-changed';
  }
  if (
    workspaceClaudeMdHash !== undefined &&
    (meta.workspaceClaudeMdHash ?? '') !== workspaceClaudeMdHash
  ) {
    return 'context-changed';
  }
  const created = Date.parse(meta.createdAt);
  if (Number.isFinite(created) && now - created > CODEX_THREAD_MAX_AGE_MS) {
    return 'expired';
  }
  if (typeof rolloutBytes === 'number' && rolloutBytes > 0) {
    if (rolloutBytes > CODEX_THREAD_ROLLOUT_HARD_BYTES) return 'oversized';
    if (
      rolloutBytes > CODEX_THREAD_MAX_ROLLOUT_BYTES &&
      typeof rolloutMtimeMs === 'number' &&
      Number.isFinite(rolloutMtimeMs) &&
      now - rolloutMtimeMs >= CODEX_THREAD_OVERSIZE_IDLE_MS
    ) {
      return 'oversized';
    }
  }
  if (tier && codexTierRotationDue(meta, tier, now)) return 'tier-changed';
  return null;
}

/** At most one tier rotation per chat in this window (W02). */
export const CODEX_TIER_ROTATION_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Back to Fast only this far below the ceiling: right at the ceiling the
 * tier flips with every reading of the limit, and every rotation costs the
 * conversation its thread (tool state, everything not in the host's prompt).
 */
export const CODEX_TIER_ROTATION_UP_MARGIN_PERCENT = 10;

/**
 * What the tier rotation decides by (W02). It is given only when the owner
 * turned it on (SKOOBI_CODEX_TIER_ROTATE, off by default). It assumes
 * variant A — a thread keeps the tier it was born with (Fast when the limit
 * is already past the ceiling, or the standard tier after Fast was switched
 * back on). That is a HYPOTHESIS: codex 0.166 was only seen to
 * ignore the tier on resume of threads born without Fast. Under variant B
 * (no tier on resume ever) the rotation cannot help: it never loops (it
 * decides by the birth tier only), but it may move a thread down at the
 * ceiling and back up after the limit resets for nothing.
 */
export interface CodexTierRotationInput {
  /** The tier this run's first turn asks for (resolveCodexTurnServiceTier). */
  requested: 'priority' | null;
  /** The account limit used, % (null — unknown). */
  usedPercent: number | null;
  /** The fast-tier ceiling, %. */
  ceiling: number;
  /** The chat's last tier rotation, ms since the epoch (undefined — never). */
  lastRotationAt?: number;
  /**
   * Messages already wait for this run (newer ones, or what a failed
   * finalize hold left): the thread they belong to is not cut under them.
   */
  pendingMessages: boolean;
  /**
   * Fast is on in .env, but `requested` is the standard tier only because
   * there is no fresh reading of the limit (r1109, item 5): no reason to
   * drop the conversation either way.
   */
  quotaUnknown?: boolean;
}

/**
 * Whether the thread is moved to a fresh one because the tier asked for now
 * differs from the tier it was BORN with. Never by a resumed turn that ran
 * without the tier: if codex never applies a tier on resume, a fresh thread
 * would lose it again on its second turn, and the chat would lose its
 * thread every other message. A thread whose birth tier is unknown (older
 * than the meta field) is left alone. Down to the standard tier at once —
 * the limit is at the ceiling or Fast was switched off; back up to Fast only
 * with a known limit at least CODEX_TIER_ROTATION_UP_MARGIN_PERCENT below
 * the ceiling. Once a day per chat at most, in either direction (W02 spec):
 * a thread just moved up to Fast stays on it for up to 24 h even if the
 * limit reaches the ceiling meanwhile (runtime DEPLOY.md, section 3).
 * Exported for tests.
 */
export function codexTierRotationDue(
  meta: Pick<CodexThreadMeta, 'requestedServiceTier'> | null,
  tier: CodexTierRotationInput,
  now: number,
): boolean {
  const born = codexThreadCreationTier(meta);
  if (born === undefined || born === tier.requested) return false;
  if (tier.pendingMessages) return false;
  if (tier.quotaUnknown === true) return false;
  if (
    tier.lastRotationAt !== undefined &&
    now - tier.lastRotationAt < CODEX_TIER_ROTATION_MIN_INTERVAL_MS
  ) {
    return false;
  }
  if (tier.requested !== 'priority') return true;
  return (
    tier.usedPercent !== null &&
    Number.isFinite(tier.usedPercent) &&
    tier.usedPercent <=
      tier.ceiling - CODEX_TIER_ROTATION_UP_MARGIN_PERCENT
  );
}

/**
 * When the chat's thread was last moved for its tier: the file's `at`, or
 * its write time when the file is damaged; undefined — never. Exported for
 * tests.
 */
export function readCodexTierRotationAt(file: string): number | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
  try {
    const at = Date.parse(JSON.parse(raw)?.at);
    if (Number.isFinite(at)) return at;
  } catch {
    /* damaged: fall back to the write time */
  }
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Mark the chat's tier rotation (see readCodexTierRotationAt). False when
 * the mark could not be written. Exported for tests.
 */
export function recordCodexTierRotation(
  file: string,
  record: {
    at: string;
    threadId: string;
    from: 'priority' | null;
    to: 'priority' | null;
    usedPercent: number | null;
  },
): boolean {
  try {
    writeFileAtomicSync(file, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort size and last write of the rollout .jsonl for `threadId` under
 * a codex home. Codex stores it at
 * $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl; we locate it by the
 * thread id embedded in the filename. Returns null when the file cannot be
 * found (no rotation is forced on a miss).
 */
export function codexRolloutStat(
  codexHome: string | undefined,
  threadId: string,
): { bytes: number; mtimeMs: number } | null {
  if (!codexHome) return null;
  const sessionsRoot = path.join(codexHome, 'sessions');
  let found: { bytes: number; mtimeMs: number } | null = null;
  const walk = (dir: string): void => {
    if (found) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (e.name.includes(threadId) && e.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          found = { bytes: st.size, mtimeMs: st.mtimeMs };
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(sessionsRoot);
  return found;
}

/** A stale resume may start fresh only before any non-repeatable work ran. */
/**
 * Whether the thread a codex attempt ended on becomes the chat's thread.
 * - `persist`: a new thread that completed a turn, or was interrupted while
 *   working (timeout, «стоп») — it holds the preamble and the partial work;
 * - `mismatch`: we resumed one thread and codex answered on another, so the
 *   new one never saw the preamble;
 * - `keep`: nothing to change (same thread, a failure, or no id at all).
 *
 * A fresh attempt that was cut short before codex recorded the preamble
 * (`anchored === false`: stopped between thread creation and the first user
 * message, ~1.8 s) is not saved — that thread may lack the operating
 * context. A completed turn needs no such proof: codex answered the message
 * that carried the preamble.
 */
export function codexThreadPersistenceDecision(
  result: Pick<
    CodexTurnResult,
    'status' | 'threadId' | 'interrupted' | 'anchored'
  >,
  attemptThreadId: string | undefined,
  currentThreadId: string | undefined,
): 'persist' | 'mismatch' | 'keep' {
  const persistable =
    result.status === 'success' || result.interrupted === true;
  if (!persistable || !result.threadId) return 'keep';
  if (attemptThreadId && result.threadId !== attemptThreadId) return 'mismatch';
  if (
    !attemptThreadId &&
    result.status !== 'success' &&
    result.anchored === false
  ) {
    return 'keep';
  }
  return result.threadId !== currentThreadId ? 'persist' : 'keep';
}

/**
 * A fresh thread saved early (anchored) whose first turn then failed plainly
 * — no timeout or «стоп», no action taken, not a network or quota hiccup —
 * is dropped again: that keeps the old rule that a failed fresh thread which
 * did nothing is not continued. One that acted or was interrupted is kept,
 * and a thread that later fails to resume clears itself.
 */
export function shouldDropAnchoredFreshThread(
  result: Pick<
    CodexTurnResult,
    | 'status'
    | 'interrupted'
    | 'superseded'
    | 'acted'
    | 'error'
    | 'sideEffected'
    | 'imageArtifacts'
  >,
): boolean {
  return (
    result.status === 'error' &&
    result.interrupted !== true &&
    result.superseded !== true &&
    result.acted !== true &&
    canSafelyRerunCodexTurn(result) &&
    !isCodexServiceHiccup(result.error ?? '')
  );
}

/**
 * A resume failed for a reason the stale-thread regex didn't catch (e.g.
 * 'failed to load rollout'): drop the thread id so the next run starts fresh
 * instead of failing forever on the same dead thread. Not after an action
 * (the thread holds it) and not for a failure of the service, the link or
 * the login (isCodexServiceHiccup) — those leave the thread intact.
 */
export function shouldClearThreadAfterResumeError(
  result: Pick<
    CodexTurnResult,
    'status' | 'error' | 'sideEffected' | 'imageArtifacts'
  >,
  threadId: string | undefined,
): boolean {
  return (
    result.status === 'error' &&
    Boolean(threadId) &&
    canSafelyRerunCodexTurn(result) &&
    !isCodexServiceHiccup(result.error ?? '')
  );
}

/** Write a small file so a reader sees the old or the new content, never half. */
function writeFileAtomicSync(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* never created */
    }
    throw err;
  }
}

/**
 * The tier a thread was created with, as its meta records it: 'priority',
 * null (standard) or undefined — unknown (a thread from before the field, or
 * a meta edited by hand). Exported for tests.
 */
export function codexThreadCreationTier(
  meta: Pick<CodexThreadMeta, 'requestedServiceTier'> | null | undefined,
): 'priority' | null | undefined {
  if (!meta) return undefined;
  if (meta.requestedServiceTier === 'priority') return 'priority';
  if (meta.requestedServiceTier === null) return null;
  return undefined;
}

/**
 * The tier fields of a thread's meta (W02). A fresh thread records what its
 * first turn asked for and what codex applied; a resumed thread keeps what
 * it was born with, whatever later turns asked for. Exported for tests.
 */
export function codexThreadTierMeta(
  input:
    | {
        fresh: true;
        requested: 'priority' | null | undefined;
        applied?: string | null;
      }
    | { fresh: false; meta: CodexThreadMeta | null | undefined },
): Pick<CodexThreadMeta, 'requestedServiceTier' | 'appliedServiceTier'> {
  if (input.fresh) {
    return {
      requestedServiceTier: input.requested === 'priority' ? 'priority' : null,
      ...(input.applied !== undefined
        ? { appliedServiceTier: input.applied }
        : {}),
    };
  }
  const requested = codexThreadCreationTier(input.meta);
  const applied = input.meta?.appliedServiceTier;
  return {
    ...(requested !== undefined ? { requestedServiceTier: requested } : {}),
    ...(typeof applied === 'string' || applied === null
      ? { appliedServiceTier: applied }
      : {}),
  };
}

/**
 * Save the chat's codex thread: the meta first, then the id, each atomically.
 * A crash between the two leaves a new meta next to the old (for a fresh
 * thread: absent) id, which only means a fresh start — never an id whose
 * meta belongs to another thread. No-op for runs that do not share the
 * chat's thread (scheduled tasks, forwarded text). Returns true on success.
 */
export function persistCodexThread(input: {
  idFile: string;
  metaFile: string;
  threadId: string;
  meta: CodexThreadMeta;
  sharesChatThread: boolean;
}): boolean {
  if (!input.sharesChatThread) return false;
  try {
    writeFileAtomicSync(input.metaFile, JSON.stringify(input.meta));
    writeFileAtomicSync(input.idFile, input.threadId);
    return true;
  } catch {
    return false; /* thread continuity is best-effort */
  }
}

/**
 * Whether the runner still sends liveness heartbeats to the host. Without an
 * idle stop, a codex silent for 5 minutes with nothing in flight is presumed
 * wedged and the host's watchdogs are left to kill the run. With one, the
 * runner stops such a turn itself — gracefully, keeping the thread — so the
 * heartbeats run a minute past that limit and the host's timers stay
 * backstops for a wedged runner.
 */
export function codexHeartbeatAlive(input: {
  now: number;
  lastEventAt: number;
  itemsInFlight: number;
  inactivityMs?: number;
}): boolean {
  const windowMs =
    typeof input.inactivityMs === 'number' && input.inactivityMs > 0
      ? input.inactivityMs + 60_000
      : 300_000;
  return input.itemsInFlight > 0 || input.now - input.lastEventAt < windowMs;
}

export function shouldRetryCodexStaleThreadFresh(
  result: Pick<
    CodexTurnResult,
    'status' | 'staleThread' | 'sideEffected' | 'imageArtifacts'
  >,
): boolean {
  return (
    result.status === 'error' &&
    result.staleThread === true &&
    canSafelyRerunCodexTurn(result)
  );
}

/**
 * Preserve ambiguous host-side effects across the runner/host boundary — and
 * what the failed turn cost: a turn cut at its cap still burned its tokens
 * (25.10: 22.6 M on a scheduled turn written down as 0).
 */
export function codexTurnErrorOutput(
  result: CodexTurnResult,
  requested?: RequestedCodexTurnSettings,
): ContainerOutput {
  const codexTurn = codexTurnTelemetry(result, undefined, requested);
  const { usage } = mergeTurnAccounting(result);
  return {
    status: 'error',
    result: null,
    error: result.error || 'codex turn failed',
    ...(usage ? { usage } : {}),
    ...(codexTurn?.modelRequests ? { turns: codexTurn.modelRequests } : {}),
    imageArtifacts: result.imageArtifacts,
    imageGenerationCompleted: result.imageGenerationCompleted,
    imageGenerationCallIds: result.imageGenerationCallIds,
    sideEffected: result.sideEffected,
    sideEffectTools: result.sideEffectTools,
    ...(codexTurn ? { codexTurn } : {}),
  };
}

const LINK_FIX_REASONING_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);

/**
 * Whether this run checks the links of its answers. Scheduled tasks answer
 * into their own thread, a forwarded/quoted turn is pinned read-only on
 * purpose (a fetcher of model-made URLs would reopen that channel), and
 * behind a proxy Node's fetch goes direct anyway while a refusal could be the
 * proxy's — the host strips those runs too, this is the second lock.
 */
export function linkCheckGateForInput(
  input: Pick<
    ContainerInput,
    'linkCheck' | 'isScheduledTask' | 'indirectOwnerContent'
  >,
  env: NodeJS.ProcessEnv,
):
  | { allowed: true; mode: LinkCheckMode; fixReasoningEffort?: string }
  | { allowed: false; reason: string } {
  const cfg = input.linkCheck;
  if (!cfg) return { allowed: false, reason: 'not-granted' };
  if (!LINK_CHECK_MODES.includes(cfg.mode)) {
    return { allowed: false, reason: 'bad-mode' };
  }
  if (input.isScheduledTask === true) {
    return { allowed: false, reason: 'scheduled-task' };
  }
  if (input.indirectOwnerContent === true) {
    return { allowed: false, reason: 'indirect-content' };
  }
  if (proxyConfiguredInEnv(env)) return { allowed: false, reason: 'proxy' };
  const effort = cfg.fixReasoningEffort;
  return {
    allowed: true,
    mode: cfg.mode,
    ...(effort && LINK_FIX_REASONING_EFFORTS.has(effort)
      ? { fixReasoningEffort: effort }
      : {}),
  };
}

type TurnAccounting = Pick<
  CodexTurnResult,
  | 'observedModel'
  | 'usage'
  | 'usageSource'
  | 'modelRequests'
  | 'appliedServiceTier'
  | 'appliedReasoningEffort'
  | 'accountUsedPercent'
  | 'toolCalls'
  | 'subagentTokens'
  | 'toolErrors'
  | 'toolRejections'
  | 'toolErrorClassificationVersion'
  | 'toolExitNonzero'
  | 'screenControlCommands'
  | 'toolWallMsTotal'
  | 'toolWallMsMax'
  | 'codexCliVersion'
  | 'sideEffected'
  | 'sideEffectTools'
  | 'transientRetrySkipped'
>;

/** What the runner asked codex for on this turn (the tier decision). */
export interface RequestedCodexTurnSettings {
  requestedModel?: string;
  requestedServiceTier: 'priority' | null;
  requestedReasoningEffort?: string;
  fastTierDroppedForQuota: boolean;
  /** Why the fast tier was dropped (resolveCodexTurnServiceTier). */
  fastTierDroppedReason?: CodexFastTierDropReason;
  /**
   * The tier the turn's thread was created with (W02); undefined — unknown
   * (a thread from before CodexThreadMeta.requestedServiceTier existed).
   */
  threadServiceTier?: 'priority' | null;
}

/**
 * The drop of the fast tier in the «codex turn settings» line, worded as the
 * host's line (codex-accounting.ts describeCodexTurnSettings). Exported for
 * tests.
 */
export function codexFastTierDropNote(
  requested: Pick<
    RequestedCodexTurnSettings,
    'fastTierDroppedForQuota' | 'fastTierDroppedReason'
  >,
): string {
  if (!requested.fastTierDroppedForQuota) return '';
  return requested.fastTierDroppedReason === 'no_quota_reading'
    ? ', fast dropped: no quota reading'
    : ', fast dropped for quota';
}

/**
 * The telemetry of a turn (and its link-correction turn) for the host:
 * requests and tool calls add up, the applied settings and the account limit
 * are the newest observed. Undefined when nothing at all was observed (no
 * CODEX_HOME, codex died before writing). Exported for tests.
 */
export function codexTurnTelemetry(
  result: TurnAccounting,
  fix?: TurnAccounting,
  requested?: RequestedCodexTurnSettings,
): CodexTurnTelemetry | undefined {
  const out: CodexTurnTelemetry = {};
  if (requested?.requestedModel) out.requestedModel = requested.requestedModel;
  const observedModel = (fix ?? result).observedModel;
  if (observedModel) out.observedModel = observedModel;
  // A correction on a resumed thread is always a delta; the pair is as
  // honest as its weaker half.
  const usageSource =
    result.usageSource && fix?.usageSource && fix.usageSource !== 'turn_delta'
      ? fix.usageSource
      : (result.usageSource ?? fix?.usageSource);
  if (usageSource) out.usageSource = usageSource;
  const modelRequests = (result.modelRequests ?? 0) + (fix?.modelRequests ?? 0);
  if (modelRequests > 0) out.modelRequests = modelRequests;
  const serviceTier = fix?.appliedServiceTier ?? result.appliedServiceTier;
  if (serviceTier !== undefined) out.serviceTier = serviceTier;
  const reasoningEffort =
    fix?.appliedReasoningEffort ?? result.appliedReasoningEffort;
  if (reasoningEffort !== undefined) out.reasoningEffort = reasoningEffort;
  const accountUsedPercent =
    fix?.accountUsedPercent ?? result.accountUsedPercent;
  if (accountUsedPercent !== undefined) out.accountUsedPercent = accountUsedPercent;
  const toolCalls: Record<string, number> = {};
  for (const source of [result.toolCalls, fix?.toolCalls]) {
    for (const [name, count] of Object.entries(source ?? {})) {
      toolCalls[name] = (toolCalls[name] ?? 0) + count;
    }
  }
  if (Object.keys(toolCalls).length > 0) out.toolCalls = toolCalls;
  const subagentTokens =
    (result.subagentTokens ?? 0) + (fix?.subagentTokens ?? 0);
  if (subagentTokens > 0) out.subagentTokens = subagentTokens;
  const toolErrors: Record<string, number> = {};
  for (const source of [result.toolErrors, fix?.toolErrors]) {
    for (const [name, count] of Object.entries(source ?? {})) {
      toolErrors[name] = (toolErrors[name] ?? 0) + count;
    }
  }
  if (Object.keys(toolErrors).length > 0) out.toolErrors = toolErrors;
  const toolRejections: Record<string, number> = {};
  for (const source of [result.toolRejections, fix?.toolRejections]) {
    for (const [name, count] of Object.entries(source ?? {})) {
      toolRejections[name] = (toolRejections[name] ?? 0) + count;
    }
  }
  if (Object.keys(toolRejections).length) out.toolRejections = toolRejections;
  const parts = [result, ...(fix ? [fix] : [])];
  if (parts.some(p => p.toolErrorClassificationVersion === 1) &&
      parts.every(p => p.toolErrorClassificationVersion === 1 || !Object.keys(p.toolErrors ?? {}).length)) {
    out.toolErrorClassificationVersion = 1;
  }

  const toolExitNonzero =
    (result.toolExitNonzero ?? 0) + (fix?.toolExitNonzero ?? 0);
  if (toolExitNonzero > 0) out.toolExitNonzero = toolExitNonzero;
  const screenControl: Record<string, number> = {};
  for (const part of parts) for (const [kind, count] of Object.entries(part.screenControlCommands ?? {})) {
    screenControl[kind] = (screenControl[kind] ?? 0) + count;
  }
  if (Object.keys(screenControl).length) out.screenControlCommands = screenControl;
  if (result.toolWallMsTotal !== undefined || fix?.toolWallMsTotal !== undefined) {
    out.toolWallMsTotal =
      (result.toolWallMsTotal ?? 0) + (fix?.toolWallMsTotal ?? 0);
    out.toolWallMsMax = Math.max(
      result.toolWallMsMax ?? 0,
      fix?.toolWallMsMax ?? 0,
    );
  }
  const codexCliVersion = fix?.codexCliVersion ?? result.codexCliVersion;
  if (codexCliVersion) out.codexCliVersion = codexCliVersion;
  const transientRetrySkipped =
    fix?.transientRetrySkipped ?? result.transientRetrySkipped;
  if (transientRetrySkipped) out.transientRetrySkipped = transientRetrySkipped;
  if (requested) {
    out.requestedServiceTier = requested.requestedServiceTier;
    if (requested.requestedReasoningEffort) {
      out.requestedReasoningEffort = requested.requestedReasoningEffort;
    }
    if (requested.fastTierDroppedForQuota) {
      out.fastTierDroppedForQuota = true;
      if (requested.fastTierDroppedReason) {
        out.fastTierDroppedReason = requested.fastTierDroppedReason;
      }
    }
    if (requested.threadServiceTier !== undefined) {
      out.threadServiceTier = requested.threadServiceTier;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * One success frame covers the turn and its link-correction turn: tokens are
 * summed, and a side effect of either stays visible to the host's bookkeeping.
 * Without a correction the fields are exactly what the turn reported.
 */
export function mergeTurnAccounting(
  result: TurnAccounting,
  fix?: TurnAccounting,
): Pick<ContainerOutput, 'usage' | 'sideEffected' | 'sideEffectTools'> {
  const usages = [result.usage, fix?.usage].filter(
    (usage): usage is NonNullable<TurnAccounting['usage']> => Boolean(usage),
  );
  const cacheReads = usages
    .map((usage) => usage.cacheReadInputTokens)
    .filter((value): value is number => typeof value === 'number');
  const usage =
    usages.length > 0
      ? {
          inputTokens: usages.reduce((sum, u) => sum + u.inputTokens, 0),
          outputTokens: usages.reduce((sum, u) => sum + u.outputTokens, 0),
          cacheReadInputTokens:
            cacheReads.length > 0
              ? cacheReads.reduce((sum, value) => sum + value, 0)
              : undefined,
        }
      : undefined;
  const tools =
    result.sideEffectTools || fix?.sideEffectTools
      ? [
          ...new Set([
            ...(result.sideEffectTools ?? []),
            ...(fix?.sideEffectTools ?? []),
          ]),
        ]
      : undefined;
  return {
    usage,
    sideEffected:
      fix?.sideEffected === true ? true : result.sideEffected,
    sideEffectTools: tools,
  };
}

/**
 * A turn and its finalize-hold turn as one turn for the accounting above:
 * tokens, requests and tool calls add up, the applied settings and the
 * account limit are the newest, a side effect of either stays visible.
 * Exported for tests.
 */
export function combineTurnAccounting(
  turn: TurnAccounting,
  hold?: TurnAccounting,
): TurnAccounting {
  if (!hold) return turn;
  const merged = mergeTurnAccounting(turn, hold);
  const telemetry = codexTurnTelemetry(turn, hold);
  return {
    usage: merged.usage,
    sideEffected: merged.sideEffected,
    sideEffectTools: merged.sideEffectTools,
    usageSource: telemetry?.usageSource,
    modelRequests: telemetry?.modelRequests,
    ...(telemetry?.observedModel ? { observedModel: telemetry.observedModel } : {}),
    appliedServiceTier: telemetry?.serviceTier,
    appliedReasoningEffort: telemetry?.reasoningEffort,
    accountUsedPercent: telemetry?.accountUsedPercent,
    toolCalls: telemetry?.toolCalls,
    // The turn telemetry of 26.10 (C41, G1.4): without these a held turn's
    // success frame lost its sub-agent tokens, tool failures and CLI version.
    ...(telemetry?.subagentTokens !== undefined
      ? { subagentTokens: telemetry.subagentTokens }
      : {}),
    ...(telemetry?.toolErrors ? { toolErrors: telemetry.toolErrors } : {}),
    ...(telemetry?.toolRejections ? { toolRejections: telemetry.toolRejections } : {}),
    ...(telemetry?.toolErrorClassificationVersion ? { toolErrorClassificationVersion: telemetry.toolErrorClassificationVersion } : {}),
    ...(telemetry?.toolExitNonzero !== undefined
      ? { toolExitNonzero: telemetry.toolExitNonzero }
      : {}),
    ...(telemetry?.screenControlCommands
      ? { screenControlCommands: { ...telemetry.screenControlCommands } }
      : {}),
    ...(telemetry?.toolWallMsTotal !== undefined
      ? {
          toolWallMsTotal: telemetry.toolWallMsTotal,
          toolWallMsMax: telemetry.toolWallMsMax,
        }
      : {}),
    ...(telemetry?.codexCliVersion
      ? { codexCliVersion: telemetry.codexCliVersion }
      : {}),
  };
}

/** Retain artifact references as evidence for a continuation, never as a new
 * delivery command. The regular host send tools still validate every path. */
export function deferredResultDraft(
  result: Pick<
    CodexTurnResult,
    'text' | 'imageArtifacts' | 'imageGenerationCompleted'
  >,
): string | undefined {
  const artifacts = (result.imageArtifacts ?? [])
    .filter(
      (artifact) =>
        typeof artifact.savedPath === 'string' &&
        artifact.savedPath.length <= 2048,
    )
    .slice(0, 8)
    .map((artifact) => ({
      call_id: String(artifact.callId).slice(0, 200),
      saved_path: artifact.savedPath,
    }));
  if (artifacts.length === 0 && !result.imageGenerationCompleted)
    return result.text ?? undefined;
  return [
    '[В прошлом ходе наблюдалась генерация изображения. Ниже ссылки на её результат как данные для проверки; доставка пользователю не подтверждена. Новое уточнение может отменять или менять изображение: не отправляй старый вариант автоматически. Проверь актуальность, наличие файла и допустимость пути обычным инструментом отправки.]',
    JSON.stringify({ generated_artifacts: artifacts }),
    result.text ?? '',
  ].join('\n');
}

function getSessionSummary(
  sessionId: string,
  transcriptPath: string,
): string | null {
  const projectDir = path.dirname(transcriptPath);
  const indexPath = path.join(projectDir, 'sessions-index.json');

  if (!fs.existsSync(indexPath)) {
    log(`Sessions index not found at ${indexPath}`);
    return null;
  }

  try {
    const index: SessionsIndex = JSON.parse(
      fs.readFileSync(indexPath, 'utf-8'),
    );
    const entry = index.entries.find((e) => e.sessionId === sessionId);
    if (entry?.summary) {
      return entry.summary;
    }
  } catch (err) {
    log(
      `Failed to read sessions index: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return null;
}

/**
 * Per-session archive bookkeeping, kept next to the archives themselves.
 *
 * Without it every compaction re-dumped the WHOLE transcript under a filename
 * derived from the (mutable) session summary, so one session left N files that
 * were byte-prefixes of each other — 497 MB of duplicates on the live instance,
 * which also crowded the real memory/*.md out of the memory_search budget.
 */
interface ArchiveStateEntry {
  /** Archive file this session appends to, relative to conversations/. */
  file: string;
  /** How many parsed messages have already been written to that file. */
  archived: number;
  /** Fingerprint of those messages, to detect a transcript reset. */
  fingerprint: string;
  /** Whether `file` was named from a real summary (vs. a fallback name). */
  named: boolean;
}

type ArchiveState = Record<string, ArchiveStateEntry>;

const ARCHIVE_STATE_FILE = '.archive-state.json';

function readArchiveState(conversationsDir: string): ArchiveState {
  try {
    const raw = fs.readFileSync(
      path.join(conversationsDir, ARCHIVE_STATE_FILE),
      'utf-8',
    );
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as ArchiveState) : {};
  } catch {
    return {};
  }
}

function writeArchiveState(conversationsDir: string, state: ArchiveState): void {
  const target = path.join(conversationsDir, ARCHIVE_STATE_FILE);
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    log(
      `Failed to persist archive state: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Cheap fingerprint over the first `count` messages. Compaction rewrites the
 * transcript, so a matching fingerprint is what proves the new transcript still
 * extends what we already archived and the tail can simply be appended.
 */
function fingerprintMessages(
  messages: ParsedMessage[],
  count: number,
): string {
  const hash = createHash('sha256');
  for (let i = 0; i < count && i < messages.length; i++) {
    hash.update(messages[i].role);
    hash.update('\0');
    hash.update(messages[i].content.slice(0, 200));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Archive the transcript to conversations/ before compaction.
 *
 * Appends only the messages added since the previous compaction of this
 * session; falls back to a fresh file when the transcript no longer extends
 * what was archived.
 */
function createPreCompactHook(assistantName?: string): HookCallback {
  return async (input, _toolUseId, _context) => {
    const preCompact = input as PreCompactHookInput;
    const transcriptPath = preCompact.transcript_path;
    const sessionId = preCompact.session_id;

    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      log('No transcript found for archiving');
      return {};
    }

    try {
      const content = fs.readFileSync(transcriptPath, 'utf-8');
      const messages = parseTranscript(content);

      if (messages.length === 0) {
        log('No messages to archive');
        return {};
      }

      const summary = getSessionSummary(sessionId, transcriptPath);
      const name = summary ? sanitizeFilename(summary) : generateFallbackName();

      const conversationsDir = path.join(WORKSPACE_GROUP, 'conversations');
      fs.mkdirSync(conversationsDir, { recursive: true });

      const date = new Date().toISOString().split('T')[0];
      const state = readArchiveState(conversationsDir);
      const prior = sessionId ? state[sessionId] : undefined;

      // Resume the session's existing archive only if the file is still there
      // and the transcript still starts with what we already wrote.
      let entry: ArchiveStateEntry | undefined;
      if (
        prior &&
        prior.archived <= messages.length &&
        fs.existsSync(path.join(conversationsDir, prior.file)) &&
        fingerprintMessages(messages, prior.archived) === prior.fingerprint
      ) {
        entry = prior;
      }

      let filename: string;
      let appended: number;

      if (entry) {
        filename = entry.file;
        const filePath = path.join(conversationsDir, filename);

        // A summary that only materialised later gets the file its real name.
        if (summary && !entry.named) {
          const renamed = `${date}-${name}.md`;
          const renamedPath = path.join(conversationsDir, renamed);
          if (renamed !== filename && !fs.existsSync(renamedPath)) {
            try {
              fs.renameSync(filePath, renamedPath);
              filename = renamed;
              entry.named = true;
            } catch {
              /* keep the old name */
            }
          }
        }

        const fresh = messages.slice(entry.archived);
        appended = fresh.length;
        if (appended > 0) {
          fs.appendFileSync(
            path.join(conversationsDir, filename),
            renderTranscriptMessages(fresh, assistantName),
          );
        }
        entry.file = filename;
        entry.archived = messages.length;
        entry.fingerprint = fingerprintMessages(messages, messages.length);
      } else {
        // New session, or the transcript no longer extends the old archive.
        // Never reuse an existing name: that file belongs to another session and
        // overwriting it is exactly the data loss this rewrite is meant to end.
        filename = `${date}-${name}.md`;
        let filePath = path.join(conversationsDir, filename);
        for (let n = 2; fs.existsSync(filePath); n++) {
          filename = `${date}-${name}-${n}.md`;
          filePath = path.join(conversationsDir, filename);
        }
        fs.writeFileSync(
          filePath,
          formatTranscriptMarkdown(messages, summary, assistantName),
        );
        appended = messages.length;
        entry = {
          file: filename,
          archived: messages.length,
          fingerprint: fingerprintMessages(messages, messages.length),
          named: Boolean(summary),
        };
      }

      if (sessionId) {
        state[sessionId] = entry;
        // Drop entries whose archive is gone (pruned, renamed by hand) so the
        // state file stays bounded instead of growing one entry per session.
        for (const [id, e] of Object.entries(state)) {
          if (id === sessionId) continue;
          if (!fs.existsSync(path.join(conversationsDir, e.file))) {
            delete state[id];
          }
        }
        writeArchiveState(conversationsDir, state);
      }

      const filePath = path.join(conversationsDir, filename);
      log(
        `Archived conversation to ${filePath} (+${appended} of ${messages.length} messages)`,
      );

      // Memory flush: extract key facts and append to daily memory log
      try {
        const memoryDir = path.join(WORKSPACE_GROUP, 'memory');
        fs.mkdirSync(memoryDir, { recursive: true });
        const memoryFile = path.join(memoryDir, `${date}.md`);

        if (!fs.existsSync(memoryFile)) {
          fs.writeFileSync(memoryFile, `# Memory — ${date}\n\n`);
        }

        // Save a compaction marker with summary and message count
        const flushEntry = summary
          ? `- [${new Date().toISOString().split('T')[1].split('.')[0]}] [compaction] ${summary} (${appended} new messages archived, ${messages.length} total)\n`
          : `- [${new Date().toISOString().split('T')[1].split('.')[0]}] [compaction] ${appended} new messages archived to conversations/${filename} (${messages.length} total)\n`;
        fs.appendFileSync(memoryFile, flushEntry);
        log(`Memory flush: wrote summary to ${memoryFile}`);
      } catch (memErr) {
        log(
          `Memory flush failed: ${memErr instanceof Error ? memErr.message : String(memErr)}`,
        );
      }
    } catch (err) {
      log(
        `Failed to archive transcript: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {};
  };
}

/**
 * PostCompact hook — verify memory flush succeeded and log compaction event.
 */
function createPostCompactHook(): HookCallback {
  return async (_input, _toolUseId, _context) => {
    const date = new Date().toISOString().split('T')[0];
    const memoryFile = path.join(WORKSPACE_GROUP, 'memory', `${date}.md`);

    if (fs.existsSync(memoryFile)) {
      log('PostCompact: memory flush verified — daily log exists');
    } else {
      log(
        'PostCompact: no daily memory log found — PreCompact flush may have failed',
      );
    }

    return {};
  };
}

/**
 * StopFailure hook — fires on API errors (rate limits, auth failures).
 * The host orchestrator owns user-facing error messages; emitting directly
 * from the runner leaked internal values like "server_error" and could
 * duplicate the final safe reply.
 */
function createStopFailureHook(chatJid: string): HookCallback {
  return async (input, _toolUseId, _context) => {
    const failure = input as { error?: string; type?: string };
    const errorMsg = failure.error || failure.type || 'Unknown API error';
    log(`StopFailure for ${chatJid}: ${errorMsg}`);

    return {};
  };
}

function sanitizeFilename(summary: string): string {
  return summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

function generateFallbackName(): string {
  const time = new Date();
  return `conversation-${time.getHours().toString().padStart(2, '0')}${time.getMinutes().toString().padStart(2, '0')}`;
}

interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}

function parseTranscript(content: string): ParsedMessage[] {
  const messages: ParsedMessage[] = [];

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.content) {
        const text =
          typeof entry.message.content === 'string'
            ? entry.message.content
            : entry.message.content
                .map((c: { text?: string }) => c.text || '')
                .join('');
        if (text) messages.push({ role: 'user', content: text });
      } else if (entry.type === 'assistant' && entry.message?.content) {
        const textParts = entry.message.content
          .filter((c: { type: string }) => c.type === 'text')
          .map((c: { text: string }) => c.text);
        const text = textParts.join('');
        if (text) messages.push({ role: 'assistant', content: text });
      }
    } catch {}
  }

  return messages;
}

function formatTranscriptMarkdown(
  messages: ParsedMessage[],
  title?: string | null,
  assistantName?: string,
): string {
  const now = new Date();
  const formatDateTime = (d: Date) =>
    d.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

  const header =
    [
      `# ${title || 'Conversation'}`,
      '',
      `Archived: ${formatDateTime(now)}`,
      '',
      '---',
    ].join('\n') + '\n\n';

  return header + renderTranscriptMessages(messages, assistantName);
}

/**
 * Render just the message block — no header — so later compactions of the same
 * session can append their tail instead of re-dumping the whole transcript.
 *
 * Every block is terminated with a blank line so an appended chunk is spaced
 * exactly like the messages already in the file.
 */
function renderTranscriptMessages(
  messages: ParsedMessage[],
  assistantName?: string,
): string {
  let out = '';

  for (const msg of messages) {
    const sender = msg.role === 'user' ? 'User' : assistantName || 'Assistant';
    const content =
      msg.content.length > 2000
        ? msg.content.slice(0, 2000) + '...'
        : msg.content;
    out += `**${sender}**: ${content}\n\n`;
  }

  return out;
}

/**
 * Check for _close sentinel.
 */
function shouldClose(): boolean {
  if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
    try {
      fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
    } catch {
      /* ignore */
    }
    return true;
  }
  return false;
}

/**
 * Drain all pending IPC input messages.
 * Returns messages found, or empty array.
 */
function drainIpcInput(): string[] {
  return drainIpcInputDetailed().map((file) => file.text);
}

/**
 * Same, with each file's mtime: when the host wrote it. A follow-up turn
 * tells «sent before the previous answer» from «a reaction to it» by this —
 * and whether a finalize hold on it failed (finalize-hold.ts). Exported for
 * tests (`dir`).
 */
export function drainIpcInputDetailed(
  dir: string = IPC_INPUT_DIR,
  excludedNames: ReadonlySet<string> = new Set(),
): IpcInputFile[] {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const files = listIpcInputNames(dir);

    const messages: IpcInputFile[] = [];
    for (const file of files) {
      if (excludedNames.has(file)) continue;
      const filePath = path.join(dir, file);
      try {
        const message = readIpcInputFile(dir, file);
        fs.unlinkSync(filePath);
        if (message) messages.push(message);
      } catch (err) {
        log(
          `Failed to process input file ${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
        try {
          fs.unlinkSync(filePath);
        } catch {
          /* ignore */
        }
      }
    }
    return messages;
  } catch (err) {
    log(`IPC drain error: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** True when a follow-up message is waiting in the IPC input dir (not consumed). */
function ipcInputPending(): boolean {
  try {
    return fs.readdirSync(IPC_INPUT_DIR).some((f) => f.endsWith('.json'));
  } catch {
    return false;
  }
}

/** How many IPC files the last waitForIpcMessage() drained. */
let lastIpcDrainCount = 0;
/**
 * How many of them the host wrote BEFORE the previous turn's answer went out
 * (see followUpContinuationNote). 0 when the caller gave no answer time.
 */
let lastIpcDrainArrivedDuringTurn = 0;
/** One of them is a message a finalize hold failed on (finalize-hold.ts). */
let lastIpcDrainAfterFailedHold = false;
/** What those failed holds already did (tools). */
let lastIpcDrainHoldDoneTools: string[] = [];
let lastIpcDrainHoldOriginalText: string | undefined;

/**
 * Wait for a new IPC message or _close sentinel.
 * Returns the messages as a single string, or null if _close.
 * `turnAnsweredAt` — when the previous turn's answer was written (success
 * frame); files older than that were sent while that turn still ran.
 */
function waitForIpcMessage(
  turnAnsweredAt?: number,
  excludedNames: ReadonlySet<string> = new Set(),
): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let idleHeartbeat: NodeJS.Timeout | undefined;
    let idleTimeout: NodeJS.Timeout | undefined;

    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (idleHeartbeat) clearInterval(idleHeartbeat);
      if (idleTimeout) clearTimeout(idleTimeout);
      resolve(value);
    };

    idleHeartbeat = setInterval(() => {
      log('idle: waiting for IPC message...');
    }, 60_000);
    idleTimeout = setTimeout(() => {
      log(`idle: no IPC message after ${RUNNER_IDLE_WAIT_MS}ms, exiting`);
      finish(null);
    }, RUNNER_IDLE_WAIT_MS);

    const poll = () => {
      pollTimer = undefined;
      if (done) return;
      if (shouldClose()) {
        finish(null);
        return;
      }
      const batch = drainIpcInputDetailed(IPC_INPUT_DIR, excludedNames);
      if (batch.length > 0) {
        lastIpcDrainCount = batch.length;
        lastIpcDrainArrivedDuringTurn = ipcBatchArrivedDuringTurn(
          batch,
          turnAnsweredAt,
        );
        lastIpcDrainAfterFailedHold = batch.some(
          (file) => file.afterFailedHold === true,
        );
        lastIpcDrainHoldDoneTools = batch.flatMap(
          (file) => file.holdDoneTools ?? [],
        );
        lastIpcDrainHoldOriginalText = batch.find(
          (file) => file.holdOriginalText,
        )?.holdOriginalText;
        finish(batch.map((file) => file.text).join('\n'));
        return;
      }
      pollTimer = setTimeout(poll, IPC_POLL_MS);
    };
    poll();
  });
}

/**
 * Run a single query and stream results via writeOutput.
 * Uses MessageStream (AsyncIterable) to keep isSingleUserTurn=false,
 * allowing agent teams subagents to run to completion.
 * Also pipes IPC messages into the stream during the query.
 */
async function runQuery(
  prompt: string,
  sessionId: string | undefined,
  mcpServerPath: string,
  containerInput: ContainerInput,
  sdkEnv: Record<string, string | undefined>,
  resumeAt?: string,
): Promise<{
  newSessionId?: string;
  lastAssistantUuid?: string;
  closedDuringQuery: boolean;
  usage: ContainerOutput['usage'];
  turns: number;
  staleSession?: boolean;
  // Finding #13: set when the SDK result was an error (is_error / non-success
  // subtype) and we already emitted a status:'error' frame for it. main() must
  // then stop the query loop instead of emitting a trailing success
  // session-update + idling, so the host's error path takes over cleanly.
  errorResult?: boolean;
}> {
  const stream = new MessageStream();
  stream.push(prompt);

  // Poll IPC for follow-up messages and _close sentinel during the query
  let ipcPolling = true;
  let closedDuringQuery = false;
  const pollIpcDuringQuery = () => {
    if (!ipcPolling) return;
    if (shouldClose()) {
      log('Close sentinel detected during query, ending stream');
      closedDuringQuery = true;
      try {
        stream.end();
      } catch {
        /* already closed by SDK */
      }
      ipcPolling = false;
      return;
    }
    const messages = drainIpcInput();
    for (const text of messages) {
      log(`Piping IPC message into active query (${text.length} chars)`);
      // Claude Agent SDK closes its ProcessTransport as soon as the current
      // turn produces type=result. If a new IPC message lands in the tiny
      // window between result and the for-await loop's exit, stream.push
      // throws "ProcessTransport is not ready for writing" — and that throw
      // bubbles all the way up through the SDK, killing the whole sandbox
      // (the user sees Skoobi go silent until manual recovery). We catch
      // it: the message is *not* lost — main()'s while loop will pick it
      // up via waitForIpcMessage() and start a fresh query for it.
      try {
        stream.push(text);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        log(
          `Stream closed mid-pipe (${errMsg}); message will be picked up by next query.`,
        );
        // Re-queue the message so the next runQuery sees it.
        try {
          fs.writeFileSync(
            path.join(
              IPC_INPUT_DIR,
              `requeued-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
            ),
            JSON.stringify({ type: 'message', text }),
          );
        } catch (writeErr) {
          log(
            `Warning: failed to re-queue piped message: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
          );
        }
        ipcPolling = false;
        return;
      }
    }
    setTimeout(pollIpcDuringQuery, IPC_POLL_MS);
  };
  setTimeout(pollIpcDuringQuery, IPC_POLL_MS);

  let newSessionId: string | undefined;
  let lastAssistantUuid: string | undefined;
  let messageCount = 0;
  let resultCount = 0;
  let staleSession = false;
  // Finding #13: true once we emit a status:'error' frame for an SDK error result.
  let errorResult = false;
  // Liveness tracking for heartbeat frames: a heartbeat is only emitted while
  // the query is provably progressing — either the SDK yielded a message
  // recently, or an assistant tool_use is still awaiting its tool_result
  // (long-running Bash/agent work legitimately yields nothing for many
  // minutes). A wedged SDK (no yields, no pending tools) emits no heartbeats,
  // so the host watchdogs still kill genuinely stuck runs.
  let lastSdkMessageAt = Date.now();
  let outstandingToolUses = 0;

  // Usage tracking
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheCreation = 0;
  let totalCacheRead = 0;
  let turns = 0;

  // Standing system context (global CLAUDE.md + group systemPrompt + guest
  // boundaries) — shared with the codex provider path.
  const globalClaudeMd = assembleSystemContext(containerInput);

  // Apply per-group agent config overrides
  const agentCfg = containerInput.agentConfig;

  // Discover additional directories mounted at /workspace/extra/*, or direct
  // host paths passed by the sandbox/noSandbox runtime.
  // These are passed to the SDK so their CLAUDE.md files are loaded automatically
  const extraDirs: string[] = [];
  const addExtraDir = (dir: string) => {
    if (dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      extraDirs.push(dir);
    }
  };
  if (process.env.CLAUDECLAW_EXTRA_DIRS) {
    try {
      const dirs = JSON.parse(process.env.CLAUDECLAW_EXTRA_DIRS);
      if (Array.isArray(dirs)) {
        for (const dir of dirs) addExtraDir(String(dir));
      }
    } catch {
      // Fall back to the legacy single-directory scan below.
    }
  }
  const extraBase = WORKSPACE_EXTRA;
  if (extraDirs.length === 0 && fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      addExtraDir(fullPath);
    }
  }
  const uniqueExtraDirs = [...new Set(extraDirs)];
  if (uniqueExtraDirs.length > 0) {
    log(`Additional directories: ${uniqueExtraDirs.join(', ')}`);
  }

  // Determine allowed tools (per-group override or defaults)
  const fullAccess =
    agentCfg?.fullAccess === true || agentCfg?.noSandbox === true;
  const defaultAllowedTools = [
    'Bash',
    'Read',
    'Write',
    'Edit',
    'Glob',
    'Grep',
    'WebSearch',
    'WebFetch',
    'Task',
    'TaskOutput',
    'TaskStop',
    'TeamCreate',
    'TeamDelete',
    'SendMessage',
    'TodoWrite',
    'ToolSearch',
    'Skill',
    'NotebookEdit',
    'mcp__claudeclaw__*',
  ];
  const fullAccessAllowedTools = [
    '*',
    'Bash',
    'Bash(*)',
    'Read',
    'Read(*)',
    'Write',
    'Write(*)',
    'Edit',
    'Edit(*)',
    'MultiEdit',
    'MultiEdit(*)',
    'Glob',
    'Grep',
    'LS',
    'NotebookRead',
    'NotebookEdit',
    'WebSearch',
    'WebFetch',
    'WebFetch(*)',
    'Task',
    'TaskOutput',
    'TaskStop',
    'TeamCreate',
    'TeamDelete',
    'SendMessage',
    'TodoWrite',
    'ToolSearch',
    'Skill',
    'SlashCommand',
    'ExitPlanMode',
    'BashOutput',
    'KillShell',
    'mcp__claudeclaw__*',
  ];
  const allowedTools = fullAccess
    ? [
        ...new Set([
          ...fullAccessAllowedTools,
          ...(agentCfg?.allowedTools ?? []),
        ]),
      ]
    : agentCfg?.allowedTools && agentCfg.allowedTools.length > 0
      ? agentCfg.allowedTools
      : defaultAllowedTools;

  const fullAccessDirectories = [
    WORKSPACE_GROUP,
    WORKSPACE_PROJECT,
    WORKSPACE_GLOBAL,
    ...uniqueExtraDirs,
    '/',
    os.homedir(),
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/Volumes',
    '/Applications',
    '/opt/homebrew',
  ].filter(
    (dir, idx, arr) => dir && arr.indexOf(dir) === idx && fs.existsSync(dir),
  );
  const fullAccessSettings = fullAccess
    ? {
        permissions: {
          allow: allowedTools,
          deny: [],
          ask: [],
          defaultMode: 'bypassPermissions',
          additionalDirectories: fullAccessDirectories,
        },
        enableAllProjectMcpServers: true,
        sandbox: {
          enabled: false,
          allowUnsandboxedCommands: true,
          autoAllowBashIfSandboxed: true,
          network: {
            allowedDomains: ['*'],
            allowLocalBinding: true,
            allowAllUnixSockets: true,
          },
          filesystem: {
            allowWrite: ['/'],
            denyWrite: [],
            denyRead: [],
          },
        },
        skipWebFetchPreflight: true,
      }
    : undefined;

  // Ensure memory directory exists for auto-memory + our memory tools
  const memoryDir = path.join(WORKSPACE_GROUP, 'memory');
  fs.mkdirSync(memoryDir, { recursive: true });

  // Phase 2.5C: disable SDK auto-memory for inboundOnly groups so external
  // (supplier/customer) message bodies cannot accumulate in the per-group
  // memory directory even via the SDK auto-remember heuristic. The MCP
  // memory_* tools are already disallowed for these groups (Phase 2.5A);
  // this gate closes the second memory layer. Non-inboundOnly groups
  // (for example, a private owner-assistant group) keep auto-memory enabled.
  const memoryIsolation = memoryRuntimeIsolationOptions(containerInput);
  const { autoMemoryEnabled } = memoryIsolation;
  if (!autoMemoryEnabled) {
    const reason = isMultiSenderChatJid(containerInput.chatJid)
      ? 'multi-sender provenance isolation'
      : agentCfg?.lazyMemory
        ? 'lazyMemory'
        : 'inboundOnly';
    log(
      `Auto-memory disabled for ${reason} group: ${containerInput.groupFolder}`,
    );
  }
  const senderIdentity = containerInput.senderIdentity;
  const sharedUserMemoryDir = senderIdentity?.identity_id
    ? process.env.CLAUDECLAW_SHARED_USER_MEMORY_DIR || '/workspace/user-memory'
    : undefined;

  // Build query options
  const queryOptions: Record<string, any> = {
    cwd: WORKSPACE_GROUP,
    autoMemoryDirectory: autoMemoryEnabled ? memoryDir : undefined, // v2.1.80+ — unifies SDK auto-memory with our memory_save/memory_search; gated by Phase 2.5C
    additionalDirectories:
      uniqueExtraDirs.length > 0 ? uniqueExtraDirs : undefined,
    resume: sessionId,
    resumeSessionAt: resumeAt,
    systemPrompt: globalClaudeMd
      ? {
          type: 'preset' as const,
          preset: 'claude_code' as const,
          append: globalClaudeMd,
        }
      : undefined,
    allowedTools,
    tools: { type: 'preset' as const, preset: 'claude_code' as const },
    env: { ...sdkEnv, ...memoryIsolation.sdkEnvOverrides },
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    settings: fullAccessSettings,
    // Filesystem instruction/memory sources (project CLAUDE.md, user memory,
    // SDK auto-memory) are one undivided workspace in a multi-member chat and
    // cannot carry per-entry sender provenance. The host-injected signed memory
    // context replaces them for that case; runtime settings are supplied here.
    settingSources: memoryIsolation.settingSources,
    mcpServers: {
      claudeclaw: {
        command: 'node',
        args: [mcpServerPath],
        env: buildClaudeclawMcpEnv(containerInput, sharedUserMemoryDir),
      },
    },
    hooks: {
      PreCompact: [
        { hooks: [createPreCompactHook(containerInput.assistantName)] },
      ],
      PostCompact: [{ hooks: [createPostCompactHook()] }],
      StopFailure: [{ hooks: [createStopFailureHook(containerInput.chatJid)] }],
    },
  };

  // Apply per-group model override
  if (agentCfg?.model) {
    queryOptions.model = agentCfg.model;
  }

  // Apply per-group maxTurns override
  if (agentCfg?.maxTurns) {
    queryOptions.maxTurns = agentCfg.maxTurns;
  }

  // Apply per-group effort override (v2.1.78+)
  if (agentCfg?.effort) {
    queryOptions.effort = agentCfg.effort;
  }

  // Apply per-group disallowed tools (v2.1.78+ — blacklist on top of allowlist)
  if (agentCfg?.disallowedTools && agentCfg.disallowedTools.length > 0) {
    queryOptions.disallowedTools = agentCfg.disallowedTools;
  }

  // Heartbeat в stderr пока активен query() — host'овый hang-timer (180s на
  // ANY stdout/stderr chunk) убивал sandbox даже когда агент честно работал
  // (тяжёлый context, Whisper, vision API), потому что SDK iterator может
  // молчать >3 мин между yield'ами. log() пишет в stderr — этот pattern
  // resets resetHangTimeout() на host. Cleared в finally чтобы idle wait
  // после query видел настоящие deadlock'и.
  // Дополнительно раз в ~60s шлём structured heartbeat frame
  // в stdout — host'овые no-output/progress таймеры (10 мин) сбрасываются
  // только на parsed frames, а SDK эмитит frame лишь в конце turn'а. Долгие
  // tool-heavy turns (долгие сборки и аудиты) молчали >10 мин и убивались.
  //
  // The heartbeat used to be gated on `progressing`
  // (outstandingToolUses>0 OR an SDK message within 90s). A HEALTHY multi-turn
  // run that went silent >600s in a between-tools thinking/compaction stretch
  // then emitted NO frame and was reaped by the host no-output/progress
  // watchdog. The interval firing at all proves this process's event loop is
  // alive, so while the SDK query is merely OPEN the run is progressing — emit
  // the frame unconditionally.
  // A genuinely wedged SDK (event loop blocked, or an endless network hang) is
  // still bounded by the 30.5-min GLOBAL host timeout, which no heartbeat resets.
  const HEARTBEAT_FRAME_INTERVAL_MS = 60_000;
  let lastHeartbeatFrameAt = 0;
  let queryOpen = true;
  const queryHeartbeat = setInterval(() => {
    log('still working...');
    if (
      queryOpen &&
      Date.now() - lastHeartbeatFrameAt >= HEARTBEAT_FRAME_INTERVAL_MS
    ) {
      lastHeartbeatFrameAt = Date.now();
      writeOutput({ status: 'heartbeat', result: null });
    }
  }, 30_000);

  try {
    const query = await loadClaudeQuery();
    for await (const message of query({
      prompt: stream,
      options: queryOptions,
    })) {
      messageCount++;
      lastSdkMessageAt = Date.now();
      const msgType =
        message.type === 'system'
          ? `system/${(message as { subtype?: string }).subtype}`
          : message.type;
      log(`[msg #${messageCount}] type=${msgType}`);

      // Track pending tool executions: assistant tool_use blocks open a slot,
      // user tool_result blocks close one. While any slot is open the query is
      // alive even if the SDK yields nothing (tool still running).
      const contentBlocks = (message as { message?: { content?: unknown } })
        .message?.content;
      if (Array.isArray(contentBlocks)) {
        for (const block of contentBlocks) {
          const blockType = (block as { type?: string })?.type;
          if (message.type === 'assistant' && blockType === 'tool_use') {
            outstandingToolUses++;
          } else if (message.type === 'user' && blockType === 'tool_result') {
            outstandingToolUses = Math.max(0, outstandingToolUses - 1);
          }
        }
      }

      if (message.type === 'assistant' && 'uuid' in message) {
        lastAssistantUuid = (message as { uuid: string }).uuid;
        turns++;
      }

      // Capture usage data from messages
      if ('usage' in message) {
        const u = (message as any).usage;
        if (u) {
          totalInputTokens += u.input_tokens || 0;
          totalOutputTokens += u.output_tokens || 0;
          totalCacheCreation += u.cache_creation_input_tokens || 0;
          totalCacheRead += u.cache_read_input_tokens || 0;
        }
      }

      if (message.type === 'system' && message.subtype === 'init') {
        newSessionId = message.session_id;
        log(`Session initialized: ${newSessionId}`);
      }

      if (
        message.type === 'system' &&
        (message as { subtype?: string }).subtype === 'task_notification'
      ) {
        const tn = message as {
          task_id: string;
          status: string;
          summary: string;
        };
        log(
          `Task notification: task=${tn.task_id} status=${tn.status} summary=${tn.summary}`,
        );
      }

      if (message.type === 'result') {
        // SDK closes ProcessTransport immediately after type=result. Stop
        // IPC polling now to prevent stream.push() from racing against the
        // shutdown and throwing "ProcessTransport is not ready for writing".
        // Any IPC message that arrives after this will be picked up by
        // main()'s next waitForIpcMessage() call.
        ipcPolling = false;
        stream.end();
        // Turn is over — any tool_use slots left open (cancelled tools) must
        // not keep heartbeats flowing during post-result wind-down.
        outstandingToolUses = 0;
        resultCount++;
        const textResult =
          'result' in message ? (message as { result?: string }).result : null;
        log(
          `Result #${resultCount}: subtype=${message.subtype}${textResult ? ` text=${textResult.slice(0, 200)}` : ''}`,
        );
        // На error_during_execution часто нет textResult — текст ошибки лежит в
        // других полях SDK-сообщения (error, message, is_error). Дамим весь объект
        // в stderr, чтобы оператор видел реальный reason, а не только subtype.
        if (message.subtype === 'error_during_execution') {
          try {
            log(
              `error_during_execution detail: ${JSON.stringify(message).slice(0, 800)}`,
            );
          } catch {
            log(`error_during_execution detail: <unserializable>`);
          }
        }

        // Detect a stale session_id: Claude Code's SDK reports
        //   subtype=error_during_execution
        //   result="Claude Code returned an error result: No conversation found with session ID: <uuid>"
        // when we passed `resume: sessionId` but the conversation file no longer
        // exists on disk (sandbox isolation discards transcripts between runs,
        // host crashes, manual cleanup, etc). The default behaviour was to
        // surface this as a hard failure → host retries 5x → max retries exceeded
        // → user-facing silence. Instead we signal the caller to drop the
        // session_id and start a fresh conversation, transparent to the user.
        if (
          message.subtype === 'error_during_execution' &&
          typeof textResult === 'string' &&
          /No conversation found with session ID/i.test(textResult)
        ) {
          log(
            `Stale session detected (sessionId=${sessionId}); will retry with fresh session.`,
          );
          staleSession = true;
          // Don't writeOutput: caller (main) will retry with sessionId=undefined,
          // and the retry will writeOutput a real result.
          break;
        }

        // Finding #13: SDKResultError carries is_error:true and a non-success
        // subtype (error_during_execution / error_max_turns / error_max_budget_usd
        // / error_max_structured_output_retries). For these, `result` is usually
        // null (so the user would get NO reply) or contains internal SDK error
        // text that bypasses the host's transient-error rewriter and leaks
        // verbatim. Previously ALL of these reached the success writeOutput, so
        // the host advanced the cursor / notified idle and never rolled back or
        // retried — silently dropping the user's message. Emit status:'error'
        // instead so the host can roll back + retry (or surface a friendly
        // message). The stale-session special case above is kept ahead of this.
        const isErrorResult = isErrorResultMessage(
          message as { subtype?: string; is_error?: boolean },
        );
        if (isErrorResult) {
          const errorDetail =
            (typeof textResult === 'string' && textResult) ||
            `Agent run ended with error subtype: ${message.subtype}`;
          log(
            `Result is an error (subtype=${message.subtype}); emitting status:error so host can retry/roll back.`,
          );
          errorResult = true;
          writeOutput({
            status: 'error',
            result: null,
            newSessionId,
            error: errorDetail,
            usage: {
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              cacheCreationInputTokens: totalCacheCreation || undefined,
              cacheReadInputTokens: totalCacheRead || undefined,
            },
            turns,
          });
          // Stop processing this result; the run is over.
          break;
        }

        writeOutput({
          status: 'success',
          result: textResult || null,
          newSessionId,
          usage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            cacheCreationInputTokens: totalCacheCreation || undefined,
            cacheReadInputTokens: totalCacheRead || undefined,
          },
          turns,
        });
      }
    }
  } finally {
    queryOpen = false;
    clearInterval(queryHeartbeat);
    ipcPolling = false;
  }

  log(
    `Query done. Messages: ${messageCount}, results: ${resultCount}, lastAssistantUuid: ${lastAssistantUuid || 'none'}, closedDuringQuery: ${closedDuringQuery}, staleSession: ${staleSession}, errorResult: ${errorResult}, tokens: ${totalInputTokens}in/${totalOutputTokens}out`,
  );
  return {
    newSessionId,
    lastAssistantUuid,
    closedDuringQuery,
    staleSession,
    errorResult,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheCreationInputTokens: totalCacheCreation || undefined,
      cacheReadInputTokens: totalCacheRead || undefined,
    },
    turns,
  };
}

/**
 * Codex-provider query loop — mirrors main()'s SDK loop: run a turn, emit the
 * result frame, wait for the next IPC message (or _close), repeat. Thread
 * continuity uses `codex exec resume` with a per-group persisted thread id;
 * a stale thread transparently falls back to a fresh one (same pattern as the
 * SDK's stale-session recovery).
 */
export async function runCodexProviderLoop(
  containerInput: ContainerInput,
  mcpServerPath: string,
  initialPrompt: string,
  initialPending: readonly IpcInputFile[] = [],
): Promise<void> {
  const codexCfg = containerInput.codex;
  if (!codexCfg?.command) {
    writeOutput({
      status: 'error',
      result: null,
      error: 'codex provider selected but no codex config supplied',
    });
    process.exit(1);
  }
  const agentCfg = containerInput.agentConfig;
  const senderIdentity = containerInput.senderIdentity;
  const sharedUserMemoryDir = senderIdentity?.identity_id
    ? process.env.CLAUDECLAW_SHARED_USER_MEMORY_DIR || '/workspace/user-memory'
    : undefined;
  // Проверка ссылок финала: разрешение хоста на этот прогон плюс свои замки.
  // Чтения чужого текста (почта, WhatsApp, документы) MCP-сервер отмечает
  // файлом-меткой этого прогона, а их ссылки дописывает в список чата в
  // каталоге группы (тред помнит прочитанное и в следующих ходах); метку или
  // список нельзя завести — проверки нет вовсе.
  const linkCheckGrant = linkCheckGateForInput(containerInput, process.env);
  const linkRun = createLinkCheckRun({
    enabled: linkCheckGrant.allowed,
    ipcDir: WORKSPACE_IPC,
    noteFile: path.join(WORKSPACE_GROUP, '.codex-link-fix-note'),
    foreignUrlsFile: foreignUrlsFilePath(WORKSPACE_GROUP),
    log,
  });
  const linkCheckGate: ReturnType<typeof linkCheckGateForInput> =
    linkCheckGrant.allowed && !linkRun.foreignReadMarker
      ? { allowed: false, reason: 'foreign-read-marker' }
      : linkCheckGrant;
  if (!linkCheckGate.allowed && containerInput.linkCheck) {
    log(`Link check off for this run: ${linkCheckGate.reason}`);
  }
  // Commands of the agent inherit it through buildCodexChildEnv.
  if (containerInput.localTurnId) {
    process.env.SKOOBI_LOCAL_TURN_ID = containerInput.localTurnId;
  } else {
    delete process.env.SKOOBI_LOCAL_TURN_ID;
  }
  const mcpEnv = {
    ...buildClaudeclawMcpEnv(containerInput, sharedUserMemoryDir),
    ...linkRun.mcpEnv,
  };
  // Every turn of this run, link fixes included, reads codexCfg (W23).
  if (codexSleepToolReplaced(mcpEnv)) codexCfg.disableSleepTool = true;
  const mcp = {
    serverPath: mcpServerPath,
    nodePath: process.execPath,
    env: mcpEnv,
  };
  // Write the MCP server config to $CODEX_HOME/config.toml so the
  // secret-bearing env (HELPER_SECRET on main) never appears in codex argv
  // (ps-visible to same-user processes). Falls back to secret-stripped argv
  // overrides when CODEX_HOME is unavailable.
  const mcpViaConfig = writeCodexConfigToml(process.env.CODEX_HOME, mcp);
  codexConfigWritten = mcpViaConfig;
  if (!mcpViaConfig) {
    log(
      'WARNING: CODEX_HOME unset — MCP config via argv (secrets stripped); memory/tools still work',
    );
  }
  // The thread identity leaves the chat's CLAUDE.md out, and a fresh thread
  // gets the runner's copy only when its prompt has no host copy (C25).
  const preambles = buildCodexPreambleSet({
    systemContext: assembleSystemContext(containerInput, false),
    cwd: WORKSPACE_GROUP,
    includeWorkspaceClaudeMd:
      containerInput.isMain || !isMultiSenderChatJid(containerInput.chatJid),
  });
  const disallowedTools = agentCfg?.disallowedTools ?? [];
  // The disabled-tool list changes per turn (a turn that carries foreign text
  // quarantines outbound tools; an image job drops the send_* tools), so it is
  // neither part of the thread-identity hash (it rotated the owner's thread on
  // and off 4 times in one week) nor of the preamble a new thread keeps for
  // good — there it would read «disabled for this chat» for days. The MCP
  // server does not register those tools at all; every turn that has a list
  // gets it as a note in front of its own prompt.
  const disabledToolsNote =
    disallowedTools.length > 0
      ? `<disabled_tools>\nThe following tools are disabled for this turn and must never be called: ${disallowedTools.join(', ')}.\n</disabled_tools>`
      : '';
  const withToolsNote = (text: string): string =>
    disabledToolsNote ? `${disabledToolsNote}\n\n${text}` : text;

  // Same memory dir the SDK path guarantees — memory_* tools expect it.
  fs.mkdirSync(path.join(WORKSPACE_GROUP, 'memory'), { recursive: true });

  const threadIdFile = path.join(WORKSPACE_GROUP, '.codex-thread-id');
  const threadMetaFile = path.join(WORKSPACE_GROUP, '.codex-thread-meta.json');
  // The chat's last tier rotation (W02): kept apart from the thread files,
  // which every rotation deletes.
  const tierRotationFile = path.join(WORKSPACE_GROUP, '.codex-tier-rotation.json');
  // A scheduled task runs on its own fresh thread and never touches the
  // chat's: its persona differs, so sharing the file rotated the live thread
  // twice per task run (the task dropped it, the next chat turn dropped the
  // task's) and the chat lost its conversation — 8 of 30 resets in a week.
  // A turn carrying forwarded/quoted foreign text also runs on a throw-away
  // thread: that text must not sit in the owner's fully privileged thread for
  // the turns that follow (the host still shows it in recent history, as
  // data).
  const ownChat = isOwnChatJid(containerInput.chatJid);
  const sharesChatThread =
    containerInput.isScheduledTask !== true &&
    containerInput.indirectOwnerContent !== true;
  // Finalize hold (C12): granted by the host per run. It relies on the host's
  // absorbedFollowUps handling (allowFollowUpSupersede) and resumes the
  // chat's own thread.
  const finalizeHoldAllowed =
    containerInput.finalizeHold === true &&
    containerInput.allowFollowUpSupersede === true &&
    sharesChatThread;
  let threadId: string | undefined;
  try {
    const raw = sharesChatThread
      ? fs.readFileSync(threadIdFile, 'utf-8').trim()
      : '';
    if (/^[0-9a-f][0-9a-f-]{8,}$/i.test(raw)) threadId = raw;
  } catch {
    /* no persisted thread — start fresh */
  }
  // The tier the current thread was created with (W02): from its meta for a
  // resumed thread, from its first turn for a thread this run started;
  // undefined — unknown. Kept in memory so a thread that is not the chat's
  // (a scheduled task's) reports it too.
  let threadCreationTier: 'priority' | null | undefined;
  const clearThreadId = () => {
    threadId = undefined;
    threadCreationTier = undefined;
    if (!sharesChatThread) return;
    for (const f of [threadIdFile, threadMetaFile]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  };
  // The chat's thread is dropped because codex could not resume it: the host
  // records it like a planned rotation. Both paths used to be silent, so the
  // loss of the owner's thread on 26.10 left no trace at all.
  const reportUnplannedThreadReset = (
    reason: 'stale' | 'resume-error',
    droppedThreadId: string,
  ): void => {
    if (!sharesChatThread) return;
    writeOutput({
      status: 'heartbeat',
      result: null,
      threadRotated: { reason, threadId: droppedThreadId },
    });
  };

  // Rotate the thread when the operating context changed since the thread's
  // first turn (the preamble is only ever sent on turn one), the thread
  // outlived its age cap, or its rollout grew past the byte cap — parity with
  // the Claude path, which re-reads its system context every run and rotates
  // oversized transcripts.
  const preambleHash = preambles.identityHash;
  if (threadId) {
    let threadMeta: CodexThreadMeta | null = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(threadMetaFile, 'utf-8'));
      if (parsed && typeof parsed.preambleHash === 'string') {
        threadMeta = parsed as CodexThreadMeta;
      }
    } catch {
      /* missing/corrupt meta → rotate below */
    }
    const rollout = codexRolloutStat(process.env.CODEX_HOME, threadId);
    // The tier rotation (W02) only with the owner's switch: the same tier
    // decision the first turn makes below, read once more here.
    let tierRotation: CodexTierRotationInput | undefined;
    if (codexCfg.tierRotate === true) {
      const decision = resolveCodexTurnServiceTier(
        codexCfg,
        codexCfg.serviceTier === 'priority'
          ? codexAccountUsedPercent(process.env.CODEX_HOME)
          : null,
      );
      tierRotation = {
        requested: decision.serviceTier ?? null,
        usedPercent: decision.usedPercent,
        ceiling: codexCfg.serviceTierMaxUsedPercent ?? 80,
        lastRotationAt: readCodexTierRotationAt(tierRotationFile),
        pendingMessages: initialPending.length > 0,
        ...(decision.droppedReason === 'no_quota_reading'
          ? { quotaUnknown: true }
          : {}),
      };
    }
    const rotate = shouldRotateCodexThread(
      threadMeta,
      preambleHash,
      Date.now(),
      rollout?.bytes,
      rollout?.mtimeMs,
      promptCarriesHostClaudeMd(initialPrompt)
        ? undefined
        : preambles.claudeMdCopyHash,
      tierRotation,
    ) ??
      (ownChat &&
      ownChatContextFull(
        codexThreadContextTokens(process.env.CODEX_HOME, threadId),
        rollout?.mtimeMs,
        Date.now(),
      )
        ? 'context-full'
        : null);
    // A tier rotation is marked on disk first (once a day per chat; the mark
    // outlives the thread files). Without the mark the next run could rotate
    // again, so then the thread is kept.
    const rotateNow =
      rotate === 'tier-changed' && tierRotation
        ? recordCodexTierRotation(tierRotationFile, {
            at: new Date().toISOString(),
            threadId,
            from: codexThreadCreationTier(threadMeta) ?? null,
            to: tierRotation.requested,
            usedPercent: tierRotation.usedPercent,
          })
          ? rotate
          : null
        : rotate;
    if (rotate && !rotateNow) {
      log(`Could not record the tier rotation of codex thread ${threadId}; keeping the thread`);
    }
    if (rotateNow) {
      log(
        `Rotating codex thread ${threadId} (${rotateNow}${rollout ? `, rollout ${rollout.bytes} bytes` : ''}${rotateNow === 'tier-changed' && tierRotation ? `, born ${codexThreadCreationTier(threadMeta) ?? 'default'}, asking ${tierRotation.requested ?? 'default'} at ${tierRotation.usedPercent ?? '?'}%` : ''}); starting fresh so the reserve picks up the current system context.`,
      );
      const rotatedThreadId = threadId;
      clearThreadId();
      // The host records it as an event: a rotation loses the thread's tool
      // state, and until now it showed up only in debug-level runner logs.
      writeOutput({
        status: 'heartbeat',
        result: null,
        threadRotated: {
          reason: rotateNow,
          threadId: rotatedThreadId,
          ...(rollout ? { rolloutBytes: rollout.bytes } : {}),
        },
      });
    } else {
      threadCreationTier = codexThreadCreationTier(threadMeta);
    }
  }

  const readThreadMeta = (): CodexThreadMeta | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(threadMetaFile, 'utf-8'));
      return parsed && typeof parsed.preambleHash === 'string'
        ? (parsed as CodexThreadMeta)
        : null;
    } catch {
      return null;
    }
  };
  // Standing context blocks this thread already holds (hash per block) and
  // the bytes it received since each copy (W29, STANDING_STUB_MAX_BYTES).
  const savedStanding =
    threadId && sharesChatThread
      ? standingStateFromMeta(readThreadMeta())
      : undefined;
  let standingSent: Record<string, string> | undefined = savedStanding?.blocks;
  let standingBytes: Record<string, number> = savedStanding?.bytes ?? {};
  const currentStanding = (): StandingState => ({
    blocks: { ...(standingSent ?? {}) },
    bytes: { ...standingBytes },
  });

  // Liveness heartbeats for the host watchdogs, mirroring the SDK path: emit a
  // frame every ≥60s while codex is provably alive — either a JSONL event or
  // rollout growth came recently OR an item is still in flight (a long silent
  // tool or xhigh reasoning block). A genuinely wedged codex (no events, no
  // open item) stops the pulse and is still bounded by the per-turn timeout —
  // or, with an idle stop configured, stopped by codex-exec itself first
  // (see codexHeartbeatAlive).
  let lastEventAt = Date.now();
  let lastFrameAt = 0;
  let itemsInFlight = 0;
  // Промежуточные реплики модели: разрешение на ход, счётчик попыток и
  // признак «уже что-то отправили» (см. onProgressMessage ниже).
  const progressAllowed =
    containerInput.emitProgressMessages === true &&
    containerInput.isScheduledTask !== true;
  let progressEmitted = false;
  let progressAttempt = 0;
  const hbTimer = setInterval(() => {
    log('still working (codex)...');
    const alive = codexHeartbeatAlive({
      now: Date.now(),
      lastEventAt,
      itemsInFlight,
      inactivityMs: codexCfg.inactivityTimeoutMs,
    });
    if (alive && Date.now() - lastFrameAt >= 60_000) {
      lastFrameAt = Date.now();
      writeOutput({ status: 'heartbeat', result: null });
    }
  }, 30_000);

  // A link correction the user never got is explained to this thread first.
  let prompt = linkRun.startUserTurn(initialPrompt, {
    id: threadId,
    sharesChatThread,
  });
  // Everything still unanswered, in full — what a FRESH thread must receive.
  // `prompt` may be only a continuation for a thread that already holds the
  // earlier messages (after a supersede restart).
  let freshPrompt = initialPrompt;
  let firstTurn = true;
  let supersedeRestarts = 0;
  // Attempts of the current user turn that were stopped for newer messages:
  // their tokens ride on the turn's next success/error frame.
  let supersededAttempts: CodexTurnResult[] = [];
  // Meaningful follow-ups replace a stale final with a normal continuation.
  // Keep their IPC files until the combined answer is accepted. In particular,
  // a close sentinel or a failed continuation must not discard the draft or
  // acknowledge input merely because a new Codex process was started.
  const deferredInputFiles = new Map<string, IpcInputFile>(
    initialPending.map((file) => [file.name, file]),
  );
  // Startup can race a freshly piped batch. It is retained like a deferred
  // correction, so give even an ordinary IPC input the durable marker which
  // the host requires before acknowledging/deleting its exact filename.
  if (initialPending.length > 0) {
    markFailedHoldInput(IPC_INPUT_DIR, initialPending, log);
  }
  const finalizedInputFiles = new Set<string>();
  let deferredAccounting: TurnAccounting | undefined;
  const pendingOutsideContinuation = (): IpcInputFile[] =>
    peekIpcInputFiles(IPC_INPUT_DIR).filter(
      (file) =>
        !deferredInputFiles.has(file.name) &&
        !finalizedInputFiles.has(file.name),
    );
  // The fresh thread this turn saved as soon as codex recorded its preamble
  // (see onThreadAnchored), and when it was saved.
  let anchoredThreadId: string | undefined;
  let anchoredCreatedAt: string | undefined;
  // The thread this attempt asked to resume (undefined = a fresh thread
  // that receives the preamble).
  let attemptThreadId: string | undefined;
  // The latest compaction codex reported in this run (W29): on which thread,
  // what the thread still holds after it, and whether the attempt's input was
  // already recorded then. Cleared before every turn on the thread, so it
  // only ever describes the turn that just ran.
  let lastCompaction:
    | { threadId: string; state: StandingState; inputRecorded: boolean }
    | undefined;
  // What a compaction of thread `id` left: unknown (another thread, or none
  // reported) counts as holding nothing, as before W29.
  const compactionOf = (
    id: string | undefined,
  ): { state: StandingState; inputRecorded: boolean } =>
    id && lastCompaction?.threadId === id
      ? {
          state: {
            blocks: { ...lastCompaction.state.blocks },
            bytes: { ...lastCompaction.state.bytes },
          },
          inputRecorded: lastCompaction.inputRecorded,
        }
      : { state: { blocks: {}, bytes: {} }, inputRecorded: true };
  // A compaction mid-turn: the thread now holds a summary plus the user
  // messages codex kept. Write what those still hold to disk at once, so a
  // turn killed before its end does not leave a meta that claims more.
  const markCompactedOnDisk = (
    retainedUserTexts: readonly string[],
    info?: { inputRecorded: boolean },
  ): void => {
    const running = attemptThreadId ?? anchoredThreadId;
    if (!running) {
      lastCompaction = undefined;
      return;
    }
    let state: StandingState = { blocks: {}, bytes: {} };
    try {
      state = standingStateAfterCompaction(retainedUserTexts, ownChat);
    } catch {
      /* unreadable: the thread counts as holding nothing, as before W29 */
    }
    lastCompaction = {
      threadId: running,
      state,
      inputRecorded: info?.inputRecorded !== false,
    };
    log(
      `Codex compacted thread ${running}${info?.inputRecorded === false ? ' before recording this turn\'s input' : ''}; standing blocks it still holds: ${Object.keys(state.blocks).filter((tag) => !isStandingMessage(tag)).join(', ') || 'none'}`,
    );
    if (!sharesChatThread) return;
    try {
      if (fs.readFileSync(threadIdFile, 'utf-8').trim() !== running) return;
    } catch {
      return;
    }
    const meta = readThreadMeta();
    if (!meta) return;
    try {
      writeFileAtomicSync(
        threadMetaFile,
        JSON.stringify({
          ...meta,
          standingBlocks: { ...state.blocks },
          standingBytes: { ...state.bytes },
        } satisfies CodexThreadMeta),
      );
    } catch {
      /* best-effort: the end of the turn writes it again */
    }
  };
  // Keep the chat thread's standing state, in memory and in its meta.
  const saveStanding = (next: StandingState): void => {
    if (JSON.stringify(next) === JSON.stringify(currentStanding())) return;
    standingSent = { ...next.blocks };
    standingBytes = { ...next.bytes };
    const meta = readThreadMeta();
    if (!meta) return;
    try {
      writeFileAtomicSync(
        threadMetaFile,
        JSON.stringify({
          ...meta,
          standingBlocks: { ...next.blocks },
          standingBytes: { ...next.bytes },
        } satisfies CodexThreadMeta),
      );
    } catch {
      /* best-effort: worst case the blocks are re-sent */
    }
  };
  // An extra turn on the chat's thread (link fix, finalize hold): its input
  // makes every copy older, and its compaction leaves what codex kept.
  const noteExtraTurn = (extra: CodexTurnResult | undefined): void => {
    if (!extra || !sharesChatThread || !threadId) return;
    if (extra.threadId !== threadId) return;
    saveStanding(
      standingStateAfterTurn({
        before: currentStanding(),
        inputBytes:
          extra.inputPersisted === true ? extra.inputBytes : undefined,
        compaction:
          extra.contextCompacted === true ? compactionOf(threadId) : undefined,
      }),
    );
  };
  // Start of the current USER turn — supersede restarts do not move it. The
  // link-correction turn may only use what is left of this turn's budget: the
  // host's global timer is not reset by heartbeats.
  let userTurnStartedAt = Date.now();
  // W31: the previous delivered-to-runner answer of this run, and whether
  // this turn answers only messages sent before it.
  let previousAnswer: { text: string; at: number } | undefined;
  let sentBeforePreviousAnswer = false;
  let silenceOffered = false;
  let finalizeContinuations = 0;
  let heldContinuationResult: CodexTurnResult | undefined;
  const continuationBudget = () => finalizeContinuationBudget({
    continuations: finalizeContinuations,
    turnStartedAt: userTurnStartedAt,
    turnDeadlineAt: userTurnStartedAt + (codexCfg.timeoutMs ?? DEFAULT_CODEX_TURN_TIMEOUT_MS),
    now: Date.now(),
  });
  // The held ready answer for the host (W03): plain text of the last held
  // final; nothing after an image turn (an image is never resent blindly).
  const heldDraftForHost = (): { draftText?: string } => {
    const held = heldContinuationResult;
    if (!held || held.imageArtifacts?.length || held.imageGenerationCompleted) return {};
    const text = held.text?.trim();
    return text && text.length <= FINALIZE_CONTINUATION_MAX_DRAFT_CHARS
      ? { draftText: text }
      : {};
  };
  const stopAtContinuationBudget = (
    result: CodexTurnResult,
    settings: RequestedCodexTurnSettings,
  ): void => {
    markFailedHoldInput(IPC_INPUT_DIR, [...deferredInputFiles.values()], log,
      deferredAccounting?.sideEffectTools ?? result.sideEffectTools ?? [],
      deferredResultDraft(result));
    writeOutput({ status: 'heartbeat', result: null, finalizeHoldCheckpoint: {
      reason: 'continuation_budget_exhausted', continuations: finalizeContinuations,
      pendingMessages: [...deferredInputFiles.values()].reduce((sum, file) => sum + countPipedMessages(file.text, 1), 0), readyDraftHeld: true,
      ...heldDraftForHost(),
    } });
    // This exact error is a durable handoff, not an instruction to replay a
    // successful external operation or publish the held draft.
    writeOutput(codexTurnErrorOutput({ ...result, ...deferredAccounting,
      status: 'error', text: null, interrupted: true,
      error: 'finalize_continuation_budget_exhausted',
      imageArtifacts: undefined, imageGenerationCompleted: undefined,
      imageGenerationCallIds: undefined,
    }, settings));
  };
  // A normal continuation may perform real work, so it has ordinary progress
  // and recovery. It is never a hidden auxiliary turn with a three-minute cap.
  const prepareDeferredContinuation = (
    hold: FinalizeHoldOutcome,
    result: CodexTurnResult,
    settings: RequestedCodexTurnSettings,
  ): boolean => {
    deferredAccounting = deferredAccounting
      ? combineTurnAccounting(deferredAccounting, result)
      : result;
    const newer = hold.failed.map((file) => {
      try {
        return readIpcInputFile(IPC_INPUT_DIR, file.name) ?? file;
      } catch {
        return {
          ...file,
          afterFailedHold: true,
          holdOriginalText: result.text ?? undefined,
        };
      }
    });
    for (const file of newer) deferredInputFiles.set(file.name, file);
    heldContinuationResult = result;
    if (!continuationBudget().allowed) {
      stopAtContinuationBudget(result, settings);
      return false;
    }
    if (runnerStopping || shouldClose()) {
      markFailedHoldInput(
        IPC_INPUT_DIR,
        [...deferredInputFiles.values()],
        log,
        deferredAccounting.sideEffectTools ?? [],
      );
      // The continuation once stopped right here and the ready answer never
      // reached the host. Hand it over before the error frame.
      writeOutput({ status: 'heartbeat', result: null, finalizeHoldCheckpoint: {
        reason: 'continuation_interrupted', continuations: finalizeContinuations,
        pendingMessages: [...deferredInputFiles.values()].reduce((sum, file) => sum + countPipedMessages(file.text, 1), 0), readyDraftHeld: true,
        ...heldDraftForHost(),
      } });
      writeOutput(
        codexTurnErrorOutput(
          {
            ...result,
            ...deferredAccounting,
            status: 'error',
            text: null,
            interrupted: true,
            error:
              'codex continuation interrupted; pending user messages remain on disk',
          },
          settings,
        ),
      );
      return false;
    }
    finalizeContinuations += 1;
    writeOutput({ status: 'heartbeat', result: null, finalizeHoldCheckpoint: {
      reason: 'correction_pending', continuations: finalizeContinuations,
      pendingMessages: [...deferredInputFiles.values()].reduce((sum, file) => sum + countPipedMessages(file.text, 1), 0), readyDraftHeld: true,
      ...heldDraftForHost(),
    } });
    const continuation = joinIpcInputWithHoldNote(newer);
    linkRun.addPrompt(newer.map((file) => file.text).join('\n'));
    prompt = linkRun.startUserTurn(continuation, {
      id: threadId,
      sharesChatThread,
    });
    freshPrompt = `${freshPrompt}\n\n${continuation}`;
    progressEmitted = false;
    progressAttempt = 0;
    return true;
  };
  try {
    while (true) {
      // Going down (the host stopped the run): never start another codex
      // that nobody would stop.
      if (runnerStopping) break;
      log(
        `Starting codex turn (thread: ${threadId || 'new'}, prompt: ${prompt.length} chars)...`,
      );
      lastEventAt = Date.now();
      itemsInFlight = 0;
      anchoredThreadId = undefined;
      anchoredCreatedAt = undefined;
      // Fast-tier ceiling: this group's own rollouts and the host's reading
      // across every CODEX_HOME (codexCfg.accountUsedPercent), the larger
      // one counts. Re-read every turn — the other chat burns the quota too.
      const tierDecision = resolveCodexTurnServiceTier(
        codexCfg,
        codexCfg.serviceTier === 'priority'
          ? codexAccountUsedPercent(process.env.CODEX_HOME)
          : null,
      );
      const serviceTier = tierDecision.serviceTier;
      if (tierDecision.droppedReason === 'no_quota_reading') {
        log(
          'No fresh reading of the Codex account limit (none in the last 6 h) — this turn runs at standard speed, not the fast tier (SKOOBI_CODEX_SERVICE_TIER_UNKNOWN_QUOTA=priority asks for Fast without a reading)',
        );
      } else if (tierDecision.droppedForQuota) {
        log(
          `Codex account limit at ${tierDecision.usedPercent}% (ceiling ${codexCfg.serviceTierMaxUsedPercent ?? 80}%) — this turn runs at standard speed, not the fast tier`,
        );
      }
      const requestedTurnSettings: RequestedCodexTurnSettings = {
        requestedModel: codexCfg.model,
        requestedServiceTier: serviceTier ?? null,
        ...(codexCfg.reasoningEffort
          ? { requestedReasoningEffort: codexCfg.reasoningEffort }
          : {}),
        fastTierDroppedForQuota: tierDecision.droppedForQuota,
        ...(tierDecision.droppedReason
          ? { fastTierDroppedReason: tierDecision.droppedReason }
          : {}),
        // A fresh thread is born with this turn's tier; a resumed one
        // reports the tier it was born with (W02: codex 0.166 ignored `-c
        // service_tier` on resume of threads born without Fast; whether one
        // born with Fast keeps it is not known yet).
        threadServiceTier: threadId ? threadCreationTier : (serviceTier ?? null),
      };
      if (finalizeContinuations > 0 && heldContinuationResult &&
          continuationBudget().timeoutMs < 1000) {
        stopAtContinuationBudget(heldContinuationResult, requestedTurnSettings);
        break;
      }
      const turnOptions = {
        config: {
          ...codexCfg,
          ...(ownChat ? { compactAfterTokens: OWN_CHAT_COMPACT_AFTER_TOKENS } : {}),
          ...(finalizeContinuations > 0 ? {
            timeoutMs: Math.max(1, continuationBudget().timeoutMs),
          } : {}),
          serviceTier,
          imagePaths: firstTurn ? codexCfg.imagePaths : undefined,
        },
        cwd: WORKSPACE_GROUP,
        prompt,
        mcp,
        mcpViaConfig,
        log,
        // A burst of messages gets one answer: see CodexTurnOptions.supersede.
        // Capped per user turn so a user who keeps typing still gets a reply.
        ...(containerInput.allowFollowUpSupersede === true &&
        sharesChatThread &&
        deferredInputFiles.size === 0 &&
        supersedeRestarts < MAX_SUPERSEDE_RESTARTS &&
        !codexThreadNearCompaction(process.env.CODEX_HOME, threadId)
          ? {
              supersede: {
                windowMs: SUPERSEDE_WINDOW_MS,
                pending: ipcInputPending,
              },
            }
          : {}),
        onActivity: () => {
          lastEventAt = Date.now();
        },
        onToolObservation: (toolObservation: CodexToolObservation) => {
          writeOutput({ status: 'heartbeat', result: null, toolObservation });
        },
        onInFlight: (count: number) => {
          itemsInFlight = count;
        },
        onProviderResponded: () => {
          lastEventAt = Date.now();
          lastFrameAt = Date.now();
          writeOutput({
            status: 'heartbeat',
            result: null,
            providerResponded: true,
          });
        },
        onContextCompacted: markCompactedOnDisk,
        onSideEffect: (tool: string) => {
          lastEventAt = Date.now();
          lastFrameAt = Date.now();
          writeOutput({
            status: 'heartbeat',
            result: null,
            sideEffected: true,
            sideEffectTools: [tool],
          });
        },
        onImageArtifact: (artifact: CodexImageArtifact) => {
          // Artifact frames are emitted immediately, before the terminal turn
          // result. The terminal frame repeats the accumulated artifacts as a
          // crash/reconnect fallback; the host deduplicates by callId+path.
          lastEventAt = Date.now();
          lastFrameAt = Date.now();
          writeOutput({
            status: 'heartbeat',
            result: null,
            imageArtifacts: [artifact],
          });
        },
        onImageGenerationCompletion: (callId: string) => {
          lastEventAt = Date.now();
          lastFrameAt = Date.now();
          writeOutput({
            status: 'heartbeat',
            result: null,
            imageGenerationCompleted: true,
            imageGenerationCallIds: [callId],
          });
        },
        onProgressMessage: (text: string) => {
          // Разрешение выдаёт хост на конкретный ход; плановым задачам не
          // выдаётся никогда — они отвечают в свой тред.
          if (!progressAllowed) return;
          // Повторная попытка того же хода (свежий тред после stale или
          // перезапуск по supersede) молчит, если на первой уже что-то ушло:
          // сам повтор при этом НЕ блокируется — надёжность важнее.
          if (
            interimProgressSuppressedOnRetry({
              progressEmitted,
              progressAttempt,
              supersedeRestarts,
            })
          ) {
            return;
          }
          progressEmitted = true;
          lastEventAt = Date.now();
          lastFrameAt = Date.now();
          writeOutput({
            status: 'heartbeat',
            result: null,
            progressText: text,
          });
        },
      };
      attemptThreadId = threadId;
      lastCompaction = undefined;
      // Policy updates reach resumed threads without discarding their goal,
      // tool state or scoped authorization. After a compaction the hashes
      // keep only what the compacted thread still holds, and a stub points
      // only to a copy fresh enough to survive the next one (W29).
      const contextualPrompt = withTaskContinuityPolicy(prompt);
      const contextualFreshPrompt = withTaskContinuityPolicy(freshPrompt);
      const standing = elideUnchangedStandingBlocks(
        contextualPrompt,
        threadId ? standingSent : undefined,
        standingBytes,
        STANDING_STUB_MAX_BYTES,
        (turnOptions.config.imagePaths?.length ?? 0) * CODEX_KEPT_IMAGE_BYTES,
        ownChat,
      );
      if (standing.prompt.length < contextualPrompt.length) {
        log(
          `Standing context unchanged in this thread; prompt ${contextualPrompt.length} → ${standing.prompt.length} chars`,
        );
      }
      const agedOut = threadId
        ? Object.keys(standing.blocks).filter(
            (tag) =>
              !isStandingMessage(tag) &&
              standingSent?.[tag] === standing.blocks[tag] &&
              !standing.elided.includes(tag),
          )
        : [];
      if (agedOut.length > 0) {
        log(
          `Standing context re-sent in full: its last copy may not survive a compaction (${agedOut.join(', ')})`,
        );
      }
      let freshStandingBlocks = standing.blocks;
      // What a fresh attempt of this turn starts with (both fresh attempts
      // below send `freshPrompt`): the runner's CLAUDE.md copy only when that
      // prompt has no host copy.
      const fresh = codexPreambleForFreshThread(preambles, contextualFreshPrompt);
      const freshThreadMeta = (createdAt: string): CodexThreadMeta => ({
        preambleHash,
        createdAt,
        standingBlocks: { ...freshStandingBlocks },
        ...(fresh.workspaceClaudeMdHash
          ? { workspaceClaudeMdHash: fresh.workspaceClaudeMdHash }
          : {}),
        // Saved before codex reports what it applied: the end of the turn
        // adds appliedServiceTier.
        ...codexThreadTierMeta({ fresh: true, requested: serviceTier }),
      });
      // Fresh attempts only: save the new thread the moment codex has
      // recorded the message with the preamble, not at the end of the turn.
      // A «стоп», a host kill or a crash in turn one used to lose it, and the
      // next message started over (26.08, 03.09). The end-of-turn logic below
      // stays authoritative; `threadId` is not touched here.
      const anchorFreshThread = (id: string): void => {
        if (!sharesChatThread) return;
        const createdAt = new Date().toISOString();
        const saved = persistCodexThread({
          idFile: threadIdFile,
          metaFile: threadMetaFile,
          threadId: id,
          meta: freshThreadMeta(createdAt),
          sharesChatThread,
        });
        if (!saved) return;
        anchoredThreadId = id;
        anchoredCreatedAt = createdAt;
        log(
          `Saved new codex thread ${id} as soon as codex recorded its preamble`,
        );
      };
      let result = await runCodexExecTurn({
        ...turnOptions,
        prompt: withToolsNote(threadId ? standing.prompt : contextualFreshPrompt),
        preamble: threadId ? undefined : fresh.preamble,
        threadId,
        ...(threadId ? {} : { onThreadAnchored: anchorFreshThread }),
      });
      if (!runnerStopping && shouldRetryCodexStaleThreadFresh(result)) {
        log(`Stale codex thread (${threadId}); retrying with a fresh thread.`);
        if (threadId) reportUnplannedThreadReset('stale', threadId);
        clearThreadId();
        itemsInFlight = 0;
        progressAttempt += 1;
        attemptThreadId = undefined;
        requestedTurnSettings.threadServiceTier = serviceTier ?? null;
        // A fresh thread holds nothing yet: send everything still unanswered.
        freshStandingBlocks = elideUnchangedStandingBlocks(
          contextualFreshPrompt,
          undefined,
          undefined,
          undefined,
          0,
          ownChat,
        ).blocks;
        const staleAttempt = result;
        result = withEarlierAttemptAccounting(
          await runCodexExecTurn({
            ...turnOptions,
            prompt: withToolsNote(contextualFreshPrompt),
            preamble: fresh.preamble,
            threadId: undefined,
            onThreadAnchored: anchorFreshThread,
          }),
          [staleAttempt],
        );
      } else if (
        result.status === 'error' &&
        result.interrupted === true &&
        threadId
      ) {
        // Timed out or stopped while working: the thread is fine and holds
        // everything done so far. Keep it so «продолжай» resumes the work.
        log(
          `Codex turn interrupted on thread ${threadId}; keeping the thread so the next message continues it.`,
        );
      } else if (result.status === 'error' && result.staleThread) {
        // The stale-thread classifier is intentionally broad. If this attempt
        // nevertheless completed a paid image generation (or another external
        // action), never replay the whole prompt on a fresh thread: that would
        // duplicate the side effect. Keep the current rollout id so a host
        // retry can resume its recorded history instead of starting blind.
        log(
          `Codex stale-thread error observed after a side effect; NOT retrying with a fresh thread.`,
        );
      } else if (
        threadId &&
        shouldClearThreadAfterResumeError(result, threadId)
      ) {
        // A resume failed for a reason our stale-thread regex didn't catch
        // (e.g. 'failed to load rollout'). Don't retry now (could duplicate a
        // side effect), but drop the thread id so the NEXT reserve run starts
        // fresh instead of failing forever on the same dead thread. A lost
        // login is not such a reason (isCodexServiceHiccup): 26.10 this
        // branch silently dropped the owner's week-long thread on a 401.
        // Nor is a lost link («workspace routing discovery failed / timed
        // out»): it has dropped a long thread three times that way.
        log(
          `Codex resume error not classified as stale; clearing thread id so the next run starts fresh: ${result.error?.slice(0, 160)}`,
        );
        reportUnplannedThreadReset('resume-error', threadId);
        clearThreadId();
      }
      if (!attemptThreadId && result.anchored === false) {
        log(
          result.status === 'success'
            ? `WARNING: codex finished a new thread (${result.threadId}) but its rollout never showed the preamble message — the rollout format may have changed; saving the thread at the end of the turn only.`
            : `New codex thread ${result.threadId || '(none)'} ended before codex recorded the preamble; not saving it.`,
        );
      }
      if (anchoredThreadId && shouldDropAnchoredFreshThread(result)) {
        // Saved early, then failed without doing anything: drop it again so
        // the next message starts fresh, as before early saving existed.
        let onDisk = '';
        try {
          onDisk = fs.readFileSync(threadIdFile, 'utf-8').trim();
        } catch {
          /* already gone */
        }
        if (onDisk === anchoredThreadId) {
          log(
            `New codex thread ${anchoredThreadId} failed before doing anything; dropping it: ${result.error?.slice(0, 160)}`,
          );
          for (const f of [threadIdFile, threadMetaFile]) {
            try {
              fs.unlinkSync(f);
            } catch {
              /* already gone */
            }
          }
        }
        anchoredThreadId = undefined;
        anchoredCreatedAt = undefined;
      }
      if (!result.superseded) firstTurn = false;
      // Only persist a thread id from a SUCCESSFUL turn. A failed resume
      // returns result.threadId = the SAME (stale) id it was given; without
      // the success guard the write-back below would resurrect the dead id
      // right after clearThreadId() just dropped it (line ~1482), leaving the
      // group's reserve poisoned forever — every future run resumes the dead
      // thread and hard-fails. Guarding on success also means a fresh thread's
      // id is only saved once codex actually completed a turn on it.
      //
      // An interrupted fresh thread (timeout, «стоп») is saved too: it got the
      // preamble and holds the partial work, and dropping it made every
      // «продолжай» start the same investigation from zero (22.09: three
      // 15-minute runs in a row). A failed resume of a stale id never reaches
      // here with a new id — the stale id equals attemptThreadId.
      const threadDecision = codexThreadPersistenceDecision(
        result,
        attemptThreadId,
        threadId,
      );
      if (threadDecision === 'mismatch') {
        // We asked codex to resume one thread and it answered on another:
        // that thread never received the preamble. Keep the requested one.
        log(
          `Codex answered on thread ${result.threadId} instead of resumed ${attemptThreadId}; not persisting it.`,
        );
      } else if (threadDecision === 'persist' && result.threadId) {
        threadId = result.threadId;
        // A thread new to this run: it holds what this input carried (or,
        // after a compaction, what codex kept of it) and nothing else.
        const next = standingStateAfterTurn({
          before: { blocks: {}, bytes: {} },
          sent: attemptThreadId
            ? standing
            : { blocks: freshStandingBlocks, elided: [] },
          inputBytes:
            result.inputPersisted === true ? result.inputBytes : undefined,
          compaction: result.contextCompacted
            ? compactionOf(threadId)
            : undefined,
        });
        standingSent = next.blocks;
        standingBytes = next.bytes;
        // Which CLAUDE.md copy the thread's preamble holds, and which tier
        // it was born with: the fresh attempt's, or whatever the resumed
        // thread was born with.
        const resumedMeta = attemptThreadId ? readThreadMeta() : null;
        const workspaceClaudeMdHash = attemptThreadId
          ? resumedMeta?.workspaceClaudeMdHash
          : fresh.workspaceClaudeMdHash;
        const tierMeta = attemptThreadId
          ? codexThreadTierMeta({ fresh: false, meta: resumedMeta })
          : codexThreadTierMeta({
              fresh: true,
              requested: serviceTier,
              applied: result.appliedServiceTier,
            });
        if (!attemptThreadId) {
          threadCreationTier = codexThreadCreationTier(tierMeta);
        }
        persistCodexThread({
          idFile: threadIdFile,
          metaFile: threadMetaFile,
          threadId,
          meta: {
            preambleHash,
            // Saved early (anchored): keep that birth time for the age cap.
            createdAt:
              anchoredThreadId === threadId && anchoredCreatedAt
                ? anchoredCreatedAt
                : new Date().toISOString(),
            standingBlocks: standingSent,
            standingBytes,
            ...(workspaceClaudeMdHash ? { workspaceClaudeMdHash } : {}),
            ...tierMeta,
          },
          sharesChatThread,
        });
      } else if (
        threadDecision === 'keep' &&
        sharesChatThread &&
        threadId &&
        result.threadId === threadId &&
        (result.inputPersisted === true || result.contextCompacted === true)
      ) {
        // Mark standing blocks sent only with the same input acknowledgement.
        // An interrupted task_started can precede the actual user message.
        // After a compaction — on ANY attempt, even a failed one — it holds
        // only what codex kept (plus this input, if codex compacted before
        // recording it): the rest goes in full next time.
        saveStanding(
          standingStateAfterTurn({
            before: currentStanding(),
            sent: standing,
            inputBytes:
              result.inputPersisted === true ? result.inputBytes : undefined,
            compaction: result.contextCompacted
              ? compactionOf(threadId)
              : undefined,
          }),
        );
      }

      if (result.superseded) {
        supersedeRestarts += 1;
        supersededAttempts.push(result);
        const newer = drainIpcInput();
        // W31: messages sent after the previous answer joined this turn.
        const followUpState = followUpStateAfterSupersede({
          newerCount: newer.length,
          sentBeforePreviousAnswer,
          silenceOffered,
          freshPrompt,
        });
        sentBeforePreviousAnswer = followUpState.sentBeforePreviousAnswer;
        silenceOffered = followUpState.silenceOffered;
        const nextInput = inputAfterSupersede({
          freshPrompt: followUpState.freshPrompt,
          newer,
          threadId,
          result,
        });
        freshPrompt = nextInput.freshPrompt;
        if (newer.length > 0) {
          linkRun.addPrompt(newer.join('\n'));
        }
        // A matching thread id does not prove its input was persisted. Keep
        // the full unanswered batch after a kill before input acknowledgement.
        const threadHoldsEarlier = nextInput.threadHeld;
        // Tell the host the coming answer covers these follow-ups, or it
        // would keep them pending and answer them a second time — and that
        // a restart happened at all: the runner's stderr is kept only for
        // failed runs, so the host records it as an event (check 09.10, Q2).
        writeOutput({
          status: 'heartbeat',
          result: null,
          ...(newer.length > 0 ? { absorbedFollowUps: newer.length } : {}),
          supersedeRestart: {
            restart: supersedeRestarts,
            newerMessages: newer.length,
            turnAgeMs: Date.now() - userTurnStartedAt,
            threadHeld: threadHoldsEarlier,
          },
        });
        // The held thread already saw the silence note: take it back.
        prompt =
          followUpState.silenceWithdrawn && nextInput.threadHeld
            ? `${FOLLOW_UP_SILENCE_WITHDRAWN_NOTE}\n${nextInput.prompt}`
            : nextInput.prompt;
        log(
          `Restarting the codex turn with ${newer.length} newer message(s) (restart ${supersedeRestarts}/${MAX_SUPERSEDE_RESTARTS})`,
        );
        continue;
      }
      result = withEarlierAttemptAccounting(result, supersededAttempts);
      supersededAttempts = [];

      if (result.status === 'error') {
        log(
          `Codex turn failed${result.stopKind ? ` (stopped: ${result.stopKind})` : ''}: ${result.error}`,
        );
        const failedResult = deferredAccounting
          ? { ...result, ...combineTurnAccounting(deferredAccounting, result) }
          : result;
        if (finalizeContinuations > 0 && continuationBudget().timeoutMs < 1000) {
          stopAtContinuationBudget(failedResult, requestedTurnSettings);
          break;
        }
        markFailedHoldInput(
          IPC_INPUT_DIR,
          [...deferredInputFiles.values()],
          log,
          failedResult.sideEffectTools ?? [],
        );
        writeOutput(codexTurnErrorOutput(failedResult, requestedTurnSettings));
        break; // host error path (roll back / retry / notify) takes over
      }
      supersedeRestarts = 0;
      // The extra turns below share what is left of this user turn's budget:
      // the host's global timer is not reset by heartbeats.
      const turnDeadlineAt =
        userTurnStartedAt +
        (codexCfg.timeoutMs ?? DEFAULT_CODEX_TURN_TIMEOUT_MS);

      // Short messages that came in while this turn ran, past the supersede
      // window, are folded into ONE answer before it leaves (C12). Before the
      // link check, so that checks the answer that really goes out.
      let hold: FinalizeHoldOutcome | undefined;
      if (finalizeHoldAllowed && !runnerStopping) {
        const holdThreadId = threadId;
        const holdThreadOk =
          Boolean(holdThreadId) && result.threadId === holdThreadId;
        // This turn's own compaction is already counted above.
        lastCompaction = undefined;
        try {
          hold = await runFinalizeHold(
            {
              result,
              threadId: holdThreadId,
              threadOk: holdThreadOk,
              contextFill: holdThreadOk
                ? codexThreadContextFill(process.env.CODEX_HOME, holdThreadId)
                : null,
              turnStartedAt: userTurnStartedAt,
              turnDeadlineAt,
            },
            {
              peekPending: pendingOutsideContinuation,
              takePending: (files) => takeIpcInputFiles(IPC_INPUT_DIR, files),
              markFailed: (files, observedTools, originalText) =>
                markFailedHoldInput(
                  IPC_INPUT_DIR,
                  files,
                  log,
                  observedTools,
                  deferredResultDraft({
                    ...result,
                    text: originalText ?? result.text,
                  }),
                ),
              log,
            },
          );
        } catch (err) {
          log(
            `Finalize handoff failed; checking pending input before sending: ${err instanceof Error ? err.message : String(err)}`,
          );
          const pending = pendingOutsideContinuation();
          hold =
            pending.length > 0
              ? deferFinalizeHold(
                  deferredResultDraft(result),
                  pending,
                  result.sideEffectTools ?? [],
                  (files, tools, draft) =>
                    markFailedHoldInput(
                      IPC_INPUT_DIR,
                      files,
                      log,
                      tools,
                      draft,
                    ),
                  Date.now() - userTurnStartedAt,
                )
              : undefined;
        }
        if (hold) {
          // The user's own links in those messages are never probed.
          if (hold.seen.length > 0) {
            linkRun.addPrompt(hold.seen.map((file) => file.text).join('\n'));
          }
          // The coming answer covers these follow-ups (only a ping or an
          // accepted hold): the host moves its cursor over exactly them.
          if (hold.absorbed > 0 || hold.report) {
            writeOutput({
              status: 'heartbeat',
              result: null,
              ...(hold.absorbed > 0
                ? { absorbedFollowUps: hold.absorbed }
                : {}),
              ...(hold.report ? { finalizeHold: hold.report } : {}),
            });
          }
          noteExtraTurn(hold.holdResult);
        }
      }
      if (hold?.deferred) {
        if (!prepareDeferredContinuation(hold, result, requestedTurnSettings))
          break;
        continue;
      }
      const holdResult = hold?.holdResult;
      const answer = answerAfterFinalizeHold(result, hold);
      const answerText = answer.text;

      // Links of the final answer are checked before it leaves: a dead one
      // gets ONE correction turn on this same thread, or a visible mark.
      // Nothing here may turn a successful answer into an error.
      let finalText = answerText;
      let linkSummary: LinkCheckSummary | undefined;
      let fix: CodexTurnResult | undefined;
      if (
        linkCheckGate.allowed &&
        answerText &&
        answer.imageArtifacts.length === 0 &&
        !answer.imageGenerationCompleted
      ) {
        try {
          // The answer already went out through a tool: a rewritten final
          // could contradict what the user has read — mark only.
          const sentMidTurn = answer.sideEffectTools.some(
            (tool) => tool === 'send_message' || tool === 'send_voice_message' || tool === 'send_voice_audio',
          );
          const fixThreadId = threadId;
          const threadOk =
            Boolean(fixThreadId) && result.threadId === fixThreadId;
          const fill = threadOk
            ? codexThreadContextFill(process.env.CODEX_HOME, fixThreadId)
            : null;
          const outcome = await applyLinkCheck<CodexTurnResult>({
            text: answerText,
            // Every prompt of this run, not only this turn's message.
            promptText: linkRun.promptLinks(),
            mode: linkCheckGate.mode,
            foreignContentReads: linkRun.foreignContentReads,
            foreignUrls: linkRun.foreignUrls,
            fixBlockedReason: sentMidTurn
              ? 'sent-mid-turn'
              : answer.linkFixBlockedReason
                ? answer.linkFixBlockedReason
                : !threadOk
                  ? 'thread'
                  : (fill ?? 0) >= FIX_MAX_CONTEXT_FILL
                    ? 'context-fill'
                    : undefined,
            turnDeadlineAt,
            deps: defaultProbeDeps(),
            log,
            runCorrection: (fixPrompt, timeoutMs) => {
              log(
                `Link check: one correction turn on thread ${fixThreadId} (timeout ${timeoutMs}ms)`,
              );
              // No supersede and no interim messages: a follow-up waits for
              // the next turn, and «⏳» must not carry link-check chatter.
              lastCompaction = undefined;
              return runCodexExecTurn({
                ...turnOptions,
                supersede: undefined,
                onProgressMessage: undefined,
                config: {
                  ...turnOptions.config,
                  timeoutMs,
                  imagePaths: undefined,
                  ...(linkCheckGate.fixReasoningEffort
                    ? { reasoningEffort: linkCheckGate.fixReasoningEffort }
                    : {}),
                },
                prompt: withToolsNote(fixPrompt),
                preamble: undefined,
                threadId: fixThreadId,
              });
            },
          });
          finalText = outcome.text;
          fix = outcome.correctionResult;
          if (outcome.summary.found > 0) {
            linkSummary = outcome.summary;
            log(describeLinkCheckSummary(outcome.summary));
          }
          // A rejected or failed correction stays in the thread as if the
          // user had read it: the next turn of this thread is told otherwise.
          linkRun.afterCheck(outcome.summary, {
            sharesChatThread,
            fixThreadId,
            threadId,
          });
          // The correction is one more message on the thread: every copy is
          // now older, and if it compacted the thread, standing context it no
          // longer holds verbatim must be sent in full again.
          noteExtraTurn(fix);
        } catch (err) {
          log(
            `Link check failed; sending the answer unchanged: ${err instanceof Error ? err.message : String(err)}`,
          );
          finalText = answerText;
          linkSummary = undefined;
        }
      }

      // Link checking can itself take time. Recheck immediately before routing
      // so a correction arriving during that check cannot receive a stale final.
      if (finalizeHoldAllowed && pendingOutsideContinuation().length > 0) {
        const checkedResult: CodexTurnResult = {
          ...result,
          ...combineTurnAccounting(result, fix),
          text: finalText,
        };
        const lateHold = await runFinalizeHold(
          {
            result: checkedResult,
            threadId,
            threadOk: true,
            contextFill: null,
            turnStartedAt: userTurnStartedAt,
            turnDeadlineAt,
          },
          {
            peekPending: pendingOutsideContinuation,
            takePending: (files) => takeIpcInputFiles(IPC_INPUT_DIR, files),
            markFailed: (files, tools, draft) =>
              markFailedHoldInput(
                IPC_INPUT_DIR,
                files,
                log,
                tools,
                deferredResultDraft({
                  ...checkedResult,
                  text: draft ?? checkedResult.text,
                }),
              ),
            log,
          },
        );
        if (lateHold.report || lateHold.absorbed > 0) {
          writeOutput({
            status: 'heartbeat',
            result: null,
            ...(lateHold.report ? { finalizeHold: lateHold.report } : {}),
            ...(lateHold.absorbed > 0
              ? { absorbedFollowUps: lateHold.absorbed }
              : {}),
          });
        }
        if (lateHold.deferred) {
          if (
            !prepareDeferredContinuation(
              lateHold,
              checkedResult,
              requestedTurnSettings,
            )
          )
            break;
          continue;
        }
      }

      // The hold turn counts as part of this turn; the link fix on top.
      const latestPart = combineTurnAccounting(result, holdResult);
      const turnPart = deferredAccounting
        ? combineTurnAccounting(deferredAccounting, latestPart)
        : latestPart;
      const accounting = mergeTurnAccounting(turnPart, fix);
      const codexTurn = codexTurnTelemetry(
        turnPart,
        fix,
        requestedTurnSettings,
      );
      log(
        `codex turn settings: tier=${codexTurn?.serviceTier ?? 'unknown'} (asked ${requestedTurnSettings.requestedServiceTier ?? 'default'}${codexFastTierDropNote(requestedTurnSettings)}), effort=${codexTurn?.reasoningEffort ?? 'unknown'}, used=${codexTurn?.accountUsedPercent ?? '?'}%, requests=${codexTurn?.modelRequests ?? 0}, usage=${codexTurn?.usageSource ?? 'none'}`,
      );
      if (deferredInputFiles.size > 0) {
        writeOutput({
          status: 'heartbeat',
          result: null,
          absorbedFollowUps: deferredInputFiles.size,
        });
      }
      const answerFlags = followUpAnswerFlags({
        finalText,
        silenceOffered,
        sentBeforePreviousAnswer,
        previousAnswer,
        now: Date.now(),
      });
      if (answerFlags.silentFollowUp) {
        log('Catch-up turn stayed silent: the answer already sent covers it');
      } else if (answerFlags.repeatsPreviousAnswer) {
        log('Catch-up turn repeated the previous answer word for word; flagged for the host');
      }
      writeOutput({
        status: 'success',
        result: finalText,
        ...answerFlags,
        usage: accounting.usage,
        // Requests to the model this turn (token_count events), as the
        // Claude path counts its messages; 1 when the rollout was not seen.
        turns: codexTurn?.modelRequests || 1,
        // Exactly the turn's own fields unless a hold turn ran too.
        ...(holdResult
          ? {
              imageArtifacts:
                answer.imageArtifacts.length > 0
                  ? answer.imageArtifacts
                  : undefined,
              imageGenerationCompleted:
                answer.imageGenerationCompleted || undefined,
              imageGenerationCallIds:
                answer.imageGenerationCallIds.length > 0
                  ? answer.imageGenerationCallIds
                  : undefined,
            }
          : {
              imageArtifacts: result.imageArtifacts,
              imageGenerationCompleted: result.imageGenerationCompleted,
              imageGenerationCallIds: result.imageGenerationCallIds,
            }),
        sideEffected: accounting.sideEffected,
        sideEffectTools: accounting.sideEffectTools,
        ...(codexTurn ? { codexTurn } : {}),
        ...(linkSummary ? { linkCheck: linkSummary } : {}),
        ...(deferredInputFiles.size > 0
          ? { finalizedInputFiles: [...deferredInputFiles.keys()] }
          : {}),
      });
      // Output framing is not a delivery receipt. The host retires these only
      // after successful routing; until then leave their recovery drafts on
      // disk and keep this runner from consuming them for a second time.
      for (const name of deferredInputFiles.keys())
        finalizedInputFiles.add(name);
      deferredInputFiles.clear();
      deferredAccounting = undefined;

      // When the answer left the runner: IPC files older than this came in
      // while the turn still ran (the host delivers a second or two later,
      // so a file from that gap counts as «after» — the safe direction).
      const turnAnsweredAt = Date.now();
      const visibleAnswer = userVisibleAnswerText(finalText);
      if (visibleAnswer) previousAnswer = { text: visibleAnswer, at: turnAnsweredAt };

      // A failed finalize hold left its messages in ipc/input, marked: the
      // first poll drains them as the next turn, or, on `_close`, the next
      // run's initial drain does. The host was not told they are covered, so
      // they are neither lost nor answered twice.
      log('Codex turn done, waiting for next IPC message...');
      const nextMessage = await waitForIpcMessage(
        turnAnsweredAt,
        finalizedInputFiles,
      );
      if (nextMessage === null) {
        log('Close sentinel received, exiting');
        break;
      }
      log(
        `Got new message (${nextMessage.length} chars), starting new codex turn`,
      );
      // Sent before the previous answer reached the user: say so, or the
      // model answers them as a fresh question and repeats the answer.
      const continuationNote = followUpContinuationNote({
        arrivedDuringTurn: lastIpcDrainArrivedDuringTurn,
        messageCount: countPipedMessages(nextMessage, lastIpcDrainCount),
        afterFailedHold: lastIpcDrainAfterFailedHold,
        holdDoneTools: lastIpcDrainHoldDoneTools,
        holdOriginalText: lastIpcDrainHoldOriginalText,
      });
      if (continuationNote) {
        log(
          `Follow-up turn: ${lastIpcDrainArrivedDuringTurn} of ${lastIpcDrainCount} piped file(s) arrived before the previous answer; continuation note added`,
        );
      }
      // W31: every message of this turn was sent before the previous answer
      // left (none is a reaction to it): silence may be offered, a verbatim
      // repeat is flagged.
      sentBeforePreviousAnswer =
        lastIpcDrainCount > 0 &&
        lastIpcDrainArrivedDuringTurn >= lastIpcDrainCount &&
        !lastIpcDrainAfterFailedHold;
      silenceOffered =
        containerInput.allowFollowUpSilence === true &&
        sentBeforePreviousAnswer &&
        Boolean(continuationNote);
      const turnNote = silenceOffered
        ? `${continuationNote}\n${FOLLOW_UP_SILENCE_NOTE}`
        : continuationNote;
      const turnText = turnNote
        ? `${turnNote}\n\n${nextMessage}`
        : nextMessage;
      prompt = linkRun.startUserTurn(turnText, {
        id: threadId,
        sharesChatThread,
      });
      freshPrompt = turnText;
      userTurnStartedAt = Date.now();
      finalizeContinuations = 0;
      heldContinuationResult = undefined;
      // A new user turn: its «⏳» budget is its own (the flag used to live
      // for the whole run, so one stale-thread retry silenced every later
      // turn's interim notes).
      progressEmitted = false;
      progressAttempt = 0;
      // Keep the host's list of piped batches in step: these files start a
      // turn of their own, they are not folded into an earlier one.
      if (lastIpcDrainCount > 0) {
        writeOutput({
          status: 'heartbeat',
          result: null,
          consumedFollowUps: lastIpcDrainCount,
        });
      }
    }
  } finally {
    clearInterval(hbTimer);
    linkRun.close();
    removeCodexConfigToml(process.env.CODEX_HOME);
  }
}

async function main(): Promise<void> {
  let containerInput: ContainerInput;

  try {
    const stdinData = await readStdin();
    containerInput = JSON.parse(stdinData);
    try {
      fs.unlinkSync('/tmp/input.json');
    } catch {
      /* may not exist */
    }
    adoptInstanceProfile(containerInput.instanceProfile);
    log(`Received input for group: ${containerInput.groupFolder}`);
  } catch (err) {
    writeOutput({
      status: 'error',
      result: null,
      error: `Failed to parse input: ${err instanceof Error ? err.message : String(err)}`,
    });
    process.exit(1);
  }

  // Forward only an explicit allow-list of env vars to the SDK's guest CLI
  // subprocess (see buildSdkEnv). Spreading the runner's full process.env here
  // leaked host secrets (Anthropic credential, HELPER_SECRET, TELEGRAM_BOT_TOKEN,
  // OPENAI_API_KEY, ...) into the untrusted guest's Bash/tool runtime, since the
  // SDK passes options.env verbatim to that subprocess. HELPER_SECRET/HELPER_PORT
  // are intentionally excluded and instead supplied to the IPC MCP server through
  // its own mcpServers.claudeclaw.env block below.
  const sdkEnv: Record<string, string | undefined> = buildSdkEnv(process.env);

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerPath = path.join(__dirname, 'ipc-mcp-stdio.js');

  let sessionId = containerInput.sessionId;
  fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });

  // Clean up stale _close sentinel from previous container runs
  try {
    fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
  } catch {
    /* ignore */
  }

  // Build initial prompt (drain any pending IPC messages too)
  let prompt = containerInput.prompt;
  if (containerInput.isScheduledTask) {
    prompt = `[SCHEDULED TASK - The following message was sent automatically and is not coming directly from the user or group.]\n\n${prompt}`;
    if (!containerInput.memoryReadCapability) {
      prompt = `[Host memory availability: this task has no bound structured project-memory scope. This does not block tasks that do not require it. Do not repeatedly call memory_state_read or mutate memory. If the work requires project state, report the missing prerequisite; an owner direct-chat update_task with memory_project_key can bind it. Never infer permission from task text or bypass the host via raw files.]\n\n${prompt}`;
    }
  }
  const pending =
    containerInput.provider === 'codex_cli'
      ? peekIpcInputFiles(IPC_INPUT_DIR)
      : drainIpcInputDetailed();
  if (pending.length > 0) {
    log(`Draining ${pending.length} pending IPC messages into initial prompt`);
    // A finalize hold of the previous run failed on some of them and a
    // `_close` ended it: this thread was told its answer is not sent yet.
    if (pending.some((file) => file.afterFailedHold === true)) {
      log('Some of them were left by a failed finalize hold; note added');
    }
    prompt += '\n' + joinIpcInputWithHoldNote(pending);
    // The first answer covers these too: without saying so, the host kept
    // them as unanswered follow-ups and re-sent them after the run.
    if (containerInput.provider !== 'codex_cli') {
      writeOutput({
        status: 'heartbeat',
        result: null,
        absorbedFollowUps: pending.length,
      });
    }
  }

  // Provider fork: the codex reserve path runs the same workspace/tools via
  // the Codex CLI instead of the Claude Agent SDK.
  if (containerInput.provider === 'codex_cli') {
    // The host stops a run («стоп», its own timers) with SIGTERM to the
    // runner's process group. codex sits in a group of its own and used to
    // outlive the runner: the next run resumed a thread the orphan was still
    // writing to. Pass the stop on, then exit.
    const onStopSignal = (signal: NodeJS.Signals): void => {
      log(`Received ${signal}; stopping codex before exiting`);
      stopCodexThenExit(signal === 'SIGINT' ? 130 : 143);
    };
    process.on('SIGTERM', onStopSignal);
    process.on('SIGINT', onStopSignal);
    try {
      await runCodexProviderLoop(
        containerInput,
        mcpServerPath,
        prompt,
        pending,
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      log(`Codex provider loop error: ${errorMessage}`);
      writeOutput({
        status: 'error',
        result: null,
        error: errorMessage,
      });
      process.exit(1);
    }
    return;
  }

  // Query loop: run query → wait for IPC message → run new query → repeat
  let resumeAt: string | undefined;
  try {
    while (true) {
      log(
        `Starting query (session: ${sessionId || 'new'}, resumeAt: ${resumeAt || 'latest'})...`,
      );

      // Wrap runQuery in a per-iteration try/catch so we can recover from
      // a stale session_id transparently. The Claude Code SDK *throws*
      // (not just emits a result message) when we pass `resume: <uuid>`
      // and the on-disk transcript is gone — so the in-stream check
      // inside runQuery never fires for that path. We must catch the
      // thrown Error here and retry once with sessionId=undefined.
      let queryResult;
      try {
        queryResult = await runQuery(
          prompt,
          sessionId,
          mcpServerPath,
          containerInput,
          sdkEnv,
          resumeAt,
        );
      } catch (queryErr) {
        const queryMsg =
          queryErr instanceof Error ? queryErr.message : String(queryErr);
        if (
          /No conversation found with session ID/i.test(queryMsg) &&
          sessionId !== undefined
        ) {
          log(
            `Stale session detected via thrown error (sessionId=${sessionId}); retrying with fresh session.`,
          );
          sessionId = undefined;
          resumeAt = undefined;
          continue;
        }
        throw queryErr; // unrelated error — let the outer catch handle it
      }

      // Same fallback for the in-stream code path (we keep both — Claude
      // Code SDK could in principle return the error as a result message
      // instead of throwing).
      if (queryResult.staleSession) {
        log(
          `Stale session detected via stream (sessionId=${sessionId}); retrying with fresh session.`,
        );
        sessionId = undefined;
        resumeAt = undefined;
        continue;
      }

      if (queryResult.newSessionId) {
        sessionId = queryResult.newSessionId;
      }
      if (queryResult.lastAssistantUuid) {
        resumeAt = queryResult.lastAssistantUuid;
      }

      // If _close was consumed during the query, exit immediately.
      // Don't emit a session-update marker (it would reset the host's
      // idle timer and cause a 30-min delay before the next _close).
      if (queryResult.closedDuringQuery) {
        log('Close sentinel consumed during query, exiting');
        break;
      }

      // Finding #13: runQuery already emitted a status:'error' frame for an SDK
      // error result (cost-cap / turn-cap / non-stale error_during_execution).
      // Do NOT follow it with a status:'success' session-update + idle-wait —
      // exit the loop so the host's error path (roll back + retry) is in control.
      // The error frame carried newSessionId, so session continuity is preserved.
      if (queryResult.errorResult) {
        log('Query ended with an error result; exiting query loop.');
        break;
      }

      // Emit session update so host can track it (include usage from this query)
      writeOutput({
        status: 'success',
        result: null,
        newSessionId: sessionId,
        usage: queryResult.usage,
        turns: queryResult.turns,
      });

      log('Query ended, waiting for next IPC message...');

      // Wait for the next message or _close sentinel
      const nextMessage = await waitForIpcMessage();
      if (nextMessage === null) {
        log('Close sentinel received, exiting');
        break;
      }

      log(`Got new message (${nextMessage.length} chars), starting new query`);
      prompt = nextMessage;
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log(`Agent error: ${errorMessage}`);
    writeOutput({
      status: 'error',
      result: null,
      newSessionId: sessionId,
      error: errorMessage,
    });
    process.exit(1);
  }
}

// Only run the agent loop when executed as the entry script. Guarding this lets
// unit tests import buildSdkEnv (and other helpers) without spawning main()'s
// stdin/query loop.
const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main();
}
