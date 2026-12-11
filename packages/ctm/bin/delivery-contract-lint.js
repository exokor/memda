#!/usr/bin/env node
'use strict';

// Closed-set lint enforcing the delivery contract. No baseline file -- every
// check here is a fixed, closed set (a deleted identifier, a single `view` sender, a pinned
// keyframe-caller set, a pinned disposition enum, a frame-fanout choke point) that must never
// grow silently. Same CLI shape as ../../../tools/flag-lint.js; masks comments (not strings, so the
// `type: 'X'` literal checks still see their string content) with tools/lib/lint-mask.js.
//
// Seven checks:
//   1. Forbidden identifiers -- the addendum-proven-safe subset
//      of the forbidden-identifier list (composer-keystroke-hygiene.test.js). The full list also
//      names generic identifiers (visibleSessions, activeSessionId, clientVisibility,
//      resolveEffectiveClientVisibility, backgroundSessions, subscribedSessions,
//      _afterWarmSessionSelectionPaint) that collide with unrelated legitimate code elsewhere in
//      the tree (e.g. public/index.html's sidebar-list `visibleSessions` local, `activeSessionId`
//      wake-manifest field, `_afterWarmSessionSelectionPaint` itself is a still-live function) --
//      the addendum test already excluded those for the same reason; this lint follows that
//      precedent rather than reintroducing false positives on the current, correct tree.
//   2. Forbidden `type: 'X'` literals (set-visible/client-visibility/subscribe/unsubscribe) --
//      scoped to the `type:` wire-field pattern (not a bare string ban), which is what actually
//      distinguishes the deleted messages from unrelated string reuse (e.g. server.js's
//      _TERMINAL_PROTOCOL_MESSAGES validation Set, which legitimately lists 'subscribe' as a
//      still-recognized-but-unhandled wire name).
//   3. Single writer: exactly one `type: 'view'` in public/, inside `_declareView`, whose masked
//      body has no `try`, `requestAnimationFrame`, `setTimeout`, and at most 2 `if (` (the dedupe
//      check + the send() result check) -- and the ONE `_lastDeclaredView = ` (assignment, not
//      the `state._lastDeclaredView = ` mirror) in public/ is inside that same body.
//   4. Keyframe-request callers: `_requestStateSyncKeyframe(` call sites = exactly the pinned
//      Set, each pinned by FILE + ENCLOSING FUNCTION (config.keyframeCallers is
//      [{file, fn, count}]; a pinned function or file that is missing is a violation, and every
//      call in a pinned file must sit inside one of that file's pinned functions -- swapping a
//      retained site for a heal elsewhere in the same file fails). The raw
//      `type: 'keyframe-req'` sender scan is delegated to bin/keyframe-req-sender-lint.js,
//      which this lint requires to be present in lint/lint-chain.json (config.requiredChainLints).
//   5. `keyframe-request-status` disposition enum in lib/headless-term-service.js is exactly
//      {emitted, declined, unknown-session}. Every `disposition:`
//      value -- including a computed one (`a ? 'x' : 'y'`) -- must be built only from literals in
//      the enum; a value with no literal at all, or a missing file, is a violation.
//   6. Frame fan-out: the `if (msg.type === 'frame') { ... }` block in server.js never bypasses
//      `sendFrame(` with a raw `client.send(`/`_wsSend(client`; a missing file or anchor is a
//      violation; `channel: 'frame'` (the deleted admission-channel tag) occurs nowhere in
//      server.js/lib/public/workers.
//   7. Activation order: on each `config.s45Pairs` function, `_reserveColdSurfaceBootstrap(`
//      must occur, textually, before `_declareView('activate')` in the same body --
//      reserving after declaring reopens the race the base-transaction reservation exists to close).
//   8. Every call
//      that can reach a terminal keyframe request is pinned by FILE + ENCLOSING FUNCTION, the same
//      machinery as check 4:
//        - `config.recoveryCallers`: callers of `_requestStateSyncAuthoritativeRecovery(` -- a
//          plain count-based pin (no argument to classify), same shape as check 4.
//        - `config.restoreRequestCallers.{state,heal}`: callers of `_sendTerminalRestoreRequest(`
//          whose `type` argument is FUNNEL-SHAPED -- a string literal `'reflow'`/`'reconcile'`, or
//          any non-literal (computed) expression, since a computed value could resolve to either at
//          runtime and so must be provably confined to a pinned function. A literal `'snapshot'` or
//          `'attach'` argument is never funnel-shaped (those restore types never funnel)
//          and is excluded from scanning entirely -- it neither counts toward a pin nor can ever
//          violate one. `state` and `heal` are two pinned lists sharing one funnel-shaped-call-site
//          scan; `config.healMustBeEmpty` additionally requires `heal` empty.
//          A pin entry may carry an `anchor` override (e.g. `reflowBtn.onclick = function() {`) for
//          an anonymous function expression that `function ${fn}(` can't match.

