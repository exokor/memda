// public/js/app/restart-banner.js — the restart-banner consolidation.
// MOVED verbatim out of index.html's inline <script>: the single-owner #restart-banner
// DOM writer + the two fact-setter writers it replaces.
// Plain classic script, same globals as index.html's inline blob (state,
// document, localStorage, window.RestartBannerPolicy from js/restart-banner-policy.js) —
// loads after js/app/approvals-ui.js, before the inline blob defines its callers
// (pollServiceStatus, requestInstalledUpdateReload) and public/js/terminal/runtime-02.js
// (onTerminalProtocolIncompatible), all of which call these functions from inside their
// own function bodies (not at eval time), so load order relative to those callers does
// not matter. Deliberately NOT strict mode, matching the sloppy-mode blob it came from.

// ONE header
// element for every restart/reload fact. Writers only set state.restartBanner facts and call this
// renderer; the policy module decides text/actions/visibility. Dismissal is per FINGERPRINT (same rule
// as the global-incident banner above: the exact same cause stays hidden, any new sha/build re-shows)
// and is UI-only — it never writes state.appRuntime (lib/geometry-focus-owner.js reads that as truth).
const RESTART_BANNER_DISMISS_LS = 'ctm.restartBannerDismissed';

// The ONE held-outcome slot. Every restart answer — a failure, an unknown transport
// outcome, or a receipt verdict read after a reconnect — is stored here as the policy's
// `describeRestartOutcome` result and takes over the banner until the owner acts or the next attempt
// starts.
// A held outcome's action ids ride EXISTING controls (reload / anyway / dismiss / resume buttons, or
// the restart group whose menu covers CTM and Memda). A "do it again" id (retry / force / restart-ctm)
// maps to the restart group so a held outcome is never a dead end; an id the banner has no
// control for (`wait`) simply shows no button.
function _restartBannerActionIds(held, fallback) {
  if (!held) return fallback;
  const retry = { retry: 'restart', force: 'restart', 'restart-ctm': 'restart' };
  return (held.actions || []).map((a) => retry[a && a.id] || (a && a.id)).filter(Boolean);
}

function renderRestartBanner() {
  const el = document.getElementById('restart-banner');
  if (!el) return null;
  // The policy script and this one ship in the same public/ snapshot, but a throw here
  // would surface in pollServiceStatus's catch and paint a false ":3456 unreachable" —
  // so fail closed to "no banner" instead.
  if (!window.RestartBannerPolicy || typeof window.RestartBannerPolicy.decideRestartBanner !== 'function') return null;
  let dismissed = null;
  try { dismissed = localStorage.getItem(RESTART_BANNER_DISMISS_LS); } catch {
    /* expected: private mode / quota — a missing dismissal record just means the banner shows */
  }
  // The ctm backend-restart
  // latch is deliberately sticky (no later frame downgrades it) — which also means it OUTLIVES the
  // restart it asked for, so a restarted backend kept being asked to restart again until a manual page
  // reload. The running backend's own most recent answer rides `state.appRuntime.latest` (set on every
  // hello and on the initial /api/app/version load), so hand it to the policy as the live fact and let
  // the policy drop a latch the running backend no longer reports. A page that has never heard a frame
  // (or an unnormalized one without the field) passes undefined and keeps the old latch-only behavior.
  // A held outcome (a failure or
  // a receipt verdict) takes over the banner until the owner acts — never a hiding toast.
  const held = state.restartBanner && state.restartBanner.outcome;
  const live = state.appRuntime && state.appRuntime.latest;
  const ctm = {
    ...(state.restartBanner && state.restartBanner.ctm),
    liveBackendRestartRequired: live && typeof live.backendRestartRequired === 'boolean'
      ? live.backendRestartRequired
      : undefined,
  };
  const d = window.RestartBannerPolicy.decideRestartBanner({ ...state.restartBanner, ctm, dismissedFingerprint: dismissed });
  // The pending "restart when idle" intent takes over ONLY when no outcome is held — a
  // held failure/receipt always wins the banner. Its own row rides the shared policy module, so the
  // desktop and the phone draw the same words. Actions come from the intent row when it is up.
  // `typeof` guard: the sibling renderer harnesses that inject this function's dependencies one by one
  // (tests/restart-banner-live-latch.test.js and friends) need not list the helpers to keep passing.
  const intent = held ? null : (typeof restartIntentInfo === 'function' ? restartIntentInfo() : null);
  const actions = intent ? intent.actions.map((a) => a.id) : _restartBannerActionIds(held, d.actions);
  el.dataset.fingerprint = held || intent ? '' : d.fingerprint;
  const msg = document.getElementById('restart-banner-msg');
  const text = held ? `${held.title}: ${held.body}` : (intent ? intent.text : d.text);
  if (msg) { msg.textContent = text; msg.title = text; }
  const group = document.getElementById('restart-banner-restart-group');
  const reloadBtn = document.getElementById('restart-banner-reload'); // blocking protocol mismatch, or a held outcome's reload
  const resumeBtn = document.getElementById('restart-banner-resume'); // dead adopted host (policy)
  const dismissBtn = document.getElementById('restart-banner-dismiss');
  const anywayBtn = document.getElementById('restart-banner-restart-anyway'); // Override
  const whenIdleBtn = document.getElementById('restart-banner-when-idle'); // Schedule instead of restart
  const intentCancelBtn = document.getElementById('restart-banner-intent-cancel');
  const intentNowBtn = document.getElementById('restart-banner-intent-restart-now');
  const intentDismissBtn = document.getElementById('restart-banner-intent-dismiss');
  if (group) group.hidden = intent ? true : !actions.includes('restart');
  if (reloadBtn) reloadBtn.hidden = intent ? true : !actions.includes('reload');
  if (resumeBtn) {
    resumeBtn.hidden = intent ? true : !actions.includes('resume');
    const pending = state.restartBanner && state.restartBanner.hostDead;
    if (pending && pending.hostId) resumeBtn.dataset.hostId = String(pending.hostId);
  }
  if (dismissBtn) dismissBtn.hidden = held ? !actions.includes('dismiss') : (intent ? true : !d.dismissible);
  if (anywayBtn) {
    anywayBtn.hidden = intent ? true : !actions.includes('anyway');
    // While a declared-work hold is up, the override button NAMES the work it interrupts
    // ("Restart anyway… (interrupts: …)") — the words ride the policy's action, never a literal here.
    const anywayAction = held && (held.actions || []).find((a) => a && a.id === 'anyway');
    if (anywayAction && anywayAction.label) anywayBtn.textContent = anywayAction.label;
  }
  if (whenIdleBtn) {
    whenIdleBtn.hidden = intent ? true : !actions.includes('when-idle');
    // The choice continues the press that produced this warning: Restart All ('all') or a CTM-only
    // restart ('ctm'). The markup's onclick calls restartWhenIdle() with no scope, so it reads this.
    whenIdleBtn.dataset.scope = held && held.service === 'ctm' ? 'ctm' : 'all';
  }
  // The pending line's controls ride the policy row (id + label), so a button can never disagree with
  // the action it performs.
  const intentControls = [[intentCancelBtn, 'cancel'], [intentNowBtn, 'restart-now'], [intentDismissBtn, 'dismiss']];
  for (const [btn, id] of intentControls) {
    if (!btn) continue;
    const action = intent ? intent.actions.find((a) => a && a.id === id) : null;
    btn.hidden = !action;
    if (action && action.label) btn.textContent = action.label;
  }
  if (!held && (!d.visible || !d.actions.includes('restart'))) closeRestartBannerMenu();
  el.classList.toggle('active', held ? true : (intent ? true : d.visible));
  renderRestartGateLine();
  return held || intent || d;
}

