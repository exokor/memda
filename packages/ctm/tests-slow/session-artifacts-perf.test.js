'use strict';

// Perf: the wall/CPU cost of turning the artifact ledger ON during a transcript ingest.
//
// OPT-IN TIER (tests-slow/, never part of a gate). A timing assertion in the unit tier is a flake
// source on a shared, heavily loaded host, so the fast tier keeps a deterministic statement-count
// proxy (tests/session-artifacts.test.js) and this file carries the (coarse) timing bar plus the same
// proxy at a 4x larger scale.
//
// WHAT IS ASSERTED (two guards, in order of trustworthiness):
//
// 1. A DETERMINISTIC statement-count bound - the ledger must stay BATCHED. `lib/storage/
//    session-artifacts-store.js` folds a whole ingest batch in memory and writes chunked multi-row
//    upserts (WRITE_CHUNK = 100), so its statement count is a small multiple of ceil(n/100), NOT one
//    per artifact - 2 x ceil(n/100) for one key (a read chunk plus a write chunk), a fixed count for a
//    given artifact count on any host. A store that went back to a round trip per ref (the shape this
//    store had before the fold) would issue one statement per artifact instead. Nothing here is timed,
//    so host load cannot move it.
//
// 2. A COARSE timing tripwire, kept because a CPU-only regression (an accidental quadratic pass, a
//    sleep) would not show up in the statement count. The estimator is CPU time, not wall clock: it
//    measures flag-off and flag-on reps of the SAME input and compares the two CPU totals. On a
//    shared host under CPU oversubscription that comparison is noisy in both directions — even work
//    that can only ADD work can measure cheaper on one side — so a tight bar would sit inside the
//    noise rather than above it. The bar is therefore a WIDE multiple: several standard deviations
//    above the spread a busy host produces, so it fires on a real regression and not on host load.
//    The raw numbers are printed even on a passing run.
//
// Every fixture is SYNTHETIC: example.com / docs.google.com/d/<made-up id>. No real document, person or
// business scenario appears.
//
// Usage: `node bin/run-test-suite.js tests-slow/session-artifacts-perf.test.js`
//        (or `node bin/run-test-suite.js --slow` for the whole tier).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { withClonedDb } = require('../tests/helpers/temp-db');
const { ingestJsonlFile } = require('../lib/transcript-store');
const { ensureConversationKernelTables } = require('../lib/conversation-source-registry');

const SESSION = 'example-session-perf-0001';
const TS = '2026-01-02T03:04:05.000Z';

// The timed workload and the sample count. See the file header for why they are these values: a
// bigger single ingest lowers the per-sample CPU-time noise, and an odd rep count makes the median a
// real sample rather than an average of two.
const ARTIFACT_COUNT = 8000;
const REPS = 9;

// Guard 1 (deterministic): the ledger must issue at most one statement per 25 artifacts. The derived
// cost is 2 x ceil(n/100) = 160 at n=8000 (read chunk + write chunk at WRITE_CHUNK=100), so this
// leaves 2x headroom on the real value and sits well below a per-artifact store (~8000 statements).
const LEDGER_STMT_BOUND = Math.ceil(ARTIFACT_COUNT / 25);

// Guard 2 (timing tripwire): see the file header - a wide multiple of the flag-off CPU cost, chosen to
// stay outside the spread a shared, oversubscribed host produces.
const TIMING_TRIPWIRE = 2.5;

// The v2 conversation path is what a running CTM always uses; inside Node's test harness it is opt-in
// (`_conversationV2Enabled` in lib/transcript-store/parts/03-source-row.js).
async function withV2Ingest(fn) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
  }
}

function writeJsonl(dir, name, records) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  return file;
}

function ingestToEof(db, options, maxSlices = 100) {
  let result = null;
  let inserted = 0;
  for (let slice = 0; slice < maxSlices; slice += 1) {
    result = ingestJsonlFile(db, options);
    inserted += Number(result.inserted || 0);
    if (!result.partial) return { ...result, inserted };
  }
  throw new Error(`ingest did not converge within ${maxSlices} slices`);
}

