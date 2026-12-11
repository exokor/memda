'use strict';

const os = require('node:os');
const { parseWorkspaceIncarnation } = require('@memda/shared/storage/session-workspace-activity');

// Sorted-key stable JSON — the same 6-line function as lib/standup-incremental.js:5-10 (copied,
// not imported: that module is unrelated). Keys are sorted recursively so two structurally equal
// values compare equal as strings; arrays keep their order.
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// The git
// FACTS of an observation, excluding exactly the two per-probe fields — `snapshotVersion` (the
// ordering counter incremented on every probe, runtime.js:137) and `collectedAt` (the probe
// time). Every other field stays in, because projectSessionWorkspaceTracking spreads the whole
// snapshot into the row (`git = { ...gitSnapshot, … }`), so any other field is visible on the
// wire and must count as a change. Null/non-object input has the empty signature, which is what
// makes the first installation of a session's snapshot a change.
function gitFactsSignature(git) {
  if (!git || typeof git !== 'object') return '';
  const { snapshotVersion, collectedAt, ...facts } = git;
  return stableStringify(facts);
}

const GIT_STATES = ['checking', 'known', 'none', 'unknown', 'unavailable'];
const PROVENANCE = ['current-snapshot', 'last-observed', 'configured', 'unavailable'];
const UNAVAILABLE_CODES = ['WORKSPACE_IDENTITY_CHANGED', 'WORKSPACE_IDENTITY_UNAVAILABLE'];

function gitStateOf(snapshot) {
  // A cwd classified as "not inside a git work tree" is a FACT, not a probe failure: it carries a
  // distinct `none` state so the view renders no branch chip instead of the `unknown` a real
  // failure shows.
  if (snapshot?.vcs === false) return 'none';
  if (typeof snapshot?.state === 'string' && GIT_STATES.includes(snapshot.state)) return snapshot.state;
  return snapshot?.tracked?.state === 'known' ? 'known' : 'unknown';
}

// A refusal names the selector it refused. The runtime records that selector tuple on
// the error snapshot (`refusedSelection`); a refusal for another selector version or identity
// must never be promoted to the current selection. Producers predating the field can only
// refuse a selection whose own observation the snapshot is.
function refusedSelectorMatches(fence, tracking, selection) {
  if (!fence || typeof fence !== 'object') return false;
  if (String(fence.sessionEpoch) !== String(tracking?.sessionEpoch)) return false;
  if (!Number.isSafeInteger(fence.selectionVersion) || !Number.isSafeInteger(tracking?.selectionVersion)) return false;
  if (fence.selectionVersion !== tracking.selectionVersion) return false;
  return fence.workspaceKey === selection.workspaceKey && fence.workspaceIncarnation === selection.workspaceIncarnation;
}

function scopedErrorCode(gitSnapshot, tracking, selection) {
  const code = gitSnapshot?.errorCode || null;
  if (!code) return null;
  if (gitSnapshot.refusedSelection && typeof gitSnapshot.refusedSelection === 'object') {
    return refusedSelectorMatches(gitSnapshot.refusedSelection, tracking, selection) ? code : null;
  }
  const sameWorkspace = gitSnapshot.workspaceKey === selection.workspaceKey
    && gitSnapshot.workspaceIncarnation === selection.workspaceIncarnation;
  return sameWorkspace ? code : null;
}

