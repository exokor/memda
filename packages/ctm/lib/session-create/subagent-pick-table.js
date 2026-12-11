'use strict';

// The CTM-side
// owner of the proxy's lead-worker pick table. The proxy swaps a lead token's
// `model: WORKER_MODEL_ALIAS` request to that session's current pick; THIS module decides what the
// table holds and pushes the full table on every launch, exit and delegate-pref mutation.
//
// A change WITHIN the routed class (route or model) applies to the next subagent request, so a
// push is enough. A change of CLASS (none/native/inherit/routed) only lands at the next launch of
// the lead, so CTM records `subagent-pick-pending-relaunch` and never auto-relaunches.
//
// Never throws: a proxy push failure (a proxy that is not running yet) is best-effort by contract --
// the table is replayed on the next spawn (oauth-proxy-supervisor.pushLeadWorkerPicks stores a copy).

// `model: WORKER_MODEL_ALIAS` is the one reserved worker alias; its single literal
// definition lives in lib/model-proxy/lead-worker-picks.js and is imported, never respelled.
const { WORKER_MODEL_ALIAS } = require('../model-proxy/lead-worker-picks');
// The two projection helpers live in subagent-pick.js (this module must
// NOT require provider-process.js, and provider-process.js requires THIS one -- the helpers sit in
// the leaf module so both can use them without a cycle).
const { projectLaunchRow, appliedNativeEffort } = require('./subagent-pick');

// ctmSessionId -> { ctmSessionId, alias, model, effort } (the exact entry shape the admin route takes).
const _entries = new Map();
// The KIND this session was last launched with (or last observed with). A class change vs
// this is what needs a relaunch, and is reported exactly once per change.
// The entry is the CONFIGURED launch identity -- { kind, model, effort, ...owner } --
// and an observation never mutates it. `effort` is the Codex native-child role-file effort ('' =
// known "no override"; null when the launch installed no role file, or the value is unknown), so an
// effort-only change is comparable without ever reusing a saved preference as if it were launch truth.
const _launchKindBySession = new Map();
// Sessions whose pick a refresh RESOLVED to a non-routed class since their routed launch.
const _clearedSessions = new Set();
// The per-owner memo of the LAST pending-relaunch notification, so the same desired
// state is reported once and a real change is reported again. Separate from the configured launch
// identity above (which must stay the truth about what was launched), in-memory only -- cleared on
// forget, on a new launch/adoption, on reset, and as soon as an observation matches the configured
// identity again (a return to the configured state spends the notice, so returning to the same
// target later is a real change); never a durable second store.
const _pendingNoticeBySession = new Map();
const _ownersBySession = new Map();
const _revisionsBySession = new Map();
const _mutationEpochs = new Map();
let _epochCounter = 0;
const MAX_PICK_REVISION = 0x7fffffff;
let _publishSequence = Promise.resolve();

let _deps = {
  listLiveLeadSessions: () => [],
  resolveSubagentPick: null,
  supervisor: null,
  readiness: null,
  recordDiagnostic: null,
};

// Single-flight: a call while a refresh is running sets the trailing flag; the running pass
// loops once more at the end, so N concurrent callers cost one pass + one trailing pass.
let _inFlight = null;
let _pendingRerun = false;

// Process-lifetime
// BOOT FENCE. The proxy SURVIVES a CTM restart, so a publish that lands before this process's first refresh
// pass would replace the proxy's still-good table with this module's not-yet-seated one.
//
// GUARANTEED: no pick-table push happens before this process's first refresh pass has finished.
// Publishes held in that window are released as ONE push carrying the pass's entries plus the held
// launch/exit/mutation entries. `_firstPassDone` flips once the first refresh pass has finished, on EVERY
// path (early returns included); until then `publish()` is HELD (`_heldPublish`), not dropped.
//
// NOT GUARANTEED (not met, not measured): that the released table is COMPLETE. A first pass that
// returns early (no resolver, or a `listLiveLeadSessions` failure), or that runs before session adoption
// has re-seated every live lead, releases whatever `_entries` holds then -- which can be a partial table
// that drops live leads from the proxy. Whether a restart actually shrinks the table is unproven.
let _firstPassDone = false;
let _heldPublish = false;

