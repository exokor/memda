function ctxValue(ctx, name) {
  const value = ctx && ctx[name];
  if (value == null) throw new Error(`Missing More context: ${name}`);
  return value;
}

// Identity of the current browse invocation. Back and every fresh Browse bump it, so a
// fetch that outlives its own browse (user went Back, or Back then Browse again) never
// draws over the root or over a newer browse.
let reviewBrowseToken = 0;
// The private lease the live browse was opened under. renderMore() only leaves the
// browse alone while this lease is still current; a lease change redraws the root.
let reviewBrowseLease = null;
// the LIVE browse's context and the machine it selected, so the hub's push
// (window.CTMMoreReview, below) can re-run exactly that browse -- and only that one. null means no
// browse is open; '' is this phone's own hub (the picker's default row).
let reviewBrowseCtx = null;
let reviewBrowseMachine = null;

// Drop the live browse's identity — Back, a retired lease, or a fresh browse. ONE place, so
// renderMore stays inside its function-size budget (tools/function-size-lint) and no caller can
// clear half of it.
function resetReviewBrowse() {
  reviewBrowseToken += 1;
  reviewBrowseLease = null;
  reviewBrowseCtx = null;
  reviewBrowseMachine = null;
}
// the hub's machine registry, read once per app load for the Review browse's Computer
// picker. app.js keeps its own copy in state.machines, but fills it only while the new-session sheet
// is open, so this reads the same GET /api/machines the Machines page does and falls back to that copy.
let reviewBrowseMachines = null;

async function openMoreReviewBrowse(ctx, originalLease, machine) {
  const $ = ctxValue(ctx, '$');
  const api = ctxValue(ctx, 'api');
  const esc = ctxValue(ctx, 'esc');
  const compactPath = ctxValue(ctx, 'compactPath');
  const openReview = ctxValue(ctx, 'openReview');
  const renderMore = ctxValue(ctx, 'renderMore');
  const state = ctxValue(ctx, 'state');
  const capturePrivateLease = ctxValue(ctx, 'capturePrivateLease');
  const isPrivateLeaseCurrent = ctxValue(ctx, 'isPrivateLeaseCurrent');
  const lease = arguments.length > 1 ? originalLease : capturePrivateLease();
  const container = $('more-content');
  if (!container || !lease || !isPrivateLeaseCurrent(lease) || state.activeTab !== 'more') return;
  // the phone has no global Computers filter (the desktop's is index.html's
  // currentActiveComputerFilter), so this browse carries its own compact Computer picker — '' is this
  // phone's hub (the default), a registry row is a box. A shell that has not loaded
  // public/js/review-target.js keeps the hub-only URL instead of throwing, and
  // tests/client-error-handling.test.js can run this function standalone.
  const ReviewTarget = globalThis.ReviewTarget || { url: (path) => path, machineChoices: () => [], unavailableText: () => '' };
  const selectedMachine = typeof machine === 'string' ? machine : '';
  // The browse is a subview of the More tab. While it is open, every background
  // renderMore() (refresh(), setTab's deferred loadPushState chain, boot refresh,
  // fallback loop) must leave #more-content alone — see the guard at the top of the
  // exported renderMore below. The flag + token also let a late fetch completion
  // detect that its browse is no longer live: no innerHTML write may land unless
  // this is still the live subview AND the same invocation.
  const token = ++reviewBrowseToken;
  reviewBrowseLease = lease;
  reviewBrowseCtx = ctx;
  reviewBrowseMachine = selectedMachine;
  state.moreSubview = 'review';
  const browseIsLive = () => state.moreSubview === 'review' && token === reviewBrowseToken;
  const backToRoot = () => {
    resetReviewBrowse();
    if (state.moreSubview === 'review') state.moreSubview = '';
    renderMore();
  };
  // a box's Review change now PUSHES — the hub sends this phone a
  // `data-changed` frame, which window.CTMMoreReview (below) turns back into THIS browse, for the
  // machine it shows. The machine LIST is still read once per app load, before this browse owns a
  // shell, and never again.
  if (!reviewBrowseMachines) {
    try {
      const payload = await api('/api/machines');
      if (Array.isArray(payload?.machines)) reviewBrowseMachines = payload.machines.filter((m) => m && m.instanceId);
    } catch {
      /* expected: an older hub (or a phone that has left its hub) has no machine registry — the picker
         then lists only "This phone's hub", and a box that IS listed but down still names itself. */
    }
  }
  if (!browseIsLive() || !isPrivateLeaseCurrent(lease) || state.activeTab !== 'more' || $('more-content') !== container) return;
  const machineRows = ReviewTarget.machineChoices(reviewBrowseMachines || (Array.isArray(state.machines) ? state.machines : []));
  const machineName = (id) => { const row = machineRows.filter((c) => c.id === id)[0]; return row ? row.name : (globalThis.CTMMachineLabel?.ANOTHER || 'another machine'); }; // an id with no row is "another machine", never the id
  const machinePickerHtml = () => machineRows.length === 0 ? '' : '<label class="more-review-computer"><span class="more-kicker">Computer</span><select id="more-review-computer" aria-label="Choose a computer to review">'
    + `<option value=""${selectedMachine ? '' : ' selected'}>This phone's hub</option>`
    + machineRows.map((c) => `<option value="${esc(c.id)}"${c.id === selectedMachine ? ' selected' : ''}${c.disabled ? ' disabled' : ''}>${esc(c.reason ? c.name + ' — ' + c.reason : c.name)}</option>`).join('')
    + '</select></label>';
  container.innerHTML = `<div class="more-shell">${machinePickerHtml()}<p class="more-section-copy">Loading...</p></div>`;
  const loadingShell = container.firstElementChild;
  const ownsLoadingView = () => !!loadingShell
    && browseIsLive()
    && isPrivateLeaseCurrent(lease)
    && state.activeTab === 'more'
    && $('more-content') === container
    && container.firstElementChild === loadingShell;
  if (!ownsLoadingView()) return;
  // The picker stays live while the box answers, so a box that hangs can be switched away from.
  const loadingMachine = $('more-review-computer');
  if (loadingMachine && ownsLoadingView()) loadingMachine.addEventListener('change', () => {
    if (ownsLoadingView()) openMoreReviewBrowse(ctx, lease, loadingMachine.value);
  });
  let projects = [];
  let docs = [];
  let topRoot = '';
  let loadError = null;
  try {
    const projRes = await api(ReviewTarget.url('/api/reviews/tracked-projects', selectedMachine));
    if (!ownsLoadingView()) return;
    projects = projRes?.projects || [];
    topRoot = projects[0] && (projects[0].path || projects[0].root || projects[0].project) || '';
    if (topRoot) {
      if (!ownsLoadingView()) return;
      const docRes = await api(ReviewTarget.url(`/api/reviews/documents?project=${encodeURIComponent(topRoot)}`, selectedMachine));
      if (!ownsLoadingView()) return;
      docs = docRes?.documents || [];
    }
  } catch (err) {
    // HANDLE: nothing is drawn here — the published shell below names the computer the request failed
    // for, so a box that did not answer is never an empty list.
    if (!ownsLoadingView()) return;
    loadError = err;
  }
  if (!ownsLoadingView()) return;
  const codeRows = Array.isArray(projects) ? projects.map((p) => {
    const proj = p?.path || p?.root || p?.project || (typeof p === 'string' ? p : '');
    const label = p?.name || compactPath(String(proj)) || proj;
    return `<button class="more-action-card" type="button" data-review-project="${esc(proj)}"><span><span class="session-title">${esc(label)}</span><span class="session-meta">Changed code</span></span><span class="row-action secondary">Review</span></button>`;
  }).join('') : '';
  const absRoot = topRoot ? topRoot.replace(/\/+$/, '') : '';
  const docRows = Array.isArray(docs) ? docs.map((d) => {
    const docRelPath = d?.path || d?.file || (typeof d === 'string' ? d : '');
    const absDocPath = (!absRoot || !docRelPath || docRelPath.startsWith('/')) ? docRelPath : absRoot + '/' + docRelPath;
    const docLabel = d?.name || compactPath(String(docRelPath)) || docRelPath;
    return `<button class="more-action-card" type="button" data-review-doc="${esc(absDocPath)}"><span><span class="session-title">${esc(docLabel)}</span><span class="session-meta">Document</span></span><span class="row-action secondary">Review</span></button>`;
  }).join('') : '';
  // A box that did not answer is named here (ONE copy, shared with the desktop hub:
  // ReviewTarget.unavailableText); the hub's own failure keeps the retry copy.
  const unavailable = loadError
    ? (selectedMachine
      ? esc(ReviewTarget.unavailableText(Number(loadError?.status) || 0, loadError?.payload?.code || loadError?.body?.code || '', machineName(selectedMachine)))
      : `Could not load review items: ${esc(loadError?.message || 'Unknown error')}`)
    : '';
  if (!browseIsLive()) return;
  container.innerHTML = `
    <div class="more-shell">
      ${machinePickerHtml()}
      <button class="more-action-card" type="button" id="more-review-back-btn">
        <span><span class="session-title">Back</span></span>
      </button>
      ${unavailable ? `<p class="more-section-copy" role="alert">${unavailable}</p>` : `${codeRows || '<p class="more-section-copy">No projects tracked for review.</p>'}${docRows}`}
    </div>
  `;
  const publishedShell = container.firstElementChild;
  const ownsPublishedView = (button) => !!publishedShell
    && browseIsLive()
    && isPrivateLeaseCurrent(lease)
    && state.activeTab === 'more'
    && $('more-content') === container
    && container.firstElementChild === publishedShell
    && (!button || (publishedShell.contains(button) && container.contains(button)));
  const backButton = $('more-review-back-btn');
  if (ownsPublishedView(backButton)) backButton.addEventListener('click', () => {
    if (ownsPublishedView(backButton)) backToRoot();
  });
  const machineSelect = $('more-review-computer');
  if (machineSelect && ownsPublishedView(machineSelect)) machineSelect.addEventListener('change', () => {
    if (ownsPublishedView(machineSelect)) openMoreReviewBrowse(ctx, lease, machineSelect.value);
  });
  container.querySelectorAll('[data-review-project]').forEach((btn) => {
    if (!ownsPublishedView(btn)) return;
    btn.addEventListener('click', () => {
      if (ownsPublishedView(btn)) openReview({ project: btn.dataset.reviewProject, base: '--vs-main', machine: selectedMachine });
    });
  });
  container.querySelectorAll('[data-review-doc]').forEach((btn) => {
    if (!ownsPublishedView(btn)) return;
    btn.addEventListener('click', () => {
      if (ownsPublishedView(btn)) openReview({ type: 'doc', project: btn.dataset.reviewDoc, machine: selectedMachine });
    });
  });
}

