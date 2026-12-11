'use strict';

// rebuildIdentityMap() — the grammar pass over
// every enabled registry row, and every disabled row that already has a map
// row. Idempotent: a second call with no registry changes writes nothing.
// It never touches model_registry, only model_identity/
// model_identity_map through brain/model-identity-store.js (the single
// writer); it also deletes what no registry row backs any more.
//
// scheduleRebuild() is the debounced entry point every registry writer
// calls after its commit so a burst of writes (a Portkey sync
// touching hundreds of rows) triggers exactly one rebuild pass, not one per
// row. rebuildIdentityMap() itself is also called once at boot, after
// registry/model-facts sync, so a fresh install or a cold DB starts with a
// populated identity map rather than waiting for the first registry write.

const crypto = require('node:crypto');
const { parseModelId, parsePhrase, displayNameForIdentity, normalizeMakerHint } = require('./model-id-grammar');
const { loadMakers } = require('./model-makers');

const MAKERS = loadMakers();
const { regenerateAllRouteGroups } = require('./route-groups');
const store = require('../brain/model-identity-store');
const { notifyModelRegistryChanged } = require('../lib/ctm-model-registry-notify');

const REBUILD_DEBOUNCE_MS = 2000;
let debounceTimer = null;
let rebuildInFlight = null;

// The only tunables for verify-and-correct live here as constants --
// no flag, no env var.
const VERIFY_CONFIDENCE_BELOW = 0.9;
const VERIFY_BATCH = 20;
// A configuration-class failure retries once after this wait, and ends the run only on the
// first request or after this many consecutive failed requests.
const RETRY_WAIT_MS = 5000;
const CONFIG_ABORT_STREAK = 3;
const _sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); /* deadline-exempt: run-scoped, test-injectable single retry wait inside verifyPending, not a recovery loop; the run is bounded by `limit` */
const CANDIDATE_CAP = 8;

// An identity's display name is derived from its own tokens. The
// id's name part IS the orderedTokens joined with '-' (a version's dot never
// splits), so the tokens come back by splitting it. The registry row's raw
// display_name is only the fallback for an identity that has none.
function identityTokens(identityId) {
  const name = String(identityId || '').replace(/^[^/]*\//, '');
  return name.split('-').filter(Boolean);
}

function displayNameFor(identityId, familyRows = []) {
  const tokens = identityTokens(identityId);
  if (tokens.length) return displayNameForIdentity(null, tokens);
  const sample = familyRows.find((r) => r.registry_id) || {};
  return sample.display_name || identityId;
}

// Generated route groups are keyed by identity id, so any change to
// the map (a rebuild, a confirm, a reject) regenerates them. After the
// transaction, never inside it; a failure is reported, never thrown into the
// caller. User groups are never touched (generateRouteGroups guards them).
function regenerateGroups(brain) {
  try {
    regenerateAllRouteGroups(brain);
  } catch (err) {
    console.warn(`[model-identity] route group regeneration failed: ${err && err.message}`);
  }
}

/**
 * rebuildIdentityMap(brain) -> { rows, identities, changed, low_confidence, ms }
 *
 * brain: anything exposing getDb() (the live brain module, or a temp-db
 * fixture in tests) returning a better-sqlite3-shaped handle.
 */
function rebuildIdentityMap(brain, { regenerateGroups: regenerate = 'on-change' } = {}) {
  const start = Date.now();
  const db = brain.getDb();
  const registryRows = store.listRebuildRegistryRows(db);

  const parsedByRegistryId = new Map();
  const rowsByIdentity = new Map();
  for (const row of registryRows) {
    const parsed = parseModelId(row.model_id, { providerType: row.provider_type });
    parsedByRegistryId.set(row.registry_id, parsed);
    const bucket = rowsByIdentity.get(parsed.identity.id) || [];
    bucket.push(row);
    rowsByIdentity.set(parsed.identity.id, bucket);
  }

  let changed = 0;
  let rekeyed = 0;
  let stale = 0;
  const txn = db.transaction ? db.transaction : (fn) => fn;
  const runAll = () => {
    stale = store.deleteMapRowsWithoutRegistry(db);
    const oldGrammarIds = store.listGrammarIdentityIds(db);
    for (const [identityId, familyRows] of rowsByIdentity) {
      const parsed = parsedByRegistryId.get(familyRows[0].registry_id);
      store.upsertIdentity(db, {
        identityId,
        maker: parsed.identity.maker,
        family: parsed.identity.family,
        version: parsed.identity.version,
        tier: parsed.identity.tier,
        displayName: displayNameFor(identityId, familyRows),
      });
    }
    for (const row of registryRows) {
      const parsed = parsedByRegistryId.get(row.registry_id);
      const result = store.upsertMapRow(db, {
        registryId: row.registry_id,
        identityId: parsed.identity.id,
        kind: parsed.kind,
        variant: parsed.variant,
        revision: parsed.revision,
        region: parsed.region,
        packaging: parsed.packaging,
        grammar: parsed.grammar,
        confidence: parsed.confidence,
        status: 'grammar',
      });
      if (result.changed) changed += 1;
    }
    // Rows that moved off 'grammar' are re-keyed first, so a route preference
    // follows its registry row's FINAL identity; orphans go last.
    const rekey = store.rekeyNonGrammarRows(db, parseModelId, (parsed) => displayNameFor(parsed.identity.id), oldGrammarIds);
    const prefs = store.repointRoutePrefs(db);
    const renamed = store.refreshIdentityDisplayNames(db, (identityId) => displayNameFor(identityId));
    store.deleteOrphanIdentities(db);
    rekeyed = rekey.rekeyed + rekey.reset + prefs.repointed + prefs.removed + stale + renamed;
  };

  if (typeof txn === 'function' && db.transaction) {
    db.transaction(runAll)();
  } else {
    runAll();
  }

  // 'always' (boot) also repairs groups an earlier failed regeneration left stale.
  if (regenerate === 'always' || changed || rekeyed) regenerateGroups(brain);
  if (changed || rekeyed) notifyModelRegistryChanged();

  const rows = store.countMapRows(db);
  const identities = store.countIdentities(db);
  const lowConfidence = store.countLowConfidence(db);
  const ms = Date.now() - start;
  // Boot-cost census line: one line, every rebuild — cheap, and it matches the model-facts
  // boot census precedent (printModelFactsBootCensus).
  console.log(`[model-identity] rows=${rows} identities=${identities} low_confidence=${lowConfidence} ms=${ms}`);
  return { rows, identities, changed, low_confidence: lowConfidence, ms };
}

/**
 * scheduleRebuild(brain) — debounced: a burst of registry writes
 * (Portkey sync touching hundreds of rows) collapses to one rebuild pass.
 * Fire-and-forget; failures are logged, never thrown into the writer's
 * commit path.
 */
function scheduleRebuild(brain) {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    rebuildInFlight = Promise.resolve()
      .then(() => rebuildIdentityMap(brain))
      .then((result) => {
        scheduleVerifyIfLowConfidence(brain, result && result.low_confidence);
        return result;
      })
      .catch((err) => {
        // HANDLE: a rebuild failure must never take down the registry
        // writer that scheduled it; the next successful rebuild pass
        // (or boot) self-heals the map.
        console.warn(`[model-identity] rebuild failed: ${err && err.message}`);
      });
  }, REBUILD_DEBOUNCE_MS);
  // A pending debounce must never hold the process open on its own.
  debounceTimer.unref?.();
}