// Pure join: callers supply a snapshot already read/coalesced by the observer.
//
// `git.state` is a finite state — `checking` only while a probe for the SELECTED version
// is pending. A refusal (identity change) is terminal and is keyed to the selection it refused,
// so no consumer can read it as "still checking" or join it to another workspace.
// `checkoutProvenance` scopes the branch that may be shown; counts are only ever joined to
// a matching fresh snapshot, so one workspace's numbers can never accompany another selection.
//
// The third argument is this session's landing-queue view, already computed by the
// caller (lib/landing/ctm-view.js is pure; the runtime owns the per-repo probe). It is gated on
// `git.freshness === 'fresh'` for the same reason every other count is: a stale or refused
// snapshot describes a workspace we can no longer prove this session is on, and a landing view
// quoting a branch from an unproven workspace is worse than no view at all.
function projectSessionWorkspaceTracking(tracking, gitSnapshot, landing = null) {
  const selection = tracking?.selection || null;
  if (!selection) return null;
  const sameWorkspace = !!gitSnapshot && gitSnapshot.workspaceKey === selection.workspaceKey
    && gitSnapshot.workspaceIncarnation === selection.workspaceIncarnation;
  // Only an error that names THIS selector is a refusal of it: an older selector's error fence
  // (or a foreign workspace's error) leaves the current selection in an ordinary pending state
  // with its counts withheld, instead of poisoning it with another identity's refusal.
  const errorCode = scopedErrorCode(gitSnapshot, tracking, selection);
  // A snapshot carrying an explicit `refusedSelection` fence for ANOTHER selector version is not
  // this selection's observation at all — whatever error code it carries, and even when its
  // workspace identity happens to match. Such snapshots can still hold the previous selector's
  // checkout (the runtime carries the prior snapshot forward), so they degrade to the same
  // ordinary pending state: the selected version's own fallback, every count withheld. Only a
  // snapshot with no fence at all falls back to the matching-workspace rule below.
  const fenced = !!gitSnapshot?.refusedSelection && typeof gitSnapshot.refusedSelection === 'object';
  const refusalNotCurrent = fenced && !refusedSelectorMatches(gitSnapshot.refusedSelection, tracking, selection);
  let git;
  if (sameWorkspace && !refusalNotCurrent) {
    // The snapshot belongs to the selected version: its checkout is current; a bounded error
    // code only degrades freshness (the checkout becomes last-observed, counts unknown). An
    // UNAVAILABLE code is stronger than a stale checkout: the identity itself was refused, so
    // the checkout is cleared even though the key/incarnation happened to line up.
    const refused = UNAVAILABLE_CODES.includes(errorCode);
    git = { ...gitSnapshot, state: gitStateOf(gitSnapshot), errorCode,
      ...(refused ? { state: 'unavailable', checkout: null, checkoutProvenance: 'unavailable' }
        : { checkoutProvenance: !gitSnapshot.checkout ? 'unavailable'
          : (errorCode || gitSnapshot.freshness !== 'fresh' ? 'last-observed' : 'current-snapshot') }) };
  } else if (errorCode) {
    // A terminal refusal for the selected version. Never a fallback to another workspace's
    // checkout or numbers, and never an unbounded pending state.
    git = { workspaceKey: selection.workspaceKey, workspaceIncarnation: selection.workspaceIncarnation,
      state: UNAVAILABLE_CODES.includes(errorCode) ? 'unavailable' : 'unknown',
      stale: true, freshness: 'stale', errorCode,
      checkout: null, checkoutProvenance: 'unavailable' };
  } else {
    // An actual pending probe for this selected version. The selection's own last observed
    // checkout may be shown ONLY when its durable identity is already the validated v2 form —
    // an unvalidated legacy hydration must not present the old checkout at all.
    const stored = parseWorkspaceIncarnation(selection.workspaceIncarnation);
    const checkoutProvenance = !stored || stored.kind !== 'v2' ? 'unavailable'
      : (selection.phase === 'configured' ? 'configured'
        : (selection.lastActivityCheckout ? 'last-observed' : 'unavailable'));
    git = { state: 'checking', stale: !!gitSnapshot, freshness: null, errorCode: null,
      checkout: null, checkoutProvenance };
  }
  return {
    sessionEpoch: tracking.sessionEpoch,
    selectionVersion: tracking.selectionVersion,
    workspaceKey: selection.workspaceKey,
    workspaceIncarnation: selection.workspaceIncarnation,
    selection,
    // The session's OWN repository toplevel, carried from the runtime snapshot so the
    // client can label a foreign-checkout chip ("Last worked in <repo>") without any git work.
    ownRepoRoot: tracking.ownRepoRoot || null,
    // The box's $HOME, so a client can print "/home/me/ws/x" the way a person writes it
    // ("~/ws/x"). Computed here (server-side) — the client never reads the process environment.
    home: os.homedir() || null,
    git,
    landing: git.freshness === 'fresh' && landing ? landing : null,
    recentWorkspaceCount: (tracking.history || []).filter(item => item.actorRole === 'foreground').length,
    history: (tracking.history || []).filter(item => item.actorRole === 'foreground').slice(0, 12),
  };
}

