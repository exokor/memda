'use strict';

// The LEARNED routing rules' lifecycle over fixture ledgers —
// and the
// meta case (5 000 synthetic rows, random order, duplicates, alternating outcomes).
//
// No database, no brain, no port and no clock: the job's three seams are injected — a `readLedger`
// (what `lane_outcomes.list` would fan out), a stateful in-memory double of the store facade
// (`memory/routing-rules-store.js`), and a kv store. The double implements exactly the contract the
// real facade publishes (listRoutingNotes / writeSummarized / updateSummarized / writeCapability /
// setShown / supersedeInto), so the lifecycle the job drives is the lifecycle the store implements —
// and the capability key is the REAL `routingCapabilityKey`, so identity can never drift in the test.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const job = require('../memory/routing-rules');
const { routingCapabilityKey, routingCellKey } = require('../brain/agent-memory-writing');
// The measured fold goes through the REAL
// store door and the REAL `screenItems`, so the fixture is shaped by the same code the store imports with.
const { createRoutingNotes } = require('../memory/routing-rules-store');
const { screenItems } = require('@memda/shared/routing-rule-compute');
const { projectDirs, REPO_ROOT } = require('../../../tools/lib-repo-layout');

// A silent logger: the job's only use of `log` here is the onError/warn path, which these tests do not
// exercise (nothing is expected to fail).
const silent = { error() {}, warn() {}, info() {} };

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

/** One `program_lane_outcomes` row, exactly as `lane_outcomes.list` projects it. */
function row({
  ticket = 'lane-1', machine = 'machine-a', role = 'tl', model = 'ds-x', route = 'portkey-int-example-ds',
  laneClass = 'design', shape = null, needsObserved = [], label = 'not_delivered',
  failureCodes = ['model_error'], dropCause = null, history = [],
} = {}) {
  return {
    ticket_id: ticket, machine_id: machine, role, harness: 'claude', model, route, lane_class: laneClass,
    work_shape: shape, needs_declared: '[]', needs_observed: JSON.stringify(needsObserved), label,
    failure_codes: JSON.stringify(failureCodes), drop_cause: dropCause, model_history: JSON.stringify(history),
    rule_ids: '[]', choice_source: 'rule', counts_json: '{}',
    ended_at: '2026-11-19T00:00:00.000Z', computed_at: '2026-11-19T00:00:00.000Z', settled: 1,
  };
}

/** The ledger seam: a fixed row array, in the fan-out answer's shape. */
function ledgerOf(rows) {
  return () => ({ ok: true, rows, machines: [{ instanceId: 'machine-a', ok: true }] });
}

/** An in-memory kv store double. */
function memoryKv() {
  const map = new Map();
  return { map, getKv: (key) => (map.has(key) ? map.get(key) : null), setKv: (key, value) => map.set(key, value) };
}

/** A stateful double of `memory/routing-rules-store.js` — the facade contract, nothing more. */
function memoryStore(seed = []) {
  const rows = new Map();
  let seq = 0;
  const view = (over) => ({ revision: 1, status: 'active', job: {}, verdict: null, prefer: null, counts: null, evidence: [], text: '', said: null, route: null, ...over });
  for (const rule of seed) rows.set(rule.id, view(rule));
  const list = (statuses) => [...rows.values()].filter((rule) => statuses.includes(rule.status));
  const calls = { writeSummarized: [], writeCapability: [], updateSummarized: [], setShown: [], supersedeInto: [], writeCell: [], writeMeasured: [] };
  return {
    rows, calls,
    listRoutingNotes({ statuses = ['active', 'disputed'] } = {}) { return { ok: true, notes: list(statuses) }; },
    // The store facade's cell write — upserts by key, refuses a stated row on that key.
    async writeCell({ key, cell, state, lead, counts, text, evidence }) {
      calls.writeCell.push({ key, cell, state, lead, counts });
      const held = [...rows.values()].find((rule) => rule.key === key);
      if (held && held.origin === 'stated') return { ok: false, reason: 'stated_rule_immutable' };
      if (held) {
        Object.assign(held, { job: cell, verdict: state, prefer: lead, counts, text, revision: held.revision + 1 });
        return { ok: true, id: held.id, revision: held.revision, status: held.status, changed: true };
      }
      seq += 1;
      const id = `cell${seq}`;
      rows.set(id, view({ id, key, origin: 'calibrated', role: 'tl', model: null, job: cell, verdict: state, prefer: lead, counts, text, evidence: evidence || [] }));
      return { ok: true, id, revision: 1, status: 'active', changed: true };
    },
    // The MEASURED write — the same upsert-by-key door as `writeCell`, plus the two
    // refusals the real facade makes (`summary` must be the computed rule's text; a stated row on the
    // key and an owner-VETOED key are never overwritten).
    async writeMeasured({ key, role, job: measuredJob, conditionKey, state, prefer, incumbent, summary, counts, evidence, rule }) {
      calls.writeMeasured.push({ key, role, job: measuredJob, conditionKey, state, prefer, counts, summary, rule });
      const generated = rule && typeof rule === 'object' && typeof rule.text === 'string' ? rule.text : null;
      if (!generated || summary !== generated) return { ok: false, reason: 'text_not_generated' };
      const held = [...rows.values()].find((item) => item.key === key);
      if (held && held.origin === 'stated') return { ok: false, reason: 'stated_rule_immutable' };
      if (held && held.status === 'retracted') return { ok: false, reason: 'vetoed' };
      if (held) {
        Object.assign(held, { verdict: state, prefer, counts, text: summary, revision: held.revision + 1 });
        return { ok: true, id: held.id, revision: held.revision, status: held.status, changed: true };
      }
      seq += 1;
      const id = `m${seq}`;
      rows.set(id, view({
        id, key, origin: 'measured', role, model: null, job: measuredJob, condition_key: conditionKey,
        incumbent: incumbent || null, verdict: state, prefer, counts, text: summary, evidence: evidence || [],
      }));
      return { ok: true, id, revision: 1, status: 'active', changed: true };
    },
    async writeSummarized({ role, model, laneClass, shape, need, verdict, text, counts, evidence, key }) {
      seq += 1;
      const id = `r${seq}`;
      calls.writeSummarized.push({ id, role, model, laneClass, shape, need, verdict, text, counts, key });
      rows.set(id, view({
        id, key, role, model, job: { class: laneClass || undefined, shape: shape || undefined, need: need || undefined },
        verdict, text, counts, evidence: evidence || [], origin: 'summarized',
      }));
      return { ok: true, id, revision: 1, status: 'active', changed: true };
    },
    async updateSummarized({ id, text, counts }) {
      calls.updateSummarized.push({ id });
      const rule = rows.get(id);
      if (!rule) return { ok: false, reason: 'not_found' };
      rule.text = text;
      rule.counts = counts;
      rule.revision += 1;
      return { ok: true, id, revision: rule.revision, status: rule.status, changed: true };
    },
    async writeCapability({ route, tool, text, evidence }) {
      const key = routingCapabilityKey({ route, tool });
      seq += 1;
      const id = `c${seq}`;
      calls.writeCapability.push({ id, route, tool, key });
      rows.set(id, view({ id, key, origin: 'capability', route, verdict: 'lacks', text, evidence: evidence || [] }));
      return { ok: true, id, changed: true };
    },
    async setShown(id, shown) {
      calls.setShown.push({ id, shown });
      const rule = rows.get(id);
      if (!rule) return { ok: false, reason: 'not_found' };
      rule.status = shown ? 'active' : 'disputed';
      return { ok: true, id, status: rule.status };
    },
    async supersedeInto(ids, successorId) {
      calls.supersedeInto.push({ ids, successorId });
      for (const id of ids) {
        const rule = rows.get(id);
        if (rule) { rule.status = 'retracted'; rule.superseded_by = successorId; }
      }
      return { ok: true, ids, successor_id: successorId };
    },
    active() { return list(['active']); },
    all() { return [...rows.values()]; },
  };
}

/** The owner-question seam: records every question, never dials. */
function questions() {
  const asked = [];
  const open = async (args) => { asked.push(args); return { ok: true, id: `q${asked.length}` }; };
  open.asked = asked;
  return open;
}

/** A pair key built by hashing two NAMES — never a hex literal sitting beside a `*Key` name. */
function pairKeyOf(nameA, nameB) {
  return `p_${createHash('sha256').update(`${nameA}\u0000${nameB}`).digest('hex').slice(0, 12)}`;
}

/**
 * One v89 `program_lane_outcomes` row with the policy columns the CELL fold reads. The cell is
 * `<work_type>/<nature>/<risk>`; a lane's FIRST lead is `leadRole`.
 */
function cellRow({
  ticket = 'cell-1', machine = 'machine-a', role = 'tl', model = 'ds-econ', route = 'portkey-int-example-ds',
  laneClass = 'bugfix', workType = 'bugfix', nature = 'recipe', risk = 'ordinary', pairKey,
  leadRole = 'economy', takeoverTrigger = null, reviewRounds = 1, escapes7d = null,
  label = 'delivered', dropCause = null, failureCodes = [], endedAt = '2026-11-19T00:00:00.000Z',
  costTotal = null,
} = {}) {
  return {
    ticket_id: ticket, machine_id: machine, role, harness: 'claude', model, route, lane_class: laneClass,
    work_shape: null, needs_declared: '[]', needs_observed: '[]', label,
    failure_codes: JSON.stringify(failureCodes), drop_cause: dropCause, model_history: '[]',
    rule_ids: '[]', choice_source: 'rule', counts_json: '{}',
    ended_at: endedAt, computed_at: endedAt, settled: 1,
    cell: `${workType}/${nature}/${risk}`, pair_key: pairKey, lead_role: leadRole,
    takeover_trigger: takeoverTrigger, review_rounds: reviewRounds, escapes_7d: escapes7d,
    // The column the ROI cost math reads. Null unless a test sets it.
    cost_usd_total: costTotal,
  };
}

/** `n` identical rows for one (pair, cell) — the fold's population, repeated. */
function cleanRows(n, { pairKey, start = 0, ...rest } = {}) {
  return Array.from({ length: n }, (_, i) => cellRow({
    ticket: `C-${start + i}`, pairKey, endedAt: `2026-11-19T00:00:${String(start + i).padStart(2, '0')}.000Z`, ...rest,
  }));
}

/** A logger that records exactly what a warn path emitted (for the "reported once" assertion). */
function recordingLog() {
  const warns = [];
  const log = { warns, error() {}, info() {}, warn(...args) { warns.push(args.join(' ')); } };
  return log;
}

// The seam now has a PRODUCTION default (memory/routing-rules.js#defaultCellMoveNotifier
// posts the fold through Memda's CTM client). Every run() injects a NOTHING notifier unless the test
// supplies its own, so no test ever reaches the real client — or CTM — by accident.
const noopNotifier = async () => {};

