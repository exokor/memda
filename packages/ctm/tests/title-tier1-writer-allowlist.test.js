'use strict';

// The TIER-1 (user-named) title writer ratchet.
//
// Tier 1 (`ctm_sessions.user_renamed = 1`, `title_source = 'user'`, `title_status =
// 'user_renamed'`) is written ONLY by (a) the rename op, (b) a brand-new create carrying an
// explicit client title under the brand-new-create gate, and (c) the Memda twin under the same gate.
// Value-based inference (`promoteStartupTaskTitleIfUserNamed`, `repairSessionTitlesFromStartupTasks`,
// `isUserSessionTitleCandidate`) was deleted. This test freezes the remaining writer set so
// a NEW writer cannot appear silently.
//
// What it scans (compile-time source text in `lib/**`, `workers/**`, `server/**`, `db.js`,
// `server.js`) after masking strings and comments (tools/lib/lint-mask.js `maskNonCode` preserves every
// offset, so a masked index can be read back from the raw source):
//   1. every `setSessionTitleNew(…, <tier flag> …)` call and its legacy alias name
//      `setSessionTitle(…)` (db.js forwards one to the other, so the alias is not a way around this
//      list). The third argument is the tier flag; a call whose third argument is the literal
//      `false` (or absent) writes tier 2/3 and is NOT a tier-1 writer. The db-owner op-dispatch
//      form — `dispatchOwnerMutation(db, 'setSessionTitleNew', [id, title, flag], …)` — is a
//      separate pass, because its op name is a string literal that masking erases.
//   2. every object literal carrying a `userRenamed:` key, or a `titleSource:` key whose value
//      mentions `'user'`, that flows into `upsertSession` / `createSessionWithStartupTask(…WithRetry)`
//      — either as a call argument (including as a property of the argument object, e.g.
//      `sessionData: {…}`) or as a same-function variable spread into such a call.
//   3. every SQL string literal that sets `user_renamed = 1` as a CONSTANT inside an
//      `UPDATE`/`INSERT`, scanned on the comment-stripped source in a separate pass because the
//      SQL lives inside a string that masking erases.
//
// The found set must equal `TIER1_WRITERS` below. A mismatch names the added/removed writer (file,
// line, enclosing function, shape). Adding a legitimate writer means editing that map with a
// one-line justification — that edit is the review checkpoint.
//
// KNOWN LIMITS (mirrors the stated limit of bin/provider-state-write-lint.js): this is a
// text-level scanner, not a parser. An INDIRECT tier-1 write — a helper that receives a flag and
// forwards it under another name, an op name built from a variable, or an in-memory response-cache
// patch (`row.user_renamed = 1` in server.js `_patchRecentSessionTitleCaches`, which mirrors an
// already-persisted rename and writes no row) — is NOT a site here. A writer moved into a new
// function DOES fail (cheap false positive); a helper-mediated write can be missed (documented).
//
// Tier: UNIT, pure — no DB, no server boot, no port, no PTY. Reads source files only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { maskNonCode, stripComments } = require('../../../tools/lib/lint-mask');

const CTM_ROOT = path.join(__dirname, '..');
const SCAN_DIRS = ['lib', 'workers', 'server'];
// A source read built from a path goes through the logical-source reader;
// an unsplit file (or an override outside the repo) still reads as the plain file.
const readRepoSource = (absPath) => require('./helpers/source-slice').readLogicalSource(
  path.relative(path.resolve(__dirname, '..', '..', '..'), absPath).split(path.sep).join('/'));
const SCAN_FILES = ['db.js', 'server.js'];
const UPSERT_NAMES = new Set(['upsertSession', 'createSessionWithStartupTask', 'createSessionWithStartupTaskWithRetry']);

// ---------------------------------------------------------------------------------------------
// Offset-preserving text helpers (masked text keeps every code offset stable).

function matchingDelimiter(text, openIndex, open, close) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function lineAt(source, index) {
  return source.slice(0, index).split('\n').length;
}

// Named-function ranges (the same heuristic as ../../tools/lint-model-facts.js): `function NAME(...) {}`,
// `const/let/var NAME = [(]…) => {}`, `NAME = function () {}`, and line-anchored object-method
// shorthand `NAME(...) {`. Callers pass masked text, so a comment cannot look like a declaration.
const METHOD_SHORTHAND_EXCLUDED_NAMES = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'do', 'else', 'function', 'return', 'with',
  'try', 'new', 'typeof', 'delete', 'void', 'yield', 'await', 'case', 'default',
  'instanceof', 'in', 'of', 'throw', 'const', 'let', 'var', 'class', 'super', 'finally',
]);