// Exposed for tests that need to await the in-flight debounced rebuild
// rather than sleep-poll for it.
function _pendingRebuild() {
  return rebuildInFlight;
}

// -- Bounded background verify ----------------------------------------------
//
// Wired at exactly two call sites -- boot's own rebuildIdentityMap() call
// (server.js) and scheduleRebuild's debounced completion above -- never
// from inside rebuildIdentityMap itself, because dozens of existing tests
// call rebuildIdentityMap(brain) directly with no llmCaller to inject, and
// this must never make a real network call in a test (hard rule).
//
// `verifyGuard` is a placeholder promise set SYNCHRONOUSLY the moment a
// verify is scheduled (before the unref'd timer even fires), so a second
// scheduleVerifyIfLowConfidence call arriving during that window is also
// rejected -- "never overlapping" covers the whole scheduled-through-
// running lifetime, not just the in-flight run.
let verifyGuard = null;
let _noPinLogged = false;

// The run record read by GET /verify/status. Held in memory in the
// process that owns the guard; only _runGuardedVerify writes it, so a
// delegation-time single-row verifyPending never overwrites a batch's record.
// response_format reads 'none' while the run is active (verifyPending only
// reports it at the end) and takes the run's final value when it finishes.
let _verifyRun = null;

function _classifyRunError(err) {
  const message = err && err.message ? err.message : String(err);
  // The classifier lands from the provider-CA work; work with or without it.
  const ca = require('../http/model-provider-ca');
  if (typeof ca.classifyConnectionError === 'function') {
    const c = ca.classifyConnectionError(err instanceof Error ? err : new Error(message));
    return { code: c.code ?? null, message: c.message || message, tls: Boolean(c.tls), hint: c.hint ?? null };
  }
  return { code: null, message, tls: false, hint: null };
}

// A run that aborted for a configuration error suppresses AUTOMATIC
// re-runs (scheduleVerifyIfLowConfidence) until the pin or the pinned provider
// row changes (provider id + model id + the row's updated_at, which every
// provider save bumps) or 10 minutes pass. An explicit run (startVerifyInBackground)
// ignores it, and any run that finishes without aborting clears it. In memory only.
const VERIFY_ABORT_SUPPRESS_MS = 10 * 60 * 1000;
let _abortSuppress = null;

// Test seam: module state outlives a test's temp DB.
function _clearVerifyAbortSuppression() {
  _abortSuppress = null;
}

function _pinKey(brain) {
  const pin = resolveModelPinStrict(brain, { taskType: 'model_identity' });
  return pin ? `${pin.providerId}|${pin.model}|${(pin.providerRow && pin.providerRow.updated_at) || ''}` : null;
}

