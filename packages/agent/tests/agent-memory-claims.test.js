'use strict';

// The `claim` note type's PURE rules and the facade's own decision surface.
//
// The rules run through the REAL module (brain/agent-memory-claims.js) against a fixture domain built
// in this file, and the facade is driven with a small local double so every decision (and every
// refusal reason) is asserted directly. The unit-tier failure set is the lead's.
//
// The LAST describe block is the one store-level slice this file owns: a STATED claim
// written through the REAL write door against the fixture brain from tests/helpers/temp-brain-db.js —
// the reach guard is a property of the door, so no double can show it. It opens no port, spawns no
// process, seeds nothing outside os.tmpdir(), and closes the one handle it is handed.
//
// Fixture ids, session ids and paths are made up (`note-fixture-*`, `fixture_notes`); nothing here
// reads a path, a name or an id specific to one install.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const claim = require('../brain/agent-memory-claims');
const { registerBuiltInClaimDomains } = require('../memory/claim-domains');
// The store-level slice's seams: the fixture brain, the production write seam the tool and
// the loop job use, and the one content hash an evidence reference carries. Every one of them is the
// production module — this file re-implements no store behaviour.
const { cloneDb } = require('./helpers/temp-brain-db');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');

const {
  CLAIM_TYPE, CLAIM_ORIGINS, CLAIM_AUTHORITY, CLAIM_LOOP_WRITER,
  QUARANTINE_MIN_DECIDED, DEMOTE_MIN_AGAINST, DEFAULT_FLOORS,
  registerClaimDomain, getClaimDomain, listClaimDomains, _resetClaimDomainsForTest,
  claimKey, claimSlot, validateClaimNote, episodeMarkers, wilsonLower, wilsonUpper, createClaimNotes,
} = claim;

const DOMAIN = 'fixture_notes';
const SURFACES = ['chat', 'email'];
const TONES = ['terse', 'warm'];

// ── the fixture domain ───────────────────────────────────────────────────────────────────────────
// Facets in a DECLARED order (`surface` before `tone`) that is deliberately not the alphabetical one,
// so a key built from object key order could not match it.
function fixtureDomain(overrides = {}) {
  return {
    name: DOMAIN,
    facets: ['surface', 'tone'],
    facetValue: (facet, value) => {
      if (facet === 'surface') return SURFACES.includes(value);
      if (facet === 'tone') return TONES.includes(value);
      return false;
    },
    checkpoint: async () => ({ fingerprint: 'fingerprint-fixture-1' }),
    reprove: async () => [],
    render: (note) => `Keep replies at ${note.basis.measures[0].value} words.`,
    // Two claims for the same situation cannot both be followed when they name opposite policies.
    conflicts: (a, b) => {
      const left = a && a.payload;
      const right = b && b.payload;
      if (!left || !right) return false;
      return left.follow !== right.follow;
    },
    ...overrides,
  };
}

// ── the fixture claims ───────────────────────────────────────────────────────────────────────────
function measureBasis({ episodes = 12, sessions = 4, value = 9, n = 12 } = {}) {
  return {
    kind: 'measure',
    population: { episodes, sessions },
    measures: [{ name: 'median_words_per_reply', value, n }],
    method: 'fixture_token_count',
    computed_at: '2026-11-18T00:00:00.000Z',
  };
}

function probeBasis(overrides = {}) {
  return {
    kind: 'probe',
    probe: 'fixture_probe_1',
    observed: { latency_ms: 240 },
    subject_version: 'fixture-v2',
    probed_at: '2026-11-18T00:00:00.000Z',
    ...overrides,
  };
}

function supportBasis(overrides = {}) {
  return {
    kind: 'support',
    support: {
      for: 8, against: 2, episodes: 12, sessions: 4, ...(overrides.support || {}),
    },
    post: { for: 1, against: 0, since: '2026-11-19T00:00:00.000Z', ...(overrides.post || {}) },
    evidence: [{ store: 'fixture-notes', id: 'note-fixture-2' }],
    model: 'fixture-model',
    promoted_at: '2026-11-19T00:00:00.000Z',
    computed_at: '2026-11-19T06:00:00.000Z',
    ...overrides,
  };
}

// One well-formed claim per origin, as the loop or the owner tool would hand it over.
function statedNote(overrides = {}) {
  return {
    key: 'fixture_notes/chat/terse/stated/abc123',
    domain: DOMAIN,
    applies_when: { surface: 'chat', tone: 'terse' },
    origin: 'stated',
    summary: 'Prefer plain words.',
    body: 'Prefer plain words.',
    payload: { follow: 'short' },
    basis: null,
    ...overrides,
  };
}

function measuredNote(overrides = {}) {
  return {
    key: 'fixture_notes/chat/terse/measured/median_words_per_reply',
    domain: DOMAIN,
    applies_when: { surface: 'chat', tone: 'terse' },
    origin: 'measured',
    summary: 'Aim for 9 words a reply across 12 episodes.',
    payload: { follow: 'short' },
    basis: measureBasis(),
    ...overrides,
  };
}

function probedNote(overrides = {}) {
  return {
    key: 'fixture_notes/email/warm/probed/fixture_probe_1',
    domain: DOMAIN,
    applies_when: { surface: 'email', tone: 'warm' },
    origin: 'probed',
    summary: 'The fixture probe answers in 240 ms.',
    payload: { follow: 'short' },
    basis: probeBasis(),
    ...overrides,
  };
}

