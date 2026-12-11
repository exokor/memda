'use strict';

// The sync-io-census sampling mode must arm on the primary env-shape
// (no DEV_CTM_PORT) and feed slow (>= 50ms) sync calls into perf-tracker's span
// ring as externally-timed spans, with negligible overhead on the fast path and a
// hard cap on events/min. An ADMITTED (>= threshold, within cap) sample now also
// carries a sanitized repository-relative owner captured from the caller's stack
// — after the gates, so fast/capped calls never construct an Error.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

// Explicitly the primary env-shape: no DEV_CTM_PORT. Sampling mode must arm anyway.
// The env is pinned at the top of the before() hook (before the census require and arm()) and
// restored exactly in after(), so the mutation never leaks into a shared `node --test` process.
let census;
let perfTracker;
let __env;

before(() => {
  __env = {
    DEV_CTM_PORT: process.env.DEV_CTM_PORT,
    CTM_FS_CENSUS: process.env.CTM_FS_CENSUS,
    CTM_SYNC_IO_SPANS: process.env.CTM_SYNC_IO_SPANS,
  };
  delete process.env.DEV_CTM_PORT;
  delete process.env.CTM_FS_CENSUS;
  process.env.CTM_SYNC_IO_SPANS = process.env.CTM_SYNC_IO_SPANS || undefined; // default ON (!== '0')
  census = require('../lib/sync-io-census');
  perfTracker = require('../lib/perf-tracker');
  census.arm();
});