function _runGuardedVerify(brain, { limit, llmCaller }) {
  let settle;
  let resolveResult;
  verifyGuard = new Promise((resolve) => { settle = resolve; });
  const result = new Promise((resolve) => { resolveResult = resolve; });
  const run = {
    started_at: new Date().toISOString(), finished_at: null, limit,
    planned: 0, done: 0, proposed: 0, unchanged: 0, disputed: 0, errored: 0, skipped: 0,
    response_format: 'none', last_error: null, aborted: false, abort_reason: null,
  };
  const runPinKey = llmCaller ? null : _pinKey(brain);
  _verifyRun = run;
  const onProgress = (p) => {
    for (const k of ['planned', 'done', 'proposed', 'unchanged', 'disputed', 'errored', 'skipped']) run[k] = p[k];
    run.aborted = !!p.aborted;
    run.abort_reason = p.abort_reason || null;
    if (p.error) run.last_error = _classifyRunError(p.error);
    else if (p.done > 0) run.last_error = null;
  };
  const timer = setTimeout(() => {
    verifyPending(brain, { limit, onProgress, ...(llmCaller ? { llmCaller } : {}) })
      .catch((err) => {
        // HANDLE: a background verify failure is advisory -- the map stays
        // at its grammar-derived status and the next low-confidence
        // rebuild schedules another attempt.
        console.warn(`[model-identity] background verify failed: ${err && err.message}`);
        run.last_error = _classifyRunError(err);
        return null;
      })
      .then((outcome) => {
        if (outcome) run.response_format = outcome.response_format || 'none';
        run.finished_at = new Date().toISOString();
        _abortSuppress = run.aborted ? { key: runPinKey, until: Date.now() + VERIFY_ABORT_SUPPRESS_MS } : null;
        verifyGuard = null;
        settle();
        resolveResult(outcome);
      });
  }, 0);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return { guard: verifyGuard, result };
}

// The full VerifyStatus. 'run' is the active run while running,
// else the last finished one (null after a restart).
function getVerifyStatus(brain) {
  const pin = resolveModelPinStrict(brain, { taskType: 'model_identity' });
  const bg = require('./background-model-pin');
  const state = verifyGuard ? 'running' : (pin ? 'idle' : 'no_pin');
  return {
    state,
    pin: pin ? {
      provider_id: pin.providerId,
      model_id: pin.model,
      local: typeof bg.isLocalProvider === 'function' ? Boolean(bg.isLocalProvider(pin.providerRow)) : null,
    } : null,
    pending_low_confidence: store.countVerifyCandidateRows(brain.getDb(), { threshold: VERIFY_CONFIDENCE_BELOW }),
    run: _verifyRun ? { ..._verifyRun, last_error: _verifyRun.last_error ? { ..._verifyRun.last_error } : null } : null,
  };
}

function scheduleVerifyIfLowConfidence(brain, lowConfidenceCount, { llmCaller } = {}) {
  if (!lowConfidenceCount || verifyGuard) return null;
  if (_abortSuppress && Date.now() < _abortSuppress.until && _abortSuppress.key === (llmCaller ? null : _pinKey(brain))) return null;
  if (!llmCaller && !resolveModelPinStrict(brain, { taskType: 'model_identity' })) {
    if (!_noPinLogged) {
      _noPinLogged = true;
      console.warn('[model-identity] verify skipped: no model_identity pin');
    }
    return null;
  }
  return _runGuardedVerify(brain, { limit: VERIFY_BATCH, llmCaller }).guard;
}

// The HTTP verify route runs batches on this same guarded background
// lane (never overlapping) and returns immediately; progress is read from
// getVerifyStatus. Returns {started:false} when a verify is
// already scheduled/in flight or no model is pinned. `result` resolves to
// verifyPending's counts (null when it threw).
function startVerifyInBackground(brain, { limit = VERIFY_BATCH, llmCaller } = {}) {
  if (verifyGuard) return { started: false };
  // No pin and no injected caller: nothing could run, so start nothing.
  if (!llmCaller && !resolveModelPinStrict(brain, { taskType: 'model_identity' })) return { started: false };
  const { result } = _runGuardedVerify(brain, { limit, llmCaller });
  return { started: true, result };
}

// Exposed for tests that need to await the scheduled background verify
// rather than sleep-poll for it (mirrors _pendingRebuild).
function _pendingVerify() {
  return verifyGuard;
}

// -- verify-and-correct -----------------------------------------------------

// R-C: grammar-only candidate blocking -- same family token or same
// normalised digit string as the row's raw id, never a fuzzy/LLM lookup
// over the raw registry. Deliberately simple: it only has
// to shortlist candidates for the LLM to reason over, not decide anything
// itself.
//
// The family/digit key comes from the GRAMMAR's own
// parse (parseModelId), never a bare regex over the raw id -- a regex over
// `accounts/fireworks/models/glm5p2-fp8` blocks on "accounts"; the grammar's
// own `identity.family` correctly reads "glm". `_primaryDigitsOf` remains
// only as the fallback when the grammar found no version token at all
// (e.g. an opaque Modal id the grammar parsed as a bare name).
function _primaryDigitsOf(rawId) {
  const s = String(rawId || '').toLowerCase();
  const fused = s.match(/(\d+)p(\d+)/);
  if (fused) return `${fused[1]}.${fused[2]}`;
  const plain = s.match(/\d+(?:\.\d+)?/);
  return plain ? plain[0] : '';
}