// the hub's Review push, as `window.CTMMoreReview`. The hub sends a box's
// registry change as `{type:'data-changed', resource:'review-projects', id:<machine>}` (app.js's
// data-changed branch delegates here); this re-runs the OPEN browse for that machine — and only for
// that machine, so a change on another box never redraws the list the owner is looking at. A phone
// with no browse open (or one whose lease has retired) ignores the push entirely.
function onReviewProjectsChanged(machine) {
  const ctx = reviewBrowseCtx;
  if (!ctx || reviewBrowseMachine === null) return;
  if (reviewBrowseMachine !== String(machine || '')) return; // '' is this phone's hub, matched literally
  const state = ctx.state;
  if (!state || state.moreSubview !== 'review') return;
  if (!ctxValue(ctx, 'isPrivateLeaseCurrent')(reviewBrowseLease)) return;
  // REPORT: the caller is app.js's SYNC ws dispatcher (its try/catch cannot see a promise), so a
  // rejected re-run is reported here instead of escaping as an unhandled rejection.
  return openMoreReviewBrowse(ctx, reviewBrowseLease, reviewBrowseMachine)
    .catch((error) => console.error('[more] review push redraw failed:', error));
}
if (typeof window !== 'undefined') window.CTMMoreReview = { onReviewProjectsChanged };

// the phone's own words come from the
// SAME policy module the desktop uses. This renders the muted "not ready" line beside the More card's
// Restart control when the read-only restart_gate refuses, so the phone never offers a plain Restart
// the door would reject — and the control itself stays, with the confirmed override.
function restartGateInfo(ctx) {
  const policy = typeof globalThis !== 'undefined' ? globalThis.RestartBannerPolicy : null;
  const gate = ctxValue(ctx, 'state').restartGate;
  if (!policy || typeof policy.describeRestartGate !== 'function') return null;
  return policy.describeRestartGate(gate, (iso) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : String(iso == null ? '' : iso);
  });
}

// the restart_id we have already fetched a fresh gate for. Set only after a
// SUCCESSFUL read, so one render pass does not re-fetch in a loop; cleared on a reconnect so the
// post-restart gate is read at least once.
let _phoneRestartGateFetchId = null;

// Fetch the gate once per render pass (30 s TTL, matching), then re-render so the wait line and
// button label follow the live answer. Fire-and-forget: a failed read leaves the plain control.
function ensureRestartGate(ctx) {
  const state = ctxValue(ctx, 'state');
  const now = Date.now();
  // while a restart is pending, the cached gate is the OLD process's — never trust it, and
  // ask for THIS press's receipt with its restart_id (only /api/services/status accepts the filter).
  const pendingId = state.restart && state.restart.status === 'restarting'
    ? String(state.restart.restartId || '') : '';
  const needFresh = !!pendingId && pendingId !== _phoneRestartGateFetchId;
  if (!needFresh && state.restartGate && (now - Number(state.restartGate.at || 0)) < 30000) return;
  if (state.restartGatePending) return;
  state.restartGatePending = true;
  const api = ctxValue(ctx, 'api');
  // the endpoint answers 409 whenever the gate refuses, and the read-only `restart_gate` fact
  // rides THAT body — so a refusal is still a READ, taken from the rejection's parsed payload.
  // Only a request that carries no gate at all (a real network failure) leaves the plain control.
  const path = pendingId ? `/api/services/status?restart_id=${encodeURIComponent(pendingId)}` : '/api/instance/update-gate';
  const readGate = (body) => {
    const gate = body && body.restart_gate;
    if (gate) {
      state.restartGate = Object.assign({}, gate, { at: Date.now() });
      if (pendingId) _phoneRestartGateFetchId = pendingId;
    }
    state.restartGatePending = false;
    if (gate && pendingId) {
      // Resolve the phone's last restart against THIS fresh gate; a success is toasted here (app.js owns
      // the toast for its own reconnect path, but this late fetch is ours).
      const resolved = resolvePhoneRestartState(state, state.restartGate, false);
      const toast = ctxValue(ctx, 'toast');
      if (resolved && resolved.announce && typeof toast === 'function') toast(resolved.announce);
    }
    if (gate) ctxValue(ctx, 'renderMore')();
  };
  Promise.resolve()
    .then(() => api(path))
    .then(readGate)
    .catch((err) => readGate(err && err.body));
}

// the button label.
// "Checking…" while only probing (it said "Restarting" — a lie); otherwise plainly "Restart". A refusing
// gate no longer renames the control — its blockers ride the warning line beside it (renderRestartNotice)
// and the press sends ONE plain request the server decides on. The confirmed override is only reached
// from a held 409's own notice ("Restart anyway"), never from the pre-press gate.
function restartButtonLabel(restart) {
  if (restart.status === 'checking') return 'Checking…';
  if (restart.status === 'restarting') return 'Restarting';
  return 'Restart';
}