function findFunctionRanges(masked) {
  const ranges = [];
  const push = (name, declIndex) => {
    const parenOpen = masked.indexOf('(', declIndex);
    if (parenOpen < 0) return;
    const parenClose = matchingDelimiter(masked, parenOpen, '(', ')');
    if (parenClose < 0) return;
    let cursor = parenClose + 1;
    while (/\s/.test(masked[cursor] || '')) cursor += 1;
    if (masked[cursor] !== '{') return;
    const bodyEnd = matchingDelimiter(masked, cursor, '{', '}');
    if (bodyEnd < 0) return;
    ranges.push({ name, start: declIndex, end: bodyEnd });
  };

  let match;
  const declRe = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = declRe.exec(masked))) push(match[1], match.index);

  const assignRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*\*?\s*[A-Za-z_$]*\s*)?\(/g;
  while ((match = assignRe.exec(masked))) push(match[1], match.index);

  const methodRe = /^[ \t]*(?:async\s+)?(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/gm;
  while ((match = methodRe.exec(masked))) {
    if (METHOD_SHORTHAND_EXCLUDED_NAMES.has(match[1])) continue;
    push(match[1], match.index);
  }
  return ranges;
}

function enclosingFunctionName(ranges, index) {
  let best = null;
  for (const range of ranges) {
    if (index >= range.start && index <= range.end) {
      if (!best || (range.end - range.start) < (best.end - best.start)) best = range;
    }
  }
  return best ? best.name : '(top-level)';
}

// ---------------------------------------------------------------------------------------------
// Shape (1): `setSessionTitleNew(id, title, <tier flag>)`.

// `setSessionTitleNew` plus its legacy alias name `setSessionTitle` (db.js forwards one to the
// other), so a caller cannot reach tier 1 through the alias without being listed here.
function scanSetSessionTitleCalls(masked) {
  const hits = [];
  const re = /\bsetSessionTitle(?:New)?\s*\(/g;
  let match;
  while ((match = re.exec(masked))) {
    if (/function\s*$/.test(masked.slice(Math.max(0, match.index - 12), match.index))) continue; // the definition itself
    const open = masked.indexOf('(', match.index);
    const close = matchingDelimiter(masked, open, '(', ')');
    if (close < 0) continue;
    const args = splitTopLevel(masked.slice(open + 1, close));
    if (args.length < 3) continue; // default userRenamed = false → tier 2/3
    const flag = args[2].trim().replace(/\s+/g, ' ');
    if (flag === 'false') continue;
    hits.push({ index: match.index, kind: 'setSessionTitleNew call', detail: `flag=${flag}` });
  }
  return hits;
}

// Shape (1b): the db-owner op-dispatch form, whose op name is a string literal.
function scanSetSessionTitleDispatches(commentsStripped) {
  const hits = [];
  const re = /(['"])setSessionTitleNew\1\s*,\s*\[/g;
  let match;
  while ((match = re.exec(commentsStripped))) {
    const open = commentsStripped.indexOf('[', match.index);
    const close = matchingDelimiter(commentsStripped, open, '[', ']');
    if (close < 0) continue;
    const args = splitTopLevel(commentsStripped.slice(open + 1, close));
    if (args.length < 3) continue;
    const flag = args[2].trim().replace(/\s+/g, ' ');
    if (flag === 'false') continue;
    hits.push({ index: match.index, kind: 'dispatchOwnerMutation setSessionTitleNew', detail: `flag=${flag}` });
  }
  return hits;
}

// Shape (2): object literals with `userRenamed:` / `titleSource: …'user'…` fed into an upsert call.
const PROPERTY_KEY_RE = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*|'[^']*'|"[^"]*")\s*:/;
const STATEMENT_PREFIX_RE = /^\s*(?:const|let|var|return|if|for|while|switch|function|class|do|try|throw|break|continue)\b/;

function literalProperties(masked, open, close) {
  const props = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open + 1; index < close; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      props.push({ start, end: index });
      start = index + 1;
    }
  }
  props.push({ start, end: close });
  return props;
}

function scanUpsertTitleLiterals(source, masked) {
  const hits = [];
  const literalRe = /\{/g;
  let match;
  while ((match = literalRe.exec(masked))) {
    const open = match.index;
    const close = matchingDelimiter(masked, open, '{', '}');
    if (close < 0) continue;
    const props = literalProperties(masked, open, close).filter((prop) => masked.slice(prop.start, prop.end).trim() !== '');
    if (!props.length) continue;
    const keyed = props.map((prop) => PROPERTY_KEY_RE.exec(masked.slice(prop.start, prop.end)));
    if (!keyed.some(Boolean)) continue; // not an object literal (a block / a bare expression)
    if (props.some((prop) => STATEMENT_PREFIX_RE.test(masked.slice(prop.start, prop.end)))) continue;

    let hasUserRenamed = false;
    let titleSourceIsUser = false;
    for (let index = 0; index < props.length; index += 1) {
      if (!keyed[index]) continue;
      const key = keyed[index][1].replace(/['"]/g, '');
      if (key === 'userRenamed') hasUserRenamed = true;
      if (key === 'titleSource') {
        const valueText = source.slice(props[index].start + keyed[index][0].length, props[index].end);
        if (/'user'|"user"/.test(valueText)) titleSourceIsUser = true;
      }
    }
    if (!hasUserRenamed && !titleSourceIsUser) continue;

    let target = null;
    for (const parenOpen of enclosingCallParens(masked, open)) {
      const callee = calleeNameBefore(masked, parenOpen);
      if (UPSERT_NAMES.has(callee)) {
        target = callee;
        break;
      }
    }
    if (!target) {
      const binding = bindingNameForLiteral(masked, open);
      if (binding && functionSpreadsIntoUpsert(masked, open, binding)) target = `${binding} spread`;
    }
    if (!target) continue;

    const shape = hasUserRenamed
      ? (titleSourceIsUser ? 'userRenamed + titleSource' : 'userRenamed')
      : 'titleSource';
    hits.push({ index: open, kind: `upsert object literal (${shape})`, detail: `-> ${target}` });
  }
  return hits;
}

function enclosingCallParens(masked, index) {
  const opens = [];
  for (let cursor = index; cursor >= 0 && opens.length < 8; cursor -= 1) {
    if (masked[cursor] !== '(') continue;
    if (matchingDelimiter(masked, cursor, '(', ')') > index) opens.push(cursor);
  }
  return opens;
}

function calleeNameBefore(masked, parenOpen) {
  let cursor = parenOpen - 1;
  while (cursor >= 0 && /\s/.test(masked[cursor])) cursor -= 1;
  const end = cursor + 1;
  while (cursor >= 0 && /[\w$.]/.test(masked[cursor])) cursor -= 1;
  const parts = masked.slice(cursor + 1, end).split('.');
  return parts[parts.length - 1] || '';
}

function bindingNameForLiteral(masked, index) {
  const before = masked.slice(Math.max(0, index - 120), index);
  const found = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
  return found ? found[1] : '';
}

function functionSpreadsIntoUpsert(masked, index, binding) {
  const ranges = findFunctionRanges(masked);
  const scope = ranges
    .filter((range) => index >= range.start && index <= range.end)
    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
  if (!scope) return false;
  const body = masked.slice(scope.start, scope.end + 1);
  const spreadRe = new RegExp(`\\.\\.\\.\\s*${binding}\\b`);
  const callRe = /\b(?:upsertSession|createSessionWithStartupTask|createSessionWithStartupTaskWithRetry)\s*\(/g;
  let match;
  while ((match = callRe.exec(body))) {
    const open = body.indexOf('(', match.index);
    const close = matchingDelimiter(body, open, '(', ')');
    if (close < 0) continue;
    if (spreadRe.test(body.slice(open + 1, close))) return true;
  }
  return false;
}

// Shape (3): a SQL string literal setting `user_renamed = 1` as a constant.
function scanConstantUserRenamedSql(source, commentsStripped) {
  const nonCode = maskNonCode(source);
  const hits = [];
  const re = /\buser_renamed\s*=\s*1\b/g;
  let match;
  while ((match = re.exec(commentsStripped))) {
    const index = match.index;
    if (source[index] === nonCode[index]) continue; // plain code, not string content
    const before = commentsStripped.slice(Math.max(0, index - 4000), index);
    if (!/\bUPDATE\b/i.test(before)) continue;
    hits.push({ index, kind: 'constant user_renamed = 1 SQL string', detail: '' });
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// The PROGRAM (rank 40) title writer ratchet. A title literal written with
// `titleIntent:'program'` (the create intent) or `source:'program'` (the /sa EM rename op) may
// appear ONLY in lane-launch, the delegate worker and program-ops (plus the writers that translate
// the intent, and the db-owner /sa rename op). A `program` writer outside lane-launch /
// delegate worker / program-ops fails the gate.
const PROGRAM_WRITER_CALLS = new Set([
  'setSessionTitleNew', 'renameSession', 'createSession', 'createSessionWithOrigin', 'upsertSession',
]);

function scanProgramTitleLiterals(source, masked) {
  const hits = [];
  const literalRe = /\{/g;
  let match;
  while ((match = literalRe.exec(masked))) {
    const open = match.index;
    const close = matchingDelimiter(masked, open, '{', '}');
    if (close < 0) continue;
    const props = literalProperties(masked, open, close).filter((prop) => masked.slice(prop.start, prop.end).trim() !== '');
    if (!props.length) continue;
    const keyed = props.map((prop) => PROPERTY_KEY_RE.exec(masked.slice(prop.start, prop.end)));
    if (!keyed.some(Boolean)) continue;
    if (props.some((prop) => STATEMENT_PREFIX_RE.test(masked.slice(prop.start, prop.end)))) continue;

    let programKey = '';
    let hasTitleKey = false;
    for (let index = 0; index < props.length; index += 1) {
      if (!keyed[index]) continue;
      const key = keyed[index][1].replace(/['"]/g, '');
      if (key === 'title') hasTitleKey = true;
      if (key !== 'source' && key !== 'titleSource' && key !== 'titleIntent') continue;
      const valueText = source.slice(props[index].start + keyed[index][0].length, props[index].end).trim();
      if (valueText === "'program'" || valueText === '"program"') programKey = key;
    }
    if (!programKey) continue;

    // Only a TITLE write counts — the literal is an argument to a known writer call, or it carries
    // a `title` key. (lib/program/lane-create.js's `{ value, source: 'program' }` is a lane-count
    // result, not a title, and is correctly excluded.)
    let inWriterCall = false;
    for (const parenOpen of enclosingCallParens(masked, open)) {
      if (PROGRAM_WRITER_CALLS.has(calleeNameBefore(masked, parenOpen))) { inWriterCall = true; break; }
    }
    if (!inWriterCall && !hasTitleKey) continue;
    hits.push({ index: open, kind: `program title write (${programKey}: 'program')`, detail: '' });
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Collect + key.

function scanSource(relativeFile, source) {
  const masked = maskNonCode(source);
  const commentsStripped = stripComments(source);
  const ranges = findFunctionRanges(masked);
  const raw = [
    ...scanSetSessionTitleCalls(masked),
    ...scanSetSessionTitleDispatches(commentsStripped),
    ...scanUpsertTitleLiterals(source, masked),
    ...scanConstantUserRenamedSql(source, commentsStripped),
  ];
  return raw
    .sort((a, b) => a.index - b.index)
    .map((hit) => ({
      file: relativeFile,
      fn: enclosingFunctionName(ranges, hit.index),
      line: lineAt(source, hit.index),
      kind: hit.kind,
      detail: hit.detail,
    }));
}

function listSourceFiles() {
  const files = [];
  for (const dir of SCAN_DIRS) {
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      }
    };
    walk(path.join(CTM_ROOT, dir));
  }
  for (const name of SCAN_FILES) files.push(path.join(CTM_ROOT, name));
  // A split entry (server.js, workers/db-owner-worker.js) is scanned as its logical program under the
  // entry's own key (readRepoSource -> readLogicalSource), so the files its split manifest lists are
  // not walked on their own as well -- each writer is counted once, under the entry.
  const manifests = require('../../../tools/logical-source.js').loadManifestIndex(path.resolve(__dirname, '..', '..', '..'));
  const emitted = new Set([...manifests.values()].flatMap((manifest) => manifest.files.filter((rel) => rel !== manifest.entry))
    .map((rel) => rel.replace(/^packages\/ctm\//, '')));
  return files.map((full) => path.relative(CTM_ROOT, full)).filter((rel) => !emitted.has(rel)).sort();
}

// Assigns each site its `<file>::<fn>#<ordinal>` key (ordinal counts sites inside that one
// function, top-to-bottom).
function assignWriterKeys(found) {
  const counters = new Map();
  return found.map((site) => {
    const base = `${site.file}::${site.fn}`;
    const ordinal = (counters.get(base) || 0) + 1;
    counters.set(base, ordinal);
    return { ...site, key: `${base}#${ordinal}` };
  });
}

let foundCache = null;

function collectTier1Writers() {
  if (foundCache) return foundCache;
  const found = [];
  for (const relativeFile of listSourceFiles()) {
    const source = readRepoSource(path.join(CTM_ROOT, relativeFile));
    found.push(...scanSource(relativeFile, source));
  }
  foundCache = assignWriterKeys(found);
  return foundCache;
}

// ---------------------------------------------------------------------------------------------
// The allowlist. key = `<file>::<enclosing function>#<ordinal>` (ordinal counts sites inside that
// one function, top-to-bottom); the value is the one-line justification.

const TIER1_WRITERS = Object.freeze({
  // --- (a): the rename op and its own value being forwarded. ---------------------------------
  'workers/db-owner-worker.js::_runOp#1':
    "(a) the rename op: db-owner's `renameSession` writes the user's trimmed title with the tier-1 flag (`setSessionTitleNew(sessionId, title, true)`) — the one place a rename grants tier 1. A program name takes the sibling `source:'program'` branch with the flag false, so it is not a tier-1 site.",
  'db.js::setSessionTitle#1':
    '(a) alias: the legacy in-process `setSessionTitle` name forwards `(id, title, userRenamed)` straight to `setSessionTitleNew`; it is the same primitive under another name, so its forwarding call is listed here.',
  'lib/session-create/response.js::installResponseRuntime#1':
    "(a) propagation: at session exit the row's OWN `{title, userRenamed}` (read back from the DB) is re-pointed onto the Claude Code session id, so the rename survives the JSONL-id bridge — the flag is read from the row, never inferred.",
  'server.js::_refreshMemdaSessionIndex#1':
    "(a)/(c) propagation: the Memda session-index refresh re-upserts the live session's own `title`/provenance; `session.userRenamed` is set true only by the rename handlers (`handleRename`, the rename POST, `_applyUserTitleToRecentApiSession`), so this forwards the rename op's result.",
  'server.js::_persistMemdaSessionModelPreference#1':
    "(a)/(c) propagation: the native Memda model-preference path re-upserts the same live session object's `title`/`userRenamed` (rename-op only), never a new tier-1 source.",
  'lib/session-jobs.js::registerSessionJobs#1':
    "(a) propagation: session relink re-points the OLD row's own `{title, userRenamed}` (read via `getSessionTitleNew`) onto the newly detected provider id; the flag comes from the row, so relink cannot mint tier 1.",
  // --- (b)/(c): a brand-new create with an explicit client title, under the brand-new-create gate.
  'lib/session-create/provider-process.js::createProviderSession#1':
    '(b) the provider create path: an explicit client title on a BRAND-NEW session (the brand-new-create gate — the whole block is omitted when `isResumeLaunch && existingTitle.title`, so a resume cannot reach it).',
  'lib/session-create/transcript.js::createMemdaSession#1':
    "(c) the Memda twin: same explicit-title create under the same gate (`preserveTitleProvenance` omits the title/provenance keys on a resume of a titled row).",
});

// The ratchet comparison itself, so the meta-tests below assert the same failure the allowlist
// test reports (not a re-implementation of it).
function writerSetDiff(foundKeys) {
  const unique = [...new Set(foundKeys)].sort();
  return {
    added: unique.filter((key) => !TIER1_WRITERS[key]),
    removed: Object.keys(TIER1_WRITERS).filter((key) => !unique.includes(key)),
  };
}

test('tier-1 writers equal the tier-1 allowlist', () => {
  const found = collectTier1Writers();
  const { added, removed } = writerSetDiff(found.map((site) => site.key));
  const addedDetail = found
    .filter((site) => added.includes(site.key))
    .map((site) => `  + ${site.key} — ${site.kind}${site.detail ? ` ${site.detail}` : ''} (line ${site.line})`);

  assert.deepEqual(
    { added, removed },
    { added: [], removed: [] },
    [
      'Tier-1 (user_named) writer set changed. The rule allows only: the rename op, a brand-new create',
      'with an explicit client title under the brand-new-create gate, and the Memda twin under the same gate.',
      addedDetail.length ? `New writer(s):\n${addedDetail.join('\n')}` : '',
      removed.length ? `Removed writer(s):\n${removed.map((key) => `  - ${key}`).join('\n')}` : '',
      'If the addition is legitimate, add it to TIER1_WRITERS in this file with a one-line',
      'justification; otherwise remove the write.',
    ].filter(Boolean).join('\n'),
  );
});

test('a new unlisted setSessionTitleNew(x, y, true) writer fails', () => {
  const synthetic = [
    "'use strict';",
    'function _unlistedWriter() {',
    '  db.setSessionTitleNew(x, y, true);',
    '}',
    '',
  ].join('\n');
  const sites = scanSource('synthetic/unlisted.js', synthetic);
  assert.equal(sites.length, 1, 'the scanner must find exactly the one call');
  assert.equal(sites[0].fn, '_unlistedWriter');

  const keys = [
    ...collectTier1Writers().map((site) => site.key),
    ...assignWriterKeys(sites).map((site) => site.key),
  ];
  const { added } = writerSetDiff(keys);
  assert.deepEqual(added, ['synthetic/unlisted.js::_unlistedWriter#1'], 'the ratchet must fail and name the new writer');
});

test('a writer added to a real scanned file fails with that file name', () => {
  const relativeFile = 'lib/session-create/response.js';
  const source = readRepoSource(path.join(CTM_ROOT, relativeFile));
  const patched = `${source}\nfunction _brandNewWriter() {\n  db.setSessionTitleNew(a, b, true);\n}\n`;
  const sites = assignWriterKeys(scanSource(relativeFile, patched));
  const { added } = writerSetDiff(sites.map((site) => site.key));
  assert.ok(
    added.includes(`${relativeFile}::_brandNewWriter#1`),
    `expected the new writer ${relativeFile}::_brandNewWriter#1, got ${JSON.stringify(added)}`,
  );
});

test('a tier-2/3 write (literal false, or no flag) is not a tier-1 site', () => {
  const synthetic = [
    'function _tier3() {',
    '  db.setSessionTitleNew(id, name, false, providerTitleMeta(provider));',
    '}',
    'function _tier2Default() {',
    '  db.setSessionTitleNew(id, name);',
    '}',
    'function _dispatchTier3(dbModule, id, name) {',
    "  return dispatchOwnerMutation(dbModule, 'setSessionTitleNew', [id, name, false], 'x');",
    '}',
    '',
  ].join('\n');
  assert.deepEqual(scanSource('synthetic/tier3.js', synthetic), []);
});

test('a constant `UPDATE … user_renamed = 1` SQL string is detected (shape 3)', () => {
  const synthetic = [
    'function _rawSqlWriter(db, id, title) {',
    '  return db.prepare(`UPDATE ctm_sessions SET title = ?, user_renamed = 1 WHERE id = ?`).run(title, id);',
    '}',
    '',
  ].join('\n');
  const sites = scanSource('synthetic/raw-sql.js', synthetic);
  assert.equal(sites.length, 1);
  assert.match(sites[0].kind, /constant user_renamed = 1 SQL string/);
  assert.equal(sites[0].fn, '_rawSqlWriter');
});

// ---------------------------------------------------------------------------------------------
// The PROGRAM (rank 40) title writer ratchet. A program name is written with
// `titleIntent:'program'` (create intent) or `source:'program'` (the /sa EM rename op). The rule allows
// only the producers named here — the lane-launch spec, the delegate-worker spec and program-ops —
// plus db-owner's /sa rename op; anything else fails. (The two create translators,
// lib/session-create/provider-process.js and transcript.js, turn the intent into `titleSource:
// 'program'` through a ternary, not a literal, so they are not scanner sites; the intent producers
// above are what pins the source.)

const PROGRAM_WRITERS = Object.freeze({
  'lib/program/lane-launch.js::launchLaneSession#1':
    "Program producer: `launchLaneSession` stamps its createSession spec with `titleIntent: 'program'`, so the lane's program name is written at rank 40 (never rank 50).",
  'lib/program/program-ops.js::startProgram#1':
    "Program producer: the /sa EM flow calls `deps.renameSession({ …, source: 'program' })` — the program name is a rank-40 write, so a later user rename (rank 50) still wins.",
  'lib/session-create/delegate-worker.js::createWorkerSession#1':
    "Program producer: the delegate-worker create spec carries `titleIntent: 'program'`, so a delegated worker's program name is written at rank 40.",
  'workers/db-owner-worker.js::_runOp#1':
    "Program translator: db-owner's `renameSession` op writes `source:'program'` (status 'program_named', user_renamed 0) for a program name and the tier-1 branch for a user rename — the one place the /sa rename is applied.",
});

let programCache = null;

function collectProgramWriters() {
  if (programCache) return programCache;
  const found = [];
  for (const relativeFile of listSourceFiles()) {
    const source = readRepoSource(path.join(CTM_ROOT, relativeFile));
    const masked = maskNonCode(source);
    const ranges = findFunctionRanges(masked);
    const hits = scanProgramTitleLiterals(source, masked)
      .sort((a, b) => a.index - b.index)
      .map((hit) => ({
        file: relativeFile,
        fn: enclosingFunctionName(ranges, hit.index),
        line: lineAt(source, hit.index),
        kind: hit.kind,
        detail: '',
      }));
    found.push(...hits);
  }
  programCache = assignWriterKeys(found);
  return programCache;
}

test('program title writers equal the program allowlist', () => {
  const found = collectProgramWriters();
  const keys = [...new Set(found.map((site) => site.key))].sort();
  const added = keys.filter((key) => !PROGRAM_WRITERS[key]);
  const removed = Object.keys(PROGRAM_WRITERS).filter((key) => !keys.includes(key));
  const addedDetail = found
    .filter((site) => added.includes(site.key))
    .map((site) => `  + ${site.key} — ${site.kind} (line ${site.line})`);

  assert.deepEqual(
    { added, removed },
    { added: [], removed: [] },
    [
      'Program (rank-40) title writer set changed. The rule allows only the lane-launch spec, the',
      'delegate-worker spec, program-ops and db-owner’s /sa rename op.',
      addedDetail.length ? `New writer(s):\n${addedDetail.join('\n')}` : '',
      'If the addition is legitimate, add it to PROGRAM_WRITERS here with a one-line justification;',
      'otherwise remove the write.',
    ].filter(Boolean).join('\n'),
  );
});

test('program scan ignores the lane-count resolver’s `source: \'program\'`', () => {
  const synthetic = [
    "function _resolveLaneCounts() {",
    "  return { value: fromCharter, source: 'program' };",
    '}',
    '',
  ].join('\n');
  assert.deepEqual(scanProgramTitleLiterals(synthetic, maskNonCode(synthetic)), []);
});

test('program scan finds a stray program title write', () => {
  const synthetic = [
    'function _strayProgramWriter(db, id, name) {',
    "  return db.setSessionTitleNew(id, name, false, { source: 'program', status: 'program_named' });",
    '}',
    '',
  ].join('\n');
  const sites = scanProgramTitleLiterals(synthetic, maskNonCode(synthetic));
  assert.equal(sites.length, 1, 'the scanner must find the one program literal');
});

// ---------------------------------------------------------------------------------------------
// The old status word is gone, and the drift state is registered.

test('`user_named` no longer appears in lib/server/db/workers source', () => {
  const offenders = [];
  const scan = (full) => {
    const text = fs.readFileSync(full, 'utf8');
    if (/\buser_named\b/.test(text)) offenders.push(path.relative(CTM_ROOT, full));
  };
  for (const dir of ['lib', 'server', 'db', 'workers']) {
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) scan(full);
      }
    };
    walk(path.join(CTM_ROOT, dir));
  }
  for (const rel of SCAN_FILES) scan(path.join(CTM_ROOT, rel));
  assert.deepEqual(offenders, [], `\`user_named\` must be replaced by \`user_renamed\`; found in: ${offenders.join(', ')}`);
});

test("'drifted' is a TITLE_MIRROR_STATES member", () => {
  const text = fs.readFileSync(path.join(CTM_ROOT, 'db/init/02.js'), 'utf8');
  const assignment = /TITLE_MIRROR_STATES\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(text);
  assert.ok(assignment, 'TITLE_MIRROR_STATES assignment not found in db/init/02.js');
  assert.match(assignment[1], /'drifted'/, "'drifted' must be a mirror state");
});

// ---------------------------------------------------------------------------------------------
// The title path carries no model id. The model comes from the owner's stored
// task pick and nothing here names one — a literal model id in the generator or either caller would
// silently pin the pick (and would be the first thing to rot when the fleet's model list moves).
// Comments are masked before matching (the main-thread lint lesson: text in a JSDoc counts).

test('no-model-literal: lib/session-title/*.js and the two title callers name no model', () => {
  const dir = path.join(CTM_ROOT, 'lib', 'session-title');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).map((name) => path.join(dir, name));
  files.push(path.join(CTM_ROOT, 'server', 'boot.js'));
  files.push(path.join(CTM_ROOT, 'lib', 'api', 'session-messages', 'parts', '02-functions.js'));

  const MODEL_ID_RE = /claude-|gpt-|gemma|haiku|sonnet|opus|deepseek|glm/i;
  const offenders = [];
  for (const full of files) {
    const code = stripComments(fs.readFileSync(full, 'utf8'));
    const match = code.match(MODEL_ID_RE);
    if (match) offenders.push(`${path.relative(CTM_ROOT, full)}: ${match[0]}`);
  }
  assert.deepEqual(
    offenders,
    [],
    [
      'A model id literal must not appear in the title path: the owner\'s stored task pick decides.',
      ...offenders,
    ].join('\n'),
  );
});

// ---------------------------------------------------------------------------------------------
// No client precedence chain. Every session surface renders a payload's
// `titleView` through the ONE helper (public/js/core/session-selectors.js for the desktop, the titleView
// block of public/m/session-row.js for the phone). Comments are masked before matching (the main-thread
// lint lesson: prose in a JSDoc counts), and the phone's tmp/legacy reads are the same two files.
//
// This scan is deliberately narrow. `pickDisplayTitle` must not exist at all, and a `.aiTitle ||` /
// `.displayTitle ||` / `aiTitle ||` chain must not appear in client display code. The one permitted
// exception is the payload INGEST normaliser (camelCase-else-snake_case on a wire message), which picks
// no display precedence — it is allowlisted by line shape below with its reason.
//
// The phone renderer moved INTO session-row.js, so that whole file is exempt — the one chain
// line it now contains is a moved `legacyTitleView` legacy-field read (`s.displayTitle || s.display_title`;
// its sibling `card.aiTitle` read carries no `||`, so CHAIN_RE does not match it). Proved by a probe:
// with the file unexempted the only offenders in public/ are that line and the same two
// reads in session-selectors.js — zero elsewhere.
test('no client precedence chain: the deleted helpers are gone and no title chain remains in public/', () => {
  const publicDir = path.join(CTM_ROOT, 'public');
  const ALLOWED_FILES = new Set([
    path.join('public', 'js', 'core', 'session-selectors.js'),
    path.join('public', 'm', 'session-row.js'),
  ]);
  // The payload ingest normaliser: `msg.aiTitle || msg.ai_title` (a wire-shape read, not a display order).
  const INGEST_LINE_RE = /msg\.(?:aiTitle|displayTitle)\s*\|\|\s*msg\./;
  const CHAIN_RE = /\.aiTitle \|\||\.displayTitle \|\||aiTitle \|\|/;
  const DELETED = /_activeTitleFromRecentRow|_activeRuntimeTitleLooksUserNamed|activeSessionHasUserRenamedLabel|_stripProgramPrefixOnce/;

  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.js') && !entry.name.endsWith('.html')) continue;
      const rel = path.relative(CTM_ROOT, full);
      if (ALLOWED_FILES.has(rel)) continue;
      const masked = maskNonCode(fs.readFileSync(full, 'utf8'));
      masked.split('\n').forEach((line, i) => {
        if (DELETED.test(line)) offenders.push(`${rel}:${i + 1}: deleted title helper still referenced`);
        else if (/\bpickDisplayTitle\b/.test(line)) offenders.push(`${rel}:${i + 1}: pickDisplayTitle`);
        else if (CHAIN_RE.test(line) && !INGEST_LINE_RE.test(line)) offenders.push(`${rel}:${i + 1}: title precedence chain`);
      });
    }
  };
  walk(publicDir);
  assert.deepEqual(
    offenders,
    [],
    [
      'A client surface must render titleView through the one helper, never re-derive the order.',
      'If this is a legitimate non-display read, add it to this test with a reason — never widen the regex.',
      ...offenders,
    ].join('\n'),
  );
});