// The broadcast memo key. A landing-only change (the queue drained, a new pair
// appeared, the p50–p90 estimate moved — `eta_p90_s`/`trainsAhead` below exist for exactly that
// reason) moves nothing else in the row, so without this tuple the sessions frame would keep serving
// the previous memo and the chip would freeze. The view is built by a pure function with a
// fixed key order and a sorted `with` list, so this derived tuple — never the object itself — is
// what gets compared; it is stable across two runs over equal data.
function landingSignature(landing) {
  if (!landing || typeof landing !== 'object') return null;
  const radar = landing.radar && typeof landing.radar === 'object' ? landing.radar : {};
  const with_ = Array.isArray(radar.with) ? radar.with : [];
  return [landing.jobId ?? null, landing.state ?? null, landing.position ?? null, landing.total ?? null,
    landing.eta_s ?? null, landing.eta_p90_s ?? null, landing.trainsAhead ?? null, radar.max ?? null,
    with_.map(entry => [entry?.session ?? null, entry?.branch ?? null, entry?.level ?? null])];
}

// The git part of the key is the FACTS signature, not `snapshotVersion`. With the
// per-probe counter in the key, every 30 s probe of an unchanged worktree missed the memo and
// rebuilt every row; the same signature the change test uses is what lets an unchanged row
// reuse its memo (the 1 s memo TTL still bounds clock-only fields).
function workspaceTrackingMemoSignature(tracking, git, landing) {
  return tracking?.selection ? JSON.stringify([tracking.sessionEpoch, tracking.selectionVersion,
    tracking.selection.workspaceKey, tracking.selection.workspaceIncarnation, gitFactsSignature(git),
    git?.freshness, git?.state, git?.errorCode, git?.checkoutProvenance, landingSignature(landing)]) : '';
}

// A checkout is presented as CURRENT only from a matching fresh snapshot. A
// validated last-observed checkout for the same identity is labelled as such; a `configured`
// launch cwd stays configured; a refused/unvalidated selection shows no branch at all rather
// than the previous workspace's branch as if it were current.
//
// Every fallback to the selection's recorded checkout (last-observed AND configured) is
// gated on the validated v2 incarnation plus an exact top-level/selection identity — an
// unvalidated legacy hydration or a row whose published identity is not this selection may not
// borrow a branch. A matching FRESH snapshot is unaffected: its own checkout is this selection's
// observation whatever the incarnation format.
function fallbackCheckoutFor(tracking, selection) {
  const stored = parseWorkspaceIncarnation(selection.workspaceIncarnation);
  if (!stored || stored.kind !== 'v2') return null;
  if (tracking?.workspaceKey != null && tracking.workspaceKey !== selection.workspaceKey) return null;
  if (tracking?.workspaceIncarnation != null && tracking.workspaceIncarnation !== selection.workspaceIncarnation) return null;
  return selection.lastActivityCheckout || null;
}

function usableCheckout(candidate) {
  return candidate && (candidate.kind || candidate.branch || candidate.ref) ? candidate : null;
}

function checkoutFor(tracking, git) {
  // An identity refusal can never be reconciled into a checkout we are willing to display:
  // the administrative directory we observed is not the one this selection is registered to.
  if (UNAVAILABLE_CODES.includes(git?.errorCode)) return { provenance: 'unavailable', checkout: {} };
  const provenance = PROVENANCE.includes(git?.checkoutProvenance) ? git.checkoutProvenance
    : (git?.checkout ? 'current-snapshot' : 'unavailable');
  const selection = tracking.selection || {};
  const fallback = fallbackCheckoutFor(tracking, selection);
  if (provenance === 'configured' || (provenance === 'unavailable' && selection.phase === 'configured')) {
    const checkout = usableCheckout(fallback);
    return checkout ? { provenance: 'configured', checkout } : { provenance: 'unavailable', checkout: {} };
  }
  if (provenance === 'current-snapshot' || provenance === 'last-observed') {
    const checkout = usableCheckout(git.checkout) || usableCheckout(fallback);
    return checkout ? { provenance, checkout } : { provenance: 'unavailable', checkout: {} };
  }
  return { provenance: 'unavailable', checkout: {} };
}

