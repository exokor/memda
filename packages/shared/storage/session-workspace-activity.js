'use strict';

const crypto = require('node:crypto');

const SCHEMA_VERSION = 2, RECENT_EVENT_CAP = 128, SOURCE_CAP = 64, FG_CAP = 12, ACTOR_CAP = 16, WORKER_CAP = 12;
// The durable workspace incarnation excludes st_dev (a reboot changes it — the same
// policy lib/transcript-source-identity.js:45 already applies to source fingerprints). The
// full device/inode tuple stays observation-local as `filesystemFence`.
const V2_PREFIX = 'v2:';
const RESET_REASONS = ['source_replaced', 'source_truncated'];
const isText = (v, max = 512) => typeof v === 'string' && v.length > 0 && v.length <= max;
const reject = (state, reason) => ({ state, accepted: false, reason, selectionChanged: false });
const historyKey = (x) => JSON.stringify([x.actorId, x.workspaceKey, x.workspaceIncarnation]);
const isDigits = (v) => typeof v === 'string' && /^\d+$/.test(v);
// Canonical absolute POSIX path as realpath() produces it: rooted, no NUL, no `..`/`.`
// segment, no doubled separator and no trailing separator (except the root itself).
const isAbsoluteCanonicalPath = (v) => typeof v === 'string' && v.length > 0 && v.length <= 8192
  && v.startsWith('/') && !v.includes('\u0000') && !v.includes('//')
  && !/\/\.\.?(\/|$)/.test(v) && (v === '/' || !v.endsWith('/'));
const safeCount = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);

function emptyState(sessionId, sessionEpoch) {
  return { schemaVersion: SCHEMA_VERSION, sessionId, sessionEpoch, nextActivitySeq: 0, selectionVersion: 0,
    selection: null, history: [], sourceCursors: {}, sourceEpochs: {}, recentEventIds: [], sourceBindings: {} };
}

function cloneState(prior, sessionId, sessionEpoch) {
  const value = prior && typeof prior === 'object' ? prior : emptyState(sessionId, sessionEpoch);
  return { ...emptyState(sessionId, sessionEpoch), ...value, schemaVersion: SCHEMA_VERSION,
    nextActivitySeq: safeCount(value.nextActivitySeq), selectionVersion: safeCount(value.selectionVersion),
    history: Array.isArray(value.history) ? value.history.map((x) => ({ ...x })) : [],
    sourceCursors: value.sourceCursors && typeof value.sourceCursors === 'object' ? { ...value.sourceCursors } : {},
    sourceEpochs: value.sourceEpochs && typeof value.sourceEpochs === 'object' ? { ...value.sourceEpochs } : {},
    recentEventIds: Array.isArray(value.recentEventIds) ? [...value.recentEventIds] : [],
    sourceBindings: value.sourceBindings && typeof value.sourceBindings === 'object'
      ? Object.fromEntries(Object.entries(value.sourceBindings).map(([k, v]) => [k, { ...v }])) : {} };
}

// ---- stable workspace identity -------------------------------------
// v1: `${gitDirDev}:${gitDirIno}:${rootDev}:${rootIno}` (four decimal fields, dev included).
// v2: `v2:${gitDirIno}:${rootIno}`. No suffix/prefix fuzzy matching: a value that is not
// exactly one of the two shapes parses to null, and a null parse is never a match.
function workspaceIncarnationV2(gitDirInode, rootInode) {
  return `${V2_PREFIX}${String(gitDirInode)}:${String(rootInode)}`;
}

function parseWorkspaceIncarnation(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.startsWith(V2_PREFIX)) {
    const parts = value.slice(V2_PREFIX.length).split(':');
    if (parts.length !== 2 || !parts.every(isDigits)) return null;
    return { kind: 'v2', gitDirInode: parts[0], rootInode: parts[1] };
  }
  const parts = value.split(':');
  if (parts.length !== 4 || !parts.every(isDigits)) return null;
  return { kind: 'v1', gitDirDev: parts[0], gitDirInode: parts[1], rootDev: parts[2], rootInode: parts[3] };
}

// Observation-local fence: the full (dev, ino) tuple. Never persisted as durable identity.
function filesystemFence(gitDirStat, rootStat) {
  return `${gitDirStat.dev}:${gitDirStat.ino}:${rootStat.dev}:${rootStat.ino}`;
}

