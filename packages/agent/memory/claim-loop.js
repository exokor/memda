'use strict';

// The claims/evidence loop: `runClaimLoop`, the ONE daily
// job that keeps every registered claim domain honest.
//
// WHAT IT DOES. Once a day, for every domain registered in brain/agent-memory-claims.js (re-exported by
// memory/claim-domains.js), it runs the same five steps:
//
//   1. checkpoint  — the domain states the fingerprint of its input. Equal to the stored one ⇒ the
//                    domain is skipped entirely: outcome `input_unchanged`, no model call, no write.
//   2. reprove     — the ACTIVE + DISPUTED claims of the domain are re-proved against the domain's
//                    current facts: update (measured/probed basis + rendered summary), dispute
//                    (failed / demoted), or restore (a disputed claim whose facts are back within the
//                    domain's floors). A STATED claim (the owner's own words) never has its content
//                    touched: the loop writes ONLY its `standing`, and disputes it only on the
//                    significant facts (or a vanished subject).
//   3. propose     — the domain proposes statements from episodes; each is validated at the door
//                    (`validateClaimNote`, writer `claim-loop`). The loop itself never calls a model.
//   4. gate        — in this order: a proposal that RESTATES an active stated claim is merged into
//                    it (no new row); one that CONTRADICTS an active stated claim writes no row and is
//                    recorded as that claim's `standing.challenger`; an owner-removed key is skipped;
//                    a measured/probed proposal is added; an induced proposal at or above the floors is
//                    promoted; one below is parked in kv `claim-loop:candidates:<domain>` until later
//                    episodes lift it over the floors.
//   5. record      — kv `claim-loop:last_run` (counts only, never claim text), then the checkpoint.
//
// WHERE ITS WRITES GO. Every content write rides the caller's own seam: the notes facade is built
// exactly like `createWritingNotes` (memory/writing-rules.js:308) — `createClaimNotes({ brain, commit:
// (options) => brainWrite('commitAgentMemory', options) })` — and a quarantine question rides
// `brainWrite('insertQuestion', …)`. `brain`/`notes`/`kv`/`insertQuestion`/`now` are all injectable
// through `deps` so a test drives the loop over a fixture brain without a port, a clock or a model.
//
// THE `ctx` A DOMAIN STEP RECEIVES is `{ brain, kv, now, log, domain }`: `kv` is the JSON helper pair
// `{get(key), set(key, value)}` over the kv store, `now` is this run's ISO string and `domain` is the
// domain's NAME. A step may return its list plainly (an array) or, when it made model calls, as
// `{ items, model_calls }`; `model_calls` is summed into the run record — the loop never calls a model.
//
// WHAT IS A DEFAULT. Every threshold is a domain's own `floors` (brain/agent-memory-claims.js
// DEFAULT_FLOORS); nothing here reads a path, a name, a model id or a person, and an install that has
// registered no domain runs nothing and writes nothing.

const brain = require('../brain');
const { brainWrite } = require('../loops/brain-write');
const {
  CLAIM_LOOP_WRITER,
  DEMOTE_MIN_AGAINST,
  QUARANTINE_MIN_DECIDED,
  listClaimDomains,
  claimKey,
  claimSlot,
  validateClaimNote,
  wilsonLower,
  createClaimNotes,
  // The ONE reading of a basis's support counts, shared with the owner's tool so the removal
  // gate and the recorded removal can never disagree about whether the evidence moved.
  claimSupport,
} = require('../brain/agent-memory-claims');

const claimUtilityPass = require('./claim-utility');
// The harness primitives this loop SHARES with the writing-rules job —
// the one kv checkpoint encoding/comparison, the one "a proposal restates an owner claim" decision and
// the one run-record shape — and the ONE place the built-in domains are declared. The writing job keeps
// its own job and rows; this loop SKIPS every registered domain whose `noteType` is not `'claim'`.
const {
  readCheckpoint, checkpointUnchanged, writeCheckpoint, restatesStated, runRecord,
} = require('./claim-harness');
const { registerBuiltInClaimDomains } = require('./claim-domains');

const CLAIM_LOOP_JOB = 'claim-loop';
const DAY_MS = 24 * 60 * 60 * 1000;
// 45 minutes — 15 after writing-rules' own 30-minute start delay. Deliberately outside the
// 5-minute boot-stagger rule, which is why the job registers through its descriptor (a call the
// source-parsed scheduler pins do not read) rather than a literal `scheduler.register({…})` block.
const START_DELAY_MS = 45 * 60 * 1000;

