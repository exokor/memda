'use strict';

// The daily
// `claim-loop` run through the REAL store on an isolated brain fixture, with a fixture domain that
// lives entirely in this file. No port, no clock, no model: every domain step is a plain function
// over this file's own `state`, and the loop is driven through the seam its descriptor uses.
//
// Fixture ids, session ids and paths are made up (`fixture_claims`, `fixture-session`); nothing here
// reads a path, a name or an id specific to one install, and `process.env` is never mutated.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
const {
  CLAIM_LOOP_WRITER,
  registerClaimDomain,
  _resetClaimDomainsForTest,
  listClaimDomains,
  claimKey,
  claimSlot,
  createClaimNotes,
  wilsonLower,
} = require('../brain/agent-memory-claims');
const { ensureMemoryJudgmentsSchema } = require('../brain/mcp-usage-schema');
const loop = require('../memory/claim-loop');
const { registerBuiltInClaimDomains } = require('../memory/claim-domains');
const { registerMemoryJobs } = require('../memory/memory-jobs');

const DOMAIN = 'fixture_claims';
const ERROR_DOMAIN = 'fixture_claims_error';
const SURFACES = ['chat', 'email'];
const TONES = ['terse', 'warm'];
const SESSION = 'fixture-session';
const QUIET_LOG = { log() {}, warn() {}, error() {} };

const notes = createClaimNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });

let testDir = null;
let state = null;
let kvMap = null;
let kv = null;
let kvWrites = null;

function setState(next = {}) {
  state = {
    fingerprint: 'fixture-fp-1',
    reprove: [],
    proposals: [],
    subjectVersion: () => 'fixture-v1',
    withoutConflicts: false,
    ...next,
  };
}

function loadKv() {
  kvMap = new Map();
  kvWrites = [];
  kv = {
    get: (key) => (kvMap.has(key) ? kvMap.get(key) : null),
    set: (key, value) => { kvWrites.push(key); kvMap.set(key, value); },
  };
}

// ── the fixture domain ───────────────────────────────────────────────────────────────────────────
function fixtureDomain(name = DOMAIN) {
  const def = {
    name,
    facets: ['surface', 'tone'],
    facetValue: (facet, value) => {
      if (facet === 'surface') return SURFACES.includes(value);
      if (facet === 'tone') return TONES.includes(value);
      return false;
    },
    checkpoint: async () => ({ fingerprint: state.fingerprint }),
    reprove: async () => state.reprove,
    render: (note) => `Aim for ${note.basis.measures[0].value} words.`,
    propose: async () => state.proposals,
    conflicts: (a, b) => {
      const left = a && a.payload;
      const right = b && b.payload;
      if (!left || !right) return false;
      return left.follow !== right.follow;
    },
  };
  if (state.subjectVersion) def.subjectVersion = (claimNote) => state.subjectVersion(claimNote);
  if (state.withoutConflicts) delete def.conflicts;
  return def;
}

function registerFixture(overrides = {}) {
  _resetClaimDomainsForTest();
  const def = fixtureDomain();
  Object.assign(def, overrides);
  if (overrides.withoutConflicts) delete def.conflicts;
  return registerClaimDomain(def);
}

// ── basis / proposal builders ────────────────────────────────────────────────────────────────────
function measureBasis({ episodes = 12, sessions = 4, value = 9, n = 12 } = {}) {
  return {
    kind: 'measure',
    population: { episodes, sessions },
    measures: [{ name: 'median_words_per_reply', value, n }],
    method: 'fixture_token_count',
    computed_at: '2026-11-18T00:00:00.000Z',
  };
}

function supportBasis({ support = {}, post = {}, promotedAt = '2026-11-19T00:00:00.000Z' } = {}) {
  return {
    kind: 'support',
    support: {
      for: 8, against: 2, episodes: 12, sessions: 4, ...support,
    },
    post: { for: 1, against: 0, since: promotedAt, ...post },
    evidence: [{ store: 'fixture-claims', id: 'fixture-note-1' }],
    model: 'fixture-model',
    promoted_at: promotedAt,
    computed_at: '2026-11-19T06:00:00.000Z',
  };
}

function measuredProposal(overrides = {}) {
  return {
    appliesWhen: { surface: 'chat', tone: 'terse' },
    origin: 'measured',
    summary: 'Aim for 9 words a reply.',
    payload: { follow: 'short' },
    basis: measureBasis(),
    ...overrides,
  };
}

