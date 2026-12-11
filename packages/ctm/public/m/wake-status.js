'use strict';

// The phone's wake lifecycle — the record of the wake it is watching, the server-stated failure test,
// the 30 s staleness bound — the words that name the computer a wake talks about, and the
// deferred-session control that draws them. It lives here, not in public/m/app.js, so the app keeps
// its frozen size ceiling: app.js keeps thin wrappers that pass its own state, DOM and formatting
// helpers in `deps`. Nothing here reads app state or the DOM directly — every fact comes in through
// the arguments, so the whole module is measurable without a browser.
//
// Classic script, like public/m/memda-health.js: public/m/index.html loads it before /m/app.js,
// public/m/sw.js precaches it, and server/init/12.js names it in MOBILE_SHELL_FILES.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMWakeStatus = api;
})(typeof window !== 'undefined' ? window : globalThis, function createWakeStatusModule() {
  'use strict';

  // How long the phone may claim a wake is in flight before it stops claiming it. The server's
  // wake epoch and this bound are the same clock (Date.now() ms).
  const WAKE_STALE_MS = 30_000;
  // The agent types whose saved session the phone can resume from scratch (app.js's own list).
  const RESUMABLE_AGENTS = Object.freeze(['claude', 'codex', 'gemini', 'cursor']);

  // The server's wake epoch on a card, or 0 when it states none. The phone's wake record is keyed on
  // it, so re-rendering the same wake never restarts the staleness clock.
  function wakeEpochOf(card) {
    const epoch = Number(card && (card.wakeEpoch ?? card.wake_epoch));
    return Number.isFinite(epoch) && epoch > 0 ? epoch : 0;
  }

  // The card's stated wake failure ({epoch, reason, at}) when it happened at or after the wake this
  // phone is watching — otherwise null: an older failure is not this wake's verdict.
  function wakeFailureAtOrAfter(card, wake) {
    const failure = card && (card.wakeFailure || card.wake_failure);
    if (!failure || typeof failure !== 'object') return null;
    return !wake || Number(failure.epoch) >= Number(wake.epoch) ? failure : null;
  }

  // The wake record to watch for this card, or null when this card IS the wake already being watched
  // (the server's epoch when the card has one, else `now`). Called on every list sync.
  function nextWake(prev, card, now) {
    const id = String((card && (card.id || card.sessionId)) || '').trim();
    if (!id) return null;
    const epoch = wakeEpochOf(card);
    if (prev && prev.sessionId === id && (!epoch || prev.epoch === epoch)) return null;
    return { sessionId: id, epoch: epoch || now, startedAt: now, refreshRequested: false, timer: null };
  }

  // Record the wake the phone is watching, once per wake: a fresh card from the same wake keeps the
  // record (and its clock) intact, a new one replaces it.
  function noteWakeStart(state, card, now) {
    const next = nextWake(state.wake, card, now);
    if (!next) return;
    clearTimeout(state.wake && state.wake.timer);
    state.wake = next;
  }

  // The ms left of a wake record's 30 s bound (0 once it has passed).
  function stalenessDelay(wake, now) {
    return Math.max(0, wake.startedAt + WAKE_STALE_MS - now);
  }

  // A young wake record still claims its card — this phone has not moved on, and the card is not
  // live (the caller supplies that) yet.
  function wakeIsYoung(wake, card, now) {
    return !!wake && wake.sessionId === String((card && card.id) || '') && now - wake.startedAt < WAKE_STALE_MS;
  }

  // A stale `waking → deferred` regression keeps the waking banner while the wake is young,
  // requests exactly ONE standup refresh, and — after the 30 s bound with no live card and no failure
  // — stops claiming "waking". `deps` carries app.js's own refresh/status/render/isLive.
  function holdStaleWake(state, deps) {
    const wake = state.wake;
    if (!wake || wake.refreshRequested) return;
    wake.refreshRequested = true;
    deps.refresh(0);
    clearTimeout(wake.timer);
    wake.timer = setTimeout(() => { /* deadline-exempt: the phone's own 30 s staleness bound on the wake banner, a display bound one-shot from the wake start, not a recovery/activation deadline */
      if (state.wake !== wake) return;
      const card = state.activeSession;
      if (!card || String(card.id || '') !== wake.sessionId || deps.isLive(card) || wakeFailureAtOrAfter(card, wake)) return;
      state.wake = null; wake.timer = null;
      deps.status('Still waking — pull to refresh.', '');
      renderDetailControls(card, deps);
    }, stalenessDelay(wake, Date.now()));
  }

  // True when the control status is an error-class line about this session (or any session,
  // when no id is given) — so a transition to live can clear it before the Ready line is written.
  function errorControlStatus(status, sessionId) {
    if (!status || String(status.kind || '') !== 'error') return false;
    if (sessionId && String(status.sessionId || '') !== String(sessionId)) return false;
    return true;
  }

  // Name the computer a wake string talks about — the card's own box (its display name, else the
  // ladder over the registry row: the host parsed from its id, else the fallback word — never the raw
  // id), else this phone's own box, else nothing. `deps.labelInputs(card)` supplies the card facts,
  // the machine rows and this phone's own display name, so no app state is read here.
  function computerName(card, deps) {
    const inputs = deps.labelInputs(card) || {};
    const facts = inputs.facts || {};
    if (facts.name) return facts.name;
    if (!facts.machine) return inputs.selfName || '';
    const row = (inputs.rows || []).find((m) => m && String(m.instanceId || '') === facts.machine);
    // The registry's own name ladder — the box's host, else "another machine".
    // The old short-id/raw-id tiers are gone: an id is never a label.
    const lib = globalThis.CTMMachineLabel;
    return lib ? lib.nameOf(row, lib.ANOTHER) : String((row && row.displayName) || 'another machine');
  }

  function computerLabel(card, deps) {
    return computerName(card, deps) || 'this computer';
  }

  // The Activate target for a deferred (post-restart, no live PTY) placeholder (revive in place).
  function detailActivateTarget(card, deps) {
    if (!deps.isDeferredRestoreSession(card)) return { canActivate: false };
    const sessionId = String(card.sessionId || card.id || card.provisionalId || '').trim();
    if (!sessionId) return { canActivate: false };
    return {
      canActivate: true,
      sessionId,
      ctmSessionId: sessionId,
      agent: deps.mobileResumeAgentType(card) || card.agent || card.provider || '',
      cwd: String(card.cwd || card.project || '').trim(),
      title: deps.detailTitleText(card),
    };
  }

  function detailResumeTarget(card, deps) {
    if (!card || deps.isNativeMemdaSession(card)) return { canResume: false };
    // Deferred placeholder (post-restart, no live PTY) → revive in place via Activate, even when its
    // stale lane/status still reads "running" (it was running when the Mac restarted). Take this
    // branch before the running/needs_user gate below.
    if (deps.isDeferredRestoreSession(card)) return { canResume: false, ...detailActivateTarget(card, deps) };
    if (deps.isActiveCtmRuntimeSession(card)) return { canResume: false };
    const bucket = deps.cardBucket(card);
    const status = deps.normalizedSessionState(card.status);
    if (bucket === 'running' || status === 'running' || bucket === 'needs_you' || status === 'waiting_input' || status === 'waiting') {
      return { canResume: false };
    }
    const caps = deps.cardCapabilities(card);
    const agentType = deps.mobileResumeAgentType(card);
    if (caps.resume === false) return { canResume: false };
    if (caps.resume !== true && !RESUMABLE_AGENTS.includes(agentType)) {
      return { canResume: false };
    }
    const agent = deps.primaryAgentSession(card);
    const sessionId = String(card.sessionId || card.id || card.provisionalId || '').trim();
    const agentSessionId = String(
      card.agentSessionId
      || card.agent_session_id
      || agent?.agentSessionId
      || agent?.agent_session_id
      || ''
    ).trim();
    const providerResumeId = String(
      card.providerResumeId
      || card.provider_resume_id
      || agent?.providerResumeId
      || agent?.provider_resume_id
      || ''
    ).trim();
    const resumeLookupId = sessionId || providerResumeId || agentSessionId;
    if (!resumeLookupId) return { canResume: false };
    return {
      canResume: true,
      sessionId: resumeLookupId,
      ctmSessionId: sessionId,
      agentSessionId,
      providerResumeId,
      agent: agentType || card.agent || card.provider || '',
      cwd: String(card.cwd || card.project || agent?.project || agent?.projectPath || '').trim(),
      title: deps.detailTitleText(card),
    };
  }

  // Home-row actions that moved here: Dismiss / Restore. The branch-changes button is gone
  // Code review opens from the More tab's Review entry.
  function detailHomeActionsHtml(card, deps) {
    if (!card || !card.id || card._placeholder) return '';
    const esc = deps.esc;
    const dismissed = !!(card.dismissedToIdle || card.dismissedToReady);
    const buttons = [];
    if (dismissed) {
      buttons.push(`<button class="control-btn" type="button" data-detail-restore="${esc(card.id)}" aria-label="${esc(`Restore ${card.title || card.id} to active status`)}">Restore</button>`);
    } else if (deps.statusManuallyDismissibleCard(card)) {
      buttons.push(`<button class="control-btn" type="button" data-detail-dismiss="${esc(card.id)}" aria-label="${esc(`Move ${card.title || card.id} to Recent until the next prompt starts`)}">Dismiss</button>`);
    }
    if (!buttons.length) return '';
    return `<div class="detail-home-buttons">${buttons.join('')}</div>`;
  }

  // The session
  // view's banner slot now renders through the ONE notice foundation (public/m/session-chrome.js) with
  // the short copy — the header already shows the path, agent and title, so a notice never
  // repeats them. The spec is built here and handed to `applyNotice`; when that module is missing
  // (only the bare module in a sandbox), the older markup below is kept as the fallback.
  function renderDetailControls(card, deps) {
    const controls = deps.$('detail-controls');
    if (!controls) return;
    const esc = deps.esc;
    const state = deps.state;
    const sessionActions = deps.$('detail-session-actions');
    if (sessionActions) sessionActions.innerHTML = detailHomeActionsHtml(card, deps);
    const target = detailResumeTarget(card, deps);
    const agentLabel = target.agent ? `${target.agent[0].toUpperCase()}${target.agent.slice(1)}` : 'Agent';
    const location = target.cwd ? ` in ${deps.compactPath(target.cwd)}` : '';
    const name = computerName(card, deps);
    const chrome = globalThis.CTMSessionChrome;
    const notices = chrome && typeof chrome.applyNotice === 'function' ? chrome : null;
    // Deferred placeholder → the asleep/waking notice (revive the saved session in place).
    if (target.canActivate) {
      const cardWaking = String(card.lifecycleState || card.lifecycle_state || '') === 'waking';
      const watched = wakeIsYoung(state.wake, card, Date.now()); // A young, stale wake keeps the waking banner up
      const waking = cardWaking || watched;
      const status = state.controlStatus?.sessionId === card.id ? state.controlStatus : {};
      // A control this token cannot use renders disabled and names the missing access (see the button).
      const phonePolicy = deps.phonePolicy;
      const scopeHint = phonePolicy.phoneCan(state.auth, 'activate') ? '' : phonePolicy.phoneScopeHint('respond', state.auth?.tokenLabel || '');
      if (notices) {
        notices.applyNotice(controls, {
          tone: 'info',
          variant: 'banner',
          spinner: waking,
          title: waking ? `Waking on ${computerLabel(card, deps)}…` : `Asleep on ${computerLabel(card, deps)}`,
          detail: waking ? "It'll be ready in a moment." : 'Sending a message activates it first.',
          status: { id: 'detail-control-status', role: 'status', kind: status.kind || '', text: status.text || '' },
          notes: scopeHint ? [{ id: 'detail-activate-scope-hint', role: 'note', text: scopeHint }] : [],
          actions: [{
            label: waking ? 'Waking…' : 'Activate',
            primary: true,
            attrs: { 'data-detail-activate': true },
            ariaLabel: waking ? (name ? `Waking on ${name}` : 'Waking') : (name ? `Activate on ${name}` : 'Activate'),
            title: scopeHint || undefined,
            describedBy: scopeHint ? 'detail-activate-scope-hint' : undefined,
            disabled: waking || state.controlSending || !!scopeHint,
          }],
        }, esc);
        return;
      }
      controls.hidden = false;
      controls.innerHTML = `
        <div class="control-copy">
          <strong>${waking ? `<i class="control-spinner" aria-hidden="true"></i>Waking on ${esc(computerLabel(card, deps))}…` : `Asleep on ${esc(computerLabel(card, deps))}`}</strong>
          <span>${esc(waking
            ? `Starting this ${agentLabel} session${location}. It'll be ready in a moment.`
            : `This ${agentLabel} session needs to be activated on ${computerLabel(card, deps)} before it can run${location}. You can also just send a message — it'll activate first, then deliver.`)}</span>
          <span id="detail-control-status" class="${esc(`control-status ${status.kind || ''}`.trim())}" role="status" aria-live="polite">${esc(status.text || '')}</span>${scopeHint ? `<span id="detail-activate-scope-hint" class="control-status" role="note">${esc(scopeHint)}</span>` : ''}
        </div>
        <button class="control-btn primary" type="button" data-detail-activate${waking || state.controlSending || scopeHint ? ' disabled' : ''}${scopeHint ? ` title="${esc(scopeHint)}" aria-describedby="detail-activate-scope-hint"` : ''}>${waking ? 'Waking…' : `Activate${name ? ` on ${esc(name)}` : ''}`}</button>
      `;
      return;
    }
    if (!target.canResume) {
      if (notices) { notices.applyNotice(controls, null); return; }
      controls.hidden = true;
      controls.innerHTML = '';
      return;
    }
    if (notices) {
      notices.applyNotice(controls, {
        tone: 'info',
        variant: 'banner',
        title: 'Inactive session',
        detail: 'Starts it again in a new terminal.',
        status: { id: 'detail-control-status', role: 'status' },
        actions: [{ label: 'Resume', primary: true, attrs: { 'data-detail-resume': true }, disabled: !!state.controlSending }],
      }, esc);
      return;
    }
    controls.hidden = false;
    controls.innerHTML = `
      <div class="control-copy">
        <strong>Resume inactive session</strong>
        <span>${esc(`Start a new ${agentLabel} terminal from this saved session${location}.`)}</span>
        <span id="detail-control-status" class="control-status" role="status" aria-live="polite"></span>
      </div>
      <button class="control-btn primary" type="button" data-detail-resume${state.controlSending ? ' disabled' : ''}>Resume</button>
    `;
  }

  return Object.freeze({
    RESUMABLE_AGENTS,
    WAKE_STALE_MS,
    computerLabel,
    computerName,
    detailActivateTarget,
    detailHomeActionsHtml,
    detailResumeTarget,
    errorControlStatus,
    holdStaleWake,
    nextWake,
    noteWakeStart,
    renderDetailControls,
    stalenessDelay,
    wakeEpochOf,
    wakeFailureAtOrAfter,
    wakeIsYoung,
  });
});