// No diagnostic sink is available at push time (there is no single owning session), so a failure is
// one stderr REPORT line and the push is skipped -- never a thrown error into a caller.
function _report(message) {
  process.stderr.write(`[subagent-pick-table] ${String(message).slice(0, 200)}\n`);
}

function configure(deps) {
  const d = deps || {};
  _deps = {
    listLiveLeadSessions: typeof d.listLiveLeadSessions === 'function' ? d.listLiveLeadSessions : (() => []),
    resolveSubagentPick: typeof d.resolveSubagentPick === 'function' ? d.resolveSubagentPick : null,
    supervisor: d.supervisor || null,
    readiness: d.readiness || null,
    mirror: d.mirror || null,
    recordDiagnostic: typeof d.recordDiagnostic === 'function' ? d.recordDiagnostic : null,
  };
}

// The route readiness is resolved LAZILY, at USE time, never at configure time. server.js installs
// this table during boot, BEFORE delegate-worker.configure() sets the proxy readiness singleton, so
// an eagerly resolved object would capture `null` and silently skip every route push forever.
// `readiness` is accepted as either the object itself or a zero-arg getter returning it. A getter
// that returns nothing, or that throws, behaves exactly like "no readiness" -- and a throw is
// REPORTed, never propagated into a caller (this module's never-throws contract).
function _readiness() {
  const configured = _deps.readiness;
  if (typeof configured !== 'function') return configured || null;
  try {
    return configured() || null;
  } catch (err) {
    /* REPORT: a throwing readiness getter means "no readiness"; a route push is best-effort by contract. */
    _report(`readiness resolution failed: ${String((err && err.message) || err)}`);
    return null;
  }
}

// Push the full table (a replace). `ensureAlias` pushes the route table first for a
// route alias that may not be on the proxy yet -- a no-op for the built-in `anthropic-oauth`.
//
// While the boot fence is shut a launch/exit/mutation publish is HELD, not pushed
// (see the fence note above `_firstPassDone` for what that does and does not guarantee). The held
// `ensureAlias` is deliberately NOT replayed on release: the launch path pushes the pick's route itself in
// `prepareLeadWorkerProxy`, BEFORE `noteLaunch` runs (lib/session-create/lead-route-launch.js:634-643
// `pickRouteAlias`), so replaying it here would only re-push a route the pass has since superseded. A
// route push is best-effort by contract (the alias is re-pushed on the next launch/refresh).
function publish({ ensureAlias } = {}) {
  if (!_firstPassDone) {
    _heldPublish = true;
    // The fence must never withhold the table for the life of the process: its only release is a refresh
    // pass, and a boot with Memda stopped or its supervisor disabled (server/parts/60-run-boot.js:117),
    // nothing adopted and no pref change never runs one -- every `noteLaunch` push would be held forever
    // and a routed lead's entry never reach the proxy. So an EXTERNAL caller (noteLaunch/forget/mutation)
    // that finds a pass already in flight awaits that pass (its release push carries this caller's entry);
    // one that finds none starts this process's first pass and awaits it, keeping the pushed-before-return
    // contract callers had before the fence. `_publishFromPass` is what `_runPass` itself calls, so the
    // pass never re-enters here with `_inFlight` set.
    return _inFlight || refreshLive();
  }
  const handled = _publishSequence.then(async () => {
    // Resolved ONCE per call, inside the serialized section, so it reflects the readiness that is
    // current at the moment the push actually happens (never the boot-time value).
    const readiness = _readiness();
    if (ensureAlias && readiness && typeof readiness.pushRoutesIfNeeded === 'function') {
      try {
        await readiness.pushRoutesIfNeeded(ensureAlias);
      } catch (err) {
        /* REPORT: a route push failure must not stop the pick push; the alias is re-pushed on the next launch. */
        _report(`route push failed alias=${ensureAlias}: ${String((err && err.message) || err)}`);
      }
    }
    try {
      if (_deps.supervisor && typeof _deps.supervisor.pushLeadWorkerPicks === 'function') {
        // Launched ROUTED, and a refresh has since RESOLVED the pick to another class -- the
        // only case the fallback is for. A routed session that merely lacks an entry (not yet
        // refreshed after a restart, facts unavailable) is NOT cleared: the proxy refuses it visibly.
        const cleared = [..._clearedSessions].filter((id) => _launchKindBySession.get(id)?.kind === 'routed' && !_entries.has(id));
        await _deps.supervisor.pushLeadWorkerPicks([..._entries.values()].map((entry) => ({ ...entry })), { cleared });
      }
    } catch (err) {
      /* REPORT: best-effort -- a proxy that is not running yet replays the stored table on its next spawn. */
      _report(`pick push failed: ${String((err && err.message) || err)}`);
    }
  }).catch((err) => { _report(`pick publication failed: ${String((err && err.message) || err)}`); });
  _publishSequence = handled;
  return handled;
}