function normalizeVerifiedWorkspace(value) {
  if (!value || typeof value !== 'object') return null;
  const { key, incarnation, path: workspacePath, gitDir, commonDir, gitDirInode, rootInode } = value;
  // The signature types `gitDirInode`/`rootInode` as strings and the identity as a
  // canonical absolute path set. The owner validates that shape purely (no I/O): a number,
  // a relative path, a `..` segment or a doubled separator is a malformed observation.
  if (!isText(incarnation, 256) || !isAbsoluteCanonicalPath(workspacePath)
    || !isAbsoluteCanonicalPath(gitDir) || !isAbsoluteCanonicalPath(commonDir)) return null;
  if (typeof gitDirInode !== 'string' || !isDigits(gitDirInode)
    || typeof rootInode !== 'string' || !isDigits(rootInode)) return null;
  // The canonical key is exactly the common Git directory, a NUL, then the checkout's Git
  // directory — the same recipe observeWorktree publishes; anything else is not this key.
  if (key !== `${commonDir}\u0000${gitDir}`) return null;
  const parsed = parseWorkspaceIncarnation(incarnation);
  // The observation must present the v2 identity derived from the very inodes it reports.
  if (!parsed || parsed.kind !== 'v2' || parsed.gitDirInode !== gitDirInode || parsed.rootInode !== rootInode) return null;
  // The full observation-local device/inode fence is required and must agree with the inode
  // pair the durable identity was derived from — a missing or inconsistent fence is never a
  // trusted observation.
  if (!isText(value.filesystemFence, 256)) return null;
  const fence = parseWorkspaceIncarnation(value.filesystemFence);
  if (!fence || fence.kind !== 'v1') return null;
  if (fence.gitDirInode !== gitDirInode || fence.rootInode !== rootInode) return null;
  // `false` is a well-formed but REFUSED observation (the checkout's Git administrative
  // directory is not registered to it) — that is an identity change, not a malformed input.
  if (value.linkedWorktreeVerified != null && typeof value.linkedWorktreeVerified !== 'boolean') return null;
  return { key, incarnation, path: workspacePath, gitDir, commonDir,
    gitDirInode, rootInode,
    linkedWorktreeVerified: value.linkedWorktreeVerified === true };
}

// Owner CAS revalidation. Pure: the store calls it inside its transaction and
// writes `state` only when `accepted`. Increments selectionVersion at most once; never
// touches activitySeq, observedAt, evidence, ordering, lastActivityCheckout or recency.
function revalidateWorkspaceSelection(prior, input) {
  if (!prior || typeof prior !== 'object' || !isText(input?.sessionId)) {
    return { state: null, accepted: false, reason: 'epoch_not_started', selectionChanged: false };
  }
  const state = cloneState(prior, input.sessionId, prior.sessionEpoch);
  if (state.sessionId !== input.sessionId) return { state: null, accepted: false, reason: 'epoch_not_started', selectionChanged: false };
  if (Number(state.sessionEpoch) !== Number(input?.sessionEpoch)) return { state, accepted: false, reason: 'stale_session_epoch', selectionChanged: false };
  const selection = state.selection;
  if (!selection) return { state, accepted: false, reason: 'selection_changed', selectionChanged: false };
  if (!Number.isSafeInteger(input?.expectedSelectionVersion)
    || input.expectedSelectionVersion !== safeCount(state.selectionVersion)) {
    return { state, accepted: false, reason: 'selection_changed', selectionChanged: false };
  }
  if (!isText(input?.expectedWorkspaceKey, 4096) || input.expectedWorkspaceKey !== selection.workspaceKey
    || !isText(input?.expectedWorkspaceIncarnation, 4096) || input.expectedWorkspaceIncarnation !== selection.workspaceIncarnation) {
    return { state, accepted: false, reason: 'selection_changed', selectionChanged: false };
  }
  const verified = normalizeVerifiedWorkspace(input?.verifiedWorkspace);
  if (!verified) return { state, accepted: false, reason: 'invalid_observation', selectionChanged: false };
  const stored = parseWorkspaceIncarnation(selection.workspaceIncarnation);
  const observed = parseWorkspaceIncarnation(verified.incarnation);
  if (!stored || !observed) return { state, accepted: false, reason: 'invalid_observation', selectionChanged: false };
  // A canonical key, root path or inode-pair change is never automatic rebinding.
  if (verified.key !== selection.workspaceKey || verified.path !== selection.path) {
    return { state, accepted: false, reason: 'workspace_identity_changed', selectionChanged: false };
  }
  if (stored.gitDirInode !== observed.gitDirInode || stored.rootInode !== observed.rootInode) {
    return { state, accepted: false, reason: 'workspace_identity_changed', selectionChanged: false };
  }
  // No identity is trusted — v2 equality included — without a verified registration of the
  // administrative directory to this checkout.
  if (verified.linkedWorktreeVerified !== true) {
    return { state, accepted: false, reason: 'workspace_identity_changed', selectionChanged: false };
  }
  if (stored.kind === 'v2') return { state, accepted: true, reason: null, selectionChanged: false };
  const next = { ...selection, workspaceIncarnation: verified.incarnation };
  state.selection = next;
  state.history = state.history.map((entry) => (
    entry.workspaceKey === selection.workspaceKey && entry.workspaceIncarnation === selection.workspaceIncarnation
      ? { ...entry, workspaceIncarnation: verified.incarnation } : entry));
  state.selectionVersion = safeCount(state.selectionVersion) + 1;
  return { state, accepted: true, reason: null, selectionChanged: true };
}

