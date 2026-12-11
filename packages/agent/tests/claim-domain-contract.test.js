'use strict';

// A domain is a contract, and this file is the one place that refuses a definition that cannot serve
// as one.
//
// It iterates `listClaimDomains()` — every domain any process registered — and checks each CLAIM domain
// (`noteType: 'claim'`) against the contract the loop depends on: a name, a non-empty facet vocabulary
// in a declared order, a per-facet closed-vocabulary check, the three async steps and the renderer, and
// the four floors. It also proves the two failure modes named below: a registration missing
// `checkpoint`/`reprove`/`render` or declaring no facets is refused, and a domain whose rendered text
// carries a number its own basis does not hold is a domain bug this file can see (the numeric rule
// lives in the module; this is the contract-level view of it).
//
// Adds the one built-in domain, `writing`, registered BESIDE the fixture. It is not a claim
// domain (`noteType: 'writing'`, skipped by `runClaimLoop` and run on its own job), so the per-domain
// contract above applies to claim domains and the writing domain is asserted on its own terms — its
// name, noteType, facets, closed vocabulary and its own-job refusal.
//
// No brain, no port, no clock, no process.env: this is the pure contract plus fixtures built here. The
// fixture ids are made up (`fixture_notes`, `fixture_capability`) and are never copied from an install.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const claim = require('../brain/agent-memory-claims');
const claimDomains = require('../memory/claim-domains');

const {
  registerClaimDomain, getClaimDomain, listClaimDomains, _resetClaimDomainsForTest,
  validateClaimNote, claimKey, claimSlot,
} = claim;
// The ONE numeral reader (the writing module owns it; the claim contract reuses it rather than
// spelling the rule twice), and the writing domain's own vocabulary and floors (the facet
// vocabulary and floors the writing job rules by, never copies restated in the domain).
const { numeralsIn, SURFACES, MIN_SUPPORT, MIN_DECIDED_PAIRS } = require('../brain/agent-memory-writing');
const { registerBuiltInClaimDomains } = claimDomains;

const FIXTURE = 'fixture_capability';
const FACETS = ['surface', 'needs'];

// A complete, well-formed domain: the declared shape, with nothing optional supplied.
function goodDomain(overrides = {}) {
  return {
    name: FIXTURE,
    facets: FACETS,
    facetValue: (facet, value) => {
      if (facet === 'surface') return ['chat', 'email'].includes(value);
      if (facet === 'needs') return ['few', 'many'].includes(value);
      return false;
    },
    checkpoint: async () => ({ fingerprint: 'fingerprint-fixture-capability-1' }),
    reprove: async () => [],
    render: (note) => `Use ${note.basis.measures[0].value} steps when the surface is ${note.applies_when.surface}.`,
    ...overrides,
  };
}

function measuredClaim(overrides = {}) {
  const basis = {
    kind: 'measure',
    population: { episodes: 8, sessions: 3 },
    measures: [{ name: 'steps', value: 4, n: 8 }],
    method: 'fixture_count',
    computed_at: '2026-11-18T00:00:00.000Z',
  };
  return {
    key: 'fixture_capability/chat//measured/steps',
    domain: FIXTURE,
    applies_when: { surface: 'chat' },
    origin: 'measured',
    summary: 'Use 4 steps on chat.',
    payload: { steps: 4 },
    basis,
    ...overrides,
  };
}

before(() => {
  _resetClaimDomainsForTest();
});

after(() => {
  _resetClaimDomainsForTest();
});