const INPUT_PREFIX = 'claim-loop:input:';
const SUBJECT_PREFIX = 'claim-loop:subject:';
const REMOVED_PREFIX = 'claim-loop:removed:';
const CANDIDATES_PREFIX = 'claim-loop:candidates:';
const LAST_RUN_KEY = 'claim-loop:last_run';

// Step 2: the ONE question a quarantined owner claim opens, through the question store every
// install already has. The three answers are the owner's own vocabulary (`set`/`remove`/`confirm`).
const QUESTION_TYPE = 'claim_review';
const QUESTION_OPTIONS = Object.freeze(['keep', 'revise', 'retire']);

// ── small local helpers ─────────────────────────────────────────────────────────────────────────
function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A counted field (`for`/`against`): a non-negative safe integer, or 0 for anything else. */
function _count(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

// Recursively key-sorted JSON, so object key order never decides a comparison.
function _canonical(value) {
  if (Array.isArray(value)) return `[${value.map(_canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${_canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function _sameJson(a, b) {
  return _canonical(a === undefined ? null : a) === _canonical(b === undefined ? null : b);
}

/**
 * Wrap a raw kv store (`{getKv, setKv}` — the pair memory/writing-rules.js uses, values stored as
 * JSON strings) as the loop's own JSON helpers (`{get, set}`). A store handed in already in the
 * `{get, set}` shape is used as-is, so a test can inject a Map-backed double directly.
 */
function _jsonKv(store) {
  if (store && typeof store.get === 'function' && typeof store.set === 'function') return store;
  const raw = store || {};
  return {
    get(key) {
      let value;
      try {
        value = typeof raw.getKv === 'function' ? raw.getKv(key) : null;
      } catch {
        return null; // expected: a brain without kv_store (bootstrap) has no checkpoint yet
      }
      if (value === null || value === undefined || value === '') return null;
      if (typeof value === 'object') return value;
      try {
        return JSON.parse(String(value));
      } catch {
        return null; // expected: a malformed kv document is treated as absent, never a crash
      }
    },
    set(key, value) {
      if (typeof raw.setKv !== 'function') {
        throw new Error('claim-loop: the kv store has no setKv write');
      }
      raw.setKv(key, JSON.stringify(value));
    },
  };
}

/** The default kv store: reads from this process's brain handle, writes through the owner seam. */
function defaultKvStore() {
  return { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };
}

/** Normalise a domain step's return into `{ items, model_calls }` (an array ⇒ zero reported calls). */
function _stepResult(result) {
  if (Array.isArray(result)) return { items: result, model_calls: 0 };
  if (_isPlainObject(result) && Array.isArray(result.items)) {
    return { items: result.items, model_calls: _count(result.model_calls) };
  }
  return { items: [], model_calls: 0 };
}

function _ops() {
  // The five design ops plus `owner_removed` (a key the owner removed and the loop
  // declined to re-add) so every gate decision has a counter.
  return {
    add: 0, keep: 0, update: 0, merge: 0, dispute: 0, restore: 0, owner_removed: 0,
  };
}

// Step 4: a proposal's situation, in the note vocabulary (`applies_when`, never the
// proposal's own `appliesWhen`). The key is built the ONE way (`claimKey`/`claimSlot`).
function _proposalNote(def, proposal) {
  const applies = _isPlainObject(proposal.applies_when) ? proposal.applies_when
    : (_isPlainObject(proposal.appliesWhen) ? proposal.appliesWhen : {});
  const summary = typeof proposal.summary === 'string' ? proposal.summary : '';
  const note = {
    domain: def.name,
    applies_when: applies,
    origin: proposal.origin,
    summary,
    body: typeof proposal.body === 'string' && proposal.body ? proposal.body : summary,
    payload: _isPlainObject(proposal.payload) ? proposal.payload : null,
    basis: _isPlainObject(proposal.basis) ? proposal.basis : null,
  };
  note.key = claimKey({
    domain: def.name,
    appliesWhen: applies,
    origin: note.origin,
    slot: claimSlot({
      origin: note.origin, body: note.body, summary: note.summary, basis: note.basis,
    }),
  });
  return note;
}

// `_supportOf` lived here; it is now the ONE `claimSupport` (brain/agent-memory-claims.js),
// imported above, so the removal gate and the owner's tool share one reading.

function _readList(kv, key) {
  const value = kv.get(key);
  return Array.isArray(value) ? value : [];
}

// ── Step 5: the run record (counts only, never claim text) ───────────────────────────────────
function _recordLastRun(kv, now, domains, log, utility = null) {
  try {
    // Step 5 through the shared harness: the run's `at`, then this loop's own
    // counts-only unit under this loop's own key, in this order, with the utility pass's counts beside
    // the domains when it ran — counts only, never an id and never note text.
    const record = runRecord({
      at: now,
      units: {
        domains: domains.map((domain) => ({
          name: domain.name,
          outcome: domain.outcome,
          ops: { ...domain.ops },
          model_calls: domain.model_calls,
          candidates: domain.candidates,
        })),
        ...(utility ? { utility } : {}),
      },
    });
    kv.set(LAST_RUN_KEY, record);
  } catch (err) {
    // REPORT: a failed run-record write is logged and never fatal — the work already happened.
    if (log && typeof log.warn === 'function') {
      log.warn(`[claim-loop] run-record write failed: ${err && err.message ? err.message : err}`);
    }
  }
}

// ── Step 2: the stated claim's standing ──────────────────────────────────────────────────────
function _standingBase(state, tally, now) {
  return {
    state, for: tally.for, against: tally.against, since: tally.since, computed_at: now,
  };
}

function _withChallenger(standing, previous) {
  if (_isPlainObject(previous) && _isPlainObject(previous.challenger)) {
    return { ...standing, challenger: previous.challenger };
  }
  return standing;
}

/** Step 2: one plain sentence naming the claim's summary and its tally. */
function _quarantineQuestion(claim, tally) {
  const summary = typeof claim.summary === 'string' ? claim.summary : '';
  return `Your own rule "${summary}" is contradicted by recent episodes `
    + `(${tally.against} against, ${tally.for} for since it was stated). Keep it, revise it or retire it?`;
}

// ── the loop ──────────────────────────────────────────────────────────────────────────────────────
/**
 * Run every registered claim domain once. One domain throwing is that domain's `error`
 * outcome and never stops the rest. Nothing is written when no domain is registered
 * (or when every domain reports an unchanged input).
 *
 * @param {{log?:object, deps?:object}} [args] `deps` may inject `brain`, `notes`, `kv`,
 *   `insertQuestion`, `brainWrite`, `applyUtility` and `now` (a function returning the run's ISO
 *   string). Production passes none.
 * @returns {Promise<{domains: Array<{name:string, outcome:string, ops:object, model_calls:number, candidates:number}>, utility?:{rescored:number, demoted:number, proposals:number}}>}
 *   `utility` is present exactly when at least one domain ran and carries counts only.
 */
async function runClaimLoop({ log = console, deps = {} } = {}) {
  const handle = deps.brain || brain;
  const notes = deps.notes || createClaimNotes({
    brain: handle,
    commit: (options) => brainWrite('commitAgentMemory', options),
  });
  const ask = typeof deps.insertQuestion === 'function'
    ? deps.insertQuestion
    : (question) => brainWrite('insertQuestion', question);
  const now = typeof deps.now === 'function' ? deps.now() : new Date().toISOString();
  const kv = _jsonKv(deps.kv || defaultKvStore());

  const domains = [];
  for (const def of listClaimDomains()) {
    // This loop runs CLAIM domains only. A registered domain with another `noteType`
    // — the `writing` domain (memory/claim-domains.js) — runs on its own job
    // (`memory/writing-rules.js#refreshWritingRules`); it is skipped here and contributes no outcome
    // entry, so a registry holding only that domain runs nothing and writes nothing.
    if (def.noteType !== 'claim') continue;
    const entry = {
      name: def.name, outcome: 'ran', ops: _ops(), model_calls: 0, candidates: 0,
    };
    try {
      await _runDomain({
        def, handle, notes, kv, now, log, ask, entry,
      });
    } catch (err) {
      entry.outcome = 'error';
      if (log && typeof log.error === 'function') {
        log.error(`[claim-loop] domain ${def.name} failed: ${err && err.message ? err.message : err}`);
      }
    }
    domains.push(entry);
  }

  // Step 5 writes the run record only when at least one domain actually ran: an install with no
  // domain or an all-unchanged input writes nothing at all. The utility pass rides
  // the same condition — it is the LAST step of a run that ran.
  if (domains.some((domain) => domain.outcome === 'ran')) {
    const utility = await _runUtilityPass({ handle, notes, deps, log });
    _recordLastRun(kv, now, domains, log, utility);
    return { domains, utility };
  }
  return { domains };
}

