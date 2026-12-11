// Synthetic pre-fix function declarations for the red-first proofs in
// packages/ctm/tests-integration/active-session-collapse.test.js.
//
// This file is a hand-written reconstruction of the two functions as they looked
// before the lifecycle-chip unit fix and the
// activeSessionLastActivityMs type fix: the same two `function` statements, with
// no surrounding HTML and no other legacy helper.
//
// Why it is checked in: the proofs used to materialize the pre-fix source at run
// time with a historical git lookup. The OSS export ships a synthetic Git
// repository that does not contain the historical object, so a runtime historical
// lookup made these gate tests fail on export hosts.
//
// How it is used: the test loads the CURRENT renderer harness and then runs this
// file in that harness's `vm` context. Top-level function declarations in a vm
// script land on the context's global object, so the two declarations here
// replace the fixed working-tree versions for the RED side only; the GREEN side
// keeps the current renderer, untouched.
//
// The reconstructed bodies call helpers that still exist in the current harness
// (sessionLifecycleView, _lifecycleCompactMemory, escHtml,
// activeSessionAgentOutputAtMs), so no other legacy declaration is needed.

function sessionLifecycleChipHtml(session) {
  const view = sessionLifecycleView(session);
  let label = '';
  let cssState = view.state;
  if (view.parked) {
    cssState = 'parked';
    label = `parked${view.idleMin ? ' · ' + view.idleMin + 'm' : ''}`;
  } else if (view.deferred) {
    cssState = 'deferred';
    label = 'deferred';
  } else if (view.exited) {
    cssState = 'exited';
    label = 'exited';
  } else if (view.frozen) {
    cssState = 'frozen';
    label = 'frozen';
  } else if (view.state === 'waking') {
    label = 'waking';
  } else if (view.state === 'parking') {
    label = 'parking';
  } else {
    const parts = [];
    if (view.idleMin > 0) parts.push(view.idleMin >= 60 ? Math.floor(view.idleMin / 60) + 'h' : view.idleMin + 'm');
    const memory = _lifecycleCompactMemory(view.rssMB);
    if (memory) parts.push(memory);
    label = parts.join(' · ') || 'live';
    cssState = 'live';
  }
  const rolloutSize = view.rolloutBytes >= 500 * 1024 * 1024
    ? _lifecycleCompactMemory(view.rolloutBytes / (1024 * 1024))
    : '';
  if (rolloutSize) label += ` · ${rolloutSize}`;
  const titleParts = [view.parked
    ? `Parked${view.parkReason ? ': ' + view.parkReason : ''}; wakes on input`
    : (view.deferred ? 'Boot-deferred; starts on input'
    : (view.exited ? 'Process exited'
    : (view.frozen ? 'Paused while idle; resumes on focus or input' : ('Lifecycle: ' + view.state))))];
  if (!view.exited && view.idleMin != null) titleParts.push('Idle: ' + view.idleMin + ' min');
  if (view.rssMB > 0) titleParts.push('Process tree RSS: ' + Math.round(view.rssMB) + ' MB');
  if (rolloutSize) titleParts.push('Rollout: ' + rolloutSize);
  if (view.pinned) titleParts.push('Pinned; automatic parking disabled');
  return `<span class="session-lifecycle-chip ${escHtml(cssState)}${view.pinned ? ' pinned' : ''}" title="${escHtml(titleParts.join(' · '))}">${escHtml(label)}</span>`;
}

function activeSessionLastActivityMs(s) {
  return activeSessionAgentOutputAtMs(s) || s?.meta?.lastActivity || s?.meta?.createdAt || 0;
}