// The ONE localStorage key the success dismissal is kept under, read from the policy module so the
// desktop and the phone (/m/) can never drift; the literal is the fallback for a page whose policy
// script has not loaded yet (public/index.html loads restart-banner.js BEFORE restart-banner-policy.js).
function restartOutcomeDismissStoreKey() {
  const policy = window.RestartBannerPolicy;
  return (policy && policy.RESTART_OUTCOME_DISMISS_LS) || 'ctm.restartOutcomeDismissed';
}

function _readRestartOutcomeDismissed() {
  try { return localStorage.getItem(restartOutcomeDismissStoreKey()) || ''; } catch {
    /* expected: private mode / quota — a missing dismissal record just means the notice shows */
  }
  return '';
}

function _writeRestartOutcomeDismissed(key) {
  if (!key) return;
  try { localStorage.setItem(restartOutcomeDismissStoreKey(), String(key)); } catch {
    /* expected: private mode — an unwritable record still hides the notice for this page's life */
  }
}

// The pending
// "restart when idle" intent. The ONE dismissal key (the dismissed intent id) rides the policy module so
// the desktop and the phone (/m/) can never drift; the storage itself is the shell's, exactly like the
// success-notice dismissal above.
function restartIntentDismissStoreKey() {
  const policy = window.RestartBannerPolicy;
  return (policy && policy.RESTART_INTENT_DISMISS_LS) || 'ctm.restartIntentDismissed';
}

function _readRestartIntentDismissed() {
  try { return localStorage.getItem(restartIntentDismissStoreKey()) || ''; } catch {
    /* expected: private mode / quota — a missing record just means the intent line shows */
  }
  return '';
}

function _writeRestartIntentDismissed(key) {
  if (!key) return;
  try { localStorage.setItem(restartIntentDismissStoreKey(), String(key)); } catch {
    /* expected: private mode — an unwritable record still hides the line for this page's life */
  }
}

