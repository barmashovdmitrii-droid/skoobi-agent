import { describe, expect, it } from 'vitest';
import { ownChatContextMessages } from './message-loop.js';

/** Questions (even ids) and answers (odd ids), oldest first. */
const chat = (count: number, questionChars: number, answerChars: number) =>
  Array.from({ length: count }, (_, id) => ({
    id,
    is_from_me: id % 2 === 1,
    content: 'x'.repeat(id % 2 === 1 ? answerChars : questionChars),
  }));
const ids = (messages: Array<{ id: number }>) => messages.map((m) => m.id);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);

describe('ownChatContextMessages', () => {
  it('offers a short chat whole', () => {
    expect(ids(ownChatContextMessages(chat(30, 50, 300)))).toEqual(range(0, 30));
  });

  it('adds only the owner’s older messages before the newest 40', () => {
    const kept = ids(ownChatContextMessages(chat(200, 50, 300)));
    expect(kept.slice(-40)).toEqual(range(160, 200));
    expect(kept.slice(0, -40)).toEqual(range(0, 80).map((i) => i * 2));
  });

  it('takes fewer long messages, but always the newest 4', () => {
    expect(ids(ownChatContextMessages(chat(100, 4_000, 4_000)))).toEqual(
      range(92, 100),
    );
    expect(ids(ownChatContextMessages(chat(100, 90_000, 90_000)))).toEqual(
      range(96, 100),
    );
  });

  it('bounds the older messages by count and by size', () => {
    expect(ownChatContextMessages(chat(400, 10, 10))).toHaveLength(140);
    expect(ownChatContextMessages(chat(400, 400, 10))).toHaveLength(60);
  });
});