function inducedNote(overrides = {}) {
  return {
    key: 'fixture_notes/chat/terse/induced/deadbeefcafe',
    domain: DOMAIN,
    applies_when: { surface: 'chat', tone: 'terse' },
    origin: 'induced',
    summary: 'Keep the opening line short when the caller asks for depth.',
    payload: { follow: 'short' },
    basis: supportBasis(),
    ...overrides,
  };
}

const LOOP = { writer: CLAIM_LOOP_WRITER };

before(() => {
  _resetClaimDomainsForTest();
  const registered = registerClaimDomain(fixtureDomain());
  assert.equal(registered.name, DOMAIN);
});

after(() => {
  _resetClaimDomainsForTest();
});

// ── Constants ───────────────────────────────────────────────────────────────────────────────
describe('constants', () => {
  it('pins the type, the origins and the authority order', () => {
    assert.equal(CLAIM_TYPE, 'claim');
    assert.deepEqual([...CLAIM_ORIGINS], ['stated', 'measured', 'probed', 'induced']);
    assert.deepEqual({ ...CLAIM_AUTHORITY }, { stated: 1, measured: 2, probed: 2, induced: 3 });
    assert.equal(CLAIM_AUTHORITY.stated < CLAIM_AUTHORITY.measured, true);
    assert.equal(CLAIM_AUTHORITY.measured < CLAIM_AUTHORITY.induced, true);
  });

  it('pins the two monitoring thresholds and the floors', () => {
    assert.equal(QUARANTINE_MIN_DECIDED, 10);
    assert.equal(DEMOTE_MIN_AGAINST, 2);
    assert.deepEqual({ ...DEFAULT_FLOORS }, {
      minEpisodes: 3, minSessions: 2, minSupport: 0.6, minDecided: 10,
    });
  });
});

// ── Episode identifiers ─────────────────────────────────────────────────────────────
describe('episodeMarkers', () => {
  it('returns [] for prose with no identifier at all', () => {
    assert.deepEqual(episodeMarkers('feedback loop'), []);
    assert.deepEqual(episodeMarkers(''), []);
    assert.deepEqual(episodeMarkers(null), []);
  });

  it('returns the kinds it finds, in the declared order', () => {
    assert.deepEqual(
      episodeMarkers('fixed in 4db98fbdefe6 at lib/x.js:29 on 2026-11-18'),
      ['commit', 'file_line', 'date'],
    );
  });

  it('reads each identifier kind', () => {
    assert.deepEqual(episodeMarkers('see 4db98fbdefe6'), ['commit']);
    assert.deepEqual(episodeMarkers('in lib/x.js:29'), ['file_line']);
    assert.deepEqual(episodeMarkers('session 30123456-9d8e-4f10 ran'), ['session_id']);
    assert.deepEqual(episodeMarkers('on 2026-11-18'), ['date']);
    assert.deepEqual(episodeMarkers('job 01abcdefghijklmn'), ['job_id']);
  });

  it('reports each kind independently, so a UUID session id also reads as a hex run', () => {
    // The kinds are defined by their own patterns and nothing makes them exclusive: a session id
    // whose first group carries a letter and a digit is also a commit-shaped run. A refusal needs only
    // ONE kind to fire, so the extra kind is harmless there; it is the report metric that sees the
    // overlap.
    assert.deepEqual(episodeMarkers('session 3f2a1b4c-9d8e-4f10 ran'), ['commit', 'session_id']);
  });

  it('does not call a plain number or a plain word a commit', () => {
    assert.deepEqual(episodeMarkers('scored 1234567 points'), []);
    assert.deepEqual(episodeMarkers('deadbeef has no digit'), []);
  });
});

// ── Keys ───────────────────────────────────────────────────────────────────────────
describe('claimKey', () => {
  it('spells facet values in the DOMAIN order, so object key order never decides the key', () => {
    const first = claimKey({
      domain: DOMAIN, appliesWhen: { surface: 'chat', tone: 'terse' }, origin: 'measured', slot: 's1',
    });
    const second = claimKey({
      domain: DOMAIN, appliesWhen: { tone: 'terse', surface: 'chat' }, origin: 'measured', slot: 's1',
    });
    assert.equal(first, second);
    assert.equal(first, `${DOMAIN}/chat/terse/measured/s1`);
  });

  it('changes when any single facet value changes', () => {
    const base = { domain: DOMAIN, appliesWhen: { surface: 'chat', tone: 'terse' }, origin: 'stated', slot: 's1' };
    const differentTone = { ...base, appliesWhen: { surface: 'chat', tone: 'warm' } };
    const differentSurface = { ...base, appliesWhen: { surface: 'email', tone: 'terse' } };
    assert.notEqual(claimKey(base), claimKey(differentTone));
    assert.notEqual(claimKey(base), claimKey(differentSurface));
  });

  it("writes '-' for an absent facet and keeps the declared positions", () => {
    assert.equal(
      claimKey({ domain: DOMAIN, appliesWhen: { tone: 'warm' }, origin: 'probed', slot: 'p1' }),
      `${DOMAIN}/-/warm/probed/p1`,
    );
    assert.equal(
      claimKey({ domain: DOMAIN, appliesWhen: null, origin: 'probed', slot: 'p1' }),
      `${DOMAIN}/-/-/probed/p1`,
    );
  });
});

describe('claimSlot', () => {
  it('is sha12(body) for stated, the measure name for measured, the probe id for probed and a hash of the normalised summary for induced', () => {
    const stated = claimSlot({ origin: 'stated', body: 'Prefer plain words.' });
    assert.equal(stated.length, 12);
    assert.equal(stated, claimSlot({ origin: 'stated', body: 'Prefer plain words.' }));
    assert.equal(claimSlot({ origin: 'measured', basis: measureBasis() }), 'median_words_per_reply');
    assert.equal(claimSlot({ origin: 'probed', basis: probeBasis() }), 'fixture_probe_1');
    const induced = claimSlot({ origin: 'induced', summary: 'Keep   the opening line short.' });
    assert.equal(induced.length, 12);
    assert.equal(induced, claimSlot({ origin: 'induced', summary: ' Keep the opening line short. ' }));
  });
});