// The one wait span the intent was created with (created_at → deadline_at), in the server's own dialect
// (lib/api/restart-intent.js#formatDuration: "N min" under an hour, else "N h"). '' when either stamp is
// missing or unreadable, so the policy names the deadline instead of a wrong duration. The policy itself
// never reads a clock — this formatter lives in the shell.
function restartIntentDuration(intent) {
  const from = Date.parse((intent && intent.created_at) || '');
  const to = Date.parse((intent && intent.deadline_at) || '');
  const ms = Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, to - from) : 0;
  const minutes = Math.round(ms / 60000);
  if (minutes <= 0) return '';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.round((minutes / 60) * 10) / 10} h`;
}

// The gate's `intent` fact → the policy's ONE line + actions, or null. The row the renderer draws
// and the handlers act on, so a label can never disagree with the action it performs.
function restartIntentInfo() {
  const policy = window.RestartBannerPolicy;
  if (!policy || typeof policy.describeRestartIntent !== 'function') return null;
  const gate = state.restartBanner && state.restartBanner.gate;
  const intent = (gate && gate.intent) || (state.restartBanner && state.restartBanner.intent) || null;
  return policy.describeRestartIntent(intent, {
    dismissedIntentId: _readRestartIntentDismissed(),
    formatDuration: restartIntentDuration,
    formatDeadline: (iso) => {
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : String(iso == null ? '' : iso);
    },
  });
}

// The default wait a bare "Restart when idle" press schedules — 2 h, matching the
// server's own `DEFAULT_DEADLINE_MS` (lib/restart-intent.js). The server clamps it (MAX 24 h); this is
// only the request default.
const RESTART_INTENT_DEFAULT_DEADLINE_MS = 7200000;

// The owner's "Restart when idle"
// choice. It POSTs ONE durable intent and lets the next gate read draw the pending line — nothing is
// restarted here. NEVER a force: no waiver rides this request, and the door still decides when the
// sessions have finished. The scope continues the press that produced the warning (Restart All -> 'all',
// a CTM-only restart -> 'ctm'), read off the button's own data attribute so the words and the request
// can never disagree.
function restartWhenIdle(scope) {
  let resolved = scope;
  if (resolved !== 'ctm' && resolved !== 'all') {
    const btn = document.getElementById('restart-banner-when-idle');
    resolved = (btn && btn.dataset && btn.dataset.scope === 'ctm') ? 'ctm' : 'all';
  }
  closeRestartBannerMenu();
  return fetch(`/api/restart/intent?token=${state.token}${_restartQuery()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: resolved, deadline_ms: RESTART_INTENT_DEFAULT_DEADLINE_MS }),
  }).then((res) => res.json()).then((data) => {
    // Show the pending line at once from the created intent; the next pollServiceStatus()/gate read
    // keeps it in step. Nothing restarts on this path. The held warning is cleared here — the pending
    // line REPLACES the warning it came from (renderRestartBanner draws no intent while an outcome is
    // held). The outcome's dismiss key is NOT written: a failed POST leaves the warning up for a retry.
    if (data && data.ok && data.intent) {
      state.restartBanner.outcome = null;
      state.restartBanner.gate = { ...(state.restartBanner.gate || {}), intent: data.intent };
      renderRestartBanner();
    }
    return data;
  }).catch(() => {
    /* expected: a failed schedule leaves the warning up so the owner can retry -- never a silent restart */
    return null;
  });
}

// The pending line's Cancel. DELETE the intent (the server SIGTERMs the helper if it is
// still alive) and clear it locally so the line closes at once; the next gate read confirms it.
function cancelRestartIntent() {
  return fetch(`/api/restart/intent?token=${state.token}${_restartQuery()}`, { method: 'DELETE' })
    .then((res) => res.json())
    .then((data) => {
      if (data && data.ok) {
        state.restartBanner.gate = { ...(state.restartBanner.gate || {}), intent: null };
        renderRestartBanner();
      }
      return data;
    })
    .catch(() => {
      /* expected: a failed cancel leaves the line up so the owner can retry -- never a false "cancelled" */
      return null;
    });
}

// The pending line's "Restart now" — the EXISTING owner restart path, nothing bespoke:
// cancel the pending intent first (so a stale intent never survives the restart), then run the same
// restart this intent's scope names. Never a force.
function restartIntentNow() {
  const gate = state.restartBanner && state.restartBanner.gate;
  const intent = (gate && gate.intent) || (state.restartBanner && state.restartBanner.intent) || null;
  const scope = intent && intent.scope === 'ctm' ? 'ctm' : 'all';
  return cancelRestartIntent().then(() => (scope === 'ctm' ? svcAction('ctm', 'restart') : restartAll()));
}

// The expired line's Dismiss. It remembers the DISMISSED intent id (the policy
// row carries it as `dismissKey`), so the same expired intent stays hidden until a DIFFERENT id appears —
// a fresh press re-shows the line.
function dismissRestartIntent() {
  const gate = state.restartBanner && state.restartBanner.gate;
  const intent = (gate && gate.intent) || (state.restartBanner && state.restartBanner.intent) || null;
  _writeRestartIntentDismissed(intent && intent.id != null ? String(intent.id) : '');
  renderRestartBanner();
}

