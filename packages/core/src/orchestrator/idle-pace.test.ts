import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDLE_AFTER_MS, IDLE_POLL_INTERVAL_MS, IdlePace } from './idle-pace.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Resolves to how long the sleep really took. */
function timed(pace: IdlePace): Promise<number> {
  const startedAt = Date.now();
  return pace.sleep(1_000).then(() => Date.now() - startedAt);
}

async function idle(): Promise<IdlePace> {
  const pace = new IdlePace();
  pace.enable();
  await vi.advanceTimersByTimeAsync(IDLE_AFTER_MS);
  return pace;
}

describe('IdlePace', () => {
  it('keeps the interval unless enabled', async () => {
    const pace = new IdlePace();
    await vi.advanceTimersByTimeAsync(IDLE_AFTER_MS);
    const sleep = timed(pace);
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS);
    expect(await sleep).toBe(1_000);
  });

  it('sleeps long only after a quiet minute', async () => {
    const pace = new IdlePace();
    pace.enable();
    const early = timed(pace);
    await vi.advanceTimersByTimeAsync(IDLE_AFTER_MS);
    expect(await early).toBe(1_000);
    const late = timed(pace);
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS);
    expect(await late).toBe(IDLE_POLL_INTERVAL_MS);
  });

  it('wakes every sleeper at once on activity', async () => {
    const pace = await idle();
    const sleeps = [timed(pace), timed(pace)];
    await vi.advanceTimersByTimeAsync(5_000);
    pace.noteActivity();
    expect(await Promise.all(sleeps)).toEqual([5_000, 5_000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the interval through a long run and a minute after it', async () => {
    const pace = await idle();
    pace.runStarted();
    await vi.advanceTimersByTimeAsync(10 * IDLE_AFTER_MS);
    const during = timed(pace);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await during).toBe(1_000);
    pace.runEnded();
    const after = timed(pace);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await after).toBe(1_000);
  });
});
