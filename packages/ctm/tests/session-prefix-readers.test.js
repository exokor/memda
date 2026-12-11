'use strict';

// STEP 2 — session-id prefix READERS / re-deriving sites.
//
// Every assertion derives its prefixes from packages/installer/lib/brand.js LEGACY/CURRENT, never from a
// literal, so this file is trivially green in tools (LEGACY === CURRENT) and is the REAL proof in
// the oss export layout (LEGACY = the carried prefix, CURRENT = the build's own). A carried session
// is seeded as `${LEGACY.identityPrefix}<uuid>` with a legacy-named transcript, and the site must
// resolve to that SAME id/file without creating a second transcript file.
//
// Sites with a cheap seam are called directly (cited per test). The two owner-resolution sites
// (api-prompts.js `_resolveMemdaImportIdentity`, server/parts/22-load-cursor.js
// `_resolveMemdaWatcherOwner`) go through lib/session-owner-resolve.js, tested in
// tests/session-owner-resolve.test.js; the helper contract it relies on is pinned below.
//
// Run: node bin/run-test-suite.js tests/session-prefix-readers.test.js

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LEGACY, CURRENT } = require('create-memda/lib/brand.js');
const memdaTranscript = require('../lib/memda-transcript');
const sessionIds = require('@memda/shared/session-id.js');
const { shouldSkipLegacyMemdaSessionFile } = require('../session-utils');

const CARRIED = LEGACY.identityPrefix;
const FRESH = CURRENT.identityPrefix;
const BARE = '00000000-0000-4000-8000-000000000001';

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The sessions dir contents after a resolve — proves no SECOND transcript file was created. */
function listing(dir) {
  return fs.readdirSync(dir).sort();
}

test('memda-transcript.resolveSessionTranscriptId: a carried legacy transcript keeps its id', (t) => {
  const root = tmpDir(t, 'carried-transcript-');
  fs.writeFileSync(path.join(root, `${CARRIED}${BARE}.jsonl`), '');
  const id = memdaTranscript.resolveSessionTranscriptId(BARE, '', { roots: [root] });
  assert.equal(id, `${CARRIED}${BARE}`, 'the carried id is reused, never re-minted with the current prefix');
  assert.deepEqual(listing(root), [`${CARRIED}${BARE}.jsonl`], 'no second transcript file is created');
});

test('memda-transcript.resolveSessionTranscriptId: a .jsonl.bak counts as the legacy transcript existing', (t) => {
  const root = tmpDir(t, 'carried-transcript-bak-');
  fs.writeFileSync(path.join(root, `${CARRIED}${BARE}.jsonl.bak`), '');
  assert.equal(memdaTranscript.resolveSessionTranscriptId(BARE, '', { roots: [root] }), `${CARRIED}${BARE}`);
  assert.deepEqual(listing(root), [`${CARRIED}${BARE}.jsonl.bak`]);
});

test('memda-transcript.resolveSessionTranscriptId: a brand-new session mints the CURRENT prefix', (t) => {
  const root = tmpDir(t, 'fresh-transcript-');
  assert.equal(memdaTranscript.resolveSessionTranscriptId(BARE, '', { roots: [root] }), `${FRESH}${BARE}`);
  assert.deepEqual(listing(root), [], 'resolving never writes');
});

test('memda-transcript.resolveSessionTranscriptId: a stored chatSessionId is returned verbatim', (t) => {
  const root = tmpDir(t, 'stored-chat-id-');
  assert.equal(memdaTranscript.resolveSessionTranscriptId(BARE, `${CARRIED}${BARE}`, { roots: [root] }), `${CARRIED}${BARE}`);
  assert.equal(memdaTranscript.resolveSessionTranscriptId(BARE, `${FRESH}${BARE}`, { roots: [root] }), `${FRESH}${BARE}`);
  assert.equal(memdaTranscript.resolveSessionTranscriptId('', ''), '');
});

test('memda-transcript.resolveMemdaTranscriptSource finds the carried file (id + bare both probed)', (t) => {
  const root = tmpDir(t, 'source-resolve-');
  const carriedFile = path.join(root, `${CARRIED}${BARE}.jsonl`);
  fs.writeFileSync(carriedFile, '');
  const found = memdaTranscript.resolveMemdaTranscriptSource(
    { id: BARE, chatSessionId: '' }, // null stored chat id: the third-form case
    { candidates: [root], countRows: false },
  );
  assert.equal(found?.path, carriedFile);
  assert.deepEqual(listing(root), [`${CARRIED}${BARE}.jsonl`], 'no second transcript file is created');
});

test('memda-transcript.sessionTranscriptFileExists sees both spellings on disk', (t) => {
  const root = tmpDir(t, 'exists-both-');
  fs.writeFileSync(path.join(root, `${CARRIED}x.jsonl.bak`), '');
  assert.equal(memdaTranscript.sessionTranscriptFileExists(root, `${CARRIED}x`), true);
  assert.equal(memdaTranscript.sessionTranscriptFileExists(root, 'nope'), false);
  assert.equal(memdaTranscript.sessionTranscriptFileExists('', `${CARRIED}x`), false);
});