// A successful restart is a notification, not a warning: it should not read as a problem, just go
// away in a few seconds. It is announced through the
// shared desktop toast (public/js/core/02-toast.js) — its toasts already carry a × control and
// auto-hide (non-error default 3500 ms = the policy's RESTART_SUCCESS_AUTO_HIDE_MS). The boot's
// dismissKey is written at SHOW time, so a reload — or another tab of the same origin — never
// re-announces the same boot. Returns whether it announced (false = this boot was already announced).
function _announceRestartSuccess(outcome) {
  const policy = window.RestartBannerPolicy;
  if (policy && typeof policy.restartOutcomeDismissed === 'function'
    && policy.restartOutcomeDismissed(outcome, _readRestartOutcomeDismissed())) {
    return false;
  }
  _writeRestartOutcomeDismissed(outcome.dismissKey);
  const message = outcome.body ? `${outcome.title}: ${outcome.body}` : outcome.title;
  const duration = (policy && policy.RESTART_SUCCESS_AUTO_HIDE_MS) || 3500;
  if (typeof toast === 'function') {
    toast(message, { type: 'success', duration, key: 'ctm-restarted', rateLimitMs: 0 });
  }
  return true;
}

// Hold a policy outcome on the banner. Used by index.html's `_restartCtm` for every
// non-OK answer (via holdRestartAnswer), by the deadline and by the receipt reader.
function holdRestartOutcome(outcome) {
  if (!outcome) return false;
  // Design rule: a successful restart is a NOTIFICATION, not a warning — it never takes
  // over the ⚠ banner. Clear any older held outcome (so the banner closes), re-render, and announce it
  // as a success toast instead. Every other outcome keeps the existing banner behaviour.
  if (outcome.tone === 'success') {
    state.restartBanner.outcome = null;
    if (state.restartBanner.refusal) state.restartBanner.refusal = null;
    renderRestartBanner();
    _announceRestartSuccess(outcome);
    return false;
  }
  state.restartBanner.outcome = outcome;
  renderRestartBanner();
  return true;
}

// index.html is line-frozen, so its ONE non-OK branch calls this. It maps the answer
// through the policy and ALWAYS holds something — an outcome the policy does not recognise lands on
// the generic "unknown code" row, never on a silent return. Returns the held outcome (truthy)
// so the caller can render the SAME words in its accompanying toast (see holdRestartAnswerToast).
function holdRestartAnswer(ctx, res, body) {
  const policy = window.RestartBannerPolicy;
  const status = res && typeof res.status === 'number' ? res.status : undefined;
  // `ctx` is either the service string ('ctm') or a full facts object ({service:'all', memda:{ok:true}}).
  const facts = ctx && typeof ctx === 'object' ? { ...ctx } : { service: ctx || 'ctm' };
  facts.status = status;
  facts.body = body;
  const outcome = policy && typeof policy.describeRestartOutcome === 'function'
    // The caller's zone, not a raw ISO stamp — a held hold must read "until 20:02", the same
    // way the gate line already does (restartGateInfo). The policy stays clock-free; the shell formats.
    ? policy.describeRestartOutcome(facts, (iso) => {
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : String(iso == null ? '' : iso);
    })
    : {
      kind: 'failed',
      title: 'Restart failed — not run',
      body: `CTM answered HTTP ${status == null ? '?' : status}. Nothing was restarted.`,
      actions: [],
    };
  // Remember WHICH press produced this warning, so its "Restart when idle" schedules the
  // same scope (Restart All -> 'all', a CTM-only restart -> 'ctm') instead of guessing.
  if (outcome) outcome.service = facts.service;
  holdRestartOutcome(outcome);
  return outcome;
}

// A refusal/failure is shown in the PERSISTENT banner slot AND, optionally, a toast.
// The toast takes the policy's OWN sentence — the same `${title}: ${body}` the banner renders — so a
// server's raw `hint`/`error` can never reach a user-visible restart surface. ONE source of words, two shells.
function holdRestartAnswerToast(ctx, res, body) {
  const outcome = holdRestartAnswer(ctx, res, body);
  if (!outcome || !outcome.title) return 'Restart failed — not run';
  return outcome.body ? `${outcome.title}: ${outcome.body}` : outcome.title;
}

// A POST that never got an answer is "status unknown", never "failed" — the
// page may in fact be restarting. Holds the outcome and starts the bounded reconnect deadline.
function holdRestartUnknown() {
  const policy = window.RestartBannerPolicy;
  const outcome = policy && typeof policy.describeRestartOutcome === 'function'
    ? policy.describeRestartOutcome({ service: 'ctm', error: new Error('no answer') })
    : { kind: 'unknown', title: 'Restart status unknown', body: 'CTM did not answer; this page will reconnect on its own.', actions: [] };
  return holdRestartOutcome(outcome);
}