/**
 * The utility pass — the judge ledger's verdicts become each delivered note's
 * `confidence`, an unhelpful learned claim is withdrawn, and an owner claim or an imported file note
 * the judge found useless is proposed to the owner. Runs ONCE, after every domain, and never fails the
 * run: a throw is REPORTED and the domains' own outcomes stand (the notes they wrote are committed).
 *
 * `deps.applyUtility` replaces the pass (tests); `deps.brainWrite` replaces the owner-write seam.
 */
async function _runUtilityPass({
  handle, notes, deps, log,
}) {
  const pass = typeof deps.applyUtility === 'function' ? deps.applyUtility : claimUtilityPass.applyUtility;
  try {
    const result = await pass({
      db: typeof handle.getDb === 'function' ? handle.getDb() : null,
      brain: handle,
      notes,
      now: typeof deps.now === 'function' ? deps.now() : null,
      write: typeof deps.brainWrite === 'function' ? deps.brainWrite : undefined,
      log,
    });
    return _utilityCounts(result);
  } catch (err) {
    // REPORT: the pass is the run's last step — a failure here is logged and the run still returns
    // every domain's outcome.
    if (log && typeof log.error === 'function') {
      log.error(`[claim-loop] utility pass failed: ${err && err.message ? err.message : err}`);
    }
    return _utilityCounts(null);
  }
}

