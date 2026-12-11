'use strict';

// The claims/evidence loop: where built-in claim
// domains are defined and registered.
//
// The registry itself lives in packages/agent/brain/agent-memory-claims.js (so the write door can validate a
// claim without a brain → memory import); this module re-exports it and is the ONE place a built-in
// domain is declared.
//
// THE ONE BUILT-IN DOMAIN IS `writing`. It is declared here so the registry is the one
// place any process reads a domain from, and so the domain contract test checks it. It is NOT a claim
// domain: its `noteType` is `'writing'`, and `runClaimLoop` SKIPS every registered domain whose
// `noteType` is not `'claim'` (memory/claim-loop.js) — the writing-rules job keeps its own name,
// descriptor, schedule, rows and steps (`memory/writing-rules.js#refreshWritingRules`,
// `#writingRulesJobDescriptor`; the scope decision is recorded in `memory/claim-harness.js`).
// Its three loop steps therefore never run: they are thin adapters over the writing job's own steps
// (`_runSurface`'s checkpoint, `maintainRules` and `_profileText`'s renderer) that throw a clear
// `writing_runs_on_its_own_job` if the claim loop is ever pointed at them.
//
// A later package's model-fit domain is the next one declared here; until then
// `listClaimDomains()` holds exactly the writing domain, which the loop skips — so an install that has
// registered nothing else still runs nothing.

const {
  registerClaimDomain, getClaimDomain, listClaimDomains,
} = require('../brain/agent-memory-claims');
// The writing domain's closed vocabulary and its two floors are the WRITING module's own values (the
// pair surfaces `lib/exemplar-text.js#PAIR_SURFACES` it rules over, and `MIN_SUPPORT`/
// `MIN_DECIDED_PAIRS` — the bar a learned writing rule must clear), never copies restated here.
const { SURFACES, MIN_SUPPORT, MIN_DECIDED_PAIRS } = require('../brain/agent-memory-writing');

const WRITING_DOMAIN = 'writing';
// A domain whose `noteType` is not `'claim'` runs on its own job; a loop step reached anyway
// fails loudly rather than half-running a writing step with a claim loop's context.
const OWN_JOB_ERROR = 'writing_runs_on_its_own_job';

/** The one loud refusal every writing-domain loop step makes (they are never invoked by the loop). */
function _ownJob() {
  throw new Error(OWN_JOB_ERROR);
}

/**
 * The `writing` domain: the surface vocabulary and floors of the writing-rules job, with its own job's
 * steps left where they live.
 *
 * @returns {object} a definition `registerClaimDomain` accepts
 */
function writingDomain() {
  return {
    name: WRITING_DOMAIN,
    // Writing is not a claim domain. This is the field that keeps the claim loop off its rows.
    noteType: 'writing',
    // The closed vocabulary is `SURFACES` (`chat`, `email`, `text`, `document`); the facet is the
    // surface a rule governs.
    facets: ['surface'],
    facetValue: (facet, value) => facet === 'surface' && SURFACES.includes(value),
    // The writing job's own floors (`brain/agent-memory-writing.js`); the registry fills the claim-only
    // floors (`minEpisodes`/`minSessions`) with its defaults, which nothing reads for this domain.
    floors: { minSupport: MIN_SUPPORT, minDecided: MIN_DECIDED_PAIRS },
    // Steps 1/2/4 of the writing job: its checkpoint comparison, its re-proof and its renderer all
    // live in `memory/writing-rules.js` and run there. These adapters exist only so the registry holds
    // a complete definition; the claim loop skips this domain, so they are never called.
    checkpoint: _ownJob,
    reprove: _ownJob,
    render: _ownJob,
  };
}

/**
 * Register the built-in claim domains for this process.
 *
 * Idempotent by construction: a domain registers its own definition here, and re-registering replaces
 * the previous entry with an identical one.
 *
 * @returns {string[]} the names registered by this call
 */
function registerBuiltInClaimDomains() {
  const registered = [];
  // Each built-in domain is added here as `registerClaimDomain({ name: …, facets: […], … })`; the
  // names collected below are the ones this call registered.
  registerClaimDomain(writingDomain());
  registered.push(WRITING_DOMAIN);
  return registered;
}

module.exports = {
  registerClaimDomain,
  getClaimDomain,
  listClaimDomains,
  registerBuiltInClaimDomains,
};