// After a 200 the page waits for its own socket to come back. The wait is bounded (90 s,
// the policy's one number) so a restart that never returns is REPORTED, not silently stuck.
// The timer lives here (client side — the anti-goal forbids only a server timer for the gate TTL).
let _restartReconnectTimer = null;
const PENDING_RESTART_LS = 'ctm.pendingRestart';
const PENDING_RESTART_MAX_MS = 600000; // discard the record after 10 min

// The owner 200 body's `interrupts` names what the accepted restart really interrupted
// (one `why_text` per session, each inhibitor's reason, the backup's label). It is a RECORD, never a
// gate — the client renders it once, in the pending text, and never blocks on it. Capped at 3 names
// with "+N more", the same rule the pre-press warning line uses. Nested in its caller because this
// module is also evaluated from source by harnesses that inject only the named functions.
function noteRestartAccepted(data) {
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

  const restartId = String((data && (data.restart_id || data.restartId)) || '');
  // An accepted restart that interrupted work says so ONCE, in the pending progress toast
  // (same key, so it replaces "Restarting CTM…"). Never a gate, never a second surface.
  const interrupted = restartInterruptedText(data && data.interrupts);
  if (interrupted && typeof toast === 'function') {
    toast(`Restarting CTM — interrupted: ${interrupted}`, { type: 'info', key: 'restart-progress', duration: 600000 });
  }
  // Remember THIS process's identity at the moment of the 200, so a later gate can be
  // proven to come from a NEW process (boot_id) and a receipt to be proven to be THIS press's
  // (restartId). Both are null while the gate is unknown — never the page's own build.
  const gate = state.restartBanner && state.restartBanner.gate;
  const boot = gate && gate.boot && typeof gate.boot === 'object' ? gate.boot : null;
  const record = {
    restartId,
    bootIdAtPress: (boot && boot.boot_id) || null,
    buildAtPress: (boot && boot.build) || null,
    at: Date.now(),
    awaitingFresh: false,
  };
  try {
    localStorage.setItem(PENDING_RESTART_LS, JSON.stringify(record));
  } catch { /* expected: private mode — resolution then falls back to the live gate fact alone */ }
  clearTimeout(_restartReconnectTimer);
  _restartReconnectTimer = setTimeout(() => {
    _restartReconnectTimer = null;
    if (!_restartInFlight) return;
    _setRestartInFlight(false);
    const policy = window.RestartBannerPolicy;
    const pending = _pendingRestart();
    if (!pending) return; // already resolved by a fresh gate
    if (!policy || typeof policy.describeRestartOutcome !== 'function') {
      // The policy script did not load: keep the old honest deadline row rather than going silent.
      holdRestartOutcome({ kind: 'unknown', title: 'CTM is not back', body: 'CTM has not come back yet.', actions: [] });
      _clearPendingRestart();
      return;
    }
    const live = state.restartBanner && state.restartBanner.gate;
    const liveBoot = live && live.boot && typeof live.boot === 'object' ? live.boot : null;
    _clearPendingRestart();
    // At the deadline "did not happen" is said only for a proven-unchanged boot; the
    // policy owns that rule (a changed boot delegates to the after-reconnect resolution).
    holdRestartOutcome(policy.describeRestartOutcome({
      service: 'ctm',
      phase: 'no_reconnect',
      boot: liveBoot || undefined,
      press: pending,
    }));
  }, (window.RestartBannerPolicy && window.RestartBannerPolicy.RESTART_RECONNECT_DEADLINE_MS) || 90000);
}

function _pendingRestart() {
  let raw = null;
  try { raw = localStorage.getItem(PENDING_RESTART_LS); } catch { return null; }
  if (!raw) return null;
  let record = null;
  try { record = JSON.parse(raw); } catch { record = null; }
  if (!record || typeof record !== 'object') return null;
  if (Date.now() - Number(record.at || 0) > PENDING_RESTART_MAX_MS) {
    try { localStorage.removeItem(PENDING_RESTART_LS); } catch { /* expected: private mode */ }
    return null;
  }
  return record;
}

function _clearPendingRestart() {
  clearTimeout(_restartReconnectTimer);
  _restartReconnectTimer = null;
  try { localStorage.removeItem(PENDING_RESTART_LS); } catch { /* expected: private mode */ }
}

// While a press is pending, the status poll (index.html's pollServiceStatus) carries its
// restart_id, so the server answers THAT press's receipt — never the newest one, which right after a
// restart is still the OLD process's verdict (a false "did not happen"). '' when nothing is
// pending. The id is url-encoded; the server bounds the charset and length.
function _pendingRestartStatusQuery() {
  const record = _pendingRestart();
  const id = record && String(record.restartId || '');
  return id ? `&restart_id=${encodeURIComponent(id)}` : '';
}