// `ownRepoRoot` rides on the projected tracking, which the runtime (whose per-session snapshot has
// the raw session row) computed once — so no fs walk happens in this pure join.
function workspaceTrackingCompatibility(tracking) {
  if (!tracking) return null;
  const git = tracking.git || {};
  const ownRepoRoot = tracking.ownRepoRoot || null;
  // A "not inside a git work tree" classification is a FACT, not a failure: no branch, no counts,
  // and a distinct `none` state, so a compatibility consumer never reads it as an unknown probe.
  const vcs = git.vcs !== false;
  const { provenance, checkout } = checkoutFor(tracking, git);
  const branch = checkout.branch || '';
  const matched = provenance === 'current-snapshot';
  const known = vcs && matched && git.freshness === 'fresh' && git.tracked?.state === 'known';
  const integration = (vcs && matched && git.integration) || {};
  const compared = known && integration.state === 'known';
  const dirty = known ? git.tracked.dirtyPaths : null;
  const patches = compared ? integration.patchUniqueCommits : null;
  // `isMain` asks "is this checkout the
  // branch the comparison counted into?", so it reads the integration TARGET name — `baseTarget` is
  // that name ('main'), while `baseRef` is the label a person reads ('origin/main', 'main or
  // origin/main'). The old ref-strip is kept as a fallback for a producer that predates `baseTarget`.
  const baseTarget = integration.baseTarget
    || (integration.baseRef || '').replace(/^refs\/heads\//, '');
  const isMain = !!branch && baseTarget === branch;
  return {
    branch,
    worktreePath: tracking.selection.path,
    binding: { status: 'bound', branch, displayBranch: branch, worktreePath: tracking.selection.path,
      source: tracking.selection.evidence, confidence: git.state || 'checking',
      checkoutProvenance: provenance, isMain,
      hidesRuntimeBranch: false, currentRuntime: matched, runtimeContextObservedAt: tracking.selection.observedAt },
    status: { branch, worktreePath: tracking.selection.path, isMain,
      state: !vcs ? 'none' : (known ? (dirty > 0 ? 'dirty' : compared ? 'observed' : 'unknown') : 'unknown'),
      trackedDirtyFiles: dirty, dirtyFiles: dirty, untrackedFiles: null, unmergedCommits: patches,
      rawAhead: integration.rawAhead ?? null, ahead: patches, behind: integration.patchBehind ?? null,
      netContentDiffers: compared ? integration.mergeEffect === 'changes' || integration.mergeEffect === 'conflicts' : null,
      comparisonState: integration.state || 'unknown',
      // Which base was counted, in which repo, at which commit — null when the observation did
      // not compare (never a coerced ref or zero).
      baseRef: integration.baseRef || null,
      repoRoot: integration.repoRoot || null,
      // The session's own repo toplevel — the client labels a chip whose observed
      // `repoRoot` differs as "Last worked in <repoRoot>" without any git work of its own.
      ownRepoRoot,
      // The box's $HOME for the "Last worked in ~/…" line.
      home: os.homedir() || null,
      // False when the diverged `--not` count ran with no patch dedupe — the client's
      // title then says so. null when no comparison ran (never a coerced boolean).
      patchEquivalence: compared ? integration.patchEquivalence !== false : null,
      headOid: checkout.oid || null,
      needsAttention: known && (dirty > 0 || patches > 0 || integration.rawAhead > 0),
    },
  };
}

module.exports = { projectSessionWorkspaceTracking, workspaceTrackingMemoSignature, workspaceTrackingCompatibility, landingSignature, gitFactsSignature };
