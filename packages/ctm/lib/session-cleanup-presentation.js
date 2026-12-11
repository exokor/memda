'use strict';
// Session-cleanup presentation adapter. lib/session-cleanup.js takes it as
// deps.presentationFor; server/init/14.js wires it. Pure: the only inputs are the
// three injected runtime getters, the injected projector (positional: tracking,
// gitSnapshot, landing) and the injected presenter. The result is the canonical
// field allowlist, so raw tracking snapshots, history arrays and command lines
// never leak out. No filesystem, process, network or refresh call happens here.

const WORKSPACE_STATES = new Set(['known', 'checking', 'unknown', 'unavailable']);
const COMPARISON_KINDS = new Set(['patches', 'merge-content', 'none', 'checking', 'unknown', 'unavailable']);
const UNAVAILABLE_LABEL = 'Git status unavailable';

const isString = (value) => typeof value === 'string';
const asString = (value) => (isString(value) ? value : '');
const asCount = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const asRecord = (value) => (value && typeof value === 'object' ? value : {});

function resolveAgentType(session, normalizeAgentType, detectAgentType) {
  if (session.type === 'memda') return 'memda';
  const normalized = normalizeAgentType(session.agentType || session._providerId);
  if (normalized) return normalized;
  const detected = detectAgentType(isString(session.cmd) ? session.cmd : '');
  return detected || 'unknown';
}

function unavailableWorkspace() {
  return {
    state: 'unavailable', freshness: 'unknown', matching: false,
    branch: { ref: '', display: '', label: '' }, trackedDirtyPaths: null,
    comparison: { kind: 'unavailable', label: UNAVAILABLE_LABEL },
    collectedAt: null, untrackedState: 'unknown',
  };
}

function workspaceFrom(presented) {
  if (!presented || typeof presented !== 'object') return unavailableWorkspace();
  const state = WORKSPACE_STATES.has(presented.state) ? presented.state : 'unknown';
  const freshness = asString(presented.freshness) || 'unknown';
  const branch = asRecord(presented.branch);
  const counts = asRecord(presented.counts);
  const comparison = asRecord(presented.comparison);
  const git = asRecord(presented.git);
  const untracked = asRecord(presented.untracked);
  const kind = COMPARISON_KINDS.has(comparison.kind) ? comparison.kind : 'unknown';
  // The presenter is the single source of truth: its label is copied verbatim, a
  // comparison count/baseRef travels only for a matching fresh view, and a
  // missing count stays null (never coerced to 0). Stale and refused views are
  // already 'unknown' in the canonical output, so no extra trust state is
  // invented here — a known comparison survives an unknown tracked count.
  const projected = { kind, label: asString(comparison.label) };
  if (presented.matching === true && freshness === 'fresh') {
    const value = asCount(comparison.count);
    if (value !== null) projected.count = value;
    const baseRef = asString(comparison.baseRef);
    if (baseRef) projected.baseRef = baseRef;
  }
  return {
    state,
    freshness,
    matching: presented.matching === true,
    branch: { ref: asString(branch.ref), display: asString(branch.display), label: asString(branch.label) },
    trackedDirtyPaths: asCount(counts.trackedDirtyPaths),
    comparison: projected,
    collectedAt: asString(git.collectedAt) || null,
    untrackedState: asString(untracked.state) || 'unknown',
  };
}

function createCleanupPresentation(deps) {
  const { workspaceRuntime, projectTracking, presentTracking } = asRecord(deps);
  const { normalizeAgentType, detectAgentType, getOwnerMachine } = asRecord(deps);
  if (!workspaceRuntime || typeof workspaceRuntime !== 'object') {
    throw new TypeError('createCleanupPresentation: workspaceRuntime must be an object');
  }
  for (const name of ['snapshot', 'gitSnapshot', 'landingView']) {
    if (typeof workspaceRuntime[name] !== 'function') {
      throw new TypeError(`createCleanupPresentation: workspaceRuntime.${name} must be a function`);
    }
  }
  const injected = { projectTracking, presentTracking, normalizeAgentType, detectAgentType, getOwnerMachine };
  for (const name of Object.keys(injected)) {
    if (typeof injected[name] !== 'function') throw new TypeError(`createCleanupPresentation: ${name} must be a function`);
  }

  function ownerMachine() {
    // Read live on every call: the getter already returns the cached machine-self
    // settings, so a rename is visible on the very next preview.
    let resolved = null;
    try { resolved = getOwnerMachine(); } catch (err) { resolved = null; }
    const record = asRecord(resolved);
    return { id: asString(record.id) || null, name: asString(record.name) };
  }

  function workspaceFor(session) {
    let tracking; let gitSnapshot; let landing;
    try {
      tracking = workspaceRuntime.snapshot(session);
      gitSnapshot = workspaceRuntime.gitSnapshot(session);
      landing = workspaceRuntime.landingView(session);
    } catch (err) {
      // A failed metadata read degrades the workspace only; agent and machine
      // identity survive, so the row is never dropped as ineligible.
      return unavailableWorkspace();
    }
    if (!tracking) return unavailableWorkspace();
    let projected = null;
    try { projected = projectTracking(tracking, gitSnapshot, landing); } catch (err) { projected = null; }
    if (!projected) return unavailableWorkspace();
    let presented = null;
    try { presented = presentTracking(projected); } catch (err) { presented = null; }
    return workspaceFrom(presented);
  }

  return function sync(session) {
    const record = asRecord(session);
    let agentType = 'unknown';
    try { agentType = resolveAgentType(record, normalizeAgentType, detectAgentType); } catch (err) { agentType = 'unknown'; }
    return { agentType, machine: ownerMachine(), workspace: workspaceFor(record) };
  };
}

module.exports = { createCleanupPresentation };