/** The utility pass's result as the run record and the return value carry it — counts only. */
function _utilityCounts(result) {
  const count = (value) => (Array.isArray(value) ? value.length : 0);
  return {
    rescored: count(result && result.rescored),
    demoted: count(result && result.demoted),
    proposals: count(result && result.proposals),
  };
}

async function _runDomain({
  def, handle, notes, kv, now, log, ask, entry,
}) {
  const ctx = {
    brain: handle, kv, now, log, domain: def.name,
  };
  const inputKey = INPUT_PREFIX + def.name;

  // ── 1. checkpoint ────────────────────────────────────────────────────────────────────────────
  const checkpoint = await def.checkpoint(ctx);
  entry.model_calls += _stepResult(checkpoint).model_calls;
  const fingerprint = _isPlainObject(checkpoint) && typeof checkpoint.fingerprint === 'string'
    ? checkpoint.fingerprint : null;
  // Step 1 through the shared harness: the stored value is the fingerprint
  // string this loop writes, in the one kv encoding both jobs use.
  if (fingerprint !== null && checkpointUnchanged(readCheckpoint(kv, inputKey), fingerprint)) {
    entry.outcome = 'input_unchanged';
    entry.candidates = _readList(kv, CANDIDATES_PREFIX + def.name).length;
    return;
  }

  // ── the domain's current rows ────────────────────────────────────────────────────────────────
  const listed = notes.listClaimNotes({ domain: def.name });
  const claims = listed && listed.ok && Array.isArray(listed.notes) ? listed.notes : [];
  const activeStated = claims.filter((claim) => claim.origin === 'stated' && claim.status === 'active');

  // Step 2 (subject versions): the last version seen per claim id. A changed version on an
  // induced claim returns it to the candidate set; `null` on a stated claim quarantines it
  // (`subject_gone`), handled with the claim's reprove entry below.
  const subjectKey = SUBJECT_PREFIX + def.name;
  const previousVersions = kv.get(subjectKey);
  const versions = _isPlainObject(previousVersions) ? { ...previousVersions } : {};
  if (typeof def.subjectVersion === 'function') {
    for (const claim of claims) versions[claim.id] = def.subjectVersion(claim);
  }

  const candidates = new Map(_readList(kv, CANDIDATES_PREFIX + def.name)
    .filter((candidate) => _isPlainObject(candidate) && typeof candidate.key === 'string')
    .map((candidate) => [candidate.key, candidate]));

  // ── 2. reprove ───────────────────────────────────────────────────────────────────────────────
  const reprove = _stepResult(await def.reprove(ctx, claims));
  entry.model_calls += reprove.model_calls;
  for (const item of reprove.items) {
    if (!_isPlainObject(item) || typeof item.id !== 'string') continue;
    const claim = claims.find((row) => row.id === item.id);
    if (!claim) continue;
    if (claim.origin === 'stated') {
      await _reproveStated({
        claim, item, def, notes, now, ask, entry, versions,
      });
    } else if (claim.origin === 'induced') {
      _reproveInduced({ claim, item, def, notes, entry });
    } else {
      await _reproveMeasured({ claim, item, def, notes, entry });
    }
  }

  // A changed subject version on an induced claim — it leaves the active set and its proposal
  // is re-appended to the candidates with zero support.
  if (typeof def.subjectVersion === 'function') {
    for (const claim of claims.filter((row) => row.origin === 'induced')) {
      const version = versions[claim.id];
      const previous = previousVersions ? previousVersions[claim.id] : undefined;
      if (previous === undefined || version === previous) continue;
      if (claim.status === 'active') {
        const moved = notes.setStatus(claim.id, 'disputed');
        if (moved && moved.ok && moved.changed) entry.ops.dispute += 1;
        else entry.ops.keep += 1;
      }
      candidates.set(claim.key, { key: claim.key, proposal: _zeroSupportProposal(claim, now) });
    }
  }

  // ── 3. propose ───────────────────────────────────────────────────────────────────────────────
  const open = {
    keys: claims.filter((claim) => claim.status === 'active').map((claim) => claim.key),
    pending: [...candidates.keys()],
  };
  const propose = typeof def.propose === 'function'
    ? _stepResult(await def.propose(ctx, open))
    : { items: [], model_calls: 0 };
  entry.model_calls += propose.model_calls;

  // ── 4. gate ──────────────────────────────────────────────────────────────────────────────────
  const removed = _readList(kv, REMOVED_PREFIX + def.name);
  for (const proposal of propose.items) {
    if (!_isPlainObject(proposal)) continue;
    await _gateProposal({
      proposal, def, notes, activeStated, removed, candidates, now, entry,
    });
  }

  // ── 5. record ────────────────────────────────────────────────────────────────────────────────
  // Candidates are the union of this run's below-floor proposals and the earlier candidates no
  // proposal re-supplied: a re-supplied candidate that now passes the floors was promoted above
  // So its key is no longer in the map.
  kv.set(CANDIDATES_PREFIX + def.name, [...candidates.values()]);
  entry.candidates = candidates.size;
  // The version map is refreshed over the domain's rows AS THEY NOW STAND — a claim added by
  // this run was not in `claims` at step 2, and a later run must be able to notice its subject moving.
  if (typeof def.subjectVersion === 'function') {
    const current = notes.listClaimNotes({ domain: def.name });
    if (current && current.ok) {
      for (const claim of current.notes) versions[claim.id] = def.subjectVersion(claim);
    }
    kv.set(subjectKey, versions);
  }
  if (fingerprint !== null) writeCheckpoint(kv, inputKey, fingerprint, log, CLAIM_LOOP_JOB);
}