// `n` Bash tool calls, each naming its OWN document id: the worst case for the ledger (every call is
// a distinct artifact, so nothing collapses). `sameKey` switches every call to one id — the realistic
// shape (many calls, few documents).
function buildRecords({ n, sameKey }) {
  const records = [{ type: 'user', timestamp: TS, uuid: 'u1',
    message: { role: 'user', content: [{ type: 'text', text: 'run every example update' }] } }];
  for (let i = 0; i < n; i += 1) {
    const docId = sameKey ? 'EXAMPLEDOCID0500' : `EXAMPLEDOCID${String(1000 + i).padStart(4, '0')}`;
    records.push({ type: 'assistant', timestamp: TS, uuid: `a${i}`, parentUuid: 'u1',
      message: { role: 'assistant', model: 'example-model', content: [
        { type: 'text', text: `step ${i}` },
        { type: 'tool_use', id: `call-${i}`, name: 'Bash',
          input: { command: `curl -X POST https://docs.google.com/document/d/${docId}/batchUpdate -d '{}'` } },
      ] } });
    records.push({ type: 'user', timestamp: TS, uuid: `r${i}`, parentUuid: `a${i}`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${i}`, content: 'ok' }] } });
  }
  return records;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// One measured ingest per call, with the flag set to `flag` ('0' off / '1' on). `withClonedDb` does not
// return the callback's value, so the sample is captured in a holder.
async function measureIngest(records, flag, label) {
  process.env.CTM_SESSION_ARTIFACTS = flag;
  const holder = {};
  await withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, `${label}.jsonl`, records);
    const cpuBefore = process.cpuUsage();
    const started = process.hrtime.bigint();
    ingestToEof(db, { filePath: file, agentSessionId: `agent-${label}`, ctmSessionId: `${SESSION}-${label}`, provider: 'claude', maxBytes: 16 * 1024 * 1024 });
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
    const cpu = process.cpuUsage(cpuBefore);
    holder.sample = { wall: wallMs, cpu: (cpu.user + cpu.system) / 1000 };
  });
  return holder.sample;
}

// Same db proxy as tests/session-artifacts.test.js's `countingDb`, kept local because that file does
// not export it. Counts every `prepare` whose SQL touches `session_artifacts`.
function countingDb(db) {
  const counts = { ledger: 0, total: 0 };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === '_stmtCounts') return counts;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'prepare') {
        return (sql) => {
          counts.total += 1;
          if (/session_artifacts/.test(String(sql))) counts.ledger += 1;
          return target.prepare(sql);
        };
      }
      return value.bind(target);
    },
  });
}

// One UNTIMED ingest with the ledger ON, run through the counting proxy. Deterministic: the same
// fixture yields the same statement count on every run and under any host load.
async function countLedgerStatements(records, label) {
  process.env.CTM_SESSION_ARTIFACTS = '1';
  const holder = {};
  await withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, `${label}.jsonl`, records);
    const counting = countingDb(db);
    const result = ingestToEof(counting, { filePath: file, agentSessionId: `agent-${label}`, ctmSessionId: `${SESSION}-${label}`, provider: 'claude', maxBytes: 16 * 1024 * 1024 });
    holder.counts = { ...counting._stmtCounts, inserted: result.inserted };
  });
  return holder.counts;
}

test('perf: 8000 distinct artifacts stay batched, and the ledger stays under a 2.5x CPU tripwire', async (t) => {
  const records = buildRecords({ n: ARTIFACT_COUNT, sameKey: false });
  const priorFlag = process.env.CTM_SESSION_ARTIFACTS;
  const samples = { on: [], off: [] };
  try {
    await withV2Ingest(async () => {
      // A warm-up of each side (template build + JIT), then alternate the flags so both sides meet the
      // same host conditions within a rep.
      await measureIngest(records, '0', 'perf-warm-off');
      await measureIngest(records, '1', 'perf-warm-on');
      for (let rep = 0; rep < REPS; rep += 1) {
        samples.off.push(await measureIngest(records, '0', `perf-off-${rep}`));
        samples.on.push(await measureIngest(records, '1', `perf-on-${rep}`));
      }
    });
  } finally {
    if (priorFlag === undefined) delete process.env.CTM_SESSION_ARTIFACTS;
    else process.env.CTM_SESSION_ARTIFACTS = priorFlag;
  }

  const cpuOn = samples.on.map((sample) => sample.cpu);
  const cpuOff = samples.off.map((sample) => sample.cpu);
  const wallOn = samples.on.map((sample) => sample.wall);
  const wallOff = samples.off.map((sample) => sample.wall);
  const cpuRatio = median(cpuOn) / median(cpuOff);
  const wallRatio = median(wallOn) / median(wallOff);

  // GUARD 1 (deterministic, load-independent). Run it under the same flag-on condition as the timed
  // samples.
  let counts;
  await withV2Ingest(async () => {
    counts = await countLedgerStatements(records, 'perf-count-distinct');
  });

  t.diagnostic(`ledger on/off ingest (N=${ARTIFACT_COUNT} distinct artifacts): CPU median ratio ${cpuRatio.toFixed(3)} `
    + `(on ${JSON.stringify(cpuOn.map(Math.round))} ms, off ${JSON.stringify(cpuOff.map(Math.round))} ms); `
    + `wall median ratio ${wallRatio.toFixed(3)} `
    + `(on ${JSON.stringify(wallOn.map(Math.round))} ms, off ${JSON.stringify(wallOff.map(Math.round))} ms); `
    + `ledger statements ${counts.ledger} (bound ${LEDGER_STMT_BOUND}, total ${counts.total})`);

  assert.ok(counts.inserted > 0, 'the counting ingest inserted rows');
  assert.ok(counts.ledger <= LEDGER_STMT_BOUND,
    `the ledger issued ${counts.ledger} statements for ${ARTIFACT_COUNT} distinct artifacts, above the batched bound ${LEDGER_STMT_BOUND} `
    + `(a per-artifact store would issue ~${ARTIFACT_COUNT})`);

  // GUARD 2 (tripwire). CPU-time medians; see the file header for why the bar is this wide and why
  // wall clock is not the estimator.
  assert.ok(cpuRatio <= TIMING_TRIPWIRE,
    `ledger on/off ingest CPU median ratio ${cpuRatio.toFixed(3)} exceeds ${TIMING_TRIPWIRE} (on ${JSON.stringify(cpuOn.map(Math.round))}, off ${JSON.stringify(cpuOff.map(Math.round))})`);
});

test('perf: 8000 tool calls on ONE key stay a fixed tiny number of statements (owner collapse)', async (t) => {
  const records = buildRecords({ n: ARTIFACT_COUNT, sameKey: true });
  const priorFlag = process.env.CTM_SESSION_ARTIFACTS;
  const samples = { on: [], off: [] };
  try {
    await withV2Ingest(async () => {
      await measureIngest(records, '0', 'perf-same-warm-off');
      await measureIngest(records, '1', 'perf-same-warm-on');
      for (let rep = 0; rep < REPS; rep += 1) {
        samples.off.push(await measureIngest(records, '0', `perf-same-off-${rep}`));
        samples.on.push(await measureIngest(records, '1', `perf-same-on-${rep}`));
      }
    });
  } finally {
    if (priorFlag === undefined) delete process.env.CTM_SESSION_ARTIFACTS;
    else process.env.CTM_SESSION_ARTIFACTS = priorFlag;
  }
  const cpuOn = samples.on.map((s) => s.cpu);
  const cpuOff = samples.off.map((s) => s.cpu);
  const cpuRatio = median(cpuOn) / median(cpuOff);

  // GUARD 1 for the collapse shape, at 4x the scale the unit tier checks: 8000 calls on one key fold
  // to ONE row, so the ledger stays a small fixed number of statements (2: read chunk + write chunk).
  let counts;
  await withV2Ingest(async () => {
    counts = await countLedgerStatements(records, 'perf-count-same');
  });

  t.diagnostic(`ledger on/off ingest (N=${ARTIFACT_COUNT} calls, 1 key): CPU median ratio ${cpuRatio.toFixed(3)} `
    + `(on ${JSON.stringify(cpuOn.map(Math.round))} ms, off ${JSON.stringify(cpuOff.map(Math.round))} ms); `
    + `ledger statements ${counts.ledger} (total ${counts.total})`);

  assert.ok(counts.inserted > 0, 'the counting ingest inserted rows');
  assert.ok(counts.ledger <= 12,
    `the ledger issued ${counts.ledger} statements for ${ARTIFACT_COUNT} calls on ONE key; the collapse must stay a small fixed number`);

  assert.ok(cpuRatio <= TIMING_TRIPWIRE,
    `ledger on/off ingest CPU median ratio ${cpuRatio.toFixed(3)} exceeds ${TIMING_TRIPWIRE} on the one-key shape `
    + `(on ${JSON.stringify(cpuOn.map(Math.round))}, off ${JSON.stringify(cpuOff.map(Math.round))})`);
});