describe('registerClaimDomain refuses a definition that is not a contract', () => {
  it('refuses a missing name', () => {
    assert.throws(() => registerClaimDomain(goodDomain({ name: '' })), /name/);
    assert.throws(() => registerClaimDomain(goodDomain({ name: undefined })), /name/);
    assert.throws(() => registerClaimDomain(null), /definition object/);
  });

  it('refuses an empty or malformed facet list', () => {
    assert.throws(() => registerClaimDomain(goodDomain({ facets: [] })), /facets/);
    assert.throws(() => registerClaimDomain(goodDomain({ facets: undefined })), /facets/);
    assert.throws(() => registerClaimDomain(goodDomain({ facets: ['surface', ''] })), /facet/);
    assert.throws(() => registerClaimDomain(goodDomain({ facets: ['surface', 7] })), /facet/);
  });

  it('refuses a definition missing any of the four required steps', () => {
    for (const step of ['facetValue', 'checkpoint', 'reprove', 'render']) {
      assert.throws(() => registerClaimDomain(goodDomain({ [step]: undefined })), new RegExp(step));
      assert.throws(() => registerClaimDomain(goodDomain({ [step]: 'not a function' })), new RegExp(step));
    }
  });

  it('refuses a floor that is not a non-negative number, and leaves the registry untouched', () => {
    assert.throws(() => registerClaimDomain(goodDomain({ floors: { minEpisodes: 'many' } })), /floor/);
    assert.throws(() => registerClaimDomain(goodDomain({ floors: { minSupport: -1 } })), /floor/);
    assert.deepEqual(listClaimDomains(), []);
  });
});

describe('registry behaviour', () => {
  it('defaults the floors and keeps a declared override', () => {
    const def = registerClaimDomain(goodDomain());
    assert.deepEqual({ ...def.floors }, { minEpisodes: 3, minSessions: 2, minSupport: 0.6, minDecided: 10 });
    assert.equal(def.noteType, 'claim');
    const overridden = registerClaimDomain(goodDomain({ name: 'fixture_other', floors: { minEpisodes: 5 } }));
    assert.equal(overridden.floors.minEpisodes, 5);
    assert.equal(overridden.floors.minDecided, 10);
    _resetClaimDomainsForTest();
  });

  it('replaces an earlier registration of the same name and returns a frozen entry', () => {
    const first = registerClaimDomain(goodDomain({ checkpoint: async () => ({ fingerprint: 'one' }) }));
    const second = registerClaimDomain(goodDomain({ checkpoint: async () => ({ fingerprint: 'two' }) }));
    assert.equal(second.checkpoint === first.checkpoint, false);
    assert.equal(Object.isFrozen(second), true);
    assert.equal(getClaimDomain(FIXTURE).checkpoint, second.checkpoint);
    assert.equal(listClaimDomains().length, 1);
  });

  it('keeps the optional loop steps only when they are functions', () => {
    const def = registerClaimDomain(goodDomain({ conflicts: 'nope', subjectVersion: () => 'v1' }));
    assert.equal(def.conflicts, null);
    assert.equal(typeof def.subjectVersion, 'function');
    assert.equal(def.propose, null);
    assert.equal(def.situationOf, null);
    assert.equal(def.examples, null);
  });

  it('registers the one built-in domain, and re-exports the registry', () => {
    _resetClaimDomainsForTest();
    assert.deepEqual(listClaimDomains(), []);
    assert.deepEqual(registerBuiltInClaimDomains(), ['writing']);
    assert.deepEqual(listClaimDomains().map((def) => def.name), ['writing']);
    assert.equal(claimDomains.getClaimDomain, getClaimDomain);
    assert.equal(claimDomains.listClaimDomains, listClaimDomains);
    assert.equal(claimDomains.registerClaimDomain, registerClaimDomain);
  });
});