// The routing-evidence seam. A NOTHING read unless a test supplies its own, so no test
// ever dials CTM by accident (the same convention as `notifyEm` above). It must answer a non-null
// object: `null` would make the fold fall back to its PRODUCTION read.
const noEvidence = async () => ({ ok: false, code: 'test_no_evidence', studies: [], labels: [], measurements: [], truncated: false });

// The live-unit read seam. A NOTHING read unless a test supplies its own window, so no
// test ever reaches the real brain (`defaultReadLiveUnits`) by accident — the same convention as
// `readMeasurements`/`notifyEm` above.
const noLiveUnits = async () => [];

function run({
  store, rows, kv = memoryKv(), openOwnerQuestion = questions(), notifyEm = noopNotifier, breakeven = null,
  log = silent, readMeasurements = noEvidence, measuredRouting = undefined, routingConfig = undefined,
  readLiveUnits = noLiveUnits,
}) {
  const deps = { store, readLedger: ledgerOf(rows), kvStore: kv, openOwnerQuestion, notifyEm, readMeasurements, readLiveUnits };
  if (breakeven !== null) deps.breakeven = breakeven;
  if (measuredRouting !== undefined) deps.measuredRouting = measuredRouting;
  if (routingConfig !== undefined) deps.routingConfig = routingConfig;
  return job.refreshRoutingRules({ log, deps }).then((result) => ({ result, asked: openOwnerQuestion.asked, kv, log }));
}

// ── The confidence-bound gate and the dispute ─────────────────────────────────────────────────

describe('the learned gate', () => {
  it('4/4 design+web_research failures ⇒ ONE active unfit rule; 3/3 ⇒ none', async () => {
    const store = memoryStore();
    const four = Array.from({ length: 4 }, (_, i) => row({ ticket: `T-${i}`, model: 'ds-x', needsObserved: ['web_research'] }));
    const first = await run({ store, rows: four });
    assert.equal(first.result.added, 1, JSON.stringify(first.result));
    const rules = store.active();
    assert.equal(rules.length, 1, 'exactly one rule');
    assert.equal(rules[0].key, 'routing/tl/ds-x/class=design+need=web_research/unfit');
    assert.equal(rules[0].verdict, 'unfit');
    assert.equal(rules[0].counts.decided, 4);
    // The text is GENERATED from the fields (never authored).
    assert.match(rules[0].text, /4 of 4 decided lanes failed/);

    const three = await run({ store: memoryStore(), rows: Array.from({ length: 3 }, (_, i) => row({ ticket: `T3-${i}`, model: 'ds-z', needsObserved: ['web_research'] })) });
    assert.equal(three.result.added, 0, '3/3 does not clear the lower bound');
    assert.equal(three.result.updated + three.result.disputed + three.result.reactivated, 0);
  });

  it('adding 4 deliveries to that key disputes the rule — which stays listed', async () => {
    const store = memoryStore();
    const four = Array.from({ length: 4 }, (_, i) => row({ ticket: `T-${i}`, model: 'ds-x', needsObserved: ['web_research'] }));
    await run({ store, rows: four });
    const key = 'routing/tl/ds-x/class=design+need=web_research/unfit';
    assert.equal(store.active().filter((rule) => rule.key === key).length, 1);

    const eight = [...four, ...Array.from({ length: 4 }, (_, i) => row({ ticket: `D-${i}`, model: 'ds-x', needsObserved: ['web_research'], label: 'delivered', failureCodes: [] }))];
    const second = await run({ store, rows: eight });
    assert.equal(second.result.disputed, 1, JSON.stringify(second.result));
    assert.equal(second.result.added, 0);
    // Still LISTED — just disputed (listRoutingNotes keeps active + disputed).
    const listed = store.listRoutingNotes({ statuses: ['active', 'disputed'] }).notes.filter((rule) => rule.key === key);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, 'disputed');
  });

  it('the escalation pair counts as one A failure and one B success', async () => {
    const store = memoryStore();
    const rows = Array.from({ length: 4 }, (_, i) => row({
      ticket: `E-${i}`, model: 'ds-strong', label: 'delivered', failureCodes: [],
      history: [{ model: 'ds-weak', route: 'portkey-int-example-a', at: '2026-11-19T00:00:00.000Z' }, { model: 'ds-strong', route: 'portkey-int-example-b', at: '2026-11-19T01:00:00.000Z' }],
    }));
    const result = await run({ store, rows });
    assert.equal(result.result.added, 2, JSON.stringify(result.result));
    const keys = store.active().map((rule) => rule.key).sort();
    assert.deepEqual(keys, [
      'routing/tl/ds-strong/class=design/fit',
      'routing/tl/ds-weak/class=design/unfit',
    ]);
  });
});

// ── The capability rule ───────────────────────────────────────────────────────────────────

describe('capability rules', () => {
  it('one tool_unsupported:WebSearch on a route ⇒ one active capability rule for that route', async () => {
    const store = memoryStore();
    const rows = [row({ model: 'ds-x', route: 'portkey-int-example-web', failureCodes: ['tool_unsupported:WebSearch'] })];
    const result = await run({ store, rows });
    assert.equal(result.result.added, 1, JSON.stringify(result.result));
    const rules = store.active();
    assert.equal(rules.length, 1);
    assert.equal(rules[0].key, 'routing/capability/portkey-int-example-web/lacks/WebSearch');
    assert.equal(rules[0].verdict, 'lacks');
    assert.equal(rules[0].origin, 'capability');
    assert.equal(result.result.questions, 0);
  });

  it('a second run over the same capability observation writes nothing again', async () => {
    const store = memoryStore();
    const rows = [row({ model: 'ds-x', route: 'portkey-int-example-web', failureCodes: ['tool_unsupported:WebFetch'] })];
    await run({ store, rows });
    const second = await run({ store, rows });
    assert.deepEqual(
      { added: second.result.added, updated: second.result.updated, disputed: second.result.disputed, reactivated: second.result.reactivated, merged: second.result.merged, questions: second.result.questions },
      { added: 0, updated: 0, disputed: 0, reactivated: 0, merged: 0, questions: 0 },
    );
  });
});

// ── The owner question ────────────────────────────────────────────────────────────────

describe('stated beats learned', () => {
  const WORDS = 'Always send design work with web research to ds-x.';
  const statedRule = {
    id: 's1', key: 'routing/stated/abc123def456', revision: 1, status: 'active', origin: 'stated',
    role: 'tl', model: 'ds-x', job: { class: 'design', need: 'web_research' }, verdict: null,
    prefer: 'delegate', text: WORDS, said: WORDS, counts: null, evidence: [],
  };

  it('a contradicting learned verdict opens exactly ONE question and changes neither rule', async () => {
    const store = memoryStore([statedRule]);
    const rows = Array.from({ length: 4 }, (_, i) => row({ ticket: `T-${i}`, model: 'ds-x', needsObserved: ['web_research'] }));
    const { result, asked } = await run({ store, rows });

    assert.equal(result.questions, 1, JSON.stringify(result));
    assert.equal(asked.length, 1);
    // The stated words are quoted VERBATIM and the counts are named.
    assert.ok(asked[0].question.includes(WORDS), 'the owner words are quoted verbatim');
    assert.ok(asked[0].question.includes('4 of 4 decided lanes'), 'the counts are named');

    // Nothing changed: the stated rule is untouched, and no learned rule was written.
    const all = store.all();
    assert.equal(all.length, 1, 'no rule was added');
    assert.equal(all[0].key, statedRule.key);
    assert.equal(all[0].status, 'active');
    assert.equal(result.added, 0);
  });

  it('a second run opens no second question and still writes nothing', async () => {
    const store = memoryStore([statedRule]);
    const rows = Array.from({ length: 4 }, (_, i) => row({ ticket: `T-${i}`, model: 'ds-x', needsObserved: ['web_research'] }));
    const kv = memoryKv();
    await run({ store, rows, kv });
    const second = await run({ store, rows, kv });
    assert.equal(second.asked.length, 0, 'the fingerprint is checkpointed before the question is asked');
    assert.equal(second.result.questions, 0);
    assert.equal(second.result.added, 0);
    assert.equal(store.all().length, 1);
  });
});

// ── meta: convergence and churn ──────────────────────────────────────────────────────

describe('the job converges', () => {
  const ZERO = { added: 0, updated: 0, disputed: 0, reactivated: 0, merged: 0, questions: 0 };

  it('running the job twice on the same ledger reports all zeros the second time', async () => {
    const store = memoryStore();
    const rows = [
      ...Array.from({ length: 4 }, (_, i) => row({ ticket: `T-${i}`, model: 'ds-x', needsObserved: ['web_research'] })),
      row({ ticket: 'cell-1', model: 'ds-y', route: 'portkey-int-example-z', failureCodes: ['tool_unsupported:WebSearch'] }),
    ];
    const first = await run({ store, rows });
    assert.equal(first.result.added, 2, JSON.stringify(first.result));
    const second = await run({ store, rows });
    for (const key of Object.keys(ZERO)) assert.equal(second.result[key], ZERO[key], `${key} must be zero: ${JSON.stringify(second.result)}`);
  });

  it('meta: 5 000 synthetic rows, random order, duplicates, alternating outcomes — converges, one row per key', async (t) => {
    const models = ['ds-a', 'ds-b', 'ds-c', 'gpt-int-example', 'opus-int-example'];
    const classes = ['design', 'implementation', 'risky'];
    const rows = [];
    // A deterministic pseudo-random shuffle (a seeded LCG), so the fixture is reproducible.
    let seed = 20261120;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 5000; i += 1) {
      if (i % 97 === 0) {
        // The alternating key: the SAME (model, class, need) flips outcome every 97th row.
        rows.push(row({ ticket: `F-${i}`, model: 'ds-flip', laneClass: 'design', needsObserved: ['web_research'], label: (i / 97) % 2 === 0 ? 'delivered' : 'not_delivered', failureCodes: (i / 97) % 2 === 0 ? [] : ['model_error'] }));
        continue;
      }
      rows.push(row({
        ticket: `T-${i}`, model: models[i % models.length], laneClass: classes[i % classes.length],
        label: rand() < 0.5 ? 'delivered' : 'not_delivered', failureCodes: rand() < 0.5 ? [] : ['model_error'],
        needsObserved: i % 5 === 0 ? ['web_research'] : [],
      }));
    }
    // Random order + duplicates (two identical copies of every 250th row).
    const shuffled = rows.slice();
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    for (let i = 0; i < rows.length; i += 250) shuffled.push({ ...rows[i] });

    const store = memoryStore();
    const startedAt = process.hrtime.bigint();
    const first = await run({ store, rows: shuffled });
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(first.result.rows >= 5000, 'every row was read');
    // The target is "< 2 s". A wall-clock budget is NOT asserted here: the repo's TM-2 timing lint
    // forbids bounding a measured duration in a unit test and this file's site has no exemption
    // (a real measurement, not a mock clock; a `timing-keep` tag cannot move a net-new site past its
    // baseline). The number is REPORTED as a diagnostic instead, never asserted.
    t.diagnostic(`${shuffled.length} rows (with duplicates) over the ledger in ${elapsedMs.toFixed(1)} ms`);

    // ONE row per key, whatever the flips did.
    const keys = store.all().map((rule) => rule.key);
    assert.equal(new Set(keys).size, keys.length, 'never a second row for a key');
    for (const rule of store.all()) {
      if (rule.status === 'retracted') continue;
      assert.equal(rule.status, 'active', `a surviving row is active: ${rule.key} (${rule.status})`);
    }

    // Converged: a second run over the same ledger changes nothing.
    const second = await run({ store, rows: shuffled });
    for (const key of Object.keys(ZERO)) assert.equal(second.result[key], ZERO[key], `${key} must be zero on the second run`);
    const keys2 = store.all().map((rule) => rule.key);
    assert.equal(new Set(keys2).size, keys2.length, 'still one row per key');
  });
});

