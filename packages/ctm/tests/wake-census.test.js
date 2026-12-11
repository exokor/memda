'use strict';

// @test-inputs: ../bin/wake-census.js

// The wake-census CLI: the JSON document it emits and its printed text report are verified here.
//
// The census CLI is exercised IN PROCESS through its real entry point, `main(argv, io)`, with
// in-memory sinks for stdout/stderr: this file is in the unit tier, which may not spawn a child
// process, and `main` returns its exit code instead of calling `process.exit`, so both the printed
// text and the code are asserted directly.
//
// Three things are proved here:
//   1. On two hand-written fixture transcripts, EVERY class count, token sum,
//      noop/tool count, first-context sum, dupe counter and backgrounded-MCP tool count equals the
//      hand-computed expectation below, and the `--json` document is byte-stable and key-sorted.
//   2. the class rules themselves -- the anchored-header table (and the five header families the
//      reference deliberately SKIPS) as a direct table test, so a rule change names itself.
//   3. A transcript far larger than any buffer is scanned with the file never held whole:
//      the fixture's own read path is instrumented while the scan runs, so the scan must open it
//      through a streaming reader, must move every byte of it through that reader in bounded chunks,
//      and may never hand it to a whole-file read. Counted this way the proof is a function of the
//      program, not of the host (see the note above the test).
//
// The fixtures contain invented ids only (abcdef01-..., cafebabe, 01m7aaaaaaaaaaaa) and no real
// transcript text. Every read is of a fixture under tests/fixtures/ or of a file this test wrote
// into its own os.tmpdir() directory; nothing here touches ~/.claude, the data dir, or a port.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const census = require('../bin/wake-census');

const FIXTURES = path.join(__dirname, 'fixtures', 'wake-census');
const SINCE = '2026-11-01';

// --- the hand-computed expectation (session-a + session-b) ---------------------------------------

// One wake per record whose class is named; the numbers are the usage of the assistant records that
// follow it, de-duplicated by message.id. session-a carries the ten classes and the noop/tool split,
// session-b carries the table-B dedupe counters. `tool` counts WAKES whose reply made at least one
// tool call (the reference's tool%), not tool calls; `noop` counts wakes with no tool call and under
// 400 characters of reply text.
const EXPECTED_CLASSES = {
  owner: { wakes: 2, inputPlusWrite: 41000, cacheRead: 780000, output: 3500, noop: 0, tool: 2, firstCtxSum: 290000 },
  'bg-task-notification': { wakes: 4, inputPlusWrite: 1100, cacheRead: 350000, output: 1100, noop: 3, tool: 1, firstCtxSum: 351100 },
  'stop-hook-notice': { wakes: 6, inputPlusWrite: 1400, cacheRead: 540000, output: 1200, noop: 3, tool: 3, firstCtxSum: 541400 },
  'native-cross-session': { wakes: 2, inputPlusWrite: 200, cacheRead: 325000, output: 200, noop: 2, tool: 0, firstCtxSum: 325200 },
  'agent-hand-back': { wakes: 1, inputPlusWrite: 0, cacheRead: 10000, output: 0, noop: 1, tool: 0, firstCtxSum: 10000 },
  'ctm-program-update': { wakes: 1, inputPlusWrite: 300, cacheRead: 90000, output: 200, noop: 0, tool: 1, firstCtxSum: 90300 },
  'ctm-program-notice': { wakes: 2, inputPlusWrite: 500, cacheRead: 180000, output: 600, noop: 1, tool: 1, firstCtxSum: 180500 },
  'ctm-session-ask': { wakes: 1, inputPlusWrite: 100, cacheRead: 70000, output: 100, noop: 0, tool: 1, firstCtxSum: 70100 },
  'system-notification': { wakes: 1, inputPlusWrite: 700, cacheRead: 30000, output: 300, noop: 0, tool: 1, firstCtxSum: 30700 },
  'system-reminder-only': { wakes: 1, inputPlusWrite: 10000, cacheRead: 50000, output: 100, noop: 1, tool: 0, firstCtxSum: 60000 },
};

const EXPECTED_TOTAL_WAKES = 21;