after(() => {
  for (const [key, value] of Object.entries(__env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('sampling mode arms without DEV_CTM_PORT (primary env-shape)', () => {
  assert.equal(process.env.DEV_CTM_PORT, undefined, 'test fixture must not set DEV_CTM_PORT');
  assert.equal(census.isSampleEnabled(), true);
});

test('an injected >= 50ms sync call records an external span via perf-tracker', () => {
  census._internal.resetSampleWindow();
  const calls = [];
  const origRecordExternalSpan = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = (...args) => { calls.push(args); return origRecordExternalSpan(...args); };
  try {
    const start = Date.now();
    census._internal.recordSample('injected-slow-call', 75, start - 75, start);
  } finally {
    perfTracker.recordExternalSpan = origRecordExternalSpan;
  }
  assert.equal(calls.length, 1, 'a >=50ms call must record exactly one external span');
  assert.equal(calls[0][0], 'sync-io:injected-slow-call');
});

test('calls under the 50ms threshold record nothing', () => {
  census._internal.resetSampleWindow();
  const calls = [];
  const origRecordExternalSpan = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = (...args) => { calls.push(args); return origRecordExternalSpan(...args); };
  try {
    const start = Date.now();
    census._internal.recordSample('injected-fast-call', 10, start - 10, start);
  } finally {
    perfTracker.recordExternalSpan = origRecordExternalSpan;
  }
  assert.equal(calls.length, 0, 'a sub-50ms call must not record a span');
});

test('the fast path does NO admissions work (mechanism, not elapsed time)', () => {
  // The old assertion measured
  // process CPU for 100k sub-threshold calls against a 50ms wall budget, which is a real
  // clock-performance assertion (banned by AGENTS.md TM-2 and the "no timing perf" rule).
  // The deterministic contract is stronger AND cheaper to state: a fast call records no
  // span, and — the property this change adds — constructs no caller stack, runs no sanitizer
  // capture, and leaves the rate window untouched. Ten thousand sub-threshold calls must
  // produce zero of all three; no clock is read or compared.
  census._internal.resetSampleWindow();
  census._internal.resetOwnerCaptureCount();
  const calls = [];
  const orig = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = (...args) => { calls.push(args); return orig(...args); };
  const start = Date.now();
  try {
    for (let i = 0; i < 10000; i++) {
      census._internal.recordSample('mechanism-fast-call', 1, start - 1, start);
    }
  } finally {
    perfTracker.recordExternalSpan = orig;
  }
  assert.equal(calls.length, 0, 'sub-threshold calls must record no span');
  assert.equal(census._internal.ownerCaptureCount(), 0,
    'sub-threshold calls must not construct a caller stack');
});

test('the 31st slow event within a minute window is silently dropped', () => {
  census._internal.resetSampleWindow();
  const calls = [];
  const origRecordExternalSpan = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = (...args) => { calls.push(args); return origRecordExternalSpan(...args); };
  try {
    const start = Date.now();
    for (let i = 0; i < 35; i++) {
      census._internal.recordSample(`cap-test-${i}`, 60, start - 60, start);
    }
  } finally {
    perfTracker.recordExternalSpan = origRecordExternalSpan;
  }
  assert.equal(calls.length, census.SAMPLE_MAX_EVENTS_PER_MIN, `expected exactly ${census.SAMPLE_MAX_EVENTS_PER_MIN} recorded events, got ${calls.length}`);
});

// ---------------------------------------------------------------------------------------
// Preserve the admitted caller as a bounded, sanitized, repository-relative owner WITHOUT
// adding work to fast or capped calls: the owner stack (a new Error) is only ever
// constructed AFTER both the duration and the per-minute cap gates pass. Every check below
// is a mechanism assertion (injected counters, injected stacks) — never an elapsed-time one.
// ---------------------------------------------------------------------------------------

test('an admitted slow sample retains a sanitized repo-relative owner', () => {
  census._internal.resetSampleWindow();
  census._internal.resetOwnerCaptureCount();
  const calls = [];
  const orig = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = (...args) => { calls.push(args); return orig(...args); };
  const start = Date.now();
  try {
    // The immediate caller of recordSample is THIS test function, i.e. this file.
    census._internal.recordSample('injected-owner-call', 75, start - 75, start);
  } finally {
    perfTracker.recordExternalSpan = orig;
  }
  assert.equal(calls.length, 1, 'an admitted call must record exactly one external span');
  assert.equal(calls[0][0], 'sync-io:injected-owner-call');
  const meta = calls[0][3];
  assert.ok(meta && typeof meta.owner === 'string' && meta.owner.length > 0,
    `an admitted sample must carry a non-empty owner, got ${JSON.stringify(meta)}`);
  assert.match(meta.owner, /sync-io-sampling\.test\.js:\d+:\d+$/,
    `owner must name the caller repo-relative as file:line:col, got ${meta.owner}`);
  assert.ok(!meta.owner.includes('/Users/'), `owner must not leak an absolute path: ${meta.owner}`);
  assert.ok(!meta.owner.includes('sync-io-census.js'), `owner must not name the census module: ${meta.owner}`);
  assert.ok(meta.owner.length <= 120, `owner must be bounded to 120 chars: ${meta.owner}`);
});

test('the sample span keeps the caller-supplied timestamp bounds verbatim', () => {
  census._internal.resetSampleWindow();
  const calls = [];
  const orig = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = (...args) => { calls.push(args); return orig(...args); };
  const start = 1_700_000_000_000;
  const end = start + 80;
  try {
    census._internal.recordSample('ts-preserved', 80, start, end);
  } finally {
    perfTracker.recordExternalSpan = orig;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], start, 'span start must be the caller-supplied epochStart');
  assert.equal(calls[0][2], end, 'span end must be the caller-supplied epochEnd');
});

test('fast (below threshold) and over-cap samples capture no stack', () => {
  census._internal.resetSampleWindow();
  census._internal.resetOwnerCaptureCount();
  const start = Date.now();
  // Below the duration threshold: recordSample returns before any Error is constructed.
  census._internal.recordSample('owner-fast', 10, start - 10, start);
  assert.equal(census._internal.ownerCaptureCount(), 0,
    'a sub-threshold call must not construct a stack');
  // Fill the window exactly to the cap: each admitted call captures exactly one owner.
  for (let i = 0; i < census.SAMPLE_MAX_EVENTS_PER_MIN; i++) {
    census._internal.recordSample(`owner-cap-${i}`, 60, start - 60, start);
  }
  const atCap = census._internal.ownerCaptureCount();
  assert.equal(atCap, census.SAMPLE_MAX_EVENTS_PER_MIN,
    'each admitted call captures exactly one owner');
  // One beyond the cap: dropped before the owner capture.
  census._internal.recordSample('owner-over-cap', 60, start - 60, start);
  assert.equal(census._internal.ownerCaptureCount(), atCap,
    'a call beyond the per-minute cap must not construct a stack');
});

test('the sanitizer rejects non-root, malformed, and content-bearing stacks', () => {
  const san = census._internal.sanitizeOwnerFromStack;
  assert.equal(typeof san, 'function', 'sanitizer must be exposed for mechanism testing');
  // A root that is NOT this checkout, so the assertions are deterministic regardless of
  // where the repo lives. The sanitizer verifies a real path under this root, not text.
  const ROOT = '/repo/ctm';

  // Malformed / empty input never yields an owner.
  assert.equal(san('', ROOT), null);
  assert.equal(san('not a stack', ROOT), null);
  assert.equal(san(undefined, ROOT), null);
  assert.equal(san('Error\n    at nonsense-with-no-location', ROOT), null);

  // Node internals and the census module itself are not owners.
  assert.equal(san([
    'Error',
    '    at Object.readFileSync (node:fs:560:3)',
    `    at _wrap (${ROOT}/lib/sync-io-census.js:260:12)`,
  ].join('\n'), ROOT), null);

  // Outside the root: never an absolute fallback.
  assert.equal(san([
    'Error',
    '    at /Users/example-someone/.memda/not-a-repo/file.js:3:4',
  ].join('\n'), ROOT), null);

  // A DIFFERENT checkout that merely CONTAINS the same directory name is outside the root —
  // a substring marker would have accepted it, a real-root prefix check does not.
  assert.equal(san([
    'Error',
    '    at fn (/another/ctm/lib/x.js:1:2)',
  ].join('\n'), ROOT), null);

  // An unrelated earlier absolute path on the SAME line as the marker must not leak: the
  // location is parsed from the frame's terminal `:line:col`, never from a marker search.
  assert.equal(san([
    'Error',
    '    at fn (/private/outside.js:1:2) /ctm/',
  ].join('\n'), ROOT), null);

  // A repository-relative frame under the root is kept, bounded to file:line:col, first wins.
  const owner = san([
    'Error',
    '    at Object.readFileSync (node:fs:560:3)',
    `    at doThing (${ROOT}/lib/transcript-source.js:227:19)`,
    `    at ${ROOT}/lib/should-not-be-reached.js:9:9`,
  ].join('\n'), ROOT);
  assert.equal(owner, 'lib/transcript-source.js:227:19');

  // A path containing spaces is parsed correctly (filename-group) and stays repo-relative.
  const spaced = san([
    'Error',
    `    at doThing (${ROOT}/lib/my dir/my file.js:8:5)`,
  ].join('\n'), ROOT);
  assert.equal(spaced, 'lib/my dir/my file.js:8:5');

  // A DIRECTORY whose name contains parentheses must not swallow the frame delimiter; the
  // terminal `:line:col` (optionally followed by `)`) is the delimiter, not the first `(`.
  const parenDir = san([
    'Error',
    `    at doThing (${ROOT}/lib/my (dir)/file.js:8:5)`,
  ].join('\n'), ROOT);
  assert.equal(parenDir, 'lib/my (dir)/file.js:8:5');

  // AMBIGUOUS frames: a greedy filename group can swallow a SECOND location, which would
  // leak a non-root path (`/private/secret.js`). Both embedded stack-location syntax and a
  // second `) /...` or `) (/...` delimiter must be rejected outright — never retained.
  assert.equal(san([
    'Error',
    `    at fn (${ROOT}/lib/x.js:1:2) /private/secret.js:3:4)`,
  ].join('\n'), ROOT), null);
  assert.equal(san([
    'Error',
    `    at fn (${ROOT}/lib/x.js:1:2) (/private/secret.js:3:4)`,
  ].join('\n'), ROOT), null);
  assert.equal(san([
    'Error',
    `    at fn (${ROOT}/lib/x.js:1:2) /private/secret.js:3:4`,
  ].join('\n'), ROOT), null);

  // Private content (a transcript path in a later frame) never leaks into the owner.
  const leak = san([
    'Error',
    `    at readSync (${ROOT}/lib/x.js:12:3)`,
    '    at Object.<anonymous> (/Users/example-u/.claude/projects/p/transcript-abc.jsonl:1:1)',
  ].join('\n'), ROOT);
  assert.equal(leak, 'lib/x.js:12:3');
  assert.ok(!String(leak).includes('transcript'), 'owner must never carry transcript names');
});

test('the sanitizer maps a real stack to this file, repo-relative, with no absolute path', () => {
  const san = census._internal.sanitizeOwnerFromStack;
  const stack = new Error('probe').stack;
  const owner = san(stack); // default root = the real checkout (<root>/lib/sync-io-census.js -> <root>)
  assert.ok(owner && typeof owner === 'string', `real stack must yield an owner, got ${owner}`);
  assert.match(owner, /^tests-integration\/sync-io-sampling\.test\.js:\d+:\d+$/,
    `owner must be this test file, repo-relative: ${owner}`);
  assert.ok(owner.length <= 120, `owner must be bounded: ${owner}`);
});

test('a throwing diagnostic sink never escapes the ADMITTED sample path', () => {
  census._internal.resetSampleWindow();
  census._internal.resetOwnerCaptureCount();
  const orig = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = () => { throw new Error('diagnostic capture failed'); };
  const start = Date.now();
  try {
    // ms=75 drives the admitted path, so the throwing sink (reached only after the gates)
    // is genuinely exercised — and recordSample must swallow it, not propagate it.
    assert.doesNotThrow(
      () => census._internal.recordSample('throwing-sink', 75, start - 75, start),
      'a failing diagnostic span must never surface to the caller');
  } finally {
    perfTracker.recordExternalSpan = orig;
  }
  assert.equal(census._internal.ownerCaptureCount(), 1,
    'the admitted path was actually reached (owner captured) despite the sink throwing');
});

test('a wrapped syscall preserves its return value when the sink throws', () => {
  census._internal.resetSampleWindow();
  const orig = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = () => { throw new Error('diagnostic capture failed'); };
  const host = { readFileSync: (x) => `contents:${x}` };
  const origFn = census._internal.wrap(host, 'readFileSync', 'readFileSync');
  try {
    assert.equal(host.readFileSync('abc'), 'contents:abc',
      'the wrapper must return the syscall result even if the diagnostic sink throws');
  } finally {
    perfTracker.recordExternalSpan = orig;
    host.readFileSync = origFn;
  }
});

test('a wrapped syscall preserves its own exception when the sink throws', () => {
  census._internal.resetSampleWindow();
  const orig = perfTracker.recordExternalSpan;
  perfTracker.recordExternalSpan = () => { throw new Error('diagnostic capture failed'); };
  const host = { readFileSync: () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); } };
  const origFn = census._internal.wrap(host, 'readFileSync', 'readFileSync');
  try {
    assert.throws(() => host.readFileSync('/nope'),
      (err) => err && err.code === 'ENOENT' && /ENOENT/.test(err.message),
      'the original syscall exception must survive a failing diagnostic capture');
  } finally {
    perfTracker.recordExternalSpan = orig;
    host.readFileSync = origFn;
  }
});
