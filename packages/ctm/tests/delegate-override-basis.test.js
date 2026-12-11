'use strict';

// @test-inputs: ../lib/session-create/delegate-override-basis.js ../lib/program/grants.js ../lib/program/membership.js ../lib/program/store-read.js ../lib/env-flags.js

// the override-basis gate. A lead's explicit model/route that DIFFERS from its champion (the folded
// stored pick) launches only with a basis it cannot have authored itself: the owner's own words
// (attested by grants.js#matchOwnerWordsRow over the owner-evidence rows), an active owner ruling
// naming the pair, or a champion Memda reports as unservable. Everything else is 409
// override_unbased and no worker row; a broken evidence read is 503 and never an allow.
//
// Tier: unit. Every reader is injected through `deps`, so there is no store, no clock and no I/O --
// the owner-words reader is ALWAYS `deps.ownerEvidence` (its production binding is the sessions deps
// bag in server/init/14.js; requiring lib/api/session-asks.js here would pull the program/landing
// chain into this module's require graph), and only the program readers self-bind off light
// modules. Process env is written only inside a test body and restored in its finally.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  FLAG, BASIS, OVERRIDE_UNBASED_MESSAGE, championLabel,
  wholeWordRe, familyTokens, overridePhrases, quoteNamesOverride, delegateOverrideBasis,
} = require('../lib/session-create/delegate-override-basis');

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

