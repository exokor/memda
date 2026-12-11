'use strict';

// Every invocation of the session-list broadcast must name the event that asked for it, so the
// busiest callers are answerable from `perf-summary.broadcast.byReason` instead of by reading every
// call site by hand.
//
// This walks server.js and every .js under lib/ with a string/comment-masked scan (a raw grep
// would count a commented-out call, and there IS one: lib/remote-machine-catalog.js:516 and
// db.js:19581 mention the function in prose). The function DEFINITION is skipped; `_doBroadcast`
// is a different identifier and never matches.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The reason vocabulary this scan is asserted against, imported rather than re-typed here:
// a test that reads production source text is tied to the production module it makes claims about).
const { MAX_REASON_KEYS, OTHER_REASON, UNSPECIFIED_REASON } = require('../lib/broadcast-reason-stats');

// The ONE canonical masker (../../tools/source-slice.js -> tools/lib/lint-mask.js). A hand-rolled
// quote-scanner without regex-vs-division disambiguation desyncs on a character-class regex like
// /['"]/ and then blanks out whole regions of server.js -- which silently turned this scan into a
// false PASS against server.js:5390's reason-less call. Offsets are preserved, so an index in the
// masked text still maps to the same index in the source.
const { maskStringsAndComments: mask, readLogicalSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
// The split's loader must be read through its logical source: the entry path
// below is the loader, but the census scans the pre-split program it composes.
const SERVER_ENTRY = path.join(ROOT, 'server.js');
const SERVER_LOGICAL_ENTRY = 'packages/ctm/server.js';
const INVOCATION = /(?<![\w])broadcastSessionList\s*\(/g;
const REASON_LITERAL = /\breason:\s*['"]([A-Za-z0-9._-]+)['"]/;

// A *value* hand-off of the broadcast function -- `return broadcastSessionList` or
// `=> broadcastSessionList` with no call -- routes the eventual invocation through whoever receives
// the value, so that call site's reason is invisible to this scan. server.js did exactly that:
// lib/remote-machine-catalog.js's _notifyChanged stored the returned function and called it with
// zero args, folding a burst of broadcasts into perf-summary's `unspecified` bucket.
//
// Object-shorthand dependency wiring (`{ broadcastSessionList, other }`) is a deliberate peer
// hand-off that is invoked elsewhere under its own reason, so it is NOT flagged -- only a bare
// `return`/arrow value is.
const VALUE_HANDOFF = /(?:\breturn\s+|=>\s*)broadcastSessionList\b(?!\s*\()/g;

// Offsets of every bare value hand-off in an already-masked source string.
function valueHandoffHits(masked) {
  const re = new RegExp(VALUE_HANDOFF.source, 'g');
  const hits = [];
  let m;
  while ((m = re.exec(masked))) {
    hits.push({ index: m.index, line: masked.slice(0, m.index).split('\n').length });
  }
  return hits;
}

function closeParenIndex(masked, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i += 1) {
    if (masked[i] === '(') depth += 1;
    else if (masked[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Offsets of the top-level argument boundaries inside a masked argument list.
function topLevelArgOffsets(maskedArgs) {
  const offsets = [0];
  let depth = 0;
  for (let i = 0; i < maskedArgs.length; i += 1) {
    const c = maskedArgs[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ',' && depth === 0) offsets.push(i + 1);
  }
  return offsets;
}

function walkJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// The one file set both checks scan, with the one masker -- so the call-site scan and the
// value-hand-off scan can never drift apart on either axis.
function scannedSources() {
  return [SERVER_ENTRY, ...walkJs(path.join(ROOT, 'lib'))]
    .map((file) => {
      // server.js is a split loader: scan the logical program it stands for, but keep
      // attributing its findings to 'server.js' (rel below), since that IS the entry.
      const src = file === SERVER_ENTRY ? readLogicalSource(SERVER_LOGICAL_ENTRY) : fs.readFileSync(file, 'utf8');
      return { file, src, masked: mask(src) };
    });
}

// Every bare `return broadcastSessionList` / `=> broadcastSessionList` (no call) in the tree.
function collectValueHandoffs() {
  const offenders = [];
  for (const { file, masked } of scannedSources()) {
    const rel = path.relative(ROOT, file);
    for (const hit of valueHandoffHits(masked)) {
      offenders.push(`${rel}:${hit.line} — ${masked.slice(hit.index, hit.index + 60).split('\n')[0].trim()}`);
    }
  }
  return offenders;
}

function collectSites() {
  const sites = [];
  for (const { file, src, masked } of scannedSources()) {
    INVOCATION.lastIndex = 0;
    let m;
    while ((m = INVOCATION.exec(masked))) {
      const line = masked.slice(0, m.index).split('\n').length;
      const rel = path.relative(ROOT, file);
      const before = masked.slice(Math.max(0, m.index - 40), m.index);
      if (/function\s+$/.test(before)) continue; // the definition itself
      const openIdx = masked.indexOf('(', m.index);
      const closeIdx = closeParenIndex(masked, openIdx);
      assert.ok(closeIdx > openIdx, `${rel}:${line}: unbalanced broadcastSessionList( argument list`);
      const maskedArgs = masked.slice(openIdx + 1, closeIdx);
      const originalArgs = src.slice(openIdx + 1, closeIdx);
      const boundaries = topLevelArgOffsets(maskedArgs);
      const secondArg = boundaries.length < 2 ? '' : originalArgs.slice(boundaries[1]);
      const literal = REASON_LITERAL.exec(secondArg);
      sites.push({
        file: rel, line, maskedArgs, originalArgs, boundaries,
        reason: literal ? literal[1] : null,
      });
    }
  }
  return sites;
}

test('every broadcastSessionList call site passes a constant reason literal', () => {
  const sites = collectSites();
  // Guard the scanner itself: a regex/mask regression that finds nothing must not pass.
  assert.ok(sites.length > 60, `expected the scan to find the whole call-site population, found ${sites.length}`);

  const offenders = [];
  for (const site of sites) {
    if (site.boundaries.length < 2) {
      offenders.push(`${site.file}:${site.line} — no options argument: broadcastSessionList(${site.originalArgs.trim()})`);
      continue;
    }
    if (!site.reason) {
      const secondArg = site.originalArgs.slice(site.boundaries[1]);
      offenders.push(`${site.file}:${site.line} — 2nd argument has no string-literal reason: ${secondArg.trim().slice(0, 80)}`);
    }
  }
  assert.deepEqual(offenders, [], `call sites without a reason:\n${offenders.join('\n')}`);

  // The literal vocabulary stays inside the counter module's own bound, and never steals a key the
  // module reserves for "no reason given" / the overflow fold -- so `unspecified` and `_other` in
  // perf-summary.broadcast.byReason mean exactly what lib/broadcast-reason-stats.js says they mean.
  const literals = new Set(sites.map((s) => s.reason).filter(Boolean));
  assert.ok(
    literals.size <= MAX_REASON_KEYS - 1,
    `${literals.size} distinct reason literals exceeds the ${MAX_REASON_KEYS - 1} named slots the counter module holds back`,
  );
  for (const reserved of [UNSPECIFIED_REASON, OTHER_REASON]) {
    assert.ok(!literals.has(reserved), `no call site may name the reserved counter key ${JSON.stringify(reserved)}`);
  }
});

test('the scan covers server.js and lib/, ignores prose mentions, and finds the definition separately', () => {
  const sites = collectSites();
  const files = new Set(sites.map((s) => s.file));
  assert.ok(files.has('server.js'), 'server.js call sites are scanned');
  assert.ok(files.has(path.join('lib', 'session-park.js')), 'lib/ call sites are scanned');
  assert.ok(files.has(path.join('lib', 'session-create', 'response.js')), 'nested lib/ call sites are scanned');
  // Prose-only mentions must not be counted as call sites.
  assert.ok(!files.has(path.join('lib', 'remote-machine-catalog.js')));
  assert.ok(!files.has('db.js'));
  // The definition itself is not a call site.
  assert.ok(!sites.some((s) => s.file === 'server.js' && /=\s*\{\}/.test(s.originalArgs)));
});

test('no site hands broadcastSessionList out as a bare value instead of calling it', () => {
  const offenders = collectValueHandoffs();
  assert.deepEqual(offenders, [],
    `broadcastSessionList handed off as a value (its eventual call cannot name a reason):\n${offenders.join('\n')}`);
});

test('the hand-off detector flags the getter pattern and allows called / shorthand forms', () => {
  // The exact regression: a getter that returns the function itself, called by the consumer with
  // zero arguments (this is what made lib/remote-machine-catalog.js broadcast as `unspecified`).
  const getter = 'const x = { onChange: () => { f(); return broadcastSessionList; } };';
  assert.equal(valueHandoffHits(mask(getter)).length, 1, 'a returned function value is flagged');
  assert.equal(valueHandoffHits(mask(getter))[0].line, 1);

  const arrow = 'const x = { onChange: () => broadcastSessionList };';
  assert.equal(valueHandoffHits(mask(arrow)).length, 1, 'an arrow value hand-off is flagged');

  // Object-shorthand dependency wiring must stay allowed (11 such rows in server.js).
  const shorthand = 'const deps = { broadcastSessionList, other };';
  assert.equal(valueHandoffHits(mask(shorthand)).length, 0, 'shorthand dependency wiring is allowed');

  // A site that actually calls the function with a reason is not a hand-off.
  const called = "() => broadcastSessionList(false, { reason: 'x' })";
  assert.equal(valueHandoffHits(mask(called)).length, 0, 'a called arrow is allowed');

  // Prose mentions inside a comment never count (same masker, same guarantee as the call-site scan).
  const prose = '// the list lands via broadcastSessionList, later\nreturn broadcastSessionList;';
  assert.equal(valueHandoffHits(mask(prose)).length, 1, 'only the code occurrence counts');
});