// Owner-authorized provider source generation binding. The stream may never supply its
// own generation; the owner allocates it. Returns the existing epoch for an unchanged
// fingerprint+generation and allocates a fresh one for a replacement/truncate CAS.
function bindWorkspaceActivitySource(prior, input, options = {}) {
  if (!prior || typeof prior !== 'object' || !isText(input?.sessionId)) {
    return { state: null, accepted: false, sourceEpoch: null, reason: 'epoch_not_started' };
  }
  const state = cloneState(prior, input.sessionId, prior.sessionEpoch);
  if (state.sessionId !== input.sessionId) return { state: null, accepted: false, sourceEpoch: null, reason: 'epoch_not_started' };
  if (Number(state.sessionEpoch) !== Number(input?.sessionEpoch)) return { state, accepted: false, sourceEpoch: null, reason: 'stale_session_epoch' };
  // Same scalars the reducer accepts for a bound event (`isText` default bound), so a source
  // that can be bound can always carry its own events.
  if (!isText(input?.sourceId) || !isText(input?.sourceFingerprint)) {
    return { state, accepted: false, sourceEpoch: null, reason: 'invalid_source' };
  }
  const resetReason = input?.resetReason == null ? null : String(input.resetReason);
  if (resetReason !== null && !RESET_REASONS.includes(resetReason)) {
    return { state, accepted: false, sourceEpoch: null, reason: 'invalid_source' };
  }
  const expected = input?.expectedSourceEpoch == null ? null : String(input.expectedSourceEpoch);
  const existing = state.sourceBindings[input.sourceId];
  // Generation fence, checked BEFORE the unchanged-fingerprint join: a caller that NAMES an
  // epoch must name the ACTIVE one, fingerprint unchanged or not. A same-inode truncate advances
  // the generation (g1 -> g2), so delayed metadata still carrying g1 can never be rebound to g2
  // and retagged as current. A null/omitted expectedSourceEpoch is the deliberate
  // initial/hydration join and keeps the rules below unchanged.
  if (existing && expected !== null && expected !== String(existing.epoch)) {
    return { state, accepted: false, sourceEpoch: String(existing.epoch), reason: 'source_binding_changed' };
  }
  if (existing && existing.fingerprint === input.sourceFingerprint && resetReason === null) {
    return { state, accepted: true, sourceEpoch: String(existing.epoch), reason: null };
  }
  if (existing) {
    if (!expected || expected !== String(existing.epoch)) {
      return { state, accepted: false, sourceEpoch: String(existing.epoch), reason: 'source_binding_changed' };
    }
    const cursorKey = `${input.sourceId}\u0000${existing.epoch}`;
    state.sourceCursors[cursorKey] = { ...(state.sourceCursors[cursorKey] || {}), retired: true,
      lastActivitySeq: safeCount(state.sourceEpochs[input.sourceId]?.lastActivitySeq) };
  } else if (Object.keys(state.sourceBindings).length >= SOURCE_CAP) {
    // SOURCE_CAP bounds *active* generations, not retention: a full table is an honest
    // admission failure, never a silent eviction of another source's active binding (which
    // would let that source's late events bypass the bound-generation fence).
    return { state, accepted: false, sourceEpoch: null, reason: 'source_capacity' };
  }
  const allocate = typeof options.newSourceEpoch === 'function' ? options.newSourceEpoch : crypto.randomUUID;
  const epoch = String(allocate());
  if (!isText(epoch, 256)) return { state, accepted: false, sourceEpoch: null, reason: 'invalid_source' };
  state.sourceBindings[input.sourceId] = { fingerprint: input.sourceFingerprint, epoch,
    lastActivitySeq: Math.max(safeCount(existing?.lastActivitySeq), safeCount(state.nextActivitySeq)) };
  if (!state.sourceBindings[input.sourceId]) return { state, accepted: false, sourceEpoch: null, reason: 'invalid_source' };
  delete state.sourceCursors[`${input.sourceId}\u0000${epoch}`];
  // A replacement/truncate writes a retired cursor for the generation it retires (even when that
  // generation carried no events), so the cap is applied here too: repeated resets must not grow
  // the row without bound, and the freshly bound active generation is protected above the retired
  // ones regardless of recency.
  state.sourceCursors = capSourceCursors(state);
  return { state, accepted: true, sourceEpoch: epoch, reason: null };
}

