'use strict';

// The `memda_claim_state` core MCP tool through the REAL dispatch —
// mcp-server#executeTool -> memory/writing-pack.js#execute -> memory/claim-state-tool.js — over a REAL
// temp brain, with a fixture claim domain registered in the same process.
//
// It opens a real brain, so it lives in tests-integration/. The fixture owns its own temp data dir
// (never the live one), opens no port and starts no service. Every memda module is required INSIDE
// before(), after the env points at that dir: brain.js binds its data dir at load.
//
// The fixture domain is OURS, registered for this file only (`registerClaimDomain` +
// `_resetClaimDomainsForTest` in after): this module ships no built-in domain, so no test may depend on
// one. Its vocabulary is fixture-only and its ids are made up.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { createOwnerVoiceFixture } = require('./helpers/owner-voice-fixture');

// One fixture per test FILE: node:test hooks bind to the file that registers them.
const fixture = createOwnerVoiceFixture();

const SESSION = 'ctm-claim-state';
// A second session, to prove `set` proves the CALLER's own retained prompt, never "some prompt on the
// brain" (the same boundary the stated writing rule uses).
const OTHER_SESSION = 'ctm-claim-state-other';

const DOMAIN = 'fixture_claim_state';
const SURFACES = ['chat', 'email'];
const TONES = ['terse', 'warm'];
const QUIET_LOG = { log() {}, warn() {}, error() {} };

// A synthetic paragraph standing in for a retained prompt: ONE complete paragraph, so the stored `body`
// IS the stated text and `/stated/<sha12(text)>` holds literally.
const CLAIM_TEXT = 'Keep the example list short and the summary first.';
const PROMPT = `A note about my draft.\n\n${CLAIM_TEXT}\n\nKeep that in mind.`;
// The second stated claim, used where two stated claims must coexist.
const CLAIM_TEXT_TWO = 'Put one example before each rule.';
const PROMPT_TWO = `One more note.\n\n${CLAIM_TEXT_TWO}\n\nPlease hold it.`;
// Words no retained prompt of this file carries: they can only ever be a request, never a proved claim.
const UNPROVED_TEXT = 'Never open a reply with the word just';

const REMOVED_KEY = `claim-loop:removed:${DOMAIN}`;

let notes = null;
let loop = null;

// The fixture domain's own knob panel: a test sets what `checkpoint` / `reprove` / `propose` return.
// Everything else about the domain is fixed, so only the step under test moves.
const state = {
  fingerprint: 'fixture-fp-1',
  reprove: [],
  proposals: [],
  // Turn the domain's own evidence window on — `reprove` then drops an entry dated before the
  // claim's OWN `confirmed_at`, the anchor a `confirm` moves (see `windowedReprove`).
  window: false,
};

function call(args, context = { ctmSessionId: SESSION }) {
  return fixture.mcpServer.executeTool('memda_claim_state', args, context);
}

function sha12(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 12);
}

function agentMemoryOf(id) {
  return JSON.parse(fixture.brain.getKnowledge(id).metadata_json).agent_memory;
}

/** Every stored claim row, in insert order. */
function claimRows() {
  return fixture.brain.getDb().prepare(
    "SELECT id, status, superseded_by, metadata_json FROM knowledge"
    + " WHERE extraction_method = 'agent-memory'"
    + " AND json_extract(metadata_json,'$.agent_memory.type') = 'claim'"
    + ' ORDER BY rowid',
  ).all();
}

function rowById(id) {
  return claimRows().find((row) => row.id === id) || null;
}