test('session-utils.shouldSkipLegacyMemdaSessionFile: a bare name is skipped when the prefixed sibling exists', () => {
  assert.equal(shouldSkipLegacyMemdaSessionFile('abc.jsonl', new Set([`${FRESH}abc.jsonl`])), true);
  assert.equal(shouldSkipLegacyMemdaSessionFile('abc.jsonl', new Set([`${FRESH}abc.jsonl.bak`])), true);
  assert.equal(shouldSkipLegacyMemdaSessionFile('other.jsonl', new Set([`${FRESH}abc.jsonl`])), false);
  // A prefixed name is never alias-skipped.
  assert.equal(shouldSkipLegacyMemdaSessionFile(`${FRESH}abc.jsonl`, new Set([`${FRESH}abc.jsonl`])), false);
});

test('session-utils.shouldSkipLegacyMemdaSessionFile: a carried legacy sibling is recognised too', () => {
  assert.equal(shouldSkipLegacyMemdaSessionFile('abc.jsonl', new Set([`${CARRIED}abc.jsonl`])), true);
});

test('session-integrity.sessionFileIdFromPath accepts EITHER prefix on a transcript FILE NAME', () => {
  const { sessionFileIdFromPath } = require('../session-integrity')._test;
  // A prefixed file name IS the session id (unchanged from before the helper: the regex arm returned
  // the whole base); an unprefixed name falls through to the trailing-uuid arm.
  assert.equal(sessionFileIdFromPath(path.join('/s', `${CARRIED}${BARE}.jsonl`)), `${CARRIED}${BARE}`);
  assert.equal(sessionFileIdFromPath(path.join('/s', `${CARRIED}${BARE}.jsonl.bak`)), `${CARRIED}${BARE}`);
  assert.equal(sessionFileIdFromPath(path.join('/s', `${FRESH}${BARE}.jsonl`)), `${FRESH}${BARE}`);
  assert.equal(sessionFileIdFromPath(path.join('/s', `${BARE}.jsonl`)), BARE);
});

test('session-status-runtime.closeEventForSource: a carried-prefix status token still classifies', () => {
  const rt = require('../lib/session-status-runtime');
  const carried = rt.closeEventForSource(`${CARRIED}waiting:input`, { isBlockingWait: () => true });
  assert.equal(carried?.kind, 'agent:waiting');
  assert.equal(carried?.meta?.blocking, true);
  // The unprefixed form is unchanged.
  assert.equal(rt.closeEventForSource('waiting:input', { isBlockingWait: () => true })?.kind, 'agent:waiting');
});

test('server/parts/19-mark-server._memdaSessionIdCandidates keeps the id itself (no bare alias added)', () => {
  const markServer = require('../server/parts/19-mark-server');
  const bare = markServer._memdaSessionIdCandidates({ id: BARE });
  assert.ok(bare.includes(BARE));
  assert.ok(bare.includes(`${FRESH}${BARE}`));
  // The EM condition: an ALREADY-prefixed id yields itself (+ the other brand), never a bare alias
  // it did not have before — the tools no-op proof.
  const prefixed = markServer._memdaSessionIdCandidates({ id: `${FRESH}${BARE}` });
  assert.ok(prefixed.includes(`${FRESH}${BARE}`));
  assert.ok(!prefixed.includes(BARE), 'a prefixed id must not gain a bare alias');
  if (FRESH !== CARRIED) assert.ok(prefixed.includes(`${CARRIED}${BARE}`), 'the carried spelling is accepted too');
  // Tools (FRESH === CARRIED): exactly the id itself, i.e. the pre-helper set.
  if (FRESH === CARRIED) assert.deepEqual(prefixed, [`${FRESH}${BARE}`]);
});

test('the owner-resolution helper contract: hasSessionIdPrefix/stripSessionIdPrefix for both brands', () => {
  // lib/session-owner-resolve.js (used by api-prompts.js and server/parts/22-load-cursor.js) is one
  // guard + one strip; pin the exact contract it depends on for both brands.
  for (const key of [`${CARRIED}${BARE}`, `${FRESH}${BARE}`]) {
    assert.equal(sessionIds.hasSessionIdPrefix(key), true, key);
    assert.equal(sessionIds.stripSessionIdPrefix(key), BARE, key);
  }
  assert.equal(sessionIds.hasSessionIdPrefix(BARE), false);
  assert.equal(sessionIds.stripSessionIdPrefix(BARE), BARE);
});

test('the odd shapes: <prefix>claude-<uuid> strips to claude-<uuid>; a non-uuid word is handled the same', () => {
  const carriedClaude = `${CARRIED}claude-${BARE}`;
  assert.equal(sessionIds.stripSessionIdPrefix(carriedClaude), `claude-${BARE}`);
  assert.equal(sessionIds.hasSessionIdPrefix(carriedClaude), true);
  // spellings/candidates: the id itself, the other brand's form, and (candidates only) the bare alias
  const spellings = sessionIds.sessionIdSpellings(carriedClaude);
  assert.ok(spellings.includes(carriedClaude));
  if (FRESH !== CARRIED) assert.ok(spellings.includes(`${FRESH}claude-${BARE}`));
  assert.ok(!spellings.includes(`claude-${BARE}`), 'spellings never adds a bare alias');
  assert.ok(sessionIds.sessionIdCandidates(carriedClaude).includes(`claude-${BARE}`));
  // A `<prefix><non-uuid word>` is stripped the same way (no uuid shape is assumed anywhere).
  const word = `${CARRIED}not-a-uuid`;
  assert.equal(sessionIds.stripSessionIdPrefix(word), 'not-a-uuid');
  assert.ok(sessionIds.sessionIdCandidates(word).includes('not-a-uuid'));
});