function renderRestartNotice(ctx, restart, hasAdmin, gateInfo) {
  const esc = ctxValue(ctx, 'esc');
  // every restart notice carries the shared-store ×, keyed on its status + outcome
  // code. Returns the × markup, '' with no store, or null when this exact notice was dismissed.
  const dismissFor = (dismissKey) => {
    const gn = typeof globalThis !== 'undefined' ? globalThis : null;
    const store = gn && gn.CtmNoticeDismiss;
    if (store && typeof store.isDismissed === 'function' && store.isDismissed('restart', dismissKey)) return null;
    const chrome = gn && gn.CTMSessionChrome;
    return chrome && typeof chrome.noticeDismissHtml === 'function'
      ? chrome.noticeDismissHtml({ id: 'restart', key: dismissKey, label: 'Restart', esc })
      : '';
  };
  const gateLine = gateInfo && gateInfo.line
    ? `<div class="restart-notice wait restart-gate-wait" role="status"><span>${esc(gateInfo.line)}</span></div>`
    : '';
  if (!hasAdmin) {
    const d = dismissFor('owner-action');
    if (d === null) return gateLine;
    return `
      <div class="restart-notice" role="status">
        <span class="restart-notice-title">Owner action</span>
        <span>Pair this phone with Admin scope before restarting CTM remotely.</span>
        ${d}
      </div>
    `;
  }
  if (restart?.status === 'blocked') {
    const blockers = Array.isArray(restart.blockingSessions) ? restart.blockingSessions : [];
    const restorable = Number(restart.restorableSessions || 0);
    // the sentence is the POLICY's row ("<N> sessions would be interrupted: <labels>."),
    // the same one the desktop banner shows. The phone then lists the named blockers and their
    // `why_text` under it, so the policy sentence and the detail never disagree.
    const outcome = restart.outcome || null;
    const title = (outcome && outcome.title) || 'Restart not run';
    const detail = (outcome && outcome.body) || 'Sessions whose host survives the restart are not listed.';
    // one line per blocker naming WHAT would really be interrupted and WHY, from the
    // server-built `why_text` (falling back to `status` for a server that predates it). Sessions whose
    // host survives the restart are not blockers at all.
    const blockerLines = blockers
      .map((item) => ({
        label: String(item?.label || item?.id || '').trim(),
        why: String(item?.why_text || item?.status || 'would be interrupted').trim(),
      }))
      .filter((item) => item.label)
      .slice(0, 3);
    const blockerText = blockerLines.length
      ? blockerLines.map((item) => `<span>${esc(item.label)} — ${esc(item.why)}</span>`).join('')
        + (blockers.length > blockerLines.length ? '<span>...</span>' : '')
      : '';
    const restorableText = restorable > 0
      ? `<span>${restorable} idle/review ${restorable === 1 ? 'session can' : 'sessions can'} reconnect after restart.</span>`
      : '';
    const d = dismissFor('blocked|' + String((outcome && outcome.code) || 'blocked'));
    if (d === null) return gateLine;
    return `
      <div class="restart-notice blocked" role="alert">
        <span class="restart-notice-title">${esc(title)}</span>
        <span>${esc(detail)}</span>
        ${blockerText}
        ${restorableText}
        <button id="restart-force-btn" class="row-action warn" type="button">Force restart</button>
        ${d}
      </div>
    `;
  }
  if (restart && restart.outcome) {
    // the policy's exact words for (backup — NOT "sessions still active"),
    // an unknown code, "status unknown", a receipt verdict, and the partial result.
    const anyway = (restart.outcome.actions || []).find((a) => a && a.id === 'anyway');
    const d = dismissFor('outcome|' + String(restart.outcome.code || restart.outcome.title || ''));
    if (d === null) return gateLine;
    return gateLine + `
      <div class="restart-notice error" role="alert">
        <span class="restart-notice-title">${esc(restart.outcome.title)}</span>
        <span>${esc(restart.outcome.body)}</span>
        ${anyway ? '<button id="restart-anyway-btn" class="row-action warn" type="button">Restart anyway</button>' : ''}
        ${d}
      </div>
    `;
  }
  if (restart?.status === 'error' && restart.message) {
    const d = dismissFor('error|' + String(restart.message));
    if (d === null) return gateLine;
    return gateLine + `
      <div class="restart-notice error" role="alert">
        <span class="restart-notice-title">Restart failed</span>
        <span>${esc(restart.message)}</span>
        ${d}
      </div>
    `;
  }
  if (restart?.status === 'restarting') {
    const d = dismissFor('restarting|' + String(restart.message || ''));
    if (d === null) return gateLine;
    return `
      <div class="restart-notice success" role="status">
        <span class="restart-notice-title">Restarting</span>
        <span>${esc(restart.message || 'CTM accepted the restart command.')}</span>
        ${d}
      </div>
    `;
  }
  return gateLine;
}

function requestCtmRestart(ctx, force = false, abandonBackup = false, overrideInhibitors = null) {
  const state = ctxValue(ctx, 'state');
  const toast = ctxValue(ctx, 'toast');
  const renderMore = ctxValue(ctx, 'renderMore');
  const auth = state.auth || {};
  if (!(auth.scopes || []).includes('admin')) {
    toast('Admin phone scope is required to restart CTM.');
    state.restart = {
      status: 'error',
      activeSessions: 0,
      message: 'Admin phone scope is required. Update the QR scope on your computer.',
    };
    renderMore();
    return;
  }
  restartCtm(ctx, force, abandonBackup, overrideInhibitors);
}

// the confirmed override the gate's wait line (or a held 409)
// offers ("Restart anyway…"). A NO sends nothing; a YES sends the ONE waiver that refusal named —
// `abandon_backup=true` or `override_inhibitors=<ids>`. The held outcome is read FIRST, so
// a 409 that raced the gate is still actionable (exactly like the desktop banner's restartCtmAnyway).
function requestRestartAnyway(ctx) {
  const restart = ctxValue(ctx, 'state').restart;
  const held = restart && restart.outcome;
  const heldAction = held ? (held.actions || []).find((a) => a && a.id === 'anyway') : null;
  const info = restartGateInfo(ctx);
  const action = heldAction || (info && info.action) || null;
  if (!action) return;
  if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(action.confirm || 'Restart CTM anyway?')) return;
  const query = action.query || '';
  if (query === 'abandon_backup=true') return requestCtmRestart(ctx, false, true);
  if (query.indexOf('override_inhibitors=') === 0) return requestCtmRestart(ctx, false, false, query);
  // The NON-BLOCKING relay-last-link warning's ONE acknowledgement rides the same request, named by
  // the warning itself (`ack_warnings=<codes>`) — never re-sent blindly, never a `force`.
  if (query.indexOf('ack_warnings=') === 0) return requestCtmRestart(ctx, false, false, query);
  return requestCtmRestart(ctx, false);
}

// the phone's
// half of the pending "restart when idle" intent. It draws the SAME policy row the desktop banner draws
// and shares the ONE localStorage dismissal key (same origin, so a dismissal sticks across
// shells). The policy is clock-free and storage-free; this shell passes the formatters and reads storage.
const PHONE_RESTART_INTENT_DEADLINE_MS = 7200000;

function phoneRestartIntentInfo(ctx) {
  const policy = typeof globalThis !== 'undefined' ? globalThis.RestartBannerPolicy : null;
  if (!policy || typeof policy.describeRestartIntent !== 'function') return null;
  const state = ctx && ctx.state;
  const gate = state && state.restartGate;
  const intent = (gate && gate.intent) || (state && state.restart && state.restart.intent) || null;
  let dismissed = '';
  try { dismissed = localStorage.getItem((policy.RESTART_INTENT_DISMISS_LS) || 'ctm.restartIntentDismissed') || ''; } catch {
    /* expected: private mode / quota — a missing record just means the intent line shows */
  }
  return policy.describeRestartIntent(intent, {
    dismissedIntentId: dismissed,
    formatDuration: (it) => {
      const from = Date.parse((it && it.created_at) || '');
      const to = Date.parse((it && it.deadline_at) || '');
      const ms = Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, to - from) : 0;
      const minutes = Math.round(ms / 60000);
      if (minutes <= 0) return '';
      if (minutes < 60) return `${minutes} min`;
      return `${Math.round((minutes / 60) * 10) / 10} h`;
    },
    formatDeadline: (iso) => {
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : String(iso == null ? '' : iso);
    },
  });
}

// The pending line's HTML, or '' when there is no actionable intent. Buttons carry stable ids the one
// wiring pass below attaches to; the WORDS are the policy row's (`info.text`), never a literal here.
function phoneIntentNotice(ctx) {
  const info = phoneRestartIntentInfo(ctx);
  if (!info) return '';
  const esc = ctx && typeof ctx.esc === 'function' ? ctx.esc : (value) => String(value == null ? '' : value);
  const buttons = (info.actions || []).map((action) => {
    const id = action && action.id;
    if (id === 'cancel') return '<button id="restart-intent-cancel-btn" class="row-action" type="button">Cancel</button>';
    if (id === 'restart-now') return '<button id="restart-intent-now-btn" class="row-action warn" type="button">Restart now</button>';
    if (id === 'dismiss') return '<button id="restart-intent-dismiss-btn" class="row-action secondary" type="button">Dismiss</button>';
    return '';
  }).join('');
  return `
      <div class="restart-notice wait restart-intent-wait" role="status">
        <span>${esc(info.text)}</span>
        ${buttons}
      </div>
    `;
}

// schedule the intent from the phone. One POST, CTM-only scope (the phone restarts CTM, not
// the pair), and NEVER a force. Mirrors the desktop's `restartWhenIdle` request exactly.
function requestPhoneWhenIdleRestart(ctx) {
  const state = ctxValue(ctx, 'state');
  const toast = ctxValue(ctx, 'toast');
  const api = ctxValue(ctx, 'api');
  const renderMore = ctxValue(ctx, 'renderMore');
  if (!((state.auth || {}).scopes || []).includes('admin')) {
    toast('Admin phone scope is required to schedule a CTM restart.');
    return;
  }
  return Promise.resolve()
    .then(() => api('/api/restart/intent', {
      method: 'POST',
      body: { scope: 'ctm', deadline_ms: PHONE_RESTART_INTENT_DEADLINE_MS },
      headers: { 'X-CTM-Restart-Requester': 'ctm-mobile-pwa pid=0 tty=no-tty' },
    }))
    .then((data) => {
      if (data && data.intent && state.restartGate) state.restartGate.intent = data.intent;
      _phoneRestartGateFetchId = null; // the next gate read redraws the pending line from the server
      renderMore();
      return data;
    })
    .catch((err) => {
      /* expected: a failed schedule leaves the control -- the toast names it, nothing restarts */
      toast(`Could not schedule the restart: ${(err && err.message) || 'unknown error'}`);
      return null;
    });
}

