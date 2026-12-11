'use strict';
/**
 * Tests for lib/message-pagination.js, the chat-style pagination helper
 * used by /api/session/messages when ?offset=/?limit= params are present.
 *
 * Invariants:
 *   - offset=0 returns the most recent page (at the end of the input)
 *   - messages stay chronological inside each page
 *   - has_more correctly signals when more history remains
 *   - limit is clamped to [1, 1000]
 *   - total is the input length regardless of pagination
 *   - empty input returns an empty page without crashing
 *   - invalid inputs (NaN, negative, non-array) don't throw
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  paginateMessages,
  paginateMessageTurns,
  splitMessagesIntoTurns,
  MIN_PAGE_SIZE,
  MAX_PAGE_SIZE,
} = require('../lib/message-pagination');

// A helper that makes the input obvious: msgs[0] = earliest, msgs[N-1] = newest.
function makeMsgs(n) {
  return Array.from({ length: n }, (_, i) => ({
    idx: i,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `msg ${i}`,
  }));
}

describe('paginateMessages — first page (offset=0)', () => {
  it('returns the last N messages for a session larger than the page size', () => {
    const msgs = makeMsgs(500);
    const page = paginateMessages(msgs, 0, 200);
    assert.strictEqual(page.total, 500);
    assert.strictEqual(page.messages.length, 200);
    assert.strictEqual(page.messages[0].idx, 300, 'page starts at idx 300 (earliest of last 200)');
    assert.strictEqual(page.messages[199].idx, 499, 'page ends at idx 499 (most recent)');
    assert.strictEqual(page.has_more, true);
    assert.strictEqual(page.next_offset, 200);
  });

  it('returns the whole array when it fits in one page', () => {
    const msgs = makeMsgs(37);
    const page = paginateMessages(msgs, 0, 200);
    assert.strictEqual(page.total, 37);
    assert.strictEqual(page.messages.length, 37);
    assert.strictEqual(page.has_more, false);
    assert.strictEqual(page.next_offset, 37);
    assert.strictEqual(page.messages[0].idx, 0);
    assert.strictEqual(page.messages[36].idx, 36);
  });

  it('returns an empty page for an empty array', () => {
    const page = paginateMessages([], 0, 200);
    assert.deepStrictEqual(page, { messages: [], total: 0, has_more: false, next_offset: 0 });
  });
});

describe('paginateMessages — walking backward', () => {
  it('subsequent pages step further back in history', () => {
    const msgs = makeMsgs(1000);
    const first = paginateMessages(msgs, 0, 200);
    assert.strictEqual(first.messages[0].idx, 800);
    assert.strictEqual(first.messages[199].idx, 999);

    const second = paginateMessages(msgs, first.next_offset, 200);
    assert.strictEqual(second.messages[0].idx, 600);
    assert.strictEqual(second.messages[199].idx, 799);
    assert.strictEqual(second.next_offset, 400);
    assert.strictEqual(second.has_more, true);

    const third = paginateMessages(msgs, second.next_offset, 200);
    assert.strictEqual(third.messages[0].idx, 400);
    assert.strictEqual(third.messages[199].idx, 599);
  });

  it('the final page may be shorter than the limit and has_more=false', () => {
    const msgs = makeMsgs(250);
    const first = paginateMessages(msgs, 0, 200);  // 50..249
    const last = paginateMessages(msgs, first.next_offset, 200); // 0..49
    assert.strictEqual(last.messages.length, 50, 'only 50 messages remain');
    assert.strictEqual(last.messages[0].idx, 0);
    assert.strictEqual(last.messages[49].idx, 49);
    assert.strictEqual(last.has_more, false);
    assert.strictEqual(last.next_offset, 250);
  });

  it('returns empty page when offset exceeds total', () => {
    const msgs = makeMsgs(10);
    const page = paginateMessages(msgs, 999, 200);
    assert.strictEqual(page.messages.length, 0);
    assert.strictEqual(page.has_more, false);
    assert.strictEqual(page.next_offset, 999);
  });
});

describe('paginateMessages — limit clamping', () => {
  it('clamps limit to MAX_PAGE_SIZE', () => {
    const msgs = makeMsgs(2000);
    const page = paginateMessages(msgs, 0, 999999);
    assert.ok(MAX_PAGE_SIZE >= 1000);
    assert.strictEqual(page.messages.length, Math.min(MAX_PAGE_SIZE, 2000));
  });

  it('clamps limit to at least MIN_PAGE_SIZE (1)', () => {
    const msgs = makeMsgs(5);
    const page = paginateMessages(msgs, 0, 0);
    assert.strictEqual(page.messages.length, MIN_PAGE_SIZE);
    assert.strictEqual(page.has_more, true);
    assert.strictEqual(page.messages[0].idx, 4, 'last message when limit=1');
  });

  it('treats negative limit as min', () => {
    const msgs = makeMsgs(5);
    const page = paginateMessages(msgs, 0, -10);
    assert.strictEqual(page.messages.length, 1);
  });
});

describe('paginateMessages — invalid inputs do not throw', () => {
  it('non-array input is treated as empty', () => {
    const page = paginateMessages(null, 0, 200);
    assert.strictEqual(page.total, 0);
    assert.strictEqual(page.messages.length, 0);
  });

  it('NaN offset falls back to 0', () => {
    const msgs = makeMsgs(10);
    const page = paginateMessages(msgs, NaN, 200);
    assert.strictEqual(page.messages.length, 10);
    assert.strictEqual(page.next_offset, 10);
  });

  it('negative offset falls back to 0', () => {
    const msgs = makeMsgs(10);
    const page = paginateMessages(msgs, -5, 5);
    assert.strictEqual(page.messages.length, 5);
    assert.strictEqual(page.messages[0].idx, 5, 'most recent 5');
  });
});

describe('paginateMessageTurns — prompt-anchored conversation pages', () => {
  function turnMsgs() {
    const msgs = [
      { idx: 0, role: 'system', text: 'Session setup', timestamp: 'T0' },
      { idx: 1, role: 'user', text: 'First prompt', timestamp: 'T1' },
    ];
    for (let i = 0; i < 240; i += 1) {
      msgs.push({ idx: 2 + i, role: 'assistant', text: `First detail ${i}`, timestamp: `T1.${i}` });
    }
    msgs.push({ idx: 300, role: 'user', text: 'Second prompt', timestamp: 'T2' });
    msgs.push({ idx: 301, role: 'assistant', text: 'Second answer', timestamp: 'T3' });
    return msgs;
  }

  it('returns complete newest turns instead of starting inside the previous turn', () => {
    const page = paginateMessageTurns(turnMsgs(), 0, 1);
    assert.strictEqual(page.page_kind, 'turns');
    assert.strictEqual(page.total, 3, 'setup plus two prompt turns');
    assert.strictEqual(page.turn_count, 1);
    assert.deepStrictEqual(page.messages.map(m => m.idx), [300, 301]);
    assert.strictEqual(page.has_more, true);
    assert.strictEqual(page.next_offset, 1);
  });

  it('older pages keep the owning prompt with long tool-heavy turns', () => {
    const first = paginateMessageTurns(turnMsgs(), 0, 1);
    const second = paginateMessageTurns(turnMsgs(), first.next_offset, 1);
    assert.strictEqual(second.messages[0].idx, 1, 'older page starts at the prompt, not detail row 42');
    assert.strictEqual(second.messages.length, 241, 'prompt plus all details stay together');
    assert.strictEqual(second.messages[second.messages.length - 1].idx, 241);
    assert.strictEqual(second.has_more, true);
    assert.strictEqual(second.next_offset, 2);
  });

  it('true setup is only returned as its own oldest page', () => {
    const third = paginateMessageTurns(turnMsgs(), 2, 1);
    assert.deepStrictEqual(third.messages.map(m => m.idx), [0]);
    assert.strictEqual(third.has_more, false);
    assert.strictEqual(third.next_offset, 3);
  });

  it('uses the supplied turn-start predicate to keep tool-result user rows inside the current turn', () => {
    const messages = [
      { idx: 0, role: 'user', text: 'Real prompt' },
      { idx: 1, role: 'user', text: '### Result\nScreenshot\n### Ran Playwright code\n...' },
      { idx: 2, role: 'assistant', text: 'Done' },
    ];
    const turns = splitMessagesIntoTurns(messages, {
      isTurnStart: m => m.role === 'user' && !/^### Result/.test(m.text || ''),
    });
    assert.strictEqual(turns.length, 1);
    assert.deepStrictEqual(turns[0].messages.map(m => m.idx), [0, 1, 2]);
  });
});
