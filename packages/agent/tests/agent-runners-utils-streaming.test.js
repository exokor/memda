'use strict';

// runCommand's
// onLine streaming and the outputTruncated flag. See agent-runners/utils.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { runCommand, parseJsonLines, parseJsonLinesWithRaw } = require('../agent-runners/utils');

test('runCommand onLine receives each line in order, including one split across chunk boundaries', async () => {
  // Write raw chunks directly to fd 1 with a short delay between the two halves
  // of one line, so Node's stream delivers them as separate `data` events —
  // proving readline (not our own naive split-on-\n) reassembles the line.
  const script = [
    'process.stdout.write("line-one\\n");',
    'process.stdout.write("line-two-p");',
    'setTimeout(() => {',
    '  process.stdout.write("art\\n");',
    '  process.stdout.write("line-three\\n");',
    '}, 20);',
  ].join('\n');

  const lines = [];
  const result = await runCommand(process.execPath, ['-e', script], {
    timeoutMs: 5000,
    onLine: (line, stream) => { if (stream === 'stdout') lines.push(line); },
  });

  assert.equal(result.success, true);
  assert.deepEqual(lines, ['line-one', 'line-two-part', 'line-three']);
});

test('runCommand onLine also sees stderr lines, tagged separately from stdout', async () => {
  const script = [
    'process.stdout.write("out-line\\n");',
    'process.stderr.write("err-line\\n");',
  ].join('\n');

  const seen = [];
  await runCommand(process.execPath, ['-e', script], {
    timeoutMs: 5000,
    onLine: (line, stream) => seen.push({ line, stream }),
  });

  assert.ok(seen.some((entry) => entry.line === 'out-line' && entry.stream === 'stdout'));
  assert.ok(seen.some((entry) => entry.line === 'err-line' && entry.stream === 'stderr'));
});

test('runCommand onLine errors do not kill the child and are counted as onLineErrors', async () => {
  const script = 'process.stdout.write("a\\n"); process.stdout.write("b\\n");';
  const result = await runCommand(process.execPath, ['-e', script], {
    timeoutMs: 5000,
    onLine: () => { throw new Error('boom'); },
  });

  assert.equal(result.success, true, 'a throwing onLine must not fail the child run');
  assert.equal(result.onLineErrors, 2);
  assert.equal(result.output, 'a\nb\n');
});

test('runCommand survives a child that exits before reading its stdin prompt (EPIPE is not a crash)', async () => {
  // The prompt is larger than a pipe buffer (64 KiB on Linux/macOS), so the write cannot finish
  // before the child exits without reading it: the parent's write MUST hit EPIPE. Before the
  // proc.stdin 'error' listener this was an uncaught exception (a native SIGABRT on Node 25);
  // now the run resolves with the child's own result.
  const result = await runCommand(process.execPath, ['-e', 'process.stdout.write("done\\n"); process.exit(0);'], {
    timeoutMs: 10000,
    stdin: 'x'.repeat(1024 * 1024),
  });
  assert.equal(result.exitCode, 0, 'the child exit code is reported as-is');
  assert.equal(result.output, 'done\n');
  assert.equal(result.success, true);
});

test('runCommand without onLine behaves exactly as before (no regression)', async () => {
  const result = await runCommand(process.execPath, ['-e', 'process.stdout.write("plain\\n");'], {
    timeoutMs: 5000,
  });
  assert.equal(result.success, true);
  assert.equal(result.output, 'plain\n');
  assert.equal(result.onLineErrors, 0);
  assert.equal(result.outputTruncated, false);
});