describe('the contract every registered CLAIM domain holds to', () => {
  // The built-in `writing` domain is registered BESIDE the fixture one and is not a
  // claim domain (`noteType: 'writing'`), so the per-domain contract below — the steps, the floors, the
  // renderer's own numbers — is the one every `noteType: 'claim'` domain holds to. The writing domain
  // is asserted on its own terms in the block after this one.
  const claimDomainsOnly = () => listClaimDomains().filter((def) => def.noteType === 'claim');

  before(() => {
    _resetClaimDomainsForTest();
    registerBuiltInClaimDomains();
    registerClaimDomain(goodDomain());
  });

  after(() => {
    _resetClaimDomainsForTest();
  });

  it('declares a name, an ordered non-empty facet list and the required steps', () => {
    const domains = claimDomainsOnly();
    assert.equal(domains.length, 1);
    for (const def of domains) {
      assert.equal(typeof def.name, 'string');
      assert.equal(def.name.length > 0, true);
      assert.equal(Array.isArray(def.facets), true);
      assert.equal(def.facets.length > 0, true);
      assert.equal(new Set(def.facets).size, def.facets.length, `${def.name}: facets must be distinct`);
      for (const step of ['facetValue', 'checkpoint', 'reprove', 'render']) {
        assert.equal(typeof def[step], 'function', `${def.name}: ${step} must be a function`);
      }
      for (const floor of ['minEpisodes', 'minSessions', 'minSupport', 'minDecided']) {
        assert.equal(Number.isFinite(def.floors[floor]), true, `${def.name}: ${floor} must be a number`);
      }
    }
  });

  it('answers its own vocabulary check for every declared facet and no other', () => {
    for (const def of claimDomainsOnly()) {
      for (const facet of def.facets) {
        assert.equal(typeof def.facetValue(facet, 'definitely-not-a-value-xyz'), 'boolean');
      }
      assert.equal(def.facetValue('not_a_facet', 'chat'), false);
    }
  });

  it('builds a key whose facet values are spelled in the declared order', () => {
    for (const def of claimDomainsOnly()) {
      const appliesWhen = {};
      for (const facet of [...def.facets].reverse()) appliesWhen[facet] = `value-${facet}`;
      const slot = 'slot-fixture-1';
      const key = claimKey({ domain: def.name, appliesWhen, origin: 'measured', slot });
      const values = def.facets.map((facet) => `value-${facet}`);
      assert.equal(key, `${def.name}/${values.join('/')}/measured/${slot}`);
      assert.equal(claimSlot({ origin: 'measured', basis: { measures: [{ name: 'steps' }] } }), 'steps');
    }
  });

  it('renders text whose every number its own basis holds, and accepts the claim that produced it', () => {
    for (const def of claimDomainsOnly()) {
      const note = measuredClaim();
      const rendered = def.render(note);
      assert.equal(typeof rendered, 'string');
      const allowed = new Set();
      for (const token of numeralsIn(JSON.stringify(note.basis))) allowed.add(String(Number(token)));
      for (const token of numeralsIn(rendered)) {
        assert.equal(allowed.has(String(Number(token))), true,
          `${def.name}: rendered text names ${token}, which its basis does not hold`);
      }
      const accepted = validateClaimNote(note, { writer: 'claim-loop' });
      assert.equal(accepted.ok, true, `${def.name}: ${JSON.stringify(accepted)}`);
    }
  });

  it('refuses a claim whose domain is not registered, so a domain is not optional', () => {
    assert.equal(validateClaimNote(measuredClaim({ domain: 'fixture_missing' }), { writer: 'claim-loop' }).reason,
      'unknown_domain');
  });
});

describe('the built-in `writing` domain', () => {
  before(() => {
    _resetClaimDomainsForTest();
    registerBuiltInClaimDomains();
  });

  after(() => {
    _resetClaimDomainsForTest();
  });

  it('declares its name, noteType, facets and closed vocabulary', () => {
    const def = getClaimDomain('writing');
    assert.ok(def, 'the writing domain is registered');
    assert.equal(def.name, 'writing');
    assert.equal(def.noteType, 'writing');
    assert.deepEqual([...def.facets], ['surface']);
    for (const surface of SURFACES) assert.equal(def.facetValue('surface', surface), true, surface);
    for (const value of ['slack_dm', 'not-a-surface', '']) assert.equal(def.facetValue('surface', value), false, value);
    assert.equal(def.facetValue('not_a_facet', 'chat'), false);
    // Its floors are the writing job's own two, never a copy.
    assert.equal(def.floors.minSupport, MIN_SUPPORT);
    assert.equal(def.floors.minDecided, MIN_DECIDED_PAIRS);
  });

  it('keeps the claim loop off its rows: every loop step refuses with its own-job code', () => {
    const def = getClaimDomain('writing');
    for (const step of ['checkpoint', 'reprove', 'render']) {
      assert.equal(typeof def[step], 'function', `${step} must be a function`);
      assert.throws(() => def[step]({}), /writing_runs_on_its_own_job/, `${step} must refuse`);
    }
  });

  it('registers idempotently, replacing its own definition with an identical one', () => {
    assert.deepEqual(registerBuiltInClaimDomains(), ['writing']);
    assert.deepEqual(listClaimDomains().map((d) => d.name), ['writing']);
  });
});
