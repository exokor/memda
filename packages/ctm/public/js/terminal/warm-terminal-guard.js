'use strict';

// A warm-live terminal build that throws leaves a stub, never a hole. Before this, a throw inside
// createTerminal (e.g. `FitAddon is not defined` when the addon script failed to load) left no
// state.sessions entry, so every later sessions-list pass (~2/s) rebuilt and rethrew, leaking one
// #term-<id> container + Terminal per pass and aborting the whole list pass. The stub carries
// `terminalBuildFailed: true`, which _ensureTerminalSessionClientShape (runtime-20.js) reads to skip
// background rebuilds; only an explicit activation (activateTab's needsTerminal path) retries.
// Loaded before runtime-20.js (its only caller).

/**
 * Build a warm-live terminal for `id` via `build()`; on failure leave a stub, never a hole.
 * Only a THROW from build() is a failure. createTerminalGated (index.html) legitimately returns
 * without a terminal for a conv-only / CLI-unavailable session (it installs the conv-only shape), so a
 * normal return is never reported and never flagged: an entry is kept as-is, and a missing entry gets a
 * plain stub (no hole, no terminalBuildFailed).
 * @param {string} id
 * @param {() => unknown} build   — calls createTerminal(id, { active: false, ... })
 * @returns {boolean} true when state.sessions has an entry for id with a non-null term
 */
function _buildWarmTerminalOrStub(id, build) {
  try {
    build();
  } catch (error) {
    if (!state.sessions.has(id)) {
      const orphan = document.getElementById('term-' + id);
      if (orphan) orphan.remove(); // createTerminal appends the container before it can throw
    }
    try { window.ClientErrors.report('session-terminal-build', error, { sessionId: id }); }
    catch (_) { /* expected: sink absent in harnesses; the stub below is still created */ }
    if (!state.sessions.has(id)) _createTerminalStub(id);
    const stub = state.sessions.get(id);
    if (stub) stub.terminalBuildFailed = true;
    return false;
  }
  const built = state.sessions.get(id);
  if (built) return !!built.term;
  _createTerminalStub(id);
  return false;
}