// the pending line's Cancel on the phone — DELETE the intent and redraw.
function cancelPhoneRestartIntent(ctx) {
  const state = ctxValue(ctx, 'state');
  const api = ctxValue(ctx, 'api');
  const renderMore = ctxValue(ctx, 'renderMore');
  return Promise.resolve()
    .then(() => api('/api/restart/intent', { method: 'DELETE' }))
    .then((data) => {
      if (state.restartGate) state.restartGate.intent = null;
      renderMore();
      return data;
    })
    .catch(() => {
      /* expected: a failed cancel leaves the line up so the owner can retry */
      return null;
    });
}

// the pending line's "Restart now" — the EXISTING CTM restart path, nothing bespoke, after
// cancelling the intent so no stale intent survives the restart. Never a force.
function requestPhoneRestartIntentNow(ctx) {
  return cancelPhoneRestartIntent(ctx).then(() => requestCtmRestart(ctx, false));
}

// the expired line's Dismiss on the phone — remember THIS intent id under the
// ONE shared key so it stays hidden until a DIFFERENT id appears.
function dismissPhoneRestartIntent(ctx) {
  const state = ctxValue(ctx, 'state');
  const gate = state && state.restartGate;
  const intent = (gate && gate.intent) || (state && state.restart && state.restart.intent) || null;
  const id = intent && intent.id != null ? String(intent.id) : '';
  try {
    const policy = typeof globalThis !== 'undefined' ? globalThis.RestartBannerPolicy : null;
    localStorage.setItem((policy && policy.RESTART_INTENT_DISMISS_LS) || 'ctm.restartIntentDismissed', id);
  } catch {
    /* expected: private mode — an unwritable record still hides the line for this page's life */
  }
  ctxValue(ctx, 'renderMore')();
}

function describePhoneOutcome(status, body, error) {
  const policy = typeof globalThis !== 'undefined' ? globalThis.RestartBannerPolicy : null;
  if (!policy || typeof policy.describeRestartOutcome !== 'function') return null;
  // the refusal's own `expires_at` / backup `deadline_at` must read as a LOCAL
  // time on the phone too — the same formatter the desktop banner (restart-banner.js:169) and the phone's
  // gate line (restartGateInfo below) use. Without it the policy's `fmtDefault` prints the raw ISO
  // ("until <ISO>"), which no other restart surface shows.
  return policy.describeRestartOutcome({ service: 'ctm', status, body, error }, (iso) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : String(iso == null ? '' : iso);
  });
}

async function restartCtm(ctx, force = false, abandonBackup = false, overrideInhibitors = null) {
  const api = ctxValue(ctx, 'api');
  const state = ctxValue(ctx, 'state');
  const setConnection = ctxValue(ctx, 'setConnection');
  const toast = ctxValue(ctx, 'toast');
  const renderMore = ctxValue(ctx, 'renderMore');
  // the owner 200 body's `interrupts` names what the accepted restart really
  // interrupted — rendered ONCE in the pending notice text, never a gate (the same rule the desktop
  // banner's restart-banner.js#restartInterruptedText uses). Capped at 3 names with "+N more". Nested
  // here (not module scope) because the tests compile this function out of the live source.
  function restartInterruptedText(interrupts) {
    if (!interrupts || typeof interrupts !== 'object') return '';
    const names = [];
    for (const s of Array.isArray(interrupts.sessions) ? interrupts.sessions : []) {
      if (s) names.push(String(s.why_text || s.label || s.id || 'a session').trim());
    }
    for (const i of Array.isArray(interrupts.inhibitors) ? interrupts.inhibitors : []) {
      if (i) names.push(String(i.reason || i.id || 'declared work').trim());
    }
    if (interrupts.backup) names.push(String(interrupts.backup.label || 'the daily backup').trim());
    const shown = names.filter(Boolean).slice(0, 3);
    if (names.length > 3) shown.push(`+${names.length - 3} more`);
    return shown.join(', ');
  }
  state.restart = {
    status: force ? 'restarting' : 'checking',
    activeSessions: state.restart?.activeSessions || 0,
    message: force ? 'Force restart command is being sent.' : '',
  };
  renderMore();
  try {
    // guardApiRestart now 409s an unattributed restart.
    // api() (public/m/app.js) sends only content-type on this call, so it needs
    // its own identity header here -- same-origin fetch can set a custom header
    // without a CORS preflight complication.
    const params = [];
    if (force) params.push('force=true');
    if (abandonBackup) params.push('abandon_backup=true');
    if (overrideInhibitors) params.push(overrideInhibitors);
    const data = await api(`/api/restart/ctm${params.length ? `?${params.join('&')}` : ''}`, {
      method: 'POST',
      body: {},
      headers: { 'X-CTM-Restart-Requester': 'ctm-mobile-pwa pid=0 tty=no-tty' },
    });
    // remember THIS process's identity at the 200 — the pre-press gate's boot
    // (null while unknown) and this press's restart_id — so the phone can prove a later gate comes from
    // a NEW process and a receipt belongs to THIS press, never the pre-press `state.restartGate`.
    const preBoot = state.restartGate && state.restartGate.boot ? state.restartGate.boot : null;
    // an accepted restart that interrupted work records it in the pending text, once.
    const interrupted = restartInterruptedText(data?.interrupts);
    const accepted = data?.message || 'CTM server restarting.';
    state.restart = {
      status: 'restarting',
      activeSessions: 0,
      message: interrupted ? `${accepted} — interrupted: ${interrupted}` : accepted,
      restartId: String(data?.restart_id || data?.restartId || ''),
      bootIdAtPress: (preBoot && preBoot.boot_id) || null,
      buildAtPress: (preBoot && preBoot.build) || null,
      awaitingFresh: false,
    };
    renderMore();
    setConnection('stale', force ? 'Force restart sent' : 'Restarting');
    holdPhoneRestartWait(ctx); // a 200 starts the bounded reconnect wait; if the socket never returns the notice says so.
  } catch (err) {
    // C1: restart_requester_required is NOT the session guard -- it means this click had no
    // attributable identity. It takes the POLICY's sentence (the same words the desktop banner
    // shows), never the server's raw `hint` — the phone is not a second source of restart words.
    // (Unreachable through this UI, which always sends a requester, but it must not diverge.)
    if (err.status === 409 && err.payload?.error === 'restart_requester_required') {
      state.restart = { status: 'outcome', activeSessions: 0, outcome: describePhoneOutcome(err.status, err.payload) };
      renderMore();
      return;
    }
    if (err.status === 409 && err.payload?.error !== undefined && !String(err.payload.error).startsWith('Blocked:')) {
      // ANY other named refusal (backup_in_progress, and every future one) takes the
      // policy's exact words — never the generic "sessions still active / Force restart" copy, which
      // misreports the cause and offers a waiver that cannot clear it.
      state.restart = { status: 'outcome', activeSessions: 0, outcome: describePhoneOutcome(err.status, err.payload) };
      renderMore();
      return;
    }
    if (err.status === 409) {
      // sentence is the POLICY's `ctm:sessions` row ("<N> sessions would be
      // interrupted: <labels>.") — the same one the desktop renders. The phone keeps the named
      // blockers and their `why_text` under it (and the Force-restart control); only the sentence moves.
      const blockedBody = String(err.payload?.error || '').startsWith('Blocked:');
      state.restart = {
        status: 'blocked',
        activeSessions: Number(err.payload?.active_sessions || 0),
        blockingSessions: Array.isArray(err.payload?.blocking_sessions) ? err.payload.blocking_sessions : [],
        restorableSessions: Number(err.payload?.restorable_sessions || 0),
        totalSessions: Number(err.payload?.total_sessions || 0),
        outcome: blockedBody ? describePhoneOutcome(err.status, err.payload) : null,
        // the non-owner fallback's "Force restart" retry keeps what THIS press had
        // already waived, so force=true can never silently drop a confirmed abandon_backup /
        // override_inhibitors waiver (the same rule as the desktop's _restartCtm retry).
        abandonBackup,
        overrideInhibitors,
        message: err.payload?.error || err.message || 'Restart blocked by active sessions.',
      };
      renderMore();
      toast(state.restart.outcome ? `${state.restart.outcome.title}: ${state.restart.outcome.body}` : 'Restart blocked by active sessions.');
      return;
    }
    // a transport failure (no `err.status`) is "status unknown", never the raw
    // "Failed to fetch"; a 5xx is the policy's internal-error row. Either way it is HELD, not toasted away.
    state.restart = {
      status: 'outcome',
      activeSessions: 0,
      outcome: describePhoneOutcome(err.status, err.payload, err.status ? undefined : err),
    };
    renderMore();
  }
}