const EXPECTED_DUPES = {
  'bg task: MCP tool moved to background': 2,
  'bg task: killed notice for a task the agent itself stopped': 1,
  'bg task: notice for a task whose output the agent already read': 1,
  'bg task: status completed': 3,
  'bg task: status killed': 1,
  'program notice: landing': 1,
  'program notice: landing ALREADY notified/known': 1,
  'stop-hook: gate-watch': 1,
  'stop-hook: landing notice': 2,
  'stop-hook: landing notice AFTER agent already read landed state': 2,
  'stop-hook: landing notice repeated for same job': 1,
  'stop-hook: other': 1,
  'stop-hook: worker notice': 2,
  'stop-hook: worker notice AFTER agent already read the terminal status': 2,
  'stop-hook: worker notice repeated for same worker': 1,
};

const EXPECTED_BACKGROUNDED_MCP = { memda_landing_wait: 1, memda_worker_wait: 1 };
const EXPECTED_LEAD_WAKE_MODE = { hook: 1, wait: 1 };

// --- helpers -------------------------------------------------------------------------------------

function capture() {
  const chunks = [];
  return {
    stream: { write(chunk) { chunks.push(String(chunk)); return true; } },
    text() { return chunks.join(''); },
  };
}

async function runCli(args) {
  const stdout = capture();
  const stderr = capture();
  const code = await census.main(args, { stdout: stdout.stream, stderr: stderr.stream });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

async function runJson(args) {
  const result = await runCli([...args, '--json']);
  assert.equal(result.code, 0, `expected exit 0, stderr: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function totalWakes(document) {
  return Object.values(document.classes).reduce((sum, entry) => sum + entry.wakes, 0);
}

// JSON.parse preserves key insertion order for non-numeric keys, so this reads the emitted order.
function assertSortedKeys(value, trail) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSortedKeys(item, `${trail}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  const keys = Object.keys(value);
  assert.deepEqual(keys, [...keys].sort(), `keys are not sorted at ${trail}`);
  for (const key of keys) assertSortedKeys(value[key], `${trail}.${key}`);
}

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// --- The fixture census -------------------------------------------------------------

test('fixture census: every class count, token sum, noop/tool count and ctx sum matches', async () => {
  const document = await runJson(['--root', FIXTURES, '--since', SINCE]);
  assert.equal(document.since, SINCE);
  assert.equal(document.until, null);
  assert.equal(document.files, 2);
  assert.deepEqual(Object.keys(document.classes).sort(), [...census.CLASSES].sort());
  assert.deepEqual(document.classes, EXPECTED_CLASSES);
  assert.equal(totalWakes(document), EXPECTED_TOTAL_WAKES);
});

test('fixture census: the duplicate-notice counters and the backgrounded-MCP grouping match', async () => {
  const document = await runJson(['--root', FIXTURES, '--since', SINCE]);
  assert.deepEqual(document.dupes, EXPECTED_DUPES);
  assert.deepEqual(document.backgroundedMcp, EXPECTED_BACKGROUNDED_MCP);
});

test('fixture census: lead-wake-mode counts hook vs wait in tool results', async () => {
  const document = await runJson(['--root', FIXTURES, '--since', SINCE]);
  assert.deepEqual(document.leadWakeMode, EXPECTED_LEAD_WAKE_MODE);
});

// The whole text report, pinned: the table (descending cache-read, the reference's order), the
// table-B counters, the open-question line and the backgrounded-MCP grouping.
const EXPECTED_TEXT = [
  'files 2',
  'class                        wakes   in+cw M  cacheRd M    out M  noop%  tool% ctx/wake k',
  'owner                            2       0.0        0.8     0.00     0%   100%       145',
  'stop-hook-notice                 6       0.0        0.5     0.00    50%    50%        90',
  'bg-task-notification             4       0.0        0.3     0.00    75%    25%        88',
  'native-cross-session             2       0.0        0.3     0.00   100%     0%       163',
  'ctm-program-notice               2       0.0        0.2     0.00    50%    50%        90',
  'ctm-program-update               1       0.0        0.1     0.00     0%   100%        90',
  'ctm-session-ask                  1       0.0        0.1     0.00     0%   100%        70',
  'system-reminder-only             1       0.0        0.1     0.00   100%     0%        60',
  'system-notification              1       0.0        0.0     0.00     0%   100%        31',
  'agent-hand-back                  1       0.0        0.0     0.00   100%     0%        10',
  'TOTAL wakes 21 in+cw 0.1M cacheRead 2.4M out 0.01M',
  '',
  'dupes (duplicate-notice counters: was the fact already known when the notice arrived?)',
  '     2  bg task: MCP tool moved to background',
  '     1  bg task: killed notice for a task the agent itself stopped',
  '     1  bg task: notice for a task whose output the agent already read',
  '     3  bg task: status completed',
  '     1  bg task: status killed',
  '     1  program notice: landing',
  '     1  program notice: landing ALREADY notified/known',
  '     1  stop-hook: gate-watch',
  '     2  stop-hook: landing notice',
  '     2  stop-hook: landing notice AFTER agent already read landed state',
  '     1  stop-hook: landing notice repeated for same job',
  '     1  stop-hook: other',
  '     2  stop-hook: worker notice',
  '     2  stop-hook: worker notice AFTER agent already read the terminal status',
  '     1  stop-hook: worker notice repeated for same worker',
  '',
  'lead-wake-mode "lead_wake":"hook" 1 · "lead_wake":"wait" 1',
  'backgrounded MCP notifications by tool',
  '     1  memda_landing_wait',
  '     1  memda_worker_wait',
  '',
].join('\n');

test('text output prints the table, the dupes and the lead-wake-mode line', async () => {
  const result = await runCli(['--root', FIXTURES, '--since', SINCE]);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, EXPECTED_TEXT);
});

test('--json is byte-stable across two runs and every object is key-sorted', async () => {
  const first = await runCli(['--root', FIXTURES, '--since', SINCE, '--json']);
  const second = await runCli(['--root', FIXTURES, '--since', SINCE, '--json']);
  assert.equal(first.code, 0);
  assert.equal(first.stdout, second.stdout);
  const document = JSON.parse(first.stdout);
  assertSortedKeys(document, '$');
});

test('--since/--until filter records: each fixture session falls on its own day', async () => {
  // session-b is 2026-11-03, session-a is 2026-11-02.
  const laterOnly = await runJson(['--root', FIXTURES, '--since', '2026-11-03']);
  assert.equal(laterOnly.files, 2, 'the mtime filter is not the record filter');
  assert.equal(totalWakes(laterOnly), 10);
  assert.equal(laterOnly.classes.owner.wakes, 1);
  assert.equal(laterOnly.classes['agent-hand-back'].wakes, 0);

  const earlierOnly = await runJson(['--root', FIXTURES, '--since', SINCE, '--until', '2026-11-02']);
  assert.equal(totalWakes(earlierOnly), 11);
  assert.equal(earlierOnly.classes['native-cross-session'].wakes, 2);
  assert.equal(earlierOnly.classes['stop-hook-notice'].wakes, 1);
});

test('a bad argument or root is a usage error, not a crash', async () => {
  const badFlag = await runCli(['--nope']);
  assert.equal(badFlag.code, 1);
  assert.match(badFlag.stderr, /unknown argument --nope/);

  const badDate = await runCli(['--since', 'yesterday']);
  assert.equal(badDate.code, 1);
  assert.match(badDate.stderr, /--since needs YYYY-MM-DD/);

  const badRoot = await runCli(['--root', path.join(FIXTURES, 'does-not-exist')]);
  assert.equal(badRoot.code, 1);
  assert.match(badRoot.stderr, /--root is not a directory/);
});

// --- the class rules as a table ------------------------------------------------------------------

test('class rules: anchored headers, and the five header families the reference skips', () => {
  const cases = [
    ['<task-notification>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>', 'bg-task-notification'],
    ['<task-notification>\n<summary>Stop hook feedback: worker-watch</summary>\n</task-notification>', 'stop-hook-notice'],
    ['Another Claude session sent a message: hi', 'native-cross-session'],
    ['<cross-session-message from="cafebabe">hi</cross-session-message>', 'native-cross-session'],
    ['<agent-message from="cafebabe">\n[Subagent hand-back] done\n</agent-message>', 'agent-hand-back'],
    ['[program example-review] 2 updates - message: EM: land it', 'ctm-program-update'],
    ['[program notice] 1 update - CODE RED', 'ctm-program-notice'],
    ['[session ask] 1 message ── 1/1 · ask from lane-x', 'ctm-session-ask'],
    ['<session-reply id="cafebabe">ok</session-reply>', 'ctm-session-ask'],
    ['[SYSTEM NOTIFICATION - NOT USER INPUT]\nsomething finished', 'system-notification'],
    ['<system-reminder>\na reminder\n</system-reminder>', 'system-reminder-only'],
    ['Please land the fixture change.', 'owner'],
    ['', 'owner'],
    // these non-wake header families are skipped
    ['<local-command-stdout>x</local-command-stdout>', null],
    ['<command-name>/demo</command-name>', null],
    ['Base directory for this skill: /tmp/skills/demo', null],
    ['(Re-invocation of the /demo skill)', null],
    ['This session is being continued from a previous conversation', null],
    ['[Request interrupted by user]', null],
    // anchored only: the same words later in the text are the owner's own content
    ['quoted: <task-notification> is a header', 'owner'],
    ['prefix [program notice] 1 update', 'owner'],
    // the whole program head is required, not just the label
    ['[program notice] is what the header calls it', 'owner'],
    ['[program example-review] several updates - message: EM: land it', 'owner'],
    // ... and `\d+ updates?` is satisfied by 0 and by the singular
    ['[program example-review] 0 update', 'ctm-program-update'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(census.classifyWakeText(text), expected, `classified ${JSON.stringify(text)}`);
  }
  // leading whitespace is stripped before the anchor is tested
  assert.equal(census.classifyWakeText('\n\n  <system-reminder>x\n</system-reminder>'), 'system-reminder-only');
});

test('a tool-result record is not a wake text and does not end the open wake', () => {
  const toolResult = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'read ok' }] },
  };
  assert.equal(census.textOfMessage(toolResult.message), null);
  assert.equal(census.isWakeRecord(toolResult), true, 'it is a candidate wake record');
  assert.equal(census.wakeTextOf(toolResult), null, 'but it yields no wake text');
  // a text block beside a tool_result block is still not a wake (the reference returns None)
  const mixed = { role: 'user', content: [{ type: 'text', text: 'note' }, { type: 'tool_result', content: 'x' }] };
  assert.equal(census.textOfMessage(mixed), null);
});