function _buildCandidates(db, row) {
  const parsed = parseModelId(row.model_id, { providerType: row.provider_type });
  const familyToken = (parsed.identity.family || '').toLowerCase();
  const digitKey = parsed.identity.version || _primaryDigitsOf(row.model_id);
  const identities = store.listAllIdentitiesForBlocking(db);
  const matched = identities.filter((identity) => (
    (familyToken && identity.family && identity.family.toLowerCase() === familyToken)
    || (digitKey && identity.version && identity.version === digitKey)
  ));
  matched.sort((a, b) => a.identity_id.localeCompare(b.identity_id));
  return matched.slice(0, CANDIDATE_CAP).map((identity) => ({
    identity_id: identity.identity_id,
    examples: store.listExampleRowsForIdentity(db, identity.identity_id, 3)
      .map((r) => `${r.model_id} (${r.provider_type})`),
  }));
}

// The verify prompt contains ONLY the one registry row's public
// shape (provider_type, model_id, display_name), the grammar parse, and
// the ≤8 candidates built above -- never a key/header/base_url/tenant slug
// or any other provider-row column.
const PROMPT_MAKERS = [...MAKERS.bySlug.values()]
  .map((m) => ({ slug: m.slug, display: m.display }))
  .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));

function _buildVerifyPrompt(row, candidates) {
  const system = 'You classify AI model identifiers. Answer with ONE JSON object and nothing else (no prose, no code fence) with exactly these keys: {"proposed":{"maker","family","version","tier","variant","revision"},"same_as":<identity_id|null>,"confidence":0-1,"evidence":[{"kind":"grammar_rule|url","ref":"..."}]}. Cite the grammar rule or URL you relied on. If unsure, use null. "maker" is the organisation that created the model, lower-case, or "unknown" when not known. "same_as" is only for one of the listed candidates that is NOT the current grammar parse; use null otherwise. The maker of a fine-tune is the organisation that released the fine-tune, not the maker of its base model. An org/ prefix in a model id names the uploader; it is evidence of the maker, not proof. When the maker is in the supplied "makers" list, use that entry\'s "slug" exactly; otherwise write the maker lower-case.';
  const user = JSON.stringify({
    row: { provider_type: row.provider_type, model_id: row.model_id, display_name: row.display_name },
    grammar_parse: {
      identity: row.identity_id || null,
      variant: row.variant || null,
      confidence: row.confidence,
      grammar: row.grammar,
    },
    candidates,
    makers: PROMPT_MAKERS,
  });
  return { system, user, promptHash: crypto.createHash('sha256').update(`${system}\n${user}`).digest('hex') };
}

// Models wrap the object in a ```json fence and/or prose. Keep only the
// outermost {...} span (which drops one leading fence line, a trailing fence
// and surrounding prose) before JSON.parse; the key checks below still apply.
function _extractJsonObject(text) {
  const s = String(text == null ? '' : text);
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  return first >= 0 && last > first ? s.slice(first, last + 1) : s;
}

// Models often put the six identity fields at the TOP level instead of
// inside `proposed`. An object with any of them and no `proposed` object is
// read as if they were inside `proposed`; a missing evidence list becomes []
// and a missing confidence 0, so such an answer still cannot reach agreement
// without saying what it relied on and how sure it is.
const _PROPOSED_KEYS = ['maker', 'family', 'version', 'tier', 'variant', 'revision'];

function _flattenVerdict(verdict) {
  if (verdict.proposed && typeof verdict.proposed === 'object') return verdict;
  if (!_PROPOSED_KEYS.some((k) => Object.prototype.hasOwnProperty.call(verdict, k))) return verdict;
  const proposed = {};
  const rest = {};
  for (const [k, v] of Object.entries(verdict)) {
    if (_PROPOSED_KEYS.includes(k)) proposed[k] = v; else if (k !== 'proposed') rest[k] = v;
  }
  return { ...rest, proposed, evidence: rest.evidence === undefined ? [] : rest.evidence, confidence: rest.confidence === undefined ? 0 : rest.confidence };
}

function _parseVerdict(text) {
  try {
    const verdict = _flattenVerdict(JSON.parse(_extractJsonObject(text)));
    if (!verdict || typeof verdict !== 'object') return null;
    if (!verdict.proposed || typeof verdict.proposed !== 'object') return null;
    if (!Array.isArray(verdict.evidence)) return null;
    return verdict;
  } catch {
    return null; // malformed JSON -- never written, always disputed
  }
}