const fs = require('node:fs');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask');
// server.js is an 82-line split entry LOADER, so reading it by path
// would scan 82 requires and miss every moved declaration -- including the frame fan-out body (now
// server/init/09.js) and the deleted-message reuse sites. readSplitSource() returns the whole split
// source for a loader and the file's own text on an unsplit tree; every check here is
// stripComments/regex based, so they are unaffected.
const { readSplitSource } = require('../lib/split-logical-source');

const ROOT = path.join(__dirname, '..');
const SOURCE_EXTENSIONS = new Set(['.html', '.js', '.cjs', '.mjs']);
const SCAN_DIRS = ['public', 'lib', 'workers'];
// lint/lint-chain.json rides along only so check 4 can assert the delegated keyframe-req sender
// lint is still wired into the chain (it contains no source the other checks could match).
const SCAN_FILES = ['server.js', 'lint/lint-chain.json'];

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function relFromRoot(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

function isExcluded(rel) {
  return rel.startsWith('tests/') || rel.startsWith('tests-integration/') || rel.startsWith('tests-e2e/')
    || rel.startsWith('docs/') || rel.startsWith('node_modules/');
}

// sources: Map<relativePathFromRoot, fileContents> -- lets tests drive a fixture tree without
// touching disk, and lets the CLI drive the real tree. `config` is optional (a fixture caller that
// passes none still gets the default config's extra files); it is read only to find
// `config.frameFanoutFile`.
function collectSources(config = loadConfig(path.join(ROOT, 'lint', 'delivery-contract.config.json'))) {
  const sources = new Map();
  for (const file of SCAN_FILES) {
    const full = path.join(ROOT, file);
    // SCAN_FILES' server.js entry is the split entry loader -- read the split source so
    // checkFrameFanout's `channel: 'frame'` reuse scan still covers the code the split moved into
    // server/state.js, server/parts/* and server/init/*.
    if (fs.existsSync(full)) sources.set(file, readSplitSource(full));
  }
  for (const dir of SCAN_DIRS) {
    for (const file of walk(path.join(ROOT, dir))) {
      sources.set(relFromRoot(file), fs.readFileSync(file, 'utf8'));
    }
  }
  // The frame fan-out choke point moved out of server.js into its own file, which no
  // SCAN_DIR covers (server/init/09.js, per lint/delivery-contract.config.json's frameFanoutFile).
  // Load it explicitly, or checkFrameFanout reports "file not found" and every check is red.
  const fanout = config && config.frameFanoutFile;
  if (fanout && !sources.has(fanout)) {
    const full = path.join(ROOT, fanout);
    if (fs.existsSync(full)) sources.set(fanout, readSplitSource(full));
  }
  return sources;
}

function lineOf(text, index) {
  if (index < 0) return -1;
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

// Finds `anchor` in the COMMENT-MASKED text (so an anchor quoted in a comment earlier
// in the file is never matched first), then walks forward to the first `{` and returns the
// matching brace's body [start, end) using the same masked copy for brace counting (so a `{`/`}`
// inside a comment can't desync the walk) -- offsets are 1:1 with the raw text since
// stripComments only ever replaces characters with spaces, never removes them.
// `precomputedMasked` lets a caller pass an ALREADY comment-masked copy of `text` (e.g. from the
// shared per-analyze()-call cache, or a warmMaskCache() a test built once) instead of paying to
// re-strip comments from a multi-MB file on every extractBody() call.
function extractBody(text, anchor, precomputedMasked) {
  const masked = precomputedMasked !== undefined ? precomputedMasked : stripComments(text);
  const anchorIndex = masked.indexOf(anchor);
  if (anchorIndex === -1) return null;
  const braceStart = masked.indexOf('{', anchorIndex);
  if (braceStart === -1) return null;
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < masked.length; i += 1) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end === -1) return null;
  return { start: anchorIndex, end, raw: text.slice(anchorIndex, end), masked: masked.slice(anchorIndex, end) };
}