test('an isMeta user record is a wake only when it carries a native cross-session message', () => {
  const peer = { type: 'user', isMeta: true, message: { content: 'Another Claude session sent a message: hi' } };
  const systemInjected = { type: 'user', isMeta: true, message: { content: 'You are a helpful agent.' } };
  const sidechain = { type: 'user', isMeta: true, isSidechain: true, message: { content: '<cross-session-message>x</cross-session-message>' } };
  assert.equal(census.isWakeRecord(peer), true);
  assert.equal(census.isWakeRecord(systemInjected), false);
  assert.equal(census.isWakeRecord(sidechain), false);
  const queued = {
    type: 'attachment',
    attachment: { type: 'queued_command', prompt: 'hello' },
  };
  const environment = { type: 'attachment', attachment: { type: 'environment', snapshot: {} } };
  assert.equal(census.isWakeRecord(queued), true);
  assert.equal(census.wakeTextOf(queued), 'hello');
  assert.equal(census.isWakeRecord(environment), false);
});

test('subagent transcripts are not census inputs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-census-root-'));
  tempDirs.push(root);
  const project = path.join(root, 'project');
  const session = path.join(project, 'session-1');
  fs.mkdirSync(path.join(session, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(project, 'session-1.jsonl'), '');
  fs.writeFileSync(path.join(session, 'subagents', 'agent-1.jsonl'), '');
  fs.writeFileSync(path.join(project, 'notes.txt'), '');
  const listed = census.listTranscripts(root, 0);
  assert.deepEqual(listed, [path.join(project, 'session-1.jsonl')]);
});