// The INTERNAL publish used by `_runPass`. It serves a caller running INSIDE the
// pass, so while the fence is shut it must not do what the external `publish()` held branch does: awaiting
// `_inFlight` would await the pass this call is part of (deadlock), and calling `refreshLive()` would set
// `_pendingRerun` and spin the `do…while (_pendingRerun)` loop this pass is inside. It only records the
// held publish and returns; the fence's own release push carries the result. Once the fence is open it is
// just `publish()`, so a pass after boot pushes as it always did.
function _publishFromPass() {
  if (!_firstPassDone) {
    _heldPublish = true;
    return undefined;
  }
  return publish();
}

function _launchOwnerContext(owner = {}) {
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return null;
  const processGeneration = Number(owner.processGeneration);
  const harness = owner.harness;
  if (!Object.hasOwn(owner, 'providerThreadId')) return null;
  const providerThreadId = owner.providerThreadId == null ? null : String(owner.providerThreadId);
  if (!Number.isSafeInteger(processGeneration) || processGeneration < 1
      || (harness !== 'claude-code' && harness !== 'codex-cli')
      || (providerThreadId !== null && (!providerThreadId || providerThreadId.length > 256 || /[\u0000-\u001f\u007f]/.test(providerThreadId)))) return null;
  return { processGeneration, harness, providerThreadId };
}

function _ownerContext(owner = {}) { return _launchOwnerContext(owner); }

function _sameOwner(a, b) {
  return !!a && !!b && a.processGeneration === b.processGeneration && a.harness === b.harness
    && a.providerThreadId === b.providerThreadId;
}

// A launch or adoption must never move a session's owner BACKWARDS. Same monotonic
// rule the durable launch row already enforces (delegate-pref-mirror-store.setLaunch): an older
// process generation is stale, and the SAME generation must be the same harness + provider thread.
// A refusal is a REPORT with no mutation at all -- in particular no mutation-epoch bump, which would
// otherwise cancel an in-flight refresh for a call that changed nothing.
function _ownerTransitionRefusal(currentOwner, owner) {
  if (!currentOwner || _sameOwner(currentOwner, owner)) return null;
  if (owner.processGeneration < currentOwner.processGeneration) return 'DELEGATE_LAUNCH_STALE_GENERATION';
  if (owner.processGeneration === currentOwner.processGeneration) return 'DELEGATE_LAUNCH_OWNER_CONFLICT';
  return null;
}