// After a reconnect the RECEIPT for THIS press decides. Reads the pending record
// left by noteRestartAccepted and the gate fetched after the reconnect, and holds the matching outcome —
// "Restarted" only for a `restarted` receipt whose restart_id is this press's, else the
// text, else "did not happen" (only for a proven-unchanged boot). Never silent. The page's
// own loaded build is NEVER shown as the server's — the live build comes from the gate's `boot`.
function resolvePendingRestart(gate) {
  const record = _pendingRestart();
  if (!record) return null;
  const policy = window.RestartBannerPolicy;
  if (!policy || typeof policy.describeRestartOutcome !== 'function') return null;
  _clearPendingRestart();
  const receipt = gate && gate.last_restart ? gate.last_restart : null;
  const boot = gate && gate.boot && typeof gate.boot === 'object' ? gate.boot : null;
  const outcome = policy.describeRestartOutcome({
    service: 'ctm',
    phase: 'after_reconnect',
    receipt: receipt || undefined,
    boot: boot || undefined,
    press: record,
  });
  holdRestartOutcome(outcome);
  return outcome;
}

// The read-only `restart_gate` fact rides the SAME pollServiceStatus response
// It feeds the banner's decision and, when the door would refuse, one muted
// line beside the services-panel Restart control plus the confirmed "Restart anyway…" label.
// index.html's reconnect coordinator calls this where it used to only clear the
// latch. It must NOT resolve against the gate the page held before the restart — that gate comes
// from the OLD process and can never carry the new process's verdict (a false banner). Release
// the latch, mark the record "awaiting a fresh gate", and ask for one now; the resolver runs when that
// gate lands (setRestartGateFacts, from the same poll response).
function resolveRestartAfterReconnect() {
  _setRestartInFlight(false);
  const record = _pendingRestart();
  if (record) {
    record.awaitingFresh = true;
    try {
      localStorage.setItem(PENDING_RESTART_LS, JSON.stringify(record));
    } catch { /* expected: private mode — the in-memory record still gates this page */ }
  }
  // pollServiceStatus is index.html's global poll; this script loads before it defines it, but the
  // caller runs long after load. Guarded so a page without it (a test) degrades to no extra poll.
  if (typeof pollServiceStatus === 'function') pollServiceStatus();
  return null;
}

function setRestartGateFacts(gate) {
  state.restartBanner.gate = gate || null;
  const record = gate ? _pendingRestart() : null;
  if (record) {
    const boot = gate.boot && typeof gate.boot === 'object' ? gate.boot : null;
    const bootId = boot && boot.boot_id ? String(boot.boot_id) : '';
    // Resolve only on a gate from a NEW process — one this page explicitly asked for
    // (`awaitingFresh`) or whose boot_id differs from the one recorded at press time. A gate with no
    // boot identity (an older server) cannot prove freshness, so it never resolves the record.
    // A press made while the gate was unknown (bootIdAtPress null) can prove freshness ONLY through the
    // reconnect path: the OLD process's next poll would otherwise read as a "new" boot.
    const fresh = record.awaitingFresh === true
      || !!(bootId && record.bootIdAtPress && bootId !== String(record.bootIdAtPress));
    if (fresh) resolvePendingRestart(gate);
  }
  renderRestartBanner();
  return state.restartBanner.gate;
}

// The ONE gate line, computed from the live fact + the policy. A pure
// read — the row renderer and the confirmed override both use it, so a label can never disagree with
// the action it performs.
function restartGateInfo() {
  const policy = window.RestartBannerPolicy;
  const gate = state.restartBanner && state.restartBanner.gate;
  return policy && typeof policy.describeRestartGate === 'function'
    ? policy.describeRestartGate(gate, (iso) => {
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : String(iso == null ? '' : iso);
    })
    : null;
}

function renderRestartGateLine() {
  const info = restartGateInfo();
  const note = document.getElementById('svc-ctm-restart-note');
  const btn = document.getElementById('svc-ctm-restart');
  if (note) {
    note.textContent = info ? info.line : '';
    note.hidden = !info;
  }
  if (btn) {
    // The control is ALWAYS the
    // plain "Restart" — the blockers are a warning line beside it, never a gate. The press sends ONE
    // plain request and the SERVER decides: a 200 restarts, a 409 is held on the banner with
    // its own confirmed override. svcAction's CTM branch sends no confirm; the label never lies.
    btn.textContent = 'Restart';
    btn.onclick = () => svcAction('ctm', 'restart');
  }
  // The services-panel "Restart All" button follows
  // the gate exactly like the CTM row above. While the door would refuse its control is the confirmed
  // override (the gate's `allLabel`) and its onclick is restartAllAnyway(); otherwise it stays the plain
  // "Restart All" wired to restartAll(). Setting `onclick` REPLACES the inline attribute handler, so
  // public/index.html (frozen) needs no edit. The words ride the policy — never a literal here.
  const allBtn = document.getElementById('svc-restart-all');
  if (allBtn) {
    allBtn.textContent = info && info.action ? info.allLabel : 'Restart All';
    allBtn.onclick = info && info.action ? () => restartAllAnyway() : () => restartAll();
  }
  return info;
}


