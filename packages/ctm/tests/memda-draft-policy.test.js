'use strict';

// DB-backed composer draft persistence: pure decision logic. Root
// cause: the Memda composer textarea used to be torn down and rebuilt many
// times a minute by renderSession, and any unsent draft only ever lived in
// DOM/memory — a page reload silently discarded it. This module holds the
// pure "should I adopt what the server has?" / "what does a save PUT look
// like?" logic, kept DOM/fetch-free so it's identical in the browser
// (public/js/memda-session.js) and here in Node.

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  shouldAdoptServerDraft,
  draftSavePayload,
  DRAFT_SAVE_DEBOUNCE_MS,
} = require('../public/js/memda-draft-policy.js');

describe('shouldAdoptServerDraft', () => {
  it('adopts when local composer is empty and server has text', () => {
    assert.strictEqual(
      shouldAdoptServerDraft({ localText: '', serverText: 'hello from another tab', serverUpdatedAt: 123 }),
      true
    );
  });

  it('adopts when local composer is whitespace-only and server has text', () => {
    assert.strictEqual(
      shouldAdoptServerDraft({ localText: '   \n\t ', serverText: 'draft text', serverUpdatedAt: 5 }),
      true
    );
  });

  it('never adopts when local composer has real (non-whitespace) text — never clobber live typing', () => {
    assert.strictEqual(
      shouldAdoptServerDraft({ localText: 'user is typing something', serverText: 'server draft', serverUpdatedAt: 5 }),
      false
    );
  });

  it('never adopts when local text is merely whitespace-padded but non-empty content', () => {
    assert.strictEqual(
      shouldAdoptServerDraft({ localText: '  x  ', serverText: 'server draft', serverUpdatedAt: 5 }),
      false
    );
  });

  it('never adopts an empty server draft — nothing to adopt', () => {
    assert.strictEqual(
      shouldAdoptServerDraft({ localText: '', serverText: '', serverUpdatedAt: 0 }),
      false
    );
  });

  it('never adopts when both are empty', () => {
    assert.strictEqual(shouldAdoptServerDraft({ localText: '', serverText: '' }), false);
  });

  it('treats missing fields as empty strings (no throw)', () => {
    assert.strictEqual(shouldAdoptServerDraft({}), false);
    assert.strictEqual(shouldAdoptServerDraft(undefined), false);
  });
});

describe('draftSavePayload', () => {
  it('shapes { text, updatedAt } with text coerced to a string', () => {
    assert.deepStrictEqual(draftSavePayload('hello', 1000), { text: 'hello', updatedAt: 1000 });
  });

  it('coerces null/undefined text to empty string', () => {
    assert.deepStrictEqual(draftSavePayload(null, 42), { text: '', updatedAt: 42 });
    assert.deepStrictEqual(draftSavePayload(undefined, 42), { text: '', updatedAt: 42 });
  });

  it('preserves the exact updatedAt value passed in (no clock reads inside)', () => {
    const now = 1752345600000;
    assert.strictEqual(draftSavePayload('x', now).updatedAt, now);
  });
});

describe('DRAFT_SAVE_DEBOUNCE_MS', () => {
  it('is exported and matches the spec value (600ms)', () => {
    assert.strictEqual(DRAFT_SAVE_DEBOUNCE_MS, 600);
  });
});