// --- Streaming ------------------------------------------------------------------------------

// "Never held whole" is asserted as a COUNT of what the scan reads, not as a heap sample. Sampling
// `process.memoryUsage().heapUsed` while the scan runs (even right after a forced collection) cannot
// carry this assertion: the number depends on how much CPU the collector's background work got, so a
// loaded host can show large spurious "growth" for the same correct, line-by-line scan. What is
// instrumented here instead is the fixture's own read path, for the duration of the scan only: one
// streaming reader, no chunk above a megabyte, every byte moved through it, and no whole-file read
// API touched. Every count below is identical on an idle host and on a loaded one.
function instrumentTranscriptReads(target) {
  const realCreateReadStream = fs.createReadStream;
  const realReadFileSync = fs.readFileSync;
  const realReadFile = fs.readFile;
  const realPromisesReadFile = fs.promises.readFile;
  const state = { streams: 0, bytesDelivered: 0, largestChunk: 0, wholeFileReads: [] };
  const isTarget = (file) => String(file) === target;
  fs.createReadStream = function instrumentedCreateReadStream(file, options) {
    const stream = realCreateReadStream.call(this, file, options);
    if (!isTarget(file)) return stream;
    state.streams += 1;
    // Counted on the stream INSTANCE, so the readable's prototype and readline's own flow control
    // are untouched: every chunk the census is handed passes through here exactly once.
    const push = stream.push;
    stream.push = function countedPush(chunk, encoding) {
      if (chunk) {
        const size = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        state.bytesDelivered += size;
        state.largestChunk = Math.max(state.largestChunk, size);
      }
      return push.call(this, chunk, encoding);
    };
    return stream;
  };
  const recordWholeFileRead = (file) => {
    if (isTarget(file)) state.wholeFileReads.push(String(file));
  };
  fs.readFileSync = function instrumentedReadFileSync(file, ...rest) {
    recordWholeFileRead(file);
    return realReadFileSync.call(this, file, ...rest);
  };
  fs.readFile = function instrumentedReadFile(file, ...rest) {
    recordWholeFileRead(file);
    return realReadFile.call(this, file, ...rest);
  };
  fs.promises.readFile = function instrumentedPromisesReadFile(file, ...rest) {
    recordWholeFileRead(file);
    return realPromisesReadFile.call(this, file, ...rest);
  };
  state.restore = () => {
    fs.createReadStream = realCreateReadStream;
    fs.readFileSync = realReadFileSync;
    fs.readFile = realReadFile;
    fs.promises.readFile = realPromisesReadFile;
  };
  return state;
}