function _entryFor(sessionId, pick, owner) {
  if (!owner?.providerThreadId || !pick?.alias || !pick?.model || typeof pick.metadataRevision !== 'string'
      || !/^[a-f0-9]{64}$/.test(pick.metadataRevision)) return null;
  const previous = _entries.get(sessionId);
  const revisionState = _revisionsBySession.get(sessionId);
  const sameLifetime = _sameOwner(revisionState?.owner, owner);
  const sameTarget = previous && sameLifetime && previous.alias === pick.alias && previous.model === pick.model
    && previous.effort === (pick.effort || undefined) && previous.metadataRevision === pick.metadataRevision;
  const revision = sameTarget ? previous.revision : sameLifetime ? revisionState.revision + 1 : 1;
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > MAX_PICK_REVISION) return null;
  return { ctmSessionId: sessionId, processGeneration: owner.processGeneration, harness: owner.harness,
    revision, alias: pick.alias, model: pick.model, effort: pick.effort || undefined,
    metadataRevision: pick.metadataRevision };
}

// Called by the launch path for EVERY lead launch (not only routed ones): it records the launch-time
// class so a later class change can be reported, and it is also what REMOVES a stale entry when a
// session relaunches on a non-routed pick.
//
// Publish ONLY when the table actually changed. The overwhelming majority of launches carry no
// pick and touch no entry -- pushing there would be an admin HTTP call to the proxy per launch (and
// a route push alongside it). The launch kind is recorded unconditionally: it is in-memory and is
// what makes a later class change reportable.
async function noteLaunch(sessionId, pick, ownerContext = {}) {
  try {
    if (!sessionId) return false;
    const owner = _ownerContext(ownerContext);
    if (!owner) {
      _report(`noteLaunch refused session=${sessionId}: live_owner_unavailable`);
      return false;
    }
    const previousOwner = _ownersBySession.get(sessionId);
    const refusal = _ownerTransitionRefusal(previousOwner, owner);
    if (refusal) {
      _report(`noteLaunch refused session=${sessionId}: ${refusal}`);
      return false;
    }
    _mutationEpochs.set(sessionId, ++_epochCounter);
    const kind = (pick && pick.kind) || 'none';
    _ownersBySession.set(sessionId, owner);
    // The launch identity records the APPLIED native effort, so a later observation can
    // tell "same launch" from "effort-only change" without a second source of truth.
    _launchKindBySession.set(sessionId, { kind, model: String((pick && pick.model) || ''), effort: appliedNativeEffort(pick), ...owner });
    // This launch re-seats the configured identity, so any earlier pending notice is spent.
    _pendingNoticeBySession.delete(sessionId);
    _clearedSessions.delete(sessionId);

    if (kind === 'routed' && pick && pick.alias && pick.model) {
      const next = _entryFor(sessionId, pick, owner);
      if (!next) {
        _report(`noteLaunch refused session=${sessionId}: selected_facts_unavailable`);
        if (_entries.delete(sessionId)) await publish();
        return false;
      }
      const prev = _entries.get(sessionId);
      if (!prev || !_sameOwner(previousOwner, owner)
          || prev.alias !== next.alias || prev.model !== next.model || prev.effort !== next.effort
          || prev.metadataRevision !== next.metadataRevision || prev.revision !== next.revision) {
        _entries.set(sessionId, next);
        _revisionsBySession.set(sessionId, { owner, revision: next.revision });
        await publish({ ensureAlias: pick.alias });
      }
      return true;
    }

    if (_entries.delete(sessionId)) await publish();
    return true;
  } catch (err) {
    /* HANDLE: noteLaunch is called inside the launch path and must never fail a launch. */
    _report(`noteLaunch failed session=${sessionId}: ${String((err && err.message) || err)}`);
    return false;
  }
}