// ── One well-formed claim of each origin ─────────────────────────────────────────────────
describe('validateClaimNote — acceptance', () => {
  it('accepts one well-formed claim of each origin', () => {
    const owner = validateClaimNote(statedNote(), { writer: 'owner' });
    assert.equal(owner.ok, true, JSON.stringify(owner));
    assert.equal(owner.origin, 'stated');
    assert.equal(owner.basis, null);
    assert.equal(owner.domain, DOMAIN);

    const measured = validateClaimNote(measuredNote(), LOOP);
    assert.equal(measured.ok, true, JSON.stringify(measured));
    assert.equal(measured.basis.kind, 'measure');

    const probed = validateClaimNote(probedNote(), LOOP);
    assert.equal(probed.ok, true, JSON.stringify(probed));

    const induced = validateClaimNote(inducedNote(), LOOP);
    assert.equal(induced.ok, true, JSON.stringify(induced));
    assert.equal(induced.basis.kind, 'support');
  });

  it('normalises the returned shape (scope global/owner, applies_when trimmed, nulls for absent fields)', () => {
    const out = validateClaimNote(measuredNote({ applies_when: { surface: ' chat ' } }), LOOP);
    assert.deepEqual(out.scope, { kind: 'global', id: 'owner' });
    assert.deepEqual(out.applies_when, { surface: 'chat' });
    assert.equal(out.standing, null);
    assert.equal(out.confirmed_at, null);
    assert.equal(out.payload.follow, 'short');
  });
});

// ── Every reason code, each from its own malformed input ────────────────────────────────
describe('validateClaimNote — one malformed input per reason code', () => {
  it('refuses an unregistered domain', () => {
    assert.equal(validateClaimNote(measuredNote({ domain: 'no_such_domain' }), LOOP).reason, 'unknown_domain');
    assert.equal(validateClaimNote(measuredNote({ domain: undefined }), LOOP).reason, 'unknown_domain');
  });

  it('refuses an origin outside the declared four', () => {
    assert.equal(validateClaimNote(statedNote({ origin: 'guessed' }), LOOP).reason, 'invalid_origin');
    assert.equal(validateClaimNote(statedNote({ origin: null }), LOOP).reason, 'invalid_origin');
  });

  it('refuses a facet outside the vocabulary or a value the domain rejects', () => {
    assert.equal(
      validateClaimNote(statedNote({ applies_when: { surface: 'smoke-signal' } }), { writer: 'owner' }).reason,
      'invalid_applies_when',
    );
    assert.equal(
      validateClaimNote(statedNote({ applies_when: { nope: 'chat' } }), { writer: 'owner' }).reason,
      'invalid_applies_when',
    );
    assert.equal(
      validateClaimNote(statedNote({ applies_when: { surface: '' } }), { writer: 'owner' }).reason,
      'invalid_applies_when',
    );
  });

  it('refuses a missing or wrongly-kinded basis', () => {
    assert.equal(validateClaimNote(measuredNote({ basis: null }), LOOP).reason, 'invalid_basis');
    assert.equal(validateClaimNote(measuredNote({ basis: probeBasis() }), LOOP).reason, 'invalid_basis');
    assert.equal(validateClaimNote(inducedNote({ basis: measureBasis() }), LOOP).reason, 'invalid_basis');
    assert.equal(
      validateClaimNote(statedNote({ basis: measureBasis() }), { writer: 'owner' }).reason,
      'invalid_basis',
    );
  });

  it('refuses a measured summary carrying a number its basis does not hold', () => {
    assert.equal(
      validateClaimNote(measuredNote({ summary: 'Aim for 77 words a reply.' }), LOOP).reason,
      'number_not_in_basis',
    );
  });

  it('refuses a population below the domain floors', () => {
    const thin = measuredNote({ summary: 'From 1 episode.', basis: measureBasis({ episodes: 1, sessions: 1 }) });
    assert.equal(validateClaimNote(thin, LOOP).reason, 'population_below_floor');
    const manySessions = measuredNote({ basis: measureBasis({ episodes: 12, sessions: 1 }) });
    assert.equal(validateClaimNote(manySessions, LOOP).reason, 'population_below_floor');
  });

  it('refuses support below the domain floors (decided count, then share)', () => {
    const few = inducedNote({ basis: supportBasis({ support: { for: 3, against: 1, episodes: 12, sessions: 4 } }) });
    assert.equal(validateClaimNote(few, LOOP).reason, 'support_below_floor');
    const losing = inducedNote({ basis: supportBasis({ support: { for: 20, against: 30, episodes: 60, sessions: 6 } }) });
    assert.equal(validateClaimNote(losing, LOOP).reason, 'support_below_floor');
  });

  it('refuses a model-proposed statement that names an episode', () => {
    const summaries = [
      'Fixed in 4db98fbdefe6, keep replies short.',
      'The failure at lib/x.js:29 says keep replies short.',
      'Since session 3f2a1b4c-9d8e, keep replies short.',
      'On 2026-11-18 the rule was keep replies short.',
      'Job 01abcdefghijklmn learned to keep replies short.',
    ];
    for (const summary of summaries) {
      assert.equal(validateClaimNote(inducedNote({ summary }), LOOP).reason, 'episode_identifier_in_statement');
    }
    // …and an applies_when value is checked the same way.
    assert.equal(
      validateClaimNote(inducedNote({ applies_when: { surface: 'chat', tone: 'warm' }, payload: null,
        summary: 'Keep replies short on 2026-11-18.' }), LOOP).reason,
      'episode_identifier_in_statement',
    );
  });

  it('accepts the very same text as a stated claim — the check is for model prose only', () => {
    const text = 'Fixed in 4db98fbdefe6, keep replies short.';
    const stated = validateClaimNote(statedNote({ summary: text, body: text }), { writer: 'owner' });
    assert.equal(stated.ok, true, JSON.stringify(stated));
  });

  it('refuses a learned claim from any writer but the loop', () => {
    for (const note of [measuredNote(), probedNote(), inducedNote()]) {
      for (const writer of [undefined, null, 'owner', 'writing-rules-job', 'someone-else']) {
        assert.equal(validateClaimNote(note, { writer }).reason, 'writer_not_permitted');
      }
      assert.equal(validateClaimNote(note, LOOP).ok, true);
    }
  });

  it('refuses a claim the domain pairs with an active stated claim', () => {
    const storedStated = statedNote({ key: 'fixture_notes/chat/terse/stated/zzz', payload: { follow: 'long' } });
    const context = { ...LOOP, activeStated: [storedStated] };
    assert.equal(validateClaimNote(measuredNote(), context).reason, 'conflicts_with_stated');
    assert.equal(validateClaimNote(inducedNote(), context).reason, 'conflicts_with_stated');
    // The same situation with the SAME policy is not a conflict, and a predicate that throws keeps the
    // owner's claim in force rather than crashing the write.
    assert.equal(validateClaimNote(measuredNote({ payload: { follow: 'long' } }), context).ok, true);
    const throwing = { ...LOOP, activeStated: [storedStated] };
    registerClaimDomain(fixtureDomain({ conflicts: () => { throw new Error('fixture predicate failed'); } }));
    assert.equal(validateClaimNote(measuredNote(), throwing).reason, 'conflicts_with_stated');
    registerClaimDomain(fixtureDomain());
  });

  it('refuses a key the owner removed (owner_removed)', () => {
    const note = measuredNote();
    const context = { ...LOOP, removed: [note.key] };
    assert.equal(validateClaimNote(note, context).reason, 'owner_removed');
    assert.equal(validateClaimNote(note, { ...LOOP, removed: [{ key: note.key }] }).reason, 'owner_removed');
    assert.equal(validateClaimNote(note, { ...LOOP, removed: ['some/other/key'] }).ok, true);
  });

  it('refuses a stated claim written BY the loop (stated_rule_immutable)', () => {
    assert.equal(validateClaimNote(statedNote(), LOOP).reason, 'stated_rule_immutable');
    assert.equal(validateClaimNote(statedNote(), { writer: 'owner' }).ok, true);
  });

  it('refuses a non-object note', () => {
    assert.equal(validateClaimNote(null, LOOP).reason, 'invalid_note');
    assert.equal(validateClaimNote('a rule', LOOP).reason, 'invalid_note');
  });
});

