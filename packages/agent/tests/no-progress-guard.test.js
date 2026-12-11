'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  toolCallSignature,
  createNoProgressGuard,
  buildBlockedToolExecution,
  buildNoProgressNudge,
  compactRepeatedInspectionToolResults,
} = require('../coding/no-progress-guard');

test('toolCallSignature normalizes equivalent read_file paths and defaults', () => {
  const cwd = path.join(path.sep, 'tmp', 'repo');
  const relative = toolCallSignature({
    name: 'read_file',
    input: { file_path: 'src/app.js' },
  }, { cwd });
  const absolute = toolCallSignature({
    name: 'read_file',
    input: { file_path: path.join(cwd, 'src', 'app.js'), offset: 1, limit: 2000 },
  }, { cwd });

  assert.ok(relative);
  assert.equal(relative.key, absolute.key);
  assert.equal(relative.target, path.join(cwd, 'src', 'app.js'));
});

test('NoProgressGuard warns on second identical call and asks on third when output is stable', () => {
  const cwd = path.join(path.sep, 'tmp', 'repo');
  const guard = createNoProgressGuard({ cwd, threshold: 3 });
  const call = { name: 'read_file', input: { file_path: 'src/app.js' } };

  assert.equal(guard.check(call), null);
  const first = guard.record(call, { ok: true, result: { content: 'same' } });
  assert.equal(first.repeatCount, 1);
  assert.equal(buildNoProgressNudge(first), '');

  assert.equal(guard.check(call), null);
  const second = guard.record(call, { ok: true, result: { content: 'same' } });
  assert.equal(second.repeatCount, 2);
  assert.match(buildNoProgressNudge(second), /No-progress warning/);

  const block = guard.check(call);
  assert.ok(block);
  assert.equal(block.name, 'read_file');
  assert.equal(block.repeatCount, 3);
  assert.equal(block.verdict, 'ask');
  assert.equal(block.allowAlways, true);

  const execution = buildBlockedToolExecution(call, block);
  assert.equal(execution.ok, false);
  assert.equal(execution.blocked, true);
  assert.equal(execution.result.noProgressGuard, true);
  assert.equal(execution.result.noProgressAsk, true);
  assert.match(execution.result.error, /Continue/);
});

test('NoProgressGuard covers mutating tools but treats changing output as progress', () => {
  const cwd = path.join(path.sep, 'tmp', 'repo');
  const guard = createNoProgressGuard({ cwd, threshold: 3 });

  const shell = { name: 'run_shell', input: { command: 'npm test' } };
  guard.record(shell, { ok: true, result: { stdout: 'first' } });
  guard.record(shell, { ok: true, result: { stdout: 'second' } });
  assert.equal(guard.check(shell), null);

  const edit = { name: 'edit_file', input: { file_path: 'a.js', old_string: 'x', new_string: 'y' } };
  guard.record(edit, { ok: true, result: { edited: true } });
  guard.record(edit, { ok: true, result: { edited: true } });
  const block = guard.check(edit);
  assert.ok(block);
  assert.equal(block.name, 'edit_file');
});

test('NoProgressGuard still falls back to block in headless mode', () => {
  const guard = createNoProgressGuard({ cwd: '/tmp/repo', threshold: 3, headless: true });
  const call = { name: 'read_file', input: { file_path: 'src/app.js' } };
  guard.record(call, { ok: true, result: { content: 'same' } });
  guard.record(call, { ok: true, result: { content: 'same' } });

  const block = guard.check(call);
  assert.equal(block.verdict, 'block');
  assert.equal(block.blocked, true);
});

test('NoProgressGuard does not block changed ranges', () => {
  const cwd = path.join(path.sep, 'tmp', 'repo');
  const guard = createNoProgressGuard({ cwd, threshold: 3 });
  guard.record({ name: 'read_file', input: { file_path: 'a.js', offset: 1, limit: 50 } }, { ok: true });
  guard.record({ name: 'read_file', input: { file_path: 'a.js', offset: 51, limit: 50 } }, { ok: true });
  assert.equal(guard.check({ name: 'read_file', input: { file_path: 'a.js', offset: 101, limit: 50 } }), null);
});