function inducedProposal(overrides = {}) {
  return {
    appliesWhen: { surface: 'chat', tone: 'warm' },
    origin: 'induced',
    summary: 'Keep the opening line short when the caller asks for depth.',
    payload: { follow: 'short' },
    basis: supportBasis(),
    ...overrides,
  };
}

// ── the real door: one stated claim, owner evidence ──────────────────────────────────────────────
// A stated claim is proved by the write-fidelity door: the user's stated sentence (the note's `body`) is the
// assertion, the authorizing reference's `quote` must equal it, and the note's `summary` must be a
// LITERAL subspan of it. So the fixture uses ONE sentence for content, body and summary.
async function writeStatedClaim({ statement, applies_when = { surface: 'chat', tone: 'terse' } }) {
  const memory = brain.insertMemory({
    source: 'memda-chat', memory_type: 'user_message', content: statement, timestamp: '2026-05-01T10:00:00.000Z',
  });
  const row = brain.getMemory(memory.id);
  const evidence = [{
    source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: statement,
  }];
  const note = {
    key: claimKey({
      domain: DOMAIN,
      appliesWhen: applies_when,
      origin: 'stated',
      slot: claimSlot({ origin: 'stated', body: statement }),
    }),
    type: 'claim',
    summary: statement,
    body: statement,
    domain: DOMAIN,
    applies_when,
    origin: 'stated',
    payload: { follow: 'short' },
    basis: null,
  };
  return brainWrite('commitAgentMemory', {
    action: 'remember',
    note,
    evidence,
    context: {
      session_id: SESSION, writer: 'owner', allow_global: false, native_memory: null,
    },
  });
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────
function run(options = {}) {
  return loop.runClaimLoop({
    log: QUIET_LOG,
    deps: {
      brain,
      kv,
      now: () => options.now || '2026-11-20T00:00:00.000Z',
      ...options.deps,
    },
  });
}

function knowledgeFingerprint() {
  return brain.getDb().prepare('SELECT id, status, superseded_by, metadata_json FROM knowledge ORDER BY id').all()
    .map((row) => `${row.id}|${row.status}|${row.superseded_by}|${row.metadata_json}`).join('\n');
}

function domainClaims(domain = DOMAIN, statuses = null) {
  const listed = notes.listClaimNotes(statuses ? { domain, statuses } : { domain });
  return listed.ok ? listed.notes : [];
}

function agentMemoryOf(id) {
  return JSON.parse(brain.getKnowledge(id).metadata_json).agent_memory;
}

function pendingClaimQuestions() {
  return brain.getDb().prepare("SELECT * FROM pending_questions WHERE question_type = 'claim_review'").all();
}

// ── fixtures: the judge ledger and a non-claim knowledge row it can score ───────────────────
/** One knowledge row carrying an `agent_memory` overlay, for the utility pass to find. */
function seedUtilityNote(id, { origin = null, type = null, confidence = 0.5, extraction = 'agent-memory' } = {}) {
  const overlay = origin === null && type === null ? null : { type, origin, scope_verified: true };
  brain.getDb().prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status,
     extraction_method, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, 'fixture', `subject-${id}`, 'predicate', `object-${id}`, confidence,
      '2026-11-01T00:00:00.000Z', '2026-11-15T00:00:00.000Z', 'active', extraction,
      overlay ? JSON.stringify({ agent_memory: overlay }) : null);
}

/**
 * `count` model judgments for one note, the first `relevant` of them `relevant`, all inside the
 * window. The default stamp is one day AFTER the note row's own `first_seen`, read back from the
 * fixture brain, so a claim the loop writes during the run is scored by them — a judgment older than
 * the row's `first_seen` must not count. The store stamps a claim's `first_seen` from the wall
 * clock, so a fixed calendar date here can fall behind the row's own first_seen the moment real time
 * passes it.
 */
function judgmentStampAfterFirstSeen(noteId) {
  const row = brain.getDb().prepare('SELECT first_seen FROM knowledge WHERE id = ?').get(noteId);
  const firstSeen = row ? Date.parse(row.first_seen) : NaN;
  assert.ok(Number.isFinite(firstSeen), `fixture note ${noteId} carries a parseable first_seen`);
  return firstSeen + 24 * 60 * 60 * 1000;
}