// ── Wilson bounds ──────────────────────────────────────────────────────────────────────────
describe('wilsonLower / wilsonUpper', () => {
  it('brackets an empty population as [0, 1]', () => {
    assert.equal(wilsonLower(0, 0), 0);
    assert.equal(wilsonUpper(0, 0), 1);
  });

  it('brackets the observed share and stays inside [0, 1]', () => {
    const lower = wilsonLower(1, 10);
    const upper = wilsonUpper(1, 10);
    assert.equal(lower > 0 && lower < 0.1, true);
    assert.equal(upper > 0.1 && upper < 1, true);
    assert.equal(wilsonLower(10, 10) > 0.5, true);
    assert.equal(wilsonUpper(10, 10), 1);
    assert.equal(wilsonLower(9, 10) > 0.5, true);
    assert.equal(wilsonLower(8, 10) < 0.5, true);
  });
});

// ── the facade (the write mechanism) ──────────────────────────────────────────────────
function claimRow(am, { id = 'note-fixture-1', status = 'active' } = {}) {
  return {
    id,
    status,
    valid_from: '2026-11-18T00:00:00.000Z',
    extraction_method: 'agent-memory',
    metadata_json: JSON.stringify({ agent_memory: { scope_verified: true, revision: 1, ...am } }),
  };
}

// A minimal local double of the brain binding the facade reads through. The SQL text is not
// interpreted: the double answers with the rows the test seeded, so the facade's DECISIONS are what is
// asserted here (the real SQL predicate is exercised against a real brain by the loop tests).
function fakeBrain(rows) {
  const calls = { status: [], sql: [] };
  return {
    rows,
    calls,
    getKnowledge: (id) => rows.find((row) => row.id === id) || null,
    supersedeKnowledge: (oldId, newId) => { calls.status.push(['supersedeKnowledge', oldId, newId]); },
    updateKnowledgeStatus: (id, status) => {
      calls.status.push(['updateKnowledgeStatus', id, status]);
      const row = rows.find((entry) => entry.id === id);
      if (row) row.status = status;
    },
    getDb: () => ({
      transaction: (fn) => ({ immediate: () => fn() }),
      prepare: (sql) => ({
        run: (...args) => {
          calls.sql.push([sql, ...args]);
          const id = args[args.length - 1];
          const row = rows.find((entry) => entry.id === id);
          if (row) row.metadata_json = args[0];
          return { changes: row ? 1 : 0 };
        },
        all: () => rows,
      }),
    }),
  };
}

