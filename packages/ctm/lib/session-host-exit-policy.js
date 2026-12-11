'use strict';

// `trigger` distinguishes an explicit 'kill' message
// (today's only caller, default -- semantics byte-for-byte unchanged) from the new
// 'linger' trigger the pool worker asks about when control is lost or a
// {shutdown, intent:'restart'} arrives. For a session with a still-live PTY, 'kill'
// keeps meaning "kill-pty" (real kill request) while 'linger' means "leave it running"
// -- the pool worker does nothing further for that session. Every other state
// (already exiting/exited/absent) is unaffected by which trigger asked, because there
// is no live PTY left to linger for.
function pooledKillAction(state, { trigger = 'kill' } = {}) {
  if (!state) return 'absent';
  if (state.ptyProcess && !state.ptyClosed) return trigger === 'linger' ? 'linger' : 'kill-pty';
  // node-pty has exited, but the 50ms final-output drain still owns the one authoritative
  // parent `exit` notification. Cleaning here would clear that timer and strand the parent as
  // logically live. Let the finalizer send exit and arm ordinary post-exit cleanup instead.
  if (state.ptyClosed && state.exitFinalizeTimer) return 'await-exit-finalize';
  return 'cleanup';
}

module.exports = { pooledKillAction };