function validate(event) {
  if (!event || typeof event !== 'object') return 'invalid_event';
  for (const key of ['eventId','sessionId','actorId','sourceId','sourceEpoch','evidenceKind','orderingKind','observedAt','phase']) if (!isText(event[key])) return 'invalid_event';
  if (!Number.isSafeInteger(event.sessionEpoch) || event.sessionEpoch < 1 || !Number.isSafeInteger(event.activitySeq) || event.activitySeq < 1) return 'invalid_event';
  if (event.sourceSeq != null && (!Number.isSafeInteger(event.sourceSeq) || event.sourceSeq < 0)) return 'invalid_event';
  if (!['foreground','worker','subagent','background'].includes(event.actorRole) || !['source-start','completion-observed','arrival-observed'].includes(event.orderingKind)) return 'invalid_event';
  if (!['execution-start','execution-completed','context-changed','configured'].includes(event.phase)) return 'ignored_phase';
  const w = event.workspace;
  return !w || !isText(w.key,4096) || !isText(w.path,8192) || !isText(w.incarnation,4096) ? 'invalid_workspace' : null;
}

function touch(event) {
  const c = event.checkout && typeof event.checkout === 'object' ? { kind: isText(event.checkout.kind,128) ? event.checkout.kind : '', ref: isText(event.checkout.ref,4096) ? event.checkout.ref : '', branch: isText(event.checkout.branch,4096) ? event.checkout.branch : '', oid: isText(event.checkout.oid,256) ? event.checkout.oid : '' } : null;
  return { workspaceKey:event.workspace.key, workspaceIncarnation:event.workspace.incarnation, path:event.workspace.path, activitySeq:event.activitySeq, actorId:event.actorId, actorRole:event.actorRole, evidence:event.evidenceKind, ordering:event.orderingKind, observedAt:event.observedAt, phase:event.phase, lastActivityCheckout:c };
}

function capHistory(history) {
  const fg = history.filter((x) => x.actorRole === 'foreground').sort((a,b) => b.activitySeq-a.activitySeq).slice(0,FG_CAP);
  const other = history.filter((x) => x.actorRole !== 'foreground').sort((a,b) => b.activitySeq-a.activitySeq);
  const actors = [...new Set(other.map((x) => x.actorId))].slice(0,ACTOR_CAP);
  return [...fg, ...actors.flatMap((actor) => other.filter((x) => x.actorId === actor).slice(0,WORKER_CAP))].sort((a,b) => b.activitySeq-a.activitySeq);
}

// Cursor retention. At most SOURCE_CAP cursors are kept, but a cursor belonging to a source's
// ACTIVE bound generation is never evicted: there is at most one active binding per source and
// at most one cursor per generation, so the active set always fits. Otherwise a source whose
// binding never changed could lose its replay high-water mark to a burst of other sources'
// rotations, and a re-delivered event would be recorded as new. A retired generation stays
// fenced by the `sourceBindings` epoch comparison even after its retired cursor is evicted, and
// unbound (generic hook/reducer) cursors keep the previous recency-only policy in leftover slots.
function capSourceCursors(state) {
  const active = [], evictable = [];
  for (const [key, cursor] of Object.entries(state.sourceCursors)) {
    const separator = key.indexOf('\u0000');
    const sourceId = separator < 0 ? null : key.slice(0, separator);
    const binding = sourceId === null ? null : state.sourceBindings[sourceId];
    (binding && key === `${sourceId}\u0000${binding.epoch}` ? active : evictable).push([key, cursor]);
  }
  const byRecency = (a, b) => safeCount(b[1]?.lastActivitySeq) - safeCount(a[1]?.lastActivitySeq);
  return Object.fromEntries([...active.sort(byRecency), ...evictable.sort(byRecency)].slice(0, SOURCE_CAP));
}