test('NoProgressGuard re-triggers after its own synthetic block record (regression)', () => {
  // Bug: after the guard blocks a repeated call once, it records its own
  // synthetic block-result. That block-result hash necessarily differs from
  // the real tool's result hash, so outputsDiffer() would see "differing"
  // outputs for the signature and conclude progress was made — permanently
  // defeating the guard for that signature after the first block.
  const cwd = path.join(path.sep, 'tmp', 'repo');
  const guard = createNoProgressGuard({ cwd, threshold: 3, headless: true });
  const call = { name: 'read_file', input: { file_path: 'src/app.js' } };
  const sameResult = { ok: true, result: { content: 'same' } };

  // Drive the signature up to and past the threshold, exactly like the
  // orchestrator's toolExecutor: check() -> if blocked, record the guard's
  // own synthetic block-result instead of the real tool result.
  guard.record(call, sameResult);
  guard.record(call, sameResult);

  const firstBlock = guard.check(call);
  assert.ok(firstBlock, 'expected the guard to block the 3rd identical call');
  assert.equal(firstBlock.repeatCount, 3);

  // The orchestrator records the guard's own synthetic block-result here,
  // not the (never-executed) real tool result.
  const blockedResult = { error: firstBlock.message, noProgressGuard: true };
  guard.record(call, { ok: false, result: blockedResult, blocked: true });

  // The model retries the identical call again. Without the fix,
  // outputsDiffer() sees the synthetic block-result's hash differ from the
  // real results' hash and wrongly treats this as progress, so check()
  // returns null here and the guard never blocks again.
  const secondBlock = guard.check(call);
  assert.ok(secondBlock, 'guard must still recognize this as no-progress after its own synthetic block record');
  assert.equal(secondBlock.name, 'read_file');
});

test('NoProgressGuard treats genuinely different real results as progress even after a prior block', () => {
  // Regression guard for the fix above: a synthetic block-result must be
  // excluded from the comparison, but a real, genuinely different result
  // must still count as progress and must NOT be blocked.
  const cwd = path.join(path.sep, 'tmp', 'repo');
  const guard = createNoProgressGuard({ cwd, threshold: 3, headless: true });
  const call = { name: 'read_file', input: { file_path: 'src/app.js' } };

  guard.record(call, { ok: true, result: { content: 'same' } });
  guard.record(call, { ok: true, result: { content: 'same' } });
  const block = guard.check(call);
  assert.ok(block, 'expected the guard to block the 3rd identical call');

  guard.record(call, { ok: false, result: { error: block.message }, blocked: true });

  // Model changes tack and the tool now returns a genuinely different real
  // result (e.g. the file was edited in between).
  guard.record(call, { ok: true, result: { content: 'different-now' } });

  assert.equal(guard.check(call), null, 'a real, different result must be treated as progress and not blocked');
});

test('compactRepeatedInspectionToolResults keeps latest duplicate result', () => {
  const cwd = path.join(path.sep, 'tmp', 'repo');
  const largeA = 'A'.repeat(1300);
  const largeB = 'B'.repeat(1300);
  const messages = [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { file_path: 'src/app.js' } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't1', content: largeA }],
    },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't2', name: 'read_file', input: { file_path: path.join(cwd, 'src', 'app.js') } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't2', content: largeB }],
    },
  ];

  const result = compactRepeatedInspectionToolResults(messages, { cwd, minChars: 1200 });

  assert.equal(result.compacted, 1);
  assert.match(messages[1].content[0].content, /Repeated read_file result compacted by Memda/);
  assert.equal(messages[3].content[0].content, largeB);
});

