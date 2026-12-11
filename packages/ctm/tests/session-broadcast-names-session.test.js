'use strict';

// The `broadcastToSession` census.
//
// Every per-session broadcast must NAME the session it is addressed to, because the hub relay's
// upstream reader (`lib/remote-machine-link.js` `_frameSessionId`) can only route a frame by the id
// it carries: `id || sessionId || ctmSessionId`. A payload with none of those keys is
// unroutable and its frame is dropped at the hub — silently. Five live incidents
// were each exactly that: a per-session frame class the relay could not name.
//
// This census therefore scans every `broadcastToSession(` call in the SERVER SOURCE — `server.js`
// plus every part under `server/` that the A4 split (lint/split-plans/packages-ctm-server.json)
// moves bodies into — assembled into one logical `server.js`, and then in `lib/**/*.js`:
//
//   * strings and comments are masked first with tools/lib/lint-mask's offset-preserving `maskNonCode`
//     (the same seam bin/conversation-provenance-lint.js uses), so a call spelled inside a string or
//     comment is not a call and a `)` inside a string cannot end an argument early;
//   * the payload is the LAST top-level argument (depth-0 commas; (), [] and {} all count);
//   * an OBJECT-LITERAL payload must carry a top-level `id`, `sessionId` or `ctmSessionId` key;
//   * any other payload (identifier or call expression) must be listed in ALLOWED_DYNAMIC with a
//     reason (>= 20 chars) naming the function/line that stamps the session on it. Every entry must
//     still match a real call — a stale entry fails.
//
// Argument TEXT is read from the ORIGINAL source at the masked offsets, so a payload literal is
// reported and matched verbatim.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { maskNonCode } = require('../../../tools/lib/lint-mask');

const ROOT = path.join(__dirname, '..');

// The three spellings the relay's reader accepts. Any OTHER key names no session.
const SESSION_KEYS = ['id', 'sessionId', 'ctmSessionId'];

// Payloads that are an identifier or a call expression, so the census cannot read their keys
// statically. Each one names the session it is broadcast to — citing the function/line that builds
// it. `reason` must be at least 20 characters, and each entry must match at least one call.
const ALLOWED_DYNAMIC = [
  {
    file: 'lib/memda/turn.js',
    payloadText: 'frame',
    reason: 'the deps.broadcast callback at lib/memda/turn.js:1332 receives frames from '
      + 'lib/memda-permission-expiry-push.js buildPermissionExpiryFrames, each carrying `id: sessionId`',
  },
  {
    file: 'lib/memda/turn.js',
    payloadText: "_memdaModelPayload(session, { model_source: 'global-default' })",
    reason: 'server.js:37212 `_memdaModelPayload` returns an object carrying a top-level '
      + '`id: session.id`, so this memda-model payload names its session',
  },
  {
    file: 'server.js',
    payloadText: 'promptSubmissionContract.buildInputDroppedPayload({ ...entry, id: session.id }, reason)',
    reason: 'buildInputDroppedPayload is handed `{ ...entry, id: session.id }` (server.js:33915), so '
      + 'the payload it returns carries a top-level `id`',
  },
  {
    // The `frame` emitted by `closeMemdaPermissionsForClosedRun`, whose callback is now in the A4
    // part server/approvals.js:427. The entry is keyed to the assembled `server.js` (see
    // serverSourceParts) so it does not go stale as the split moves the call between parts.
    file: 'server.js',
    payloadText: 'frame',
    reason: 'the broadcast callback at server/approvals.js:427 is the one '
      + 'lib/memda-permission-expiry-push.js closeMemdaPermissionsForClosedRun pushes through, and every '
      + 'frame it builds carries a top-level `id: sessionId`',
  },
  {
    file: 'server.js',
    payloadText: 'approvalDecision',
    reason: 'server/approvals.js:813 broadcasts `evaluation.decision`, the approval-decision payload '
      + 'captured at lib/manual-review-reevaluation.js:239 — every such payload carries a top-level `sessionId`',
  },
];

/** Every `.js` file under `lib/`, repo-relative with forward slashes, sorted. */
function libFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(path.relative(ROOT, abs).split(path.sep).join('/'));
    }
  };
  walk(path.join(ROOT, 'lib'));
  return out;
}

/** Index of the `)` matching the `(` at `open` in `text`, or -1. */
function matchParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Top-level comma-separated argument spans of `text[start, end)`: [{start, end}]. */
function splitArgs(text, start, end) {
  const spans = [];
  let depth = 0;
  let argStart = start;
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      spans.push({ start: argStart, end: i });
      argStart = i + 1;
    }
  }
  spans.push({ start: argStart, end });
  return spans;
}

/**
 * Top-level (depth-1) keys of an object literal's MASKED source, which must start with `{`.
 * Handles shorthand (`{ id, ... }`) and ignores member access (`session.id`), spread (`...entry`)
 * and nested values (depth > 1).
 */