/** The loop's own removal document, read the way the loop reads it. */
function removedList() {
  const raw = fixture.brain.getKv(REMOVED_KEY);
  if (raw === null || raw === undefined || raw === '') return [];
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

/** A clean store per test: the fixture re-clones its own temp brain. */
function resetBrain() {
  fixture.freshBrainDb();
  state.fingerprint = 'fixture-fp-1';
  state.reprove = [];
  state.proposals = [];
  state.window = false;
}

// The fixture mints a proved owner prompt through the real custody chain; production ALSO marks the
// rows its own subscriber ingested as CTM-origin, which is the predicate the provenance registrar
// routes on. Without the mark the store refuses every write over the projection (`provenance_failed`),
// so the mark is part of the fixture, not part of what these tests measure (the same setup
// tests-integration/writing-rule-tool.test.js performs).
function commitOwnerPrompt(sessionId, text) {
  fixture.commitProvedOwnerPrompt(sessionId, text);
  const db = fixture.brain.getDb();
  const keys = db.prepare(
    "SELECT stable_key FROM conversation_projection_v2 WHERE session_id = ? AND kind = 'user_prompt'",
  ).all(sessionId);
  const mark = db.prepare(
    "INSERT OR REPLACE INTO conversation_projection_origins_v2(stable_key, origin) VALUES (?, 'ctm')",
  );
  for (const row of keys) mark.run(row.stable_key);
}

function fixtureDomain() {
  return {
    name: DOMAIN,
    facets: ['surface', 'tone'],
    facetValue: (facet, value) => {
      if (facet === 'surface') return SURFACES.includes(value);
      if (facet === 'tone') return TONES.includes(value);
      return false;
    },
    checkpoint: async () => ({ fingerprint: state.fingerprint }),
    reprove: async (ctx, claims) => windowedReprove(claims),
    render: (note) => note.summary,
    propose: async () => state.proposals,
    // The domain's own conflict predicate — two payloads that disagree on `follow`.
    conflicts: (a, b) => {
      const left = a && a.payload;
      const right = b && b.payload;
      if (!left || !right) return false;
      return left.follow !== right.follow;
    },
  };
}

// The domain's own evidence window. The loop hands `reprove` the claims as they stand, so a domain
// re-proves an owner claim only against evidence at or after the claim's own `confirmed_at` — the anchor
// `confirm` moves. Off by default; every test but the confirm test leaves it off.
function windowedReprove(claims) {
  if (!state.window) return state.reprove;
  const rows = Array.isArray(claims) ? claims : [];
  return state.reprove.filter((entry) => {
    const claim = rows.find((row) => row.id === entry.id);
    const since = typeof entry.since === 'string' ? entry.since : null;
    if (!claim || !since) return true;
    const anchor = typeof claim.confirmed_at === 'string' ? claim.confirmed_at : null;
    return !(anchor && since < anchor);
  });
}

function supportBasis({ support = {}, post = {} } = {}) {
  return {
    kind: 'support',
    support: {
      for: 8, against: 2, episodes: 12, sessions: 4, ...support,
    },
    post: { for: 0, against: 0, since: '2026-11-19T00:00:00.000Z', ...post },
    evidence: [{ store: 'fixture-claims', id: 'fixture-note-1' }],
    model: 'fixture-model',
    promoted_at: '2026-11-19T00:00:00.000Z',
    computed_at: '2026-11-19T06:00:00.000Z',
  };
}

/** One induced claim, written through the facade's own loop writer (the only writer it accepts). */
function inducedNote({ summary, basis = supportBasis(), appliesWhen = { surface: 'chat', tone: 'warm' }, payload = { follow: 'short' } } = {}) {
  return {
    type: 'claim',
    domain: DOMAIN,
    applies_when: appliesWhen,
    origin: 'induced',
    summary,
    payload,
    basis,
  };
}

/** One induced proposal in the loop's own proposal vocabulary. */
function inducedProposal({ summary, basis, appliesWhen = { surface: 'chat', tone: 'warm' }, payload = { follow: 'short' } } = {}) {
  return {
    appliesWhen,
    origin: 'induced',
    summary,
    payload,
    basis,
  };
}

function runLoop(now = '2026-11-20T00:00:00.000Z') {
  // No `kv` dep: the loop falls back to its OWN default store, which reads the same brain kv document
  // `remove` writes — that is exactly what the shared vocabulary is about.
  return loop.runClaimLoop({ log: QUIET_LOG, deps: { brain: fixture.brain, now: () => now } });
}

function opsOf(result) {
  return (result.domains || []).find((domain) => domain.name === DOMAIN) || { ops: {} };
}

before(() => {
  fixture.setup();
  fixture.freshBrainDb();
  const { brainWrite } = require('../loops/brain-write');
  const {
    registerClaimDomain, _resetClaimDomainsForTest, createClaimNotes,
  } = require('../brain/agent-memory-claims');
  loop = require('../memory/claim-loop');
  // This module ships no built-in domain; this file's own fixture is the only one registered.
  _resetClaimDomainsForTest();
  registerClaimDomain(fixtureDomain());
  notes = createClaimNotes({
    brain: fixture.brain,
    commit: (options) => brainWrite('commitAgentMemory', options),
  });
});

after(() => {
  const { _resetClaimDomainsForTest } = require('../brain/agent-memory-claims');
  _resetClaimDomainsForTest();
  fixture.teardown();
});

describe('memda_claim_state: set / list / remove / confirm / restore over the real dispatch', () => {
  it('set stores the owner\'s own paragraph under /stated/<sha12(text)>; a repeat is the same row', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const res = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.domain, DOMAIN);
    assert.equal(res.origin, 'stated');
    assert.equal(res.status, 'active');
    assert.equal(typeof res.id, 'string');

    // Independently of the contract's own builder: the key ENDS `/stated/<sha12(text)>`.
    assert.ok(res.key.endsWith(`/stated/${sha12(CLAIM_TEXT)}`), res.key);
    // …and agrees with the contract's own key builder (a second reading of the same rule).
    const { claimKey, claimSlot } = require('../brain/agent-memory-claims');
    assert.equal(res.key, claimKey({
      domain: DOMAIN,
      appliesWhen: { surface: 'chat', tone: 'terse' },
      origin: 'stated',
      slot: claimSlot({ origin: 'stated', body: CLAIM_TEXT }),
    }));

    const am = agentMemoryOf(res.id);
    assert.equal(am.summary, CLAIM_TEXT, 'the summary is the owner\'s sentence exactly as it appears');
    assert.equal(am.body, CLAIM_TEXT, 'the body is the whole containing paragraph, byte for byte');
    assert.equal(am.origin, 'stated');
    assert.deepEqual(am.applies_when, { surface: 'chat', tone: 'terse' });
    assert.equal(am.scope.kind, 'global');
    assert.equal(am.scope.id, 'owner');
    assert.equal(am.evidence[0].quote, CLAIM_TEXT);
    assert.equal(am.evidence[0].role, 'user');
    assert.match(am.evidence[0].source_id, /^conversation-v2:/);
    assert.equal(typeof am.evidence[0].revision, 'string');

    // The same words again are the SAME row (`changed: false`), never a second claim.
    const again = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.id, res.id);
    assert.equal(again.changed, false);
    assert.equal(claimRows().length, 1);
  });

  it('text that is not the calling session\'s own verified owner words is refused', async () => {
    resetBrain();

    // (a) No retained prompt carries it at all.
    const unproved = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: UNPROVED_TEXT });
    assert.equal(unproved.ok, false, JSON.stringify(unproved));
    assert.equal(unproved.code, 'evidence_not_owner', 'the existing reason code the stated-rule door uses');
    assert.equal(claimRows().length, 0, 'a refused write stores nothing');

    // (b) The words ARE retained — but by ANOTHER session, so they are not THIS caller's.
    commitOwnerPrompt(OTHER_SESSION, PROMPT);
    const crossSession = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(crossSession.ok, false, JSON.stringify(crossSession));
    assert.equal(crossSession.code, 'evidence_not_owner', 'another session\'s prompt is not this caller\'s proof');
    assert.equal(claimRows().length, 0);

    // The caller's own retention is what changes the answer.
    commitOwnerPrompt(SESSION, PROMPT);
    const proved = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(proved.ok, true, JSON.stringify(proved));
    assert.equal(claimRows().length, 1);
  });

  it('list returns origin / status / basis counts / standing, filtered by domain and status', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const stated = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(stated.ok, true, JSON.stringify(stated));
    const induced = await notes.add(inducedNote({ summary: 'Keep the opening line short when asked for depth.' }), { writer: 'claim-loop' });
    assert.equal(induced.ok, true, JSON.stringify(induced));

    // A quarantined claim: the loop's own demotion shape — status disputed plus the
    // standing the review question rides on.
    const quarantined = await notes.add(inducedNote({
      summary: 'Put the conclusion first in a long review.',
      appliesWhen: { surface: 'email', tone: 'warm' },
    }), { writer: 'claim-loop' });
    assert.equal(quarantined.ok, true, JSON.stringify(quarantined));
    const question = fixture.brain.insertQuestion({
      question_type: 'claim_review',
      question: 'Keep this learned claim?',
      options: JSON.stringify(['keep', 'revise', 'retire']),
    });
    const standing = {
      state: 'quarantined', reason: 'significant_facts', question_id: question.id, for: 3, against: 7, since: '2026-11-20T00:00:00.000Z',
    };
    const patched = await notes.update(quarantined.id, { standing }, { writer: 'claim-loop' });
    assert.equal(patched.ok, true, JSON.stringify(patched));
    assert.equal(notes.setStatus(quarantined.id, 'disputed').ok, true);

    const listed = await call({ action: 'list' });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const byId = new Map(listed.claims.map((claim) => [claim.id, claim]));
    assert.equal(byId.size, 3);

    const statedView = byId.get(stated.id);
    assert.equal(statedView.origin, 'stated');
    assert.equal(statedView.status, 'active');
    assert.equal(statedView.basis, null, 'a stated claim has no basis');
    assert.equal(statedView.standing, null);
    assert.equal(statedView.summary, CLAIM_TEXT);

    const inducedView = byId.get(induced.id);
    assert.equal(inducedView.origin, 'induced');
    assert.equal(inducedView.status, 'active');
    assert.equal(inducedView.basis.kind, 'support');
    assert.deepEqual(inducedView.basis.support, { for: 8, against: 2 }, 'the basis counts');
    assert.equal(inducedView.basis.population, null, 'an induced basis carries no population');
    assert.equal(inducedView.standing, null);

    const quarantineView = byId.get(quarantined.id);
    assert.equal(quarantineView.status, 'disputed');
    assert.equal(quarantineView.standing.state, 'quarantined');
    assert.equal(quarantineView.standing.reason, 'significant_facts');
    assert.equal(quarantineView.standing.question_id, question.id);
    assert.equal(quarantineView.standing.for, 3);
    assert.equal(quarantineView.standing.against, 7);

    // Filters: domain and status. An unknown status is refused by name.
    const mine = await call({ action: 'list', domain: DOMAIN });
    assert.equal(mine.claims.length, 3);
    const other = await call({ action: 'list', domain: 'no_such_domain' });
    assert.deepEqual(other.claims, []);
    const disputed = await call({ action: 'list', status: 'disputed' });
    assert.deepEqual(disputed.claims.map((claim) => claim.id), [quarantined.id]);
    const bogus = await call({ action: 'list', status: 'nonsense' });
    assert.equal(bogus.ok, false);
    assert.equal(bogus.code, 'invalid_status');

    // "no claim text for a scope the caller may not read" — mirroring the writing tool's rule.
    // A claim is a GLOBAL/OWNER row by construction (am.scope above), and `listRules`/
    // `listWritingNotes` filter by surface and status only, never by caller; so there is no scope a
    // caller may not read and no claim text to withhold. The tool's filter is `domain`/`status`, and
    // the readable summary IS returned to every caller — the claim text is the owner's own words, and
    // the owner's interface is the only reader.
    assert.ok(listed.claims.every((claim) => typeof claim.summary === 'string' && claim.summary.length > 0));
  });

  it('remove retracts an active induced claim, records its key, and the loop will not re-add it at the same support', async () => {
    resetBrain();
    const SUMMARY = 'Keep the opening line short when asked for depth.';
    const SAME = supportBasis({ support: { for: 8, against: 2, episodes: 12, sessions: 4 } });
    const HIGHER = supportBasis({ support: { for: 18, against: 2, episodes: 22, sessions: 6 } });

    // Run 1 — the loop writes the claim itself.
    state.fingerprint = 'fp-run-1';
    state.proposals = [inducedProposal({ summary: SUMMARY, basis: SAME })];
    const run1 = await runLoop();
    assert.equal(opsOf(run1).ops.add, 1, JSON.stringify(run1.domains));
    const [row] = claimRows();
    assert.equal(row.status, 'active');
    const key = agentMemoryOf(row.id).key;

    // The owner removes it.
    const removed = await call({ action: 'remove', key });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.status, 'retracted');
    assert.equal(rowById(row.id).status, 'retracted');
    assert.equal(removed.removed_key, REMOVED_KEY);

    // The key and its support are recorded in the loop's own document.
    const recorded = removedList();
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].key, key);
    assert.deepEqual(recorded[0].support, { for: 8, against: 2 });

    // Run 2 — the SAME support: the loop's removal gate holds it (no re-write).
    state.fingerprint = 'fp-run-2';
    state.proposals = [inducedProposal({ summary: SUMMARY, basis: SAME })];
    const run2 = await runLoop();
    assert.equal(opsOf(run2).ops.owner_removed, 1, JSON.stringify(run2.domains));
    assert.equal(opsOf(run2).ops.add, 0);
    assert.equal(claimRows().length, 1, 'no new row');
    assert.equal(rowById(row.id).status, 'retracted');

    // Run 3 — HIGHER support: the removal no longer matches, so the gate lets the proposal through
    // (re-adding is the gate's decision; the ops assertions below record the store-level outcome).
    state.fingerprint = 'fp-run-3';
    state.proposals = [inducedProposal({ summary: SUMMARY, basis: HIGHER })];
    const run3 = await runLoop();
    assert.equal(opsOf(run3).ops.owner_removed, 0, JSON.stringify(run3.domains));
  });

  it('remove retracts, and a later identical set is refused with resurrection_not_supported', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const set = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(set.ok, true, JSON.stringify(set));

    const removed = await call({ action: 'remove', key: set.key });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.status, 'retracted');
    assert.equal(rowById(set.id).status, 'retracted');
    assert.deepEqual(removedList(), [], 'a stated retraction is the store\'s own record — nothing in the loop kv');

    const again = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(again.ok, false, JSON.stringify(again));
    assert.equal(again.code, 'resurrection_not_supported');
    assert.equal(claimRows().length, 1, 'the retracted row is the only row');
    assert.equal(rowById(set.id).status, 'retracted');
  });

  it('set supersedes an older stated claim AND an active induced claim in the same call', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);
    commitOwnerPrompt(SESSION, PROMPT_TWO);

    // An older stated claim (a different key: different text and situation) …
    const olderStated = await call({
      action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT, payload: { follow: 'long' },
    });
    assert.equal(olderStated.ok, true, JSON.stringify(olderStated));
    // … and an active induced claim the new statement conflicts with.
    const induced = await notes.add(inducedNote({
      summary: 'Keep the opening line short when asked for depth.',
      basis: supportBasis(),
      payload: { follow: 'long' },
    }), { writer: 'claim-loop' });
    assert.equal(induced.ok, true, JSON.stringify(induced));

    const newer = await call({
      action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'warm' }, text: CLAIM_TEXT_TWO, payload: { follow: 'short' },
    });
    assert.equal(newer.ok, true, JSON.stringify(newer));
    assert.ok(Array.isArray(newer.superseded), JSON.stringify(newer));
    assert.equal(newer.superseded.length, 2, JSON.stringify(newer.superseded));
    assert.ok(newer.superseded.includes(olderStated.id));
    assert.ok(newer.superseded.includes(induced.id));

    // Both rows stay readable, each pointing at the new claim.
    assert.equal(rowById(olderStated.id).status, 'superseded');
    assert.equal(rowById(olderStated.id).superseded_by, newer.id);
    assert.equal(rowById(induced.id).status, 'superseded');
    assert.equal(rowById(induced.id).superseded_by, newer.id);

    const superseded = await call({ action: 'list', status: 'superseded' });
    assert.deepEqual(
      superseded.claims.map((claim) => claim.id).sort(),
      [olderStated.id, induced.id].sort(),
    );
    const active = await call({ action: 'list', status: 'active' });
    assert.deepEqual(active.claims.map((claim) => claim.id), [newer.id]);
  });

  it('confirm stamps confirmed_at and clears standing; on a quarantined claim it restores and answers the question', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    // (a) A plain active stated claim.
    const set = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(set.ok, true, JSON.stringify(set));
    const confirmed = await call({ action: 'confirm', key: set.key });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    assert.equal(confirmed.status, 'active');
    assert.equal(typeof confirmed.confirmed_at, 'string');
    const am = agentMemoryOf(confirmed.id);
    assert.equal(am.confirmed_at, confirmed.confirmed_at);
    assert.equal(am.standing, null, 'confirm clears the standing');
    // The confirmation is a METADATA write on the row the owner stated — no new revision, no second
    // row, and the same id (which is what `claim-loop.js#_tallyOf` anchors the evidence window on).
    assert.equal(am.revision, 1, 'a confirm is not a revision');
    assert.equal(confirmed.id, set.id, 'the same row');
    assert.equal(claimRows().length, 1, 'no second row');
    assert.equal(am.key, set.key);

    // (b) A quarantined stated claim: status active again, standing cleared, its question answered.
    const second = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'email', tone: 'warm' }, text: CLAIM_TEXT });
    assert.equal(second.ok, true, JSON.stringify(second));
    const question = fixture.brain.insertQuestion({
      question_type: 'claim_review',
      question: 'Keep this rule?',
      options: JSON.stringify(['keep', 'revise', 'retire']),
    });
    const quarantinedStanding = {
      state: 'quarantined', reason: 'significant_facts', question_id: question.id, for: 2, against: 9, since: '2026-11-20T00:00:00.000Z',
    };
    assert.equal((await notes.update(second.id, { standing: quarantinedStanding }, { writer: 'claim-loop' })).ok, true);
    assert.equal(notes.setStatus(second.id, 'disputed').ok, true);
    assert.equal(rowById(second.id).status, 'disputed');

    const restored = await call({ action: 'confirm', key: second.key });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.status, 'active');
    assert.equal(restored.question_id, question.id);
    assert.equal(rowById(restored.id).status, 'active');
    assert.equal(agentMemoryOf(restored.id).standing, null, 'the quarantine standing is cleared');
    assert.equal(typeof agentMemoryOf(restored.id).confirmed_at, 'string');

    const answered = fixture.brain.getDb()
      .prepare('SELECT status, answer, resolution_type FROM pending_questions WHERE id = ?')
      .get(question.id);
    assert.equal(answered.status, 'answered');
    assert.equal(answered.answer, 'keep');
    assert.equal(answered.resolution_type, 'answered');
  });

  it('restore returns a disputed claim to active; a retracted claim is refused', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const set = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(set.ok, true, JSON.stringify(set));

    // A disputed claim is brought back by the owner.
    assert.equal(notes.setStatus(set.id, 'disputed').ok, true);
    assert.equal(rowById(set.id).status, 'disputed');
    const restored = await call({ action: 'restore', key: set.key });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.status, 'active');
    assert.equal(restored.changed, true);
    assert.equal(rowById(set.id).status, 'active');

    // A retracted claim is terminal: restore refuses it.
    const removed = await call({ action: 'remove', key: set.key });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    const refused = await call({ action: 'restore', key: set.key });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'not_active');
    assert.equal(rowById(set.id).status, 'retracted');
  });

  it('a failed supersede is repaired by repeating set, and the door takes only ids the domain pairs', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);
    commitOwnerPrompt(SESSION, PROMPT_TWO);

    // An older stated claim the new statement pairs with (the domain's payloads disagree on `follow`).
    const olderStated = await call({
      action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT, payload: { follow: 'long' },
    });
    assert.equal(olderStated.ok, true, JSON.stringify(olderStated));

    // Simulate the crash between the write and the supersede: the supersede knowledge write throws ONCE.
    const brain = fixture.brain;
    const real = brain.supersedeKnowledge;
    let calls = 0;
    brain.supersedeKnowledge = (...rest) => {
      calls += 1;
      if (calls === 1) throw new Error('simulated crash between write and supersede');
      return real.apply(brain, rest);
    };
    let first = null;
    try {
      first = await call({
        action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'warm' }, text: CLAIM_TEXT_TWO, payload: { follow: 'short' },
      });
    } finally {
      brain.supersedeKnowledge = real;
    }

    // The claim itself IS stored — the write is one call — and the failed supersede is REPORTED, not
    // thrown at the owner.
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(first.superseded, []);
    assert.equal(first.detail, 'supersede_failed');
    assert.equal(rowById(olderStated.id).status, 'active', 'the crash left the older claim where it was');
    assert.equal(rowById(first.id).status, 'active');

    // Repeating the call repairs it: the older stated row ends superseded by the one new claim, which
    // is the only active stated claim left.
    const again = await call({
      action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'warm' }, text: CLAIM_TEXT_TWO, payload: { follow: 'short' },
    });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.id, first.id, 'the repeat is the same row (a replay), never a second claim');
    assert.deepEqual(again.superseded, [olderStated.id]);
    assert.equal(rowById(olderStated.id).status, 'superseded');
    assert.equal(rowById(olderStated.id).superseded_by, again.id);

    const activeStated = claimRows()
      .filter((row) => row.status === 'active' && agentMemoryOf(row.id).origin === 'stated')
      .map((row) => row.id);
    assert.deepEqual(activeStated, [again.id]);
  });

  it('one claimSupport — the owner\'s removal of a MEASURED claim still holds on the loop\'s next run', async () => {
    resetBrain();
    // A summary with no numeral in it, so the measure basis is the only thing the door checks.
    const SUMMARY = 'The closing line runs long in most replies.';
    const MEASURE = {
      kind: 'measure',
      population: { episodes: 12, sessions: 4 },
      measures: [{ name: 'closing_line_words', value: 41, n: 12 }],
    };

    state.fingerprint = 'fp-r2-1';
    state.proposals = [{
      appliesWhen: { surface: 'chat', tone: 'warm' }, origin: 'measured', summary: SUMMARY, payload: { follow: 'short' }, basis: MEASURE,
    }];
    const run1 = await runLoop();
    assert.equal(opsOf(run1).ops.add, 1, JSON.stringify(run1.domains));
    const [row] = claimRows();
    assert.equal(agentMemoryOf(row.id).origin, 'measured');
    const key = agentMemoryOf(row.id).key;

    // The owner removes it. The removal records the ONE `claimSupport` reading — a measured basis has no
    // for/against pair, so it records 0/0, exactly what the loop will compare against.
    const removed = await call({ action: 'remove', key });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(rowById(row.id).status, 'retracted');
    assert.deepEqual(removedList().map((entry) => entry.support), [{ for: 0, against: 0 }]);

    // The loop's next run re-proposes the SAME claim at the SAME basis: the removal holds.
    state.fingerprint = 'fp-r2-2';
    const run2 = await runLoop();
    assert.equal(opsOf(run2).ops.owner_removed, 1, JSON.stringify(run2.domains));
    assert.equal(opsOf(run2).ops.add, 0);
    assert.equal(claimRows().length, 1, 'no new row');
    assert.equal(rowById(row.id).status, 'retracted');
  });

  it('confirm is a metadata write that works from another session and restarts the evidence window', async () => {
    resetBrain();
    commitOwnerPrompt(SESSION, PROMPT);

    const set = await call({ action: 'set', domain: DOMAIN, applies_when: { surface: 'chat', tone: 'terse' }, text: CLAIM_TEXT });
    assert.equal(set.ok, true, JSON.stringify(set));

    // A quarantined claim with ≥10 decided against it, its review question already open.
    const question = fixture.brain.insertQuestion({
      question_type: 'claim_review',
      question: 'Keep this rule?',
      options: JSON.stringify(['keep', 'revise', 'retire']),
    });
    const OLD = '2000-01-01T00:00:00.000Z';
    const quarantinedStanding = {
      state: 'quarantined', reason: 'facts', question_id: question.id, for: 1, against: 12, since: OLD,
    };
    assert.equal((await notes.update(set.id, { standing: quarantinedStanding }, { writer: 'claim-loop' })).ok, true);
    assert.equal(notes.setStatus(set.id, 'disputed').ok, true);

    // The owner confirms from a DIFFERENT session than the one that stated it: the row's own metadata
    // only, so no evidence is re-proved against this caller's custody.
    const confirmed = await call({ action: 'confirm', key: set.key }, { ctmSessionId: OTHER_SESSION });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    assert.equal(confirmed.id, set.id, 'the same row');
    assert.equal(confirmed.status, 'active');
    assert.equal(confirmed.question_id, question.id);
    assert.equal(rowById(set.id).status, 'active');
    assert.equal(agentMemoryOf(set.id).standing, null, 'the quarantine standing is cleared');
    assert.equal(typeof agentMemoryOf(set.id).confirmed_at, 'string');
    const answered = fixture.brain.getDb()
      .prepare('SELECT status, answer, resolution_type FROM pending_questions WHERE id = ?')
      .get(question.id);
    assert.equal(answered.status, 'answered');
    assert.equal(answered.answer, 'keep');
    assert.equal(answered.resolution_type, 'answered');

    // The SAME OLD evidence is no longer evidence: the domain re-proves only from the claim's own
    // confirmation stamp, so the loop leaves the claim alone.
    state.window = true;
    state.fingerprint = 'fp-r3-old';
    state.reprove = [{ id: set.id, tally: { for: 1, against: 12, since: OLD }, since: OLD }];
    const run1 = await runLoop('2026-12-01T00:00:00.000Z');
    assert.equal(opsOf(run1).ops.dispute || 0, 0, JSON.stringify(run1.domains));
    assert.equal(rowById(set.id).status, 'active');
    assert.equal(agentMemoryOf(set.id).standing, null);

    // NEW against-evidence after the confirmation can quarantine it again, and the standing the loop
    // writes is anchored on the confirmation stamp.
    const NEW = '2100-01-01T00:00:00.000Z';
    state.fingerprint = 'fp-r3-new';
    state.reprove = [{ id: set.id, tally: { for: 1, against: 12 }, since: NEW }];
    const run2 = await runLoop('2100-01-02T00:00:00.000Z');
    assert.equal(opsOf(run2).ops.dispute, 1, JSON.stringify(run2.domains));
    assert.equal(rowById(set.id).status, 'disputed');
    assert.equal(agentMemoryOf(set.id).standing.state, 'quarantined');
    assert.equal(agentMemoryOf(set.id).standing.since, confirmed.confirmed_at, 'the window starts at confirmed_at');
  });

  it('every registration point names memda_claim_state (contract, annotations, auth matrix, brand, census, risk)', async () => {
    const contract = require('../mcp-contract');
    const coreNames = contract.MCP_TOOLS.map((tool) => tool.name);
    assert.ok(coreNames.includes('memda_claim_state'), 'served by the contract');

    const annotation = contract.toolAnnotationsFor('memda_claim_state');
    assert.deepEqual(annotation, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });

    const { NON_READER_TOOLS } = require('../lib/linked-coverage');
    assert.ok(NON_READER_TOOLS.includes('memda_claim_state'), 'a writer is not linked-coverage-checked as a reader');

    // CURRENT is the export's brand and LEGACY is never renamed, so the pair is matched by index (the
    // brand's own CURRENT derivation), never by spelling the legacy token here.
    const { LEGACY, CURRENT } = require('create-memda/lib/brand');
    const brandIndex = CURRENT.mcpToolNames.indexOf('memda_claim_state');
    assert.ok(brandIndex >= 0 && typeof LEGACY.mcpToolNames[brandIndex] === 'string', 'the migrator maps the legacy token');

    const authMatrix = require('../security/auth-matrix.json');
    const entry = authMatrix.entries.find((row) => row.tool === 'memda_claim_state');
    assert.ok(entry, 'the auth matrix carries the tool');
    assert.equal(entry.surface, 'mcp');
    assert.equal(entry.auth, 'mcp-session');

    const { projectDirs, REPO_ROOT } = require('../../../tools/lib-repo-layout.js');
    // release/** is tools-only, so the census is read as data and
    // only where the tree carries it -- a require of it is a cross-destination reference the export refuses.
    const capabilityPath = path.join(REPO_ROOT, 'release', 'capabilities.json');
    if (fs.existsSync(capabilityPath)) {
      assert.ok(fs.readFileSync(capabilityPath, 'utf8').includes('mcp:memda_claim_state'), 'the capability census names it');
    }

    // The CTM directory comes from the layout table (tools vs export), and the module is a literal
    // specifier relative to it, so neither the layout-literal nor the dynamic-require lint fires.
    const ctmFrom = require('node:module').createRequire(path.join(REPO_ROOT, projectDirs().ctm, 'package.json'));
    const mcpRisk = ctmFrom('./lib/mcp-risk');
    assert.equal(
      mcpRisk.classifyFirstPartyMcp({ server: mcpRisk.FIRST_PARTY_SERVER, tool: 'memda_claim_state' }),
      'first_party_local_write',
    );
  });
});