test('a 48 MB transcript is scanned without the file ever being held whole', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-census-stream-'));
  tempDirs.push(root);
  const file = path.join(root, 'big.jsonl');
  const LINES = 3000;
  const BODY = 'x'.repeat(16 * 1024);
  const stream = fs.createWriteStream(file);
  for (let index = 0; index < LINES; index += 1) {
    stream.write(`${JSON.stringify({
      type: 'user',
      isSidechain: false,
      timestamp: '2026-11-05T10:00:00.000Z',
      message: { role: 'user', content: `${BODY} ${index}` },
    })}\n`);
  }
  await new Promise((resolve, reject) => {
    stream.on('error', reject);
    stream.end(resolve);
  });
  const bytes = fs.statSync(file).size;
  assert.ok(bytes > 40 * 1024 * 1024, `fixture is ${bytes} bytes`);

  const reads = instrumentTranscriptReads(file);
  let document;
  try {
    document = await runJson(['--root', root, '--since', SINCE]);
  } finally {
    reads.restore();
  }

  assert.equal(document.classes.owner.wakes, LINES);
  assert.equal(document.classes.owner.noop, LINES, 'each wake had no assistant records');
  assert.deepEqual(reads.wholeFileReads, [], 'the fixture is never handed to a whole-file read');
  assert.equal(reads.streams, 1, 'the fixture is scanned through one streaming reader');
  assert.equal(reads.bytesDelivered, bytes, 'every byte of the fixture moved through that reader');
  assert.ok(reads.largestChunk > 0 && reads.largestChunk <= 1024 * 1024,
    `the reader held one bounded chunk at a time; the largest was ${reads.largestChunk} of ${bytes} bytes`);
});