// Comment-stripping every one of ~1000 files (public/index.html and server.js alone are ~5 MB
// combined) is the dominant cost of a full analyze() call; every check below needs the SAME
// masked text, so it is computed once per file and cached here rather than once per check.
function maskOf(cache, rel, text) {
  let masked = cache.get(rel);
  if (masked === undefined) {
    masked = stripComments(text);
    cache.set(rel, masked);
  }
  return masked;
}

// A fixture-driven test suite calls analyze() many times against
// mutations of the SAME ~1000-file real tree -- only 1-2 files differ per call. Without a way to
// carry the mask cache across calls, every one of those calls re-comment-strips the whole tree
// from scratch (public/index.html + server.js alone are ~5 MB), which is what made
// tests/geometry-claim-park-replay.test.js run 21-31s per file-level run (tools/deflake.sh x5:
// 5/5 pass, but 2/5 runs over 30s -- half the unit tier's 60s budget). warmMaskCache() lets a
// caller build the cache for the PRISTINE tree once, then delete only the mutated file(s) from a
// shallow clone before each analyze() call -- every unchanged file's mask is reused instead of
// recomputed. analyze() itself is unaffected (it still builds its own empty cache when none is
// passed, so the CLI and any caller not doing this still work exactly as before).
function warmMaskCache(sources) {
  const cache = new Map();
  for (const [rel, text] of sources) maskOf(cache, rel, text);
  return cache;
}