function objectKeys(objText) {
  const keys = [];
  let depth = 0;
  let prev = '';
  let i = 0;
  while (i < objText.length) {
    const ch = objText[i];
    if (ch === '{' || ch === '(' || ch === '[') { depth += 1; prev = ch; i += 1; continue; }
    if (ch === '}' || ch === ')' || ch === ']') { depth -= 1; prev = ch; i += 1; continue; }
    if (depth === 1 && /[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < objText.length && /[A-Za-z0-9_$]/.test(objText[j])) j += 1;
      const ident = objText.slice(i, j);
      if (prev === '{' || prev === ',') {
        let k = j;
        while (k < objText.length && /\s/.test(objText[k])) k += 1;
        if (objText[k] === ':' || objText[k] === ',' || objText[k] === '}') keys.push(ident);
      }
      prev = 'A';
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) prev = ch;
    i += 1;
  }
  return keys;
}

/** 1-based line number of `index` in `text`. */
function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

/**
 * The parts of the server source, in loader order: `server.js` first, then every `.js` under
 * `server/` (recursively, name-sorted) — the same set `bin/ctm-server-source.js` assembles, read
 * from the tree so the census needs no manifest. Before the A4 split lands the directory does not
 * exist and this is exactly `['server.js']` — the single-file scan this census used to do.
 */
function serverSourceParts(root = ROOT) {
  const files = ['server.js'];
  const walkParts = (dir, prefix) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      /* expected: no server/ directory before the A4 split lands */
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory()) walkParts(path.join(dir, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(`${prefix}${entry.name}`);
    }
  };
  walkParts(path.join(root, 'server'), 'server/');
  return files;
}