// ===========================================================================
// Error-message write guard.
//
// Folded in from the former packages/agent/tests/error-message-write-guard.test.js
// (deleted by this change): code must never write to the `.message` of a value
// it CAUGHT. A DOMException's `message` is a getter-only prototype accessor, so
// `Object.assign(err, {message})` throws a TypeError that hides the real
// transport failure (the failure this guard exists for).
//
// This guard reads the MCP + program tool path, MASKS string / template / comment
// contents with a small tokenizer (a raw line grep cannot tell code from a
// string), collects the identifiers bound by `catch (x)` and by
// `.catch((x) => …)` / `.catch(x => …)` / `.catch(function (x)`, and fails on
// `<x>.message =` / `<x>.message +=` / `Object.assign(<x>, { … message … })`.
//
// Zero hits on the tree. The fixtures below each give the expected
// hit count.
// ===========================================================================
const fs = require('node:fs');
// The repository layout is DERIVED (tools/lib-repo-layout.js takes the directory names
// from the tree: the tools -> memda-oss export moves packages/ctm/ to
// packages/ctm/), so the CTM program directory is loaded through it -- never through a
// literal cross-project module path.
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');

const MEMDA = path.join(__dirname, '..');
const REPO = path.join(MEMDA, '../..');

// ---------------------------------------------------------------------------
// Tokenizer: blank every string / template / comment / regex-literal character, keeping length and
// newlines so line numbers survive. Anything left is real code.
// ---------------------------------------------------------------------------
const REGEX_PRECEDING_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>', '']);
const REGEX_PRECEDING_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else', 'yield', 'await']);

function isIdentChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch);
}

function maskSource(src) {
  const chars = src.split('');
  const n = chars.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
  };

  let lastTok = '';
  let lastWord = '';
  let i = 0;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];

    if (c === '/' && c2 === '/') {
      let j = i;
      while (j < n && src[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && c2 === '*') {
      let j = i + 2;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++;
      j = Math.min(n, j + 2);
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        j++;
      }
      blank(i, j);
      i = j;
      lastTok = c;
      lastWord = '';
      continue;
    }
    if (c === '`') {
      // Whole template literal (interpolations included) is data, not code we scan.
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        const d = src[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '`' && depth === 0) { j++; break; }
        if (d === '$' && src[j + 1] === '{') { depth++; j += 2; continue; }
        if (depth > 0 && d === '}') { depth--; j++; continue; }
        j++;
      }
      blank(i, j);
      i = j;
      lastTok = '`';
      lastWord = '';
      continue;
    }
    if (c === '/' && (REGEX_PRECEDING_PUNCT.has(lastTok) || REGEX_PRECEDING_WORDS.has(lastWord))) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const d = src[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '\n') break;
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) { j++; break; }
        j++;
      }
      while (j < n && /[a-z]/i.test(src[j])) j++;
      blank(i, j);
      i = j;
      lastTok = '/';
      lastWord = '';
      continue;
    }

    if (!/\s/.test(c)) {
      lastTok = c;
      lastWord = isIdentChar(c) ? lastWord + c : '';
    }
    i++;
  }
  return chars.join('');
}