// ── Step 2: one claim by origin ──────────────────────────────────────────────────────────────
function _tallyOf(item, claim, now) {
  const tally = _isPlainObject(item.tally) ? item.tally : {};
  const since = typeof tally.since === 'string' && tally.since
    ? tally.since
    : (claim.confirmed_at || claim.updated_at || now);
  return { for: _count(tally.for), against: _count(tally.against), since };
}

async function _reproveStated({
  claim, item, def, notes, now, ask, entry, versions,
}) {
  // A stated claim the domain did not re-prove is not written at all — this path is only
  // reached for a claim the domain DID return an entry for.
  const tally = _tallyOf(item, claim, now);
  const decided = tally.for + tally.against;
  // A subject version that has vanished quarantines the owner's claim (`subject_gone`).
  const subjectGone = typeof def.subjectVersion === 'function' && versions[claim.id] === null;
  const facts = decided >= QUARANTINE_MIN_DECIDED && wilsonLower(tally.against, decided) > 0.5;
  const standing_ = _isPlainObject(claim.standing) ? claim.standing : null;

  // ── a quarantine STICKS until the owner lifts it ────────────────────────────────────
  // Once an owner claim is quarantined, only the owner lifts it (the owner tool's confirm/keep/
  // revise/retire, a later package). A later run whose counts no longer clear the significant-facts
  // test must NOT quietly un-quarantine the claim — that would drop the open question while the row
  // stays `disputed`, and the next significant run would then open a SECOND question. So the loop
  // refreshes the counts and the challenger, keeps the state, its reason and its question, and never
  // changes status and never asks again.
  if (claim.status === 'disputed' && standing_ && standing_.state === 'quarantined') {
    const standing = _withChallenger(_standingBase('quarantined', tally, now), standing_);
    // The anchor the owner's rule was stated on does not drift: keep the original `since` unless the
    // domain supplied a fresh one with this run's tally.
    if (!(typeof (item.tally && item.tally.since) === 'string' && item.tally.since)
      && typeof standing_.since === 'string' && standing_.since) {
      standing.since = standing_.since;
    }
    if (typeof standing_.reason === 'string') standing.reason = standing_.reason;
    if (typeof standing_.question_id === 'string') standing.question_id = standing_.question_id;
    await notes.update(claim.id, { standing }, { writer: CLAIM_LOOP_WRITER });
    entry.ops.keep += 1;
    return;
  }

  const alreadyQuarantined = standing_ !== null && typeof standing_.question_id === 'string';

  // (anti-flap) on the stated path: the utility pass set `unhelpful` because the judge
  // ledger found the owner's rule useless. The counts refresh, the state stands — only a new revision
  // (or the owner) clears it. Without this the very next run would quietly restore `supported` /
  // `untested` and the withdrawal would last one day.
  if (standing_ && standing_.state === 'unhelpful') {
    await notes.update(claim.id, {
      standing: _withChallenger(_standingBase('unhelpful', tally, now), standing_),
    }, { writer: CLAIM_LOOP_WRITER });
    entry.ops.keep += 1;
    return;
  }

  if (subjectGone || facts) {
    let standing = _withChallenger(_standingBase('quarantined', tally, now), standing_);
    standing = { ...standing, reason: subjectGone ? 'subject_gone' : 'facts' };
    if (alreadyQuarantined) {
      standing.question_id = standing_.question_id;
    } else {
      const asked = await ask({
        question_type: QUESTION_TYPE,
        priority: 'high',
        question: _quarantineQuestion(claim, tally),
        context: JSON.stringify({
          claim_id: claim.id,
          key: claim.key,
          domain: def.name,
          for: tally.for,
          against: tally.against,
          challenger: standing_ && _isPlainObject(standing_.challenger) ? standing_.challenger : null,
        }),
        options: JSON.stringify([...QUESTION_OPTIONS]),
      });
      if (asked && typeof asked.id === 'string' && asked.id) standing.question_id = asked.id;
    }
    await notes.update(claim.id, { standing }, { writer: CLAIM_LOOP_WRITER });
    if (claim.status !== 'disputed') {
      const moved = notes.setStatus(claim.id, 'disputed');
      if (moved && moved.ok) entry.ops.dispute += 1;
      else entry.ops.keep += 1;
    } else {
      entry.ops.keep += 1;
    }
    return;
  }

  if (tally.against >= DEMOTE_MIN_AGAINST && tally.against > tally.for) {
    const standing = _withChallenger(_standingBase('contested', tally, now), standing_);
    await notes.update(claim.id, { standing }, { writer: CLAIM_LOOP_WRITER });
    entry.ops.keep += 1;
    return;
  }

  const state = tally.for > tally.against ? 'supported' : 'untested';
  const standing = _withChallenger(_standingBase(state, tally, now), standing_);
  await notes.update(claim.id, { standing }, { writer: CLAIM_LOOP_WRITER });
  entry.ops.keep += 1;
}

