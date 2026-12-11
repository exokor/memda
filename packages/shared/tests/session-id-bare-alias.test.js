'use strict';

// gate-6 item 2 — `resolveSessionAgentId` accepts the BARE spelling `sessionIdCandidates` lists.
//
// The resolver used to probe only `[legacy + bare, current + bare]`, so a transcript the agent named
// `<bare>.jsonl` (no brand prefix: the pre-consolidation spelling, and the spelling a nested
// `<root>/<projectSlug>/<bare>.jsonl` carries) read as "no transcript on disk" and the caller minted
// a SECOND file under the current prefix instead of resolving the one that exists.
//
// The resolver is a pure function over the caller's `exists` predicate, so this file can pin BOTH
// layouts the module supports, with BRAND-FREE synthetic prefixes: the tools pair (legacy ===
// current, one prefix) and the non-identity export pair (`createSessionIdHelpers({ current, legacy })`),
// where prefix order actually matters.
//
// Run (shared phase, per tools/test-gate.sh): cd shared && node ../../tools/with-test-slots.js -- node --test tests/session-id-bare-alias.test.js

const assert = require('node:assert/strict');
const test = require('node:test');

const sessionIds = require('../session-id.js');

const BARE = '0f0f0f0f-1e1e-4d4d-8c8c-2b2b2b2b2b2b';
const TOOLS_PREFIX = sessionIds.SESSION_ID_PREFIX;
// The export pair, built with synthetic spellings so the assertions hold in either tree.
const CURRENT = 'alpha-';
const LEGACY = 'bravo-';
const exportPair = sessionIds.createSessionIdHelpers({ current: CURRENT, legacy: LEGACY });
const toolsPair = sessionIds.createSessionIdHelpers({ current: TOOLS_PREFIX, legacy: TOOLS_PREFIX });

test('sessionIdCandidates lists the bare alias last (unchanged contract)', () => {
  // The candidate SET is the module's own: the bare alias, then one entry per prefix THIS tree
  // carries. The tools pair is one prefix (legacy === current); the OSS export carries the current
  // AND the legacy spelling, because option A's readers accept both, so its list is longer. Spelling
  // the tools pair here is what made this red in the export.
  assert.deepEqual(
    sessionIds.sessionIdCandidates(BARE),
    [BARE, ...sessionIds.sessionIdPrefixes().map((prefix) => `${prefix}${BARE}`)],
  );
});

test('a bare-only transcript resolves to the bare id in BOTH layouts', () => {
  const exists = (candidate) => candidate === BARE;
  assert.equal(toolsPair.resolveSessionAgentId(BARE, { exists }), BARE);
  assert.equal(exportPair.resolveSessionAgentId(BARE, { exists }), BARE);
  assert.equal(sessionIds.resolveSessionAgentId(BARE, { exists }), BARE);
});

test('a prefixed transcript still wins over the bare alias — and in prefix order', () => {
  // Every spelling exists: the first candidate of the probe order wins.
  assert.equal(
    exportPair.resolveSessionAgentId(BARE, { exists: () => true }),
    `${LEGACY}${BARE}`,
    'the carried legacy spelling wins over the current mint',
  );
  // The module default's probe order is `resolveOrder` = [legacy, current, bare]: the carried legacy
  // spelling WINS over a fresh current mint, so with every spelling on disk the LEGACY prefix
  // resolves, not the current one. In tools the two prefixes are the same string, which is why
  // spelling the current prefix here passed there and failed in the export.
  assert.equal(
    sessionIds.resolveSessionAgentId(BARE, { exists: () => true }),
    `${sessionIds.SESSION_ID_LEGACY_PREFIX}${BARE}`,
    'the first entry of the module default\'s own probe order wins',
  );

  // Probe ORDER with only the bare alias present: each prefix is asked before the bare id.
  const seen = [];
  exportPair.resolveSessionAgentId(BARE, {
    exists(candidate) {
      seen.push(candidate);
      return candidate === BARE;
    },
  });
  assert.deepEqual(seen, [`${LEGACY}${BARE}`, `${CURRENT}${BARE}`, BARE], 'bare alias is probed LAST');
});

test('nothing on disk still mints the CURRENT prefix', () => {
  assert.equal(exportPair.resolveSessionAgentId(BARE, { exists: () => false }), `${CURRENT}${BARE}`);
  assert.equal(sessionIds.resolveSessionAgentId(BARE, { exists: () => false }), `${TOOLS_PREFIX}${BARE}`);
});

test('an already-prefixed id is never re-spelled bare, and a probe that throws reads as absent', () => {
  assert.equal(exportPair.resolveSessionAgentId(`${LEGACY}${BARE}`, { exists: () => false }), `${CURRENT}${BARE}`);
  assert.equal(
    sessionIds.resolveSessionAgentId(BARE, { exists() { throw Object.assign(new Error('nope'), { code: 'EACCES' }); } }),
    `${TOOLS_PREFIX}${BARE}`,
  );
  assert.equal(sessionIds.resolveSessionAgentId('', { exists: () => true }), '');
});
