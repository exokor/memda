'use strict';

// The
// per-phase ADMISSION-WAIT record.
//
// WHAT THIS PINS. A gate phase row must say how long the phase SAT WAITING for a test slot, not only
// how long it ran. The measurement is data, not prose: tools/test-slot-broker/admission-log.js is the
// ONE writer (each slot requester appends one `{"phase":…,"waitedMs":…}` line the moment an acquire
// resolves) and the ONE reader (sumAdmissionWaitForPhase), and tools/test-gate.sh appends the summed
// whole seconds to the phase row as `, admission-wait Ns` right after `foreign-test-procs N`.
//
// (a) the recorder writes exactly ONE well-formed line per acquisition, and NOTHING at all when the
//     gate's env var is unset -- so an ordinary session/nightly run is unchanged;
// (b) the summing helper is per phase, and an empty or missing file reads 0 -- never a failure;
// (c) the gate ROW itself carries the new field, in the one place it is built (a source-level pin,
//     because the row is assembled by bash and only its bytes are observable).
//
// Plus the unlisted shapes this file drives directly: concurrent appenders interleave WHOLE lines
// (the single O_APPEND write), malformed/foreign lines are skipped without losing real ones, the
// phase falls back to the env var a wrapper published for its descendants, unmeasurable inputs are
// refused rather than recorded as 0, and every failure path returns rather than throws.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const admissionLog = require('../tools/test-slot-broker/admission-log');
const { ADMISSION_LOG_ENV, ADMISSION_PHASE_ENV } = admissionLog;
const { binScript } = require('../packages/shared/repo-root');

const CLI = require.resolve('../tools/test-slot-broker/admission-log.js');
const GATE = binScript('test-gate.sh', __dirname);
const WRAPPER = binScript('with-test-slots.js', __dirname);
const ACQUIRE_EXACT = require.resolve('../tools/test-slot-delegation/parts/03-acquire-exact.js');

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
}

// ---------------------------------------------------------------------------
// (a) the recorder: one well-formed line per acquisition, nothing when unset
// ---------------------------------------------------------------------------

test('(a): the recorder appends one well-formed JSON line per acquisition, in order', (t) => {
  const dir = tmpDir(t, 'admission-log-write-');
  const file = path.join(dir, 'admission-wait.jsonl');
  const env = { [ADMISSION_LOG_ENV]: file };

  assert.equal(admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 1500, env }), true);
  assert.equal(admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 250, env }), true);
  assert.equal(admissionLog.recordAdmissionWait({ phase: 'memda-unit', waitedMs: 0, env }), true);

  const rows = lines(file).map((line) => JSON.parse(line));
  assert.deepEqual(rows, [
    { phase: 'ctm-unit', waitedMs: 1500 },
    { phase: 'ctm-unit', waitedMs: 250 },
    { phase: 'memda-unit', waitedMs: 0 },
  ]);
  // Append, never truncate: three calls are three lines.
  assert.equal(lines(file).length, 3);
});

