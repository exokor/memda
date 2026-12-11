'use strict';

// getSessionUserPromptFreshness memoizes the role='user' COUNT (the residual O(user_rows) cost after
// the all-message stats went O(1)) keyed on the DENSE all-message maxIndex anchor: user prompts are a
// subset of all messages, so their {maxIndex,rows} can only change when the all-message set grows/
// replaces — which moves the anchor. These tests assert: an unchanged anchor is a HIT that returns the
// same value; growth (user OR assistant) moves the anchor and recomputes the correct user count; and the
// memoized result is byte-equal to the direct COUNT (flag off).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { replaceConversationFixture } = require('../tests/helpers/conversation-row-fixture');

function freshDb(dataDir, { memo = true } = {}) {
  process.env.CTM_DATA_DIR = dataDir;
  if (memo) delete process.env.CTM_USER_PROMPT_FRESHNESS_MEMO;
  else process.env.CTM_USER_PROMPT_FRESHNESS_MEMO = '0';
  delete require.cache[require.resolve('../db')];
  const db = require('../db');
  db.initDb();
  // Safety (never-bare-initdb rule): this suite must only ever touch an isolated temp DB.
  const p = db.getDbPath();
  assert.ok(p.startsWith(dataDir) && !/Dropbox/i.test(p), `test DB must be isolated: ${p}`);
  return db;
}

const u = (i) => ({ role: 'user', content: `q${i}`, timestamp: `t${i}` });
const a = (i) => ({ role: 'assistant', content: `a${i}`, timestamp: `t${i}` });
const SID = '11111111-1111-4111-8111-111111111111';

test('memo: unchanged anchor is a hit; growth recomputes the correct user count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-upf-memo-'));
  const prev = process.env.CTM_DATA_DIR;
  const prevFlag = process.env.CTM_USER_PROMPT_FRESHNESS_MEMO;
  let db = null;
  try {
    db = freshDb(dir, { memo: true });

    // A: [u0, a0, u1, a1] → 2 user prompts, user maxIndex = 2.
    replaceConversationFixture(db, SID, [u(0), a(0), u(1), a(1)]);
    const f1 = db.getSessionUserPromptFreshness([SID]);
    assert.equal(f1.rows, 2, 'two user prompts');
    assert.equal(f1.maxIndex, 2, 'last user prompt at message_index 2');

    // Second call with NO change → memo hit → identical value.
    const f1b = db.getSessionUserPromptFreshness([SID]);
    assert.deepEqual(f1b, f1, 'unchanged anchor returns the memoized value');

    // Append only an ASSISTANT message → all-message anchor moves, user count unchanged.
    replaceConversationFixture(db, SID, [u(0), a(0), u(1), a(1), a(2)]);
    const f2 = db.getSessionUserPromptFreshness([SID]);
    assert.equal(f2.rows, 2, 'assistant-only growth keeps user count at 2 (recomputed, not stale)');

    // Append a USER message → anchor moves, user count grows to 3.
    replaceConversationFixture(db, SID, [u(0), a(0), u(1), a(1), a(2), u(2)]);
    const f3 = db.getSessionUserPromptFreshness([SID]);
    assert.equal(f3.rows, 3, 'new user prompt is counted');
    assert.equal(f3.maxIndex, 5, 'new user prompt at message_index 5');
  } finally {
    try { db && db.closeDb && db.closeDb(); } catch {}
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    if (prevFlag === undefined) delete process.env.CTM_USER_PROMPT_FRESHNESS_MEMO; else process.env.CTM_USER_PROMPT_FRESHNESS_MEMO = prevFlag;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('memo result is byte-equal to the direct COUNT (flag off)', () => {
  const prev = process.env.CTM_DATA_DIR;
  const prevFlag = process.env.CTM_USER_PROMPT_FRESHNESS_MEMO;
  const msgs = [u(0), a(0), u(1), a(1), u(2), a(2), u(3)];
  const results = {};
  for (const memo of [true, false]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-upf-${memo ? 'memo' : 'direct'}-`));
    let db = null;
    try {
      db = freshDb(dir, { memo });
      replaceConversationFixture(db, SID, msgs);
      db.getSessionUserPromptFreshness([SID]); // prime (memo path caches here)
      results[memo] = db.getSessionUserPromptFreshness([SID]);
    } finally {
      try { db && db.closeDb && db.closeDb(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
  assert.deepEqual(results[true], results[false], 'memoized value equals the direct COUNT');
  assert.equal(results[true].rows, 4, 'four user prompts');
  if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
  if (prevFlag === undefined) delete process.env.CTM_USER_PROMPT_FRESHNESS_MEMO; else process.env.CTM_USER_PROMPT_FRESHNESS_MEMO = prevFlag;
});