// A lead exited: drop its entry (its token is gone on the proxy side too) and re-push.
async function forget(sessionId, ownerContext = {}) {
  try {
    if (!sessionId) return;
    const owner = _launchOwnerContext(ownerContext);
    if (!owner) return;
    const currentOwner = _ownersBySession.get(sessionId);
    if (_sameOwner(currentOwner, owner)) {
      _mutationEpochs.set(sessionId, ++_epochCounter);
      const changed = _entries.delete(sessionId);
      _launchKindBySession.delete(sessionId);
      _clearedSessions.delete(sessionId);
      _pendingNoticeBySession.delete(sessionId);
      _ownersBySession.delete(sessionId);
      _revisionsBySession.delete(sessionId);
      if (changed) await publish();
    }
    const mirror = _deps.mirror;
    if (mirror && typeof mirror.deleteOwnedLaunch === 'function') {
      try {
        await mirror.deleteOwnedLaunch({ ctmSessionId: sessionId, processGeneration: owner.processGeneration,
          harness: owner.harness, providerThreadId: owner.providerThreadId, deleteSessionMirror: false });
      } catch (error) {
        _report(`launch truth delete failed session=${sessionId}: ${String((error && error.message) || error)}`);
      }
    }
  } catch (err) {
    /* HANDLE: forget is fire-and-forget from the PTY-exit path; a teardown must never be blocked. */
    _report(`forget failed session=${sessionId}: ${String((err && err.message) || err)}`);
  }
}

// An ADOPTED lead (its PTY survived a CTM restart) keeps its spawn env, so
// the persisted launch row is the only truth about what it was launched with. Seed the launch
// kind/model WITHOUT publishing -- the table is republished by the adoption's own refreshLive, and
// a seed must never touch the proxy. Never throws; an undefined kind seeds nothing (a lead with no
// row is NOT assumed to have any class, so no spurious pending-relaunch is ever reported for it).
// `effort` is the SAME normalized native-role value the row projects, so a pre-v50
// (NULL = unknown) row seeds unknown and is never coerced to a known "no override" claim.
function noteAdopted(sessionId, kind, model, ownerContext = {}, effort = null) {
  if (!sessionId || kind === undefined) return false;
  const owner = _launchOwnerContext(ownerContext);
  if (!owner) return false;
  const refusal = _ownerTransitionRefusal(_ownersBySession.get(sessionId), owner);
  if (refusal) {
    _report(`noteAdopted refused session=${sessionId}: ${refusal}`);
    return false;
  }
  _mutationEpochs.set(sessionId, ++_epochCounter);
  _ownersBySession.set(sessionId, owner);
  _launchKindBySession.set(sessionId, { kind, model: String(model || ''), effort: effort == null ? null : String(effort), ...owner });
  _pendingNoticeBySession.delete(sessionId);
  return true;
}

// Read the launcher's persisted pick for an adopted session and project
// it for `session.subagent_pick`. Mirror of `projectLaunchRow`: a `none` row with a reason
// other than `read_failed` projects null (no pick); a `read_failed` row projects
// `{kind:'none', reason:'read_failed'}` so the picker can say the pick was lost, not never chosen.
// Never throws.
function adoptPersistedLaunch(sessionId, { mirror, recordDiagnostic, ownerContext, isCurrentOwner } = {}) {
  let current = false;
  try { current = typeof isCurrentOwner === 'function' && isCurrentOwner() === true; }
  catch (err) {
    _report(`adopt owner check failed session=${sessionId}: ${String((err && err.message) || err)}`);
    return { projection: null };
  }
  if (!current) return { projection: null };
  let row = null;
  try {
    row = (sessionId && mirror && typeof mirror.getLaunch === 'function') ? (mirror.getLaunch(sessionId) || null) : null;
  } catch (err) {
    /* REPORT: a broken mirror is "no persisted row" -- never a failed adoption. */
    _report(`getLaunch failed session=${sessionId}: ${String((err && err.message) || err)}`);
    try { recordDiagnostic?.(sessionId, 'subagent-pick-launch-read-failed', { reason: 'mirror_unavailable' }); }
    catch (diagnosticError) { _report(`adopt diagnostic failed session=${sessionId}: ${String(diagnosticError?.message || diagnosticError)}`); }
    return { projection: { kind: 'none', reason: 'read_failed' } };
  }
  if (!row) return { projection: null };
  const owner = _launchOwnerContext(ownerContext);
  const hasOwnerFields = row.process_generation != null || row.harness != null || row.provider_thread_id != null;
  if (hasOwnerFields && (!owner || Number(row.process_generation) !== owner.processGeneration
      || row.harness !== owner.harness || (row.provider_thread_id ?? null) !== owner.providerThreadId)) {
    try { recordDiagnostic?.(sessionId, 'subagent-pick-launch-owner-mismatch', { reason: 'persisted_launch_owner_mismatch' }); }
    catch (diagnosticError) { _report(`adopt diagnostic failed session=${sessionId}: ${String(diagnosticError?.message || diagnosticError)}`); }
    return { projection: null };
  }
  const projection = projectLaunchRow(row);
  if (!hasOwnerFields) {
    // A legacy row is useful display history under the live host fence, but it cannot seed
    // launch class/model authority without a qualified persisted lifetime.
  } else if (owner) {
    // The persisted effort (null on a pre-v50 row = unknown) seeds the configured
    // launch identity, so the next refresh compares against what this process actually applied
    // instead of assuming today's saved preference was already in force. The seed is the SAME
    // normalized native-role value this row projects -- a Claude/none row or a malformed stored
    // value never claims a native-role override.
    noteAdopted(sessionId, row.kind, row.model, owner, projection ? (projection.effort ?? null) : null);
  }
  if (row) {
    try {
      if (typeof recordDiagnostic === 'function') {
        recordDiagnostic(sessionId, 'subagent-pick-adopted', { kind: row.kind, model: row.model || '', source: row.source || '' });
      }
    } catch (err) {
      /* REPORT: the adoption diagnostic is best-effort; the projection above is the contract. */
      _report(`adopt diagnostic failed session=${sessionId}: ${String((err && err.message) || err)}`);
    }
  }
  return { projection };
}

