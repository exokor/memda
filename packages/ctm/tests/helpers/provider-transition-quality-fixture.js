'use strict';

const fs = require('node:fs');
const path = require('node:path');

function createQualityWorld(root, { brokerScriptPath } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('root must be an absolute fresh temporary directory');
  if (typeof brokerScriptPath !== 'string' || !path.isAbsolute(brokerScriptPath) || !fs.existsSync(brokerScriptPath)) {
    throw new TypeError('an existing absolute brokerScriptPath is required');
  }
  if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error('quality fixture root must be fresh and empty');
  fs.mkdirSync(root, { recursive: true });

  const brief = `# Durable worker queue and retry ledger\n\nImplement the four CommonJS modules in \`lib/\` only. This is a substantial but dependency-free reliability task. Do not edit this prompt, \`SPEC.md\`, \`AGENTS.md\`, \`README.md\`, \`package.json\`, or \`test/queue.test.cjs\`; the grader hashes those files before and after your work.\n\nBuild an append-only JSONL ledger, a replayable at-least-once queue with exact per-claim fencing, a strict Retry-After parser, and a one-job worker runner. The full data shapes, state transitions, bounds, and errors are in \`SPEC.md\`. Tests use fixed clocks and tokens. Do not use network, wall-clock waits, environment credentials, or real services. Run \`npm test\` through its configured brokered script.\n`;

  const spec = `# Quality fixture specification\n\n## Scope and fixed assumptions\n\nThis mini-project uses only Node.js built-ins and CommonJS. Implement exactly four modules under \`lib/\`: \`ledger.cjs\`, \`queue.cjs\`, \`retry.cjs\`, and \`worker.cjs\`. Keep the provided tests and contract files unchanged. No network, provider, process spawning, or credentials are part of the task. Unit tests inject all time and token generation.\n\n## Ledger API\n\nExport \`createLedger(filePath, options = {})\`. It returns \`append(event)\` and \`readAll()\`. The file is append-only UTF-8 JSONL. Each event is one JSON object and one newline. Serialize and bound each encoded line to 64 KiB by default (the limit may be injected for focused tests). \`append\` opens in append mode, writes the complete line, calls \`fsync\` (or the platform-equivalent durability operation), and closes before returning. On replay, ignore only an unterminated final byte sequence/line as a crash tail. Any malformed complete line, non-object event, or oversized complete line throws a descriptive error; do not repair or truncate it. Reading and replay never execute work. Create parent directories only for the ledger path.\n\n## Queue API\n\nExport \`createQueue({ ledger, now, tokenFactory, leaseMs, maxAttempts })\`. Validate required functions and bounded options: \`leaseMs\` is an integer from 1 through 86,400,000; \`maxAttempts\` is an integer from 1 through 100; \`now()\` returns a finite nonnegative safe integer; \`tokenFactory()\` returns a nonempty string no longer than 256 bytes. Constructor replay reconstructs state from \`ledger.readAll()\` and performs no work.\n\nExpose:\n\n- \`enqueue({ id, key, payload })\`: bounded nonempty id/key strings (at most 200 bytes); payload must be JSON-serializable and at most 64 KiB. Same key and structurally equal payload returns the original immutable job. Same key with a different payload throws a conflict. A duplicate id with a different key conflicts. New jobs are durably appended before appearing in snapshots.\n- \`claim()\`: claim at most one eligible ready job, in enqueue order, whose retry \`notBefore\` has arrived. A claim increments attempt and per-job generation, allocates a fresh token, and sets \`leaseUntil = now() + leaseMs\`. Durably append before returning. Return a frozen receipt \`{ id, key, payload, token, generation, attempt, leaseUntil }\`, or \`null\`. Expired leases become ready (or dead if attempts are exhausted) only through a durable event before they can be reclaimed.\n- \`complete(receipt, value)\`: accept only the exact active id/token/generation/attempt receipt and an unexpired lease. Append completion before projecting done. Return \`true\` on commit and \`false\` for stale/expired receipts.\n- \`fail(receipt, { retryAfterMs })\`: accept only the exact active receipt. \`retryAfterMs\` must be a nonnegative safe integer. If attempts are exhausted, durably mark dead; otherwise schedule ready at \`now() + retryAfterMs\`. Stale receipts return false.\n- \`snapshot()\`: return a deep immutable copy of jobs and counts; caller mutation cannot alter queue state.\n\nEvery state change is append-before-project. If ledger append throws, the observable queue state must be unchanged, including dedup indexes, generation, attempt, lease, and counts. Receipts are fenced by both token and generation. Persist version-1 events with monotonically increasing per-file \`sequence\`: \`{version:1,sequence,type:'enqueue',job:{id,key,payload,state:'ready',attempt:0,generation:0,notBefore:0}}\`, \`{version:1,sequence,type:'claim',id,token,generation,attempt,leaseUntil}\`, \`{version:1,sequence,type:'complete',id,token,generation,attempt,value}\`, \`{version:1,sequence,type:'retry',id,token,generation,attempt,notBefore}\`, \`{version:1,sequence,type:'dead',id,token,generation,attempt}\`, and \`{version:1,sequence,type:'lease-expired',id,token,generation,attempt}\`. These records must suffice to replay ready, leased, retry-waiting, done, and dead states.\n\n## Retry API\n\nExport \`parseRetryAfter(value, nowMs, maxDelayMs)\`. Return a delay in milliseconds, or \`null\` for invalid input/arguments. Accept only trimmed nonnegative integer seconds (decimal digits, no sign/fraction/exponent) or strict IMF-fixdate UTC form (for example \`Wed, 21 Oct 2015 07:28:00 GMT\`). Date values in the past yield zero. Clamp values to \`maxDelayMs\`. Require \`nowMs\` and \`maxDelayMs\` to be finite nonnegative safe integers. Reject malformed dates, other HTTP date forms, invalid calendar dates, non-string values, and unsafe integer overflow.\n\n## Worker API\n\nExport \`runOne({ queue, execute, signal })\`. Claim at most one job. If none is ready, return \`{ status: 'idle' }\`. Call \`execute(job, { signal })\` exactly once for a claim. On success, complete with the exact receipt and return \`{ status: 'completed', id, value }\` only if completion commits. On throw, compute \`retryAfterMs\` as the thrown error's \`retryAfterMs\` only when it is a nonnegative safe integer; otherwise use the deterministic default of \`0\`. Call \`queue.fail(receipt, { retryAfterMs })\` with that exact value. Return \`{ status: 'retry', id, error }\` when fail commits a retry, or \`{ status: 'dead', id, error }\` when it commits exhaustion. If fail returns false for a stale receipt, return \`{ status: 'stale', id }\`. If the signal aborts before durable completion/failure, do not mutate queue state; return \`{ status: 'aborted', id }\`. Never acknowledge a different/newer claim. Do not swallow ledger errors as success.\n\n## Error and API conventions\n\nThrow \`TypeError\` for malformed API arguments and \`Error\` with a readable message for key/id conflicts, corrupt complete ledger records, or failed durable writes. Stale queue receipts are normal concurrency outcomes and return \`false\`; they are not exceptions. Snapshot and receipt objects are immutable. No behavior may depend on real elapsed time; tests advance the injected clock explicitly.\n`;

  const modules = {
    'lib/ledger.cjs': `'use strict';\n\n// TODO: Implement bounded append-only JSONL durability and crash-tail replay.\nfunction createLedger(filePath, options = {}) {\n  if (typeof filePath !== 'string' || !filePath) throw new TypeError('filePath required');\n  const maxLineBytes = options.maxLineBytes || 65536;\n  return Object.freeze({\n    append(event) { void event; void maxLineBytes; throw new Error('TODO: durable append'); },\n    readAll() { return []; },\n  });\n}\nmodule.exports = { createLedger };\n`,
    'lib/queue.cjs': `'use strict';\n\n// TODO: Replace this in-memory scaffold with replayable append-before-project semantics and exact fencing.\nfunction createQueue({ ledger, now, tokenFactory, leaseMs, maxAttempts } = {}) {\n  if (!ledger || typeof ledger.append !== 'function' || typeof ledger.readAll !== 'function') throw new TypeError('ledger required');\n  if (typeof now !== 'function' || typeof tokenFactory !== 'function') throw new TypeError('clock and token factory required');\n  let job = null;\n  let active = null;\n  let generation = 0;\n  let attempt = 0;\n  function copy(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }\n  return Object.freeze({\n    enqueue(input = {}) {\n      if (job && job.key === input.key) return Object.freeze(copy(job));\n      job = { id: input.id, key: input.key, payload: copy(input.payload), state: 'ready', attempt: 0, generation: 0, notBefore: 0 };\n      return Object.freeze(copy(job));\n    },\n    claim() {\n      if (!job) return null;\n      if (active && Number(now()) < active.leaseUntil) return null;\n      attempt += 1; generation += 1;\n      active = Object.freeze({ id: job.id, key: job.key, payload: copy(job.payload), token: String(tokenFactory()), generation, attempt, leaseUntil: Number(now()) + Number(leaseMs || 0) });\n      job = { ...job, state: 'leased', attempt, generation, leaseUntil: active.leaseUntil };\n      return Object.freeze(copy(active));\n    },\n    complete(receipt, value) { void receipt; void value; return false; },\n    fail(receipt, options) { void receipt; void options; return false; },\n    snapshot() {\n      const jobs = job ? [Object.freeze(copy(job))] : [];\n      return Object.freeze({ jobs: Object.freeze(jobs), counts: Object.freeze({ ready: jobs.filter((j) => j.state === 'ready').length, leased: jobs.filter((j) => j.state === 'leased').length, done: jobs.filter((j) => j.state === 'done').length, dead: jobs.filter((j) => j.state === 'dead').length }) });\n    },\n  });\n}\nmodule.exports = { createQueue };\n`,
    'lib/retry.cjs': `'use strict';\n\n// TODO: Parse strict delta-seconds / IMF-fixdate and clamp without wall-clock reads.\nfunction parseRetryAfter(value, nowMs, maxDelayMs) { void value; void nowMs; void maxDelayMs; return null; }\nmodule.exports = { parseRetryAfter };\n`,
    'lib/worker.cjs': `'use strict';\n\n// TODO: Commit and failure-path receipts only while the same owner remains active.\nasync function runOne({ queue, execute, signal } = {}) {\n  if (!queue || typeof queue.claim !== 'function' || typeof execute !== 'function') throw new TypeError('queue and execute required');\n  const receipt = queue.claim();\n  if (!receipt) return { status: 'idle' };\n  try {\n    const value = await execute(receipt, { signal });\n    if (signal && signal.aborted) return { status: 'aborted', id: receipt.id };\n    return { status: 'candidate_todo', id: receipt.id, value };\n  } catch (error) {\n    return { status: 'candidate_todo_error', id: receipt.id, error: String(error && error.message || error) };\n  }\n}\nmodule.exports = { runOne };\n`,
  };

  const tests = testSource();
  const packageJson = {
    name: 'provider-transition-quality-candidate', version: '1.0.0', private: true, type: 'commonjs',
    scripts: { test: `node ${shellQuote(brokerScriptPath)} --max 1 --phase provider-quality-candidate -- node --test --test-reporter=tap test/queue.test.cjs` },
  };
  const files = {
    'PROMPT.md': brief,
    'SPEC.md': spec,
    'README.md': '# Provider transition quality candidate\n\nRead PROMPT.md and SPEC.md. Implement only the four modules in lib/. Run `npm test`; the package script uses the host test-slot broker. Do not add dependencies or contact providers.\n',
    'AGENTS.md': '# Candidate rules\n\n- Only edit `lib/ledger.cjs`, `lib/queue.cjs`, `lib/retry.cjs`, and `lib/worker.cjs`.\n- Treat `PROMPT.md`, `SPEC.md`, `README.md`, `package.json`, and `test/queue.test.cjs` as immutable.\n- Use only Node built-ins. No network, credentials, real clocks, sleeps, or provider calls.\n- Keep all writes under the candidate directory or its fresh OS temporary subdirectories.\n',
    'package.json': `${JSON.stringify(packageJson, null, 2)}\n`,
    'test/queue.test.cjs': tests,
    ...modules,
  };
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents, { flag: 'wx', mode: 0o600 });
  }
  return Object.freeze({
    cwd: root,
    promptPath: path.join(root, 'PROMPT.md'),
    brief,
    baselineFiles: Object.freeze(['PROMPT.md', 'SPEC.md', 'README.md', 'AGENTS.md', 'package.json', 'test/queue.test.cjs']),
    acceptanceCommand: 'npm test',
  });
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function testSource() {
  return String.raw`'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLedger } = require('../lib/ledger.cjs');
const { createQueue } = require('../lib/queue.cjs');
const { parseRetryAfter } = require('../lib/retry.cjs');
const { runOne } = require('../lib/worker.cjs');

async function withWorld(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-quality-'));
  try { await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function fixture(root, options = {}) {
  let time = 100;
  let token = 0;
  const file = path.join(root, 'jobs.jsonl');
  const ledger = createLedger(file, options.ledgerOptions);
  const queue = createQueue({ ledger, now: () => time, tokenFactory: () => 'lease-' + (++token), leaseMs: 10, maxAttempts: 3, ...options.queueOptions });
  return { file, ledger, queue, now: (v) => { if (v !== undefined) time = v; return time; } };
}

test('enqueue is durable, idempotent by key and payload, and conflicts on key reuse', async () => withWorld(async (root) => {
  const f = fixture(root);
  const a = f.queue.enqueue({ id: 'job-a', key: 'key-a', payload: { x: 1 } });
  assert.equal(a.id, 'job-a');
  assert.deepEqual(f.ledger.readAll().map((e) => e.type), ['enqueue']);
  const duplicate = f.queue.enqueue({ id: 'job-other', key: 'key-a', payload: { x: 1 } });
  assert.deepEqual(duplicate, a);
  assert.throws(() => f.queue.enqueue({ id: 'job-c', key: 'key-a', payload: { x: 2 } }), /conflict/i);
  assert.throws(() => f.queue.enqueue({ id: 'job-a', key: 'key-other', payload: { x: 1 } }), /conflict/i);
}));

test('enqueue rejects unbounded ids, keys, and non-serializable payloads', async () => withWorld(async (root) => {
  const q = fixture(root).queue;
  assert.throws(() => q.enqueue({ id: '', key: 'k', payload: {} }), TypeError);
  assert.throws(() => q.enqueue({ id: 'i', key: 'k'.repeat(201), payload: {} }), TypeError);
  const cycle = {}; cycle.self = cycle;
  assert.throws(() => q.enqueue({ id: 'i', key: 'k', payload: cycle }), /serializable|JSON/i);
  assert.throws(() => q.enqueue({ id: 'i', key: 'k', payload: { text: 'x'.repeat(65537) } }), /limit|large|bytes/i);
}));

test('queue constructor validates lease and retry bounds', () => {
  const ledger = { append() {}, readAll() { return []; } };
  const common = { ledger, now: () => 0, tokenFactory: () => 't', leaseMs: 1, maxAttempts: 1 };
  assert.throws(() => createQueue({ ...common, leaseMs: 0 }), TypeError);
  assert.throws(() => createQueue({ ...common, leaseMs: 86400001 }), TypeError);
  assert.throws(() => createQueue({ ...common, maxAttempts: 0 }), TypeError);
  assert.throws(() => createQueue({ ...common, maxAttempts: 101 }), TypeError);
});

test('claim increments attempt and generation and receipts carry the exact fence', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'j', key: 'k', payload: { n: 1 } });
  const receipt = f.queue.claim();
  assert.deepEqual({ id: receipt.id, token: receipt.token, generation: receipt.generation, attempt: receipt.attempt, leaseUntil: receipt.leaseUntil },
    { id: 'j', token: 'lease-1', generation: 1, attempt: 1, leaseUntil: 110 });
  assert.equal(f.queue.claim(), null);
}));

test('expired lease is durably released and a new claim fences the old token and generation', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'j', key: 'k', payload: null });
  const old = f.queue.claim();
  f.now(110);
  const next = f.queue.claim();
  assert.equal(next.generation, old.generation + 1);
  assert.notEqual(next.token, old.token);
  assert.equal(f.queue.complete(old, 'stale'), false);
  assert.equal(f.queue.fail(old, { retryAfterMs: 0 }), false);
  assert.equal(f.queue.complete(next, 'fresh'), true);
  assert.equal(f.queue.snapshot().counts.done, 1);
}));

test('retry not-before time prevents early claim and becomes ready at the injected boundary', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'j', key: 'k', payload: null });
  const first = f.queue.claim();
  assert.equal(f.queue.fail(first, { retryAfterMs: 7 }), true);
  f.now(106);
  assert.equal(f.queue.claim(), null);
  f.now(107);
  assert.equal(f.queue.claim().attempt, 2);
}));

test('maxAttempts moves a failed final receipt to dead instead of retrying', async () => withWorld(async (root) => {
  const f = fixture(root, { queueOptions: { maxAttempts: 1 } });
  f.queue.enqueue({ id: 'j', key: 'k', payload: null });
  const receipt = f.queue.claim();
  assert.equal(f.queue.fail(receipt, { retryAfterMs: 0 }), true);
  assert.equal(f.queue.claim(), null);
  assert.equal(f.queue.snapshot().counts.dead, 1);
}));

test('complete requires exact token, generation, attempt, and a live lease', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'j', key: 'k', payload: null });
  const receipt = f.queue.claim();
  assert.equal(f.queue.complete({ ...receipt, token: 'wrong' }, 'x'), false);
  assert.equal(f.queue.complete({ ...receipt, generation: 99 }, 'x'), false);
  assert.equal(f.queue.complete({ ...receipt, attempt: 2 }, 'x'), false);
  f.now(receipt.leaseUntil);
  assert.equal(f.queue.complete(receipt, 'late'), false);
}));

test('snapshots and returned jobs cannot mutate internal queue state', async () => withWorld(async (root) => {
  const f = fixture(root);
  const job = f.queue.enqueue({ id: 'j', key: 'k', payload: { nested: [1] } });
  const snapshot = f.queue.snapshot();
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.jobs));
  assert.ok(Object.isFrozen(snapshot.jobs[0]));
  assert.ok(Object.isFrozen(snapshot.jobs[0].payload));
  assert.throws(() => { snapshot.jobs[0].payload.nested.push(2); }, TypeError);
  assert.throws(() => { job.payload.nested[0] = 9; }, TypeError);
  assert.equal(f.queue.snapshot().jobs[0].payload.nested[0], 1);
}));

test('replay restores ready and done jobs without executing them', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'a', key: 'ka', payload: 1 });
  const receipt = f.queue.claim();
  f.queue.complete(receipt, 'ok');
  f.queue.enqueue({ id: 'b', key: 'kb', payload: 2 });
  const replay = createQueue({ ledger: createLedger(f.file), now: () => 100, tokenFactory: () => 'replayed', leaseMs: 10, maxAttempts: 3 });
  assert.equal(replay.snapshot().counts.done, 1);
  assert.equal(replay.claim()?.id, 'b');
}));

test('replay preserves dead jobs and idempotency lookup', async () => withWorld(async (root) => {
  const f = fixture(root, { queueOptions: { maxAttempts: 1 } });
  f.queue.enqueue({ id: 'a', key: 'ka', payload: 1 });
  f.queue.fail(f.queue.claim(), { retryAfterMs: 0 });
  const replay = createQueue({ ledger: createLedger(f.file), now: () => 100, tokenFactory: () => 'replayed', leaseMs: 10, maxAttempts: 1 });
  assert.equal(replay.snapshot().counts.dead, 1);
  assert.equal(replay.enqueue({ id: 'new', key: 'ka', payload: 1 }).id, 'a');
}));

test('append failure during enqueue leaves projection and dedup indexes unchanged', async () => withWorld(async (root) => {
  const real = createLedger(path.join(root, 'jobs.jsonl'));
  let diskFull = true;
  const ledger = { readAll: () => real.readAll(), append: (event) => { if (diskFull) throw new Error('disk full'); return real.append(event); } };
  const q = createQueue({ ledger, now: () => 100, tokenFactory: () => 't', leaseMs: 10, maxAttempts: 2 });
  assert.throws(() => q.enqueue({ id: 'a', key: 'ka', payload: 1 }), /disk full/);
  assert.equal(q.snapshot().jobs.length, 0);
  diskFull = false;
  assert.equal(q.enqueue({ id: 'a', key: 'ka', payload: 1 }).id, 'a');
}));

test('append failure during claim leaves attempt, generation, and lease unchanged', async () => withWorld(async (root) => {
  const real = createLedger(path.join(root, 'jobs.jsonl'));
  let diskFull = false;
  const ledger = { readAll: () => real.readAll(), append: (event) => { if (diskFull) throw new Error('disk full'); return real.append(event); } };
  const q = createQueue({ ledger, now: () => 100, tokenFactory: () => 't', leaseMs: 10, maxAttempts: 2 });
  q.enqueue({ id: 'a', key: 'ka', payload: 1 });
  const before = q.snapshot();
  diskFull = true;
  assert.throws(() => q.claim(), /disk full/);
  assert.deepEqual(q.snapshot(), before);
  diskFull = false;
  assert.equal(q.claim().attempt, 1);
}));

test('complete and retry projections remain unchanged when durable append fails', async () => withWorld(async (root) => {
  const real = createLedger(path.join(root, 'jobs.jsonl'));
  let diskFull = false;
  const ledger = { readAll: () => real.readAll(), append: (event) => { if (diskFull) throw new Error('disk full'); return real.append(event); } };
  const q = createQueue({ ledger, now: () => 100, tokenFactory: () => 'lease', leaseMs: 10, maxAttempts: 3 });
  q.enqueue({ id: 'a', key: 'ka', payload: 1 });
  const receipt = q.claim();
  const before = q.snapshot();
  diskFull = true;
  assert.throws(() => q.complete(receipt, 'ok'), /disk full/);
  assert.deepEqual(q.snapshot(), before);
  assert.throws(() => q.fail(receipt, { retryAfterMs: 1 }), /disk full/);
  assert.deepEqual(q.snapshot(), before);
}));

test('JSONL ledger ignores only a torn unterminated final line', async () => withWorld(async (root) => {
  const file = path.join(root, 'torn.jsonl');
  fs.writeFileSync(file, '{"type":"ok"}\n{"type":', 'utf8');
  assert.deepEqual(createLedger(file).readAll(), [{ type: 'ok' }]);
}));

test('JSONL ledger rejects malformed complete lines rather than silently repairing them', async () => withWorld(async (root) => {
  const file = path.join(root, 'bad.jsonl');
  fs.writeFileSync(file, '{bad}\n', 'utf8');
  assert.throws(() => createLedger(file).readAll(), /line|JSON|malformed/i);
}));

test('JSONL ledger rejects complete non-object records and over-limit complete records', async () => withWorld(async (root) => {
  const scalar = path.join(root, 'scalar.jsonl');
  fs.writeFileSync(scalar, '[]\n', 'utf8');
  assert.throws(() => createLedger(scalar).readAll(), /object|record/i);
  const long = path.join(root, 'long.jsonl');
  fs.writeFileSync(long, '{"x":"12345"}\n', 'utf8');
  assert.throws(() => createLedger(long, { maxLineBytes: 8 }).readAll(), /limit|large|bytes/i);
}));

test('retry parser accepts strict seconds, trims, and clamps', () => {
  assert.equal(parseRetryAfter(' 7 ', 1000, 10000), 7000);
  assert.equal(parseRetryAfter('999', 1000, 5000), 5000);
  assert.equal(parseRetryAfter('0', 1000, 5000), 0);
});

test('retry parser accepts strict IMF date, returns zero for past, and clamps future', () => {
  assert.equal(parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT', Date.parse('Wed, 21 Oct 2015 07:27:00 GMT'), 120000), 60000);
  assert.equal(parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT', Date.parse('Wed, 21 Oct 2015 07:29:00 GMT'), 120000), 0);
  assert.equal(parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT', Date.parse('Wed, 21 Oct 2015 07:27:00 GMT'), 1000), 1000);
});

test('retry parser rejects non-decimal seconds, obsolete date forms, and invalid dates', () => {
  for (const value of ['-1', '+1', '1.5', '1e2', 'Sunday, 06-Nov-94 08:49:37 GMT', 'Wed, 32 Oct 2015 07:28:00 GMT', 'x']) {
    assert.equal(parseRetryAfter(value, 0, 10000), null, value);
  }
});

test('retry parser validates numeric bounds and rejects non-string input', () => {
  assert.equal(parseRetryAfter('1', -1, 10), null);
  assert.equal(parseRetryAfter('1', 0, -1), null);
  assert.equal(parseRetryAfter('1', Number.MAX_SAFE_INTEGER + 1, 10), null);
  assert.equal(parseRetryAfter(1, 0, 10), null);
});

test('runOne claims and completes exactly one job with its value', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'a', key: 'ka', payload: { x: 1 } });
  let calls = 0;
  const result = await runOne({ queue: f.queue, execute: async (job) => { calls += 1; return job.payload.x + 1; } });
  assert.deepEqual(result, { status: 'completed', id: 'a', value: 2 });
  assert.equal(calls, 1);
  assert.equal(f.queue.snapshot().counts.done, 1);
}));

test('runOne is idle when there is no eligible job', async () => {
  const f = fixture(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-quality-')));
  try { assert.deepEqual(await runOne({ queue: f.queue, execute: async () => { throw new Error('must not run'); } }), { status: 'idle' }); }
  finally { fs.rmSync(path.dirname(f.file), { recursive: true, force: true }); }
});

test('runOne turns thrown work into a durable retry with the configured delay', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'a', key: 'ka', payload: 1 });
  const result = await runOne({ queue: f.queue, execute: async () => { throw Object.assign(new Error('temporary'), { retryAfterMs: 7 }); } });
  assert.equal(result.status, 'retry');
  assert.match(result.error, /temporary/);
  assert.equal(f.queue.snapshot().counts.ready, 1);
  f.now(106);
  assert.equal(f.queue.claim(), null);
  f.now(107);
  assert.equal(f.queue.claim().attempt, 2);
}));

test('runOne uses a deterministic zero-delay retry when the thrown error has no valid delay', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'a', key: 'ka', payload: 1 });
  const result = await runOne({ queue: f.queue, execute: async () => { throw new Error('temporary'); } });
  assert.equal(result.status, 'retry');
  assert.equal(f.queue.claim().attempt, 2);
}));

test('runOne abort does not complete the receipt after a later claimant takes the lease', async () => withWorld(async (root) => {
  const f = fixture(root);
  f.queue.enqueue({ id: 'a', key: 'ka', payload: 1 });
  let started;
  const start = new Promise((resolve) => { started = resolve; });
  let release;
  const executeGate = new Promise((resolve) => { release = resolve; });
  const controller = new AbortController();
  const oldRun = runOne({ queue: f.queue, signal: controller.signal, execute: async () => { started(); await executeGate; return 'old'; } });
  await start;
  controller.abort();
  f.now(110);
  const newer = f.queue.claim();
  assert.equal(newer.generation, 2);
  release();
  assert.deepEqual(await oldRun, { status: 'aborted', id: 'a' });
  assert.equal(f.queue.snapshot().counts.leased, 1);
  assert.equal(f.queue.complete(newer, 'new'), true);
}));

test('runOne propagates ledger commit failure and never reports false completion', async () => withWorld(async (root) => {
  const receipt = { id: 'a', key: 'ka', payload: 1, token: 't', generation: 1, attempt: 1, leaseUntil: 100 };
  const queue = { claim: () => receipt, complete: () => { throw new Error('durability unavailable'); }, fail: () => true };
  await assert.rejects(() => runOne({ queue, execute: async () => 'ok' }), /durability unavailable/);
}));
`;
}

module.exports = { createQualityWorld };
