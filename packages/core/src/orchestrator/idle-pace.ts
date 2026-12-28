/**
 * How long the host's polling loops sleep between two looks.
 *
 * The loops look for new messages and agent requests every second or two, and
 * each look costs a few hundred system calls. On a phone that alone kept the
 * processor busy at night. When the chat on this device is the only channel,
 * every reason to look (a new message, a run of the agent) starts inside this
 * process, so the loops may sleep long and be woken at once. Other setups never
 * call enable() and keep their fixed intervals.
 */
export const IDLE_POLL_INTERVAL_MS = 30_000;
/** Late files and retries of a finished run are still picked up quickly. */
export const IDLE_AFTER_MS = 60_000;

export class IdlePace {
  private enabled = false;
  private runs = 0;
  private lastActivityAt = 0;
  private readonly sleepers = new Set<() => void>();

  enable(): void {
    this.enabled = true;
    this.noteActivity();
  }

  /** Something happened that a loop has to look at now. */
  noteActivity(): void {
    this.lastActivityAt = Date.now();
    const sleepers = [...this.sleepers];
    this.sleepers.clear();
    for (const wake of sleepers) wake();
  }

  runStarted(): void {
    this.runs += 1;
    this.noteActivity();
  }

  runEnded(): void {
    this.runs -= 1;
    this.noteActivity();
  }

  /** Sleeps `intervalMs`, or longer while nothing goes on. */
  sleep(intervalMs: number): Promise<void> {
    const idle =
      this.enabled &&
      this.runs === 0 &&
      Date.now() - this.lastActivityAt >= IDLE_AFTER_MS;
    return new Promise((resolve) => {
      if (!idle) {
        setTimeout(resolve, intervalMs);
        return;
      }
      const wake = (): void => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, Math.max(intervalMs, IDLE_POLL_INTERVAL_MS));
      this.sleepers.add(wake);
    });
  }
}

export const idlePace = new IdlePace();