// Re-resolve the pick of every live lead (both Claude and Codex) and republish.
// The listing entry carries the session's lead-route projection, so the resolver can decide
// servability itself: a Codex lead with no lead route resolves to `unservable` and gets no entry.
async function _runPass() {
  const resolve = _deps.resolveSubagentPick;
  if (typeof resolve !== 'function') return;
  let live = [];
  try {
    live = _deps.listLiveLeadSessions() || [];
  } catch (err) {
    /* REPORT: a listing failure leaves the table as it was. */
    _report(`live session listing failed: ${String((err && err.message) || err)}`);
    return;
  }
  const leads = live.map((s) => {
    // 'dsh' joins the lead agents the delegate-pick table serves. A dsh lead's pick
    // is routed-only, so its row is read and reported exactly like a claude/codex lead's.
    if (!s || (s.agent !== 'claude' && s.agent !== 'codex' && s.agent !== 'dsh')) return null;
    const owner = _ownerContext(s);
    return owner ? { ...s, owner, mutationEpoch: _mutationEpochs.get(s.id) || 0 } : null;
  }).filter(Boolean);
  const results = await Promise.all(leads.map(async (s) => {
    let pick = null;
    try {
      pick = await resolve({ ctmSessionId: s.id, agent: s.agent, leadRoute: s.leadRoute || null,
        processGeneration: s.owner.processGeneration, harness: s.owner.harness,
        providerThreadId: s.owner.providerThreadId });
    } catch (err) {
      /* HANDLE: a throwing resolver is a failed read -> keep the previous entry. */
      pick = { kind: 'none', reason: 'read_failed', detail: String((err && err.message) || err) };
    }
    return { id: s.id, owner: s.owner, mutationEpoch: s.mutationEpoch,
      pick: pick || { kind: 'none', reason: 'read_failed' } };
  }));

  let latestLive = [];
  try {
    latestLive = _deps.listLiveLeadSessions() || [];
  } catch (err) {
    /* REPORT: a failed second owner check must preserve the current table. */
    _report(`live session recheck failed: ${String((err && err.message) || err)}`);
    return;
  }
  const latestById = new Map(latestLive.filter(Boolean).map((s) => [String(s.id), s]));
  const previousAliases = new Set([..._entries.values()].map((e) => e.alias));
  const newAliases = new Set();
  let changed = false;
  for (const { id, owner, mutationEpoch, pick } of results) {
    const current = latestById.get(String(id));
    const currentOwner = current && _ownerContext(current);
    const recordedOwner = _ownersBySession.get(id);
    if (!_sameOwner(currentOwner, owner) || (recordedOwner && !_sameOwner(recordedOwner, owner))
        || (_mutationEpochs.get(id) || 0) !== mutationEpoch) {
      continue;
    }
    if (!recordedOwner) _ownersBySession.set(id, owner);
    if (pick.kind === 'routed' && pick.alias && pick.model) {
      const next = _entryFor(id, pick, owner);
      if (!next) {
        _report(`refresh refused session=${id}: selected_facts_unavailable`);
        changed = _entries.delete(id) || changed;
        continue;
      }
      const prev = _entries.get(id);
      if (!prev || !_sameOwner(_revisionsBySession.get(id)?.owner, owner)
          || prev.revision !== next.revision || prev.alias !== next.alias || prev.model !== next.model
          || prev.effort !== next.effort || prev.metadataRevision !== next.metadataRevision
          || prev.harness !== next.harness || prev.processGeneration !== next.processGeneration) {
        _entries.set(id, next);
        _revisionsBySession.set(id, { owner, revision: next.revision });
        changed = true;
      }
      changed = _clearedSessions.delete(id) || changed;
      if (!previousAliases.has(pick.alias)) newAliases.add(pick.alias);
    } else if (pick.kind === 'none' && pick.reason === 'read_failed') {
      // A transient read failure must NOT flap a live entry away; keep it verbatim and record nothing.
      continue;
    } else {
      changed = _entries.delete(id) || changed;
      if (!_clearedSessions.has(id)) { _clearedSessions.add(id); changed = true; }
    }
    // A class change (or a change the immutable role file pins) only lands at the next
    // launch. Report it exactly once per change.
    //
    // The comparison is against the CONFIGURED launch identity (what this process was
    // actually spawned with) -- never mutated by an observation -- and the per-owner NOTICE MEMO
    // absorbs the repeat (and is spent as soon as an observation matches the configured identity
    // again), so the launch truth stays intact AND a later return to a previously-notified target is
    // reported again.
    const launch = _launchKindBySession.get(id);
    const launchKind = launch?.kind;
    if (launch && _sameOwner(launch, owner)) {
      const desired = { kind: pick.kind, model: String(pick.model || ''), effort: appliedNativeEffort(pick) };
      const launchEffort = launch.effort === undefined ? null : launch.effort;
      // A native pick compares model AND effort. A ROUTED pick re-targets its model/route live,
      // but its native-child role file is immutable, so an effort change needs a native relaunch of
      // its own. null (unknown) never compares equal to a known value; '' is a known "no role
      // effort override" and compares equal only to itself.
      const carriesRoleEffort = desired.kind === 'native' || desired.kind === 'routed';
      const pending = launchKind !== desired.kind
        || (desired.kind === 'native' && launch.model !== desired.model)
        || (carriesRoleEffort && launchEffort !== desired.effort);
      const notice = _pendingNoticeBySession.get(id);
      const alreadyNotified = _sameOwner(notice, owner) && notice.kind === desired.kind
        && notice.model === desired.model && notice.effort === desired.effort;
      if (!pending) {
        // The observed pick matches what this process was launched with: nothing is pending, and any
        // earlier notice is SPENT -- returning to this same target later is a real change again.
        _pendingNoticeBySession.delete(id);
      } else if (!alreadyNotified) {
        if (typeof _deps.recordDiagnostic === 'function') {
          _deps.recordDiagnostic(id, 'subagent-pick-pending-relaunch',
            { from: launchKind, to: desired.kind, model: desired.model, effort: desired.effort });
        }
        _pendingNoticeBySession.set(id, { ...desired, ...owner });
      }
    }
  }

  // Absence from the registry is not proof of a dead launch: noteLaunch intentionally publishes
  // before the PTY is installed. Lifecycle exits and explicit launch-failure cleanup call the
  // generation-conditional forget path; a refresh never prunes a not-yet-live owner.

  // Resolved ONCE per pass (not once per alias), and only when there is an alias to push.
  const readiness = newAliases.size > 0 ? _readiness() : null;
  for (const alias of newAliases) {
    if (readiness && typeof readiness.pushRoutesIfNeeded === 'function') {
      try {
        await readiness.pushRoutesIfNeeded(alias);
      } catch (err) {
        /* REPORT: the pick push below still lands; the alias is re-pushed on the next launch. */
        _report(`route push failed alias=${alias}: ${String((err && err.message) || err)}`);
      }
    }
  }

  if (changed || results.length > 0) await _publishFromPass();
}