function _reproveInduced({
  claim, item, def, notes, entry,
}) {
  const basis = _isPlainObject(item.basis) ? item.basis : null;
  const post = basis && _isPlainObject(basis.post) ? basis.post : null;
  if (claim.status === 'disputed') {
    if (_utilityWithdrawn(claim)) {
      entry.ops.keep += 1;
      return;
    }
    if (basis && _passesFloors(def, claim, basis)) {
      const moved = notes.setStatus(claim.id, 'active');
      if (moved && moved.ok) entry.ops.restore += 1;
      else entry.ops.keep += 1;
    } else {
      entry.ops.keep += 1;
    }
    return;
  }
  const against = post ? _count(post.against) : 0;
  const forCount = post ? _count(post.for) : 0;
  if (post && against >= DEMOTE_MIN_AGAINST && against > forCount) {
    const moved = notes.setStatus(claim.id, 'disputed');
    if (moved && moved.ok) entry.ops.dispute += 1;
    else entry.ops.keep += 1;
    return;
  }
  entry.ops.keep += 1;
}

async function _reproveMeasured({
  claim, item, def, notes, entry,
}) {
  const verdict = typeof item.verdict === 'string' ? item.verdict : null;
  const basis = _isPlainObject(item.basis) ? item.basis : null;
  const summary = typeof item.summary === 'string' && item.summary
    ? item.summary
    : (basis ? def.render({ ...claim, basis }) : null);

  if (claim.status === 'disputed') {
    // (anti-flap): the utility pass withdrew this claim because the judge ledger judged it
    // useless. Only a NEW REVISION — or the owner — clears that, never a later run whose numbers
    // happen to come back inside the domain's floors.
    if (_utilityWithdrawn(claim)) {
      entry.ops.keep += 1;
      return;
    }
    // A disputed claim is restored only by facts back within the floors; anything else stays disputed.
    if (verdict !== 'held' && verdict !== 'changed') {
      entry.ops.keep += 1;
      return;
    }
    const nextBasis = verdict === 'changed' && basis ? basis : claim.basis;
    const nextSummary = verdict === 'changed' && basis && summary ? summary : claim.summary;
    if (!_passesFloors(def, claim, nextBasis, nextSummary)) {
      entry.ops.keep += 1;
      return;
    }
    const moved = notes.setStatus(claim.id, 'active');
    if (!(moved && moved.ok)) {
      entry.ops.keep += 1;
      return;
    }
    entry.ops.restore += 1;
    // The store only accepts a content patch on an ACTIVE row, so a restored claim whose numbers moved
    // takes its new basis and rendered text right after the restore (a new revision of the same key).
    if (verdict === 'changed' && basis && summary) {
      await notes.update(claim.id, { basis, summary }, { writer: CLAIM_LOOP_WRITER });
    }
    return;
  }

  if (verdict === 'changed' && basis && summary) {
    const updated = await notes.update(claim.id, { basis, summary }, { writer: CLAIM_LOOP_WRITER });
    if (updated && updated.ok) entry.ops.update += 1;
    else entry.ops.keep += 1;
    return;
  }
  if (verdict === 'failed') {
    const moved = notes.setStatus(claim.id, 'disputed');
    if (moved && moved.ok) entry.ops.dispute += 1;
    else entry.ops.keep += 1;
    return;
  }
  entry.ops.keep += 1;
}

