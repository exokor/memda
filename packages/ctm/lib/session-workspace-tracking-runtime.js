'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { intFlag } = require('./env-flags');
const { parseWorkspaceIncarnation } = require('@memda/shared/storage/session-workspace-activity');
// The change test compares git FACTS, not the per-probe ordering counter.
// No require cycle: session-workspace-projection.js requires only ../../shared/storage/*.
const { gitFactsSignature } = require('./session-workspace-projection');
// The per-session landing view is a PURE function over the `land` CLI's own JSON —
// this runtime owns the probe that produces that JSON, the view module owns nothing but the shape.
const { landingForSession, landingStatusForRepo } = require('./landing/ctm-view');

// A cwd that EXISTS but is not inside a git work tree is a FACT, not a probe failure. Git exits 128
// and writes `fatal: not a git repository (or any of the parent directories): .git` to stderr;
// git-utils.js#_wrapGitError copies that stderr into `.message` (and `.stderr`), and the worktree
// worker preserves `message`/`code` across the process boundary (workers/worktree-worker.js
// #serializeError, lib/worktree-worker-client.js:151-154). Classifying on the message — the same
// regex as lib/hub-bridge-state-op.js#NOT_A_REPO_RE — keeps such a cwd out of the probe-failure set.
const NOT_A_GIT_REPO = /not a git repository/i;
function isNotAGitWorkTree(error) {
  return NOT_A_GIT_REPO.test(String(error?.message || error?.stderr || ''));
}

// Publish the FACT that the selected cwd is not a git work tree: `vcs:false`, state `none`, no error
// code and NO `deps.onError` — so the 30 s sweep stops recording `workspace-tracking-unavailable
// {WORKSPACE_PROBE_FAILED}` for a directory that never had a repository. `changed` is keyed on `vcs`
// so the transition broadcasts once and a repeat refresh is a no-op (mirrors publishRefusal). Defined
// at module scope because `createSessionWorkspaceTrackingRuntime` is length-frozen (file-size ratchet).
function publishNoRepository(session, state, { onChange, now }) {
  const selected = state.tracking?.selection;
  if (!selected) return { handled: false, changed: false };
  const changed = state.gitSnapshot?.vcs !== false;
  state.gitSnapshot = { workspaceKey: selected.workspaceKey, workspaceIncarnation: selected.workspaceIncarnation,
    vcs: false, state: 'none', freshness: 'fresh', errorCode: null,
    checkout: null, checkoutProvenance: 'unavailable', tracked: { state: 'unknown' },
    integration: { state: 'unknown' }, collectedAt: new Date(now()).toISOString() };
  if (changed) onChange(session);
  return { handled: true, changed };
}