// Single-flight with ONE trailing rerun: concurrent callers await the same promise, and the running
// pass runs once more at the end so a mutation that landed mid-pass is never missed.
function refreshLive() {
  if (_inFlight) {
    _pendingRerun = true;
    return _inFlight;
  }
  _inFlight = (async () => {
    try {
      do {
        _pendingRerun = false;
        await _runPass();
      } while (_pendingRerun);
    } catch (err) {
      /* HANDLE: refreshLive is fire-and-forget from the mutation/exit/adoption paths. */
      _report(`refresh failed: ${String((err && err.message) || err)}`);
    } finally {
      // Release the boot fence as soon as the first pass has finished -- on EVERY
      // path, including `_runPass`'s early returns (a missing resolver, either `listLiveLeadSessions`
      // failure), so a process that never completes a pass still publishes later rather than never. The
      // pass's own publish was HELD (`_publishFromPass`), and a held launch/exit/mutation publish is
      // replayed here as this ONE combined push. GUARANTEED: exactly one push, carrying whatever
      // `_entries` holds now (pass entries plus held launch/exit/mutation entries). NOT GUARANTEED
      // (unmeasured): that the table is complete -- see the fence note above `_firstPassDone`.
      //
      // The single-flight slot is cleared BEFORE the release push: `await publish()` is an await between
      // the `do…while (_pendingRerun)` loop exiting and this point, so a concurrent `refreshLive()` that
      // arrived inside that window would see `_inFlight` non-null, set `_pendingRerun = true` and return
      // the old (already-exited) promise -- a rerun no loop will ever consume, silently missing that
      // caller's mutation until a later refresh. Clearing the slot first makes such a call start a FRESH
      // pass instead. This does not change what an awaiter observes: the async body still resolves only
      // after the release push completes.
      _inFlight = null;
      _firstPassDone = true;
      if (_heldPublish) {
        _heldPublish = false;
        await publish();
      }
    }
  })();
  return _inFlight;
}