// ── merge/split + relatedRules + descriptor ────────────────────────────────────

describe('merge', () => {
  it('a narrower passing key is superseded into the broader one', async () => {
    const store = memoryStore();
    const rows = [
      ...Array.from({ length: 4 }, (_, i) => row({ ticket: `B-${i}`, model: 'ds-x', laneClass: 'design', label: 'delivered', failureCodes: [] })),
      ...Array.from({ length: 4 }, (_, i) => row({ ticket: `N-${i}`, model: 'ds-x', laneClass: 'design', needsObserved: ['web_research'], label: 'delivered', failureCodes: [] })),
    ];
    const result = await run({ store, rows });
    assert.equal(result.result.added, 2, JSON.stringify(result.result));
    assert.equal(result.result.merged, 1);
    const narrow = store.all().find((rule) => rule.key === 'routing/tl/ds-x/class=design+need=web_research/fit');
    assert.equal(narrow.status, 'retracted');
    const broad = store.active().find((rule) => rule.key === 'routing/tl/ds-x/class=design/fit');
    assert.equal(narrow.superseded_by, broad.id);
  });
});

describe('relatedRules', () => {
  const FAMILY = { 'ds-x': 'deepseek', 'ds-x2': 'deepseek', 'gpt-int-example': 'openai' };

  it('returns the ACTIVE learned rules of OTHER models in the same registry family, for the same jobKey', () => {
    const rules = [
      { id: 'a', key: 'k1', origin: 'summarized', status: 'active', model: 'ds-x2', job: { class: 'design' } },
      { id: 'b', key: 'k2', origin: 'summarized', status: 'disputed', model: 'ds-x3', job: { class: 'design' } },
      { id: 'c', key: 'k3', origin: 'summarized', status: 'active', model: 'gpt-int-example', job: { class: 'design' } },
      { id: 'd', key: 'k4', origin: 'summarized', status: 'active', model: 'ds-x2', job: { class: 'risky' } },
      { id: 'e', key: 'k5', origin: 'stated', status: 'active', model: 'ds-x2', job: { class: 'design' } },
    ];
    const related = job.relatedRules('ds-x', 'class=design', { rules, familyOf: (model) => FAMILY[model] || null });
    assert.deepEqual(related.map((rule) => rule.id), ['a'], 'only the same family, same jobKey, active, learned, other model');
    assert.deepEqual(job.relatedRules('ds-x', 'class=design', { rules }), [], 'no familyOf ⇒ no guess');
    assert.deepEqual(job.relatedRules('unknown-model', 'class=design', { rules, familyOf: (model) => FAMILY[model] || null }), []);
  });
});

describe('the descriptor', () => {
  it('is home-placed, local, day-interval, io-pooled, and wraps its run in runIfHome', async () => {
    const guarded = [];
    const store = memoryStore();
    const descriptor = job.routingRulesJobDescriptor({
      runIfHome: (name, fn) => { guarded.push(name); return fn(); },
      log: silent,
      deps: { store, readLedger: ledgerOf([row({ model: 'ds-x' })]), kvStore: memoryKv(), openOwnerQuestion: questions() },
    });
    assert.equal(descriptor.name, 'routing-rules');
    assert.equal(descriptor.placement, 'home');
    assert.equal(descriptor.networkClass, 'local');
    assert.equal(descriptor.pool, 'io');
    assert.equal(descriptor.intervalMs, 24 * 60 * 60 * 1000);
    assert.deepEqual(guarded, [], 'the guard runs at run time, not at construction');
    const result = await descriptor.run();
    assert.deepEqual(guarded, ['routing-rules']);
    assert.equal(typeof result.added, 'number');
  });
});

// ── The CELL fold ────────────────────────────────────────

const cellKeyOf = (pairKey, cell) => routingCellKey({ pairKey, cell });
const PARENT_CELL = '*/recipe/ordinary';

describe('clopperPearson pins', () => {
  it('the exact bounds match the pins, and n = 0 is the whole interval', () => {
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) <= 1e-3, `${actual} ≈ ${expected}`);
    near(job.clopperPearson(0, 10).upper, 0.3085);
    near(job.clopperPearson(0, 9).upper, 0.3363);
    const twelve = job.clopperPearson(12, 14);
    near(twelve.lower, 0.5719);
    near(twelve.upper, 0.9822);
    const four = job.clopperPearson(4, 20);
    near(four.lower, 0.0573);
    near(four.upper, 0.4366);
    assert.deepEqual(job.clopperPearson(0, 0), { lower: 0, upper: 1 });
    assert.equal(job.clopperPearson(0, 10).lower, 0, 'k = 0 ⇒ lower 0');
    assert.equal(job.clopperPearson(10, 10).upper, 1, 'k = n ⇒ upper 1');
  });
});

describe('the promotion bar', () => {
  const pair = pairKeyOf('alpha', 'one');
  const cell = 'bugfix/recipe/ordinary';
  const fold = (rows, breakeven = null) => job.foldCells(rows, { existing: [], breakeven });

  it('the estimate-derived b = 0.3293 governs — 10 clean rows promote, 9 do not', () => {
    // CHANGED THIS TEST. These fixtures carry no `cost_usd_total`, so `roiOf` has no
    // measured strong/econ1/takeover means and falls back to the estimates: b = (2.54 − 1.19) /
    // (5.29 − 1.19) = 0.32926829…, up from the earlier placeholder 0.20. The promotion boundary
    // therefore moves from 17 rows to 10 (CP upper of (0,10) = 0.3085 < 0.3293).
    const ten = fold(cleanRows(10, { pairKey: pair }));
    assert.equal(ten.moves.length, 2, 'the cell and its parent both move');
    const cellRule = ten.rules.find((rule) => rule.key === cellKeyOf(pair, cell));
    assert.equal(cellRule.state, 'calibrated');
    assert.equal(cellRule.lead, 'economy');
    assert.equal(cellRule.counts.n, 10);
    assert.equal(cellRule.counts.bad, 0);
    assert.ok(Math.abs(cellRule.counts.breakeven - 0.3292682926829269) < 1e-12, 'b is the estimate-derived break-even');
    const move = ten.moves.find((item) => item.key === cellKeyOf(pair, cell));
    assert.deepEqual({ from: move.from, to: move.to }, { from: 'probation', to: 'calibrated' });

    const nine = fold(cleanRows(9, { pairKey: pair }));
    assert.equal(nine.moves.length, 0, 'CP upper of (0,9) = 0.3363 is not < 0.3293');
    assert.ok(nine.rules.every((rule) => rule.state === 'probation'), 'the state stays where it was');
  });

  it('with an injected b = 0.329, 10 clean rows promote and 9 do not', () => {
    const ten = fold(cleanRows(10, { pairKey: pair }), 0.329);
    const cellRule = ten.rules.find((rule) => rule.key === cellKeyOf(pair, cell));
    assert.equal(cellRule.state, 'calibrated', 'CP upper of (0,10) = 0.3085 < 0.329');
    assert.equal(cellRule.counts.breakeven, 0.329);

    const nine = fold(cleanRows(9, { pairKey: pair }), 0.329);
    assert.equal(nine.moves.length, 0, 'CP upper of (0,9) = 0.3363 is not < 0.329');
  });
});

describe('the demotion bar', () => {
  const pair = pairKeyOf('bravo', 'two');
  const cell = 'bugfix/recipe/ordinary';

  it('2 bad among the last 5 rows demote the cell, with the move fields', async () => {
    const rows = [
      ...cleanRows(3, { pairKey: pair, start: 0 }),
      cellRow({ ticket: 'cell-10', pairKey: pair, label: 'not_delivered', takeoverTrigger: 'T7', failureCodes: ['model_error'], endedAt: '2026-11-19T00:00:10.000Z' }),
      cellRow({ ticket: 'cell-11', pairKey: pair, label: 'not_delivered', takeoverTrigger: 'T8', failureCodes: ['model_error'], endedAt: '2026-11-19T00:00:11.000Z' }),
    ];
    const folded = job.foldCells(rows, { existing: [] });
    const move = folded.moves.find((item) => item.key === cellKeyOf(pair, cell));
    assert.equal(move.to, 'demoted');
    assert.equal(move.from, 'probation');
    assert.equal(move.counts.bad, 2);

    // The move message carries the structured fields.
    const notice = job.cellMoveNotice(move);
    assert.equal(notice.cell, cell);
    assert.equal(notice.pair_key, pair);
    assert.equal(notice.n, 5);
    assert.equal(notice.bad, 2);
    // CHANGED THIS VALUE: these rows carry no cost, so b is the estimate-derived
    // 0.32926829…, not the earlier placeholder 0.20.
    assert.ok(Math.abs(notice.b - 0.3292682926829269) < 1e-12, 'b is the estimate-derived break-even');
    assert.equal(notice.bound, move.counts.lower95, 'a demotion reports the LOWER bound');
    assert.deepEqual({ from: notice.from, to: notice.to }, { from: 'probation', to: 'demoted' });
    assert.match(notice.text, /demoted/);

    // …and the wiring sends it (through the seam, ONE batched call per fold) and records it.
    const store = memoryStore();
    const sent = [];
    const { result, kv } = await run({ store, rows, notifyEm: async (moves) => { sent.push(moves); } });
    assert.ok(result.cellMoves >= 1);
    assert.equal(sent.length, 1, 'ONE batched call per fold');
    assert.ok(Array.isArray(sent[0]) && sent[0].some((move) => move.cell === cell && move.to === 'demoted'));
    const recorded = kv.getKv(job.CELL_MOVES_KEY);
    assert.ok(Array.isArray(recorded) && recorded.some((item) => item.cell === cell && item.to === 'demoted'));
  });

  it('a single escape demotes the cell', () => {
    const rows = cleanRows(6, { pairKey: pair });
    rows[5] = cellRow({ ticket: 'C-esc', pairKey: pair, escapes7d: 1, endedAt: '2026-11-19T00:00:05.000Z' });
    const folded = job.foldCells(rows, { existing: [] });
    const cellRule = folded.rules.find((rule) => rule.key === cellKeyOf(pair, cell));
    assert.equal(cellRule.counts.escapes, 1);
    assert.equal(cellRule.state, 'demoted');
    assert.equal(cellRule.lead, 'strong');
  });
});

