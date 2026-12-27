import { describe, expect, it } from 'vitest';

import { ChatTurnNotes, chatTurnError } from './chat-turns.js';

const JID = 'tg:local:1';

describe('chat turn outcome', () => {
  it.each([
    ['401 Unauthorized', 'auth'],
    ['You have hit your usage limit', 'limit'],
    ['stream disconnected before completion: error sending request', 'network'],
    ['Codex turn timed out after 1800s', 'timeout'],
    ['Selected model is at capacity', 'overloaded'],
    ['something else', 'internal'],
  ])('names the cause of «%s»', (error, code) => {
    expect(chatTurnError(error)).toBe(code);
  });

  it('is done when the engine consumed the question without a failure', () => {
    expect(new ChatTurnNotes().end(JID, { consumed: true })).toEqual({ state: 'done' });
  });

  it('waits while the engine still holds the question', () => {
    const notes = new ChatTurnNotes();
    notes.failure(JID, 'auth');
    expect(notes.end(JID, { consumed: false })).toEqual({ state: 'waiting', error: 'auth' });
    expect(notes.end(JID, { consumed: false, gaveUp: true })).toEqual({
      state: 'failed',
      error: 'auth',
    });
    expect(new ChatTurnNotes().end(JID, { consumed: false, gaveUp: true })).toEqual({
      state: 'failed',
      error: 'internal',
    });
  });

  it('keeps an answer that arrived before a failure or a stop', () => {
    const notes = new ChatTurnNotes();
    notes.answered(JID);
    notes.failure(JID, 'network');
    expect(notes.end(JID, { consumed: true })).toEqual({ state: 'done' });
    notes.stopped(JID);
    expect(notes.end(JID, { consumed: true })).toEqual({ state: 'done' });
  });

  it('forgets the failure of an attempt that a later one made good', () => {
    const notes = new ChatTurnNotes();
    notes.failure(JID, 'overloaded');
    notes.failure(JID, undefined);
    expect(notes.end(JID, { consumed: true })).toEqual({ state: 'done' });
  });

  it('is stopped by the person even when the killed run reports an error', () => {
    const notes = new ChatTurnNotes();
    notes.failure(JID, 'internal');
    notes.stopped(JID);
    expect(notes.end(JID, { consumed: false })).toEqual({ state: 'stopped' });
  });
});