// The confirmed override. The banner's "Restart anyway…" button calls this. It reads the
// held outcome's `anyway` action (abandon_backup=true, or override_inhibitors=<ids>) — or,
// when no answer was ever held and the gate just says the door would refuse, the gate line's own action
// — asks for confirmation first, and only then re-sends the SAME request with that ONE waiver. Never
// `force`, which is about active sessions.
function restartCtmAnyway() {
  // One restart at a time — a second press while one is in flight is swallowed, never queued
  // (exactly like restartAllAnyway/index.html's _restartAlreadyInFlight). Guarded by `typeof` because
  // the banner is also evaluated in harnesses that do not define index.html's latch helper.
  if (typeof _restartAlreadyInFlight === 'function' && _restartAlreadyInFlight()) return null;
  const outcome = state.restartBanner && state.restartBanner.outcome;
  let query = null;
  let question = 'Restart CTM anyway?';
  // A hold the MEMDA door itself answered (`memda:restart_inhibited`) names Memda's own
  // ids — its ONE waiver belongs on the Memda door, never on CTM's. Never retried automatically.
  const heldService = outcome && /^memda:/.test(String(outcome.case || '')) ? 'memda' : 'ctm';
  if (outcome) {
    const action = (outcome.actions || []).find((a) => a && a.id === 'anyway');
    if (!action) return null;
    query = action.query || null;
    question = action.confirm || `${outcome.title}. Continue?`;
  } else {
    // Refused IN ADVANCE — no answer was ever held, the gate just says the door would
    // refuse. The services-row control routes here, so the waiver and the question come from the same
    // gate line the row shows (abandon_backup=true; override_inhibitors=<ids>).
    const info = restartGateInfo();
    if (!info || !info.action) return null;
    query = info.action.query || null;
    question = info.action.confirm || 'Restart CTM anyway?';
  }
  if (!confirm(question)) return null;
  state.restartBanner.outcome = null;
  if (heldService === 'memda') {
    // svcAction owns the latch + the re-poll here, exactly as the services-menu Memda restart does.
    renderRestartBanner();
    return svcAction('memda', 'restart', { confirmed: true, overrideInhibitors: query });
  }
  _setRestartInFlight(true);
  renderRestartBanner();
  if (query === 'abandon_backup=true') return _restartCtm(false, true);
  // The declared-work hold's ONE waiver rides the SAME request as the plain override,
  // named by the refusal itself — never re-sent blindly.
  if (query && query.indexOf('override_inhibitors=') === 0) return _restartCtm(false, false, 'ctm', query);
  return _restartCtm(false);
}

// The services-panel "Restart All" override. While
// the gate refuses, the button (wired in renderRestartGateLine above) is this confirmed override: it
// asks first with the gate's own sentence (the policy's `allConfirm`), then does exactly what
// restartAll() does — the Memda step and its honest result, the in-flight latch — EXCEPT the CTM step
// carries the gate's ONE waiver (abandon_backup=true; override_inhibitors=<ids>) instead of a
// plain restart. Never `force` (that is about active sessions). A refused confirm sends nothing;
// the question and the waiver both come from the same gate line the button shows, so a label can never
// disagree with the action it performs.
function restartAllAnyway() {
  const info = restartGateInfo();
  if (!info || !info.action) return null;
  if (_restartAlreadyInFlight()) return null;
  if (!confirm(info.allConfirm || 'Restart CTM server and Memda?')) return null;
  _setRestartInFlight(true);
  hideAppMenu();
  // A DECLARED-WORK waiver rides the Memda step too — the same confirmed one. If the Memda
  // door holds ids this confirm did not name it refuses again (its own 409), which the banner then shows
  // with ITS own "Restart anyway"; the step is never re-sent blindly. An `abandon_backup=true` is
  // CTM's own backup and means nothing to the Memda door, so that step's args are unchanged.
  const memdaStep = { confirmed: true, keepLatch: true };
  if (info.action.query && info.action.query.indexOf('override_inhibitors=') === 0) memdaStep.overrideInhibitors = info.action.query;
  return svcAction('memda', 'restart', memdaStep).then(() => {
    // The CTM step reports the REAL Memda result — the outcome the step above just
    // held on the banner, if any (restartAll's own hold context, verbatim).
    const holdCtx = { service: 'all', memda: { ok: !/^memda:/.test(String((state.restartBanner.outcome || {}).case || '')) } };
    if (info.action.query === 'abandon_backup=true') return _restartCtm(false, true, holdCtx);
    // A declared-work hold names the ids on the CTM step, exactly as the gate line did.
    if (info.action.query && info.action.query.indexOf('override_inhibitors=') === 0) {
      return _restartCtm(false, false, holdCtx, info.action.query);
    }
    return _restartCtm(false, false, holdCtx);
  });
}

// Split-button menu for the restart group. Same open/close shape as
// toggleAppMenu/_closeAppMenu in index.html (minus its timer): a document-level mousedown closes it
// on any click outside the group; each menu item closes it before acting. The
// items call restartAll() / svcAction(...) verbatim — the services menu's
// own confirm() and restart-guard flow, nothing bespoke.
function _restartBannerMenuGroup() {
  return document.getElementById('restart-banner-restart-group');
}

