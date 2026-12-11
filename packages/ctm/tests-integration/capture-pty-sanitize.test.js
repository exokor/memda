'use strict';

const test = require('node:test');
const { describe, it, after } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const capturePath = path.join(__dirname, '..', 'bin', 'capture-pty.js');
const capture = require(capturePath);
const { Terminal } = require('@xterm/headless');
const { waitFor: waitForCondition } = require('../../../tools/wait-for');
const FAKE_AGENT = path.join(__dirname, '..', 'tests', 'fixtures', 'resume-agents', 'claude');
const ESC = '\x1b';

test('printable sanitization preserves PTY controls and exact byte/line lengths', () => {
  const source = require(capturePath);
  assert.equal(typeof source.sanitizePrintablePty, 'function');
  const original = Buffer.from(
    'private-user@example.test\r\n'
    + '\x1b[12;34Hsecret\x1b[2K'
    + '\x1b]0;/private/tmp/secret-workspace\x07'
    + '\nemoji:\xf0\x9f\x98\x80\n',
    'latin1',
  );
  const sanitized = source.sanitizePrintablePty(original);

  assert.equal(sanitized.length, original.length);
  assert.deepEqual(
    sanitized.toString('latin1').split(/\r?\n/).map((line) => line.length),
    original.toString('latin1').split(/\r?\n/).map((line) => line.length),
  );
  assert.ok(sanitized.includes(Buffer.from('\x1b[12;34H', 'latin1')));
  assert.ok(sanitized.includes(Buffer.from('\x1b[2K', 'latin1')));
  assert.ok(sanitized.includes(Buffer.from('\x1b]0;', 'latin1')));
  assert.ok(sanitized.includes(Buffer.from('\x07', 'latin1')));
  assert.doesNotMatch(sanitized.toString('latin1'), /private|secret|example|workspace/);
});

test('legacy OSC l/L title and icon payloads are sanitized for BEL and ST terminators', () => {
  const { sanitizePrintablePty } = require(capturePath);
  const privateToken = 'private-title-token';
  const variants = [
    `\x1b]l${privateToken}\x07`,
    `\x1b]l${privateToken}\x1b\\`,
    `\x1b]L${privateToken}\x07`,
    `\x1b]L${privateToken}\x1b\\`,
  ];

  for (const originalText of variants) {
    const original = Buffer.from(originalText, 'latin1');
    const sanitized = sanitizePrintablePty(original);
    assert.equal(sanitized.length, original.length);
    assert.equal(sanitized[0], 0x1b);
    assert.equal(sanitized[1], 0x5d);
    assert.equal(sanitized[2], original[2], 'legacy OSC selector is preserved');
    assert.equal(sanitized.includes(Buffer.from(privateToken)), false);
    const terminatorBytes = original.at(-1) === 0x07 ? 1 : 2;
    assert.deepEqual(
      sanitized.subarray(-terminatorBytes),
      original.subarray(-terminatorBytes),
      'BEL or ST terminator bytes are preserved exactly',
    );
  }
});

test('capture tool documents sanitized timing-preserving refresh mode', () => {
  const source = fs.readFileSync(capturePath, 'utf8');
  assert.match(source, /--sanitize-printable/);
  assert.match(source, /originalSha256/);
  assert.match(source, /sanitizedSha256/);
});