/** The assembled server source: the parts above, joined the way the split loader concatenates them. */
function assembledServerSource(root = ROOT) {
  // A split entry with a manifest reads as its logical (pre-split) program -- the spelling the
  // ALLOWED_DYNAMIC rows name -- not the raw parts, whose cross-part calls carry the split's S./alias
  // spelling (design file-size cap + mechanical splitter). The tree-scan default (ROOT) only.
  const manifest = root === ROOT ? require('../../../tools/logical-source.js').manifestFor('packages/ctm/server.js') : null;
  if (manifest) {
    // The emitted files are replaced by the logical program; every OTHER server/ module (approvals.js,
    // boot.js, ...) still contributes its own text, in the same loader order as the unsplit walk.
    const emitted = new Set(manifest.files.map((rel) => rel.replace(/^packages\/ctm\//, '')));
    return [require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')]
      .concat(serverSourceParts(root).filter((rel) => rel !== 'server.js' && !emitted.has(rel)).map((rel) => fs.readFileSync(path.join(root, rel), 'utf8')))
      .join('\n');
  }
  return serverSourceParts(root)
    .map((rel) => fs.readFileSync(path.join(root, rel), 'utf8'))
    .join('\n');
}

/** rel path -> source text for everything the census reads: the assembled server source, then lib/**. */
function censusSources(root = ROOT) {
  const sources = { 'server.js': assembledServerSource(root) };
  const files = libFiles();
  const repoRoot = path.resolve(ROOT, '../..');
  const emitted = new Set();
  // The seven turn broadcasts and their existing dynamic-payload records belong to the
  // canonical logical entry. Its actual manifest members must not be counted a second time.
  for (const rel of files.filter((file) => /^lib\/[^/]+\/turn\.js$/.test(file))) {
    const entry = path.relative(repoRoot, path.join(ROOT, rel)).split(path.sep).join('/');
    const manifest = require('../../../tools/logical-source.js').manifestFor(entry, { root: repoRoot });
    if (!manifest) continue;
    assert.equal(manifest.entry, entry);
    assert.equal(manifest.files.filter((file) => file === entry).length, 1);
    sources[rel] = require('./helpers/source-slice').readLogicalSource(path.join(ROOT, rel));
    for (const member of manifest.files) emitted.add(path.relative(ROOT, path.join(repoRoot, member)).split(path.sep).join('/'));
  }
  for (const rel of files) if (!emitted.has(rel)) sources[rel] = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  return sources;
}

/**
 * The census over a `rel -> source` map: { offenders, matchedDynamic, inventory }. Pure text — the
 * two-part regression case below feeds it a simulated split, so the scan is the same code the tree
 * scan runs. Line numbers for a call that lives in a `server/` part are positions in the assembled
 * text (server.js first, so a call still in server.js keeps its own line number).
 */
function censusOf(sources) {
  const offenders = [];
  const matchedDynamic = new Set();
  const inventory = [];

  for (const rel of Object.keys(sources)) {
    const calls = scanSource(sources[rel]);
    let literal = 0;
    let dynamic = 0;
    for (const call of calls) {
      if (call.payloadMasked.startsWith('{')) {
        literal += 1;
        const keys = objectKeys(call.payloadMasked);
        if (!SESSION_KEYS.some((key) => keys.includes(key))) {
          offenders.push(`${rel}:${call.line} payload names no session: ${call.payloadText.slice(0, 80)}`);
        }
      } else {
        dynamic += 1;
        const allowed = ALLOWED_DYNAMIC.find((e) => e.file === rel && e.payloadText === call.payloadText);
        if (allowed) matchedDynamic.add(allowed);
        else offenders.push(`${rel}:${call.line} payload names no session: ${call.payloadText.slice(0, 80)}`);
      }
    }
    console.log(`${rel}: ${calls.length} calls, ${literal} literal, ${dynamic} dynamic`);
    inventory.push({ rel, calls: calls.length, literal, dynamic });
  }
  return { offenders, matchedDynamic, inventory };
}

/** Every `broadcastToSession(...)` call in one source text: { line, payloadText, payloadMasked }. */
function scanSource(source) {
  const masked = maskNonCode(source);
  const calls = [];
  const re = /broadcastToSession\s*\(/g;
  let m = re.exec(masked);
  while (m !== null) {
    // The function DECLARATION (`function broadcastToSession(...)`) is not a call.
    const before = masked.slice(Math.max(0, m.index - 24), m.index);
    if (!/function\s+$/.test(before)) {
      const open = masked.indexOf('(', m.index);
      const close = matchParen(masked, open);
      if (close > open) {
        const args = splitArgs(masked, open + 1, close);
        const payload = args[args.length - 1];
        calls.push({
          line: lineOf(source, m.index),
          payloadText: source.slice(payload.start, payload.end).trim(),
          payloadMasked: masked.slice(payload.start, payload.end).trim(),
        });
      }
    }
    m = re.exec(masked);
  }
  return calls;
}

test('census: every broadcastToSession payload in server.js and lib/** names its session', () => {
  const sources = censusSources();
  const files = Object.keys(sources);
  const { offenders, matchedDynamic, inventory } = censusOf(sources);

  // The scan really did look at the tree (a broken walk must not read as a clean census).
  assert.ok(files.length > 50, `the census scanned ${files.length} files`);
  // The server source is one row ('server.js') holding server.js plus its split parts, so a
  // broadcast that moved into server/*.js still counts and this lookup can never be `undefined`.
  const server = inventory.find((r) => r.rel === 'server.js');
  assert.ok(server, 'the assembled server source is in the census');
  assert.ok(server.calls > 10, 'server.js and its split parts contribute their broadcasts to the census');
  // The turn module is brand-spelled (lib/memda/ in tools, lib/memda/ in the export), so match the
  // SHAPE — exactly one such module, exactly its 7 broadcasts — never the literal directory name.
  const turnRows = inventory.filter((r) => /^lib\/[^/]+\/turn\.js$/.test(r.rel));
  assert.equal(turnRows.length, 1, `exactly one lib/<brand>/turn.js is in the census (found ${turnRows.map((r) => r.rel).join(', ') || 'none'})`);
  assert.equal(turnRows[0].calls, 7, 'the turn module contributes its 7 broadcasts');
  const totalDynamic = inventory.reduce((n, r) => n + r.dynamic, 0);
  assert.ok(totalDynamic >= ALLOWED_DYNAMIC.length, `every allowlisted payload was reachable (${totalDynamic} dynamic calls found)`);

  // Every allowlisted reason must explain itself, and every entry must still match a call.
  for (const entry of ALLOWED_DYNAMIC) {
    assert.ok(entry.reason.length >= 20, `ALLOWED_DYNAMIC reason must be at least 20 chars: ${entry.file} / ${entry.payloadText}`);
  }
  const stale = ALLOWED_DYNAMIC.filter((e) => !matchedDynamic.has(e)).map((e) => `${e.file} payload=${e.payloadText}`);
  assert.deepEqual(stale, [], 'every ALLOWED_DYNAMIC entry must match at least one call (no stale entries)');

  for (const line of offenders) console.log(line);
  assert.deepEqual(offenders, [], 'every broadcastToSession payload must name its session');
});

// A4: the census must keep counting a broadcast after the split moves it out of the monolith. The
// regression it guards is exact: while the census read `['server.js', ...libFiles()]` alone, a thin
// server.js contributed ZERO calls — `inventory.find((r) => r.rel === 'server.js').calls > 10` stayed
// red (`TypeError: Cannot read properties of undefined (reading 'calls')` when even the file was gone).
test('a broadcast that moved into a server/*.js part is still counted (A4 split)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-split-'));
  try {
    fs.mkdirSync(path.join(dir, 'server'));
    fs.writeFileSync(path.join(dir, 'server.js'),
      "function boot(deps) { deps.broadcastToSession(deps.ws, { type: 'a', id: deps.session.id }); }\n");
    fs.writeFileSync(path.join(dir, 'server', 'approvals.js'),
      "function tick(deps) { deps.broadcastToSession(deps.ws, { type: 'b', ctmSessionId: deps.session.id }); }\n");

    // The part list the real census assembles: the thin base file AND the part that took a broadcast.
    assert.deepEqual(serverSourceParts(dir), ['server.js', 'server/approvals.js']);

    // Feed the census the two-part source: both broadcasts are counted, neither is an offender.
    const sources = Object.fromEntries(serverSourceParts(dir)
      .map((rel) => [rel, fs.readFileSync(path.join(dir, rel), 'utf8')]));
    const { inventory, offenders } = censusOf(sources);
    assert.equal(inventory.reduce((n, row) => n + row.calls, 0), 2,
      'both the base file and the moved part contribute their broadcast');
    assert.deepEqual(offenders, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