function _restartBannerMenuState(open) {
  const group = _restartBannerMenuGroup();
  if (!group) return;
  group.classList.toggle('open', open);
  const caret = document.getElementById('restart-banner-restart-caret');
  if (caret) caret.setAttribute('aria-expanded', open ? 'true' : 'false');
  // Attached synchronously from the caret's click: that click's own mousedown has already
  // fired, so no timer is needed to skip it (unlike toggleAppMenu's deferred install).
  document.removeEventListener('mousedown', _closeRestartBannerMenuOutside);
  if (open) document.addEventListener('mousedown', _closeRestartBannerMenuOutside);
}

function toggleRestartBannerMenu(event) {
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
  const group = _restartBannerMenuGroup();
  if (!group) return;
  _restartBannerMenuState(!group.classList.contains('open'));
}

function closeRestartBannerMenu() {
  _restartBannerMenuState(false);
}

function _closeRestartBannerMenuOutside(e) {
  const group = _restartBannerMenuGroup();
  if (group && e && group.contains(e.target)) return;
  closeRestartBannerMenu();
}

function dismissRestartBanner() {
  // A held outcome's Dismiss clears the outcome itself (it owns no fingerprint). An outcome
  // that carries a `dismissKey` (a successful restart) also records the
  // dismissal, so the same boot is never re-announced. A failure outcome carries no key — a no-op.
  if (state.restartBanner && state.restartBanner.outcome) {
    _writeRestartOutcomeDismissed(state.restartBanner.outcome.dismissKey);
    state.restartBanner.outcome = null;
    renderRestartBanner();
    return;
  }
  const el = document.getElementById('restart-banner');
  const key = (el && el.dataset.fingerprint) || '';
  if (!key) return;
  try { localStorage.setItem(RESTART_BANNER_DISMISS_LS, key); } catch {
    /* expected: same disposition as dismissGlobalIncidentBanner — in-memory hide still happens via re-render */
  }
  renderRestartBanner();
}

// setMemdaRestartFacts stores the facts on state.restartBanner.memda
// for either a pending Memda restart (code moved past this running boot) or a
// schema ahead of code (another process migrated the db under the running
// Memda). Fed from the SAME pollServiceStatus() response
// (d.memda.code / d.memda.schema) — no second fetch. The banner's action
// reuses svcAction('memda','restart') verbatim — the SAME /api/restart/memda
// fetch the services-menu Restart button uses, so the restart ledger
// attributes it to this UI client id, not a bespoke fetch.
function setMemdaRestartFacts(code, schema) {
  state.restartBanner.memda = (!code && !schema) ? null : {
    codeStale: !!(code && code.stale === true),
    bootSha: String((code && code.bootSha) || ''),
    headSha: String((code && code.headSha) || ''),
    schemaAhead: !!(schema && schema.ahead === true),
    schemaVersion: Number((schema && schema.version) || 0),
    schemaTargetVersion: Number((schema && schema.targetVersion) || 0),
  };
  renderRestartBanner();
}

// The WS `host-dead` frame (server.js's adopted onPtyExit, one per dead adopted host) becomes one
// banner fact. Same dismissal rule as every other fact (fingerprint = hostId|at), so a NEW death
// re-shows a banner the user dismissed and the same death stays hidden.
function setHostDeadFacts(msg) {
  const hostId = String((msg && msg.hostId) || '');
  if (!hostId) {
    state.restartBanner.hostDead = null;
    renderRestartBanner();
    return null;
  }
  const sessionCount = Math.max(0, Number(msg.sessionCount) || 0);
  const resumedCount = Array.isArray(msg.resumed) ? msg.resumed.length : 0;
  const at = Number(msg.at) || 0;
  state.restartBanner.hostDead = {
    hostId,
    at,
    reason: String((msg && msg.reason) || ''),
    sessionCount,
    remaining: Math.max(0, sessionCount - resumedCount),
    fingerprint: `${hostId}|${at}`,
  };
  renderRestartBanner();
  return state.restartBanner.hostDead;
}

// The banner's ONE action for a dead host. POSTs the same route the server's host-death
// drain reads; on { ok:true } the fact is cleared (and the banner re-rendered), so the button
// never re-fires for a drain that already happened.
function resumeHostDeadSessions() {
  const facts = state.restartBanner && state.restartBanner.hostDead;
  if (!facts || !facts.hostId) return Promise.resolve(null);
  return fetch('/api/sessions/resume-deferred', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostId: facts.hostId }),
  }).then((response) => response.json()).then((data) => {
    // The server answers the drain with a fresh `host-dead` frame to EVERY viewer (phone =
    // desktop parity), so the banner follows that frame -- nothing is cleared locally.
    return data;
  }).catch(() => {
    /* expected: a failed POST leaves the fact in place so the button can retry -- a network error
       here must never clear a fact the server has not drained yet. */
    return null;
  });
}