// -- Agreement on CANONICAL IDENTITY ----------------------------------------
//
// The LLM's job is to say WHICH model a row is; token splitting is the
// grammar's job. Each verdict is canonicalised to an identity_id:
//   1. a verdict whose proposed fields are ALL empty -> null (no answer);
//   2. a same_as equal to the row's CURRENT identity carries no information
//      (echoing the grammar is not a proposal) and is ignored;
//   3. a same_as naming a DIFFERENT offered candidate -> that id; one that
//      was never offered -> 'same_as_not_offered';
//   4. else the row's raw model_id re-parsed THROUGH the grammar with the
//      verdict's normalised maker as a hint that only fills a maker the
//      grammar could not name (the verdict's other fields never choose the
//      decomposition, so 'v3' vs '3' cannot split two verdicts).
function _hasProposedFields(proposed) {
  return _PROPOSED_KEYS.some((k) => String(proposed && proposed[k] != null ? proposed[k] : '').trim() !== '');
}

function _canonicalDetail(verdict, row, { offeredIds = [], currentIdentityId = null } = {}) {
  if (!verdict || typeof verdict !== 'object') return { id: null };
  const proposed = verdict.proposed || {};
  if (!_hasProposedFields(proposed)) return { id: null };
  const sameAs = verdict.same_as || null;
  // The verdict's maker is normalised through the makers file before
  // anything is compared. The hint only fills a maker the grammar could not
  // name, so a verdict maker that differs from the canonical identity's maker
  // is a conflict (never agreement, never unchanged).
  const verdictMaker = normalizeMakerHint(proposed.maker);
  const conflicts = (canonicalMaker) => !!(verdictMaker && canonicalMaker && canonicalMaker !== 'unknown' && verdictMaker !== canonicalMaker);
  if (sameAs && sameAs !== currentIdentityId) {
    if (!offeredIds.includes(sameAs)) return { id: null, reason: 'same_as_not_offered' };
    return { id: sameAs, via: 'same_as', ...(conflicts(sameAs.split('/')[0]) ? { reason: 'maker_conflicts_with_grammar' } : {}) };
  }
  if (!row || !row.model_id) return { id: null };
  const parsed = parseModelId(row.model_id, { providerType: row.provider_type, makerHint: verdictMaker });
  return { id: parsed.identity.id, via: 'grammar', parsed, ...(conflicts(parsed.identity.maker) ? { reason: 'maker_conflicts_with_grammar' } : {}) };
}

function _canonicalIdentityOf(verdict, row, ctx = {}) {
  return _canonicalDetail(verdict, row, ctx).id;
}

// Agreement: both canonical ids non-null and equal, both confidence >= 0.8,
// both evidence.length >= 1. No abstain tolerance: a null/unknown maker on
// one side against a named maker on the other canonicalises differently and
// disputes. `unchanged` is true when the agreed id IS the row's current
// identity (the verifiers only confirmed the grammar -- nothing to propose).
// Both canonical ids are returned for audit.
function _agree(verdictA, verdictB, { offeredIds = [], currentIdentityId = null, row = null } = {}) {
  // Every non-agreement carries a `reason` from a closed set: unparsed,
  // no_evidence, low_confidence, maker_conflicts_with_grammar,
  // same_as_not_offered, different_identity.
  if (!verdictA || !verdictB) return { agreed: false, reason: 'unparsed' };
  const evA = Array.isArray(verdictA.evidence) ? verdictA.evidence.length : 0;
  const evB = Array.isArray(verdictB.evidence) ? verdictB.evidence.length : 0;
  if (!(evA >= 1 && evB >= 1)) return { agreed: false, reason: 'no_evidence' };
  if ((verdictA.confidence ?? 0) < 0.8 || (verdictB.confidence ?? 0) < 0.8) return { agreed: false, reason: 'low_confidence' };
  const ctx = { offeredIds, currentIdentityId };
  const dA = _canonicalDetail(verdictA, row, ctx);
  const dB = _canonicalDetail(verdictB, row, ctx);
  const audit = { canonicalA: dA.id, canonicalB: dB.id };
  if (dA.reason || dB.reason) return { agreed: false, reason: dA.reason || dB.reason, ...audit };
  if (!dA.id || !dB.id || dA.id !== dB.id) return { agreed: false, reason: 'different_identity', ...audit };
  const identityId = dA.id;
  const proposed = verdictA.proposed || {};
  const result = {
    agreed: true, identityId, unchanged: identityId === currentIdentityId,
    variant: proposed.variant || '', revision: proposed.revision || '', ...audit,
  };
  // A proposal naming a maker the makers file does not list is flagged
  // so a person can add it (the running server never writes that file).
  const agreedMaker = identityId.split('/')[0];
  if (!result.unchanged && agreedMaker && agreedMaker !== 'unknown' && !MAKERS.slugs.has(agreedMaker)) result.newMaker = true;
  if (!result.unchanged && dA.via === 'grammar' && dB.via === 'grammar') {
    // A new identity row is built from the GRAMMAR's decomposition, never
    // the LLM's strings; the store upserts it only when absent, in the same
    // transaction as the map-row write.
    const ident = dA.parsed.identity;
    result.newIdentity = { maker: ident.maker, family: ident.family, version: ident.version, tier: ident.tier, displayName: displayNameFor(identityId) };
  }
  return result;
}