function fakeCommit(result = null) {
  const calls = [];
  const commit = async (options) => {
    calls.push(options);
    return result || { ok: true, id: 'note-fixture-9', revision: 1, status: 'active', changed: true };
  };
  commit.calls = calls;
  return commit;
}

function storedClaimAm(overrides = {}) {
  return {
    key: 'fixture_notes/chat/terse/stated/abc123',
    type: CLAIM_TYPE,
    summary: 'Prefer plain words.',
    body: 'Prefer plain words.',
    why: null,
    how_to_apply: null,
    scope: { kind: 'global', id: 'owner' },
    domain: DOMAIN,
    applies_when: { surface: 'chat', tone: 'terse' },
    origin: 'stated',
    payload: { follow: 'short' },
    basis: null,
    standing: null,
    confirmed_at: null,
    ...overrides,
  };
}

describe('createClaimNotes — writes through the caller’s own seam', () => {
  it('builds the key with claimKey/claimSlot when the caller did not supply one', async () => {
    const commit = fakeCommit();
    const notes = createClaimNotes({ brain: fakeBrain([]), commit });
    const result = await notes.add({
      domain: DOMAIN,
      applies_when: { tone: 'terse', surface: 'chat' },
      origin: 'measured',
      summary: 'Aim for 9 words a reply across 12 episodes.',
      payload: { follow: 'short' },
      basis: measureBasis(),
    });
    assert.equal(result.ok, true);
    assert.equal(commit.calls.length, 1);
    const sent = commit.calls[0];
    assert.equal(sent.action, 'remember');
    assert.equal(sent.note.type, CLAIM_TYPE);
    assert.equal(sent.note.key, `${DOMAIN}/chat/terse/measured/median_words_per_reply`);
    assert.deepEqual(sent.note.scope, { kind: 'global', id: 'owner' });
    assert.equal(sent.note.body, sent.note.summary);
    assert.equal(sent.context.writer, CLAIM_LOOP_WRITER);
    assert.equal(sent.context.allow_global, true);
    assert.deepEqual(sent.evidence, []);
  });

  it('reports a store replay of an identical write as reused', async () => {
    const commit = fakeCommit({ ok: true, id: 'note-fixture-9', revision: 1, status: 'active', changed: false });
    const notes = createClaimNotes({ brain: fakeBrain([]), commit });
    const result = await notes.add(measuredNote());
    assert.equal(result.reused, true);
    assert.equal(result.changed, false);
  });

  it('accepts a stated claim whose only change is `standing`', async () => {
    const row = claimRow(storedClaimAm());
    const brain = fakeBrain([row]);
    const commit = fakeCommit();
    const notes = createClaimNotes({ brain, commit });
    const standing = {
      state: 'contested', for: 2, against: 8, since: '2026-11-19T00:00:00.000Z', computed_at: '2026-11-19T06:00:00.000Z',
    };
    const result = await notes.update('note-fixture-1', { standing }, { writer: CLAIM_LOOP_WRITER });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, true);
    assert.equal(commit.calls.length, 0, 'a standing write is not a content revision');
    const stored = JSON.parse(row.metadata_json).agent_memory;
    assert.deepEqual(stored.standing, standing);
    assert.equal(stored.summary, 'Prefer plain words.');
    assert.equal(stored.body, 'Prefer plain words.');
    assert.equal(stored.key, 'fixture_notes/chat/terse/stated/abc123');
    assert.deepEqual(stored.applies_when, { surface: 'chat', tone: 'terse' });
    assert.deepEqual(stored.payload, { follow: 'short' });
  });

  it('is a no-op when the standing it is handed is already stored', async () => {
    const standing = { state: 'untested', for: 0, against: 0, since: '2026-11-18T00:00:00.000Z', computed_at: '2026-11-18T00:00:00.000Z' };
    const brain = fakeBrain([claimRow(storedClaimAm({ standing }))]);
    const notes = createClaimNotes({ brain, commit: fakeCommit() });
    const result = await notes.update('note-fixture-1', { standing: { ...standing } }, { writer: CLAIM_LOOP_WRITER });
    assert.equal(result.ok, true);
    assert.equal(result.changed, false);
  });

  it('refuses every non-standing change to a stated claim with stated_rule_immutable', async () => {
    const patches = [
      { summary: 'Prefer short words.' },
      { basis: measureBasis() },
      { payload: { follow: 'long' } },
      { applies_when: { surface: 'email' } },
      { key: 'fixture_notes/chat/terse/stated/zzzzzzzzzzzz' },
    ];
    for (const patch of patches) {
      const brain = fakeBrain([claimRow(storedClaimAm())]);
      const commit = fakeCommit();
      const notes = createClaimNotes({ brain, commit });
      const result = await notes.update('note-fixture-1', patch, { writer: CLAIM_LOOP_WRITER });
      assert.deepEqual(result, { ok: false, reason: 'stated_rule_immutable' }, JSON.stringify(patch));
      assert.equal(commit.calls.length, 0);
    }
  });

  it('sends a learned claim’s content patch through the store as a correction', async () => {
    const row = claimRow(storedClaimAm({
      key: `${DOMAIN}/chat/terse/measured/median_words_per_reply`,
      origin: 'measured',
      summary: 'Aim for 9 words a reply across 12 episodes.',
      basis: measureBasis(),
    }));
    const commit = fakeCommit();
    const notes = createClaimNotes({ brain: fakeBrain([row]), commit });
    const result = await notes.update('note-fixture-1', {
      basis: measureBasis({ value: 11 }), summary: 'Aim for 11 words a reply across 12 episodes.',
    }, { writer: CLAIM_LOOP_WRITER });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(commit.calls.length, 1);
    assert.equal(commit.calls[0].action, 'correct');
    assert.equal(commit.calls[0].id, 'note-fixture-1');
    assert.equal(commit.calls[0].expected_revision, 1);
    assert.equal(commit.calls[0].note.basis.measures[0].value, 11);
    assert.equal(commit.calls[0].note.summary, 'Aim for 11 words a reply across 12 episodes.');
  });

  it('refuses a patch field the contract does not name, and one that changes nothing', async () => {
    const row = claimRow(storedClaimAm({ origin: 'measured', basis: measureBasis() }));
    const notes = createClaimNotes({ brain: fakeBrain([row]), commit: fakeCommit() });
    assert.deepEqual(
      await notes.update('note-fixture-1', { domain: 'somewhere' }, { writer: CLAIM_LOOP_WRITER }),
      { ok: false, reason: 'invalid_patch' },
    );
    assert.deepEqual(
      await notes.update('note-fixture-1', {}, { writer: CLAIM_LOOP_WRITER }),
      { ok: false, reason: 'invalid_patch' },
    );
    assert.deepEqual(
      await notes.update('note-fixture-9', { standing: null }, { writer: CLAIM_LOOP_WRITER }),
      { ok: false, reason: 'not_found' },
    );
  });

  it('lists and transitions stored claims through the brain binding', async () => {
    const rows = [
      claimRow(storedClaimAm(), { id: 'note-fixture-1' }),
      claimRow(storedClaimAm({ key: 'other', domain: 'other_domain' }), { id: 'note-fixture-2' }),
      claimRow(storedClaimAm({ key: 'gone' }), { id: 'note-fixture-3', status: 'retracted' }),
    ];
    const brain = fakeBrain(rows);
    const notes = createClaimNotes({ brain, commit: fakeCommit() });
    const listed = notes.listClaimNotes({ domain: DOMAIN });
    assert.equal(listed.ok, true);
    // Only the fixture domain's own kept statuses, never the retracted row and never another domain.
    assert.deepEqual(listed.notes.map((note) => note.id), ['note-fixture-1']);
    assert.equal(listed.notes[0].domain, DOMAIN);
    assert.equal(listed.notes[0].origin, 'stated');
    assert.equal(listed.notes[0].key, 'fixture_notes/chat/terse/stated/abc123');
    assert.deepEqual(notes.listClaimNotes({ statuses: ['retracted'] }).notes.map((note) => note.id), ['note-fixture-3']);

    assert.deepEqual(notes.setStatus('note-fixture-1', 'disputed'), { ok: true, id: 'note-fixture-1', status: 'disputed', changed: true });
    assert.equal(brain.calls.status.length, 1);
    assert.deepEqual(notes.setStatus('note-fixture-1', 'disputed'), { ok: true, id: 'note-fixture-1', status: 'disputed', changed: false });
    assert.deepEqual(notes.setStatus('note-fixture-1', 'candidate'), { ok: false, reason: 'invalid_status' });
    assert.deepEqual(notes.setStatus('note-fixture-3', 'active'), { ok: false, reason: 'not_active' });
    assert.deepEqual(notes.setStatus('note-fixture-9', 'active'), { ok: false, reason: 'not_found' });
  });

  it('supersedes claims only into a successor of their own kind', async () => {
    const stated = claimRow(storedClaimAm(), { id: 'note-fixture-1' });
    const learned = claimRow(storedClaimAm({ origin: 'measured', basis: measureBasis() }), { id: 'note-fixture-2' });
    const learnedSuccessor = claimRow(storedClaimAm({ origin: 'measured', basis: measureBasis() }), { id: 'note-fixture-3' });
    const brain = fakeBrain([stated, learned, learnedSuccessor]);
    const notes = createClaimNotes({ brain, commit: fakeCommit() });
    assert.deepEqual(
      notes.supersedeInto(['note-fixture-1'], 'note-fixture-3'),
      { ok: false, reason: 'stated_rule_immutable' },
    );
    assert.deepEqual(notes.supersedeInto(['note-fixture-2'], 'note-fixture-3'), {
      ok: true, superseded: ['note-fixture-2'], superseded_by: 'note-fixture-3',
    });
    assert.equal(brain.calls.status.length, 1);
    assert.deepEqual(notes.supersedeInto([], 'note-fixture-3'), { ok: false, reason: 'invalid_id' });
    assert.deepEqual(notes.supersedeInto(['note-fixture-9'], 'note-fixture-3'), { ok: false, reason: 'not_found' });
  });
});