describe('the bad-outcome matcher', () => {
  const pair = pairKeyOf('charlie', 'three');
  const cell = 'bugfix/recipe/ordinary';
  const badCount = (rows) => job.foldCells(rows, { existing: [] }).rules.find((rule) => rule.key === cellKeyOf(pair, cell)).counts.bad;

  it('a takeover T4/T7/T8 counts as bad', () => {
    for (const trigger of ['T4', 'T7', 'T8']) {
      const rows = cleanRows(10, { pairKey: pair });
      rows[0] = cellRow({ ticket: 'C-t', pairKey: pair, label: 'not_delivered', takeoverTrigger: trigger, failureCodes: ['model_error'] });
      assert.equal(badCount(rows), 1, `${trigger} is a bad outcome`);
    }
  });

  it('not_delivered with drop_cause owner_cancelled is NOT bad', () => {
    const rows = cleanRows(10, { pairKey: pair, label: 'not_delivered', dropCause: 'owner_cancelled', failureCodes: [] });
    assert.equal(badCount(rows), 0, 'a drop the model did not cause is not bad');
  });

  it('a plain model-attributed not_delivered IS bad', () => {
    const rows = cleanRows(10, { pairKey: pair, label: 'not_delivered', failureCodes: ['model_error'] });
    assert.equal(badCount(rows), 10);
  });
});

describe('the population', () => {
  const pair = pairKeyOf('delta', 'four');
  it('protected, nature-none, judgement and strong-led rows never produce a cell rule', () => {
    const cases = {
      protected: cleanRows(12, { pairKey: pair, risk: 'protected' }),
      none: cleanRows(12, { pairKey: pair, nature: 'none', risk: 'ordinary' }),
      judgement: cleanRows(12, { pairKey: pair, nature: 'judgement' }),
      strong: cleanRows(12, { pairKey: pair, leadRole: 'strong' }),
      unsettled: cleanRows(12, { pairKey: pair }).map((row) => ({ ...row, settled: 0 })),
    };
    for (const [name, rows] of Object.entries(cases)) {
      const folded = job.foldCells(rows, { existing: [] });
      assert.equal(folded.rules.length, 0, `${name} rows produce no rule`);
      assert.equal(folded.moves.length, 0, `${name} rows produce no move`);
    }
  });
});

describe('a stated rule is never overwritten', () => {
  const pair = pairKeyOf('echo', 'five');
  const cell = 'bugfix/recipe/ordinary';
  it('an owner-stated rule on the same key is untouched, in the fold and in the job', async () => {
    const key = cellKeyOf(pair, cell);
    const stated = { id: 's-cell', key, revision: 1, status: 'active', origin: 'stated', role: 'tl', model: null, job: cell, verdict: 'demoted', prefer: 'strong', counts: null, evidence: [], text: 'Owner: keep this cell strong.' };
    const folded = job.foldCells(cleanRows(20, { pairKey: pair }), { existing: [stated] });
    assert.ok(!folded.rules.some((rule) => rule.key === key), 'the stated key is not proposed');
    assert.ok(!folded.moves.some((move) => move.key === key));

    const store = memoryStore([stated]);
    const rows = cleanRows(20, { pairKey: pair });
    const { result } = await run({ store, rows });
    // The stated key itself never moves; only the sibling parent key (`*/recipe/ordinary`) may.
    assert.equal(store.all().filter((rule) => rule.key === key).length, 1, 'no duplicate row for the stated key');
    assert.equal(result.cellMoves, 1, 'only the parent cell key moved');
    assert.ok(!store.calls.writeCell.some((call) => call.key === key), 'the stated key is never handed to writeCell');
    const held = store.all().find((rule) => rule.key === key);
    assert.equal(held.origin, 'stated');
    assert.equal(held.verdict, 'demoted', 'the owner words stand');
  });
});

describe('the fold converges', () => {
  const pair = pairKeyOf('foxtrot', 'six');
  const cell = 'bugfix/recipe/ordinary';
  it('a second run makes no new move and adds no duplicate row', async () => {
    const store = memoryStore();
    const rows = cleanRows(17, { pairKey: pair });
    const first = await run({ store, rows });
    assert.equal(first.result.cellMoves, 2, 'the cell and its parent move once');
    const afterFirst = store.all().filter((rule) => String(rule.key).startsWith('routing/cell/'));
    assert.equal(afterFirst.length, 2);
    assert.ok(afterFirst.every((rule) => rule.origin === 'calibrated' && rule.model === null));

    // Every cell rule goes through the STORE FACADE (`store.writeCell`), never a raw commit seam.
    assert.deepEqual(
      store.calls.writeCell.map((call) => call.key).sort(),
      [cellKeyOf(pair, cell), cellKeyOf(pair, '*/recipe/ordinary')].sort(),
      'both proposed rules ride writeCell',
    );
    const cellWrite = store.calls.writeCell.find((call) => call.key === cellKeyOf(pair, cell));
    assert.equal(cellWrite.cell, cell);
    assert.equal(cellWrite.state, 'calibrated');
    assert.equal(cellWrite.lead, 'economy');

    const second = await run({ store, rows });
    assert.equal(second.result.cellMoves, 0, 'no move on the second run');
    const afterSecond = store.all().filter((rule) => String(rule.key).startsWith('routing/cell/'));
    assert.equal(afterSecond.length, 2, 'no duplicate row');
    assert.equal(afterSecond.find((rule) => rule.key === cellKeyOf(pair, cell)).verdict, 'calibrated');
  });
});

describe('two pair_keys never mix', () => {
  const cell = 'bugfix/recipe/ordinary';
  it('9 rows in pair A plus 9 in pair B do not promote either (18 would)', () => {
    const pairA = pairKeyOf('golf', 'seven-a');
    const pairB = pairKeyOf('golf', 'seven-b');
    const rows = [...cleanRows(9, { pairKey: pairA, start: 0 }), ...cleanRows(9, { pairKey: pairB, start: 30 })];
    const folded = job.foldCells(rows, { existing: [] });
    const ruleA = folded.rules.find((rule) => rule.key === cellKeyOf(pairA, cell));
    const ruleB = folded.rules.find((rule) => rule.key === cellKeyOf(pairB, cell));
    assert.equal(ruleA.counts.n, 9, 'pair A counts only its own rows');
    assert.equal(ruleB.counts.n, 9);
    assert.equal(ruleA.state, 'probation');
    assert.equal(ruleB.state, 'probation');
    assert.equal(folded.moves.length, 0, 'neither pair crosses the bar on its own');
  });
});

describe('a failed EM send is reported, never fatal', () => {
  const pair = pairKeyOf('hotel', 'eight');
  it('notifyEm throwing does not fail refreshRoutingRules and is reported once', async () => {
    const store = memoryStore();
    const log = recordingLog();
    const rows = cleanRows(17, { pairKey: pair });
    const { result, kv } = await run({ store, rows, log, notifyEm: async () => { throw new Error('no em channel'); } });
    assert.equal(result.cellMoves, 2, 'the fold completed');
    assert.equal(result.cellNoticeFailures, 1, 'the ONE batched notice failed');
    assert.equal(log.warns.filter((line) => line.includes('could not be sent')).length, 1, 'reported ONCE');
    assert.equal(kv.getKv(job.CELL_MOVES_KEY).length, 2, 'the KV record is the durable half');
  });
});

// ── The fold posts EVERY move in ONE call through Memda's CTM client ─────────────────────

describe('the EM notice is one batched post per fold', () => {
  const pair = pairKeyOf('india', 'nine');

  it('the default notifier posts every move of the fold in ONE call', async () => {
    const store = memoryStore();
    const rows = cleanRows(17, { pairKey: pair });
    const calls = [];
    const client = { postLeadPolicyCellMoves: async (moves) => { calls.push(moves); return { ok: true, enqueued: moves.length }; } };

    const { result } = await run({ store, rows, notifyEm: job.defaultCellMoveNotifier({ client }) });

    assert.equal(result.cellMoves, 2, 'the cell and its parent rule both moved');
    assert.equal(calls.length, 1, 'ONE call for the whole fold');
    assert.equal(calls[0].length, 2, 'every move of the fold rides the one call');
    assert.deepEqual(calls[0].map((move) => move.key).sort(), [
      job.foldCells(rows, { existing: [] }).moves[0].key,
      job.foldCells(rows, { existing: [] }).moves[1].key,
    ].sort());
    // The client is handed the RAW fold moves — the CTM body needs `counts.{upper95,lower95,breakeven}`,
    // which a rendered notice does not carry.
    assert.ok(calls[0].every((move) => move.counts && typeof move.counts.breakeven === 'number'));
  });

  it('a post that THROWS leaves the fold ok and the KV record written', async () => {
    const store = memoryStore();
    const rows = cleanRows(17, { pairKey: pair });
    const client = { postLeadPolicyCellMoves: async () => { throw new Error('ctm_unreachable'); } };

    const { result, kv } = await run({ store, rows, notifyEm: job.defaultCellMoveNotifier({ client }) });

    assert.equal(result.cellMoves, 2, 'the fold still completes');
    assert.equal(result.cellNoticeFailures, 1, 'the one batched call failed, counted once');
    assert.equal(kv.getKv(job.CELL_MOVES_KEY).length, 2, 'the KV record is still the durable half');
  });

  it('a RELAYED refusal body (ok:false) is counted too, never silently passed', async () => {
    const store = memoryStore();
    const rows = cleanRows(17, { pairKey: pair });
    const client = { postLeadPolicyCellMoves: async () => ({ ok: false, error: 'caller_unauthenticated' }) };

    const { result, kv } = await run({ store, rows, notifyEm: job.defaultCellMoveNotifier({ client }) });

    assert.equal(result.cellMoves, 2, 'the fold still completes');
    assert.equal(result.cellNoticeFailures, 1, 'a refusal the client relays is counted as a failure');
    assert.equal(kv.getKv(job.CELL_MOVES_KEY).length, 2, 'the KV record is still written');
  });
});

// ── ROI decides the cell ─────────────────────
//
// The cost math and the cell verdict both live in `packages/shared/lead-policy-roi.js`; the fold re-exports them
// (`job.roiOf` / `job.cellVerdict`) and CTM's `bin/lead-policy.js roi` requires the SAME module. These
// tests pin the pure math and then prove the fold reaches the shared answer for one row array (the
// CLI half of the same corpus is driven through `roiTable` in
// packages/ctm/tests/program-lane-model-rules.test.js: a cross-project specifier here would spell
// a layout name a test literal may not carry, and its computed form would need a declaration in
// tests/dynamic-requires.json).