// Six 400-byte lines, each written only after the parent's onLine acked the
// previous one, so every write is its own `data` chunk and the buffer crosses
// maxOutputBytes chunk by chunk. Timed writes (setInterval) could coalesce
// into one oversized chunk under host load — appended whole, nothing dropped,
// outputTruncated rightly false — which made these two tests flaky.
async function runLockstepWrites(stream) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-run-command-lockstep-'));
  const script = [
    'const fs = require("node:fs");',
    `const dir = ${JSON.stringify(dir)};`,
    'let i = 0;',
    'const next = () => {',
    `  process.${stream}.write("x".repeat(399) + "\\n");`,
    '  const acked = setInterval(() => {',
    '    if (!fs.existsSync(dir + "/ack-" + i)) return;',
    '    clearInterval(acked);',
    '    if ((i += 1) < 6) next();',
    '  }, 2);',
    '};',
    'next();',
  ].join('\n');
  let seen = 0;
  try {
    return await runCommand(process.execPath, ['-e', script], {
      timeoutMs: 60000,
      maxOutputBytes: 1024,
      onLine: (line, from) => { if (from === stream) fs.writeFileSync(path.join(dir, `ack-${seen++}`), ''); },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('runCommand sets outputTruncated when stdout exceeds maxOutputBytes', async () => {
  const result = await runLockstepWrites('stdout');
  assert.equal(result.outputTruncated, true);
  assert.ok(result.output.length < 2400, 'buffer must have stopped growing once past the cap');
});

// Review fix (finding 4): outputTruncated used to only flip on STDOUT overflow —
// a run whose stderr (not stdout) blew past maxOutputBytes silently dropped
// bytes with zero signal to the caller. Same lockstep writes, applied to stderr.
test('runCommand sets outputTruncated when STDERR exceeds maxOutputBytes', async () => {
  const result = await runLockstepWrites('stderr');
  assert.equal(result.outputTruncated, true);
  assert.ok(result.stderr.length < 2400, 'stderr buffer must have stopped growing once past the cap');
});

// (streaming): a child whose LAST stdout write has no trailing newline
// must still have that final line delivered through onLine — readline only
// flushes a still-open trailing partial line once the underlying stream
// closes, so this pins that the child's exit doesn't lose it.
test('runCommand onLine delivers the final line even when the child never wrote a trailing newline', async () => {
  const script = 'process.stdout.write("line-one\\n"); process.stdout.write("no-newline-tail");';
  const lines = [];
  const result = await runCommand(process.execPath, ['-e', script], {
    timeoutMs: 5000,
    onLine: (line, stream) => { if (stream === 'stdout') lines.push(line); },
  });
  assert.equal(result.success, true);
  assert.deepEqual(lines, ['line-one', 'no-newline-tail']);
});

// parseJsonLinesWithRaw keeps the events array parseJsonLines has always
// returned, plus the non-JSON lines that used to vanish silently.
test('parseJsonLinesWithRaw collects dropped non-JSON lines alongside parsed events', () => {
  const text = [
    '{"type":"thread.started"}',
    'not json at all',
    '{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}',
    '',
    'Reconnecting... 1/5',
  ].join('\n');

  const { events, rawLines } = parseJsonLinesWithRaw(text);
  assert.equal(events.length, 2);
  assert.deepEqual(rawLines, ['not json at all', 'Reconnecting... 1/5']);
  assert.deepEqual(parseJsonLines(text), events);
});

test('parseJsonLinesWithRaw caps rawLines at 64 entries', () => {
  const text = Array.from({ length: 100 }, (_, i) => `garbage-${i}`).join('\n');
  const { rawLines } = parseJsonLinesWithRaw(text);
  assert.equal(rawLines.length, 64);
  assert.equal(rawLines[0], 'garbage-0');
});

// resolveCliBinary prefers the install in CTM's agent-cli-cache.json and falls back to
// its own search when the cache is absent, unparsable, lacks the bin, or points nowhere.
{
const { describe, before, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveCliBinary } = require('../llm/cli-binary');
const t = test;

let root;
let cached;
let onPath;
let dataDir;
let saved;

function exe(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}
const writeCache = (obj) => fs.writeFileSync(path.join(dataDir, 'agent-cli-cache.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
const cacheOf = (p, available = true) => ({ version: 1, agents: { codex: { available, path: p } } });

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cli-bin-'));
  dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  cached = exe(path.join(root, 'cached'), 'codex');
  onPath = exe(path.join(root, 'onpath'), 'codex');
  saved = { ctm: process.env.CTM_DATA_DIR, memda: process.env.MEMDA_DATA_DIR, PATH: process.env.PATH };
  process.env.CTM_DATA_DIR = dataDir;
  process.env.PATH = path.dirname(onPath);
});
after(() => {
  for (const [k, v] of [['CTM_DATA_DIR', saved.ctm], ['MEMDA_DATA_DIR', saved.memda], ['PATH', saved.PATH]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('resolveCliBinary reads the CTM agent cli cache', () => {
  t('returns the cached path when available and executable', () => {
    writeCache(cacheOf(cached));
    assert.equal(resolveCliBinary('codex'), cached);
  });
  t('falls back when the cache file is absent', () => {
    fs.rmSync(path.join(dataDir, 'agent-cli-cache.json'), { force: true });
    assert.equal(resolveCliBinary('codex'), onPath);
  });
  t('falls back when the cache is unparsable', () => {
    writeCache('{not json');
    assert.equal(resolveCliBinary('codex'), onPath);
  });
  t('falls back when the bin is missing from the cache', () => {
    writeCache({ version: 1, agents: { claude: { available: true, path: cached } } });
    assert.equal(resolveCliBinary('codex'), onPath);
  });
  t('falls back when the entry is unavailable or the path is gone', () => {
    writeCache(cacheOf(cached, false));
    assert.equal(resolveCliBinary('codex'), onPath);
    writeCache(cacheOf(path.join(root, 'gone', 'codex')));
    assert.equal(resolveCliBinary('codex'), onPath);
  });
});
}