// ---------------------------------------------------------------------------
// Bindings + write detection
// ---------------------------------------------------------------------------
function collectCatchBindings(masked) {
  const ids = new Set();
  const patterns = [
    /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g,
    /\.catch\s*\(\s*(?:async\s*)?\(?\s*([A-Za-z_$][\w$]*)\s*(?:,[^)]*)?\)?\s*=>/g,
    /\.catch\s*\(\s*function\s*(?:[A-Za-z_$][\w$]*)?\s*\(\s*([A-Za-z_$][\w$]*)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(masked))) ids.add(m[1]);
  }
  return ids;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchParen(masked, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function lineOf(masked, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < masked.length; i++) if (masked[i] === '\n') line++;
  return line;
}

function scanSource(src) {
  const masked = maskSource(src);
  const bindings = collectCatchBindings(masked);
  const hits = [];
  for (const id of bindings) {
    const writeRe = new RegExp(`\\b${escapeRegExp(id)}\\s*\\.\\s*message\\s*(?:\\+=|=(?!=))`, 'g');
    let m;
    while ((m = writeRe.exec(masked))) {
      hits.push({ id, line: lineOf(masked, m.index), kind: 'message-write' });
    }
    const assignRe = /Object\s*\.\s*assign\s*\(/g;
    while ((m = assignRe.exec(masked))) {
      const open = m.index + m[0].length - 1;
      const close = matchParen(masked, open);
      if (close < 0) continue;
      const args = masked.slice(open + 1, close);
      const first = args.match(/^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/);
      if (!first || first[1] !== id) continue;
      const rest = args.slice(args.indexOf(',') + 1);
      if (/\bmessage\b/.test(rest)) hits.push({ id, line: lineOf(masked, m.index), kind: 'object-assign-message' });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// The guard scope
// ---------------------------------------------------------------------------
function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // a missing scope dir is not this test's failure
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && full.endsWith('.js')) out.push(full);
  }
  return out;
}

function guardScopeFiles() {
  const ctmDir = projectDirs(REPO_ROOT).ctm;
  const files = [
    path.join(MEMDA, 'memory', 'ctm-request-json.js'),
    path.join(MEMDA, 'lib', 'program-tools.js'),
  ];
  walk(path.join(MEMDA, 'memory', 'ctm-context-client'), files);
  walk(path.join(MEMDA, 'mcp-server'), files);
  walk(path.join(REPO_ROOT, ctmDir, 'lib', 'program'), files);
  for (const name of fs.readdirSync(path.join(MEMDA, 'lib'))) {
    if (/^mcp-stdio.*\.js$/.test(name)) files.push(path.join(MEMDA, 'lib', name));
  }
  return files;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test('no caught binding has its .message written on the MCP + program path', () => {
  const files = guardScopeFiles();
  assert.ok(files.length > 50, `expected the guard scope to be non-trivial (got ${files.length} files)`);
  const offenders = [];
  for (const file of files) {
    const hits = scanSource(fs.readFileSync(file, 'utf8'));
    for (const hit of hits) offenders.push(`${path.relative(REPO, file)}:${hit.line} [${hit.kind}] ${hit.id}`);
  }
  assert.deepEqual(offenders, [], `caught-error message writes found:\n${offenders.join('\n')}`);
});

test('the scanner flags the incident shape exactly once', () => {
  const fixture = "try { x(); } catch (err) { throw Object.assign(err, { message: 'm' }); }";
  const hits = scanSource(fixture);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'object-assign-message');
  assert.equal(hits[0].id, 'err');
});

test('a non-catch binding assigned a message is not flagged', () => {
  const fixture = "const e = new Error('a'); Object.assign(e, { message: 'b' });";
  assert.deepEqual(scanSource(fixture), []);
});

test('scanner: catches x.message = and x.message += writes', () => {
  const assign = 'try { y(); } catch (boom) { boom.message = `wrapped: ${boom.message}`; }';
  const plus = 'try { y(); } catch (boom) { boom.message += " (more)"; }';
  assert.equal(scanSource(assign).length, 1);
  assert.equal(scanSource(plus).length, 1);
});

test('scanner: catches a .catch((x) => x.message = ...) write', () => {
  const fixture = 'doThing().catch((err) => { err.message = "nope"; });';
  const hits = scanSource(fixture);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'err');
});

test('scanner: a .catch(function (err) { ... }) binding is collected', () => {
  const fixture = 'doThing().catch(function (err) { err.message = "nope"; });';
  assert.equal(scanSource(fixture).length, 1);
});

test('scanner: masked strings and comments never produce a hit', () => {
  const fixture = [
    "// catch (err) { err.message = 'commented out'; }",
    "const s = \"catch (fake) { fake.message = 'in a string'; }\";",
    'try { z(); } catch (real) { throw new Error(`v: ${real.message}`); }',
  ].join('\n');
  assert.deepEqual(scanSource(fixture), []);
});

test('scanner: reading .message or comparing it is not a write', () => {
  const fixture = [
    'try { q(); } catch (e) {',
    '  const text = e.message;',
    '  if (e.message === "x") return text;',
    '}',
  ].join('\n');
  assert.deepEqual(scanSource(fixture), []);
});

// Exported so a probe/the lead can run the scanner over arbitrary source (e.g. the pre-fix file
// from git history) without copying the tokenizer.
module.exports = { maskSource, collectCatchBindings, scanSource, guardScopeFiles };