// Activity moves only after the durable owner commits. Git reconciliation has its own version
// and never changes last-used activity.
//
// A hydrated selection may still carry the legacy v1 incarnation whose device
// numbers are stale. Git observation cannot prove the durable identity by itself (inodes are
// reusable), so reconciliation goes through the owner's compare-and-set revalidation before
// any snapshot is installed. A refused revalidation is a TERMINAL, finite state — never a
// silent `handled:true, changed:false` that leaves the client on `checking` forever.
function createSessionWorkspaceTrackingRuntime(deps = {}) {
  const { begin, apply, observeWorkspace } = trackingDepsOf(deps);
  // Production wiring always supplies the real owner action. The fallback exists only for
  // pre-existing unit fakes that never had a durable store.
  const revalidateOwner = typeof deps.revalidateSessionWorkspaceSelection === 'function'
    ? deps.revalidateSessionWorkspaceSelection : null;
  // Wired for the native activity side channel; the runtime itself never invents a
  // source generation, it only exposes the owner-authorized binder to the stream.
  const bindSource = typeof deps.bindSessionWorkspaceActivitySource === 'function'
    ? deps.bindSessionWorkspaceActivitySource : null;
  // The caller's CURRENT provider mapping for a native record (session still linked to this
  // provider thread and still owning this canonical transcript). Re-checked at every async
  // boundary, because a delivery can span an owner/Git await during which the tab is relinked.
  const isCurrentNativeActivity = typeof deps.isCurrentNativeActivity === 'function'
    ? deps.isCurrentNativeActivity : null;
  // `observe` is shared by the configured/hook lane and the native side channel. ONLY the native
  // lane supplies the caller's narrow provider-thread + canonical-transcript metadata, so the
  // extra relink guard below is scoped to exactly those inputs — hook/configured behaviour is
  // untouched, and no second runtime or global mapping is introduced.
  const isNativeObservation = (input) => Boolean(input)
    && typeof input.providerSessionId === 'string' && input.providerSessionId !== ''
    && typeof input.sourceFilePath === 'string' && input.sourceFilePath !== '';
  // The CALLER's current attribution for a native record: the tab must still be linked to this
  // provider thread and still own this canonical transcript. Evaluated synchronously at every
  // async boundary; the last evaluation sits immediately before the owner invocation.
  const nativeAttributionLive = (session, input) => !isCurrentNativeActivity
    || isCurrentNativeActivity(session, {
      providerSessionId: input.providerSessionId || null,
      sourceFilePath: input.sourceFilePath || null,
    });
  const now = deps.now || Date.now;
  const isCurrent = deps.isCurrentSession || (() => true);
  const onChange = deps.onChange || (() => {});
  const initializing = new WeakMap();
  const contexts = new WeakMap();
  // The bounded pending slot for native workspace activity. A burst of native
  // completions while the owner/Git work is in flight keeps only the LATEST unprocessed record
  // per session — never an unbounded queue, never the full transcript.
  const nativePending = new WeakMap();
  const nativeDrain = new WeakMap();
  const probes = new Map();
  let snapshotVersion = 0;
  // ONE landing probe per repository. The landing queue is
  // per-repository state that only `bin/land.js` can read, so the runtime does not parse it — it
  // hands a `{ repo, branches }` request to the injected probe (server.js wires the real async CLI
  // child) and keeps the last payload. A probe for a repository that is already running is never
  // started again: the in-flight promise is returned, so the request path and the sweep share one
  // child per repository instead of racing two.
  const runLandingProbe = typeof deps.runLandingProbe === 'function' ? deps.runLandingProbe : null;
  const onLandingChanged = typeof deps.onLandingChanged === 'function' ? deps.onLandingChanged : null;
  const landingSlots = new Map();
  // A worktree path -> the key its probe actually resolved to (the git common dir the CLI printed).
  // Sessions whose snapshot has no common dir (an unvalidated hydration) key on their worktree path
  // until the first probe resolves it, and this alias is what keeps that first probe from becoming a
  // second, parallel cache entry for the same repository.
  const landingAliases = new Map();
  const LANDING_PROBE_CAP = 64;
  let landingSessions = [];
  // repo key -> { branch -> [session id] }, rebuilt once per sweep so the per-session view is a map
  // lookup instead of a scan of every live session (the payload projection runs once per session per
  // broadcast, and a scan there would be quadratic in the session count).
  let landingBranchIndex = new Map();

  // `git.errorCode` is a closed set. Raw Git/worker codes are mapped onto it so the
  // projection never publishes an unbounded string.
  const ERROR_CODES = {
    GIT_OBSERVATION_IDENTITY_UNVERIFIED: 'WORKSPACE_IDENTITY_CHANGED',
    GIT_OBSERVATION_FACTS_UNAVAILABLE: 'WORKSPACE_IDENTITY_UNAVAILABLE',
    GIT_OBSERVATION_CHECKOUT_UNAVAILABLE: 'WORKSPACE_IDENTITY_UNAVAILABLE',
    WORKSPACE_IDENTITY_UNAVAILABLE: 'WORKSPACE_IDENTITY_UNAVAILABLE',
  };
  const errorCodeOf = (error) => ERROR_CODES[error?.code] || 'WORKSPACE_PROBE_FAILED';

  function live(session, state) {
    return isCurrent(session) && contexts.get(session) === state && session.id === state.sessionId;
  }
  function stateFor(session) {
    if (!session || typeof session !== 'object' || !session.id || !isCurrent(session)) return null;
    let pending = initializing.get(session);
    if (!pending) {
      pending = Promise.resolve(begin(session.id)).then(tracking => {
        if (!isCurrent(session)) throw Object.assign(new Error('session replaced during hydration'), { code: 'WORKSPACE_SESSION_STALE' });
        const state = { sessionId: session.id, epoch: tracking.sessionEpoch,
          nextActivitySeq: Number(tracking.nextActivitySeq || 0), tracking, gitSnapshot: null };
        contexts.set(session, state);
        return state;
      }).catch(error => {
        if (initializing.get(session) === pending) initializing.delete(session);
        throw error;
      });
      initializing.set(session, pending);
    }
    return pending;
  }

  // The 30 s TTL ran a FULL `observeWorkspace` (~9 git
  // children) for every worktree, and ≥94 % of those readings found nothing new. The gate compares a
  // stat-only key (lib/worktree-stat-key.js, injected as `deps.statKey`) around each observation and
  // skips the observation entirely while the key has not moved. A `force`d caller (native activity,
  // configured observation) and a forced joiner always observe, and `trackedBackstopMs` bounds how
  // long an edit that made no git action at all can stay invisible. Omitting `deps.statKey` disables
  // the gate: every pre-existing unit fake keeps today's behaviour exactly.
  const probeCounters = { cached: 0, gated: 0, backstopFoundChange: 0,
    observed: { forced: 0, invalidated: 0, cold: 0, ungated: 0, keyMoved: 0, backstop: 0 } };
  // The one env read is routed through lib/env-flags.js (the flag-lint ratchet forbids a new raw
  // `process.env.CTM_*` site); it only ever TUNES the interval — no opt-in flag gates the gate.
  const trackedBackstopMs = deps.trackedBackstopMs !== undefined && deps.trackedBackstopMs !== null
    ? Number(deps.trackedBackstopMs)
    : intFlag('CTM_WORKSPACE_TRACKED_BACKSTOP_MS', 300000);

  // Part 7 of the key is the gitDir inode, and '-' means the directory could not be read at all.
  // An unreadable key is not evidence that nothing moved, so such a key never gates an observation.
  function statKeyIsReal(key) {
    return typeof key === 'string' && key.split('|')[6] !== '-';
  }

  // The key the PREVIOUS observation was taken under, read with the same workspace geometry that
  // observation used, so the next gate compares like with like. `null` means "not gated" — a key that
  // cannot be read is never an observation failure.
  function readStatKey(value, baseRef) {
    const workspace = value && value.workspace;
    if (!workspace || typeof deps.statKey !== 'function') return Promise.resolve(null);
    return Promise.resolve()
      .then(() => deps.statKey({ root: workspace.root, gitDir: workspace.gitDir,
        commonDir: workspace.commonDir, baseRef: value.integration?.baseRef || baseRef || '' }))
      .catch(() => {
        /* expected: an unreadable key is "moved", never a failed observation */
        return null;
      });
  }

  async function probe(dir, baseRef, force = false) {
    const key = JSON.stringify([dir, baseRef || '']);
    let slot = probes.get(key);
    if (!slot) {
      if (probes.size >= 128) {
        const idle = [...probes].find(([, entry]) => !entry.pending);
        if (!idle) throw Object.assign(new Error('workspace observation queue is full'), { code: 'WORKSPACE_PROBE_CAPACITY' });
        probes.delete(idle[0]);
      }
      slot = { value: null, at: 0, pending: null, invalidated: false, statKey: null, trackedAt: 0 };
      probes.set(key, slot);
    }
    if (slot.pending) { if (force) slot.invalidated = true; return slot.pending; }
    if (!force && !slot.invalidated && slot.value && now() - slot.at < 30000) {
      probeCounters.cached += 1;
      return slot.value;
    }
    const invalidated = slot.invalidated;
    slot.invalidated = false;
    // "Observe" (the whole previous body) plus the stat key that was in force when it started.
    // `gateKey` is a key the gate already computed for the same previous value (`undefined` = read it
    // here; `null` = there is no key to record).
    const startObserve = (cause, gateKey) => {
      const previous = slot.value;
      const pending = Promise.resolve().then(async () => {
        let statKey = gateKey !== undefined ? gateKey
          : (previous ? await readStatKey(previous, baseRef) : null);
        const value = await observeWorkspace({ path: dir, integrationBaseRef: baseRef });
        const observation = value?.observation || value;
        if (!observation?.workspace?.key || !observation.workspace.incarnation) {
          throw Object.assign(new Error('workspace identity unavailable'), { code: 'WORKSPACE_IDENTITY_UNAVAILABLE' });
        }
        const result = { ...observation, workspaceKey: observation.workspace.key,
          workspaceIncarnation: observation.workspace.incarnation,
          freshness: slot.invalidated ? 'stale' : 'fresh', snapshotVersion: ++snapshotVersion };
        slot.value = result; slot.at = now();
        // The key recorded WITH this observation. The gate already read it for exactly this
        // geometry; otherwise it is the pre-collection reading of the value we are replacing. A COLD
        // slot has no such value, so the reading taken here — immediately after a collection
        // already proved key-stable — is recorded instead: without it the first sweep of every
        // worktree could never gate and would pay one extra observation for nothing.
        if (statKey === null && !previous) statKey = await readStatKey(result, baseRef);
        slot.statKey = statKey; slot.trackedAt = now();
        // The backstop is the ONLY path that can see a change the stat key cannot — an edit
        // made without git. Record how often it does, so 300 s can be judged on data rather than feel.
        if (cause === 'backstop' && gitFactsSignature(previous) !== gitFactsSignature(result)) {
          probeCounters.backstopFoundChange += 1;
        }
        const rootKey = JSON.stringify([observation.workspace.root, baseRef || '']);
        if (rootKey !== key && probes.size < 128) probes.set(rootKey, slot);
        return result;
      }).finally(() => { if (slot.pending === pending) slot.pending = null; });
      return pending;
    };
    const value = slot.value;
    if (force || invalidated || !value || typeof deps.statKey !== 'function') {
      const cause = force ? 'forced' : invalidated ? 'invalidated' : !value ? 'cold' : 'ungated';
      probeCounters.observed[cause] += 1;
      const pending = startObserve(cause, undefined);
      slot.pending = pending;
      return pending;
    }
    // The gate and the observation it may start are ONE unit of work: while the key is being read,
    // joiners ride the same promise, exactly like the round trip it decides about.
    const pending = (async () => {
      let statKey = null;
      let moved = false;
      try {
        statKey = await deps.statKey({ root: value.workspace.root, gitDir: value.workspace.gitDir,
          commonDir: value.workspace.commonDir, baseRef: value.integration?.baseRef || baseRef || '' });
      } catch {
        /* expected: an unreadable key is "moved"; the observation is what proves the state */
        moved = true;
      }
      // A forced caller joined while the key was being read: its intent beats the gate, and this
      // observation IS the fresh reading it asked for, so the flag is consumed here (exactly as the
      // next probe call would have consumed it) instead of costing one extra observation.
      if (slot.invalidated) {
        slot.invalidated = false;
        probeCounters.observed.forced += 1;
        return startObserve('forced', undefined);
      }
      const real = !moved && statKeyIsReal(statKey);
      if (real && statKey === slot.statKey && now() - slot.trackedAt < trackedBackstopMs) {
        probeCounters.gated += 1;
        return slot.value;
      }
      const cause = real && statKey === slot.statKey ? 'backstop' : 'keyMoved';
      probeCounters.observed[cause] += 1;
      return startObserve(cause, moved ? null : statKey);
    })().finally(() => { if (slot.pending === pending) slot.pending = null; });
    slot.pending = pending;
    return pending;
  }

  // The gate's own bookkeeping, exposed for the perf-summary input (server.js) so the
  // questions are answered from live counters instead of a re-run of the sweep.
  function probeStats() {
    return { cached: probeCounters.cached, gated: probeCounters.gated,
      observed: { ...probeCounters.observed }, backstopFoundChange: probeCounters.backstopFoundChange };
  }

  function installSnapshot(session, state, observation) {
    const selected = state.tracking?.selection;
    if (!live(session, state) || !selected || selected.workspaceKey !== observation.workspaceKey
      || selected.workspaceIncarnation !== observation.workspaceIncarnation) return false;
    const previous = state.gitSnapshot;
    if (previous && previous.snapshotVersion > observation.snapshotVersion) return false;
    // A SUCCESSFUL installation never carries a stale refusal fence: the
    // refusal tuple describes the selector identity a failure refused, not the one just installed.
    const installed = { ...observation };
    delete installed.refusedSelection;
    state.gitSnapshot = installed;
    // `snapshotVersion` is the ORDERING key (the fence above), never the change
    // key — it advances on every probe, so comparing it made every 30 s probe of an unchanged
    // worktree a change and re-broadcast the whole session list. Compare the git facts instead
    // (everything but `snapshotVersion`/`collectedAt`), plus `freshness`, which is probe-local
    // state rather than an observation fact. The observation itself is still installed above.
    const changed = gitFactsSignature(previous) !== gitFactsSignature(installed)
      || previous?.freshness !== observation.freshness;
    if (changed) onChange(session);
    return changed;
  }

  /**
   * The selector identity a terminal refusal belongs to. Projection compares this tuple to the
   * CURRENT tracking tuple before presenting a refusal, so a terminal error recorded for workspace
   * A can never be shown against a newer selection B.
   */
  function refusedSelectionOf(state, selected) {
    return {
      sessionEpoch: state.epoch,
      selectionVersion: Number(state.tracking?.selectionVersion || 0),
      workspaceKey: selected.workspaceKey,
      workspaceIncarnation: selected.workspaceIncarnation,
    };
  }

  // Publish a terminal, finite state for the selected version. `identity` (when known) is the
  // independently verified workspace, so a refusal can never be mistaken for a matching
  // snapshot of the still-hydrated legacy selection.
  function publishRefusal(session, state, code, identity = null) {
    const selected = state.tracking?.selection;
    if (!selected) return { handled: true, changed: false };
    const previous = state.gitSnapshot;
    state.gitSnapshot = { workspaceKey: identity?.key || selected.workspaceKey,
      workspaceIncarnation: identity?.incarnation || selected.workspaceIncarnation,
      state: code === 'WORKSPACE_IDENTITY_CHANGED' ? 'unavailable' : 'unknown',
      freshness: 'stale', errorCode: code, checkout: null, tracked: { state: 'unknown' },
      integration: { state: 'unknown' },
      refusedSelection: refusedSelectionOf(state, selected) };
    const changed = previous?.errorCode !== code;
    // One diagnostic per selector version: a repeated identical disposition is coalesced
    // instead of logged on every refresh.
    if (changed) {
      if (deps.onError) deps.onError(session, Object.assign(new Error(code), { code }));
      onChange(session);
    }
    return { handled: true, changed };
  }

  function verifiedWorkspaceOf(observation) {
    const workspace = observation?.workspace || {};
    const fence = parseWorkspaceIncarnation(workspace.filesystemFence);
    if (!fence || fence.kind !== 'v1') return null;
    return { key: workspace.key, incarnation: workspace.incarnation, path: workspace.root,
      gitDir: workspace.gitDir, commonDir: workspace.commonDir,
      gitDirInode: fence.gitDirInode, rootInode: fence.rootInode,
      filesystemFence: workspace.filesystemFence,
      linkedWorktreeVerified: workspace.linkedWorktreeVerified === true };
  }

  async function revalidate(state, observation) {
    const selected = state.tracking.selection;
    if (!revalidateOwner) return { accepted: true, reason: null, selectionChanged: false, state: null, identity: null };
    const verified = verifiedWorkspaceOf(observation);
    if (!verified) return { accepted: false, reason: 'invalid_observation', selectionChanged: false, state: null, identity: null };
    const result = await revalidateOwner({
      sessionId: state.sessionId, sessionEpoch: state.epoch,
      expectedSelectionVersion: Number(state.tracking.selectionVersion || 0),
      expectedWorkspaceKey: selected.workspaceKey,
      expectedWorkspaceIncarnation: selected.workspaceIncarnation,
      verifiedWorkspace: verified,
    });
    return { ...(result || {}), identity: verified };
  }

  function adopt(state, revalidation) {
    const next = revalidation?.state;
    if (!next || typeof next !== 'object') return false;
    if (Number(next.sessionEpoch) !== Number(state.epoch)) return false;
    if (Number(next.selectionVersion || 0) < Number(state.tracking.selectionVersion || 0)) return false;
    state.tracking = next;
    return true;
  }

  async function reconcile(session, state, options) {
    const selected = state.tracking.selection;
    try {
      const observation = await probe(selected.path, options.integrationBaseRef, options.force === true);
      if (!live(session, state) || state.tracking.selection !== selected) return { handled: true, changed: false };
      let revalidation;
      try {
        revalidation = await revalidate(state, observation);
      } catch (error) {
        // The owner action failed: publish a bounded probe failure (publishRefusal emits the
        // single diagnostic for the disposition).
        if (!live(session, state)) return { handled: true, changed: false };
        return publishRefusal(session, state, 'WORKSPACE_PROBE_FAILED');
      }
      if (!live(session, state) || state.tracking.selection !== selected) return { handled: true, changed: false };
      if (!revalidation.accepted) {
        if (revalidation.reason === 'workspace_identity_changed') {
          return publishRefusal(session, state, 'WORKSPACE_IDENTITY_CHANGED', revalidation.identity);
        }
        if (revalidation.reason === 'invalid_observation') {
          return publishRefusal(session, state, 'WORKSPACE_PROBE_FAILED');
        }
        // Superseded by a newer selection/epoch: this probe is no longer the pending
        // observation for the selected version, so it publishes nothing.
        adopt(state, revalidation);
        return { handled: true, changed: false };
      }
      adopt(state, revalidation);
      if (revalidation.selectionChanged) onChange(session);
      return { handled: true, changed: installSnapshot(session, state, observation) || !!revalidation.selectionChanged };
    } catch (error) {
      if (!live(session, state) || state.tracking.selection !== selected) return { handled: true, changed: false };
      // A cwd that exists but is not a git work tree is a fact, not a probe failure (no diagnostic).
      if (isNotAGitWorkTree(error)) return publishNoRepository(session, state, { onChange, now });
      const previous = state.gitSnapshot;
      const code = errorCodeOf(error);
      const mapped = error?.code === code ? error : Object.assign(new Error(error?.message || code), { code });
      const degraded = code === 'WORKSPACE_PROBE_FAILED' ? 'unknown' : 'unavailable';
      const refusal = refusedSelectionOf(state, selected);
      state.gitSnapshot = previous
        ? { ...previous, state: degraded, freshness: 'stale', errorCode: code, refusedSelection: refusal }
        : { workspaceKey: selected.workspaceKey, workspaceIncarnation: selected.workspaceIncarnation,
          state: degraded, freshness: 'stale', errorCode: code, refusedSelection: refusal,
          checkout: null, checkoutProvenance: 'unavailable' };
      const changed = previous?.freshness !== state.gitSnapshot.freshness;
      if (deps.onError) deps.onError(session, mapped);
      if (changed) onChange(session);
      return { handled: true, changed };
    }
  }

  async function observe(session, input = {}) {
    if (!input.path || !isCurrent(session)) return { accepted: false, reason: 'not_attributable' };
    // A native record is attributable only while the tab is still
    // linked to THIS provider thread and still owns THIS canonical transcript. That mapping can
    // change under either await below (a relink), so it is re-checked after the awaited state
    // hydration and again immediately before the owner invocation — with no await in between, so
    // a relink cannot land in the gap. Non-native inputs were never subject to this guard.
    const native = isNativeObservation(input);
    const initialization = stateFor(session);
    if (!initialization) return { accepted: false, reason: 'stale_session_object' };
    const state = await initialization;
    if (!live(session, state)) return { accepted: false, reason: 'stale_session_object' };
    if (native && !nativeAttributionLive(session, input)) return { accepted: false, reason: 'not_attributable' };
    const activitySeq = ++state.nextActivitySeq;
    const dir = input.pathKind === 'file' || input.evidenceKind === 'tool-file-path' ? path.dirname(input.path) : input.path;
    const observation = await probe(dir, input.integrationBaseRef, true);
    if (!live(session, state)) return { accepted: false, reason: 'stale_session_object' };
    if (native && !nativeAttributionLive(session, input)) return { accepted: false, reason: 'not_attributable' };
    const workspace = observation.workspace;
    const result = await apply({
      eventId: input.eventId || state.sessionId + ':' + state.epoch + ':arrival:' + activitySeq,
      sessionId: state.sessionId, sessionEpoch: state.epoch, actorId: input.actorId,
      actorRole: input.actorRole, sourceId: input.sourceId, sourceEpoch: input.sourceEpoch,
      sourceSeq: input.sourceSeq ?? null, activitySeq,
      workspace: { key: workspace.key, incarnation: workspace.incarnation, path: workspace.root },
      evidenceKind: input.evidenceKind, orderingKind: input.orderingKind,
      observedAt: input.observedAt || new Date(now()).toISOString(), checkout: observation.checkout, phase: input.phase,
    });
    if (!live(session, state)) return { ...result, selectionChanged: false };
    // The owner invocation is the linearization boundary. A relink that happened while the
    // owner promise was awaited cannot uncommit the durable work, but the now-unattributable result
    // must NOT be published as this tab's CURRENT selection — no cache adoption, no snapshot
    // install, no broadcast. The next legitimate observation of the new thread republishes.
    if (native && !nativeAttributionLive(session, input)) return { ...result, selectionChanged: false };
    if (result?.state && result.state.sessionEpoch === state.epoch
      && Number(result.state.selectionVersion || 0) >= Number(state.tracking.selectionVersion || 0)
      && Number(result.state.nextActivitySeq || 0) >= Number(state.tracking.nextActivitySeq || 0)) state.tracking = result.state;
    installSnapshot(session, state, observation);
    if (result?.selectionChanged) onChange(session);
    return result;
  }

  /**
   * Deliver one narrow native workspace-activity record.
   *
   * The provider source generation is allocated by the OWNER
   * (`bindSessionWorkspaceActivitySource`) before any activity is applied — the stream and the
   * record's own metadata can never supply a generation. A refused bind (including
   * `source_capacity`) is reported honestly; no epoch is fabricated and no activity is applied.
   *
   * Records arriving while a delivery is in flight are coalesced into ONE latest pending slot,
   * so a burst cannot queue the whole transcript or grow without bound.
   */
  async function observeNativeActivity(session, input = {}) {
    if (!bindSource) return { accepted: false, reason: 'workspace_tracking_unavailable' };
    if (!session || typeof session !== 'object' || !session.id || !isCurrent(session)) {
      return { accepted: false, reason: 'not_attributable' };
    }
    if (!input || !input.sourceId || !input.path) return { accepted: false, reason: 'not_attributable' };
    // ONE latest narrow record per session. Within the same source/generation the greatest source
    // position wins, so a late older replay can never displace a newer accepted-or-pending record;
    // across sources the arrival order is kept (never a provider timestamp sort).
    if (isNewerNativeInput(nativePending.get(session), input)) nativePending.set(session, input);
    const running = nativeDrain.get(session);
    if (running) return running;
    const drain = (async () => {
      let last = { accepted: false, reason: 'not_attributable' };
      for (;;) {
        const next = nativePending.get(session);
        if (!next) break;
        last = await applyNativeActivity(session, next);
        if (nativePending.get(session) === next) {
          // A transient owner/Git failure keeps exactly this record for the NEXT normal drain
          // instead of dropping it or retrying in a loop. Terminal refusals are consumed.
          if (last?.transient) break;
          nativePending.delete(session);
        }
      }
      return last;
    })().finally(() => { if (nativeDrain.get(session) === drain) nativeDrain.delete(session); });
    nativeDrain.set(session, drain);
    return drain;
  }

  const nativeSerialOf = (input) => (Number.isSafeInteger(input?.resetSerial) ? input.resetSerial : null);
  const nativeSeqOf = (input) => (Number.isSafeInteger(input?.sourceSeq) ? input.sourceSeq : 0);
  const nativeReaderOf = (input) => (typeof input?.readerId === 'string' && input.readerId ? input.readerId : null);

  function isNewerNativeInput(prior, next) {
    if (!prior) return true;
    if (prior.sourceId !== next.sourceId) return true;
    // Reader generations are only comparable when BOTH records come from the SAME identifiable
    // reader. A read-lane record carries no reader fence, and a different reader is a different
    // history: comparing them as one generation would let an older read-lane replay drop a newer
    // pending stream event. In that case the source is compared as bytes, and a fingerprint
    // mismatch is simply a different generation (the newer arrival wins).
    const priorReader = nativeReaderOf(prior);
    const priorSerial = nativeSerialOf(prior);
    const nextSerial = nativeSerialOf(next);
    const sameReader = Boolean(priorReader) && priorReader === nativeReaderOf(next)
      && priorSerial != null && nextSerial != null;
    if (sameReader) {
      if (nextSerial !== priorSerial) return nextSerial > priorSerial;
      return nativeSeqOf(next) >= nativeSeqOf(prior);
    }
    if (prior.sourceFingerprint !== next.sourceFingerprint) return true;
    return nativeSeqOf(next) >= nativeSeqOf(prior);
  }

  async function applyNativeActivity(session, input) {
    if (!isCurrent(session)) return { accepted: false, reason: 'not_attributable' };
    // The caller proves attribution before handing the record over: the canonical-transcript
    // check and the reader's descriptor/path fence. A record without that proof is not evidence.
    if (input.identityVerified !== true
      || typeof input.sourceFingerprint !== 'string' || !input.sourceFingerprint) {
      return { accepted: false, reason: 'not_attributable' };
    }
    const initialization = stateFor(session);
    if (!initialization) return { accepted: false, reason: 'stale_session_object' };
    let state;
    try {
      state = await initialization;
    } catch (error) {
      return { accepted: false, reason: error?.code || 'workspace_tracking_unavailable', transient: true };
    }
    if (!live(session, state)) return { accepted: false, reason: 'stale_session_object' };
    // The provider mapping can change while the owner/Git work is awaited (a tab relink), so the
    // caller's current-mapping guard is re-applied at each async boundary.
    const attributionLive = () => nativeAttributionLive(session, input);
    if (!attributionLive()) return { accepted: false, reason: 'not_attributable' };
    const binding = state.tracking?.sourceBindings?.[input.sourceId] || null;
    const fence = nativeFenceFor(state, input.sourceId);
    const readerId = nativeReaderOf(input);
    const resetSerial = nativeSerialOf(input);
    const hasSerial = readerId != null && resetSerial != null;
    // A record from an OLDER generation of the SAME reader is a late record from a retired
    // generation: it is refused, never rebound as current.
    if (fence && hasSerial && fence.readerId === readerId
      && resetSerial != null && fence.resetSerial != null && resetSerial < fence.resetSerial) {
      return { accepted: false, reason: 'source_binding_changed' };
    }
    const fingerprintMatches = Boolean(binding)
      && String(binding.fingerprint) === String(input.sourceFingerprint);
    // An AUTHORITATIVE new reader generation: an identifiable reader whose serial this session has
    // not applied yet. Nothing else may advance the owner generation — in particular the SAME
    // (readerId, resetSerial) that is already bound is the same generation no matter how many
    // records carry its persistent reset reason, which is what stops the per-record epoch churn.
    const sameReaderGeneration = Boolean(fence) && hasSerial
      && fence.readerId === readerId && fence.resetSerial === resetSerial;
    const newReaderGeneration = hasSerial && !sameReaderGeneration;
    // The expected generation is the owner's ACTIVE binding, never a value the record or the model
    // supplied. A record that names its OWN generation must name the active one.
    if (binding) {
      if (input.sourceEpoch != null && String(input.sourceEpoch) !== String(binding.epoch)) {
        return { accepted: false, reason: 'source_binding_changed' };
      }
    }
    // Only an authoritative new reader generation may advance. It advances with the reason the
    // reader PROVED; when the reader proves identity but not a reason, a fingerprint change against
    // the durable binding (a fresh process seeing a source replaced while nothing was watching) is a
    // replacement, while an unchanged fingerprint simply JOINS the existing epoch and cursor. The
    // read lane has no reader fence, so it can never advance a generation.
    let resetReason = null;
    if (newReaderGeneration) {
      resetReason = input.sourceResetReason || (fingerprintMatches ? null : 'source_replaced');
    }
    // A fingerprint change the reader did NOT attribute to a reset, and that no new reader
    // generation explains, is a late record from a retired generation — refused, never rebound.
    if (binding && !fingerprintMatches && !resetReason) {
      return { accepted: false, reason: 'source_binding_changed' };
    }
    // A repeated event id or an already-consumed source position is rejected BEFORE the costly
    // Git probe — but ONLY when the owner will NOT advance the generation, because a fresh
    // generation legitimately restarts source positions from zero under its new epoch. A new reader
    // for an UNCHANGED fingerprint is not a new generation (the owner resumes the same cursor), so a
    // replay after a restart is still refused without a probe.
    if (binding && !resetReason && fingerprintMatches) {
      const cursor = state.tracking?.sourceCursors?.[`${input.sourceId}\u0000${binding.epoch}`];
      if (Array.isArray(state.tracking?.recentEventIds) && state.tracking.recentEventIds.includes(input.eventId)) {
        return { accepted: false, reason: 'duplicate_event' };
      }
      if (cursor && Number.isSafeInteger(cursor.seq) && Number.isSafeInteger(input.sourceSeq)
        && input.sourceSeq <= cursor.seq) {
        return { accepted: false, reason: 'source_replay' };
      }
    }
    const expectedSourceEpoch = binding ? String(binding.epoch) : null;
    let bound;
    try {
      bound = await bindSource({
        sessionId: state.sessionId, sessionEpoch: state.epoch, sourceId: input.sourceId,
        sourceFingerprint: input.sourceFingerprint,
        expectedSourceEpoch,
        resetReason,
      });
    } catch (error) {
      return { accepted: false, reason: error?.code || 'workspace_tracking_unavailable', transient: true };
    }
    if (!live(session, state)) return { accepted: false, reason: 'stale_session_object' };
    if (!attributionLive()) return { accepted: false, reason: 'not_attributable' };
    if (!bound || !bound.accepted || !bound.sourceEpoch) {
      // Owner state was still committed (e.g. a corrected generation); adopt it before
      // reporting the refusal so the next normal drain compares against the real generation.
      if (bound?.state) adopt(state, bound);
      return { accepted: false, reason: bound?.reason || 'invalid_source' };
    }
    if (bound.state) adopt(state, bound);
    // Remember the reader generation the owner epoch belongs to: this is what makes "allocate ONCE
    // per observed reset" true when many native records share one reader reset, and what refuses a
    // later record from a retired reader generation.
    if (!state.nativeFences) state.nativeFences = new Map();
    // A read-lane record carries no reader fence; it must never erase the generation the stream
    // already bound, or a retired reader generation could re-enter as current.
    if (hasSerial || !state.nativeFences.has(input.sourceId)) {
      state.nativeFences.set(input.sourceId,
        { readerId, resetSerial, epoch: String(bound.sourceEpoch) });
    }
    try {
      return await observe(session, { ...input, sourceEpoch: bound.sourceEpoch });
    } catch (error) {
      return { accepted: false, reason: error?.code || 'observation_failed', transient: true };
    }
  }

  function nativeFenceFor(state, sourceId) {
    return state.nativeFences ? state.nativeFences.get(sourceId) || null : null;
  }

  /**
   * Re-deliver the ONE retained native record, if any. A transient owner/Git failure keeps the
   * latest record instead of losing it, and the NEXT ordinary refresh/drain recovers it — no new
   * provider record is required and there is no immediate retry loop (each ordinary drain attempts
   * it once; the coalescing slot still holds at most one record).
   */
  function drainRetainedNativeActivity(session) {
    const retained = nativePending.get(session);
    if (!retained || nativeDrain.has(session)) return null;
    return observeNativeActivity(session, retained);
  }

  async function refresh(session, options = {}) {
    const initialization = stateFor(session);
    if (!initialization) return { handled: false, changed: false };
    const state = await initialization;
    if (!live(session, state)) return { handled: false, changed: false };
    // Retry a transiently-failed native record before the Git reconciliation path. This never
    // recurses back into refresh: the drain re-enters applyNativeActivity/observe only.
    await drainRetainedNativeActivity(session);
    if (!live(session, state)) return { handled: false, changed: false };
    if (!state.tracking.selection) {
      const dir = session.worktree_path || session.cwd;
      if (!dir) return { handled: false, changed: false };
      try {
        const result = await observe(session, { path: dir, actorId: session.id, actorRole: 'foreground',
          sourceId: 'configured', sourceEpoch: String(state.epoch), evidenceKind: 'configured',
          orderingKind: 'arrival-observed', phase: 'configured' });
        return { handled: !!state.tracking.selection, changed: !!result.selectionChanged };
      } catch (error) {
        // A cwd that exists but is not a git work tree is a fact, not a probe failure (no diagnostic).
        if (isNotAGitWorkTree(error)) return publishNoRepository(session, state, { onChange, now });
        if (deps.onError) deps.onError(session, error);
        return { handled: false, changed: false };
      }
    }
    return reconcile(session, state, options);
  }

  // --- The landing probe cache --------------------------------

  /**
   * What CTM knows about this session's repository, or `null` when it cannot be PROVEN. A session
   * whose git freshness is not `fresh` contributes nothing — the same gate the projection applies to
   * the view itself, so the probe and the chip can never disagree about whose branch this is. No I/O:
   * every field comes from the snapshot the sweep already installed.
   */
  function describeSession(session) {
    const state = session && typeof session === 'object' ? contexts.get(session) : null;
    const git = state ? state.gitSnapshot : null;
    if (!git || git.freshness !== 'fresh') return null;
    const checkout = git.checkout || null;
    const branch = checkout && typeof checkout.branch === 'string' ? checkout.branch : '';
    if (!branch) return null;
    const workspace = git.workspace || {};
    const root = (typeof workspace.root === 'string' && workspace.root)
      || (typeof session.worktree_path === 'string' && session.worktree_path)
      || (typeof session.cwd === 'string' && session.cwd)
      || null;
    if (!root) return null;
    const commonDir = typeof workspace.commonDir === 'string' && workspace.commonDir ? workspace.commonDir : null;
    return { id: String(session.id), branch, repo: commonDir || landingAliases.get(root) || root, path: root };
  }

  const landingKeyFor = (repo) => landingAliases.get(repo) || repo;

  function landingSlotFor(key) {
    const existing = landingSlots.get(key);
    if (existing) return existing;
    if (landingSlots.size >= LANDING_PROBE_CAP) {
      const idle = [...landingSlots].find(([, entry]) => !entry.pending);
      // Every slot is in flight: keep the results already held and start nothing new. A probe that
      // cannot be started is not a failure — the last payload stays, exactly like a failed probe's.
      if (!idle) return null;
      landingSlots.delete(idle[0]);
    }
    const slot = { path: key, root: null, branches: [], payload: null, error: null, at: 0, pending: null };
    landingSlots.set(key, slot);
    return slot;
  }

  function startLandingProbe(key, repoPath, branches) {
    const slot = landingSlotFor(key);
    if (!slot) {
      return Promise.resolve({ ok: false, payload: null, error: { code: 'landing_probe_capacity', message: 'every landing probe slot is in flight' } });
    }
    // `key` is the repository IDENTITY (the git common dir, so every worktree of a repository shares
    // one slot) while `repoPath` is the WORK TREE the CLI is run in. They are deliberately different
    // values: the CLI refuses a bare git directory (`git rev-parse --show-toplevel` inside `.git`
    // exits non-zero => `not_a_repo`), so probing the common dir would leave every chip permanently
    // dark. Any work tree of the repository answers identically — the queue state lives under the
    // common dir and the radar policy is read from the target branch tip.
    slot.path = repoPath;
    slot.root = repoPath;
    slot.branches = branches;
    // SINGLE-FLIGHT: a repository whose probe is still running is never probed again — the request
    // path and the sweep join the child already in flight, and its result is the one that lands.
    if (slot.pending) return slot.pending;
    const pending = Promise.resolve()
      .then(() => runLandingProbe({ repo: repoPath, branches }))
      .then((result) => {
        slot.at = now();
        if (result && result.ok === true) {
          const changed = JSON.stringify(slot.payload) !== JSON.stringify(result.payload || null);
          slot.payload = result.payload || null;
          // The sweep does not await the probe, so its broadcast went out with the previous payload;
          // a changed payload must ask for one more (the memo still filters unchanged sessions).
          if (changed && onLandingChanged) onLandingChanged(key);
          slot.error = null;
          const resolved = result.payload && typeof result.payload.repo === 'string' ? result.payload.repo : null;
          // The CLI prints the repository's REAL common dir, which may differ from the key we probed
          // with (a worktree path, or a snapshot that had no common dir yet): alias both directions so
          // the next sweep keys on the same slot instead of starting a second cache entry.
          if (resolved && resolved !== key) landingAliases.set(resolved, key);
          if (repoPath !== key) landingAliases.set(repoPath, key);
        } else {
          // A failed probe says nothing new about the queue and keeps the last payload: an empty chip
          // is worse than a slightly old one. The error is retained for the status route to report.
          slot.error = (result && result.error) || { code: 'landing_probe_failed', message: 'the landing probe returned no result' };
        }
        return { ok: !!slot.payload, payload: slot.payload, error: slot.error };
      })
      .catch((error) => {
        // The probe is injected; a rejection here is a wiring bug, not a CLI refusal. Record it and
        // keep the previous payload rather than dropping the repository out of the cache.
        slot.error = { code: (error && error.code) || 'landing_probe_failed', message: (error && error.message) || String(error) };
        return { ok: !!slot.payload, payload: slot.payload, error: slot.error };
      })
      .finally(() => { if (slot.pending === pending) slot.pending = null; });
    slot.pending = pending;
    return pending;
  }

  /**
   * The WORK TREE to run the CLI in for a repository keyed by `key`. A sweep always supplies the
   * live session's own worktree root; the request path may be handed the git common dir instead
   * (`?repo=<commonDir>`), and `dirname(<repo>/.git)` is that repository's primary work tree — the
   * same rule lib/review-repo-admission.js uses to name a repository's root from its administrative
   * directory. No such directory means the CLI refuses and the route answers `repo_unknown`.
   */
  function landingRepoFor(key, repo) {
    const slot = landingSlots.get(key);
    if (slot && slot.root) return slot.root;
    return path.basename(repo) === '.git' ? path.dirname(repo) : repo;
  }

  function landingBranchesFor(key) {
    const branches = new Set();
    for (const entry of landingSessions) {
      if (landingKeyFor(entry.repo) === key) branches.add(entry.branch);
    }
    return [...branches];
  }

  /**
   * One probe per repository, driven by the SAME sweep that just refreshed the per-session git
   * snapshots — no new timer and no idle loop, so a repository with no live session on any branch is
   * never probed at all. Errors are handled inside `startLandingProbe`; nothing here is awaited.
   */
  function refreshLanding(sessions) {
    const described = [];
    for (const session of Array.isArray(sessions) ? sessions : []) {
      const entry = describeSession(session);
      if (entry) described.push(entry);
    }
    landingSessions = described;
    const index = new Map();
    const groups = new Map();
    for (const entry of described) {
      const key = landingKeyFor(entry.repo);
      let byBranch = index.get(key);
      if (!byBranch) { byBranch = {}; index.set(key, byBranch); }
      if (!byBranch[entry.branch]) byBranch[entry.branch] = [];
      byBranch[entry.branch].push(entry.id);
      let group = groups.get(key);
      if (!group) {
        group = { key, repo: entry.path || entry.repo, branches: new Set() };
        groups.set(key, group);
      }
      group.branches.add(entry.branch);
    }
    landingBranchIndex = index;
    if (!runLandingProbe) return;
    for (const group of groups.values()) startLandingProbe(group.key, group.repo, [...group.branches]);
  }

  /**
   * The request path's probe: awaited, and single-flight with the sweep (same slot). `sessions`
   * (optional) re-describes the live sessions first, so a route call cannot answer with a `with` list
   * from a stale session set.
   */
  function probeLanding(args = {}) {
    if (Array.isArray(args.sessions)) refreshLanding(args.sessions);
    const repo = typeof args.repo === 'string' && args.repo ? args.repo : null;
    if (!repo) return Promise.resolve({ ok: false, payload: null, error: { code: 'repo_required', message: 'probeLanding needs a repository path' } });
    if (!runLandingProbe) return Promise.resolve({ ok: false, payload: null, error: { code: 'landing_unavailable', message: 'no landing probe is wired on this instance' } });
    const key = landingKeyFor(repo);
    return startLandingProbe(key, landingRepoFor(key, repo), landingBranchesFor(key));
  }

  /**
   * The per-session view over the last payload for this session's repository. `null` when the
   * repository has nothing to say OR its probe has not landed yet — the projection turns that into an
   * absent chip, which is the honest state for "we have not read this queue".
   */
  function landingView(session) {
    const described = describeSession(session);
    if (!described) return null;
    const key = landingKeyFor(described.repo);
    const slot = landingSlots.get(key);
    if (!slot || !slot.payload) return null;
    return landingForSession(slot.payload, {
      sessionId: described.id,
      branch: described.branch,
      sessionsByBranch: landingBranchIndex.get(key) || {},
    });
  }

  return { observe, observeNativeActivity, refresh, stateFor, probeStats, snapshot: createOwnRootSnapshot(contexts),
    gitSnapshot: session => contexts.get(session)?.gitSnapshot || null,
    describeSession, refreshLanding, probeLanding, landingView,
    bindSource: bindSource ? (input, options) => bindSource(input, options) : null };
}

