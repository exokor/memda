'use strict';

// The PURE
// labelling functions. Every case here is a fixture — no clock, no database, no transcript.
// The explore rule is exercised as a truth table written out in full, so a drift in the
// implementation has to disagree with the table rather than with a copy of itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  LABEL_VERSION,
  countReportRows,
  factsFromPayload,
  labelFromFacts,
  labelLateEnd,
  labelSilentTick,
  labelWatcherWake,
  workerPayloadOf,
} = require('../lib/helper-rules/label');

const FIXTURE = require('@memda/shared/fixtures/worker-status-payloads.json');
const VARIANTS = FIXTURE.variants;

const WORKER = 'sess-worker-1';

const TERMINAL = ['report_ready', 'exited', 'failed', null];
const SOURCES = ['report', 'last_message', 'final_result', null];
const COUNTS = [null, 0, 1];

// The keys fixed for an explore row's facts — every one present, null when unknown.
const EXPLORE_KEYS = [
  'abandoned_at', 'harness', 'last_message_path', 'opened_at', 'report_chars',
  'report_citation_rows', 'report_path', 'report_present', 'report_source', 'terminal_at',
  'terminal_status', 'wait_variant', 'woke_on', 'worker_spend_usd',
];

// --- the rules that did not change -----------------------------------------------------

test('labelWatcherWake: a wake the lead acted on is useful', () => {
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_stop_worker', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'useful',
  );
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_resume_worker', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'useful',
  );
});

test('labelWatcherWake: any tool naming that session counts, except another wait/status', () => {
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_worker_transcript', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'useful',
  );
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_worker_wait', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'empty',
  );
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_worker_status', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'empty',
  );
});

test('labelWatcherWake: no call in the window, or a call about another session, is empty', () => {
  assert.equal(labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: null, workerId: WORKER }), 'empty');
  assert.equal(labelWatcherWake({ decision: 'WAKE_LEAD', workerId: WORKER }), 'empty');
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_worker_transcript', args: { ctm_session_id: 'other' } }, workerId: WORKER }),
    'empty',
  );
});

// An ACT tool only counts when its args name THAT worker. Under the earlier rule a
// stop/resume of any other worker was useful, which is exactly the mislabel this closes.
test('an ACT tool is useful only when its args name that worker', () => {
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_stop_worker', args: { ctm_session_id: 'other' } }, workerId: WORKER }),
    'empty',
  );
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_resume_worker', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'useful',
  );
  assert.equal(
    labelSilentTick({ decision: 'KEEP_WAITING', nextCall: { tool: 'memda_stop_worker', args: { ctm_session_id: 'other' } }, workerId: WORKER }),
    'silent_empty',
  );
  // An empty worker id can never be named by a call.
  assert.equal(
    labelWatcherWake({ decision: 'WAKE_LEAD', nextCall: { tool: 'memda_stop_worker', args: { ctm_session_id: '' } }, workerId: '' }),
    'empty',
  );
});