// The real, injectable model call: callBackgroundLlm-shaped --
// taskType='model_identity', the pinned registry row only (never a tier
// default). NEVER called from a test (tests always inject a scripted
// llmCaller or stub createClient) and never inside the synchronous resolver
// path.
//
// One routing authority: the pin resolution itself is
// llm/background-model-pin.js's resolveModelPinStrict.
const { resolveModelPinStrict } = require('./background-model-pin');

// Call parameters come from the PINNED row
// with safe defaults. Reasoning effort is the provider row's existing
// reasoning_effort_default (else 'low'); the client sends it in the
// provider's native form (openai-compatible reasoning_effort, Ollama think).
// The schema has no options/meta JSON on either row, so max output tokens
// and the per-completion timeout are module constants (no env var, flag or
// new column).
const VERIFY_MAX_TOKENS = 1200;
const VERIFY_TIMEOUT_MS = 60000;
const VERIFY_TIMEOUT_MIN_MS = 5000;
const VERIFY_TIMEOUT_MAX_MS = 300000;

function _verifyCallParams(pin) {
  const row = (pin && pin.providerRow) || {};
  const effort = String(row.reasoning_effort_default || '').trim();
  return {
    reasoningEffort: effort || 'low',
    maxTokens: VERIFY_MAX_TOKENS,
    timeoutMs: Math.min(VERIFY_TIMEOUT_MAX_MS, Math.max(VERIFY_TIMEOUT_MIN_MS, VERIFY_TIMEOUT_MS)),
  };
}

// The verify call sends the verdict schema. A provider that answers HTTP
// 400 naming the response format downgrades the RUN (not just the call) to
// plain JSON mode once; verifyPending resets this at the start of each run
// and reports the format the run ended with.
const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['proposed', 'same_as', 'confidence', 'evidence'],
  properties: {
    proposed: {
      type: 'object',
      additionalProperties: false,
      required: ['maker', 'family', 'version', 'tier', 'variant', 'revision'],
      properties: {
        maker: { type: ['string', 'null'] },
        family: { type: ['string', 'null'] },
        version: { type: ['string', 'null'] },
        tier: { type: ['string', 'null'] },
        variant: { type: ['string', 'null'] },
        revision: { type: ['string', 'null'] },
      },
    },
    same_as: { type: ['string', 'null'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    evidence: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'ref'],
        properties: { kind: { type: 'string', enum: ['grammar_rule', 'url'] }, ref: { type: 'string' } },
      },
    },
  },
};
const VERDICT_RESPONSE_FORMAT = { type: 'json_schema', name: 'model_identity_verdict', schema: VERDICT_SCHEMA };
const RESPONSE_FORMAT_400_RE = /response_format|json_schema|format/i;
// _runResponseFormat is what the run sends FIRST; _runSent is what it actually
// sent last ('none' when no request carried a response format).
let _runResponseFormat = 'json_schema';
let _runSent = 'none';

function _isResponseFormatRejection(err) {
  const message = err && err.message ? String(err.message) : '';
  const is400 = !!err && (err.status === 400 || /\b400\b/.test(message));
  return is400 && RESPONSE_FORMAT_400_RE.test(message);
}

