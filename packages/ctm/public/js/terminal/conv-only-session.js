'use strict';

// The client capability table (CLIENT_AGENT_CAPABILITIES in index.html,
// reached through _ctmAgentCapsForSession / _clientAgentCaps) is the single source of truth for
// "does this session have a CLI (PTY/xterm) surface at all". dsh is conv-only, so its tab never
// builds an xterm — the rule is capability-driven, never agent-name-driven.
function _sessionClientCapsFor(id) {
  const s = id && state.sessions.get(id);
  if (!s && !id) return null;
  if (typeof _ctmAgentCapsForSession === 'function') {
    try {
      const caps = _ctmAgentCapsForSession(id);
      if (caps) return caps;
    } catch (e) { /* expected: fall through to the session meta */ }
  }
  const meta = (s && s.meta) || {};
  const at = meta.agentType || meta.agent_type || meta.type;
  if (typeof _clientAgentCaps === 'function' && at) return _clientAgentCaps(at);
  return null;
}

function _sessionCliUnavailable(id) {
  const caps = _sessionClientCapsFor(id);
  return !!(caps && caps.surfaces && caps.surfaces.cli && caps.surfaces.cli.available === false);
}

// The conv-only client shape: a `.term-container` (what setSessionView/activateTab expect) with no
// xterm, no PTY bootstrap and no pending attach. `createConversationView`/`setSessionView` mount the
// only surface such a session has.
function _ensureConvOnlySessionClientShape(id, meta) {
  if (!id) return null;
  const existing = state.sessions.get(id);
  if (existing && existing._convOnly === true && existing.container
      && existing.container.classList && existing.container.classList.contains('term-container')) {
    existing.meta = { ...(existing.meta || {}), ...(meta || {}) };
    return existing;
  }
  if (existing) {
    _terminalReleaseSessionAttachmentSources(existing);
    _disposeSessionClientSurface(existing);
  }
  let container = document.getElementById('term-' + id);
  if (!container) {
    container = document.createElement('div');
    document.getElementById('terminal-area').appendChild(container);
  }
  container.className = 'term-container';
  container.id = 'term-' + id;
  container.dataset.sessionId = id;
  setPaneVisible(container, _sessionSurfaceShouldBeVisible(id));
  // The same conversation view createTerminal() mounts inside every terminal container — the only
  // surface a conv-only session has.
  if (typeof createConversationView === 'function' && !container.querySelector('.conversation-view')) {
    const view = createConversationView(id);
    // The composer sits under the view in the container's flex column: the view takes the rest.
    Object.assign(view.style, { height: 'auto', flex: '1 1 auto', minHeight: '0' });
    container.appendChild(view);
  }
  // The composer itself now lives in one place (public/js/terminal/conv-composer.js); conv-only keeps
  // its own MOUNT CONDITION (a CLI-less session, above) and asks the shared module for the element.
  // `respectQueueCap` keeps dsh's "no queue capability ⇒ a second prompt waits" rule — the row is
  // QUEUED as `waiting`, never dropped.
  // `persistDraft:true`: every session gets the per-session draft store, conv-only included.
  if (typeof CTMConvComposer !== 'undefined' && CTMConvComposer) {
    CTMConvComposer.ensure(id, container, { className: 'conv-only-composer', respectQueueCap: true, persistDraft: true });
  }
  const s = {
    ...(existing || {}),
    _id: id,
    meta: { ...((existing && existing.meta) || {}), ...(meta || {}) },
    container,
    term: null,
    fitAddon: null,
    needsTerminal: false,
    needsAttach: false,
    _convOnly: true,
  };
  state.sessions.set(id, s);
  _ensureConvOnlyModelControl(id, container);
  if (typeof setSessionView === 'function') {
    // expected: setSessionView needs a mounted conv view factory; the session surface falls back to
    // the next frame's render, so a throw here is not a lost session.
    try { setSessionView(id, 'conv'); } catch (e) { /* expected: conv surface mounts on the next frame */ }
  }
  return s;
}

// A conv-only tab gets the shared agent composer (AgentUIPrimitives.createComposer, the same
// primitive Memda's composer wraps — now via public/js/terminal/conv-composer.js). Send rides the
// generic submit-prompt path (window.submitPrompt, as the Queue Builder does); Stop is the generic
// interrupt-session the server maps to ACP cancel.
const CONV_ONLY_TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled', 'rejected']);

// A conv-only tab has no `.session-toolbar`, so the shared model chip (the one every
// terminal tab gets) leads the composer's action row; the chip refresh paths find it inside the
// session container (_findSessionModelChip). It needs the registered session, so it mounts after
// state.sessions.set.
function _ensureConvOnlyModelControl(id, container) {
  const actions = container.querySelector(':scope > .conv-only-composer .agent-ui-composer-actions');
  if (!actions || actions.querySelector('.model-switch-control') || typeof createSessionModelControl !== 'function') return;
  const control = createSessionModelControl(id);
  if (control) actions.insertBefore(control, actions.firstChild);
}

function _convOnlyHandleSubmitStatus(msg) {
  const id = msg && msg.id;
  const s = id && state.sessions.get(id);
  if (!s || s._convOnly !== true || !CONV_ONLY_TERMINAL_STATUSES.has(String(msg.status || ''))) return;
  const composer = s.container && s.container.querySelector(':scope > .conv-only-composer');
  if (composer) composer.setRunningState(false, 'queue', false);
}