module.exports = {
  configure,
  noteLaunch,
  noteAdopted,
  adoptPersistedLaunch,
  forget,
  publish,
  refreshLive,
  WORKER_MODEL_ALIAS,
  get _internals() {
    return {
      entries: _entries,
      launchKinds: _launchKindBySession,
      clearedSessions: _clearedSessions,
      pendingNotices: _pendingNoticeBySession,
      owners: _ownersBySession,
      revisions: _revisionsBySession,
      mutationEpochs: _mutationEpochs,
      // A test seam for pins that exercise publish() BEHAVIOUR after boot. Those pins are
      // about what a post-boot publish does (lazy readiness, the table replace), not about the boot fence
      // itself, so they mark the fence satisfied instead of running a whole pass. Production never calls
      // this -- `refreshLive()`'s finally is the only real release.
      satisfyBootFence() {
        _firstPassDone = true;
        _heldPublish = false;
      },
      reset() {
        _entries.clear();
        _launchKindBySession.clear();
        _clearedSessions.clear();
        _pendingNoticeBySession.clear();
        _ownersBySession.clear();
        _revisionsBySession.clear();
        _mutationEpochs.clear();
        _epochCounter = 0;
        _inFlight = null;
        _pendingRerun = false;
        _publishSequence = Promise.resolve();
        _firstPassDone = false;
        _heldPublish = false;
      },
    };
  },
};