// the phone's bounded reconnect wait. Same 90 s number as the desktop, read from
// the one policy module. If the notice is still the "restarting" one when it fires, the phone says the
// restart did not come back instead of showing "Restarting" forever.
let _phoneRestartWaitTimer = null;
function holdPhoneRestartWait(ctx) {
  const policy = typeof globalThis !== 'undefined' ? globalThis.RestartBannerPolicy : null;
  const ms = (policy && policy.RESTART_RECONNECT_DEADLINE_MS) || 90000;
  clearTimeout(_phoneRestartWaitTimer);
  _phoneRestartWaitTimer = setTimeout(() => {
    _phoneRestartWaitTimer = null;
    const state = ctxValue(ctx, 'state');
    if (!state || state.restart?.status !== 'restarting') return;
    const press = state.restart;
    const liveBoot = state.restartGate && state.restartGate.boot ? state.restartGate.boot : null;
    state.restart = {
      status: 'outcome',
      activeSessions: 0,
      // ((iv)): the policy says "did not happen" only for a proven-unchanged boot (a changed
      // boot delegates to the after-reconnect resolution); the live build is the gate's `boot.build`.
      outcome: policy && policy.describeRestartOutcome
        ? policy.describeRestartOutcome({ service: 'ctm', phase: 'no_reconnect', boot: liveBoot || undefined, press })
        : null,
    };
    ctxValue(ctx, 'renderMore')();
  }, ms);
}

// The success dismissal is remembered PER BOOT under ONE localStorage key,
// shared with the desktop (same origin). The key NAME rides the policy module (the one source of the
// restart words/constants for both shells); the phone owns the storage. Both reads/writes are wrapped
// for private mode (silent-catch lint: see the `/* expected: */` disposition on each).
function phoneRestartOutcomeDismissStoreKey() {
  const policy = typeof globalThis !== 'undefined' ? globalThis.RestartBannerPolicy : null;
  return (policy && policy.RESTART_OUTCOME_DISMISS_LS) || 'ctm.restartOutcomeDismissed';
}

function readPhoneRestartOutcomeDismissed() {
  try { return localStorage.getItem(phoneRestartOutcomeDismissStoreKey()) || ''; } catch {
    /* expected: private mode / quota — a missing record just means the announcement shows */
  }
  return '';
}

function writePhoneRestartOutcomeDismissed(key) {
  if (!key) return;
  try { localStorage.setItem(phoneRestartOutcomeDismissStoreKey(), String(key)); } catch {
    /* expected: private mode — an unwritable record still let this page announce the boot once */
  }
}

// after the socket comes back, resolve the phone's last restart against the gate's
// newest receipt, so "Restarting" ends in a named verdict. Never silent.
// A SUCCESSFUL restart is a notification, not a warning — it does NOT become
// a persistent More-card notice. Instead the phone announces it once through its own toast and returns
// to the idle state; the boot is recorded so a reload never repeats it. The caller (app.js, which owns
// the toast) gets `{ announce: text }` to show; every other outcome keeps the existing notice, and the
// resolved outcome object is returned as it always was.
function resolvePhoneRestartState(state, gate, fromReconnect = false) {
  if (!state || !state.restart || state.restart.status !== 'restarting') return null;
  const policy = typeof globalThis !== 'undefined' ? globalThis.RestartBannerPolicy : null;
  if (!policy || typeof policy.describeRestartOutcome !== 'function') return null;
  const press = state.restart;
  const boot = gate && gate.boot && typeof gate.boot === 'object' ? gate.boot : null;
  const bootId = boot && boot.boot_id ? String(boot.boot_id) : '';
  // NEVER resolve against the pre-press gate. Until the gate comes from a NEW
  // process (its boot_id differs from the one recorded at press time), keep waiting — return a truthy
  // "pending" marker so app.js does not clear the notice, and let the next ensureRestartGate fetch (with
  // this press's restart_id) resolve it. A gate with no boot identity cannot prove freshness.
  // A press made while the gate was unknown (bootIdAtPress null) proves freshness only via a reconnect.
  const fresh = press.awaitingFresh === true
    || !!(bootId && press.bootIdAtPress && bootId !== String(press.bootIdAtPress));
  if (!fresh) {
    // A direct call from the socket's reconnect path marks the press "awaiting a fresh gate" and clears
    // the "already fetched" mark, so the NEXT render pass reads one gate (with this press's restart_id)
    // and that read resolves it. A call from inside readGate does not.
    if (fromReconnect) {
      press.awaitingFresh = true;
      _phoneRestartGateFetchId = null;
    }
    return { pending: true };
  }
  clearTimeout(_phoneRestartWaitTimer);
  _phoneRestartWaitTimer = null;
  const outcome = policy.describeRestartOutcome({
    service: 'ctm',
    phase: 'after_reconnect',
    receipt: gate && gate.last_restart ? gate.last_restart : undefined,
    boot: boot || undefined,
    press,
  });
  if (outcome && outcome.tone === 'success') {
    state.restart = { status: 'idle', activeSessions: 0, message: '' };
    if (policy.restartOutcomeDismissed(outcome, readPhoneRestartOutcomeDismissed())) return null;
    writePhoneRestartOutcomeDismissed(outcome.dismissKey);
    return { announce: outcome.body ? `${outcome.title}: ${outcome.body}` : outcome.title };
  }
  state.restart = { status: 'outcome', activeSessions: 0, outcome };
  return outcome;
}
// app.js owns the socket and calls this on the hello that follows a restart; it cannot import
// more.js (only renderMore is exported), so the one hook is published here beside CTMMoreReview. The
// hook returns what resolvePhoneRestartState returned — the resolved outcome (truthy, keeps the
// notice), `{ announce }` (a success to be toasted by app.js), or null (nothing to show).
if (typeof window !== 'undefined') {
  window.CTMPhoneRestart = { resolve: (state) => resolvePhoneRestartState(state, state && state.restartGate, true) };
}

// the bounded local recovery trace, shown under the existing Transport
// details card. Every value is written as DOM text — never interpolated into HTML — because these
// records are diagnostics and a hand-edited or inherited store must not be able to inject markup.
// The trace itself bounds what can appear: 32 records, 24 h, allowlisted fields, sanitized codes.
function renderAuthRecoveryTrace(ctx) {
  const section = document.getElementById('more-auth-trace');
  const body = document.getElementById('more-auth-trace-body');
  if (!section || !body) return;
  const trace = typeof ctx?.authRecoveryTrace === 'function' ? ctx.authRecoveryTrace() : null;
  const records = trace && typeof trace.read === 'function' ? trace.read() : [];
  const rows = [];
  for (const record of records.slice().reverse()) {
    const at = Number(record.at) || 0;
    rows.push([
      at ? new Date(at).toISOString() : '',
      String(record.event || ''),
      record.phase ? `phase=${record.phase}` : '',
      record.status ? `status=${record.status}` : '',
      record.wsCode ? `ws=${record.wsCode}` : '',
      record.code ? `code=${record.code}` : '',
      record.authenticated ? 'authenticated' : '',
      record.source ? `source=${record.source}` : '',
      record.lastKnownInstanceId ? `instance=${record.lastKnownInstanceId}` : '',
      record.assetVersion ? `asset=${record.assetVersion}` : '',
      record.generation ? `gen=${record.generation}` : '',
    ].filter(Boolean).join(' · '));
  }
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'more-section-copy';
    empty.textContent = 'No recovery events recorded in this tab yet.';
    body.replaceChildren(empty);
    return;
  }
  const list = document.createElement('ul');
  list.className = 'more-trace-list';
  for (const row of rows) {
    const item = document.createElement('li');
    item.textContent = row;
    list.append(item);
  }
  body.replaceChildren(list);
}

// ── Pool settings
// The phone renders the SAME pool configuration as the desktop Defaults page, through the SAME shared
// module (public/js/pool-config-shared.js), so the pool value, per-machine state and failure code are
// the same bytes on both. GET /api/pool/config is read once; PUT /api/pool/config/<key>/override
// { value } sets THIS machine's own override and DELETE clears it (the key holds dots → URL-encoded).
//
// A MEMBER row's action targets that machine through the phone's existing `?machine=<id>` leg (the
// one public/m/machines.js uses for every proxied write): lib/remote-machine-proxy.js lists the
// override pair in PROXIED_ROUTES, so the hub forwards the write to that member. A self row is sent
// plain. The state is keyed to the principal it was read under, so a principal/lease change cannot
// leave another account's snapshot on screen (public/m/app.js resets state.push/state.phoneHealth on
// that boundary; this file owns its own).
// the read/write-choice/wire glue
// that used to live here is now ONE controller shared with the desktop Defaults panel and the Machines
// page (public/js/pool-config-controller.js). The card below keeps only its own markup; the controller
// owns the fetch, the override write, the `?machine=` scoping and the delegated listener, and it drops
// its snapshot at a principal/lease change so another account's state can never stay on screen.
let poolController = null;
let poolControllerIdentity = null;