/** The caller door the route itself uses: only 'lead-1' resolves to a session. */
function deps(extra = {}) {
  return {
    delegateWorker: {
      resolveParentCtmSessionId: (d, input) => (input === 'lead-1'
        ? { parent_ctm_session_id: 'lead-1', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
    },
    ...extra,
  };
}

/** An explicit anthropic-oauth/sonnet-5 call against a servable deepseek champion. */
function overridingBody(overrides = {}) {
  return {
    route_source: 'explicit',
    route: 'anthropic-oauth',
    model: 'claude-sonnet-5',
    champion_route: 'portkey-int-example-modal',
    champion_model: 'deepseek-v4-pro',
    parent_agent_session_id: 'lead-1',
    ...overrides,
  };
}

/** One `productionOwnerEvidence` answer with a single owner-typed row. */
function humanRow(text, extra = {}) {
  return { transcriptRows: [{ text, provenance: 'human', row_ref: 'row-1', at: '2026-11-20T10:00:00.000Z', ...extra }], programmaticSubmissions: [] };
}

// ── the pure phrase rule ─────────────────────────────────────────────────────────────────────────

test('wholeWordRe mirrors grants.js:152 -- a literal is matched whole-word, escaped, never as a pattern', () => {
  assert.equal(wholeWordRe('sonnet').test('use sonnet for this one'), true);
  assert.equal(wholeWordRe('sonnet').test('the sonnets-x route'), false);
  assert.equal(wholeWordRe('sonnet').test('sonnet-5'), true, 'a hyphen is a boundary');
  assert.equal(wholeWordRe('deepseek').test('try to use deepseek'), true);
  assert.equal(wholeWordRe('gpt-5.6-terra').test('put it on gpt-5.6-terra please'), true);
  assert.equal(wholeWordRe('a.b').test('xayb'), false, 'the dot is escaped, not "any character"');
  assert.equal(wholeWordRe('a.b').test('use a.b now'), true);
});

test('familyTokens takes alphabetic runs of 3+, lowercased and de-duplicated (stoplist applied)', () => {
  assert.deepEqual(familyTokens('claude-sonnet-5'), ['sonnet']);
  assert.deepEqual(familyTokens('deepseek-v4-pro'), ['deepseek']);
  assert.deepEqual(familyTokens('gpt-6.1-sol'), ['sol']);
  assert.deepEqual(familyTokens(''), []);
  assert.deepEqual(familyTokens('5 12'), [], 'a bare number can never base anything');
});

// Generic VENDOR/FORMAT/TIER tokens must never carry a model identity on
// their own. "Claude Code" is a product name an owner says constantly; if 'claude' were a family
// token, that sentence would base a sonnet override. Same for 'pro' (deepseek-v4-pro), 'gpt', etc.
test('familyTokens drops the frozen vendor/tier stoplist, keeping distinctive family words', () => {
  const STOP = ['claude', 'anthropic', 'openai', 'gpt', 'pro', 'flash', 'mini', 'max', 'lite',
    'turbo', 'preview', 'latest', 'chat', 'instruct', 'fast', 'thinking', 'code'];
  for (const token of STOP) assert.equal(familyTokens(token).includes(token), false, `${token} must be stopped`);
  // A distinctive family word survives even beside stopped tokens.
  assert.deepEqual(familyTokens('anthropic-claude-sonnet-5'), ['sonnet']);
  assert.deepEqual(familyTokens('openai-gpt-flash-lite'), []);
  for (const keep of ['sonnet', 'opus', 'haiku', 'deepseek', 'sol', 'glm', 'gemini', 'kimi']) {
    assert.equal(familyTokens(keep).includes(keep), true, `${keep} must be kept`);
  }
});

test('overridePhrases names the model, its display name, its family tokens and the route', () => {
  const phrases = overridePhrases({ model: 'claude-sonnet-5', route: 'anthropic-oauth', display: 'Sonnet 5 (oauth)' });
  for (const expected of ['claude-sonnet-5', 'sonnet 5 (oauth)', 'anthropic-oauth', 'sonnet', 'oauth']) {
    assert.ok(phrases.includes(expected), `missing ${expected}: ${JSON.stringify(phrases)}`);
  }
  // The vendor token is NOT a phrase (the stoplist); the full model id still is.
  assert.equal(phrases.includes('claude'), false, 'the vendor token must not be an override phrase');
  assert.equal(new Set(phrases).size, phrases.length, 'de-duplicated');
});

test('phrase matching is case-insensitive and never fires inside a longer word', () => {
  // "try to use deepseek" bases a deepseek-v4-pro override ...
  assert.equal(quoteNamesOverride('try to use deepseek', overridePhrases({ model: 'deepseek-v4-pro', route: 'portkey-int-example-modal' })), true);
  // ... and cannot base a sonnet override, and "sonnet" does not match "sonnets-x".
  assert.equal(quoteNamesOverride('try to use deepseek', overridePhrases({ model: 'claude-sonnet-5', route: 'anthropic-oauth' })), false);
  assert.equal(quoteNamesOverride('run it on sonnets-x', overridePhrases({ model: 'claude-sonnet-5' })), false);
  assert.equal(quoteNamesOverride('Use Opus for the design lane', overridePhrases({ model: 'claude-opus-5' })), true);
  assert.equal(quoteNamesOverride('go ahead', overridePhrases({ model: 'claude-sonnet-5' })), false);
});

test('championLabel renders route:model, whichever half exists', () => {
  assert.equal(championLabel({ route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' }), 'portkey-int-example-modal:deepseek-v4-pro');
  assert.equal(championLabel({ route: '', model: 'sonnet' }), 'sonnet');
  assert.equal(championLabel({ route: 'anthropic-oauth', model: '' }), 'anthropic-oauth');
  assert.equal(championLabel(null), 'the stored pick');
  assert.match(OVERRIDE_UNBASED_MESSAGE({ route: 'r', model: 'm' }), /^This model\/route differs from the owner's stored delegate pick \(r:m\) and has no owner basis\. /);
  assert.match(OVERRIDE_UNBASED_MESSAGE({ route: 'r', model: 'm' }), /Omit model and route\./);
  assert.match(OVERRIDE_UNBASED_MESSAGE({ route: 'r', model: 'm' }), /Do not route around the pick on your own judgment\.$/);
});

// ── the gate: what is NOT an override that needs a basis ─────────────────────────────────────────

test('the gate is a no-op for a non-explicit call, a call with no champion, and a pair EQUAL to the champion', async () => {
  // Not explicit: the champion path is unchanged -- even with words that would otherwise refuse.
  assert.equal(await delegateOverrideBasis(overridingBody({ route_source: 'vendor', owner_words: 'use sonnet' }), deps()), null);
  assert.equal(await delegateOverrideBasis(overridingBody({ route_source: undefined }), deps()), null);
  // No champion reported (an older Memda, a call that never folded): nothing to compare against.
  assert.equal(await delegateOverrideBasis(overridingBody({ champion_route: '', champion_model: '' }), deps()), null);
  // The explicit pair EQUALS the champion -> a no-op override, launches unchanged.
  assert.equal(await delegateOverrideBasis(overridingBody({ route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' }), deps()), null);
  // An absent half equals an empty half, so model-only equality is equality too.
  assert.equal(await delegateOverrideBasis(overridingBody({ route: '', model: 'deepseek-v4-pro', champion_route: '', champion_model: 'deepseek-v4-pro' }), deps()), null);
});

test('CTM_DELEGATE_OVERRIDE_BASIS=0 restores today\'s behaviour for every case', async () => {
  const prior = process.env[FLAG];
  process.env[FLAG] = '0';
  try {
    assert.equal(await delegateOverrideBasis(overridingBody(), deps()), null);
    assert.equal(await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet' }), deps({ ownerEvidence: async () => humanRow('use sonnet') })), null);
    assert.equal(await delegateOverrideBasis(overridingBody({ champion_servable: false }), deps()), null);
  } finally {
    if (prior === undefined) delete process.env[FLAG]; else process.env[FLAG] = prior;
  }
});

// ── no basis at all -> 409, and the message names the champion ───────────────────────────────────

test('an unbased override is 409 override_unbased with the champion filled into the fixed sentence', async () => {
  const answer = await delegateOverrideBasis(overridingBody({ route_reason: 'privacy rule' }), deps());
  assert.equal(answer.status, 409);
  assert.equal(answer.error, 'override_unbased');
  assert.equal(answer.basis_reason, 'no_basis');
  assert.deepEqual(answer.champion, { route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' });
  assert.equal(answer.message, OVERRIDE_UNBASED_MESSAGE({ route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' }));
});

// ── owner_words ──────────────────────────────────────────────────────────────────────────────────

test('owner words in a human row that name the chosen pair launch with basis owner_words and its row_ref', async () => {
  const answer = await delegateOverrideBasis(
    overridingBody({ owner_words: 'use sonnet for this one' }),
    deps({ ownerEvidence: async () => humanRow('please use sonnet for this one', { row_ref: 'row-42' }) }),
  );
  assert.deepEqual(answer, { basis: BASIS.OWNER_WORDS, basis_ref: 'row-42' });
});

test('a family token in the owner\'s own words bases the override, and the display name does too', async () => {
  // "try to use deepseek" bases a deepseek override (here a deepseek-v4-pro-lite on another
  // portkey route, so the pair genuinely differs from the champion and the phrase is a FAMILY token)...
  const deepseek = { route: 'portkey-int-example-modal-2', model: 'deepseek-v4-pro-lite' };
  assert.deepEqual(
    await delegateOverrideBasis(overridingBody({ ...deepseek, owner_words: 'try to use deepseek' }),
      deps({ ownerEvidence: async () => humanRow('try to use deepseek') })),
    { basis: BASIS.OWNER_WORDS, basis_ref: 'row-1' },
  );
  // ... and cannot base a sonnet override: the same words name no sonnet phrase.
  const sonnet = await delegateOverrideBasis(overridingBody({ owner_words: 'try to use deepseek' }),
    deps({ ownerEvidence: async () => humanRow('try to use deepseek') }));
  assert.equal(sonnet.status, 409);
  assert.equal(sonnet.basis_reason, 'quote_names_no_model');

  // The registry display name counts as an override phrase too.
  assert.deepEqual(
    await delegateOverrideBasis(overridingBody({ owner_words: 'run it on Sonnet 5 (oauth)' }),
      deps({
        ownerEvidence: async () => humanRow('run it on Sonnet 5 (oauth)'),
        registryDisplay: (model) => (model === 'claude-sonnet-5' ? 'Sonnet 5 (oauth)' : ''),
      })),
    { basis: BASIS.OWNER_WORDS, basis_ref: 'row-1' },
  );
});

// A quote that only names the VENDOR ("Claude Code") must not base a model override,
// while a quote that names the FAMILY ("sonnet"/"deepseek") must. "go pro" names the tier only.
test('a vendor-only or tier-only quote is quote_names_no_model; a family word bases it', async () => {
  const sonnet = { route: 'anthropic-oauth', model: 'claude-sonnet-5' }; // champion: portkey-int-example-modal/deepseek-v4-pro
  const deepseek = { route: 'portkey-int-example-modal-2', model: 'deepseek-v4-pro' };

  // "use Claude Code for this" mentions the vendor, not the model -> refused, even though it is a real
  // human row and contains the substring 'claude'.
  const claudeCode = await delegateOverrideBasis(overridingBody({ ...sonnet, owner_words: 'use Claude Code for this' }),
    deps({ ownerEvidence: async () => humanRow('use Claude Code for this') }));
  assert.equal(claudeCode.status, 409);
  assert.equal(claudeCode.basis_reason, 'quote_names_no_model');

  // "use sonnet" names the family -> owner_words basis.
  assert.deepEqual(
    await delegateOverrideBasis(overridingBody({ ...sonnet, owner_words: 'use sonnet' }),
      deps({ ownerEvidence: async () => humanRow('use sonnet') })),
    { basis: BASIS.OWNER_WORDS, basis_ref: 'row-1' },
  );

  // "try to use deepseek" names the deepseek family -> bases the deepseek pair.
  assert.deepEqual(
    await delegateOverrideBasis(overridingBody({ ...deepseek, owner_words: 'try to use deepseek' }),
      deps({ ownerEvidence: async () => humanRow('try to use deepseek') })),
    { basis: BASIS.OWNER_WORDS, basis_ref: 'row-1' },
  );

  // "go pro" names the TIER only ('pro' is stopped) -> refused.
  const goPro = await delegateOverrideBasis(overridingBody({ ...deepseek, owner_words: 'go pro' }),
    deps({ ownerEvidence: async () => humanRow('go pro') }));
  assert.equal(goPro.status, 409);
  assert.equal(goPro.basis_reason, 'quote_names_no_model');
});

test('the quote must be human AND name the pair -- every other provenance is 409 with its basis_reason', async () => {
  // A human quote that names no override phrase: the owner said something, just not this model.
  const noPhrase = await delegateOverrideBasis(overridingBody({ owner_words: 'go ahead' }), deps({ ownerEvidence: async () => humanRow('go ahead') }));
  assert.equal(noPhrase.status, 409);
  assert.equal(noPhrase.basis_reason, 'quote_names_no_model');

  // Not found anywhere: the lead quoted words that exist in no row.
  const notFound = await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet' }),
    deps({ ownerEvidence: async () => ({ transcriptRows: [{ text: 'unrelated words', provenance: 'human', row_ref: 'row-9' }], programmaticSubmissions: [] }) }));
  assert.equal(notFound.status, 409);
  assert.equal(notFound.basis_reason, 'quote_not_found');

  // Found, but only on a non-human row (an agent turn, a tool result).
  const notHuman = await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet' }),
    deps({ ownerEvidence: async () => ({ transcriptRows: [{ text: 'use sonnet', provenance: 'assistant', row_ref: 'row-3' }], programmaticSubmissions: [] }) }));
  assert.equal(notHuman.status, 409);
  assert.equal(notHuman.basis_reason, 'not_human');

  // Found on a human row CTM itself produced from a programmatic submission (an EM lane message).
  const programmatic = await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet' }),
    deps({
      ownerEvidence: async () => ({
        transcriptRows: [{ text: 'use sonnet', provenance: 'human', row_ref: 'row-4', at: '2026-11-20T10:00:00.000Z' }],
        programmaticSubmissions: [{ text: 'use sonnet', at: '2026-11-20T10:00:00.000Z' }],
      }),
    }));
  assert.equal(programmatic.status, 409);
  assert.equal(programmatic.basis_reason, 'programmatic_match');
});

test('the 409 body carries the champion and the fixed message on every refusal reason', async () => {
  const cases = [
    { reason: 'quote_not_found', body: { owner_words: 'use sonnet' }, evidence: async () => ({ transcriptRows: [{ text: 'unrelated', provenance: 'human', row_ref: 'row-9' }], programmaticSubmissions: [] }) },
    { reason: 'not_human', body: { owner_words: 'use sonnet' }, evidence: async () => ({ transcriptRows: [{ text: 'use sonnet', provenance: 'assistant', row_ref: 'row-9' }], programmaticSubmissions: [] }) },
    { reason: 'programmatic_match', body: { owner_words: 'use sonnet' }, evidence: async () => ({ transcriptRows: [{ text: 'use sonnet', provenance: 'human', row_ref: 'row-9', at: '2026-11-20T10:00:00.000Z' }], programmaticSubmissions: [{ text: 'use sonnet', at: '2026-11-20T10:00:00.000Z' }] }) },
    { reason: 'quote_names_no_model', body: { owner_words: 'go ahead' }, evidence: async () => humanRow('go ahead') },
    { reason: 'no_basis', body: {}, evidence: async () => ({ transcriptRows: [], programmaticSubmissions: [] }) },
  ];
  for (const c of cases) {
    const answer = await delegateOverrideBasis(overridingBody(c.body), deps({ ownerEvidence: c.evidence }));
    assert.equal(answer.status, 409, c.reason);
    assert.equal(answer.basis_reason, c.reason);
    assert.equal(answer.error, 'override_unbased');
    assert.equal(answer.message, OVERRIDE_UNBASED_MESSAGE(answer.champion));
  }
});

// ── abuse meta-test: lead- and agent-authored text can never be a basis ──────────────────────────

test('owner_words + route_reason + brief text all saying "use sonnet" is refused quote_not_found', async () => {
  // The lead writes the words EVERYWHERE it can author: the new argument, the override reason, and
  // the brief it is about to hand the worker. A brief is not a transcript row, so the quote simply is
  // not found -- only a row the OWNER typed can be evidence.
  const answer = await delegateOverrideBasis(overridingBody({
    owner_words: 'use sonnet',
    route_reason: 'use sonnet',
    brief_path: '/tmp/handoff.md',
  }), deps({ ownerEvidence: async () => ({ transcriptRows: [{ text: 'please implement the retry change', provenance: 'human', row_ref: 'row-7' }], programmaticSubmissions: [] }) }));
  assert.equal(answer.status, 409);
  assert.equal(answer.basis_reason, 'quote_not_found');
});

test('the same words on a lead- or agent-authored row are still not owner evidence (not_human)', async () => {
  const answer = await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet', route_reason: 'use sonnet' }),
    deps({ ownerEvidence: async () => ({ transcriptRows: [{ text: 'the brief says: use sonnet', provenance: 'assistant', row_ref: 'row-7' }], programmaticSubmissions: [] }) }));
  assert.equal(answer.status, 409);
  assert.equal(answer.basis_reason, 'not_human');
});

test('an EM lane message carrying the words is a programmatic submission -> programmatic_match', async () => {
  // A TL may relay its EM's words, but the relay is CTM-authored, so the human vertex is not the owner.
  const answer = await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet' }), deps({
    ownerEvidence: async () => ({
      transcriptRows: [{ text: 'EM: the owner said use sonnet', provenance: 'human', row_ref: 'row-em', at: '2026-11-20T11:00:00.000Z' }],
      programmaticSubmissions: [{ text: 'the owner said use sonnet', at: '2026-11-20T11:00:00.000Z' }],
    }),
  }));
  assert.equal(answer.status, 409);
  assert.equal(answer.basis_reason, 'programmatic_match');
});

// ── an active owner ruling in the lead's program ─────────────────────────────────────────────────

test('an active ruling naming the pair launches with basis ruling and its id; a revoked one does not', async () => {
  const opus = overridingBody({ route: 'anthropic-oauth', model: 'claude-opus-5' });
  const active = await delegateOverrideBasis(opus, deps({ rulingsFor: () => [{ id: 'rul-1', textVerbatim: 'Use opus for the design-heavy lane' }] }));
  assert.deepEqual(active, { basis: BASIS.RULING, basis_ref: 'rul-1' });

  // Revoked / no longer active: activeRulings no longer returns it, so there is no basis.
  const revoked = await delegateOverrideBasis(opus, deps({ rulingsFor: () => [] }));
  assert.equal(revoked.status, 409);
  assert.equal(revoked.basis_reason, 'no_basis');

  // An active ruling that names a DIFFERENT model is not a basis for this one.
  const other = await delegateOverrideBasis(opus, deps({ rulingsFor: () => [{ id: 'rul-2', textVerbatim: 'use deepseek' }] }));
  assert.equal(other.status, 409);
  assert.equal(other.basis_reason, 'no_basis');
});

test('a ruling with no id still bases the override, with a null basis_ref', async () => {
  const answer = await delegateOverrideBasis(overridingBody({ model: 'claude-opus-5' }), deps({ rulingsFor: () => [{ text_verbatim: 'opus please' }] }));
  assert.deepEqual(answer, { basis: BASIS.RULING, basis_ref: null });
});

// ── the champion's own remedy, and a broken reader ───────────────────────────────────────────────

test('champion_servable false launches the override with basis champion_unservable and no evidence read', async () => {
  let reads = 0;
  const answer = await delegateOverrideBasis(overridingBody({ champion_servable: false }), deps({
    ownerEvidence: async () => { reads += 1; throw new Error('must never be read'); },
  }));
  assert.deepEqual(answer, { basis: BASIS.CHAMPION_UNSERVABLE, basis_ref: null });
  assert.equal(reads, 0, 'the champion remedy is decided without touching the evidence reader');
});

test('an evidence read that throws is 503 override_evidence_unavailable, never an allow', async () => {
  const answer = await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet' }), deps({
    ownerEvidence: async () => { const err = new Error('transcript read failed'); err.code = 'transcript_unavailable'; throw err; },
  }));
  assert.equal(answer.status, 503);
  assert.equal(answer.error, 'override_evidence_unavailable');
  assert.equal(answer.cause, 'transcript_unavailable');
  assert.equal('basis' in answer, false);
});

test('an unresolvable caller is also a refusal, not a launch', async () => {
  const answer = await delegateOverrideBasis(overridingBody({ parent_agent_session_id: 'nobody', owner_words: 'use sonnet' }), deps());
  assert.equal(answer.status, 503);
  assert.equal(answer.error, 'override_evidence_unavailable');
});

// The reader is INJECTED (`deps.ownerEvidence`, the same shape lib/program/watch.js takes) so this
// module never statically reaches lib/api/session-asks.js — its graph reaches the program/landing
// chain, which would newly hub-ify tools/test-broker-context.js et al. A caller
// that wired no reader must be REFUSED, never allowed, and never read as an empty transcript
// either — "the owner said nothing" is 409 quote_not_found, a different answer.
test('a caller that injected no owner-evidence reader is a 503, never an allow', async () => {
  const answer = await delegateOverrideBasis(overridingBody({ owner_words: 'use sonnet' }), deps());
  assert.equal(answer.status, 503);
  assert.equal(answer.error, 'override_evidence_unavailable');
  assert.equal('basis' in answer, false);
});

test('a throwing RULING reader is a 503 too (the same fail-closed rule)', async () => {
  const answer = await delegateOverrideBasis(overridingBody(), deps({ rulingsFor: () => { throw new Error('rulings read failed'); } }));
  assert.equal(answer.status, 503);
  assert.equal(answer.error, 'override_evidence_unavailable');
});

// ── the truth table: explicit x equal x servable x provenance x ruling x flag ────────────────────

test('basis truth table -- every combination answers null, 409, 503 or a basis', async () => {
  const rows = [];
  const cases = [];
  for (const explicit of [true, false]) {
    for (const equalPair of [true, false]) {
      for (const servable of [true, false]) {
        for (const provenance of ['owner', 'relayed', 'none']) {
          for (const ruling of ['active', 'revoked', 'none']) {
            for (const flagOn of [true, false]) cases.push({ explicit, equalPair, servable, provenance, ruling, flagOn });
          }
        }
      }
    }
  }
  for (const c of cases) {
    const prior = process.env[FLAG];
    if (c.flagOn) delete process.env[FLAG]; else process.env[FLAG] = '0';
    try {
      const b = overridingBody({
        route_source: c.explicit ? 'explicit' : 'vendor',
        ...(c.equalPair ? { route: 'portkey-int-example-modal', model: 'deepseek-v4-pro' } : {}),
        ...(c.servable ? {} : { champion_servable: false }),
        ...(c.provenance === 'none' ? {} : { owner_words: 'use sonnet' }),
      });
      const answer = await delegateOverrideBasis(b, deps({
        ownerEvidence: async () => ({
          transcriptRows: c.provenance === 'none'
            ? []
            : [{ text: 'use sonnet', provenance: c.provenance === 'owner' ? 'human' : 'assistant', row_ref: 'row-1' }],
          programmaticSubmissions: [],
        }),
        rulingsFor: () => (c.ruling === 'active' ? [{ id: 'rul-1', textVerbatim: 'use sonnet' }] : []),
      }));
      const label = JSON.stringify(c);
      if (!c.flagOn) { assert.equal(answer, null, `flag off -> unchanged: ${label}`); rows.push('null'); continue; }
      if (!c.explicit) { assert.equal(answer, null, `not explicit -> no gate: ${label}`); rows.push('null'); continue; }
      if (c.equalPair) { assert.equal(answer, null, `equal pair -> no gate: ${label}`); rows.push('null'); continue; }
      if (!c.servable) { assert.equal(answer.basis, BASIS.CHAMPION_UNSERVABLE, `unservable champion: ${label}`); rows.push('basis'); continue; }
      if (c.provenance === 'owner') { assert.equal(answer.basis, BASIS.OWNER_WORDS, `owner words: ${label}`); rows.push('basis'); continue; }
      // Relayed words are not owner words -- but passing them never does worse than omitting them, so an
      // active ruling naming the pair still bases the launch.
      if (c.provenance === 'relayed' && c.ruling !== 'active') { assert.equal(answer.status, 409, `relayed words are not owner words: ${label}`); rows.push('409'); continue; }
      if (c.ruling === 'active') { assert.equal(answer.basis, BASIS.RULING, `active ruling: ${label}`); rows.push('basis'); continue; }
      assert.equal(answer.status, 409, `nothing based it: ${label}`);
      rows.push('409');
    } finally {
      if (prior === undefined) delete process.env[FLAG]; else process.env[FLAG] = prior;
    }
  }
  assert.equal(cases.length, 144);
  assert.ok(rows.includes('null') && rows.includes('409') && rows.includes('basis'), 'the table exercises every answer');
});

// ── program rulings as a basis for the EM, its lanes and their workers ──────────────────────────
//
// A synthetic in-memory store (no file, no clock): one program with an EM and one lane, a worker the
// lane launched, a second program, and its own ruling. Every name and id below is invented.

const Database = require('better-sqlite3');

function programStore() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE programs (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, em_ctm_session_id TEXT NOT NULL,
      charter_json TEXT NOT NULL, charter_version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, ended_at TEXT, ended_json TEXT, publication_hold_json TEXT);
    CREATE TABLE program_members (ctm_session_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, role TEXT NOT NULL, ticket_id TEXT,
      rulings_seen_version INTEGER NOT NULL DEFAULT 0, joined_at TEXT NOT NULL, machine_id TEXT);
    CREATE TABLE program_rulings (id TEXT PRIMARY KEY, scope TEXT NOT NULL, version INTEGER NOT NULL, text_verbatim TEXT NOT NULL,
      said_at TEXT NOT NULL, said_in_session TEXT, revoked_at TEXT, filed_by_session TEXT, filed_by_line TEXT, context TEXT,
      revoked_by_session TEXT, revoked_by_line TEXT, revoke_reason TEXT);
    CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
  `);
  const at = '2026-11-20T10:00:00.000Z';
  const program = db.prepare("INSERT INTO programs VALUES (?, ?, ?, ?, '{}', 1, 'active', ?, ?, NULL, NULL, NULL)");
  program.run('prg-alpha', 'alpha', 'alpha program', 'em-alpha', at, at);
  program.run('prg-beta', 'beta', 'beta program', 'em-beta', at, at);
  const member = db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?, ?, ?, ?, ?)');
  member.run('em-alpha', 'prg-alpha', 'em', null, at);
  member.run('lane-alpha', 'prg-alpha', 'tl', null, at);
  member.run('em-beta', 'prg-beta', 'em', null, at);
  db.prepare('INSERT INTO worker_sessions VALUES (?, ?)').run('worker-alpha', 'lane-alpha');
  db.prepare('INSERT INTO worker_sessions VALUES (?, ?)').run('worker-of-worker', 'worker-alpha');
  db.prepare('INSERT INTO worker_sessions VALUES (?, ?)').run('loose-worker', 'no-such-lead');
  const ruling = db.prepare('INSERT INTO program_rulings (id, scope, version, text_verbatim, said_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)');
  ruling.run('rul-alpha-glm', 'prg-alpha', 1, 'use glm 5.3 for review workers', at, null);
  ruling.run('rul-alpha-glm-again', 'prg-alpha', 2, 'glm 5.3 for review workers -- approved, no need to ask again', at, null);
  ruling.run('rul-alpha-revoked', 'prg-alpha', 3, 'use kimi for the long reads', at, at);
  ruling.run('rul-beta-gemini', 'prg-beta', 1, 'use gemini for beta', at, null);
  return db;
}

/** The caller door resolves every session id to itself; the store is the deps' own `db`. */
function storeDeps(db, extra = {}) {
  return {
    db,
    delegateWorker: { resolveParentCtmSessionId: (d, input) => ({ parent_ctm_session_id: String(input || ''), parent_resolution: 'live' }) },
    ...extra,
  };
}

/** An explicit glm-5.3 call from `caller` against a servable deepseek champion. */
function glmBody(caller, overrides = {}) {
  return overridingBody({ route: 'portkey-int-example-modal', model: 'glm-5.3', parent_agent_session_id: caller, ...overrides });
}

/** The caller's transcript after compaction: the owner's words are no longer in it. */
const compactedEvidence = async () => ({ transcriptRows: [], programmaticSubmissions: [] });

test('C1: an active program ruling naming the model bases the EM, a lane and their workers with no owner_words', async () => {
  const db = programStore();
  try {
    for (const caller of ['em-alpha', 'lane-alpha', 'worker-alpha', 'worker-of-worker']) {
      const answer = await delegateOverrideBasis(glmBody(caller), storeDeps(db));
      assert.deepEqual(answer, { basis: BASIS.RULING, basis_ref: 'rul-alpha-glm' }, caller);
    }
  } finally { db.close(); }
});

test('C2: owner_words that match an active ruling launch after the caller\'s transcript no longer holds them', async () => {
  const db = programStore();
  try {
    // The words are the second ruling's words: that ruling is the basis, not merely the first that names the model.
    const words = 'glm 5.3 for review workers -- approved, no need to ask again';
    for (const caller of ['em-alpha', 'lane-alpha', 'worker-alpha']) {
      const answer = await delegateOverrideBasis(glmBody(caller, { owner_words: words }), storeDeps(db, { ownerEvidence: compactedEvidence }));
      assert.deepEqual(answer, { basis: BASIS.RULING, basis_ref: 'rul-alpha-glm-again' }, caller);
    }
    // Case and whitespace do not matter; a contiguous part of the ruling's words matches too.
    const part = await delegateOverrideBasis(glmBody('lane-alpha', { owner_words: '  Use GLM 5.3   for review workers ' }),
      storeDeps(db, { ownerEvidence: compactedEvidence }));
    assert.deepEqual(part, { basis: BASIS.RULING, basis_ref: 'rul-alpha-glm' });
  } finally { db.close(); }
});

test('passing owner_words never does worse than omitting them: a failed attest or read falls through to the ruling', async () => {
  const db = programStore();
  try {
    // Words the transcript does not hold and no ruling quotes, but a ruling names the model.
    const unmatched = await delegateOverrideBasis(glmBody('lane-alpha', { owner_words: 'glm is fine here' }),
      storeDeps(db, { ownerEvidence: compactedEvidence }));
    assert.deepEqual(unmatched, { basis: BASIS.RULING, basis_ref: 'rul-alpha-glm' });
    // An evidence reader that throws (the compacted transcript is unreadable) is not worse either.
    const thrown = await delegateOverrideBasis(glmBody('em-alpha', { owner_words: 'use glm 5.3 for review workers' }),
      storeDeps(db, { ownerEvidence: async () => { throw Object.assign(new Error('gone'), { code: 'transcript_unavailable' }); } }));
    assert.deepEqual(thrown, { basis: BASIS.RULING, basis_ref: 'rul-alpha-glm' });
    // Owner words the transcript DOES hold still answer owner_words first.
    const live = await delegateOverrideBasis(glmBody('lane-alpha', { owner_words: 'use glm 5.3' }),
      storeDeps(db, { ownerEvidence: async () => humanRow('use glm 5.3') }));
    assert.deepEqual(live, { basis: BASIS.OWNER_WORDS, basis_ref: 'row-1' });
  } finally { db.close(); }
});

test('C3: a model no ruling and no owner word names is still refused override_unbased', async () => {
  const db = programStore();
  try {
    // No owner_words, and no active ruling of the caller's program names sonnet.
    const bare = await delegateOverrideBasis(overridingBody({ parent_agent_session_id: 'lane-alpha' }), storeDeps(db));
    assert.equal(bare.status, 409);
    assert.equal(bare.error, 'override_unbased');
    assert.equal(bare.basis_reason, 'no_basis');
    // owner_words the transcript does not hold, matching no ruling: the owner-words reason is kept.
    const words = await delegateOverrideBasis(overridingBody({ parent_agent_session_id: 'lane-alpha', owner_words: 'use sonnet' }),
      storeDeps(db, { ownerEvidence: compactedEvidence }));
    assert.equal(words.status, 409);
    assert.equal(words.basis_reason, 'quote_not_found');
    // A REVOKED ruling names kimi: no basis.
    const revoked = await delegateOverrideBasis(glmBody('lane-alpha', { model: 'kimi-k3' }), storeDeps(db));
    assert.equal(revoked.basis_reason, 'no_basis');
    // Another program's ruling is no basis for this program's lane, nor for its workers.
    for (const caller of ['lane-alpha', 'worker-alpha']) {
      const foreign = await delegateOverrideBasis(glmBody(caller, { model: 'gemini-4-pro' }), storeDeps(db));
      assert.equal(foreign.status, 409, caller);
      assert.equal(foreign.basis_reason, 'no_basis', caller);
    }
    // ... and this program's ruling is no basis for a session outside every program.
    for (const caller of ['outsider', 'loose-worker']) {
      const outside = await delegateOverrideBasis(glmBody(caller), storeDeps(db));
      assert.equal(outside.status, 409, caller);
      assert.equal(outside.basis_reason, 'no_basis', caller);
    }
    // Owner words that quote a ruling but do not name the chosen model are still refused.
    const misnamed = await delegateOverrideBasis(overridingBody({ parent_agent_session_id: 'lane-alpha', owner_words: 'use glm 5.3 for review workers' }),
      storeDeps(db, { ownerEvidence: compactedEvidence }));
    assert.equal(misnamed.status, 409);
  } finally { db.close(); }
});

test('quoteInRuling folds case and whitespace and needs the words inside the ruling', () => {
  const { quoteInRuling } = require('../lib/session-create/delegate-override-basis');
  assert.equal(quoteInRuling('Use  GLM 5.3', 'use glm 5.3 for review workers'), true);
  assert.equal(quoteInRuling('use glm 5.3 for every worker', 'use glm 5.3 for review workers'), false);
  assert.equal(quoteInRuling('', 'use glm 5.3'), false);
});