// ── The registry lives where the door can reach it ─────────────────────────────────────────
describe('registry', () => {
  it('returns the registered fixture domain and nothing for an unknown name', () => {
    assert.equal(getClaimDomain(DOMAIN).name, DOMAIN);
    assert.equal(getClaimDomain('nope'), null);
    assert.equal(getClaimDomain(null), null);
    assert.deepEqual(listClaimDomains().map((def) => def.name), [DOMAIN]);
  });

  it('freezes the registered entry and the floor defaults', () => {
    const def = getClaimDomain(DOMAIN);
    assert.equal(Object.isFrozen(def), true);
    assert.deepEqual({ ...def.floors }, { ...DEFAULT_FLOORS });
  });

  it('is re-exported, with the built-in registration, from memory/claim-domains.js', () => {
    assert.equal(typeof registerBuiltInClaimDomains, 'function');
    // The ONE built-in domain is `writing`, registered beside this file's fixture. It is not
    // a claim domain (its `noteType` is `'writing'`, and `runClaimLoop` skips every non-`claim`
    // domain), so it neither shadows nor joins the fixture's own registry entry.
    assert.deepEqual(registerBuiltInClaimDomains(), ['writing']);
    assert.deepEqual(listClaimDomains().map((def) => def.name), [DOMAIN, 'writing']);
    assert.equal(getClaimDomain('writing').noteType, 'writing');
  });

  it('is emptied by the test reset', () => {
    _resetClaimDomainsForTest();
    assert.deepEqual(listClaimDomains(), []);
    assert.equal(validateClaimNote(measuredNote(), LOOP).reason, 'unknown_domain');
    registerClaimDomain(fixtureDomain());
  });
});