/** One economy-led lane at a fixed cost, with the review rounds the ROI populations key on. */
function costRow({ ticket, pairKey, cost, leadRole = 'economy', rounds = 1, trigger = null, nature = 'recipe', risk = 'ordinary', endedAt }) {
  return cellRow({ ticket, pairKey, leadRole, reviewRounds: rounds, takeoverTrigger: trigger, costTotal: cost, nature, risk, workType: 'bugfix', endedAt });
}

describe('the ROI cost math', () => {
  const pair = pairKeyOf('roi', 'baseline');

  it('the strong baseline is MEASURED at 3 strong-led lanes, else the $2.54 estimate', () => {
    const three = job.roiOf([
      costRow({ ticket: 'S1', pairKey: pair, cost: 2.0, leadRole: 'strong' }),
      costRow({ ticket: 'S2', pairKey: pair, cost: 2.0, leadRole: 'strong' }),
      costRow({ ticket: 'S3', pairKey: pair, cost: 2.0, leadRole: 'strong' }),
    ]);
    assert.equal(three.strong_baseline, 2.0);
    assert.equal(three.baseline_source, 'measured');
    assert.equal(three.n_strong, 3);

    const two = job.roiOf([
      costRow({ ticket: 'S1', pairKey: pair, cost: 2.0, leadRole: 'strong' }),
      costRow({ ticket: 'S2', pairKey: pair, cost: 2.0, leadRole: 'strong' }),
    ]);
    assert.equal(two.strong_baseline, 2.54, 'two strong lanes are not enough to measure');
    assert.equal(two.baseline_source, 'estimate');
  });

  it('b is measured only when ALL THREE means have ≥3 lanes; otherwise it is estimate-labelled', () => {
    const measured = job.roiOf([
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `S${i}`, pairKey: pair, cost: 4.0, leadRole: 'strong' })),
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `E${i}`, pairKey: pair, cost: 1.0, rounds: 1 })),
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `T${i}`, pairKey: pair, cost: 5.0, trigger: 'T7', label: 'not_delivered' })),
    ]);
    assert.equal(measured.c_econ1_source, 'measured');
    assert.equal(measured.c_takeover_source, 'measured');
    // b = (4.00 − 1.00) / (5.00 − 1.00) = 0.75
    assert.ok(Math.abs(measured.b - 0.75) < 1e-12);
    assert.equal(measured.b_source, 'measured');

    // Only TWO clean economy lanes ⇒ c_econ1 is the estimate, so b is estimate-derived (each source labelled).
    const estimated = job.roiOf([
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `S${i}`, pairKey: pair, cost: 4.0, leadRole: 'strong' })),
      ...Array.from({ length: 2 }, (_, i) => costRow({ ticket: `E${i}`, pairKey: pair, cost: 1.0, rounds: 1 })),
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `T${i}`, pairKey: pair, cost: 5.0, trigger: 'T7', label: 'not_delivered' })),
    ]);
    assert.equal(estimated.c_econ1_source, 'estimate');
    assert.equal(estimated.b_source, 'estimate');
  });

  it('c_takeover ≤ c_econ1 ⇒ the placeholder b = 0.20 with b_source placeholder', () => {
    const degenerate = job.roiOf([
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `E${i}`, pairKey: pair, cost: 5.0, rounds: 1 })),
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `T${i}`, pairKey: pair, cost: 1.0, trigger: 'T4', label: 'not_delivered' })),
    ]);
    assert.equal(degenerate.c_econ1, 5.0);
    assert.equal(degenerate.c_takeover, 1.0);
    assert.equal(degenerate.b, 0.2);
    assert.equal(degenerate.b_source, 'placeholder');
  });
});

describe('ROI decides the cell', () => {
  const pair = pairKeyOf('roi', 'decides');
  const cell = 'bugfix/recipe/ordinary';

  it('5 economy lanes at $3.00 (vs the $2.54 estimate) demote on cost; 4 give no ROI verdict', () => {
    const five = Array.from({ length: 5 }, (_, i) => costRow({ ticket: `E${i}`, pairKey: pair, cost: 3.0 }));
    const v5 = job.cellVerdict(five, 'probation');
    assert.equal(v5.state, 'demoted');
    assert.deepEqual(v5.reasons, ['roi']);
    assert.equal(v5.counts.bad, 0, 'no bad outcome — the cost alone demoted the cell');
    assert.equal(v5.roi.econ_mean, 3.0);
    assert.equal(v5.roi.strong_baseline, 2.54);

    const four = Array.from({ length: 4 }, (_, i) => costRow({ ticket: `E${i}`, pairKey: pair, cost: 3.0 }));
    const v4 = job.cellVerdict(four, 'probation');
    assert.equal(v4.state, 'probation', 'fewer than five costed lanes ⇒ no ROI verdict');
    assert.deepEqual(v4.reasons, []);
  });

  it('2 bad in the last 5 still demote even when the lanes are cheap', () => {
    const cheapBad = [
      ...Array.from({ length: 3 }, (_, i) => costRow({ ticket: `E${i}`, pairKey: pair, cost: 0.1 })),
      costRow({ ticket: 'B1', pairKey: pair, cost: 0.1, trigger: 'T7', label: 'not_delivered' }),
      costRow({ ticket: 'B2', pairKey: pair, cost: 0.1, trigger: 'T8', label: 'not_delivered' }),
    ];
    const verdict = job.cellVerdict(cheapBad, 'calibrated');
    assert.equal(verdict.state, 'demoted');
    assert.ok(verdict.reasons.includes('bad_in_window'), 'the tripwire fired');
    assert.ok(!verdict.reasons.includes('roi'), 'cheap lanes do not trip the ROI bar (0.10 < 2.54)');
  });

  it('a clean cheap n = 17 cell still promotes', () => {
    const clean = Array.from({ length: 17 }, (_, i) => costRow({ ticket: `E${i}`, pairKey: pair, cost: 0.5 }));
    const verdict = job.cellVerdict(clean, 'probation');
    assert.equal(verdict.state, 'calibrated');
    assert.deepEqual(verdict.reasons, ['promote']);
    assert.equal(verdict.counts.n, 17);
  });

  it('fixed (judgement / protected) cells are never calibrated', () => {
    const judgement = Array.from({ length: 20 }, (_, i) => costRow({ ticket: `J${i}`, pairKey: pair, cost: 0.1, nature: 'judgement' }));
    assert.notEqual(job.cellVerdict(judgement, 'probation').state, 'calibrated');
    assert.equal(job.cellVerdict(judgement, 'probation').counts.n, 0, 'no cell is calibrated from a judgement cell');

    const protectedRows = Array.from({ length: 20 }, (_, i) => costRow({ ticket: `P${i}`, pairKey: pair, cost: 0.1, risk: 'protected' }));
    assert.notEqual(job.cellVerdict(protectedRows, 'probation').state, 'calibrated');
    assert.equal(job.cellVerdict(protectedRows, 'probation').counts.n, 0, 'a protected cell is fixed strong');
  });

  it('a move carries the ROI fields, and the notice renders them', () => {
    // A promoting cell (costed, cheap, clean) and a demoting cell (5 costed lanes at $3.00 vs $2.54).
    const promoteRows = Array.from({ length: 12 }, (_, i) => costRow({ ticket: `P${i}`, pairKey: pair, cost: 0.4, endedAt: `2026-11-19T00:00:${String(i).padStart(2, '0')}.000Z` }));
    const promote = job.foldCells(promoteRows, { existing: [] }).moves.find((m) => m.key === cellKeyOf(pair, cell));
    assert.equal(promote.to, 'calibrated');
    assert.equal(promote.baseline_source, 'estimate');
    assert.equal(promote.econ_mean, 0.4);
    assert.ok(Number.isFinite(promote.b) && Number.isFinite(promote.savings_per_lane));
    assert.ok(['measured', 'estimate', 'placeholder'].includes(promote.b_source));
    assert.deepEqual(promote.reasons, ['promote']);

    const demoteRows = Array.from({ length: 5 }, (_, i) => costRow({ ticket: `D${i}`, pairKey: pair, cost: 3.0, endedAt: `2026-11-19T00:00:${String(i).padStart(2, '0')}.000Z` }));
    const demote = job.foldCells(demoteRows, { existing: [] }).moves.find((m) => m.key === cellKeyOf(pair, cell));
    assert.equal(demote.to, 'demoted');
    assert.deepEqual(demote.reasons, ['roi']);
    const notice = job.cellMoveNotice(demote);
    assert.equal(notice.econ_mean, 3.0);
    assert.equal(notice.strong_baseline, 2.54);
    assert.equal(notice.baseline_source, 'estimate');
    assert.deepEqual(notice.reasons, ['roi']);
  });
});

describe('the fold reaches the shared verdict', () => {
  const pair = pairKeyOf('roi', 'one-answer');
  const cell = 'bugfix/recipe/ordinary';

  it('the fold emits the shared verdict and rides the shared math for one row array', () => {
    const rows = [
      // costed economy lanes: three cheap clean, two expensive (mean 3.0 ⇒ an ROI demotion)
      costRow({ ticket: 'E1', pairKey: pair, cost: 0.4, endedAt: '2026-11-19T00:00:01.000Z' }),
      costRow({ ticket: 'E2', pairKey: pair, cost: 0.4, endedAt: '2026-11-19T00:00:02.000Z' }),
      costRow({ ticket: 'E3', pairKey: pair, cost: 0.4, endedAt: '2026-11-19T00:00:03.000Z' }),
      costRow({ ticket: 'E4', pairKey: pair, cost: 6.0, endedAt: '2026-11-19T00:00:04.000Z' }),
      costRow({ ticket: 'E5', pairKey: pair, cost: 6.0, endedAt: '2026-11-19T00:00:05.000Z' }),
      // a strong-led lane is the baseline the fold may measure
      costRow({ ticket: 'S1', pairKey: pair, cost: 2.0, leadRole: 'strong', endedAt: '2026-11-19T00:00:06.000Z' }),
    ];

    // ONE row array, ONE answer. `job.cellVerdict` / `job.roiOf` ARE packages/shared/lead-policy-roi.js's own
    // functions — the exact pair CTM's `bin/lead-policy.js roi` calls for its verdict and its numbers —
    // so asserting the fold against them is asserting the fold against the CLI's answer, with no second
    // implementation left to drift. (The CLI half of this corpus goes through `roiTable` in
    // packages/ctm/tests/program-lane-model-rules.test.js.)
    const expected = job.cellVerdict(rows, 'probation');
    const expectedRoi = job.roiOf(rows);
    assert.equal(expected.state, 'demoted', 'the corpus is the ROI demotion (mean 3.0 ≥ the 2.54 estimate)');
    assert.deepEqual(expected.reasons, ['roi']);

    const folded = job.foldCells(rows, { existing: [] });
    const foldRule = folded.rules.find((rule) => rule.key === cellKeyOf(pair, cell));
    assert.equal(foldRule.state, expected.state, 'the fold rule IS the shared verdict');
    assert.equal(foldRule.counts.breakeven, expectedRoi.b, 'the fold rule carries the shared break-even');

    // The move the fold hands the EM rides the shared math, field for field — nothing is recomputed.
    const move = folded.moves.find((candidate) => candidate.key === cellKeyOf(pair, cell));
    assert.equal(move.to, expected.state, 'the move lands on the shared verdict');
    assert.equal(move.from, 'probation');
    assert.deepEqual(move.reasons, expected.reasons);
    assert.equal(move.econ_mean, expectedRoi.econ_mean);
    assert.equal(move.strong_baseline, expectedRoi.strong_baseline);
    assert.equal(move.baseline_source, expectedRoi.baseline_source);
    assert.equal(move.savings_per_lane, expectedRoi.savings_per_lane);
    assert.equal(move.b, expectedRoi.b);
    assert.equal(move.b_source, expectedRoi.b_source);
  });
});