// The pinned registry row's provider decides the route -- built through
// the same createClient + _providerRuntimeConfig path the background
// completion endpoint uses for an explicit registry pin; never
// getDefaultClient()'s chain and never a tier default.
async function _defaultLlmCaller(brain, { system, user }, pin) {
  const { createClient } = require('./client');
  const { _providerRuntimeConfig } = require('./provider-runtime-config');
  const client = createClient(pin.providerRow.type, _providerRuntimeConfig(pin.providerRow));
  // JSON mode for Ollama and OpenAI-compatible providers only.
  const jsonMode = /^(ollama|openai)(-compatible.*)?$/.test(String(pin.providerRow.type || '').toLowerCase());
  const { reasoningEffort, maxTokens, timeoutMs } = _verifyCallParams(pin);
  const send = (responseFormat) => client.chat({
    model: pin.model,
    messages: [{ role: 'user', content: user }],
    system,
    ...(jsonMode ? { responseFormat } : {}),
    reasoningEffort,
    maxTokens,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let response;
  if (jsonMode && _runResponseFormat === 'json_schema') {
    try {
      _runSent = 'json_schema';
      response = await send(VERDICT_RESPONSE_FORMAT);
    } catch (err) {
      if (!_isResponseFormatRejection(err)) throw err;
      _runResponseFormat = 'json_object';
      _runSent = 'json_object';
      response = await send('json');
    }
  } else {
    response = await send('json');
    if (jsonMode) _runSent = 'json_object';
  }
  return { text: response?.text || response?.content || '', model: response?.model || pin.model, provider: response?.providerType || response?.provider || pin.providerId };
}

/**
 * verifyPending(brain, { limit=20, llmCaller }) -> { verified, proposed, disputed, skipped }
 *
 * batch: every map row with status='grammar' AND confidence < 0.9,
 * oldest-registry-id-first, capped at `limit` (exactly 2*limit
 * completions, never an unbounded loop -- the (limit+1)th row waits for the
 * next call). `llmCaller({system, user})` is injectable so tests script
 * verdicts; it is NEVER given network access in a test.
 */
async function verifyPending(brain, { limit = VERIFY_BATCH, llmCaller = null, registryId = null, now = Date.now(), onProgress = null, wait = _sleep } = {}) {
  const db = brain.getDb();
  _runResponseFormat = 'json_schema';
  _runSent = 'none';
  // The default caller is (brain, {system,user}); bind it here so every
  // real verify passes its args object, never undefined.
  let pin = null;
  if (!llmCaller) {
    // Never falls through -- no model_defaults['model_identity'] pin
    // that resolves to a registry row means NO call at all.
    pin = resolveModelPinStrict(brain, { taskType: 'model_identity' });
    if (!pin) {
      const pending = store.listVerifyCandidateRows(db, { limit, threshold: VERIFY_CONFIDENCE_BELOW, registryId, now });
      return { verified: 0, proposed: 0, unchanged: 0, disputed: 0, errored: 0, skipped: pending.length, reason: 'no_verify_pin', response_format: _runSent };
    }
    llmCaller = (args) => _defaultLlmCaller(brain, args, pin);
  }
  // Rows the pre-fix caller poisoned as 'disputed' go back to 'grammar'.
  store.repairErrorDisputes(db);
  const rows = store.listVerifyCandidateRows(db, { limit, threshold: VERIFY_CONFIDENCE_BELOW, registryId, now });

  let proposed = 0;
  let unchanged = 0;
  let disputed = 0;
  let errored = 0;
  let skipped = 0;
  let done = 0;
  let progressWarned = false;
  // Set when a call fails for a reason about the configuration (bad key,
  // TLS, unreachable endpoint) rather than the row; ends the run.
  let abort = null;
  let configStreak = 0; // consecutive configuration-class request failures
  // A throwing observer must never break the run.
  const report = (error = null) => {
    if (!onProgress) return;
    try {
      onProgress({
        planned: rows.length, done, proposed, unchanged, disputed, errored, skipped, error,
        aborted: !!abort, abort_reason: abort ? abort.reason : null,
      });
    } catch (err) {
      if (!progressWarned) {
        progressWarned = true;
        console.warn(`[model-identity] verify onProgress threw: ${err && err.message}`);
      }
    }
  };
  report();

  for (const row of rows) {
    let rowError = null;
    try {
      const candidates = _buildCandidates(db, row);
      const offeredIds = candidates.map((c) => c.identity_id);
      const reversed = candidates.slice().reverse();
      const promptA = _buildVerifyPrompt(row, candidates);
      const promptB = _buildVerifyPrompt(row, reversed);

      let rawA;
      let rawB;
      let callInfo = { model: '', provider: null };
      const callPair = async () => {
        const resultA = await llmCaller({ system: promptA.system, user: promptA.user, row, candidates });
        const resultB = await llmCaller({ system: promptB.system, user: promptB.user, row, candidates: reversed });
        rawA = typeof resultA === 'string' ? resultA : resultA?.text;
        rawB = typeof resultB === 'string' ? resultB : resultB?.text;
        callInfo = {
          model: (typeof resultA === 'object' && resultA?.model) || (typeof resultB === 'object' && resultB?.model) || '',
          provider: (typeof resultA === 'object' && resultA?.provider) || (typeof resultB === 'object' && resultB?.provider) || null,
        };
      };
      const configurationOf = (err) => require('../http/model-provider-ca').classifyConnectionError(err instanceof Error ? err : new Error(String(err))).configuration;
      try {
        try {
          await callPair();
          configStreak = 0;
        } catch (firstErr) {
          // A configuration error says nothing about this row: no audit
          // row, no backoff. It ends the run only when nothing has succeeded
          // yet (the first request of the run) or after CONFIG_ABORT_STREAK
          // consecutive failures; a lone blip (one EHOSTUNREACH after 61 good
          // rows) is retried once after RETRY_WAIT_MS and, if that fails too,
          // costs only this row.
          const firstConfiguration = configurationOf(firstErr);
          if (!firstConfiguration) throw firstErr;
          configStreak += 1;
          if (done === 0 || configStreak >= CONFIG_ABORT_STREAK) {
            abort = { reason: firstConfiguration, error: firstErr };
            break;
          }
          await wait(RETRY_WAIT_MS);
          try {
            await callPair();
            configStreak = 0;
          } catch (retryErr) {
            const retryConfiguration = configurationOf(retryErr);
            if (retryConfiguration) {
              configStreak += 1;
              if (configStreak >= CONFIG_ABORT_STREAK) {
                abort = { reason: retryConfiguration, error: retryErr };
                break;
              }
            }
            throw retryErr;
          }
        }
      } catch (err) {
        // A throw (timeout/transport) is NOT a verdict -- the row stays
        // 'grammar'; an audit row (decision='error') feeds the 60-min backoff.
        const result = store.recordVerifyError(db, {
          registryId: row.registry_id, message: err && err.message ? err.message : String(err),
          model: callInfo.model, provider: callInfo.provider, promptHash: promptA.promptHash,
        });
        if (result.skipped) skipped += 1; else errored += 1;
        rowError = err;
        continue;
      }

      const verdictA = _parseVerdict(rawA);
      const verdictB = _parseVerdict(rawB);

      if (!verdictA || !verdictB) {
        const proposedJson = JSON.stringify({ ...((verdictA && verdictA.proposed) || (verdictB && verdictB.proposed) || {}), reason: 'unparsed' });
        const result = store.recordVerifyDisputed(db, {
          registryId: row.registry_id,
          verdictA: verdictA || { raw: rawA },
          verdictB: verdictB || { raw: rawB },
          model: callInfo.model, provider: callInfo.provider, promptHash: promptA.promptHash, proposedJson,
        });
        if (result.skipped) skipped += 1; else disputed += 1;
        continue;
      }

      const agreement = _agree(verdictA, verdictB, { offeredIds, currentIdentityId: row.identity_id, row });
      const audit = { canonical_a: agreement.canonicalA ?? null, canonical_b: agreement.canonicalB ?? null };
      if (agreement.agreed && agreement.unchanged) {
        // Agreed id = the row's current identity: nothing to propose. The map
        // row is untouched; an 'unchanged' audit row retires it from verify.
        const result = store.recordVerifyUnchanged(db, {
          registryId: row.registry_id, verdictA, verdictB, model: callInfo.model, provider: callInfo.provider,
          promptHash: promptA.promptHash, proposedJson: JSON.stringify({ ...(verdictA.proposed || {}), ...audit }),
        });
        if (result.skipped) skipped += 1; else unchanged += 1;
      } else if (agreement.agreed) {
        const proposedJson = JSON.stringify({ ...(verdictA.proposed || {}), ...audit, ...(agreement.newMaker ? { new_maker: true } : {}) });
        const result = store.recordVerifyProposed(db, {
          registryId: row.registry_id, identityId: agreement.identityId, variant: agreement.variant, revision: agreement.revision,
          newIdentity: agreement.newIdentity || null,
          verdictA, verdictB, model: callInfo.model, provider: callInfo.provider, promptHash: promptA.promptHash, proposedJson,
        });
        if (result.skipped) skipped += 1; else proposed += 1;
      } else {
        // A same_as-not-offered disagreement records WHY, distinct from
        // the ordinary "the two verdicts disagreed" case.
        const proposedJson = agreement.reason === 'same_as_not_offered'
          ? JSON.stringify({ reason: agreement.reason, ...audit })
          : JSON.stringify({ ...(verdictA.proposed || verdictB.proposed || {}), reason: agreement.reason, ...audit });
        const result = store.recordVerifyDisputed(db, {
          registryId: row.registry_id, verdictA, verdictB,
          model: callInfo.model, provider: callInfo.provider, promptHash: promptA.promptHash, proposedJson,
        });
        if (result.skipped) skipped += 1; else disputed += 1;
      }
    } finally {
      if (!abort) {
        done += 1;
        report(rowError);
      }
    }
  }

  if (abort) {
    report(abort.error);
    return { verified: done, proposed, unchanged, disputed, errored, skipped, aborted: true, abort_reason: abort.reason, response_format: _runSent };
  }
  return { verified: rows.length, proposed, unchanged, disputed, errored, skipped, response_format: _runSent };
}

// POST /:registry_id/confirm: human verdict, always wins over any
// LLM proposal or grammar default. Returns { ok:true, row } | { ok:false,
// code:'not_found' } (caller returns 404) | { ok:false, code:'identity_not_found' }
// (caller returns 400 -- an explicit identityId override that names no
// row in model_identity must never be written, or the map row would
// dangle a foreign identity_id with no enforced FK).
function confirm(brain, registryId, { identityId } = {}) {
  const result = store.confirmMapRow(brain.getDb(), registryId, { identityId });
  if (result && result.ok) regenerateGroups(brain);
  return result;
}

// POST /:registry_id/reject: singleton fallback identity.
// Returns null when the registry id has no map row (caller returns 404).
function reject(brain, registryId) {
  const row = store.rejectMapRow(brain.getDb(), registryId);
  if (row) regenerateGroups(brain);
  return row;
}

module.exports = {
  rebuildIdentityMap,
  scheduleRebuild,
  parseModelId,
  parsePhrase,
  verifyPending,
  confirm,
  reject,
  VERIFY_CONFIDENCE_BELOW,
  VERIFY_BATCH,
  CANDIDATE_CAP,
  _pendingRebuild,
  _buildVerifyPrompt,
  scheduleVerifyIfLowConfidence,
  startVerifyInBackground,
  getVerifyStatus,
  _pendingVerify,
  _clearVerifyAbortSuppression,
  _defaultLlmCaller,
  VERDICT_SCHEMA,
  _parseVerdict,
  _agree,
  _canonicalIdentityOf,
  _verifyCallParams,
  VERIFY_MAX_TOKENS,
  VERIFY_TIMEOUT_MS,
};