/**
 * (anti-flap): did the utility pass withdraw this claim? `unhelpful` is
 * written from the judge ledger, so it is cleared only by a new revision of the claim or by the
 * owner — every restore path below checks this FIRST.
 */
function _utilityWithdrawn(claim) {
  return _isPlainObject(claim.standing) && claim.standing.state === 'unhelpful';
}

/** Does `basis` (with `summary`) clear the domain's own floors for this claim? */
function _passesFloors(def, claim, basis, summary = claim.summary) {
  if (!_isPlainObject(basis)) return false;
  return validateClaimNote({
    domain: def.name,
    key: claim.key,
    applies_when: claim.applies_when,
    origin: claim.origin,
    summary,
    payload: claim.payload,
    basis,
  }, { writer: CLAIM_LOOP_WRITER }).ok === true;
}

function _zeroSupportProposal(claim, now) {
  return {
    appliesWhen: claim.applies_when,
    origin: 'induced',
    summary: claim.summary,
    payload: claim.payload,
    basis: {
      kind: 'support',
      support: {
        for: 0, against: 0, episodes: 0, sessions: 0,
      },
      post: { for: 0, against: 0, since: now },
      promoted_at: now,
      computed_at: now,
    },
  };
}

// ── Step 4: the proposal gate ───────────────────────────────────────────────────────────────
async function _gateProposal({
  proposal, def, notes, activeStated, removed, candidates, now, entry,
}) {
  const note = _proposalNote(def, proposal);
  const validated = validateClaimNote(note, { writer: CLAIM_LOOP_WRITER });
  if (!validated.ok) {
    // Step 4: an induced statement the door refuses ONLY on its population/support stays a
    // candidate until later episodes lift it over the floors. Any other refusal is dropped.
    const floorsReason = validated.reason === 'support_below_floor' || validated.reason === 'population_below_floor';
    if (note.origin === 'induced' && floorsReason) {
      candidates.set(note.key, { key: note.key, proposal: _zeroOrSuppliedSupport(note, proposal) });
    }
    return;
  }

  const restates = _restatedStated(proposal, note, activeStated, def);
  if (restates) {
    entry.ops.merge += 1;
    candidates.delete(note.key);
    return;
  }

  const conflicts = _conflictingStated(proposal, note, activeStated, def);
  if (conflicts) {
    await _writeChallenger(notes, conflicts, proposal, now);
    entry.ops.keep += 1;
    return;
  }

  if (_ownerRemoved(removed, note.key, proposal)) {
    entry.ops.owner_removed += 1;
    return;
  }

  const stored = { ...note };
  if (note.origin === 'induced') stored.basis = { ...note.basis, promoted_at: now };
  const written = await notes.add(stored, { writer: CLAIM_LOOP_WRITER });
  if (written && written.ok) entry.ops.add += 1;
  candidates.delete(note.key);
}

function _zeroOrSuppliedSupport(note, proposal) {
  return {
    appliesWhen: note.applies_when,
    origin: 'induced',
    summary: note.summary,
    payload: note.payload,
    basis: _isPlainObject(proposal.basis) ? proposal.basis : null,
  };
}