test('sanitized capture metadata and outputs never persist raw arguments or environment secrets', () => {
  const secretRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-secret-path-'));
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-output-'));
  const secretArg = 'token=super-secret-argument';
  const secretSession = 'session-019-secret-id';
  const secretEnv = 'env-secret-token';
  const outPath = path.join(outputRoot, 'sanitized.bin');
  try {
    const result = spawnSync(process.execPath, [
      capturePath,
      '--out', outPath,
      '--sanitize-printable',
      '--timing',
      '--',
      process.execPath,
      '-e',
      'process.stdout.write(process.argv[1] + "|" + process.env.CAPTURE_SECRET + "|" + process.cwd())',
      `${secretArg}:${secretSession}`,
    ], {
      cwd: secretRoot,
      env: { ...process.env, CAPTURE_SECRET: secretEnv },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const outputFiles = [
      outPath,
      `${outPath}.capture.json`,
      `${outPath}.timing.json`,
    ];
    const retained = Buffer.concat(outputFiles.map((file) => fs.readFileSync(file))).toString('utf8');
    for (const secret of [secretArg, secretSession, secretEnv, secretRoot, process.execPath]) {
      assert.equal(retained.includes(secret), false, `retained sanitized secret: ${secret}`);
    }
    const metadata = JSON.parse(fs.readFileSync(`${outPath}.capture.json`, 'utf8'));
    assert.equal(metadata.command, path.basename(process.execPath));
    assert.equal(metadata.arguments, '[redacted]');
    assert.equal(metadata.argCount, 3);
    assert.equal('cwd' in metadata, false);
    assert.equal('env' in metadata, false);
  } finally {
    fs.rmSync(secretRoot, { recursive: true, force: true });
    fs.rmSync(outputRoot, { recursive: true, force: true });
  }
});

// Polls `check` through the shared waitFor (its default deadline is the tier hang
// guard); on a hang the rejection carries the label plus `detail()` (e.g. stderr).
async function waitFor(check, label, detail = () => '') {
  try {
    return await waitForCondition(check, { intervalMs: 20, label });
  } catch (error) {
    throw new Error(`${error.message}${detail()}`, { cause: error });
  }
}

test('sanitized capture keeps raw bytes in a private temp directory and removes it on signal', async () => {
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-output-'));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-temp-parent-'));
  const outPath = path.join(outputRoot, 'signal.bin');
  const child = spawn(process.execPath, [
    capturePath,
    '--out', outPath,
    '--sanitize-printable',
    '--',
    process.execPath,
    '-e',
    'process.stdout.write("private-token"); setInterval(() => {}, 1000)',
  ], {
    // NODE_OPTIONS is stripped: this suite's own runner rides a `--require tests/env-guard.js`
    // into every spawned child via NODE_OPTIONS, and that guard mkdtemp()s its own per-child
    // data dir under os.tmpdir() -- which reads TMPDIR at call time, i.e. the exact tempRoot
    // this test asserts stays EMPTY except for capture-pty's own raw temp dir. Left in, the
    // guard's incidental ctm-child-data-* directory pollutes the observation.
    env: (() => { const rest = { ...process.env }; delete rest.NODE_OPTIONS; return { ...rest, TMPDIR: tempRoot }; })(),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    const captureTemp = await waitFor(() => {
      const entry = fs.readdirSync(tempRoot).find((name) => name.startsWith('ctm-capture-'));
      return entry ? path.join(tempRoot, entry) : null;
    }, 'private capture temp created', () => `; stderr=${stderr}`);
    assert.ok(captureTemp, `private capture temp not created; stderr=${stderr}`);
    assert.equal(fs.statSync(captureTemp).mode & 0o777, 0o700);
    const rawPath = await waitFor(() => {
      const entry = fs.readdirSync(captureTemp).find((name) => name.endsWith('.raw'));
      return entry ? path.join(captureTemp, entry) : null;
    }, 'private raw file created', () => `; stderr=${stderr}`);
    assert.ok(rawPath, `private raw file not created; stderr=${stderr}`);
    assert.equal(fs.statSync(rawPath).mode & 0o777, 0o600);
    assert.deepEqual(
      fs.readdirSync(outputRoot).filter((name) => name.includes('.raw')),
      [],
      'no raw capture is ever created beside the requested output',
    );

    child.kill('SIGTERM');
    const result = await new Promise((resolve) => child.once('close', (code, signal) => {
      resolve({ code, signal });
    }));
    assert.notEqual(result.code, 0);
    assert.equal(await waitFor(() => fs.readdirSync(tempRoot).length === 0, 'private capture temp removed after the signal', () => `; stderr=${stderr}`), true);
    assert.deepEqual(fs.readdirSync(outputRoot).filter((name) => name.includes('.raw')), []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(outputRoot, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('sanitized capture removes private temp state when child spawn fails', () => {
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-output-'));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-temp-parent-'));
  const outPath = path.join(outputRoot, 'spawn-error.bin');
  try {
    const result = spawnSync(process.execPath, [
      capturePath,
      '--out', outPath,
      '--sanitize-printable',
      '--',
      path.join(tempRoot, 'definitely-missing-command'),
    ], {
      // Same NODE_OPTIONS strip as the signal-teardown test above -- otherwise env-guard's
      // own incidental per-child data dir under TMPDIR pollutes this exact assertion.
      env: (() => { const rest = { ...process.env }; delete rest.NODE_OPTIONS; return { ...rest, TMPDIR: tempRoot }; })(),
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(result.status, 0);
    assert.deepEqual(fs.readdirSync(tempRoot), [], result.stderr);
    assert.deepEqual(fs.readdirSync(outputRoot).filter((name) => name.includes('.raw')), []);
  } finally {
    fs.rmSync(outputRoot, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

// Reader-painted-rows: --replace FROM=TO (same byte length), --in <raw> and --help, the flags used
// to sanitize a captured fixture before it is committed.
describe('capture-pty --help, --replace and --in', () => {
  const tempDirs = [];
  const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-capture-replace-')); tempDirs.push(dir); return dir; };
  after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

  it('--help exits 0 and names both capture commands, --replace and the sanitize-before-commit rule', () => {
    const result = spawnSync(process.execPath, [capturePath, '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /--replace FROM=TO/);
    assert.match(result.stdout, /-- claude --model haiku 'Reply with the integers 1 through 160/);
    assert.match(result.stdout, /-- codex 'Reply with the integers 1 through 160/);
    assert.match(result.stdout, /--cols 120 --rows 40/);
    assert.match(result.stdout, /MUST be sanitized with --replace/);
    assert.match(result.stdout, /--in /);
  });

  it('--replace: a different byte length is an error (parse and CLI), the same length replaces every occurrence', () => {
    assert.throws(() => capture.parseArgs(['--replace', 'abc=ab', '--out', 'x', '--', 'cmd']), /same byte length/);
    assert.throws(() => capture.parseArgs(['--replace', 'é=e', '--out', 'x', '--', 'cmd']), /same byte length/, 'bytes, not characters');
    assert.throws(() => capture.parseArgs(['--replace', '=x']), /non-empty FROM/);
    assert.throws(() => capture.parseArgs(['--replace', 'no-equals-sign']), /FROM=TO/);
    const parsed = capture.parseArgs(['--replace', 'é=ee', '--replace=abc=xyz', '--out', 'x', '--', 'cmd']);
    assert.deepEqual(parsed.replace, [{ from: 'é', to: 'ee' }, { from: 'abc', to: 'xyz' }]);

    const { output, counts } = capture.applyReplacements(Buffer.from('abc abc é'), parsed.replace);
    assert.equal(output.toString('utf8'), 'xyz xyz ee');
    assert.deepEqual(counts, [1, 2]);
    assert.equal(output.length, Buffer.byteLength('abc abc é'));

    const dir = tmp();
    const failed = spawnSync(process.execPath, [capturePath, '--in', path.join(dir, 'missing.bin'), '--out', path.join(dir, 'o.bin'), '--replace', 'aa=b'], { encoding: 'utf8' });
    assert.equal(failed.status, 2, 'exits 2 on a length-changing replacement');
    assert.match(failed.stderr, /same byte length/);
    assert.doesNotMatch(failed.stderr, /aa/, 'the strings themselves are never echoed');
    assert.equal(fs.existsSync(path.join(dir, 'o.bin')), false);
  });

  it('--in: re-processes a raw capture with its chunk list, byte offsets and chunk boundaries unchanged', () => {
    const dir = tmp();
    const raw = Buffer.from('\x1b[2JSECRET-ONE\r\nkeep\x1b[K SECRET-ONE');
    fs.writeFileSync(path.join(dir, 'raw.bin'), raw);
    fs.writeFileSync(path.join(dir, 'raw.chunks.jsonl'), [{ t: 5, n: 10 }, { t: 5, n: 8 }, { t: 40, n: raw.length - 18 }].map((c) => JSON.stringify(c)).join('\n') + '\n');
    const out = path.join(dir, 'out.bin');
    const result = spawnSync(process.execPath, [capturePath, '--in', path.join(dir, 'raw.bin'), '--out', out, '--timing', '--replace', 'SECRET-ONE=xxxxxxxxxx'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const written = fs.readFileSync(out);
    assert.equal(written.length, raw.length);
    assert.equal(written.toString(), '\x1b[2Jxxxxxxxxxx\r\nkeep\x1b[K xxxxxxxxxx');
    assert.match(result.stderr, /1 replacement rules, 2 occurrences replaced/);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${out}.timing.json`, 'utf8')), [
      { offset: 0, length: 10, delayMs: 5, t: 5 },
      { offset: 10, length: 8, delayMs: 0, t: 5 },
      { offset: 18, length: raw.length - 18, delayMs: 35, t: 40 },
    ]);

    fs.writeFileSync(path.join(dir, 'short.chunks.jsonl'), JSON.stringify({ t: 1, n: 3 }) + '\n');
    const mismatch = spawnSync(process.execPath, [capturePath, '--in', path.join(dir, 'raw.bin'), '--chunks', path.join(dir, 'short.chunks.jsonl'), '--out', path.join(dir, 'o2.bin')], { encoding: 'utf8' });
    assert.equal(mismatch.status, 1, 'a chunk list that does not cover the capture is refused');
    assert.equal(fs.existsSync(path.join(dir, 'o2.bin')), false);
  });

  it('a live capture with --replace writes the replaced bytes ', () => {
    const dir = tmp();
    const out = path.join(dir, 'live.bin');
    const result = spawnSync(process.execPath, [capturePath, '--out', out, '--timing', '--replace', 'PRIVATE-WORD=xxxxxxxxxxxx', '--', process.execPath, '-e', 'process.stdout.write("hello PRIVATE-WORD bye")'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    const text = fs.readFileSync(out, 'utf8');
    assert.match(text, /hello xxxxxxxxxxxx bye/);
    assert.doesNotMatch(text, /PRIVATE-WORD/);
    assert.ok(fs.existsSync(`${out}.timing.json`));
    assert.equal(fs.existsSync(`${out}.capture.json`), false, '--replace alone writes no sanitize provenance file');
  });
});

// Reader-painted-rows: the paint modes of the fake agent (tests/fixtures/resume-agents/claude, alt-screen
// transcript mode) that make it paint like real Claude Code and Codex: rows repainted in place by cursor
// addressing (PAINT=rows), a pinned prompt row (PINNED_B64), synchronized output (SYNC=1) and a jittering
// top (screen-file "jitter"). With every new env var unset the fake's bytes are unchanged (pinned below).
// (Lives in this file because tests-integration is at its file-count ceiling.)
function rowsOf(term) {
  const buffer = term.buffer.active;
  const rows = [];
  for (let y = 0; y < term.rows; y += 1) rows.push(buffer.getLine(buffer.baseY + y).translateToString(true));
  return rows;
}

function writeAndWait(term, bytes) {
  return new Promise((resolve) => term.write(bytes, resolve));
}

describe('fake agent paint modes', () => {
  const ROWS = 10;
  const TOTAL = 60;
  const MODE_SET = `${ESC}[?1049h${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h${ESC}[?1006h`;
  const docRows = Array.from({ length: TOTAL }, (_, i) => `ROW_${String(i).padStart(4, '0')}`);
  const children = [];
  const tempDirs = [];

  after(() => {
    for (const child of children) { try { child.kill('SIGKILL'); } catch { /* expected: already exited */ } }
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Starts the fake in screen-file mode (or wheel mode when `screen` is null). */
  function startFake(env, screen) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fake-paint-'));
    tempDirs.push(dir);
    const screenFile = path.join(dir, 'screen.json');
    const ackFile = path.join(dir, 'screen-acks.txt');
    // Returns the exact file text written, so a caller can match the fake's ack line (sha1 of the raw text it read).
    const writeScreen = (next) => { const raw = JSON.stringify(next); fs.writeFileSync(screenFile, raw); return raw; };
    const childEnv = { ...process.env, CTM_FAKE_CLAUDE_ALT_TRANSCRIPT: '1', CTM_FAKE_CLAUDE_ALT_ROWS: String(ROWS), CTM_FAKE_CLAUDE_ALT_TOTAL: String(TOTAL) };
    for (const key of Object.keys(childEnv)) if (/^CTM_FAKE_CLAUDE_ALT_(PAINT|PINNED_B64|SYNC|SCREEN_FILE|SCREEN_ACK_FILE|INITIAL_TOP)$/.test(key)) delete childEnv[key];
    if (screen) { writeScreen(screen); childEnv.CTM_FAKE_CLAUDE_ALT_SCREEN_FILE = screenFile; childEnv.CTM_FAKE_CLAUDE_ALT_SCREEN_ACK_FILE = ackFile; }
    Object.assign(childEnv, env);
    const child = spawn(process.execPath, [FAKE_AGENT], { env: childEnv, stdio: ['pipe', 'pipe', 'inherit'] });
    children.push(child);
    const collected = [];
    child.stdout.on('data', (chunk) => collected.push(chunk));
    const bytes = () => Buffer.concat(collected);
    const text = () => bytes().toString('utf8');
    /** The fake's ack for the screen whose exact file text is `raw`: its bytes-written count, or null if not read yet. */
    const ackFor = (raw) => {
      const sha = crypto.createHash('sha1').update(raw, 'utf8').digest('hex');
      let acks = '';
      try { acks = fs.readFileSync(ackFile, 'utf8'); } catch { return null; /* expected: no screen read acked yet */ }
      const line = acks.split('\n').find((l) => l.startsWith(sha + ' '));
      return line ? Number(line.slice(sha.length + 1)) : null;
    };
    return { child, writeScreen, ackFor, bytes, text };
  }

  async function replayScreen(bytes) {
    const term = new Terminal({ cols: 100, rows: ROWS, scrollback: 0, allowProposedApi: true });
    try {
      await writeAndWait(term, bytes);
      return rowsOf(term);
    } finally { term.dispose(); }
  }

  const expectedRows = (top, pinned) => Array.from({ length: ROWS }, (_, i) => {
    if (pinned !== undefined && top > 0 && i === 0) return pinned;
    const d = top + i - (pinned !== undefined && top > 0 ? 1 : 0);
    return d < TOTAL ? docRows[d] : '';
  });

  const count = (haystack, needle) => haystack.split(needle).length - 1;

  /** Waits until the collected bytes replay to `expected`, returns the bytes at that moment. */
  async function waitForScreen(fake, expected, label) {
    let last = null;
    await waitForCondition(async () => {
      last = await replayScreen(fake.bytes());
      return JSON.stringify(last) === JSON.stringify(expected);
    }, { intervalMs: 40, label });
    return last;
  }

  it('default bytes are unchanged: mode set, then ESC[2J ESC[H and the rows joined by CRLF; every later paint clears again', async () => {
    const fake = startFake({}, { rows: docRows, top: 0 });
    const first = MODE_SET + `${ESC}[2J${ESC}[H` + docRows.slice(0, ROWS).join('\r\n');
    await waitForCondition(() => fake.bytes().length >= first.length, { label: 'first paint' });
    assert.equal(fake.text(), first, 'the first paint is exactly the pre-change bytes');
    for (const top of [3, 7, 2]) {
      fake.writeScreen({ rows: docRows, top });
      await waitForScreen(fake, expectedRows(top), `top ${top} on screen`);
    }
    assert.equal(count(fake.text(), `${ESC}[2J`), 4, 'ESC[2J on every paint');
    assert.equal(count(fake.text(), '?2026'), 0, 'no synchronized-output wrapper by default');
  });

  it('PAINT=rows writes no ESC[2J after the first paint and the replay shows exactly rows[top + i] on every row', async () => {
    const fake = startFake({ CTM_FAKE_CLAUDE_ALT_PAINT: 'rows' }, { rows: docRows, top: 0 });
    await waitForScreen(fake, expectedRows(0), 'first paint');
    const firstLength = fake.bytes().length;
    assert.equal(count(fake.text(), `${ESC}[2J`), 1, 'the first paint is the full one');
    for (const top of [3, 7, 2, 30]) {
      fake.writeScreen({ rows: docRows, top });
      await waitForScreen(fake, expectedRows(top), `top ${top} on screen`);
    }
    const tail = fake.bytes().subarray(firstLength).toString('utf8');
    assert.equal(count(tail, `${ESC}[2J`), 0, 'no ESC[2J after the first paint');
    assert.equal(count(tail, `${ESC}[H`), 0, 'no cursor-home either: rows are addressed');
    assert.match(tail, /\u001b\[1;1HROW_0003\u001b\[K/, 'a changed row is written as ESC[row;1H + text + ESC[K');
  });

  it('PAINT=rows: a paint with no changed row writes nothing', async () => {
    const fake = startFake({ CTM_FAKE_CLAUDE_ALT_PAINT: 'rows' }, { rows: docRows, top: 0 });
    await waitForScreen(fake, expectedRows(0), 'first paint');
    const length = fake.bytes().length;
    // Same visible rows, different file text (an unseen row changes): the fake repaints from the file and finds nothing to write.
    const unseen = [...docRows.slice(0, ROWS), 'unseen row that changed'];
    const rawA = fake.writeScreen({ rows: unseen, top: 0 });
    // Causal barrier: the fake's ack line for screen A's exact text proves it read and painted A ALONE (not coalesced
    // with a later screen into one 100 ms poll) and reports how many bytes that paint wrote.
    const writtenForA = await waitForCondition(() => {
      const n = fake.ackFor(rawA);
      return n === null ? null : { n };
    }, { label: 'fake acked screen A' });
    assert.equal(writtenForA.n, 0, 'nothing was written: the fake painted screen A with 0 bytes');
    assert.equal(fake.bytes().length, length, 'nothing was written');
    // Positive control: a SECOND screen (keeping the unseen change) where one visible row becomes a sentinel; the fake
    // still paints a real change, and only that row.
    const SENTINEL_AT = 5;
    const withSentinel = [...unseen]; withSentinel[SENTINEL_AT] = 'SENTINEL_ROW';
    fake.writeScreen({ rows: withSentinel, top: 0 });
    const expected = expectedRows(0); expected[SENTINEL_AT] = 'SENTINEL_ROW';
    await waitForScreen(fake, expected, 'sentinel row on screen');
    assert.equal(fake.bytes().subarray(length).toString('utf8'), `${ESC}[${SENTINEL_AT + 1};1HSENTINEL_ROW${ESC}[K`,
      'nothing was written for the unseen-row change: the only write after the first paint is the sentinel row');
  });

  it('pinned: with PINNED_B64 and top > 0 row 0 is the pinned text and row i >= 1 is rows[top + i - 1]; at top 0 nothing is pinned', async () => {
    const pinned = '› the latest prompt, pinned';
    const fake = startFake({ CTM_FAKE_CLAUDE_ALT_PINNED_B64: Buffer.from(pinned).toString('base64'), CTM_FAKE_CLAUDE_ALT_PAINT: 'rows' }, { rows: docRows, top: 0 });
    const atTop = await waitForScreen(fake, expectedRows(0, pinned), 'top 0');
    assert.equal(atTop[0], docRows[0], 'row 0 is rows[0] while top is 0');
    for (const top of [5, 1, 20, 0]) {
      fake.writeScreen({ rows: docRows, top });
      const screen = await waitForScreen(fake, expectedRows(top, pinned), `top ${top} on screen`);
      if (top > 0) {
        assert.equal(screen[0], pinned);
        assert.equal(screen[1], docRows[top], 'no document row is hidden under the pinned row');
      } else {
        assert.equal(screen[0], docRows[0]);
      }
    }
  });

  it('pinned in wheel mode: the fake\'s own top drives the pin', async () => {
    const pinned = 'PINNED_PROMPT';
    const fake = startFake({ CTM_FAKE_CLAUDE_ALT_PINNED_B64: Buffer.from(pinned).toString('base64'), CTM_FAKE_CLAUDE_ALT_INITIAL_TOP: '0' }, null);
    const lineRow = (n) => `LINE_${String(n).padStart(4, '0')}`;
    await waitForCondition(async () => (await replayScreen(fake.bytes()))[0] === lineRow(0), { label: 'first paint at top 0' });
    fake.child.stdin.write(`${ESC}[<65;1;1M`); // one wheel-down report: the fake's top moves by 3
    await waitForCondition(async () => (await replayScreen(fake.bytes()))[0] === pinned, { label: 'pinned once top > 0' });
    const screen = await replayScreen(fake.bytes());
    for (let i = 1; i < ROWS; i += 1) assert.equal(screen[i], lineRow(3 + i - 1));
  });

  it('sync: every paint is wrapped in ESC[?2026h ... ESC[?2026l, in one write', async () => {
    for (const mode of [{}, { CTM_FAKE_CLAUDE_ALT_PAINT: 'rows' }]) {
      const fake = startFake({ CTM_FAKE_CLAUDE_ALT_SYNC: '1', ...mode }, { rows: docRows, top: 0 });
      await waitForScreen(fake, expectedRows(0), 'first paint');
      for (const top of [4, 9]) {
        fake.writeScreen({ rows: docRows, top });
        await waitForScreen(fake, expectedRows(top), `top ${top} on screen`);
      }
      const stream = fake.text();
      assert.ok(stream.startsWith(MODE_SET), 'the mode-set prefix is not part of a paint');
      const frames = stream.slice(MODE_SET.length).split(`${ESC}[?2026l`);
      assert.equal(frames.pop(), '', 'the stream ends on a closing ESC[?2026l');
      assert.equal(frames.length, 3, 'three paints (first + two changes)');
      for (const frame of frames) {
        assert.ok(frame.startsWith(`${ESC}[?2026h`), 'a paint starts with ESC[?2026h');
        assert.equal(count(frame, `${ESC}[?2026h`), 1);
      }
    }
  });

  it('jitter: after one change of top from a to b two paints arrive; the first shows b - 1, the final shows b', async () => {
    const a = 12;
    const b = 20;
    const fake = startFake({}, { rows: docRows, top: a, jitter: true });
    await waitForScreen(fake, expectedRows(a), 'first paint at a (no jitter on the first paint)');
    assert.equal(count(fake.text(), `${ESC}[2J`), 1);
    fake.writeScreen({ rows: docRows, top: b, jitter: true });
    await waitForScreen(fake, expectedRows(b), 'final screen at b');
    const stream = fake.text();
    assert.equal(count(stream, `${ESC}[2J`), 3, 'exactly two paints for one change of top');
    const secondJitterPaint = stream.lastIndexOf(`${ESC}[2J`);
    const afterFirst = await replayScreen(Buffer.from(stream.slice(0, secondJitterPaint), 'utf8'));
    assert.deepEqual(afterFirst, expectedRows(b - 1), 'the first paint shows the screen at b - 1');
    assert.deepEqual(await replayScreen(fake.bytes()), expectedRows(b), 'the final screen shows b');
  });

  it('jitter never goes below 0', async () => {
    const fake = startFake({}, { rows: docRows, top: 5, jitter: true });
    await waitForScreen(fake, expectedRows(5), 'first paint');
    fake.writeScreen({ rows: docRows, top: 0, jitter: true });
    await waitForScreen(fake, expectedRows(0), 'top 0 on screen');
    assert.deepEqual(await replayScreen(fake.bytes()), expectedRows(0));
  });
});

// Exercise the screenshot CLI without a browser, network request or published-asset write.
// The capture script is site-routed (the export routing registry's "site"): a tree without the
// memda.sh site, such as the OSS export, does not ship it, so the subtest skips there by name.
const blogCapturePath = path.join(__dirname, '..', 'tests', 'rendering', 'scenarios', 'blog-screenshots.capture.js');
const blogCaptureSkip = fs.existsSync(blogCapturePath) ? false : 'the site-routed blog screenshot rig is not in this tree';
test('blog screenshot installer refuses missing and incomplete capture receipts', { skip: blogCaptureSkip }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blog-install-refusal-'));
  const run = () => spawnSync(process.execPath, [blogCapturePath, '--install', '--out-dir', root], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, BLOG_DEMO_ROOT: root },
  });
  try {
    const missing = run();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /no staged manifest/);
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ 'fig-1-workspace.png': { width: 1440, height: 900 } }));
    const partial = run();
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /staged set is incomplete/);
    assert.deepEqual(fs.readdirSync(root), ['manifest.json']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