// ── The MEASURED fold ─────────────────────────────────────────────────────────────────
//
// This is the MEASURED framework's own acceptance set, spelled out in full below; the
// evidence is the reviewer study fixture, read OFF DISK and re-shaped into exactly
// what the store holds — the three lists `routing_measurements.list` serves — with the
// cross-condition label screen computed by the SHARED `screenItems`, never re-implemented here. The job
// is driven through the REAL store facade over a minimal brain double, so every write passes through `writeMeasured`'s own door rather than a copy of it.

const FIXTURE_DIR = path.join(REPO_ROOT, projectDirs().ctm, 'tests', 'fixtures', 'routing-evidence', 'v54-qr5');

/** The importer's canonical condition key (`k=v`, `;`-joined, sorted) — four lines, not a copy of it. */
function conditionKeyOf(condition) {
  return Object.keys(condition).sort()
    .map((key) => `${key}=${condition[key] === null || condition[key] === undefined ? '' : String(condition[key])}`)
    .join(';');
}

/** One study arm (`tools-probe` / `tools-none`) from disk, in the store's own row shapes. */
function loadArm(arm, studyId) {
  const study = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, arm, 'study.json'), 'utf8'));
  const raw = fs.readFileSync(path.join(FIXTURE_DIR, arm, 'rows.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const conditionKey = conditionKeyOf(study.condition);
  return {
    rows: raw,
    study: {
      id: studyId, name: study.name, revision: study.revision, role: study.role, condition_key: conditionKey,
      incumbent_model: study.incumbent.model, incumbent_route: study.incumbent.route || '', stage: study.stage,
      grader_json: JSON.stringify({ graders: study.graders || [], rubric_sha256: null, kappa: null, kappa_n: 0 }),
      source_root: 'fixture', imported_at: null,
    },
    measurements: raw.map((row, i) => ({
      id: `rm_${arm.replace('-', '_')}_${i}`, study_id: studyId, item_id: row.item, job: row.job, role: study.role,
      model: row.model, route: row.route || '', harness: row.harness || '', effort: row.effort || '',
      condition_key: conditionKey, verdict: row.verdict, resolved: null,
      findings_json: JSON.stringify(row.findings || []), best_grade: 'none', cost_usd: row.cost_usd,
      cost_source: row.cost_source, provenance_json: '{}', created_at: null,
    })),
  };
}

const ARM_PROBE = loadArm('tools-probe', 'rs_000000000001');
const ARM_NONE = loadArm('tools-none', 'rs_000000000002');
const MEASURED_KEY = (conditionKey) => `routing/measured/reviewer/bugfix/judgement/ordinary/${conditionKey}`;
const MEASURED_PROBE_KEY = MEASURED_KEY('tools=probe');
const MEASURED_NONE_KEY = MEASURED_KEY('tools=none');

/**
 * The whole evidence page: both arms' studies and measurements, plus the label rows the importer's own
 * screen would have stored — the SHARED `screenItems` over BOTH conditions, because label quality
 * belongs to the ITEM across conditions, not to one arm.
 */
function measuredEvidence() {
  const allRows = [ARM_PROBE, ARM_NONE].flatMap((arm) => arm.rows.map((row) => ({
    item: row.item, role: 'reviewer', condition_key: arm.study.condition_key, verdict: row.verdict, resolved: false, truth: row.truth,
  })));
  const suspect = screenItems(allRows);
  const labels = [];
  for (const arm of [ARM_PROBE, ARM_NONE]) {
    for (const row of arm.rows) {
      const hit = suspect.get(row.item);
      labels.push({
        study_id: arm.study.id, item_id: row.item, truth: row.truth,
        label_quality: hit ? hit.label_quality : 'ok', reason: hit ? hit.reason : '',
      });
    }
  }
  return {
    ok: true, truncated: false,
    studies: [ARM_PROBE.study, ARM_NONE.study],
    measurements: [...ARM_PROBE.measurements, ...ARM_NONE.measurements],
    labels,
  };
}

/** A minimal brain binding for the REAL store: its list read answers `rows` (nothing by default). */
function brainRows(rows = []) {
  return { getDb: () => ({ prepare: () => ({ all: () => rows }) }) };
}

/** A commit seam that records every write and answers like the agent-memory door. */
function commitSpy() {
  const writes = [];
  const commit = async (options) => {
    writes.push(options);
    return { ok: true, changed: true, id: `w${writes.length}`, revision: 1, status: 'active' };
  };
  commit.writes = writes;
  return commit;
}

/** One stored `knowledge` row of a measured rule, exactly as the store's own reader expects it. */
function measuredRow({ key, status = 'retracted', origin = 'measured' }) {
  return {
    id: 'k_vetoed00000001', status, valid_from: '2026-11-29T00:00:00.000Z',
    metadata_json: JSON.stringify({
      agent_memory: {
        type: 'routing', scope_verified: true, revision: 1, key,
        routing: {
          origin, role: 'reviewer', job: 'bugfix/judgement/ordinary', condition_key: 'tools=probe',
          verdict: 'insufficient', prefer: 'claude-opus-5-5', text: 'this rule no longer applies',
          scope: { kind: 'global' },
        },
      },
    }),
  };
}

describe('the measured fold', () => {
  it('measured: ONE measured rule per (role, job, condition) with ≥ 1 row, keyed by the rule key', async () => {
    const commit = commitSpy();
    const store = createRoutingNotes({ commit, brain: brainRows() });
    const { result } = await run({ store, rows: [], readMeasurements: () => measuredEvidence(), measuredRouting: true });

    assert.equal(result.measured, 2, JSON.stringify(result));
    assert.equal(result.measuredRefused, 0);
    assert.equal(result.measuredVetoed, 0);
    assert.equal(commit.writes.length, 2, 'one write per (role, job, condition)');
    const byKey = new Map(commit.writes.map((write) => [write.note.key, write.note]));
    assert.deepEqual([...byKey.keys()].sort(), [MEASURED_NONE_KEY, MEASURED_PROBE_KEY]);

    const probe = byKey.get(MEASURED_PROBE_KEY);
    assert.equal(probe.origin, 'measured');
    assert.equal(probe.role, 'reviewer');
    assert.equal(probe.condition_key, 'tools=probe');
    assert.equal(probe.verdict, 'insufficient');
    assert.equal(probe.prefer, 'claude-opus-5-5');
    assert.deepEqual(probe.incumbent, { model: 'claude-opus-5-5', route: '' });
    // 10 items, 3 of them suspect under the screen, reviewed by 4 models each.
    assert.equal(probe.counts.n, 7);
    assert.deepEqual(probe.counts.by_truth, { defect: 4, control: 3 });
    assert.equal(probe.counts.excluded, 3);
    assert.deepEqual(probe.evidence, [ARM_PROBE.study.id]);
    // The lead role is never folded from a reviewer study: no `routing/measured/tl/...` row exists.
    assert.equal([...byKey.keys()].some((key) => key.includes('/tl/')), false);
    // Every group produced a rule, so nothing was skipped, and no skipped-group line was logged.
    assert.equal(result.measuredSkipped, 0, JSON.stringify(result));
  });

  it('measured: a group that folds NO rule is COUNTED in the run summary and logged once', async () => {
    // A second study of the SAME (role, job, condition) measured against a DIFFERENT incumbent. That makes
    // such a group unfoldable — no single incumbent it applies against — so the fold must say so in a
    // number the run summary carries, not only in a return value nobody reads.
    const probeClone = loadArm('tools-probe', 'rs_000000000009');
    const noneClone = loadArm('tools-none', 'rs_000000000010');
    const cloneOf = (arm, studyId, incumbent) => ({
      study: { ...arm.study, id: studyId, incumbent_model: incumbent, incumbent_route: '' },
      measurements: arm.measurements.map((row) => ({ ...row, study_id: studyId })),
      labels: arm.measurements.map((row) => ({
        study_id: studyId, item_id: row.item_id, truth: 'control', label_quality: 'ok', reason: '',
      })),
    });
    const ambiguousEvidence = (...clones) => {
      const base = measuredEvidence();
      return {
        ok: true, truncated: false,
        studies: [...base.studies, ...clones.map((clone) => clone.study)],
        measurements: [...base.measurements, ...clones.flatMap((clone) => clone.measurements)],
        labels: [...base.labels, ...clones.flatMap((clone) => clone.labels)],
      };
    };
    const commit = commitSpy();
    const store = createRoutingNotes({ commit, brain: brainRows() });
    const lines = [];
    const log = { error() {}, warn() {}, info: (line) => lines.push(line) };

    // ONE unfolded group: the other condition still folds, and exactly one line names the skipped one.
    const one = await run({
      store, rows: [], measuredRouting: true, log,
      readMeasurements: () => ambiguousEvidence(cloneOf(probeClone, 'rs_000000000009', 'model-other-incumbent')),
    });
    assert.equal(one.result.measuredSkipped, 1, JSON.stringify(one.result));
    assert.equal(one.result.measured, 1, 'the unambiguous condition still folds');
    assert.equal(one.result.measuredRefused, 0);
    assert.equal(one.result.measuredVetoed, 0);
    assert.deepEqual(commit.writes.map((write) => write.note.key), [MEASURED_NONE_KEY]);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /measured group \(reviewer, bugfix\/judgement\/ordinary, tools=probe\) folded no rule: incumbent_ambiguous$/);

    // BOTH groups unfolded: the counter is the NUMBER of unfolded groups and each one is named — a
    // group that produced no rule is never silent.
    lines.length = 0;
    const commit2 = commitSpy();
    const both = await run({
      store: createRoutingNotes({ commit: commit2, brain: brainRows() }), rows: [], measuredRouting: true, log,
      readMeasurements: () => ambiguousEvidence(
        cloneOf(probeClone, 'rs_000000000009', 'model-other-incumbent'),
        cloneOf(noneClone, 'rs_000000000010', 'model-other-incumbent'),
      ),
    });
    assert.equal(both.result.measuredSkipped, 2, JSON.stringify(both.result));
    assert.equal(both.result.measured, 0);
    assert.equal(commit2.writes.length, 0, 'nothing is written for an unfoldable group');
    assert.equal(lines.length, 2, JSON.stringify(lines));
    assert.match(lines[0], /\(reviewer, bugfix\/judgement\/ordinary, tools=probe\) folded no rule: incumbent_ambiguous$/);
    assert.match(lines[1], /\(reviewer, bugfix\/judgement\/ordinary, tools=none\) folded no rule: incumbent_ambiguous$/);
  });

  it('measured: the written summary IS the computed rule text — and the door refuses any other', async () => {
    const commit = commitSpy();
    const store = createRoutingNotes({ commit, brain: brainRows() });
    const { result } = await run({ store, rows: [], readMeasurements: () => measuredEvidence(), measuredRouting: true });
    assert.equal(result.measuredRefused, 0, 'the generated text is what the door accepts');

    const probe = commit.writes.find((write) => write.note.key === MEASURED_PROBE_KEY).note;
    // The sentence is GENERATED from the rows — the counts, the incumbent and the advisory guardrail —
    // never authored. (Pinned verbatim: this is `computeRule(...).text` for the group.)
    assert.equal(probe.summary, 'Reviewer, bugfix/judgement/ordinary with tools=probe: keep claude-opus-5-5. '
      + 'Not enough data to move: 7 of 20 judgeable items. glm-5.2 made harmful findings (2 of 6, advisory: one grader).');
    assert.equal(probe.body, probe.summary);

    // The checkable half of "generated, never authored": a hand-written sentence cannot pass the door.
    const args = { key: MEASURED_PROBE_KEY, role: 'reviewer', job: 'bugfix/judgement/ordinary', conditionKey: 'tools=probe' };
    assert.deepEqual(await store.writeMeasured({
      ...args, state: 'active', prefer: 'glm-5.2',
      summary: 'Send reviewer lanes to glm-5.2 — it is cheaper.', rule: { text: probe.summary },
    }), { ok: false, reason: 'text_not_generated' });
    assert.deepEqual(await store.writeMeasured({
      ...args, state: 'active', prefer: 'glm-5.2', summary: probe.summary, rule: null,
    }), { ok: false, reason: 'text_not_generated' }, 'no computed rule ⇒ nothing to compare against');
    // The failure path of the writer's own key check: a key that is not this (role, job, condition).
    assert.deepEqual(await store.writeMeasured({
      ...args, key: MEASURED_NONE_KEY, state: 'active', prefer: 'glm-5.2', summary: probe.summary, rule: { text: probe.summary },
    }), { ok: false, reason: 'key_mismatch' });
    // …and an incomplete argument set is named, never written.
    assert.deepEqual(await store.writeMeasured({
      role: 'reviewer', job: 'bugfix/judgement/ordinary', conditionKey: 'tools=probe', summary: probe.summary, rule: { text: probe.summary },
    }), { ok: false, reason: 'measured_incomplete' });
    assert.equal(commit.writes.length, 2, 'no refusal reached the commit seam');
  });

  it('measured: a rule the owner removed is not re-created — the door answers vetoed, and list shows it vetoed', async () => {
    const commit = commitSpy();
    const store = createRoutingNotes({ commit, brain: brainRows([measuredRow({ key: MEASURED_PROBE_KEY })]) });
    const { result } = await run({ store, rows: [], readMeasurements: () => measuredEvidence(), measuredRouting: true });

    assert.equal(result.measuredVetoed, 1, JSON.stringify(result));
    assert.equal(result.measured, 1, 'the other condition still folds');
    assert.equal(result.measuredRefused, 0);
    assert.equal(commit.writes.length, 1, 'the vetoed key wrote nothing');
    assert.equal(commit.writes[0].note.key, MEASURED_NONE_KEY);

    const listed = store.listRoutingNotes({ statuses: ['active', 'disputed', 'retracted'] }).notes.filter((note) => note.key === MEASURED_PROBE_KEY);
    assert.equal(listed.length, 1, 'the row was never re-created');
    assert.equal(listed[0].status, 'retracted');
    assert.equal(listed[0].verdict, 'vetoed', 'the store lists a removed measured rule as vetoed');
  });

  it('measured: TL rules and cell rules are byte-identical with and without measured rows', async () => {
    const pair = pairKeyOf('measured', 'byte-identical');
    const rows = [
      ...Array.from({ length: 4 }, (_, i) => row({ ticket: `T-${i}`, model: 'ds-x', needsObserved: ['web_research'] })),
      ...cleanRows(10, { pairKey: pair }),
    ];
    const before = memoryStore();
    await run({ store: before, rows });
    const after = memoryStore();
    const { result } = await run({ store: after, rows, readMeasurements: () => measuredEvidence(), measuredRouting: true });

    assert.equal(result.measured, 2, 'the measured fold did run for the second store');
    assert.ok(before.all().some((rule) => rule.key.startsWith('routing/tl/')), 'the ledger wrote TL rules');
    assert.ok(before.all().some((rule) => rule.origin === 'calibrated'), 'the ledger wrote cell rules');
    const snapshot = (store) => JSON.stringify(store.all()
      .filter((rule) => rule.origin !== 'measured')
      .map((rule) => JSON.stringify(rule)).sort());
    assert.equal(snapshot(after), snapshot(before), 'every TL and cell rule is byte-identical');
    const measured = after.all().filter((rule) => rule.origin === 'measured');
    assert.equal(measured.length, 2, 'only measured rows were added');
    assert.ok(measured.every((rule) => rule.key.startsWith('routing/measured/')), 'and they are measured keys');
  });
});