function reduceWorkspaceActivity(prior, event) {
  const state = cloneState(prior, event?.sessionId, event?.sessionEpoch);
  const error = validate(event);
  if (error) return reject(state,error);
  if (state.sessionId !== event.sessionId) return reject(state,'wrong_session');
  if (state.sessionEpoch !== event.sessionEpoch) return reject(state,'stale_session_epoch');
  if (state.recentEventIds.includes(event.eventId)) return reject(state,'duplicate_event');
  // Bound-source activity must match the owner's active generation before any cursor
  // check. A late event from a retired generation can never reactivate it. Sources with no
  // binding (generic hook/reducer callers) keep the previous cursor-only behavior.
  const binding = state.sourceBindings[event.sourceId];
  if (binding && String(binding.epoch) !== String(event.sourceEpoch)) return reject(state,'retired_source_epoch');
  const cursorKey = `${event.sourceId}\u0000${event.sourceEpoch}`, cursor = state.sourceCursors[cursorKey];
  if (cursor?.retired) return reject(state,'retired_source_epoch');
  if (event.sourceSeq != null && Number.isSafeInteger(cursor?.seq) && event.sourceSeq <= cursor.seq) return reject(state,'source_replay');
  if (event.phase === 'configured' && state.selection) return reject(state,'configured_after_activity');
  state.nextActivitySeq = Math.max(state.nextActivitySeq,event.activitySeq);
  state.recentEventIds = [...state.recentEventIds,event.eventId].slice(-RECENT_EVENT_CAP);
  const oldEpoch = state.sourceEpochs[event.sourceId]?.epoch;
  if (oldEpoch && oldEpoch !== event.sourceEpoch) state.sourceCursors[`${event.sourceId}\u0000${oldEpoch}`] = { ...(state.sourceCursors[`${event.sourceId}\u0000${oldEpoch}`] || {}), retired:true, lastActivitySeq:event.activitySeq };
  state.sourceEpochs[event.sourceId] = { epoch:event.sourceEpoch,lastActivitySeq:event.activitySeq };
  state.sourceEpochs = Object.fromEntries(Object.entries(state.sourceEpochs).sort((a,b) => b[1].lastActivitySeq-a[1].lastActivitySeq).slice(0,SOURCE_CAP));
  if (binding) state.sourceBindings[event.sourceId] = { ...binding, lastActivitySeq:event.activitySeq };
  if (event.sourceSeq != null) state.sourceCursors[cursorKey] = { seq:event.sourceSeq,lastActivitySeq:event.activitySeq,retired:false };
  state.sourceCursors = capSourceCursors(state);
  const entry = touch(event), previous = state.history.find((x) => historyKey(x) === historyKey(entry));
  if (!previous || previous.activitySeq <= entry.activitySeq) state.history = capHistory([entry,...state.history.filter((x) => historyKey(x) !== historyKey(entry))]);
  const selectionChanged = event.actorRole === 'foreground' && (!state.selection || (state.selection.phase === 'configured' && event.phase !== 'configured') || event.activitySeq > state.selection.activitySeq);
  if (selectionChanged) { state.selection = { ...entry }; state.selectionVersion += 1; }
  return { state,accepted:true,reason:null,selectionChanged };
}

module.exports = {
  SCHEMA_VERSION,
  // Every owner normalizes a persisted (possibly v1, possibly cold-seeded `{}`) row through
  // this so both backends materialize the same complete v2 shape.
  cloneState,
  emptyState,
  reduceWorkspaceActivity,
  bindWorkspaceActivitySource,
  filesystemFence,
  // The ONE shape/identity validator for a Git observation, exported so a caller that scopes
  // work to "this checkout" (lib/agent-memory-repository-scope.js) proves it with these exact rules
  // instead of copying them. Additive: the function and every existing export are unchanged.
  normalizeVerifiedWorkspace,
  parseWorkspaceIncarnation,
  revalidateWorkspaceSelection,
  workspaceIncarnationV2,
};