test('(a): the recorder writes NOTHING when the gate env var is unset or empty', (t) => {
  const dir = tmpDir(t, 'admission-log-off-');
  const file = path.join(dir, 'admission-wait.jsonl');

  // No key at all, and an empty value, both mean "not inside a gate".
  assert.equal(admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 5, env: {} }), false);
  assert.equal(admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 5, env: { [ADMISSION_LOG_ENV]: '' } }), false);
  // Even with a phase published, an absent log path writes nothing anywhere.
  assert.equal(admissionLog.recordAdmissionWait({ waitedMs: 5, env: { [ADMISSION_PHASE_ENV]: 'ctm-unit' } }), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('(a): concurrent appenders interleave WHOLE lines (one O_APPEND write per record)', async (t) => {
  const dir = tmpDir(t, 'admission-log-race-');
  const file = path.join(dir, 'admission-wait.jsonl');
  const children = 5;
  const perChild = 40;
  const script = [
    'const log = require(process.argv[1]);',
    'const env = { [log.ADMISSION_LOG_ENV]: process.argv[2] };',
    `for (let i = 0; i < ${perChild}; i += 1) log.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 1, env });`,
  ].join('\n');

  await Promise.all(Array.from({ length: children }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, CLI, file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${stderr}`))));
  })));

  const rows = lines(file);
  assert.equal(rows.length, children * perChild);
  // Every single line must parse on its own: a torn write would leave a partial JSON line behind.
  for (const row of rows) assert.deepEqual(JSON.parse(row), { phase: 'ctm-unit', waitedMs: 1 });
});

test('an unmeasurable waitedMs is refused, never recorded as 0', (t) => {
  const dir = tmpDir(t, 'admission-log-badms-');
  const file = path.join(dir, 'admission-wait.jsonl');
  const env = { [ADMISSION_LOG_ENV]: file };

  for (const bad of [Number.NaN, -1, Infinity, '5', null, undefined]) {
    assert.equal(admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: bad, env }), false, `refused: ${String(bad)}`);
  }
  assert.equal(fs.existsSync(file), false);
});

test('the phase falls back to the env var a wrapper published for its descendants', (t) => {
  const dir = tmpDir(t, 'admission-log-phase-');
  const file = path.join(dir, 'admission-wait.jsonl');
  const env = { [ADMISSION_LOG_ENV]: file, [ADMISSION_PHASE_ENV]: 'test-substrate' };

  // The nested pool's acquire has no `--phase` of its own; the wrapper publishes one for it.
  assert.equal(admissionLog.recordAdmissionWait({ waitedMs: 7, env }), true);
  // An explicit phase always wins over the ambient one.
  assert.equal(admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 8, env }), true);

  assert.deepEqual(lines(file).map((line) => JSON.parse(line)), [
    { phase: 'test-substrate', waitedMs: 7 },
    { phase: 'ctm-unit', waitedMs: 8 },
  ]);
});

test('a write that cannot happen returns false instead of throwing (the caller is mid-acquire)', (t) => {
  const dir = tmpDir(t, 'admission-log-fail-');
  // A missing parent directory makes the open fail; the record is dropped, never raised.
  const env = { [ADMISSION_LOG_ENV]: path.join(dir, 'no-such-dir', 'admission-wait.jsonl') };
  assert.equal(admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 3, env }), false);
});

// ---------------------------------------------------------------------------
// (b) the summing helper: per phase, 0 for empty/missing
// ---------------------------------------------------------------------------

test('(b): the sum is per phase and ignores other phases entirely', (t) => {
  const dir = tmpDir(t, 'admission-log-sum-');
  const file = path.join(dir, 'admission-wait.jsonl');
  const env = { [ADMISSION_LOG_ENV]: file };

  admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 1500, env });
  admissionLog.recordAdmissionWait({ phase: 'memda-unit', waitedMs: 900, env });
  admissionLog.recordAdmissionWait({ phase: 'ctm-unit', waitedMs: 250, env });
  admissionLog.recordAdmissionWait({ phase: 'ctm-lint', waitedMs: 10, env });

  assert.equal(admissionLog.sumAdmissionWaitForPhase(file, 'ctm-unit'), 1750);
  assert.equal(admissionLog.sumAdmissionWaitForPhase(file, 'memda-unit'), 900);
  assert.equal(admissionLog.sumAdmissionWaitForPhase(file, 'privacy'), 0);
  // A null phase sums every row (diagnostics only), never a per-phase answer.
  assert.equal(admissionLog.sumAdmissionWaitForPhase(file, null), 2660);
  assert.equal(admissionLog.admissionWaitSeconds(file, 'ctm-unit'), 2);
  assert.equal(admissionLog.admissionWaitSeconds(file, 'privacy'), 0);
});

test('(b): an empty or missing file reads 0, never an error', (t) => {
  const dir = tmpDir(t, 'admission-log-empty-');
  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');

  assert.equal(admissionLog.sumAdmissionWaitForPhase(empty, 'ctm-unit'), 0);
  assert.equal(admissionLog.sumAdmissionWaitForPhase(path.join(dir, 'never-created.jsonl'), 'ctm-unit'), 0);
  assert.equal(admissionLog.admissionWaitSeconds(path.join(dir, 'never-created.jsonl'), 'ctm-unit'), 0);
  // A directory (a surprise read) is 0 too: the reader is total for the gate's sake.
  assert.equal(admissionLog.sumAdmissionWaitForPhase(dir, 'ctm-unit'), 0);
});

test('(b): malformed or foreign lines are skipped and real rows still count', (t) => {
  const dir = tmpDir(t, 'admission-log-junk-');
  const file = path.join(dir, 'admission-wait.jsonl');
  fs.writeFileSync(file, [
    '{"phase":"ctm-unit","waitedMs":100}',
    'not json at all',
    '{"phase":"ctm-unit","waitedMs":"5"}', // a string is not a measurement
    '{"phase":"ctm-unit","waitedMs":-3}', // a negative is not a wait
    '[1,2,3]',
    'null',
    '{"phase":"ctm-unit","waitedMs":400}',
    '',
  ].join('\n'));

  assert.equal(admissionLog.sumAdmissionWaitForPhase(file, 'ctm-unit'), 500);
});

// ---------------------------------------------------------------------------
// (b) the CLI the gate calls
// ---------------------------------------------------------------------------

test('(b): the sum CLI prints the whole seconds the gate puts in the row', (t) => {
  const dir = tmpDir(t, 'admission-log-cli-');
  const file = path.join(dir, 'admission-wait.jsonl');
  fs.writeFileSync(file, '{"phase":"ctm-unit","waitedMs":1500}\n{"phase":"ctm-unit","waitedMs":900}\n{"phase":"memda-unit","waitedMs":4800}\n');

  const hit = spawnSync(process.execPath, [CLI, 'sum', '--file', file, '--phase', 'ctm-unit'], { encoding: 'utf8' });
  assert.equal(hit.status, 0, hit.stderr);
  assert.equal(hit.stdout, '2\n');

  // The gate calls this for EVERY phase, so a missing file is a clean 0 -- never a non-zero exit.
  const miss = spawnSync(process.execPath, [CLI, 'sum', '--file', path.join(dir, 'absent.jsonl'), '--phase', 'ctm-unit'], { encoding: 'utf8' });
  assert.equal(miss.status, 0, miss.stderr);
  assert.equal(miss.stdout, '0\n');

  // A usage error is exit 2 and writes no number.
  const bad = spawnSync(process.execPath, [CLI, 'sum'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
});

// ---------------------------------------------------------------------------
// (c) the gate row carries the field, and the requesters are the ones recording
// ---------------------------------------------------------------------------

test('(c): the gate builds its phase-row detail with `admission-wait Ns` right after foreign-test-procs', () => {
  const gate = fs.readFileSync(GATE, 'utf8');
  assert.match(
    gate,
    /foreign-test-procs \$\{foreign_start\}, admission-wait \$\{admission_wait_s\}s/,
    'the phase row detail must carry the summed admission wait immediately after foreign-test-procs',
  );
  assert.match(gate, /admission-log\.js" sum --file "\$GATE_TMP\/admission-wait\.jsonl" --phase "\$name"/,
    'the gate must sum the phase log through the admission-log CLI, by phase name');
  assert.match(gate, /export CTM_GATE_ADMISSION_LOG="\$GATE_TMP\/admission-wait\.jsonl"/,
    'the gate must export the per-run log path to every slot requester');
});

test('(c): both slot requesters record the wait, and only inside a gate', () => {
  const wrapper = fs.readFileSync(WRAPPER, 'utf8');
  assert.match(wrapper, /function recordAcquireWait\(phase, startedAt, env\) \{\s*\n\s*admissionLog\.recordAdmissionWait\(\{ phase, waitedMs: Date\.now\(\) - startedAt, env \}\);/,
    'the host-broker wrapper must record its own client-side acquire wait through one helper');
  const startedAtIdx = wrapper.indexOf('const admissionWaitStartedAt = Date.now();');
  const recordIdx = wrapper.indexOf('recordAcquireWait(phase, admissionWaitStartedAt, env);');
  assert.ok(startedAtIdx > -1 && recordIdx > startedAtIdx,
    'the wrapper must time from just before its acquire branch to the resolving grant');
  assert.match(wrapper, /admissionLog\.resolveLogPath\(env\) === null[\s\S]{0,200}ADMISSION_PHASE_ENV\]/,
    'the wrapper must publish its phase to descendants only inside a gate');

  const acquireExact = fs.readFileSync(ACQUIRE_EXACT, 'utf8');
  assert.match(acquireExact, /admissionLog\.recordAdmissionWait\(\{ waitedMs: Date\.now\(\) - requestedAt \}\)/,
    'the nested pool must record its own acquire wait');
});