function checkForbiddenIdentifiers(sources, config, violations, cache) {
  const identifiers = config.forbiddenIdentifiers || [];
  for (const [rel, text] of sources) {
    if (isExcluded(rel)) continue;
    const masked = maskOf(cache, rel, text);
    for (const identifier of identifiers) {
      const re = new RegExp(`\\b${identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
      let m;
      while ((m = re.exec(masked))) {
        violations.push(`${rel}:${lineOf(text, m.index)}: forbidden identifier '${identifier}' (deleted)`);
      }
    }
  }
}

function checkForbiddenTypeLiterals(sources, config, violations, cache) {
  const literals = config.forbiddenTypeLiterals || [];
  for (const [rel, text] of sources) {
    if (isExcluded(rel)) continue;
    const masked = maskOf(cache, rel, text);
    for (const literal of literals) {
      const re = new RegExp(`type:\\s*['"]${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`, 'g');
      let m;
      while ((m = re.exec(masked))) {
        violations.push(`${rel}:${lineOf(text, m.index)}: forbidden wire message type '${literal}' (deleted)`);
      }
    }
  }
}

function checkSingleViewWriter(sources, config, violations, cache) {
  const viewFile = config.viewFile;
  const VIEW_RE = /type:\s*['"]view['"]/g;
  let total = 0;
  const hits = [];
  for (const [rel, text] of sources) {
    if (!rel.startsWith('public/')) continue;
    const masked = maskOf(cache, rel, text);
    let m;
    const re = new RegExp(VIEW_RE);
    while ((m = re.exec(masked))) {
      total += 1;
      hits.push({ rel, index: m.index, text });
    }
  }
  if (total !== 1) {
    violations.push(`type: 'view' occurs ${total} time(s) in public/ (expected exactly 1)`
      + (hits.length ? `; sites: ${hits.map(h => `${h.rel}:${lineOf(h.text, h.index)}`).join(', ')}` : ''));
    return;
  }
  const [hit] = hits;
  if (hit.rel !== viewFile) {
    violations.push(`${hit.rel}:${lineOf(hit.text, hit.index)}: the sole type: 'view' send must live in ${viewFile}`);
    return;
  }
  const body = extractBody(hit.text, config.declareViewAnchor, maskOf(cache, viewFile, hit.text));
  if (!body) {
    violations.push(`${viewFile}: could not locate ${config.declareViewAnchor}`);
    return;
  }
  if (hit.index < body.start || hit.index >= body.end) {
    violations.push(`${viewFile}:${lineOf(hit.text, hit.index)}: type: 'view' send must be inside _declareView`);
  }
  if (/\btry\s*\{/.test(body.masked)) violations.push(`${viewFile}: _declareView body must not contain try`);
  if (/requestAnimationFrame/.test(body.masked)) violations.push(`${viewFile}: _declareView body must not contain requestAnimationFrame`);
  if (/setTimeout/.test(body.masked)) violations.push(`${viewFile}: _declareView body must not contain setTimeout`);
  // The wake-subscription rules add exactly two window-hidden guards (skip the
  // WebGL upgrade on a failed hidden send; return before the local ledger on a hidden send).
  const ifCount = (body.masked.match(/\bif\s*\(/g) || []).length;
  if (ifCount > 4) {
    violations.push(`${viewFile}: _declareView body has ${ifCount} if ( conditions (expected <= 4: the dedupe check, the send() result check and the two window-hidden guards)`);
  }

  // _lastDeclaredView single writer: exactly one bare assignment (not `state._lastDeclaredView =`)
  // in public/, and it must sit inside this same _declareView body.
  const writeRe = new RegExp(config.lastDeclaredViewWriteRe, 'g');
  let writeTotal = 0;
  const writeHits = [];
  for (const [rel, text] of sources) {
    if (!rel.startsWith('public/')) continue;
    const masked = maskOf(cache, rel, text);
    let wm;
    const re = new RegExp(writeRe);
    while ((wm = re.exec(masked))) {
      // Exclude `state._lastDeclaredView = ` / `.foo._lastDeclaredView = ` -- a member write, not
      // the bare-identifier single-writer assignment this check pins.
      const before1 = masked.slice(Math.max(0, wm.index - 1), wm.index);
      if (before1 === '.') continue;
      // Exclude the `let _lastDeclaredView = { ids: new Set(), activeId: '' };` INITIAL
      // declaration -- the single-writer contract is about runtime reassignment, not the
      // starting value every socket begins with.
      const before8 = masked.slice(Math.max(0, wm.index - 8), wm.index);
      if (/\b(let|var)\s*$/.test(before8) || /\bconst\s*$/.test(masked.slice(Math.max(0, wm.index - 10), wm.index))) continue;
      writeTotal += 1;
      writeHits.push({ rel, index: wm.index, text });
    }
  }
  if (writeTotal !== 1) {
    violations.push(`_lastDeclaredView is written ${writeTotal} time(s) in public/ (expected exactly 1)`
      + (writeHits.length ? `; sites: ${writeHits.map(h => `${h.rel}:${lineOf(h.text, h.index)}`).join(', ')}` : ''));
    return;
  }
  const [writeHit] = writeHits;
  if (writeHit.rel !== viewFile || writeHit.index < body.start || writeHit.index >= body.end) {
    violations.push(`${writeHit.rel}:${lineOf(writeHit.text, writeHit.index)}: the sole _lastDeclaredView writer must be _declareView`);
  }
}

function _callSites(masked, callRe) {
  const sites = [];
  const re = new RegExp(callRe);
  let m;
  while ((m = re.exec(masked))) {
    const before = masked.slice(Math.max(0, m.index - 9), m.index);
    if (/function\s*$/.test(before)) continue; // the definition itself (runtime-16.js), not a caller
    sites.push(m.index);
  }
  return sites;
}

function checkKeyframeCallers(sources, config, violations, cache) {
  const CALL_RE = /_requestStateSyncKeyframe\(/g;
  const pins = config.keyframeCallers || [];
  const pinnedFiles = new Map(); // file -> [{ fn, count, body }]
  for (const { file, fn, count } of pins) {
    const text = sources.get(file);
    if (text === undefined) {
      violations.push(`${file}: expected ${count} _requestStateSyncKeyframe( call site(s) in ${fn}, file not found`);
      continue;
    }
    const masked = maskOf(cache, file, text);
    const body = extractBody(text, `function ${fn}(`, masked);
    if (!body) {
      violations.push(`${file}: pinned keyframe caller function ${fn} not found`);
      continue;
    }
    if (!pinnedFiles.has(file)) pinnedFiles.set(file, []);
    pinnedFiles.get(file).push({ fn, count, body });
  }
  for (const [file, entries] of pinnedFiles) {
    const text = sources.get(file);
    const sites = _callSites(maskOf(cache, file, text), CALL_RE);
    for (const { fn, count, body } of entries) {
      const inside = sites.filter((index) => index >= body.start && index < body.end).length;
      if (inside !== count) {
        violations.push(`${file}: expected exactly ${count} _requestStateSyncKeyframe( call site(s) in ${fn}, found ${inside}`);
      }
    }
    for (const index of sites) {
      if (entries.some(({ body }) => index >= body.start && index < body.end)) continue;
      violations.push(`${file}:${lineOf(text, index)}: _requestStateSyncKeyframe( caller outside the pinned functions (${entries.map((e) => e.fn).join(', ')})`);
    }
  }
  for (const [rel, text] of sources) {
    if (!rel.startsWith('public/') || pinnedFiles.has(rel) || pins.some((p) => p.file === rel)) continue;
    for (const index of _callSites(maskOf(cache, rel, text), CALL_RE)) {
      violations.push(`${rel}:${lineOf(text, index)}: unexpected _requestStateSyncKeyframe( caller outside the pinned function set`);
    }
  }
  // Raw `type: 'keyframe-req'` senders are bin/keyframe-req-sender-lint.js's job; this lint only
  // proves that delegate is still wired into the chain.
  const chain = sources.get('lint/lint-chain.json');
  for (const required of config.requiredChainLints || []) {
    if (chain === undefined || !chain.includes(`"${required}"`)) {
      violations.push(`lint/lint-chain.json: required delegate lint ${required} is not in the lint chain`);
    }
  }
}

// pin.anchor lets a pin target an anonymous function expression (e.g.
// `reflowBtn.onclick = function() {`) that `function ${fn}(` can't match; default is the same
// `function ${fn}(` anchor check 4 (checkKeyframeCallers) uses.
function _pinAnchor(pin) {
  return pin.anchor || `function ${pin.fn}(`;
}

// Shared by checkRecoveryCallers and checkRestoreRequestCallers: locate each pinned function's
// body once (a missing anchor is a violation, not a silent skip).
function _resolvePinnedBodies(sources, cache, pins, violations, calleeLabel) {
  const pinnedFiles = new Map(); // file -> [{ fn, count, body, ...rest }]
  for (const pin of pins) {
    const { file, fn, count } = pin;
    const text = sources.get(file);
    if (text === undefined) {
      violations.push(`${file}: expected ${count} ${calleeLabel} call site(s) in ${fn}, file not found`);
      continue;
    }
    const masked = maskOf(cache, file, text);
    const body = extractBody(text, _pinAnchor(pin), masked);
    if (!body) {
      violations.push(`${file}: pinned ${calleeLabel} caller function ${fn} not found (pin is stale)`);
      continue;
    }
    if (!pinnedFiles.has(file)) pinnedFiles.set(file, []);
    pinnedFiles.get(file).push({ ...pin, body });
  }
  return pinnedFiles;
}

// recoveryCallers: a plain count-based pin on `_requestStateSyncAuthoritativeRecovery(`
// callers -- no argument to classify, so this reuses check 4's exact shape via _callSites.
function checkRecoveryCallers(sources, config, violations, cache) {
  const CALL_RE = /_requestStateSyncAuthoritativeRecovery\(/g;
  const pins = config.recoveryCallers || [];
  const pinnedFiles = _resolvePinnedBodies(sources, cache, pins, violations, '_requestStateSyncAuthoritativeRecovery(');
  for (const [file, entries] of pinnedFiles) {
    const text = sources.get(file);
    const sites = _callSites(maskOf(cache, file, text), CALL_RE);
    for (const { fn, count, body } of entries) {
      const inside = sites.filter((index) => index >= body.start && index < body.end).length;
      if (inside !== count) {
        violations.push(`${file}: expected exactly ${count} _requestStateSyncAuthoritativeRecovery( call site(s) in ${fn}, found ${inside}`);
      }
    }
    for (const index of sites) {
      if (entries.some(({ body }) => index >= body.start && index < body.end)) continue;
      violations.push(`${file}:${lineOf(text, index)}: _requestStateSyncAuthoritativeRecovery( caller outside the pinned recovery functions (${entries.map((e) => e.fn).join(', ')})`);
    }
  }
  for (const [rel, text] of sources) {
    if (!rel.startsWith('public/') || pinnedFiles.has(rel) || pins.some((p) => p.file === rel)) continue;
    for (const index of _callSites(maskOf(cache, rel, text), CALL_RE)) {
      violations.push(`${rel}:${lineOf(text, index)}: unexpected _requestStateSyncAuthoritativeRecovery( caller outside the pinned recovery set`);
    }
  }
}

// Balanced-paren, string-aware argument splitter for a call whose opening `(` is at
// `masked[openParenIndex]`. Works on the comment-masked text (a `{`/`}`/`,` inside a string is
// never miscounted because quotes are tracked, and stripComments only ever blanks comments, never
// strings). Returns the raw (unterminated-safe) argument texts in order.
function _extractCallArgs(masked, openParenIndex) {
  const args = [];
  let depth = 0;
  let start = openParenIndex + 1;
  let inStr = null;
  for (let i = openParenIndex; i < masked.length; i += 1) {
    const c = masked[i];
    if (inStr) {
      if (c === '\\') { i += 1; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth += 1; continue; }
    if (c === ')' || c === ']' || c === '}') {
      if (c === ')' && depth === 1) { args.push(masked.slice(start, i)); return args; }
      depth -= 1;
      continue;
    }
    if (c === ',' && depth === 1) { args.push(masked.slice(start, i)); start = i + 1; }
  }
  return args; // unterminated call (shouldn't happen on real source) -- best-effort
}

// restoreRequestCallers: a `_sendTerminalRestoreRequest(` call is
// FUNNEL-SHAPED -- and so must be pinned in `state` or `heal` -- when its `type` argument is the
// string literal 'reflow'/'reconcile', OR any non-literal (computed) expression (a computed value
// could resolve to either at runtime, so it must be provably confined to a pinned function; "no
// computed types" outside a pin is the anti-goal this exists to catch). A literal 'snapshot' or
// 'attach' argument never funnels and is excluded from scanning entirely.
// A pure `'reflow'`/`'reconcile'` literal funnels (computed: false). A computed expression whose
// possible string literals are ALL non-funnel (e.g. `needsAttach ? 'attach' : 'snapshot'`) never
// funnels either -- every branch it can produce is out of scope, same as a bare 'snapshot' literal.
// Anything else -- a computed expression that CAN produce 'reflow'/'reconcile' (e.g.
// `repairWithComposedReflow ? 'reflow' : 'reconcile'`), or a bare variable/expression with no
// string literal at all (unknowable statically) -- funnels and must be pinned (computed: true).
function _classifyRestoreTypeArg(typeArg) {
  const trimmed = typeArg.trim();
  const literals = [...trimmed.matchAll(/['"]([^'"]*)['"]/g)].map((x) => x[1]);
  if (literals.length > 0 && literals.every((l) => l !== 'reflow' && l !== 'reconcile')) {
    return { funnel: false };
  }
  const isPureLiteral = /^['"][^'"]*['"]$/.test(trimmed);
  return { funnel: true, computed: !isPureLiteral };
}

// A bare identifier type argument (e.g. `_sendTerminalRestoreRequest(id, messageType, {...})`)
// carries no string literal of its own to classify. Resolve it to its nearest preceding
// `const/let/var NAME = <expr>;` in the SAME file (masked text is whole-file, so this is a
// same-scope-or-outer heuristic, not full data flow -- deliberately simple, keeping it
// simple: the one real site this matters for, runtime-13.js's
// `const messageType = s.needsAttach ? 'attach' : 'snapshot';`, is a same-function local two
// lines above its call) and classify THAT expression's literals instead.
function _resolveTypeArgText(masked, callIndex, argText) {
  const trimmed = argText.trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) return argText; // not a bare identifier
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+${trimmed}\\s*=\\s*([^;]+);`, 'g');
  let m;
  let resolved = null;
  while ((m = declRe.exec(masked))) {
    if (m.index >= callIndex) break; // matches occur in increasing index order
    resolved = m[1];
  }
  return resolved !== null ? resolved : argText;
}

function _restoreFunnelSites(masked) {
  const CALL_RE = /_sendTerminalRestoreRequest\(/g;
  const sites = [];
  let m;
  while ((m = CALL_RE.exec(masked))) {
    const before = masked.slice(Math.max(0, m.index - 9), m.index);
    if (/function\s*$/.test(before)) continue; // the definition itself, not a caller
    const openParen = m.index + m[0].length - 1;
    const args = _extractCallArgs(masked, openParen);
    const typeArg = _resolveTypeArgText(masked, m.index, args[1] || '');
    const classified = _classifyRestoreTypeArg(typeArg);
    if (!classified.funnel) continue; // snapshot/attach/etc: never funnels
    sites.push({ index: m.index, computed: classified.computed });
  }
  return sites;
}

function checkRestoreRequestCallers(sources, config, violations, cache) {
  const cfg = config.restoreRequestCallers || {};
  const statePins = cfg.state || [];
  const healPins = cfg.heal || [];
  if (config.healMustBeEmpty && healPins.length > 0) {
    violations.push(`restoreRequestCallers.heal must be empty (config.healMustBeEmpty is true); found ${healPins.length} entrie(s)`);
  }
  const allPins = [...statePins.map((p) => ({ ...p, group: 'state' })), ...healPins.map((p) => ({ ...p, group: 'heal' }))];
  const pinnedFiles = _resolvePinnedBodies(sources, cache, allPins, violations, "_sendTerminalRestoreRequest( funnel");
  for (const [file, entries] of pinnedFiles) {
    const text = sources.get(file);
    const sites = _restoreFunnelSites(maskOf(cache, file, text));
    for (const { fn, count, body, group } of entries) {
      const inside = sites.filter((s) => s.index >= body.start && s.index < body.end).length;
      if (inside !== count) {
        violations.push(`${file}: expected exactly ${count} funnel-shaped _sendTerminalRestoreRequest( call site(s) in ${fn} (${group}), found ${inside}`);
      }
    }
    for (const s of sites) {
      if (entries.some(({ body }) => s.index >= body.start && s.index < body.end)) continue;
      const shape = s.computed ? 'computed' : "literal 'reflow'/'reconcile'";
      violations.push(`${file}:${lineOf(text, s.index)}: ${shape} _sendTerminalRestoreRequest( type argument outside the pinned functions (${entries.map((e) => e.fn).join(', ')})`);
    }
  }
  for (const [rel, text] of sources) {
    if (!rel.startsWith('public/') || pinnedFiles.has(rel) || allPins.some((p) => p.file === rel)) continue;
    for (const s of _restoreFunnelSites(maskOf(cache, rel, text))) {
      const shape = s.computed ? 'computed' : "literal 'reflow'/'reconcile'";
      violations.push(`${rel}:${lineOf(text, s.index)}: unexpected ${shape} _sendTerminalRestoreRequest( caller outside the pinned funnel set`);
    }
  }
}

// Print the pinned set grouped by callee and function.
function printPinnedSet(config) {
  console.log('[delivery-contract-lint] pinned funnel-reaching call sites:');
  console.log(`  _requestStateSyncKeyframe( (${(config.keyframeCallers || []).length} function(s)):`);
  for (const { file, fn, count } of config.keyframeCallers || []) console.log(`    ${file} :: ${fn} (${count})`);
  console.log(`  _requestStateSyncAuthoritativeRecovery( (${(config.recoveryCallers || []).length} function(s)):`);
  for (const { file, fn, count } of config.recoveryCallers || []) console.log(`    ${file} :: ${fn} (${count})`);
  const restore = config.restoreRequestCallers || {};
  console.log(`  _sendTerminalRestoreRequest( state (${(restore.state || []).length} function(s)):`);
  for (const { file, fn, count } of restore.state || []) console.log(`    ${file} :: ${fn} (${count})`);
  console.log(`  _sendTerminalRestoreRequest( heal (${(restore.heal || []).length} function(s)):`);
  for (const { file, fn, count } of restore.heal || []) console.log(`    ${file} :: ${fn} (${count})`);
}

function checkDispositionEnum(sources, config, violations, cache) {
  const text = sources.get(config.dispositionFile);
  if (text === undefined) {
    violations.push(`${config.dispositionFile}: file not found (the pinned disposition enum lives here)`);
    return;
  }
  const masked = maskOf(cache, config.dispositionFile, text);
  const allowed = new Set(config.dispositionAllowed || []);
  // The whole value expression up to the next `,` / `}` / newline, so a computed value
  // (`delivered ? 'emitted' : 'declined'`) is checked literal by literal, never skipped.
  const re = /\bdisposition\s*:\s*([^,}\n]+)/g;
  let m;
  while ((m = re.exec(masked))) {
    const literals = [...m[1].matchAll(/['"]([^'"]*)['"]/g)].map((x) => x[1]);
    if (!literals.length) {
      violations.push(`${config.dispositionFile}:${lineOf(text, m.index)}: disposition value '${m[1].trim()}' is not built from enum literals {${[...allowed].join(', ')}}`);
      continue;
    }
    for (const literal of literals) {
      if (!allowed.has(literal)) {
        violations.push(`${config.dispositionFile}:${lineOf(text, m.index)}: disposition '${literal}' outside the pinned enum {${[...allowed].join(', ')}}`);
      }
    }
  }
}

function checkFrameFanout(sources, config, violations, cache) {
  const text = sources.get(config.frameFanoutFile);
  if (text === undefined) {
    violations.push(`${config.frameFanoutFile}: file not found (the frame fan-out choke point lives here)`);
  } else {
    const body = extractBody(text, config.frameFanoutAnchor, maskOf(cache, config.frameFanoutFile, text));
    if (!body) {
      violations.push(`${config.frameFanoutFile}: frame fan-out anchor ${JSON.stringify(config.frameFanoutAnchor)} not found (renaming it must not disable this check)`);
    } else {
      if (/client\.send\(/.test(body.masked)) {
        violations.push(`${config.frameFanoutFile}: frame fan-out body must route through sendFrame(), not client.send( directly`);
      }
      if (/_wsSend\(\s*client\b/.test(body.masked)) {
        violations.push(`${config.frameFanoutFile}: frame fan-out body must route through sendFrame(), not _wsSend(client directly`);
      }
    }
  }
  for (const [rel, fileText] of sources) {
    if (isExcluded(rel)) continue;
    const masked = maskOf(cache, rel, fileText);
    const re = /channel:\s*['"]frame['"]/g;
    let m;
    while ((m = re.exec(masked))) {
      violations.push(`${rel}:${lineOf(fileText, m.index)}: 'channel: frame' admission tag was deleted and must not return`);
    }
  }
}

// On
// EACH activation path named in config.s45Pairs, the cold-surface base transaction must be
// RESERVED (`_reserveColdSurfaceBootstrap(`) before the view is declared (`_declareView('activate')`)
// -- textually, in the SAME function body -- so the keyframes the declaration triggers are gated
// by the transaction instead of applying as 'unmanaged'. Missing either call, or having them in
// the wrong order, reopens the activation race.
function checkS45Order(sources, config, violations, cache) {
  const RESERVE_CALL = '_reserveColdSurfaceBootstrap(';
  const DECLARE_CALL = "_declareView('activate')";
  for (const { file, reserveFn } of config.s45Pairs || []) {
    const text = sources.get(file);
    if (text === undefined) {
      violations.push(`${file}: expected to find ${reserveFn}, file not found`);
      continue;
    }
    const body = extractBody(text, reserveFn, maskOf(cache, file, text));
    if (!body) {
      violations.push(`${file}: could not locate ${reserveFn}`);
      continue;
    }
    const reserveIndex = body.masked.indexOf(RESERVE_CALL);
    const declareIndex = body.masked.indexOf(DECLARE_CALL);
    if (reserveIndex === -1) {
      violations.push(`${file}:${lineOf(text, body.start)}: ${reserveFn} must call ${RESERVE_CALL} before declaring the view`);
      continue;
    }
    if (declareIndex === -1) {
      violations.push(`${file}:${lineOf(text, body.start)}: ${reserveFn} must call ${DECLARE_CALL}`);
      continue;
    }
    if (reserveIndex >= declareIndex) {
      violations.push(`${file}:${lineOf(text, body.start + declareIndex)}: ${reserveFn} must reserve the base transaction (${RESERVE_CALL}) BEFORE declaring the view (${DECLARE_CALL})`);
    }
  }
}

// sources: Map<relPath, text>. `precomputedCache` (optional): a Map<rel, maskedText> from
// warmMaskCache(), e.g. a shallow clone of the pristine tree's cache with only the mutated
// file(s) deleted -- see warmMaskCache()'s comment for why a fixture-heavy caller wants this.
// Returns { violations, ok }.
function analyze(sources, config, precomputedCache) {
  const violations = [];
  const cache = precomputedCache instanceof Map ? precomputedCache : new Map(); // rel -> comment-masked text, shared by every check below
  checkForbiddenIdentifiers(sources, config, violations, cache);
  checkForbiddenTypeLiterals(sources, config, violations, cache);
  checkSingleViewWriter(sources, config, violations, cache);
  checkKeyframeCallers(sources, config, violations, cache);
  checkRecoveryCallers(sources, config, violations, cache);
  checkRestoreRequestCallers(sources, config, violations, cache);
  checkDispositionEnum(sources, config, violations, cache);
  checkFrameFanout(sources, config, violations, cache);
  checkS45Order(sources, config, violations, cache);
  return { violations, ok: violations.length === 0 };
}

function loadConfig(configPath) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function main() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--config');
  const configPath = path.resolve(idx >= 0 ? args[idx + 1] : path.join(ROOT, 'lint', 'delivery-contract.config.json'));
  const config = loadConfig(configPath);
  const sources = collectSources(config);
  const result = analyze(sources, config);
  if (!result.ok) {
    console.error('[delivery-contract-lint] FAIL');
    for (const violation of result.violations) console.error(`  ${violation}`);
    process.exit(1);
  }
  console.log(`[delivery-contract-lint] OK -- ${sources.size} file(s) scanned, delivery contract intact`);
  printPinnedSet(config);
}

if (require.main === module) main();

module.exports = { analyze, collectSources, extractBody, loadConfig, relFromRoot, warmMaskCache };