test('labelSilentTick: same rule with the silent prefix', () => {
  assert.equal(
    labelSilentTick({ decision: 'KEEP_WAITING', nextCall: { tool: 'memda_stop_worker', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'silent_useful',
  );
  assert.equal(labelSilentTick({ decision: 'KEEP_WAITING', nextCall: null, workerId: WORKER }), 'silent_empty');
  assert.equal(
    labelSilentTick({ decision: 'KEEP_WAITING', nextCall: { tool: 'memda_worker_wait', args: { ctm_session_id: WORKER } }, workerId: WORKER }),
    'silent_empty',
  );
});

test('labelLateEnd: only a failed worker after a last KEEP_WAITING is late', () => {
  assert.equal(labelLateEnd({ lastDecision: 'KEEP_WAITING', terminalStatus: 'failed' }), 'late');
  assert.equal(labelLateEnd({ lastDecision: 'KEEP_WAITING', terminalStatus: 'completed' }), null);
  assert.equal(labelLateEnd({ lastDecision: 'WAKE_LEAD', terminalStatus: 'failed' }), null);
  assert.equal(labelLateEnd({}), null);
});

test('countReportRows: a repeated citation counts once, and no citation is zero', () => {
  assert.equal(countReportRows('see `a/b.js:7` and a/b.js:7 again'), 1);
  assert.equal(countReportRows(''), 0);
  assert.equal(countReportRows(undefined), 0);
});

// --- The one payload accessor -----------------------------------------------------

test('workerPayloadOf: the nested worker wins, else the body itself, else null', () => {
  const nested = { status: 'report_ready' };
  assert.equal(workerPayloadOf({ worker: nested, woke_on: 'terminal' }), nested);
  const flat = { status: 'exited' };
  assert.equal(workerPayloadOf(flat), flat);
  assert.deepEqual(workerPayloadOf({ worker: null }), { worker: null }, 'worker null reads as the body');
  assert.equal(workerPayloadOf(null), null);
  assert.equal(workerPayloadOf(undefined), null);
  assert.equal(workerPayloadOf('nope'), null);
});

// --- factsFromPayload on every fixture variant --------------------------------

const VARIANT_EXPECTATIONS = {
  status_by_id: {
    terminal_status: 'report_ready', report_source: 'report', report_present: true, report_citation_rows: 13,
    report_chars: 25567, report_path: '/tmp/ctm-fixture/worker-reports/w-1.md',
    last_message_path: '/tmp/ctm-fixture/worker-reports/w-1.last.md', worker_spend_usd: 0.054, harness: 'claude-code',
  },
  wait_by_id: {
    terminal_status: 'report_ready', report_source: 'report', report_present: true, report_citation_rows: 13,
    report_chars: 25567, report_path: '/tmp/ctm-fixture/worker-reports/w-1.md',
    last_message_path: '/tmp/ctm-fixture/worker-reports/w-1.last.md', worker_spend_usd: 0.054, harness: 'claude-code',
  },
  wait_no_id: {
    terminal_status: 'report_ready', report_source: 'report', report_present: true, report_citation_rows: 13,
    report_chars: 25567, report_path: '/tmp/ctm-fixture/worker-reports/w-1.md',
    last_message_path: '/tmp/ctm-fixture/worker-reports/w-1.last.md', worker_spend_usd: 0.054, harness: 'claude-code',
  },
  wait_no_id_timeout: {
    terminal_status: null, report_source: null, report_present: null, report_citation_rows: null,
    report_chars: null, report_path: null, last_message_path: null, worker_spend_usd: null, harness: null,
  },
  wait_by_route: {
    terminal_status: null, report_source: null, report_present: null, report_citation_rows: null,
    report_chars: null, report_path: null, last_message_path: null, worker_spend_usd: null, harness: null,
  },
  codex_exited: {
    terminal_status: 'exited', report_source: 'last_message', report_present: false, report_citation_rows: 21,
    report_chars: 8946, report_path: '/tmp/ctm-fixture/worker-reports/w-2.md',
    last_message_path: '/tmp/ctm-fixture/worker-reports/w-2.last.md', worker_spend_usd: null, harness: 'codex-cli',
  },
  failed: {
    terminal_status: 'failed', report_source: null, report_present: false, report_citation_rows: 0,
    report_chars: 0, report_path: '/tmp/ctm-fixture/worker-reports/w-3.md',
    last_message_path: '/tmp/ctm-fixture/worker-reports/w-3.last.md', worker_spend_usd: null, harness: 'claude-code',
  },
};

test('factsFromPayload: every fixture variant yields the declared facts and no undefined key', () => {
  assert.deepEqual(Object.keys(VARIANTS).sort(), Object.keys(VARIANT_EXPECTATIONS).sort());
  for (const [name, variant] of Object.entries(VARIANTS)) {
    const payload = workerPayloadOf(variant);
    const facts = factsFromPayload(payload, {
      opened_at: 1000,
      terminal_at: 4000,
      wait_variant: name === 'wait_no_id' ? 'wait_no_id' : null,
      woke_on: variant.woke_on || null,
    });
    assert.deepEqual(Object.keys(facts).sort(), [...EXPLORE_KEYS].sort(), `${name}: the fact keys`);
    for (const [key, value] of Object.entries(facts)) {
      assert.notEqual(value, undefined, `${name}: ${key} is never undefined`);
    }
    for (const [key, expected] of Object.entries(VARIANT_EXPECTATIONS[name])) {
      assert.deepEqual(facts[key], expected, `${name}: ${key}`);
    }
    assert.equal(facts.opened_at, 1000, `${name}: opened_at`);
    assert.equal(facts.terminal_at, 4000, `${name}: terminal_at`);
    assert.equal(facts.abandoned_at, null, `${name}: abandoned_at starts null`);
  }
});

test('factsFromPayload: a malformed or absent payload reads as unknown, never as a value', () => {
  const facts = factsFromPayload(null, {});
  assert.deepEqual(Object.keys(facts).sort(), [...EXPLORE_KEYS].sort());
  assert.equal(facts.terminal_status, null);
  assert.equal(facts.report_citation_rows, null);
  assert.equal(facts.opened_at, null);
  // A status/source outside the contract is not evidence either, a negative count is not a
  // count, and a fractional one is truncated to the integer the column holds.
  const odd = factsFromPayload({ status: 'working', report_source: 'guess', report_citation_rows: -1, report_chars: 1.5, spend: { usd: Infinity } });
  assert.equal(odd.terminal_status, null);
  assert.equal(odd.report_source, null);
  assert.equal(odd.report_citation_rows, null);
  assert.equal(odd.report_chars, 1);
  assert.equal(odd.worker_spend_usd, null);
});

// --- The explore truth table ------------------------------------------------

/**
 * The explore rule, written out explicitly here — NOT by calling the implementation.
 * @returns {'handoff'|'fallback'|'unmeasured'}
 */
function expectedExploreDecision(terminalStatus, reportSource, citations) {
  const known = terminalStatus === 'report_ready' || terminalStatus === 'exited';
  const sourceOk = reportSource === 'report' || reportSource === 'last_message' || reportSource === 'final_result';
  if (terminalStatus == null || citations == null) return 'unmeasured';
  if (terminalStatus === 'failed') return 'fallback';
  if (known && sourceOk && citations >= 1) return 'handoff';
  return 'fallback';
}

test('labelFromFacts(explore) matches the explore truth table for all 48 rows', () => {
  let rows = 0;
  for (const terminalStatus of TERMINAL) {
    for (const reportSource of SOURCES) {
      for (const citations of COUNTS) {
        rows += 1;
        const facts = {
          terminal_status: terminalStatus,
          report_source: reportSource,
          report_citation_rows: citations,
          worker_spend_usd: 0.25,
          opened_at: 1000,
          terminal_at: 5500,
          abandoned_at: null,
        };
        const label = labelFromFacts('explore', facts);
        const where = `t=${terminalStatus} s=${reportSource} c=${citations}`;
        assert.equal(label.decision, expectedExploreDecision(terminalStatus, reportSource, citations), where);
        assert.equal(label.label, null, `${where}: only wait-watch rows carry a label`);
        assert.equal(label.report_rows, label.decision === 'unmeasured' ? null : citations, where);
        assert.equal(label.helper_usd, 0.25, where);
        assert.equal(label.seconds_to_report, 4.5, where);
      }
    }
  }
  assert.equal(rows, 48);
});

test('an abandoned row is abandoned whatever the terminal facts say', () => {
  const label = labelFromFacts('explore', {
    terminal_status: 'report_ready', report_source: 'report', report_citation_rows: 9,
    worker_spend_usd: null, opened_at: 0, terminal_at: null, abandoned_at: 5000,
  });
  assert.equal(label.decision, 'abandoned');
  assert.equal(label.report_rows, 9);
  assert.equal(label.seconds_to_report, null, 'no terminal read yet');
});

test('seconds_to_report needs both ends of the window', () => {
  const base = { terminal_status: 'exited', report_source: 'last_message', report_citation_rows: 1, worker_spend_usd: null, abandoned_at: null };
  assert.equal(labelFromFacts('explore', { ...base, opened_at: 1000, terminal_at: 3000 }).seconds_to_report, 2);
  assert.equal(labelFromFacts('explore', { ...base, opened_at: null, terminal_at: 3000 }).seconds_to_report, null);
  assert.equal(labelFromFacts('explore', { ...base, opened_at: 1000, terminal_at: null }).seconds_to_report, null);
});

// --- fuzz: never throws, never leaves the decision set -------------------------------

/** Deterministic PRNG (mulberry32) — the fuzz must be reproducible, so no Math.random. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('fuzz: 1,000 random facts never throw and always land in the decision set', () => {
  const random = mulberry32(0x5eed1234);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const statuses = ['report_ready', 'exited', 'failed', null, undefined, 'working', 7];
  const sources = ['report', 'last_message', 'final_result', null, undefined, '', 'finalResult'];
  const counts = [null, undefined, 0, 1, 13, -1, 1.5, '4', NaN, Infinity];
  const spends = [null, undefined, 0, 0.054, -2, 'x', NaN];
  const times = [null, undefined, 0, 1000, 1770000000000, '2026-10-24T00:00:00Z', NaN];
  const decisions = new Set(['handoff', 'fallback', 'unmeasured', 'abandoned']);
  for (let i = 0; i < 1000; i += 1) {
    const facts = {
      terminal_status: pick(statuses),
      report_source: pick(sources),
      report_citation_rows: pick(counts),
      worker_spend_usd: pick(spends),
      opened_at: pick(times),
      terminal_at: pick(times),
      abandoned_at: pick([null, null, null, 5, 0]),
    };
    let label;
    assert.doesNotThrow(() => { label = labelFromFacts('explore', facts); });
    assert.ok(decisions.has(label.decision), `decision ${label.decision} is outside the set`);
    if (label.decision === 'unmeasured') assert.equal(label.report_rows, null, 'unmeasured carries no row count');
  }
});

test('fuzz: wait-watch facts never throw and always carry a label', () => {
  const random = mulberry32(0xc0ffee);
  const pick = (values) => values[Math.floor(random() * values.length)];
  const labels = new Set(['useful', 'empty', 'silent_useful', 'silent_empty', 'late']);
  for (let i = 0; i < 500; i += 1) {
    const facts = {
      decision: pick(['WAKE_LEAD', 'KEEP_WAITING', null]),
      silent: pick([true, false, undefined]),
      woke_on: pick(['watcher', 'terminal', null]),
      worker_id: pick([WORKER, '', null]),
      next_call: pick([null, { tool: 'memda_stop_worker', names_worker: true }, { tool: 'memda_worker_wait', names_worker: true }, {}]),
      terminal_status: pick(['failed', null]),
      dropped: pick([true, false]),
      late: pick([true, false]),
    };
    let label;
    assert.doesNotThrow(() => { label = labelFromFacts('wait-watch', facts); });
    assert.ok(labels.has(label.label), `label ${label.label} is outside the set`);
    assert.equal(label.report_rows, null);
    assert.equal(label.helper_usd, null);
  }
});

test('labelFromFacts: an unknown kind reads as unmeasured, and the version is 3', () => {
  assert.equal(labelFromFacts('nonsense', { terminal_status: 'exited', report_citation_rows: 1 }).decision, 'unmeasured');
  assert.equal(LABEL_VERSION, 3);
});
