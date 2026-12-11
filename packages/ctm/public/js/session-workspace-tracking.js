(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SessionWorkspaceTracking = api;
})(typeof window !== 'undefined' ? window : globalThis, function(root) {
  'use strict';

  // closed sets. The backend projection publishes these; the presenter only ever reads
  // them, so a hand-built or older payload can never invent a state or a provenance.
  const GIT_STATES = ['checking', 'known', 'none', 'unknown', 'unavailable'];
  const PROVENANCE = ['current-snapshot', 'last-observed', 'configured', 'unavailable'];
  const UNAVAILABLE_CODES = ['WORKSPACE_IDENTITY_CHANGED', 'WORKSPACE_IDENTITY_UNAVAILABLE'];
  // The radar's closed level set. `unknown` is not a level; anything outside render nothing.
  const LANDING_LEVELS = ['L0', 'L1', 'L1*', 'L2', 'L3'];
  // What the existing details panel calls each provenance — never "current" for a branch that
  // did not come from a matching fresh snapshot.
  const PROVENANCE_LABELS = {
    'current-snapshot': 'current snapshot',
    'last-observed': 'last observed checkout',
    configured: 'configured launch checkout',
    unavailable: 'unavailable',
  };
  // The tab chip's existing inline style, in one place: both tab render modes build the badge
  // through `tabBranchNode` below, so the geometry cannot drift between them.
  const TAB_BRANCH_CHIP_STYLE = 'font-size:9px;margin-left:3px';

  function text(value) { return String(value == null ? '' : value).trim(); }
  // Counts are an explicit finite-number contract: a missing, null or non-numeric field is
  // unknown (null), never coerced to a clean 0.
  function countOrNull(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function sameWorkspace(tracking, git) {
    return !!(tracking && git && text(tracking.workspaceKey) && text(tracking.workspaceIncarnation)
      && text(tracking.workspaceKey) === text(git.workspaceKey)
      && text(tracking.workspaceIncarnation) === text(git.workspaceIncarnation));
  }
  // The revision signature a memoized consumer needs — the selected identity, its
  // selection revision, and the published git state/provenance/freshness. A provenance or trust
  // change that leaves the branch TEXT identical must still move the memo.
  function revisionSignature(tracking) {
    if (!tracking) return '';
    const git = tracking.git || {};
    return [tracking.sessionEpoch, tracking.selectionVersion, tracking.workspaceKey,
      tracking.workspaceIncarnation, git.state, git.errorCode, git.checkoutProvenance, git.freshness]
      .map((part) => text(part)).join('|');
  }
  // Mirrors packages/shared/storage/session-workspace-activity.js#parseWorkspaceIncarnation's v2 arm
  // (this module ships to the browser, so it cannot require the shared reducer). Only the
  // validated, reboot-stable `v2:<gitDirInode>:<rootInode>` form is a durable identity: a
  // legacy four-field value is a hydration candidate, never a branch fallback.
  function validatedIdentity(value) {
    const raw = text(value);
    if (!raw.startsWith('v2:')) return null;
    const parts = raw.slice(3).split(':');
    if (parts.length !== 2 || !parts.every((part) => /^\d+$/.test(part))) return null;
    return { gitDirInode: parts[0], rootInode: parts[1] };
  }
  // The SELECTED workspace's own recorded checkout — the only fallback this row may render.
  // It is usable only when the row's top-level identity IS that selection and that identity is
  // the validated v2 form; an unvalidated legacy hydration, a string checkout or a mismatched
  // top-level key can never borrow a branch.
  function selectedCheckout(tracking, selection) {
    if (!validatedIdentity(selection.workspaceIncarnation)) return null;
    if (!text(tracking.workspaceKey) || text(tracking.workspaceKey) !== text(selection.workspaceKey)) return null;
    if (!text(tracking.workspaceIncarnation) || text(tracking.workspaceIncarnation) !== text(selection.workspaceIncarnation)) return null;
    const checkout = selection.lastActivityCheckout;
    if (!checkout || typeof checkout !== 'object' || Array.isArray(checkout)) return null;
    return (text(checkout.kind) || text(checkout.branch) || text(checkout.ref)) ? checkout : null;
  }
  // Which checkout may be presented, and with what provenance. A snapshot that is not the
  // selected version's snapshot is never a source of branch text — its HEAD describes another
  // workspace — so the fallback is the selection's own last observation, never the foreign
  // snapshot's checkout.
  function resolveCheckout(tracking, selection, git, facts) {
    if (facts.refused) return { provenance: 'unavailable', checkout: null };
    const declared = PROVENANCE.includes(text(git.checkoutProvenance)) ? text(git.checkoutProvenance) : '';
    // Without a declared provenance (a payload from before this field existed), the same rule
    // the projection applies is derived here: this version's own snapshot is current when fresh
    // and its last observation otherwise; anything else may only fall back to the SELECTED
    // version's own recorded checkout, which `selectedCheckout` gates on the validated identity.
    const effective = declared || (facts.matching && git.checkout
      ? (facts.fresh ? 'current-snapshot' : 'last-observed')
      : (selectedCheckout(tracking, selection) ? (text(selection.phase) === 'configured' ? 'configured' : 'last-observed') : 'unavailable'));
    if (effective === 'current-snapshot') {
      return facts.matching && facts.fresh && git.checkout
        ? { provenance: 'current-snapshot', checkout: git.checkout }
        : { provenance: 'unavailable', checkout: null };
    }
    if (effective === 'last-observed' || effective === 'configured') {
      const checkout = (facts.matching && git.checkout) || selectedCheckout(tracking, selection);
      return checkout ? { provenance: effective, checkout } : { provenance: 'unavailable', checkout: null };
    }
    return { provenance: 'unavailable', checkout: null };
  }
  // The provenance suffix rides on the existing label, so the existing title attribute and the
  // existing details row carry it without any new chrome or styling.
  function provenanceSuffix(provenance) {
    return provenance === 'last-observed' ? ' · last observed'
      : provenance === 'configured' ? ' · configured checkout' : '';
  }
  function branchFor(checkout, provenance, facts) {
    const suffix = provenanceSuffix(provenance);
    // A cwd that is not inside a git work tree is a FACT about the workspace, not a failure or a
    // pending probe: render NO branch chip (empty ref/display), never the "unknown" a real failure
    // shows. The server classifies it `vcs:false` (lib/session-workspace-projection.js).
    if (facts.vcs === false) {
      return { kind: 'none', ref: '', display: '', label: 'Not a git work tree' };
    }
    if (checkout && checkout.kind === 'detached') {
      const oid = text(checkout.oid || checkout.ref);
      return { kind: 'detached', ref: oid, display: oid.slice(0, 8), label: `Detached ${oid.slice(0, 8)}${suffix}` };
    }
    if (checkout && checkout.kind === 'unborn') {
      const ref = text(checkout.branch || checkout.ref);
      return { kind: 'unborn', ref, display: ref || 'unborn', label: `${ref || 'Unborn branch'} · no commits${suffix}` };
    }
    const ref = checkout ? text(checkout.branch || checkout.ref) : '';
    if (ref) return { kind: 'branch', ref, display: ref, label: `${ref}${suffix}` };
    // No eligible checkout for the selected version. `checking` is reserved for an actual
    // in-flight probe of that version; a refusal or an absence is a finite state, never
    // an indefinite "checking" placeholder.
    if (facts.pending) return { kind: 'checking', display: 'checking', label: 'Checking latest workspace' };
    if (facts.refused) {
      return { kind: 'unknown', ref: '', display: 'unavailable',
        label: facts.errorCode === 'WORKSPACE_IDENTITY_CHANGED'
          ? 'Workspace identity changed · branch withheld'
          : 'Workspace identity unavailable · branch withheld' };
    }
    return { kind: 'unknown', ref: '', display: 'unknown', label: 'Workspace context unavailable' };
  }
  // The landing-queue sub-view the same freshness gate publishes. Normalised here so
  // a hand-built or older payload can never invent a position or a radar level, and `detailRows`
  // never has to guess — an absent/`null` landing stays `null` (nothing to show).
  function normaliseLanding(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const radarRaw = raw.radar && typeof raw.radar === 'object' ? raw.radar : {};
    const max = LANDING_LEVELS.includes(text(radarRaw.max)) ? text(radarRaw.max) : null;
    const peers = (Array.isArray(radarRaw.with) ? radarRaw.with : [])
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({ session: text(entry.session), branch: text(entry.branch), level: text(entry.level) }))
      // A level outside the closed set is not a level, and a pair without a branch is not a pair.
      .filter((entry) => entry.branch && LANDING_LEVELS.includes(entry.level));
    return {
      jobId: typeof raw.jobId === 'string' && raw.jobId ? raw.jobId : null,
      // Only a string is a state word: a number/object would print as "[object Object]" in a row.
      state: typeof raw.state === 'string' && raw.state.trim() ? raw.state.trim() : null,
      position: typeof raw.position === 'number' && Number.isFinite(raw.position) ? raw.position : null,
      total: typeof raw.total === 'number' && Number.isFinite(raw.total) ? raw.total : 0,
      eta_s: typeof raw.eta_s === 'number' && Number.isFinite(raw.eta_s) ? raw.eta_s : null,
      radar: { max, with: peers },
    };
  }
  function landingEtaLabel(etaSeconds) {
    return typeof etaSeconds === 'number' && Number.isFinite(etaSeconds)
      ? `${Math.round(etaSeconds / 60)}m` : '';
  }
  // '#2 of 3 · queued · ETA 23m' — each clause is dropped when the payload does not carry it.
  function landingJobLine(landing) {
    const parts = [];
    if (landing.position !== null) parts.push(`#${landing.position} of ${landing.total}`);
    if (landing.state) parts.push(landing.state);
    const eta = landingEtaLabel(landing.eta_s);
    if (eta) parts.push(`ETA ${eta}`);
    return parts.join(' · ');
  }
  // 'L3 with feat/x, L2 with feat/y' — the server sorts `with` strongest-first.
  function landingRadarLine(radar) {
    const peers = radar && Array.isArray(radar.with) ? radar.with : [];
    return peers.map((entry) => `${entry.level} with ${entry.branch}`).join(', ');
  }
  function present(tracking) {
    tracking = tracking || {};
    const selection = tracking.selection || {};
    const git = tracking.git || {};
    const matching = sameWorkspace(tracking, git);
    const errorCode = text(git.errorCode) || null;
    const refused = UNAVAILABLE_CODES.includes(errorCode);
    const declaredState = GIT_STATES.includes(text(git.state)) ? text(git.state) : '';
    // Freshness is never invented: a snapshot that does not state it is unknown, whatever its
    // `state` claims. `state: 'known'` is not evidence that a probe just ran.
    const freshness = text(git.freshness) || (declaredState === 'checking' ? 'checking' : 'unknown');
    // `checking` iff a probe for the SELECTED version is pending — never the mere absence
    // of a snapshot, which used to blank the branch the moment a count refresh started.
    const pending = !refused && (declaredState === 'checking' || freshness === 'checking');
    const fresh = !refused && freshness === 'fresh';
    // Counts and comparison are joined ONLY to a matching, fresh snapshot whose tracked
    // and integration states are known. Stale or foreign numbers stay null/unknown — a matching
    // key alone must not keep an old snapshot's commits eligible.
    const tracked = matching && fresh ? (git.tracked || {}) : {};
    const known = tracked.state === 'known' ? tracked : {};
    // A `null`/absent dirtyPaths is unknown, not a clean 0: only an explicit finite number
    // counts, and a genuine 0 still reads as 0.
    const dirty = tracked.state === 'known' ? countOrNull(tracked.dirtyPaths) : null;
    const integration = matching && fresh ? (git.integration || {}) : {};
    const facts = { matching, fresh, pending, refused, errorCode, vcs: git.vcs !== false };
    const { provenance, checkout } = resolveCheckout(tracking, selection, git, facts);
    const branch = branchFor(checkout, provenance, facts);
    let comparison = { kind: 'unknown', label: 'Comparison unknown' };
    if (pending) comparison = { kind: 'checking', label: 'Comparison checking' };
    else if (refused || integration.state === 'unavailable') comparison = { kind: 'unavailable', label: 'Comparison unavailable' };
    else if (integration.state === 'known') {
      // The comparison carries WHICH base was
      // counted and in WHICH repo, plus whether the count was patch-deduped, so a chip's title can
      // name its operands without re-deriving them. A null count stays null.
      const patch = integration.patchUniqueCommits;
      const where = { baseRef: text(integration.baseRef), repoRoot: text(integration.repoRoot) || null, patchEquivalence: integration.patchEquivalence !== false };
      if (countOrNull(patch) !== null && patch > 0) comparison = { kind: 'patches', count: patch, ...where, label: `${patch} patch-unique nonmerge commit${patch === 1 ? '' : 's'} relative to ${text(integration.baseRef) || 'configured base'}` };
      else if (Number(integration.rawAhead || 0) > 0 && ['changes', 'conflicts'].includes(integration.mergeEffect)) comparison = { kind: 'merge-content', ...where, label: integration.mergeEffect === 'conflicts' ? 'Merge content conflicts relative to configured base' : 'Merge content differs relative to configured base' };
      else comparison = { kind: 'none', ...where, label: 'No patch-unique nonmerge commits' };
    }
    const history = (Array.isArray(tracking.history) ? tracking.history : [])
      .filter((entry) => entry && (entry.actorRole || 'foreground') === 'foreground'
        && !(text(entry.workspaceKey) === text(tracking.workspaceKey)
          && text(entry.workspaceIncarnation) === text(tracking.workspaceIncarnation)))
      .slice(0, 12);
    return {
      tracking, selection, git, matching, freshness, branch, provenance, landing: normaliseLanding(tracking.landing),
      // The session's own repo toplevel (server-computed) and the observed HEAD, so a
      // count chip can label a foreign checkout and name a detached head without any git work here.
      ownRepoRoot: text(tracking.ownRepoRoot) || null,
      // The box's $HOME (server-computed) so the "Last worked in …" line reads "~/projects/x".
      home: text(tracking.home) || null,
      headOid: text(checkout && checkout.oid) || null,
      // Mirrors the projection's own derivation for payloads that predate `git.state`: a fresh
      // snapshot is only "known" when its tracked state is — an unmeasured snapshot is unknown,
      // never a clean 0-file reading.
      state: declaredState || (fresh ? (known.state === 'known' ? 'known' : 'unknown') : (pending ? 'checking' : 'unknown')),
      errorCode,
      counts: {
        trackedDirtyPaths: dirty,
        staged: countOrNull(known.staged), unstaged: countOrNull(known.unstaged), conflicts: countOrNull(known.conflicts),
      },
      comparison,
      untracked: {
        state: matching && !refused ? text(git.untracked?.state) || 'unknown' : 'unknown',
        label: matching && !refused && git.untracked?.state === 'not-requested' ? 'not requested'
          : (matching && !refused ? text(git.untracked?.state) || 'unknown' : 'unknown'),
      },
      history,
    };
  }
  function trackingForSession(session) { return session?.meta?.workspaceTracking || null; }
  function displayedTrackingPayload(tracking) {
    const view = present(tracking);
    return {
      workspaceKey: text(tracking.workspaceKey), workspaceIncarnation: text(tracking.workspaceIncarnation),
      selection: { workspaceKey: text(view.selection.workspaceKey), workspaceIncarnation: text(view.selection.workspaceIncarnation), path: text(view.selection.path), evidence: text(view.selection.evidence), observedAt: text(view.selection.observedAt), lastActivityCheckout: view.selection.lastActivityCheckout || null },
      git: { workspaceKey: text(view.git.workspaceKey), workspaceIncarnation: text(view.git.workspaceIncarnation), freshness: view.freshness, state: text(view.git.state), errorCode: view.errorCode, checkoutProvenance: view.provenance, checkout: view.git.checkout || {}, tracked: view.git.tracked || {}, untracked: view.git.untracked || {}, integration: view.git.integration || {}, collectedAt: text(view.git.collectedAt) },
      history: view.history.map((entry) => ({ workspaceKey: text(entry.workspaceKey), workspaceIncarnation: text(entry.workspaceIncarnation), path: text(entry.path), evidence: text(entry.evidence), observedAt: text(entry.observedAt), actorRole: 'foreground' })),
    };
  }
  function branchBadgeHtml(tracking, icon, renderBranchBadge) {
    const view = present(tracking);
    if (typeof renderBranchBadge !== 'function') return '';
    const ref = view.branch.ref || view.branch.display || '';
    const rendered = renderBranchBadge(ref, icon);
    if (!rendered) return '';
    const path = text(view.selection.path);
    const detail = [view.branch.label, path, view.comparison.label].filter(Boolean).join('\n');
    const encoded = encodeURIComponent(JSON.stringify(displayedTrackingPayload(tracking)));
    const attrs = ` role="button" tabindex="0" data-workspace-key="${escapeHtml(tracking.workspaceKey)}" data-workspace-incarnation="${escapeHtml(tracking.workspaceIncarnation)}" data-workspace-tracking-state="${escapeHtml(view.branch.kind)}" data-workspace-tracking="${escapeHtml(encoded)}" onpointerdown="event.stopPropagation()" onmousedown="event.stopPropagation()" onclick="event.preventDefault();event.stopPropagation();SessionWorkspaceTracking.toggleDetails(this)" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();SessionWorkspaceTracking.toggleDetails(this)}"`;
    return rendered.replace('<span ', `<span${attrs} `).replace(/ title="([^"]*)" aria-label="[^"]*"/, (match, title) => ` title="${title}&#10;${escapeHtml(detail)}" aria-label="${title}&#10;${escapeHtml(detail)}"`);
  }
  // The ONE tab-chip DOM builder both tab render modes share. It renders through the same
  // presenter/chip renderer as the sidebar (so provenance, escaping, namespace shortening
  // full-ref data attributes and main/master hiding are identical everywhere), applies exactly
  // the tab chip's existing inline style, and returns null when no chip is eligible. No new
  // styling, no second visual design.
  function tabBranchNode(tracking, fallbackBranch, icon, renderBranchBadge) {
    const html = tracking
      ? branchBadgeHtml(tracking, icon, renderBranchBadge)
      : (typeof renderBranchBadge === 'function' ? renderBranchBadge(fallbackBranch, icon) : '');
    if (!html || typeof document === 'undefined') return null;
    const template = document.createElement('template');
    template.innerHTML = html;
    const node = template.content.firstElementChild;
    if (!node) return null;
    node.style.cssText = TAB_BRANCH_CHIP_STYLE;
    return node;
  }
  function detailRows(view) {
    const rows = [
      ['Latest workspace', view.selection.path || 'Last observed/configured context'],
      ['Checkout', view.branch.label],
      // The existing details panel is where provenance is stated in words, so a last observed
      // or configured checkout is never read as the current one. No new chrome.
      ['Checkout source', PROVENANCE_LABELS[view.provenance] || 'unavailable'],
      ['Last used', text(view.selection.observedAt) || 'last observed/configured'],
      ['Git snapshot', text(view.git.collectedAt) || 'not collected'],
      ['Snapshot freshness', view.freshness],
      ['Snapshot state', view.state],
      ['Evidence', text(view.selection.evidence) || 'last observed/configured'],
      ['Comparison', view.comparison.label],
      ['Comparison base', view.comparison.baseRef || 'unavailable'],
      ['Untracked', view.untracked.label],
    ];
    const activityCheckout = checkoutLabel(view.selection.lastActivityCheckout);
    const currentCheckout = checkoutLabel(view.git.checkout);
    if (activityCheckout && activityCheckout !== currentCheckout) rows.push(['Last activity checkout', activityCheckout]);
    // The landing-queue rows. Each is omitted when the payload carries nothing to show, so a
    // repo with no queue renders exactly the rows it always did.
    if (view.landing) {
      const job = landingJobLine(view.landing);
      if (job) rows.push(['Landing job', job]);
      const radar = landingRadarLine(view.landing.radar);
      if (radar) rows.push(['Radar', radar]);
    }
    return rows;
  }
  function checkoutLabel(checkout) {
    if (typeof checkout === 'string') return text(checkout);
    if (!checkout || typeof checkout !== 'object') return '';
    return text(checkout.branch || checkout.ref || checkout.oid);
  }
  function toggleDetails(button) {
    const old = button.parentElement?.querySelector?.(':scope > .workspace-tracking-details');
    if (old) { old.remove(); return; }
    let tracking = null;
    try { tracking = JSON.parse(decodeURIComponent(button.dataset.workspaceTracking || '')); }
    catch (error) { /* expected: chip attribute can be malformed by stale DOM or external mutation */ }
    if (!tracking) return;
    const view = present(tracking);
    const panel = document.createElement('div');
    panel.className = 'workspace-tracking-details';
    panel.tabIndex = -1;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Latest workspace details');
    for (const [name, value] of detailRows(view)) {
      const row = document.createElement('div'); const key = document.createElement('strong'); const val = document.createElement('span');
      key.textContent = name; val.textContent = value; row.append(key, val); panel.append(row);
    }
    for (const entry of view.history) { const row = document.createElement('div'); row.className = 'workspace-history'; row.textContent = `Recent: ${text(entry.path) || text(entry.workspaceKey)}`; panel.append(row); }
    panel.addEventListener('click', (event) => event.stopPropagation());
    panel.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); panel.remove(); button.focus(); } });
    button.parentElement.append(panel); panel.focus();
  }
  return { escapeHtml, sameWorkspace, present, detailRows, revisionSignature, tabBranchNode, trackingForSession, branchBadgeHtml, toggleDetails };
});