// ── the measured MOVE — owner visibility ────────────────────────────

// The measured fold's MOVE is its own leaf module; the job rides it through ONE batched notice.
const measuredMoves = require('../memory/routing-measured-moves');

/**
 * A synthetic reviewer arm that folds to `active` — 12 defects + 12 controls, judged
 * right by BOTH candidates (no discordance), with a challenger cheaper than the incumbent. Its numbers
 * are `computeRule`'s own (probed: prefer model-challenger, n 24, P(NI) 0.99521, cost x0.18), never
 * hand-derived here.
 */
function activeEvidence({ challengerUsd = 0.09, incumbentUsd = 0.5 } = {}) {
  const conditionKey = 'tools=probe';
  const job = 'bugfix/judgement/ordinary';
  const study = {
    id: 'rs_000000000021', name: 'synthetic-active', revision: 1, role: 'reviewer',
    condition_key: conditionKey, incumbent_model: 'model-incumbent', incumbent_route: '', stage: 'stage1',
    grader_json: JSON.stringify({ graders: [], rubric_sha256: null, kappa: null, kappa_n: 0 }),
    source_root: 'test', imported_at: null,
  };
  const measurements = [];
  const labels = [];
  for (const [model, usd] of [['model-incumbent', incumbentUsd], ['model-challenger', challengerUsd]]) {
    for (let i = 0; i < 12; i += 1) {
      for (const [item, truth] of [[`pk-d${i}`, 'defect'], [`pk-c${i}`, 'control']]) {
        measurements.push({
          id: `rm_${model}_${item}`, study_id: study.id, item_id: item, job, role: 'reviewer',
          model, route: '', harness: '', effort: '', condition_key: conditionKey,
          verdict: truth === 'defect' ? 'request_changes' : 'approve', resolved: null,
          findings_json: JSON.stringify(truth === 'defect' ? [{ grade: 'right', evidence_kind: null }] : []),
          best_grade: 'none', cost_usd: usd, cost_source: 'test', provenance_json: '{}', created_at: null,
        });
      }
    }
  }
  for (let i = 0; i < 12; i += 1) {
    labels.push({ study_id: study.id, item_id: `pk-d${i}`, truth: 'defect', label_quality: 'ok', reason: 'ok' });
    labels.push({ study_id: study.id, item_id: `pk-c${i}`, truth: 'control', label_quality: 'ok', reason: 'ok' });
  }
  return { ok: true, truncated: false, studies: [study], measurements, labels };
}

const ACTIVE_KEY = MEASURED_KEY('tools=probe');

describe('the measured move', () => {
  it('only a transition INTO or OUT OF active/demoted is a move', () => {
    for (const state of ['active', 'demoted']) {
      assert.equal(measuredMoves.isDecidingState(state), true);
      assert.equal(measuredMoves.isDecidingTransition('insufficient', state), true, `insufficient -> ${state} is a move`);
      assert.equal(measuredMoves.isDecidingTransition(state, 'insufficient'), true, `${state} -> insufficient is a move`);
    }
    // `insufficient -> inconclusive` (and every non-deciding pair) sends NOTHING.
    assert.equal(measuredMoves.isDecidingTransition('insufficient', 'inconclusive'), false);
    assert.equal(measuredMoves.isDecidingTransition('insufficient', 'rejected'), false);
    assert.equal(measuredMoves.isDecidingTransition('active', 'active'), false, 'no change is no move');
    assert.equal(measuredMoves.isDecidingTransition('', 'active'), false);
    assert.equal(measuredMoves.measuredMoveOf({ key: 'k', rule: { state: 'inconclusive' }, priorState: 'insufficient' }), null);
  });

  it('a fold INTO active produces exactly ONE measured move in the single batched notice', async () => {
    const store = memoryStore();
    const notified = [];
    const { result } = await run({
      store, rows: [], readMeasurements: () => activeEvidence(), measuredRouting: true,
      notifyEm: async (batch) => notified.push(batch),
    });

    assert.equal(result.measured, 1, JSON.stringify(result));
    assert.equal(result.measuredMoves, 1, JSON.stringify(result));
    assert.equal(notified.length, 1, 'ONE batched notice for the whole fold');
    assert.equal(notified[0].length, 1, 'exactly one move in it');
    const move = notified[0][0];
    assert.equal(move.kind, 'measured');
    assert.equal(move.key, ACTIVE_KEY);
    assert.equal(move.role, 'reviewer');
    assert.equal(move.job, 'bugfix/judgement/ordinary');
    assert.equal(move.condition, 'tools=probe');
    assert.equal(move.from, 'insufficient', 'a brand-new rule moves from the not-enough-data state');
    assert.equal(move.to, 'active');
    assert.equal(move.prefer, 'model-challenger');
    assert.deepEqual(move.incumbent, { model: 'model-incumbent', route: '' });
    assert.equal(move.n_judgeable, 24);
    assert.ok(move.pNonInferior > 0.95 && move.pNonInferior <= 1, `P(NI) is the rule's own reading: ${move.pNonInferior}`);
    assert.equal(move.cost_ratio, 0.18);
  });

  it('a second fold with NO change moves nothing (the state already reads active)', async () => {
    const store = memoryStore();
    const first = [];
    await run({ store, rows: [], readMeasurements: () => activeEvidence(), measuredRouting: true, notifyEm: async (b) => first.push(b) });
    assert.equal(first.length, 1, 'the first fold moved');

    const second = [];
    const { result } = await run({
      store, rows: [], readMeasurements: () => activeEvidence(), measuredRouting: true,
      notifyEm: async (b) => second.push(b),
    });
    assert.equal(result.measured, 1, 'the rule is still written');
    assert.equal(result.measuredMoves, 0, 'but nothing moved');
    assert.equal(second.length, 0, 'no notice was sent');
  });

  it('a transition OUT of active (active -> insufficient) is a move too', async () => {
    // Seed the store with the rule already ACTIVE, then fold the fixture arm (which reads `insufficient`).
    const store = memoryStore([{
      id: 'm0', key: MEASURED_PROBE_KEY, origin: 'measured', role: 'reviewer',
      job: 'bugfix/judgement/ordinary', condition_key: 'tools=probe', verdict: 'active', status: 'active',
    }]);
    const notified = [];
    const { result } = await run({
      store, rows: [], readMeasurements: () => measuredEvidence(), measuredRouting: true,
      notifyEm: async (batch) => notified.push(batch),
    });

    assert.equal(result.measuredMoves, 1, JSON.stringify(result));
    const move = notified[0][0];
    assert.equal(move.from, 'active');
    assert.equal(move.to, 'insufficient');
    assert.equal(move.key, MEASURED_PROBE_KEY);
  });

  it('a fold that decides nothing (insufficient) sends NO notice at all', async () => {
    const store = memoryStore();
    const notified = [];
    const { result } = await run({
      store, rows: [], readMeasurements: () => measuredEvidence(), measuredRouting: true,
      notifyEm: async (batch) => notified.push(batch),
    });
    assert.equal(result.measured, 2, 'both conditions folded a rule');
    assert.equal(result.measuredMoves, 0, 'neither state change is a move');
    assert.equal(notified.length, 0, 'nothing was sent');
  });

  it('a VETOED key is not re-created and produces no move', async () => {
    const commit = commitSpy();
    const store = createRoutingNotes({ commit, brain: brainRows([measuredRow({ key: MEASURED_PROBE_KEY })]) });
    const notified = [];
    const { result } = await run({
      store, rows: [], readMeasurements: () => activeEvidence(), measuredRouting: true,
      notifyEm: async (batch) => notified.push(batch),
    });

    assert.equal(result.measuredVetoed, 1, JSON.stringify(result));
    assert.equal(result.measured, 0, 'the vetoed key wrote nothing');
    assert.equal(result.measuredMoves, 0, 'and moved nothing');
    assert.equal(commit.writes.length, 0, 'no write reached the door');
    assert.equal(notified.length, 0);

    const listed = store.listRoutingNotes({ statuses: ['active', 'disputed', 'retracted'] }).notes.filter((n) => n.key === ACTIVE_KEY);
    assert.equal(listed.length, 1, 'the row was never re-created');
    assert.equal(listed[0].verdict, 'vetoed', 'the store lists a removed measured rule as vetoed');
  });
});