// The runtime's three required owner/observer collaborators, resolved once at construction. Defined
// at module scope because `createSessionWorkspaceTrackingRuntime` is length-frozen (function-size
// ratchet); the factory only destructures the result.
function trackingDepsOf(deps) {
  const { beginSessionWorkspaceEpoch: begin, applySessionWorkspaceActivity: apply, observeWorkspace } = deps;
  if (![begin, apply, observeWorkspace].every(fn => typeof fn === 'function')) {
    throw new TypeError('tracking runtime requires owner and workspace observer functions');
  }
  return { begin, apply, observeWorkspace };
}

// The session's OWN repository toplevel rides the snapshot the projection reads, so the
// payload carries it without a per-broadcast fs walk at the call site. A session whose own dir is
// inside no repository has none, and the client then never labels a chip foreign. The cache is
// per-runtime (one factory call), which is why this lives here and is HANDED the runtime's contexts.
function createOwnRootSnapshot(contexts) {
  const ownRootCache = new Map();
  return function snapshotWithOwnRoot(session) {
    const tracking = contexts.get(session)?.tracking || null;
    if (!tracking) return null;
    const dir = ownRootDirOf(session);
    if (!ownRootCache.has(dir)) {
      // Warm asynchronously so the main thread never blocks on a stat; the next snapshot carries it.
      ownRootCache.set(dir, null);
      if (ownRootCache.size > 500) ownRootCache.clear();
      repoToplevelFor(dir).then((root) => {
        ownRootCache.set(dir, root || null);
      }, () => {
        /* expected: a path we cannot stat simply has no repo toplevel — the chip is not labelled foreign */
      });
    }
    const ownRepoRoot = ownRootCache.get(dir) || null;
    return ownRepoRoot === tracking.ownRepoRoot ? tracking : { ...tracking, ownRepoRoot };
  };
}

// The session's OWN directory — its worktree root when it has one, else its cwd.
function ownRootDirOf(session) {
  return (session && (session.meta?.worktree_path || session.worktree_path || session.cwd)) || '';
}

// The session's OWN repository toplevel — so a client can label a
// foreign-checkout chip ("Last worked in <repo>") and the finish gate can scope its worktree list to
// the session's repository. Walk up until a `.git` entry is found — a directory (a normal checkout)
// or a file (a linked worktree) — never spawning git. ASYNC on purpose: the projection's
// main-thread contract forbids a blocking stat on the server thread. A path in no repository has none.
async function repoToplevelFor(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  let current = path.resolve(dir);
  for (;;) {
    try {
      await fs.promises.lstat(path.join(current, '.git'));
      return current;
    } catch (error) {
      // ENOENT: no marker here, keep walking. Any other failure is a boundary we cannot inspect.
      if (!error || error.code !== 'ENOENT') return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

module.exports = { createSessionWorkspaceTrackingRuntime, repoToplevelFor };