function poolShared() {
  const shared = typeof window !== 'undefined' ? window.PoolConfigShared : null;
  return shared && typeof shared.poolConfigRows === 'function' ? shared : null;
}

// The identity the snapshot was read under, or null when the app exposes no identity helper.
function poolIdentity(ctx) {
  try {
    const capture = ctxValue(ctx, 'capturePrincipalIdentity');
    if (typeof capture !== 'function') return null;
    return capture() || null;
  } catch {
    return null; /* expected: an app build without the helper simply never invalidates on identity */
  }
}

// The ONE controller for this page, rebuilt at a principal/lease change (so another account's snapshot
// and write scope never survive the boundary). Returns null when the module is absent — the card then
// renders its "unavailable" line rather than throwing.
function poolControllerFor(ctx) {
  if (typeof createPoolConfigController !== 'function') return null;
  const identity = poolIdentity(ctx);
  const same = ctxValue(ctx, 'samePrincipalIdentity');
  if (poolController && typeof same === 'function' && !same(poolControllerIdentity, identity)) {
    poolController = null;
    poolControllerIdentity = null;
  }
  if (!poolController) {
    poolControllerIdentity = identity;
    poolController = createPoolConfigController({
      fetchJson: ctxValue(ctx, 'api'),
      esc: ctxValue(ctx, 'esc'),
      toast: ctxValue(ctx, 'toast'),
      onReload: () => { if (ctxValue(ctx, 'state').activeTab === 'more') ctxValue(ctx, 'renderMore')(); },
    });
  }
  return poolController;
}

function renderPoolSection(ctx) {
  const shared = poolShared();
  if (!shared) return '';
  const esc = ctxValue(ctx, 'esc');
  const open = `<section class="more-section-card" aria-labelledby="more-pool-title" style="min-width:0;overflow-wrap:anywhere;">` +
    `<div class="more-section-head"><span><span class="more-kicker">Shared</span>` +
    `<h3 id="more-pool-title">Pool settings</h3></span></div>` +
    `<p class="more-section-copy">The value every machine runs unless it keeps its own.</p>`;
  const close = `</section>`;
  const controller = poolControllerFor(ctx);
  if (!controller) return open + `<div class="more-section-copy">Pool settings are unavailable.</div>` + close;
  // EM fix: a NON-PARTICIPANT instance answers 409 { code: 'pool_dev_instance' } on purpose, so
  // the card is one plain sentence — no subtitle promising a control that is absent.
  if (controller.notApplicable()) {
    return `<section class="more-section-card" aria-labelledby="more-pool-title" style="min-width:0;overflow-wrap:anywhere;">` +
      `<div class="more-section-head"><span><span class="more-kicker">Shared</span>` +
      `<h3 id="more-pool-title">Pool settings</h3></span></div>` +
      `<div class="more-section-copy">${esc(controller.error())}</div>` + close;
  }
  if (!controller.state.loaded) {
    if (!controller.state.loading) {
      const done = controller.load(false);
      if (done && typeof done.then === 'function') done.then(() => { if (ctxValue(ctx, 'state').activeTab === 'more') ctxValue(ctx, 'renderMore')(); }, () => {});
    }
    return open + `<div class="more-section-copy">Loading pool settings...</div>` + close;
  }
  const rows = controller.rows();
  if (controller.error() || !rows) {
    return open + `<div class="more-section-copy">${esc(controller.error() || 'Pool settings are unavailable.')}</div>` + close;
  }
  const groups = { model: [], delegate: [], other: [] };
  rows.forEach((row) => { (groups[row.group] || groups.other).push(row); });
  let html = `<div data-pool-section>` + shared.poolConfigRowsHtml(groups.model.concat(groups.delegate), { escape: esc }) + `</div>`;
  if (groups.other.length) {
    html += `<details data-pool-other><summary>Other shared settings</summary>` +
      `<div data-pool-section>` + shared.poolConfigRowsHtml(groups.other, { escape: esc }) + `</div></details>`;
  }
  return open + html + close;
}

// ONE delegated listener on the persistent #more-content node (bound once by the controller), so a
// re-render never accumulates handlers and the controller owns the set/apply/clear actions.
function bindPoolActions(ctx) {
  if (!poolController) return;
  const root = ctxValue(ctx, '$')('more-content');
  if (root) poolController.wire(root);
}