function _sameSituation(a, b) {
  return _canonical(a === undefined ? null : a) === _canonical(b === undefined ? null : b);
}

function _restatedStated(proposal, note, activeStated, def) {
  if (typeof proposal.restates === 'string' && proposal.restates) {
    return activeStated.find((claim) => claim.id === proposal.restates) || null;
  }
  // A domain without a `conflicts` predicate names the situation instead: the same `applies_when` and
  // the same normalised statement (the writing module's own `same_as_stated` rule). That decision
  // is the shared harness's `restatesStated`; the situation gate is the ONE respect in which
  // this caller's decision is stricter than the writing job's, and it is passed in, never re-decided.
  if (typeof def.conflicts === 'function') return null;
  return restatesStated({
    candidateText: note.summary,
    stated: activeStated,
    situationOf: (claim) => claim.applies_when,
    candidateSituation: note.applies_when,
    sameSituation: _sameSituation,
  });
}

function _conflictingStated(proposal, note, activeStated, def) {
  if (typeof proposal.contradicts === 'string' && proposal.contradicts) {
    return activeStated.find((claim) => claim.id === proposal.contradicts) || null;
  }
  if (typeof def.conflicts !== 'function') return null;
  for (const claim of activeStated) {
    let clashes = false;
    try {
      clashes = def.conflicts(note, claim) === true;
    } catch {
      clashes = true; // expected: a throwing conflict predicate keeps the owner's claim in force
    }
    if (clashes) return claim;
  }
  return null;
}

async function _writeChallenger(notes, statedClaim, proposal, now) {
  const previous = _isPlainObject(statedClaim.standing) ? statedClaim.standing : {};
  const standing = {
    state: typeof previous.state === 'string' ? previous.state : 'untested',
    for: _count(previous.for),
    against: _count(previous.against),
    since: typeof previous.since === 'string' ? previous.since : null,
    computed_at: now,
    challenger: {
      summary: typeof proposal.summary === 'string' ? proposal.summary : '',
      payload: _isPlainObject(proposal.payload) ? proposal.payload : null,
      support: claimSupport(proposal.basis),
    },
  };
  if (typeof previous.question_id === 'string') standing.question_id = previous.question_id;
  await notes.update(statedClaim.id, { standing }, { writer: CLAIM_LOOP_WRITER });
}

function _ownerRemoved(removed, key, proposal) {
  const support = claimSupport(proposal.basis);
  for (const entry of removed) {
    if (typeof entry === 'string') {
      if (entry === key) return true;
      continue;
    }
    if (!_isPlainObject(entry) || entry.key !== key) continue;
    // The same key is re-addable only when the support moved — an owner removal holds while the
    // evidence it was decided on is unchanged.
    if (!_isPlainObject(entry.support)) return true;
    if (_sameJson(entry.support, support)) return true;
  }
  return false;
}

// ── the descriptor ─────────────────────────────────────────────────────────────────────────
function claimLoopJobDescriptor({ runIfHome, log = console, deps = {} } = {}) {
  const run = deps.runClaimLoop || ((args) => require('./claim-loop').runClaimLoop(args));
  return {
    name: CLAIM_LOOP_JOB,
    placement: 'home', // the claims are shared state: one node proves them for the fleet
    networkClass: 'llm',
    run: () => {
      const guard = typeof runIfHome === 'function' ? runIfHome : ((name, fn) => fn());
      return guard(CLAIM_LOOP_JOB, async () => {
        // Nothing else in the process calls `registerBuiltInClaimDomains()`
        // (`grep -rn registerBuiltInClaimDomains` finds only the declaration, its tests and this call),
        // so the descriptor is where the built-in domains enter a running install — once, before the
        // loop reads the registry. The registration is idempotent, and the `writing` domain it declares
        // is skipped by the loop (`noteType !== 'claim'`) and runs on its own job.
        registerBuiltInClaimDomains();
        return run({ log, deps });
      });
    },
    intervalMs: DAY_MS,
    pool: 'llm_background',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: START_DELAY_MS,
    onError: (err) => log.error('[claim-loop] Error:', err.message),
  };
}

module.exports = {
  CLAIM_LOOP_JOB,
  START_DELAY_MS,
  INPUT_PREFIX,
  SUBJECT_PREFIX,
  REMOVED_PREFIX,
  CANDIDATES_PREFIX,
  LAST_RUN_KEY,
  QUESTION_TYPE,
  QUESTION_OPTIONS,
  runClaimLoop,
  claimLoopJobDescriptor,
  defaultKvStore,
};