// ── the REAL door: a stated claim is writable ─────────────────────────────────────
// WHAT THIS PROVES. A claim's stored row scope is global/owner, but its REACH is its domain plus the
// facet values in `applies_when` — never a phrase inside the owner's own sentence. The shared reach
// guard grants a global scope only to an assertion that literally generalises ("across all sessions",
// …), so before the proof scope existed a stated claim was refused at the door with
// `global_not_generalized` and no owner could ever write one. The door now proves a stated claim under
// `CLAIM_PROOF_SCOPE` (brain/agent-memory-claims.js#claimStatedProof), exactly as a stated writing rule
// is proved under `WRITING_PROOF_SCOPE`. These four cases are the ones only the real door can show.
//
// The fixture brain is tests/helpers/temp-brain-db.js (`cloneDb`) — a byte copy of the migrated
// template, never the live data dir, no port, no sleep — and the write rides the production seam
// (`brainWrite('commitAgentMemory', …)`). The source row is a plain `memories` insert, the same fixture
// shape tests/writing-inventory.test.js seeds with.
const OWNER_TEXT = 'Aim for nine words a reply when the surface is chat and the tone is terse.';
const DOOR_SESSION = 'wp0-door-session';

function doorContext() {
  // The caller's ordinary identity: a claim's stored scope is global/owner by construction, so the
  // caller never needs (and never gets) a global grant.
  return { session_id: DOOR_SESSION, repository_id: null, allow_global: false, native_memory: null };
}

// One owner-attributed source row plus the evidence reference the door proves the claim against.
function ownerSource(id, content) {
  const inserted = db.prepare(
    'INSERT INTO memories (id, source, source_id, memory_type, direction, content, content_raw, metadata, timestamp)'
    + ' VALUES (?, ?, NULL, ?, NULL, ?, NULL, NULL, ?)',
  ).run(id, 'memda-chat', 'user_message', content, '2026-11-18T10:00:00.000Z');
  assert.equal(inserted.changes, 1, 'the fixture source row must be seeded');
  return [{ source_id: id, revision: hashSourceContent(content), role: 'user', quote: content }];
}

function statedClaimNote(overrides = {}) {
  const note = {
    type: CLAIM_TYPE,
    domain: DOMAIN,
    applies_when: { surface: 'chat', tone: 'terse' },
    origin: 'stated',
    summary: OWNER_TEXT,
    body: OWNER_TEXT,
    payload: null,
    basis: null,
    ...overrides,
  };
  if (note.key === undefined) {
    note.key = claimKey({
      domain: note.domain,
      appliesWhen: note.applies_when,
      origin: note.origin,
      slot: claimSlot({ origin: note.origin, body: note.body, summary: note.summary, basis: note.basis }),
    });
  }
  return note;
}

function doorWrite(note, evidence) {
  return brainWrite('commitAgentMemory', { action: 'remember', note, evidence, context: doorContext() });
}

// The stored overlay, read straight off the row the door wrote (the same reader the claims module uses).
function storedOverlay(id) {
  const row = db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id);
  assert.ok(row, `the claim row ${id} must exist`);
  return JSON.parse(row.metadata_json).agent_memory;
}

let tmpDir = null;
let db = null;

// The brain's write-audit JSONL stream opens lazily on the first write and is torn down by its
// `closeDb()` — which this file cannot call (it never requires the brain module directly, so that it
// stays in the cheap unit tier) and whose close is fire-and-forget anyway. An inline `fs.rmSync` of the
// fixture dir can therefore unlink it before that stream has drained (the `write-audit ENOENT` this
// project has hit before). The handle is still closed synchronously in `after()`; only the directory
// removal waits for the process to drain — the sanctioned pattern of
// tests-integration/memory-maintenance-queries.test.js.
const fixtureDirs = new Set();
process.once('exit', () => {
  for (const dir of fixtureDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a temp fixture dir */ }
  }
});