export function renderMore(ctx) {
  const $ = ctxValue(ctx, '$');
  const esc = ctxValue(ctx, 'esc');
  const state = ctxValue(ctx, 'state');
  const api = ctxValue(ctx, 'api');
  // The Review browse (openMoreReviewBrowse) is the only way into phone code
  // review, so a background root redraw (refresh(), setTab's deferred renderMore,
  // boot refresh, the fallback loop) must NOT wipe it: while the browse is the live
  // subview, this render returns without touching #more-content. The browse's Back
  // buttons and setTab('more') (re-entering the tab) clear the flag first.
  // A browse opened under a lease that is no longer current is dropped, so a
  // principal/lease change never leaves the old owner's review list on screen.
  if (state.moreSubview === 'review') {
    if (reviewBrowseLease && ctxValue(ctx, 'isPrivateLeaseCurrent')(reviewBrowseLease)) return;
    resetReviewBrowse(); // a dropped browse takes its push identity with it
    state.moreSubview = '';
  }
  const auth = state.auth || {};
  const owner = ctxValue(ctx, 'isOwnerPresentation')();
  const ownerIntent = ctxValue(ctx, 'isOwnerIntent')();
  const scopes = (auth.scopes || []).map((scope) => `<span class="scope-chip">${esc(scope)}</span>`).join(' ');
  const hasAdmin = !owner && (auth.scopes || []).includes('admin');
  const isDevice = !ownerIntent && auth.authenticated && !auth.isLoopback && auth.deviceId;
  const push = state.push || {};
  const phoneHealth = ctxValue(ctx, 'mergedPhoneHealth')();
  const directHealth = phoneHealth?.direct_browser || phoneHealth?.sections?.find((section) => section.id === 'direct_browser') || null;
  const relayHealth = phoneHealth?.relay || phoneHealth?.sections?.find((section) => section.id === 'memda_relay') || null;
  const remote = state.remote || {};
  const restart = state.restart || {};
  const restartBusy = restart.status === 'checking' || restart.status === 'restarting';
  const restartDisabled = !hasAdmin || restartBusy;
  const restartMeta = !hasAdmin // the CTM host is named through the SAME chain as the Status self chip — public/m/box-self.js `selfName(standup.self, phoneSelfOriginRow())` — with this sentence's own machine-generic last resort "your computer"; never a literal OS word (more.js::renderMore is at its function-size ceiling, so this note rides the line it explains)
    ? 'Admin phone scope is required. Update the QR scope on your computer.'
    : restart.status === 'checking'
      ? 'Checking whether active sessions can be preserved.'
      : restart.status === 'restarting'
        ? 'Restart command sent. Keep this page open; it will reconnect.'
        : `Restarts the CTM server process on ${globalThis.CTMBoxSelf?.selfName?.(state.standupSelf, globalThis.CTMPhoneSelfOriginRow?.()) || 'your computer'} from this paired Admin device.`;
  const restartGate = restartGateInfo(ctx); const restartNotice = renderRestartNotice(ctx, restart, hasAdmin, restartGate) + (typeof phoneIntentNotice === 'function' ? phoneIntentNotice(ctx) : ''); ensureRestartGate(ctx); // the read-only gate fact + its wait line (net 0 in renderMore — helpers do the work); the pending intent line rides the same string (guarded so a harness evaluating renderMore alone never throws)
  const remoteStatus = relayHealth?.status === 'connected' || remote.connected
    ? 'Connected'
    : relayHealth?.status === 'local_ready' || remote.ok
      ? 'Local only'
      : 'Unavailable';
  const relayChipClass = remoteStatus === 'Connected' ? 'running' : remoteStatus === 'Local only' ? 'fresh' : 'waiting';
  const browserPushSupported = push.loaded ? push.supported : ctxValue(ctx, 'pushSupported')();
  const pushSubs = Array.isArray(push.subscriptions) ? push.subscriptions : [];
  const activePushSubs = pushSubs.filter((sub) => !sub.disabled_at);
  const disabledPushSubs = pushSubs.filter((sub) => sub.disabled_at);
  const failingPushSubs = activePushSubs.filter((sub) => Number(sub.failure_count || 0) > 0);
  const pushActive = !!activePushSubs.length;
  const relativeAgeText = ctxValue(ctx, 'relativeAgeText');
  const lastPushDelivery = activePushSubs.reduce((max, sub) => Math.max(max, Number(sub.last_delivery || 0) || 0), 0);
  const lastPushFailureSub = activePushSubs
    .filter((sub) => Number(sub.last_failure || 0) > 0)
    .sort((a, b) => Number(b.last_failure || 0) - Number(a.last_failure || 0))[0] || null;
  const pushEligibility = push.loaded
    ? ctxValue(ctx, 'pushEligibilitySummary')({ isDevice, pushActive, pushError: push.error })
    : { badge: 'Checking', canConfigure: false, message: 'Checking notification support...' };
  const canUsePush = !!(isDevice && browserPushSupported && pushEligibility.canConfigure);
  const pushStatus = pushActive
    ? [
        pushEligibility.message,
        `${activePushSubs.length} active subscription${activePushSubs.length === 1 ? '' : 's'}`,
        failingPushSubs.length ? `${failingPushSubs.length} failing` : '',
        lastPushDelivery ? `last delivered ${relativeAgeText(lastPushDelivery)}` : '',
        lastPushFailureSub ? `last failure ${relativeAgeText(lastPushFailureSub.last_failure)}` : '',
        lastPushFailureSub?.last_failure_reason ? String(lastPushFailureSub.last_failure_reason) : '',
      ].filter(Boolean).join(' - ')
    : disabledPushSubs.length && pushEligibility.canConfigure
      ? `${disabledPushSubs.length} disabled subscription${disabledPushSubs.length === 1 ? '' : 's'} saved. Enable alerts to renew.`
      : pushEligibility.message;
  const settings = push.settings || {};
  const pushControls = canUsePush ? `
    <label class="switch-row">
      <input id="push-preview" type="checkbox"${settings.include_preview ? ' checked' : ''}>
      <span>Include short private preview</span>
    </label>
    <div class="quiet-row">
      <label>Quiet <input id="push-quiet-start" type="time" value="${esc(settings.quiet_start || '')}" autocomplete="off"></label>
      <label>Until <input id="push-quiet-end" type="time" value="${esc(settings.quiet_end || '')}" autocomplete="off"></label>
    </div>
    <div class="push-actions">
      <button id="push-enable-btn" class="row-action primary-action" type="button">${pushActive ? 'Disable' : 'Enable'}</button>
      <button id="push-test-btn" class="row-action" type="button"${pushActive ? '' : ' disabled'}>Test</button>
      <button id="push-save-btn" class="row-action" type="button">Save</button>
    </div>
  ` : `
    <div class="push-unavailable-card" role="status">
      <span class="push-unavailable-badge">${esc(pushEligibility.badge || 'Unavailable')}</span>
      <span>${esc(pushStatus)}</span>
    </div>
  `;
  const displayMode = ctxValue(ctx, 'mobileDisplayMode')();
  const serviceWorkerStatus = 'serviceWorker' in navigator
    ? (navigator.serviceWorker?.controller ? 'Active' : 'Available')
    : 'Unavailable';
  const manifestStart = '/m/';
  const manifestScope = '/m/';
  const appModeLabel = displayMode === 'standalone'
    ? 'Home Screen app'
    : displayMode === 'minimal-ui'
      ? 'Minimal browser UI'
      : 'Browser tab';
  const remoteUrl = relayHealth?.meta?.mobile_url
    || (remote.capabilities?.hosted_pairing && remote.relay?.connected ? remote.relay?.mobile_url : '');
  const relayMessage = relayHealth?.message
    || (remoteStatus === 'Connected'
      ? 'Advanced relay is connected.'
      : 'Direct phone access uses this CTM URL. Advanced relay pairing is optional and may be unavailable.');
  const remoteMeta = remoteUrl ? `${relayMessage} ${remoteUrl}` : relayMessage;
  const directStatus = directHealth?.status === 'available' ? 'Ready' : 'Check';
  const canonicalOrigin = directHealth?.meta?.canonical_origin || phoneHealth?.canonical_origin || '';
  const directOrigin = directHealth?.meta?.origin || canonicalOrigin || phoneHealth?.current_origin || location.origin;
  const currentOrigin = directHealth?.meta?.current_origin || phoneHealth?.current_origin || '';
  const directMeta = directHealth?.message || 'This CTM URL can load the mobile browser app directly.';
  const directOriginSuffix = currentOrigin && canonicalOrigin && currentOrigin !== canonicalOrigin
    ? `${directOrigin} (current: ${currentOrigin})`
    : directOrigin;
  const deviceState = owner ? 'Owner session' : auth.authenticated ? (auth.isLoopback ? 'Local' : 'Paired') : 'Not paired';
  const deviceStateClass = auth.authenticated ? 'fresh' : 'waiting';
  const scopeSummary = owner ? 'Owner session' : (auth.scopes || []).length
    ? `${auth.scopes.length} permission${auth.scopes.length === 1 ? '' : 's'} enabled`
    : 'No permissions enabled';
  $('more-content').innerHTML = `
    <div class="more-shell">
      <section class="more-hero-card" aria-label="Device access">
        <div class="more-hero-copy">
          <span class="more-kicker">Device access</span>
          <h2>${esc(owner ? 'Microsoft owner' : auth.tokenLabel || 'This device')}</h2>
          <p>${esc(owner ? 'Owner session' : auth.source || 'auth')} - ${esc(scopeSummary)}</p>
          ${!owner && scopes ? `<div class="more-scope-list">${scopes}</div>` : ''}
        </div>
        <span class="state-chip ${esc(deviceStateClass)}">${esc(deviceState)}</span>
      </section>

      ${ctxValue(ctx, 'renderPhoneAccessHealthCard')({ limit: 5 })}
      ${ctxValue(ctx, 'renderPhoneQueueCard')()}

      <section class="more-section-card installed-app-card" aria-labelledby="more-installed-title">
        <div class="more-section-head">
          <span>
            <span class="more-kicker">Installed app</span>
            <h3 id="more-installed-title">Home Screen readiness</h3>
          </span>
          <span class="state-chip ${displayMode === 'standalone' ? 'fresh' : 'waiting'}">${esc(appModeLabel)}</span>
        </div>
        <div class="installed-app-grid">
          <span><strong>Start</strong><em>${esc(manifestStart)}</em></span>
          <span><strong>Scope</strong><em>${esc(manifestScope)}</em></span>
          <span><strong>Service worker</strong><em>${esc(serviceWorkerStatus)}</em></span>
          <span><strong>Push</strong><em>${esc(pushEligibility.badge || 'Unknown')}</em></span>
        </div>
        <p class="more-section-copy">${esc(displayMode === 'standalone'
          ? 'CTM is running as an installed phone app. Push still depends on iOS permission and subscription state.'
          : 'Install CTM to the Home Screen for the app-style shell and iPhone push eligibility.')}</p>
      </section>

      <section class="more-section-card" aria-labelledby="more-direct-title">
        <div class="more-section-head">
          <span>
            <span class="more-kicker">Browser</span>
            <h3 id="more-direct-title">Direct phone access</h3>
          </span>
          <span class="state-chip ${directStatus === 'Ready' ? 'fresh' : 'waiting'}">${esc(directStatus)}</span>
        </div>
        <p class="more-section-copy">${esc(directMeta)} ${esc(directOriginSuffix)}</p>
      </section>

      <section class="more-section-card" aria-labelledby="more-connection-title">
        <div class="more-section-head">
          <span>
            <span class="more-kicker">Advanced</span>
            <h3 id="more-connection-title">Transport details</h3>
          </span>
          <span class="state-chip ${relayChipClass}">${esc(remoteStatus)}</span>
        </div>
        <p class="more-section-copy">${esc(remoteMeta)}</p>
        <details class="more-trace" id="more-auth-trace">
          <summary>Auth recovery trace</summary>
          <div class="more-trace-body" id="more-auth-trace-body"></div>
        </details>
      </section>

      <section class="more-section-card" id="ctm-restart-card" aria-labelledby="more-controls-title">
        <div class="more-section-head">
          <span>
            <span class="more-kicker">Controls</span>
            <h3 id="more-controls-title">CTM server</h3>
          </span>
          <button id="restart-ctm-btn" class="row-action" type="button"${restartDisabled ? ' disabled' : ''}>${restartButtonLabel(restart)}</button><button id="restart-when-idle-btn" class="row-action" type="button"${restartDisabled ? ' disabled' : ''}>Restart when idle</button>
        </div>
        <p class="more-section-copy">${esc(restartMeta)}</p>
        ${restartNotice}
      </section>

      ${ownerIntent ? '' : `<button class="more-action-card" type="button" id="register-passkey-btn">
        <span>
          <span class="session-title">Register passkey for this origin</span>
          <span class="session-meta">Only needed after changing to a different stable CTM URL.</span>
        </span>
        <span class="row-action">Add</span>
      </button>`}

      <section class="more-section-card" aria-labelledby="more-notifications-title">
        <div class="more-section-head">
          <span>
            <span class="more-kicker">Alerts</span>
            <h3 id="more-notifications-title">Notifications</h3>
          </span>
        </div>
        <p class="more-section-copy">${esc(pushStatus)}</p>
        <div class="push-main">${pushControls}</div>
      </section>
      ${renderPoolSection(ctx)}
      <button class="more-action-card" type="button" id="more-review-btn">
        <span>
          <span class="session-title">Review</span>
          <span class="session-meta">Browse changed code and documents ready for review.</span>
        </span>
        <span class="row-action secondary">Browse</span>
      </button>

      <section class="more-section-card more-danger-card" aria-labelledby="more-account-title">
        <div class="more-section-head">
          <span>
            <span class="more-kicker">Account</span>
            <h3 id="more-account-title">${owner ? 'Microsoft owner' : 'This phone'}</h3>
          </span>
        </div>
        <button class="more-action-card inline-danger" type="button" id="sign-out-btn">
          <span>
            <span class="session-title">${owner ? 'Sign out Microsoft owner session' : 'Sign out this device'}</span>
            <span class="session-meta">${owner ? 'Ends the current Microsoft owner session.' : 'Revokes this phone token and disconnects live control.'}</span>
          </span>
          <span class="row-action warn">${owner ? 'Sign out' : 'Revoke'}</span>
        </button>
        <a class="more-action-card" href="/index.html?desktop=1">
          <span>
            <span class="session-title">Open desktop dashboard</span>
            <span class="session-meta">Use the full workbench on larger screens.</span>
          </span>
          <span class="row-action secondary">Open</span>
        </a>
      </section>
    </div>
  `;
  $('restart-ctm-btn')?.addEventListener('click', () => requestCtmRestart(ctx, false)); // one tap = ONE plain request; the server decides (a 409's own notice offers "Restart anyway"/"Force restart")
  $('restart-force-btn')?.addEventListener('click', () => requestCtmRestart(ctx, true, restart.abandonBackup, restart.overrideInhibitors)); $('restart-anyway-btn')?.addEventListener('click', () => requestRestartAnyway(ctx)); $('restart-when-idle-btn')?.addEventListener('click', () => requestPhoneWhenIdleRestart(ctx)); $('restart-intent-cancel-btn')?.addEventListener('click', () => cancelPhoneRestartIntent(ctx)); $('restart-intent-now-btn')?.addEventListener('click', () => requestPhoneRestartIntentNow(ctx)); $('restart-intent-dismiss-btn')?.addEventListener('click', () => dismissPhoneRestartIntent(ctx)); // net 0 in renderMore (it sits at its function-size budget) — the gate's confirmed override — the when-idle choice and the pending line's three controls, appended net 0
  $('register-passkey-btn')?.addEventListener('click', () => {
    if (ctxValue(ctx, 'isOwnerIntent')()) return;
    ctxValue(ctx, 'registerPasskeyForOrigin')();
  });
  const moreReviewButton = $('more-review-btn');
  const moreReviewLease = ctxValue(ctx, 'capturePrivateLease')();
  moreReviewButton?.addEventListener('click', () => {
    if (!moreReviewLease
      || !ctxValue(ctx, 'isPrivateLeaseCurrent')(moreReviewLease)
      || ctxValue(ctx, 'state').activeTab !== 'more'
      || $('more-review-btn') !== moreReviewButton) return;
    return openMoreReviewBrowse(ctx, moreReviewLease);
  });
  ctxValue(ctx, 'bindPhoneHealthActions')($('more-content'));
  ctxValue(ctx, 'bindRemoteOutboxActions')($('more-content')); bindPoolActions(ctx);
  renderAuthRecoveryTrace(ctx);
  const pushEnableButton = $('push-enable-btn');
  const pushEnableLease = ctxValue(ctx, 'capturePrivateLease')();
  const pushEnableOriginCurrent = () => !!pushEnableLease
    && ctxValue(ctx, 'isPrivateLeaseCurrent')(pushEnableLease)
    && $('push-enable-btn') === pushEnableButton;
  pushEnableButton?.addEventListener('click', () => {
    if (ctxValue(ctx, 'isOwnerIntent')()) return;
    if (!pushEnableOriginCurrent()) return;
    const active = (state.push.subscriptions || []).some((sub) => !sub.disabled_at);
    void (async () => {
      if (ctxValue(ctx, 'isOwnerIntent')()) throw new Error('Push notifications are unavailable for Microsoft owner sign-in on mobile.');
      if (!pushEnableOriginCurrent()) throw Object.assign(new Error('Private phone data changed. Close this confirmation and start again.'), { code: 'private_scope_changed' });
      return (active ? ctxValue(ctx, 'disableNotifications') : ctxValue(ctx, 'enableNotifications'))(pushEnableLease);
    })().catch((err) => ctxValue(ctx, 'toast')(err?.message || 'Could not update notifications', 'error'));
  });
  const pushTestButton = $('push-test-btn');
  const pushTestLease = ctxValue(ctx, 'capturePrivateLease')();
  const pushTestOriginCurrent = () => !!pushTestLease
    && ctxValue(ctx, 'isPrivateLeaseCurrent')(pushTestLease)
    && $('push-test-btn') === pushTestButton;
  pushTestButton?.addEventListener('click', (event) => {
    if (ctxValue(ctx, 'isOwnerIntent')()) { event.preventDefault(); return; }
    if (!pushTestOriginCurrent()) { event.preventDefault(); return; }
    void (async () => {
      if (ctxValue(ctx, 'isOwnerIntent')()) throw new Error('Push notifications are unavailable for Microsoft owner sign-in on mobile.');
      if (!pushTestOriginCurrent()) throw Object.assign(new Error('Private phone data changed. Close this confirmation and start again.'), { code: 'private_scope_changed' });
      return ctxValue(ctx, 'sendTestNotification')(pushTestLease);
    })().catch((err) => ctxValue(ctx, 'toast')(err?.message || 'Could not send test notification', 'error'));
  });
  const pushSaveButton = $('push-save-btn');
  const pushSaveLease = ctxValue(ctx, 'capturePrivateLease')();
  const pushSaveOriginCurrent = () => !!pushSaveLease
    && ctxValue(ctx, 'isPrivateLeaseCurrent')(pushSaveLease)
    && $('push-save-btn') === pushSaveButton;
  pushSaveButton?.addEventListener('click', (event) => {
    if (ctxValue(ctx, 'isOwnerIntent')()) { event.preventDefault(); return; }
    if (!pushSaveOriginCurrent()) { event.preventDefault(); return; }
    void (async () => {
      if (ctxValue(ctx, 'isOwnerIntent')()) throw new Error('Push notifications are unavailable for Microsoft owner sign-in on mobile.');
      if (!pushSaveOriginCurrent()) throw Object.assign(new Error('Private phone data changed. Close this confirmation and start again.'), { code: 'private_scope_changed' });
      return ctxValue(ctx, 'savePushSettings')(pushSaveLease);
    })().catch((err) => ctxValue(ctx, 'toast')(err?.message || 'Could not save notification settings', 'error'));
  });
  $('sign-out-btn')?.addEventListener('click', () => {
    const isOwner = ctxValue(ctx, 'isOwnerIntent')();
    const identity = ctxValue(ctx, 'capturePrincipalIdentity')();
    const identityChanged = () => !ctxValue(ctx, 'samePrincipalIdentity')(identity, ctxValue(ctx, 'capturePrincipalIdentity')())
      || ctxValue(ctx, 'isOwnerIntent')() !== isOwner;
    void (async () => {
      if (identityChanged()) throw new Error('This account changed while sign-out was waiting. Close this confirmation and start again.');
      // this is the explicit path — the ONLY one allowed to end the session.
      ctxValue(ctx, 'recordAuthRecovery')('explicit-logout', { code: isOwner ? 'signed_out' : 'token_revoked' });
      if (isOwner) {
        if (!ctxValue(ctx, 'isOwnerPresentation')()) throw new Error('This account changed while sign-out was waiting. Close this confirmation and start again.');
        return ctxValue(ctx, 'logoutOwnerSession')();
      }
      await api('/api/auth/revoke-self', { method: 'POST', body: {} });
      ctxValue(ctx, 'purgeMobileAppCaches')();
      window.location.href = '/m/claim';
    })().catch((err) => ctxValue(ctx, 'toast')(err?.message || 'Could not sign out', 'error'));
  });
}
