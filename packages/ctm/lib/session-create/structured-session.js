'use strict';

//
// The ONE pre-PTY create dispatcher: a create request that is not backed by a terminal goes to the
// strategy that owns it. Today those are the Memda transcript session and the DeepSeek Harness ACP
// session (lib/session-create/dsh-session.js); a strategy returns `false` to decline, and a `true`
// means "handled" (a session row was created, or the failure frame was already sent).
//
// server.js's `handleCreate` calls this at the exact line it used to call the Memda strategy, so the
// dispatcher costs no line budget. The Memda strategy keeps its own `configure` call in
// server.js and is reached here through the shared module instance, so this file only has to wire the
// strategy that has no other owner.

const transcript = require('./transcript');
const dshSession = require('./dsh-session');

function configure(getDeps) {
  if (typeof getDeps !== 'function') throw new TypeError('session-create structured requires a dependency getter');
  dshSession.configure(getDeps);
}

async function createStructuredSession(state) {
  return (await transcript.createMemdaSession(state)) || (await dshSession.createDshSession(state));
}

module.exports = { configure, createStructuredSession };