function seedJudgments(noteId, { relevant, count, at = judgmentStampAfterFirstSeen(noteId) }) {
  for (let i = 0; i < count; i += 1) {
    brain.getDb().prepare(`INSERT INTO memory_judgments
      (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(`fixture-receipt-${i}`, noteId, 'model', i < relevant ? 'relevant' : 'irrelevant', 'inject', 1,
        'fixture-session', 'fixture-prompt', at, new Date(at).toISOString());
  }
}

describe('the daily claim-loop', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-claim-loop-'));
    cloneDb(testDir);
    ensureMemoryJudgmentsSchema(brain.getDb());
  });

  after(() => {
    _resetClaimDomainsForTest();
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    _resetClaimDomainsForTest();
    brain.getDb().prepare('DELETE FROM knowledge').run();
    brain.getDb().prepare('DELETE FROM memory_judgments').run();
    brain.getDb().prepare('DELETE FROM pending_questions').run();
    brain.getDb().prepare("DELETE FROM memories WHERE source = 'memda-chat'").run();
    setState();
    loadKv();
  });

  it('no registered domain ⇒ {domains: []}, no write', async () => {
    const before = knowledgeFingerprint();
    const result = await run();
    assert.deepEqual(result, { domains: [] });
    assert.deepEqual(kvWrites, [], 'no kv write');
    assert.equal(knowledgeFingerprint(), before, 'no knowledge row changed');
    assert.deepEqual(pendingClaimQuestions(), []);
  });

  // ── The loop runs CLAIM domains only ───────────────────────────────────────────
  it('an install holding only the built-in writing domain runs nothing and writes nothing', async () => {
    assert.deepEqual(registerBuiltInClaimDomains(), ['writing']);
    assert.deepEqual(listClaimDomains().map((def) => def.name), ['writing']);
    const before = knowledgeFingerprint();
    const result = await run();
    assert.deepEqual(result, { domains: [] }, 'no outcome entry for a domain the loop does not run');
    assert.deepEqual(kvWrites, [], 'no kv write');
    assert.equal(knowledgeFingerprint(), before, 'no knowledge row changed');
    assert.deepEqual(pendingClaimQuestions(), []);
  });

  it('with a claim domain registered beside it, only the claim domain runs', async () => {
    registerFixture();
    registerBuiltInClaimDomains();
    assert.deepEqual(listClaimDomains().map((def) => def.name), [DOMAIN, 'writing']);
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });

    const result = await run();
    assert.deepEqual(result.domains.map((domain) => domain.name), [DOMAIN], 'the writing domain is skipped');
    assert.equal(result.domains[0].ops.add, 1);
    assert.equal(domainClaims(DOMAIN, ['active']).length, 1);
  });

  it('run 1 adds the measured claim; an unchanged run 2 is input_unchanged with no write', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });

    const first = await run();
    assert.equal(first.domains.length, 1);
    assert.equal(first.domains[0].outcome, 'ran');
    assert.equal(first.domains[0].ops.add, 1);
    assert.equal(domainClaims(DOMAIN, ['active']).length, 1);

    const afterFirst = knowledgeFingerprint();
    kvWrites.length = 0;

    const second = await run();
    assert.equal(second.domains[0].outcome, 'input_unchanged');
    assert.equal(second.domains[0].model_calls, 0);
    assert.deepEqual(kvWrites, [], 'an unchanged input writes nothing');
    assert.equal(knowledgeFingerprint(), afterFirst, 'no knowledge row changed');
  });

  // The store's content patch is revision-preserving history: `correct` supersedes the row it read and
  // inserts the successor, so the claim's identity that survives is its KEY (one active row, same key),
  // and the row it replaced is kept as `superseded`/`superseded_by`. The loop writes through that door,
  // so this is what "the same claim is updated, not duplicated" means here.
  it('a changed measure updates the same claim (same key) with the new basis and rendered summary', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });
    await run();
    const [row] = domainClaims(DOMAIN, ['active']);
    assert.ok(row, 'the measured claim was added');

    setState({
      fingerprint: 'fixture-fp-2',
      proposals: [],
      reprove: [{ id: row.id, verdict: 'changed', basis: measureBasis({ value: 11 }) }],
    });
    await run();

    const after = domainClaims(DOMAIN, ['active']);
    assert.equal(after.length, 1, 'the count of active rows is unchanged — no duplicate claim');
    assert.equal(after[0].key, row.key, 'the same key');
    assert.equal(after[0].basis.measures[0].value, 11, 'the new basis');
    assert.equal(after[0].summary, 'Aim for 11 words.', 'the new rendered summary');
    const replaced = brain.getKnowledge(row.id);
    assert.equal(replaced.status, 'superseded', 'the row it replaced is kept as history');
    assert.equal(replaced.superseded_by, after[0].id, 'the superseded row points at the live one');
  });

  it('a population below the floor disputes the claim; a recovering one restores it', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });
    await run();
    const [row] = domainClaims(DOMAIN, ['active']);

    setState({ fingerprint: 'fixture-fp-2', proposals: [], reprove: [{ id: row.id, verdict: 'failed' }] });
    await run();
    assert.equal(brain.getKnowledge(row.id).status, 'disputed', 'in place: same row, disputed');

    setState({
      fingerprint: 'fixture-fp-3',
      proposals: [],
      reprove: [{ id: row.id, verdict: 'changed', basis: measureBasis({ value: 10 }) }],
    });
    await run();
    const [restored] = domainClaims(DOMAIN, ['active']);
    assert.ok(restored, 'the claim is active again');
    assert.equal(restored.key, row.key, 'under the same key');
    assert.equal(restored.basis.measures[0].value, 10, 'with the number the new basis holds');
    assert.equal(restored.summary, 'Aim for 10 words.');
  });

  it('an induced proposal at the floors goes live; below them it waits in kv, then promotes without a new proposal', async () => {
    registerFixture();
    const thin = inducedProposal({
      appliesWhen: { surface: 'email', tone: 'warm' },
      summary: 'Keep the closing line short when the caller asks for depth.',
      basis: supportBasis({ support: { for: 1, against: 0, episodes: 12, sessions: 4 } }),
    });
    setState({ fingerprint: 'fixture-fp-1', proposals: [inducedProposal()] });
    await run();
    const live = domainClaims(DOMAIN, ['active']).find((claim) => claim.origin === 'induced');
    assert.ok(live, 'the induced claim went live');
    assert.equal(typeof live.basis.promoted_at, 'string');

    // A second situation below the floors is parked in kv and writes no row.
    setState({ fingerprint: 'fixture-fp-2', proposals: [thin] });
    const thinKey = claimKey({
      domain: DOMAIN, appliesWhen: thin.appliesWhen, origin: 'induced',
      slot: claimSlot({ origin: 'induced', summary: thin.summary }),
    });
    const parked = await run();
    assert.equal(domainClaims(DOMAIN, ['active']).filter((claim) => claim.key === thinKey).length, 0, 'no knowledge row');
    const stored = kvMap.get(loop.CANDIDATES_PREFIX + DOMAIN);
    assert.equal(Array.isArray(stored), true);
    assert.equal(stored.some((candidate) => candidate.key === thinKey), true, 'parked in the candidates kv');
    assert.equal(parked.domains[0].candidates, stored.length);

    // Later episodes lift it over the floors: the SAME key re-supplied passes and goes live.
    setState({ fingerprint: 'fixture-fp-3', proposals: [{ ...thin, basis: supportBasis({ support: { for: 9, against: 1, episodes: 12, sessions: 4 } }) }] });
    await run();
    const promoted = domainClaims(DOMAIN, ['active']).filter((claim) => claim.key === thinKey);
    assert.equal(promoted.length, 1, 'promoted without a second proposal for a new statement');
    assert.equal(kvMap.get(loop.CANDIDATES_PREFIX + DOMAIN).some((candidate) => candidate.key === thinKey), false);
  });

  it('a stated claim keeps every field but `standing` across runs', async () => {
    registerFixture();
    const written = await writeStatedClaim({ statement: 'Prefer plain words in every reply.' });
    assert.equal(written.ok, true, JSON.stringify(written));
    const before = agentMemoryOf(written.id);

    setState({
      fingerprint: 'fixture-fp-1',
      proposals: [],
      reprove: [{ id: written.id, tally: { for: 3, against: 0, since: '2026-05-01T00:00:00.000Z' } }],
    });
    await run();
    setState({
      fingerprint: 'fixture-fp-2',
      proposals: [],
      reprove: [{ id: written.id, tally: { for: 4, against: 0, since: '2026-05-01T00:00:00.000Z' } }],
    });
    await run();

    const after = agentMemoryOf(written.id);
    assert.equal(after.summary, before.summary);
    assert.equal(after.body, before.body);
    assert.equal(after.key, before.key);
    assert.deepEqual(after.applies_when, before.applies_when);
    assert.deepEqual(after.payload, before.payload);
    assert.equal(brain.getKnowledge(written.id).status, 'active');
    assert.equal(after.standing.state, 'supported');
  });

  it('the descriptor pins name, placement, interval, start delay and pool', () => {
    const descriptor = loop.claimLoopJobDescriptor({ runIfHome: (name, fn) => fn() });
    assert.equal(descriptor.name, 'claim-loop');
    assert.equal(descriptor.placement, 'home');
    assert.equal(descriptor.networkClass, 'llm');
    assert.equal(descriptor.intervalMs, 24 * 60 * 60 * 1000);
    assert.equal(descriptor.startDelayMs, 45 * 60 * 1000);
    assert.equal(descriptor.pool, 'llm_background');
    assert.equal(descriptor.lane, 2);
    assert.equal(descriptor.priority, 8);
    assert.equal(descriptor.restartCatchupPolicy, 'defer');
    // The descriptor runs through the caller's placement gate, exactly once.
    const seen = [];
    const gated = loop.claimLoopJobDescriptor({
      runIfHome: (name, fn) => { seen.push(name); return fn(); },
      deps: { runClaimLoop: async () => ({ domains: [] }) },
    });
    return gated.run().then((result) => {
      assert.deepEqual(result, { domains: [] });
      assert.deepEqual(seen, ['claim-loop']);
    });
  });

  it('MEMDA_CLAIM_LOOP=0 registers no job; unset registers it', () => {
    const registered = [];
    const scheduler = { register: (descriptor) => { registered.push(descriptor && descriptor.name); } };
    const deps = {
      scheduler,
      runIfHome: (name, fn) => fn(),
      config: { intervals: {} },
      telemetry: { track() {}, trackError() {} },
      brain,
    };

    registerMemoryJobs({ ...deps, env: { MEMDA_CLAIM_LOOP: '0' } });
    assert.equal(registered.includes('claim-loop'), false, 'the flag off registers no job');

    registered.length = 0;
    registerMemoryJobs({ ...deps, env: {} });
    assert.equal(registered.includes('claim-loop'), true, 'the flag unset registers the job');
  });

  it('post-promotion support demotes an induced claim, and its recovery restores it', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [inducedProposal()] });
    await run();
    const [row] = domainClaims(DOMAIN, ['active']).filter((claim) => claim.origin === 'induced');
    assert.ok(row);

    // 1 for, 2 against ⇒ disputed.
    setState({
      fingerprint: 'fixture-fp-2',
      proposals: [],
      reprove: [{ id: row.id, basis: supportBasis({ post: { for: 1, against: 2 } }) }],
    });
    await run();
    assert.equal(brain.getKnowledge(row.id).status, 'disputed');

    // 2 for, 2 against ⇒ stays active (restored first at 2/2 from disputed).
    setState({
      fingerprint: 'fixture-fp-3',
      proposals: [],
      reprove: [{ id: row.id, basis: supportBasis({ post: { for: 2, against: 2 } }) }],
    });
    await run();
    assert.equal(brain.getKnowledge(row.id).status, 'active', 'recovered within the floors');

    // 0 for, 1 against ⇒ stays active.
    setState({
      fingerprint: 'fixture-fp-4',
      proposals: [],
      reprove: [{ id: row.id, basis: supportBasis({ post: { for: 0, against: 1 } }) }],
    });
    await run();
    assert.equal(brain.getKnowledge(row.id).status, 'active');
  });

  it('2 against and more than for disputes an active induced claim', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [inducedProposal()] });
    await run();
    const [row] = domainClaims(DOMAIN, ['active']).filter((claim) => claim.origin === 'induced');

    setState({
      fingerprint: 'fixture-fp-2',
      proposals: [],
      reprove: [{ id: row.id, basis: supportBasis({ post: { for: 1, against: 2 } }) }],
    });
    await run();
    assert.equal(brain.getKnowledge(row.id).status, 'disputed');
  });

  it('a proposal that conflicts with an active stated claim writes no row and becomes its challenger', async () => {
    registerFixture();
    const written = await writeStatedClaim({
      statement: 'Prefer plain words in every reply.', applies_when: { surface: 'chat', tone: 'terse' },
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    setState({
      fingerprint: 'fixture-fp-1',
      proposals: [inducedProposal({
        summary: 'Keep the opening line short when the caller asks for breadth.',
        payload: { follow: 'long' },
      })],
    });
    const result = await run();
    assert.equal(result.domains[0].ops.add, 0, 'no row for a conflicting proposal');
    assert.equal(domainClaims(DOMAIN, ['active']).length, 1, 'only the owner claim is active');

    const standing = agentMemoryOf(written.id).standing;
    assert.ok(standing && standing.challenger, 'the stated claim carries a challenger');
    assert.equal(standing.challenger.summary, 'Keep the opening line short when the caller asks for breadth.');
    assert.deepEqual(standing.challenger.payload, { follow: 'long' });
    assert.deepEqual(standing.challenger.support, { for: 8, against: 2 });
  });

  it('a proposal that restates an active stated claim writes no second row', async () => {
    registerFixture({ withoutConflicts: true });
    const written = await writeStatedClaim({
      statement: 'Prefer plain words in every reply.', applies_when: { surface: 'chat', tone: 'terse' },
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    setState({
      fingerprint: 'fixture-fp-1',
      proposals: [{
        appliesWhen: { surface: 'chat', tone: 'terse' },
        origin: 'measured',
        summary: 'Prefer   plain words in every reply.', // normalises equal to the stated claim's summary
        payload: { follow: 'short' },
        basis: measureBasis(),
      }],
    });
    const result = await run();
    assert.equal(result.domains[0].ops.merge, 1, 'merged into the stated claim');
    assert.equal(result.domains[0].ops.add, 0, 'no new row');
    assert.equal(
      domainClaims(DOMAIN, ['active']).filter((claim) => claim.origin !== 'stated').length, 0,
      'no second active claim for the situation',
    );
  });

  it('a changed subject version disputes an induced claim and returns it to the candidates', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [inducedProposal()], subjectVersion: () => 'fixture-v1' });
    await run();
    const [row] = domainClaims(DOMAIN, ['active']).filter((claim) => claim.origin === 'induced');
    assert.ok(row);
    assert.equal(kvMap.get(loop.SUBJECT_PREFIX + DOMAIN)[row.id], 'fixture-v1');

    setState({ fingerprint: 'fixture-fp-2', proposals: [], subjectVersion: () => 'fixture-v2' });
    await run();
    assert.equal(brain.getKnowledge(row.id).status, 'disputed', 'it left the active set');
    const parked = kvMap.get(loop.CANDIDATES_PREFIX + DOMAIN);
    const entry = parked.find((candidate) => candidate.key === row.key);
    assert.ok(entry, 'it reappears in the candidates kv');
    assert.deepEqual(entry.proposal.basis.support, {
      for: 0, against: 0, episodes: 0, sessions: 0,
    }, 'with zero support');
  });

  it('2 against/1 for and 2 for/8 against both leave a stated claim active and contested', async () => {
    registerFixture();
    const written = await writeStatedClaim({ statement: 'Prefer plain words in every reply.' });
    assert.equal(written.ok, true, JSON.stringify(written));

    setState({
      fingerprint: 'fixture-fp-1',
      proposals: [],
      reprove: [{ id: written.id, tally: { for: 1, against: 2, since: '2026-05-01T00:00:00.000Z' } }],
    });
    await run();
    assert.equal(brain.getKnowledge(written.id).status, 'active');
    assert.equal(agentMemoryOf(written.id).standing.state, 'contested');

    setState({
      fingerprint: 'fixture-fp-2',
      proposals: [],
      reprove: [{ id: written.id, tally: { for: 2, against: 8, since: '2026-05-01T00:00:00.000Z' } }],
    });
    await run();
    assert.equal(brain.getKnowledge(written.id).status, 'active');
    assert.equal(agentMemoryOf(written.id).standing.state, 'contested');
  });

  it('1 for/9 against quarantines with exactly one question across two runs, content unchanged', async () => {
    registerFixture();
    const written = await writeStatedClaim({ statement: 'Prefer plain words in every reply.' });
    assert.equal(written.ok, true, JSON.stringify(written));
    const before = agentMemoryOf(written.id);

    const quarantineTally = { for: 1, against: 9, since: '2026-05-01T00:00:00.000Z' };
    for (const fingerprint of ['fixture-fp-1', 'fixture-fp-2']) {
      setState({ fingerprint, proposals: [], reprove: [{ id: written.id, tally: quarantineTally }] });
      await run();
    }

    const after = agentMemoryOf(written.id);
    assert.equal(brain.getKnowledge(written.id).status, 'disputed');
    assert.equal(after.standing.state, 'quarantined');
    assert.equal(after.standing.reason, 'facts');
    assert.equal(typeof after.standing.question_id, 'string');
    assert.equal(after.summary, before.summary);
    assert.equal(after.body, before.body);
    assert.equal(after.key, before.key);
    assert.deepEqual(after.applies_when, before.applies_when);
    assert.deepEqual(after.payload, before.payload);

    const questions = pendingClaimQuestions();
    assert.equal(questions.length, 1, 'exactly one pending claim_review question');
    assert.equal(questions[0].priority, 'high');
  });

  it('a stated claim whose subject version is null quarantines with reason subject_gone', async () => {
    registerFixture();
    const written = await writeStatedClaim({ statement: 'Prefer plain words in every reply.' });
    assert.equal(written.ok, true, JSON.stringify(written));

    setState({
      fingerprint: 'fixture-fp-1',
      proposals: [],
      reprove: [{ id: written.id, tally: { for: 0, against: 0, since: '2026-05-01T00:00:00.000Z' } }],
      subjectVersion: () => null,
    });
    await run();

    const after = agentMemoryOf(written.id);
    assert.equal(brain.getKnowledge(written.id).status, 'disputed');
    assert.equal(after.standing.state, 'quarantined');
    assert.equal(after.standing.reason, 'subject_gone');
    assert.equal(pendingClaimQuestions().length, 1);
  });

  it('a quarantine STICKS until the owner acts — a milder later tally never lifts it', async () => {
    registerFixture();
    const written = await writeStatedClaim({ statement: 'Prefer plain words in every reply.' });
    assert.equal(written.ok, true, JSON.stringify(written));

    setState({
      fingerprint: 'fixture-fp-1',
      proposals: [],
      reprove: [{ id: written.id, tally: { for: 1, against: 9, since: '2026-05-01T00:00:00.000Z' } }],
    });
    await run();

    const quarantined = agentMemoryOf(written.id);
    assert.equal(brain.getKnowledge(written.id).status, 'disputed');
    assert.equal(quarantined.standing.state, 'quarantined');
    const questionId = quarantined.standing.question_id;
    assert.equal(typeof questionId, 'string');
    assert.equal(pendingClaimQuestions().length, 1, 'run 1 opens exactly one claim_review question');

    // 6 for / 4 against is 10 decided with a 0.4 against rate — wilsonLower stays well under 0.5, so
    // this tally no longer clears the significant-facts test. The quarantine must NOT lift on its own:
    // only the owner tool (confirm/keep/revise/retire, a later package) may clear it.
    setState({
      fingerprint: 'fixture-fp-2',
      proposals: [],
      reprove: [{ id: written.id, tally: { for: 6, against: 4, since: '2026-06-01T00:00:00.000Z' } }],
    });
    await run();

    const after = agentMemoryOf(written.id);
    assert.equal(brain.getKnowledge(written.id).status, 'disputed', 'the loop never changes status on its own');
    assert.equal(after.standing.state, 'quarantined', 'the quarantine is sticky');
    assert.equal(after.standing.reason, 'facts');
    assert.equal(after.standing.question_id, questionId, 'the same open question, never a second one');
    assert.equal(after.standing.for, 6, 'the tally is refreshed even while quarantined');
    assert.equal(after.standing.against, 4);
    assert.equal(after.summary, quarantined.summary, 'the owner\'s sentence is never rewritten');
    assert.equal(after.body, quarantined.body);

    const questions = pendingClaimQuestions();
    assert.equal(questions.length, 1, 'still exactly one claim_review row across both runs');
    assert.equal(questions[0].id, questionId);
  });

  it('a stated claim with no reprove entry is not written at all', async () => {
    registerFixture();
    const written = await writeStatedClaim({ statement: 'Prefer plain words in every reply.' });
    assert.equal(written.ok, true, JSON.stringify(written));
    const before = brain.getKnowledge(written.id).metadata_json;

    setState({ fingerprint: 'fixture-fp-1', proposals: [], reprove: [] });
    await run();

    assert.equal(brain.getKnowledge(written.id).metadata_json, before, 'the stated row is untouched');
    assert.equal(brain.getKnowledge(written.id).status, 'active');
  });

  it('a domain whose step throws yields error for that domain only', async () => {
    _resetClaimDomainsForTest();
    const boom = fixtureDomain(ERROR_DOMAIN);
    boom.checkpoint = async () => { throw new Error('fixture checkpoint failed'); };
    registerClaimDomain(boom);
    registerClaimDomain(fixtureDomain());
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });
    assert.deepEqual(listClaimDomains().map((def) => def.name), [ERROR_DOMAIN, DOMAIN]);

    const result = await run();
    const byName = new Map(result.domains.map((domain) => [domain.name, domain]));
    assert.equal(byName.get(ERROR_DOMAIN).outcome, 'error');
    assert.equal(byName.get(DOMAIN).outcome, 'ran');
    assert.equal(byName.get(DOMAIN).ops.add, 1, 'the second domain still ran');
  });

  // ── the run record ─────────────────────────────────────────────────────────────────────────────
  it('records kv claim-loop:last_run with counts only', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });
    await run();

    const record = kvMap.get(loop.LAST_RUN_KEY);
    assert.equal(record.at, '2026-11-20T00:00:00.000Z');
    assert.equal(record.domains.length, 1);
    assert.equal(record.domains[0].name, DOMAIN);
    assert.equal(record.domains[0].outcome, 'ran');
    assert.equal(typeof record.domains[0].ops.add, 'number');
    assert.equal(typeof record.domains[0].model_calls, 'number');
    assert.equal(typeof record.domains[0].candidates, 'number');
    assert.equal(JSON.stringify(record).includes('Aim for'), false, 'no claim text in the record');
  });

  it('the utility pass withdraws an induced claim and no later passing reprove restores it', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [inducedProposal()] });
    await run();
    const [row] = domainClaims(DOMAIN, ['active']).filter((claim) => claim.origin === 'induced');
    assert.ok(row, 'the induced claim went live');

    // 10 decided, 1 relevant ⇒ upper 0.404 < RETIRE_UPPER_BOUND: the utility pass withdraws it.
    seedJudgments(row.id, { relevant: 1, count: 10 });
    setState({ fingerprint: 'fixture-fp-2', proposals: [], reprove: [] });
    const withdrawn = await run();
    assert.equal(brain.getKnowledge(row.id).status, 'disputed');
    assert.equal(agentMemoryOf(row.id).standing.state, 'unhelpful');
    assert.equal(withdrawn.utility.demoted, 1);

    // 2 for / 2 against clears this domain's floors — without the anti-flap rule this restores the
    // claim. A withdrawal by the judge ledger must survive it.
    setState({
      fingerprint: 'fixture-fp-3',
      proposals: [],
      reprove: [{ id: row.id, basis: supportBasis({ post: { for: 2, against: 2 } }) }],
    });
    const next = await run();
    assert.equal(brain.getKnowledge(row.id).status, 'disputed', 'a passing reprove never lifts a withdrawal');
    assert.equal(agentMemoryOf(row.id).standing.state, 'unhelpful');
    assert.equal(next.domains[0].ops.restore, 0);
  });

  it('the run carries the utility counts, and a throwing utility pass never breaks a domain', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });
    const result = await run();
    assert.deepEqual(result.utility, { rescored: 0, demoted: 0, proposals: 0 });
    assert.deepEqual(kvMap.get(loop.LAST_RUN_KEY).utility, result.utility, 'recorded in claim-loop:last_run');
    assert.equal(result.domains[0].ops.add, 1);

    // A run WITH a judged row: the counts reach both the return value and the record.
    seedUtilityNote('fixture-utility-note', { origin: 'measured', type: 'claim' });
    seedJudgments('fixture-utility-note', { relevant: 8, count: 10 });
    setState({ fingerprint: 'fixture-fp-2', proposals: [] });
    const scored = await run();
    assert.deepEqual(scored.utility, { rescored: 1, demoted: 0, proposals: 0 });
    assert.equal(brain.getKnowledge('fixture-utility-note').confidence, Math.min(wilsonLower(8, 10), 0.7));
    assert.deepEqual(kvMap.get(loop.LAST_RUN_KEY).utility, scored.utility);

    // A throwing pass is REPORTED and leaves every domain's outcome intact.
    setState({ fingerprint: 'fixture-fp-3', proposals: [] });
    const broken = await run({
      deps: { applyUtility: async () => { throw new Error('fixture utility failure'); } },
    });
    assert.equal(broken.domains[0].outcome, 'ran', 'the domain outcome is intact');
    assert.deepEqual(broken.utility, { rescored: 0, demoted: 0, proposals: 0 });
  });

  // ── the writer pin ─────────────────────────────────────────────────────────────────────────────
  it('writes learned claims as the loop writer', async () => {
    registerFixture();
    setState({ fingerprint: 'fixture-fp-1', proposals: [measuredProposal()] });
    await run();
    const [row] = domainClaims(DOMAIN, ['active']);
    assert.equal(row.origin, 'measured');
    assert.equal(CLAIM_LOOP_WRITER, 'claim-loop');
  });
});