// ── the LIVE DEMOTION of an active measured rule ─────────────────
// A worker rule's live units are its trailing `helper_outcomes` rows; a reviewer has no live read this job
// can reach, so it carries honest `unavailable` markers (never a proxy). A demotion is an ordinary state
// change, so its ONE move rides the same batched notice as every other measured move.

const WORKER_JOB = 'class=design';
const WORKER_KEY = `routing/measured/worker/${WORKER_JOB}/tools=probe`;

/** A synthetic WORKER study that folds to `active`: both arms accept every unit, challenger cheaper. */
function workerEvidence() {
  const study = { id: 'rs_000000000031', role: 'worker', incumbent_model: 'model-incumbent', incumbent_route: '' };
  const measurements = [['model-incumbent', 0.5], ['model-challenger', 0.09]].flatMap(([model, usd]) => (
    Array.from({ length: 12 }, (_, i) => ({
      id: `rm_${model}_${i}`, study_id: study.id, item_id: `wk-${i}`, job: WORKER_JOB, role: 'worker',
      model, route: '', condition_key: 'tools=probe', verdict: 'delivered', resolved: 1, findings_json: '[]', cost_usd: usd,
    }))
  ));
  return { ok: true, truncated: false, studies: [study], measurements, labels: [] };
}

/** A live-unit seam: records every call, answers `units` (newest first), each `{label, cost_usd}`. */
const liveUnitsOf = (units) => {
  const read = async (args) => { read.calls.push(args); return units; };
  read.calls = [];
  return read;
};
const accepted = (costUsd = null) => ({ label: 'accepted', cost_usd: costUsd });
const redone = () => ({ label: 'redone', cost_usd: null });
/** Run the job over the worker study with `units` (a seam or a unit array) as the live window. */
const workerRun = async (store, units, extra = {}) => ({ store, ...await run({
  store, rows: [], readMeasurements: () => workerEvidence(), measuredRouting: true,
  readLiveUnits: typeof units === 'function' ? units : liveUnitsOf(units), ...extra,
}) });
const countsOf = (store, key) => store.calls.writeMeasured.find((call) => call.key === key).counts;
const verdictOf = (store, key) => store.all().find((rule) => rule.key === key).verdict;

describe('the live demotion of an active measured rule', () => {
  it('2 redone in the last 5 demote — one move, reason quality; 1 redone stays active', async () => {
    const store = memoryStore();
    const live = liveUnitsOf([redone(), redone(), accepted(), accepted(), accepted()]);
    const notified = [];
    const { result } = await workerRun(store, live, { notifyEm: async (batch) => notified.push(batch) });
    // The read is scoped to the rule's own (role, job, model) — never a guess.
    assert.deepEqual(live.calls, [{ role: 'worker', job: WORKER_JOB, model: 'model-challenger', limit: job.LIVE_UNITS_LIMIT }]);
    assert.equal(result.measuredDemoted, 1, JSON.stringify(result));
    assert.equal(result.measuredMoves, 1, 'the demotion is ONE move');
    assert.equal(verdictOf(store, WORKER_KEY), 'demoted', 'the incumbent is restored (the launch rung uses active rules only)');
    const counts = countsOf(store, WORKER_KEY);
    assert.deepEqual({ q: counts.quality_demotion, r: counts.roi_demotion, reasons: counts.demotion.reasons, redone: counts.demotion.redone },
      { q: 'applied', r: 'none', reasons: ['quality'], redone: 2 });
    // …and it rides the ONE batched notice as an `insufficient -> demoted` move.
    assert.equal(notified.length, 1, 'ONE batched notice for the fold');
    assert.deepEqual({ kind: notified[0][0].kind, from: notified[0][0].from, to: notified[0][0].to },
      { kind: 'measured', from: 'insufficient', to: 'demoted' });

    const single = await workerRun(memoryStore(), [redone(), accepted(), accepted(), accepted(), accepted()]);
    assert.equal(single.result.measuredDemoted, 0, JSON.stringify(single.result));
    assert.equal(verdictOf(single.store, WORKER_KEY), 'active');
    assert.equal(countsOf(single.store, WORKER_KEY).demotion.redone, 1);
  });
  it('the last-5 costed mean vs the incumbent — five costed demote, four give no verdict', async () => {
    // The incumbent's measured mean is 0.5 (its own candidate `usd`); five costed units at 0.6 clear it.
    const five = await workerRun(memoryStore(), [accepted(0.6), accepted(0.6), accepted(0.6), accepted(0.6), accepted(0.6)]);
    assert.equal(five.result.measuredDemoted, 1, JSON.stringify(five.result));
    const c5 = countsOf(five.store, WORKER_KEY);
    assert.deepEqual({ q: c5.quality_demotion, r: c5.roi_demotion, reasons: c5.demotion.reasons, costed: c5.demotion.costed, inc: c5.demotion.incumbent_mean },
      { q: 'none', r: 'applied', reasons: ['roi'], costed: 5, inc: 0.5 });
    const four = await workerRun(memoryStore(), [accepted(0.9), accepted(0.9), accepted(0.9), accepted(0.9)]);
    assert.equal(four.result.measuredDemoted, 0, JSON.stringify(four.result));
    assert.equal(verdictOf(four.store, WORKER_KEY), 'active', 'four costed units are not enough for a verdict');
    assert.deepEqual({ r: countsOf(four.store, WORKER_KEY).roi_demotion, costed: countsOf(four.store, WORKER_KEY).demotion.costed }, { r: 'none', costed: 4 });
  });
  it('the honest unavailable markers are stored and no live read is invented', async () => {
    const store = memoryStore();
    const live = liveUnitsOf([redone(), redone()]);
    const { result } = await workerRun(store, live, { readMeasurements: () => activeEvidence() });
    assert.equal(live.calls.length, 0, 'no live reviewer-unit read exists — none is invented');
    assert.equal(result.measuredDemoted, 0, JSON.stringify(result));
    const counts = countsOf(store, ACTIVE_KEY);
    assert.deepEqual({ q: counts.quality_demotion, r: counts.roi_demotion, reasons: counts.demotion.reasons },
      { q: 'unavailable:escapes_7d', r: 'unavailable:no_live_units', reasons: [] });
  });
  it('a demoted rule stays demoted; a vetoed key is untouched; a fresh install is a no-op', async () => {
    const store = memoryStore();
    const first = await workerRun(store, [redone(), redone()]);
    assert.equal(first.result.measuredDemoted, 1, JSON.stringify(first.result));
    // A later fold with CLEAN live units but the SAME study must not reactivate it.
    const notified = [];
    const second = await workerRun(store, [accepted(), accepted()], { notifyEm: async (batch) => notified.push(batch) });
    assert.equal(second.result.measuredDemoted, 0, 'a held demotion is not re-counted');
    assert.deepEqual({ moves: second.result.measuredMoves, notices: notified.length }, { moves: 0, notices: 0 });
    assert.equal(verdictOf(store, WORKER_KEY), 'demoted', 'still demoted');

    const vetoed = memoryStore([{ id: 'kv1', key: WORKER_KEY, origin: 'measured', role: 'worker', job: WORKER_JOB, condition_key: 'tools=probe', verdict: 'vetoed', status: 'retracted', evidence: [] }]);
    const live = liveUnitsOf([redone(), redone()]);
    const v = await workerRun(vetoed, live);
    assert.equal(live.calls.length, 0, 'a vetoed key is not even read');
    assert.deepEqual({ vetoed: v.result.measuredVetoed, measured: v.result.measured, demoted: v.result.measuredDemoted, moves: v.result.measuredMoves },
      { vetoed: 1, measured: 0, demoted: 0, moves: 0 });
    assert.equal(vetoed.all().find((rule) => rule.key === WORKER_KEY).status, 'retracted', 'the veto stands');

    const freshLive = liveUnitsOf([redone(), redone()]);
    const f = await workerRun(memoryStore(), freshLive, { readMeasurements: () => ({ ok: true, truncated: false, studies: [], measurements: [], labels: [] }) });
    assert.deepEqual({ measured: f.result.measured, demoted: f.result.measuredDemoted, moves: f.result.measuredMoves, calls: freshLive.calls.length },
      { measured: 0, demoted: 0, moves: 0, calls: 0 });
    assert.equal(f.store.all().length, 0, 'nothing was written');
  });
});