describe('door: a STATED claim written through the real write door', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wp0-door-'));
    fixtureDirs.add(tmpDir);
    db = cloneDb(tmpDir);
    _resetClaimDomainsForTest();
    registerClaimDomain(fixtureDomain());
  });

  after(() => {
    try { if (db) db.close(); } catch { /* expected: the fixture handle may already be closed */ }
    _resetClaimDomainsForTest();
  });

  it('(i) writes with origin stated and a global/owner row scope, despite no generalization phrase', async () => {
    const result = await doorWrite(statedClaimNote(), ownerSource('mem-fixture-claim-1', OWNER_TEXT));
    assert.equal(result.ok, true, `a stated claim must be writable: ${JSON.stringify(result)}`);
    assert.equal(result.changed, true);
    assert.equal(result.status, 'active');
    assert.equal(typeof result.id, 'string');

    const am = storedOverlay(result.id);
    assert.equal(am.type, 'claim');
    assert.equal(am.origin, 'stated');
    assert.deepEqual(am.scope, { kind: 'global', id: 'owner' });
    assert.equal(am.domain, DOMAIN);
    assert.deepEqual(am.applies_when, { surface: 'chat', tone: 'terse' });
    assert.equal(am.basis, null);
    assert.equal(am.scope_verified, true);
  });

  it('(ii) replays as changed:false rather than writing a second row', async () => {
    const key = 'fixture_notes/chat/terse/stated/replay-fixture';
    const evidence = ownerSource('mem-fixture-claim-2', OWNER_TEXT);
    const first = await doorWrite(statedClaimNote({ key }), evidence);
    assert.equal(first.ok, true, `the fixture claim must be stored: ${JSON.stringify(first)}`);
    assert.equal(first.changed, true);

    const replay = await doorWrite(statedClaimNote({ key }), evidence);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.changed, false);
    assert.equal(replay.id, first.id, 'the replay answers with the row that was kept');
    const rows = db.prepare(
      "SELECT COUNT(*) AS n FROM knowledge WHERE json_extract(metadata_json,'$.agent_memory.key') = ?",
    ).get(key);
    assert.equal(rows.n, 1, 'a replay never becomes a second row');
  });

  it('(iii) refuses a summary the source does not carry, with the fidelity reason', async () => {
    const refused = await doorWrite(
      statedClaimNote({
        key: 'fixture_notes/chat/terse/stated/unsupported-fixture',
        summary: 'Always end with a question',
        body: 'Always end with a question',
      }),
      ownerSource('mem-fixture-claim-3', OWNER_TEXT),
    );
    assert.equal(refused.ok, false);
    // The phrase is a real sentence, just not the owner's: the shared fidelity check refuses it.
    assert.equal(refused.reason, 'assertion_content_mismatch');
    const stored = db.prepare(
      "SELECT COUNT(*) AS n FROM knowledge WHERE json_extract(metadata_json,'$.agent_memory.key') = ?",
    ).get('fixture_notes/chat/terse/stated/unsupported-fixture');
    assert.equal(stored.n, 0, 'a refused claim is never stored');
  });

  it('(iv) takes a standing-only update and refuses any other patch on the row it wrote', async () => {
    const written = await doorWrite(
      statedClaimNote({
        key: 'fixture_notes/chat/terse/stated/standing-fixture',
        summary: 'Ask for the short version first',
        body: 'Ask for the short version first',
      }),
      ownerSource('mem-fixture-claim-4', 'Ask for the short version first'),
    );
    assert.equal(written.ok, true, JSON.stringify(written));
    const before = storedOverlay(written.id);

    // The facade reads through the same store; only the write seams are the caller's.
    const notes = createClaimNotes({
      commit: (options) => brainWrite('commitAgentMemory', options),
      brain: {
        getKnowledge: (id) => db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id) || null,
        getDb: () => db,
      },
    });

    const standing = {
      state: 'contested',
      for: 2,
      against: 8,
      since: '2026-11-19T00:00:00.000Z',
      computed_at: '2026-11-19T06:00:00.000Z',
    };
    const updated = await notes.update(written.id, { standing });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.changed, true);
    const after = storedOverlay(written.id);
    assert.deepEqual(after.standing, standing);
    // The owner's own words are untouched by a standing write.
    assert.equal(after.summary, before.summary);
    assert.equal(after.body, before.body);
    assert.equal(after.key, before.key);

    const refused = await notes.update(written.id, { summary: 'A different sentence entirely' });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'stated_rule_immutable');
    assert.equal(storedOverlay(written.id).summary, before.summary, 'the refusal stored nothing');
  });

  it('(v) refuses `supersedes` on a non-stated write, so the owner’s rule keeps its guard', async () => {
    const stated = await doorWrite(
      statedClaimNote({ key: 'fixture_notes/chat/terse/stated/r5-guard', payload: { follow: 'long' } }),
      ownerSource('mem-fixture-claim-5', OWNER_TEXT),
    );
    assert.equal(stated.ok, true, `the owner claim must be stored: ${JSON.stringify(stated)}`);
    const statedRow = () => db.prepare('SELECT status FROM knowledge WHERE id = ?').get(stated.id);
    assert.equal(statedRow().status, 'active');

    // The loop's induced claim for the same situation, naming the owner's row in `supersedes` — the
    // one thing only the owner's own write may carry. Before the fix this list took the stated
    // row out of the conflict set and the write was accepted.
    const raw = inducedNote({ key: 'fixture_notes/chat/terse/induced/r5-guard', payload: { follow: 'short' } });
    const induced = { type: CLAIM_TYPE, ...raw, body: raw.summary };
    const bypass = await brainWrite('commitAgentMemory', {
      action: 'remember',
      note: induced,
      evidence: ownerSource('mem-fixture-claim-6', OWNER_TEXT),
      context: { ...doorContext(), writer: 'claim-loop', supersedes: [stated.id] },
    });
    assert.equal(bypass.ok, false, JSON.stringify(bypass));
    assert.equal(bypass.reason, 'supersedes_requires_stated');
    assert.equal(statedRow().status, 'active', 'the owner’s rule is still active');

    // …and the owner's rule still refuses that write the ordinary way: the guard was never lifted.
    const plain = await brainWrite('commitAgentMemory', {
      action: 'remember',
      note: induced,
      evidence: ownerSource('mem-fixture-claim-7', OWNER_TEXT),
      context: { ...doorContext(), writer: 'claim-loop' },
    });
    assert.equal(plain.ok, false, JSON.stringify(plain));
    assert.equal(plain.reason, 'conflicts_with_stated');
    assert.equal(statedRow().status, 'active');
  });
});
