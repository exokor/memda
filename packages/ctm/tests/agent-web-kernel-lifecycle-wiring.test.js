'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readSessionCreateSource } = require('./helpers/session-create-source');
const { readLogicalSource } = require('./helpers/source-slice');

// The session-park split: parkSession + its five private helpers moved VERBATIM out of server.js into
// lib/session-park.js, where they read server.js bindings as `_deps.<name>`. The module is
// composed BEFORE server.js (seam prefix stripped, own module.exports tail removed) so the
// `async function parkSession` -> `function _readPerfCertificationLedger` slice below still spans the
// moved park body. (The end marker used to be `_enforceLifecycleCap`, which was deleted with the
// removed live-session count limit; the marker is just the next declaration that follows the moved
// body in the composed text.) Every assertion is otherwise unchanged.
// file-size cap: server.js is the split loader, so its side of the composition is the
// PRE-SPLIT logical program (tests/helpers/session-create-source.js composed the loader verbatim).
const server = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8')
    .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/")
  + '\n' + readLogicalSource('packages/ctm/server.js') + '\n' + readSessionCreateSource();

function section(start, end) {
  const from = server.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = server.indexOf(end, from + start.length);
  assert.ok(to > from, `missing ${end} after ${start}`);
  return server.slice(from, to);
}

test('delete, park, and terminal end-of-life forget Agent Web kernel state', () => {
  assert.match(section('async function _destroySession', 'headlessWorker.refreshStatus'),
    /return deleteSession \? sessions\.delete\(sessionId\) : false/);
  assert.match(section('async function apiDeleteSession', 'async function apiCleanEmptySessions'),
    /deleteCtmSession[\s\S]*agentSessionKernel\.forgetSession/);
  assert.match(section('async function parkSession', 'function _readPerfCertificationLedger'),
    /placeholder[\s\S]*agentSessionKernel\.forgetSession\(session\.id\)/);
  // The options object keeps the delegated-worker keep-in-memory option `{ deleteSession: false }`
  // (present only for worker sessions) and now also carries `expectSession` = the session
  // object this exit captured, so a deferred teardown cannot act on a same-id successor. Both are
  // matched strictly: the exact option expression, then the real `forgetSession` that follows.
  assert.match(section('const completeNormalExit', 'const finishNormalExit'),
    /_destroySession\(runtime\.id, 'process-teardown', \{ \.\.\.\(isWorkerSession \? \{ deleteSession: false \} : \{\}\), expectSession: capturedSession \}\)[\s\S]*agentSessionKernel\.forgetSession\(runtime\.id\)/);
  // The kill body — the
  // `forgetSession` this pins — is now the exported `closeSessionByOwner` (by session id), and
  // `handleKillAsync` is lookup + delegation.
  assert.match(section('function closeSessionByOwner', 'function _safePathForCompare'),
    /agentSessionKernel\.forgetSession\(sessionId\)/);
});

test('parked session wake rehydrates an evicted canonical cache off thread', () => {
  const restore = section('async function _startDeferredRestoreSessionNow', 'function _remainingDeferredRestoreCount');
  assert.match(restore, /hasSessionCache\(task\.session_id\)/);
  assert.match(restore, /_hydrateCanonicalAgentEventCaches\(\[task\.session_id\]\)/);
});
