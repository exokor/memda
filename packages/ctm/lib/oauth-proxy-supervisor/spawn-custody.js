'use strict';

// The pieces of a FRESH spawn that need no
// module state of their own -- the child's environment, the two secrets on its stdin, the previous exit
// record, and the systemd scope move for the survivor.
//
// They live here, and not in lib/oauth-proxy-supervisor.js, because that file is at its frozen line ceiling
// (lint/file-size-freeze.json:11) and this fix has to add code to it. Precedent: port-holder.js /
// retire-holder.js / stop-custody.js, lib/cloudflare-setup.js -> lib/cloudflare-setup/local.js.
// Every function is the caller's code, moved VERBATIM: the same stderr bytes, the same
// module state, and the same call order as before.

const { readExitRecord, clearExitRecord } = require('../model-proxy/stream-accounting');
const { moveToOwnScope } = require('../systemd-scope');

/**
 * The child's environment. ANTHROPIC_* are scrubbed so the proxy uses the keychain -- the very thing the
 * user is opting into by enabling this proxy, not whatever env vars happen to be set by Memda or other
 * tooling -- and CTM_DATA_DIR is ALWAYS pinned, explicit or canonical, so the child's authority directory
 * is the one the caller that registered a native owner believes it is using.
 *
 * @param {{port:number, resolvedDataDir:string}} args
 * @returns {NodeJS.ProcessEnv}
 */
function childEnvFor({ port, resolvedDataDir }) {
  const childEnv = { ...process.env };
  delete childEnv.ANTHROPIC_API_KEY;
  delete childEnv.ANTHROPIC_AUTH_TOKEN;
  childEnv.OAUTH_PROXY_PORT = String(port);
  childEnv.CTM_DATA_DIR = resolvedDataDir;
  return childEnv;
}

/**
 * Both secret lines travel on stdin, never env/argv -- proxy-cli.js's
 * _readSecretsFromStdin() reads line 1 (admin) and line 2 (caller secret), and the child starts as soon as
 * line 2 ends. Returns the message for the caller's `_lastError`, or null.
 *
 * @param {{child:object, adminSecret:string, clientSecret:string}} args
 * @returns {string|null}
 */
function writeChildSecrets({ child, adminSecret, clientSecret }) {
  try {
    child.stdin.write(`${adminSecret}\n${clientSecret}\n`);
    child.stdin.end();
    return null;
  } catch (err) {
    // expected: the child may exit before stdin flushes on a fast startup failure -- the health probe is
    // the authoritative signal, not this write.
    return `admin secret handoff failed: ${err.message}`;
  }
}

/**
 * What the PREVIOUS proxy was still carrying when it stopped. Read once, immediately
 * before a fresh spawn, and cleared so one exit is reported once; the outcome the supervisor reports
 * afterwards always describes THIS spawn. The read is async (start() stays synchronous); the previous-exit
 * fields answer null until it lands, which is well before the restore_complete row that reads them.
 *
 * @param {{dataDir:string, setRecord:(record:object|null)=>void}} args
 * @returns {Promise<void>}
 */
function readIncomingExitRecord({ dataDir, setRecord }) {
  return readExitRecord({ dataDir })
    .then((record) => { setRecord(record); return clearExitRecord({ dataDir }); })
    .catch((err) => {
      // REPORT: an unreadable record costs the ledger one field, never the boot.
      process.stderr.write(`[oauth-proxy-supervisor] exit record unreadable: ${String(err && err.code || err).slice(0, 80)}\n`);
    });
}

/**
 * On a systemd service host the proxy must leave ctm.service's
 * cgroup or a restart reaps it. Not awaited (the proxy spawns no children); failure is REPORTED, never
 * fatal. tests/survivor-spawn-scope.test.js accepts `_startScopeMove(` as the move at a survivor spawn site.
 *
 * @param {number} pid the detached, unref'd survivor
 * @returns {Promise<void>}
 */
function _startScopeMove(pid) {
  return moveToOwnScope(pid, { label: 'oauth-proxy' }).then((moved) => {
    if (!moved.moved && moved.reason !== 'not-systemd' && moved.reason !== 'disabled') {
      process.stderr.write(`[host-scope] move failed host=oauth-proxy pid=${pid} reason=${moved.reason}\n`);
    }
  });
}

/**
 * Every admin-secret rotation names itself and the branch that caused it. A ROTATED secret no
 * line mentions is unreadable from the journal: the next boot reads `record_missing` -> `admin_rejected`
 * and retires a proxy whose secret had simply moved. `pid` is the CTM
 * that rotated it (this process), `reason` the decision branch, defaulting to a plain spawn.
 *
 * @param {{dataDir:string, reason:(string|null)}} args
 */
function logRotatedSecret({ dataDir, reason }) {
  process.stderr.write(`[oauth-proxy-supervisor] admin secret rotated pid=${process.pid} dataDir=${dataDir} reason=${reason || 'spawn'}\n`);
}

/**
 * The failed-spawn line. A child of THIS decision that exits non-zero without ever
 * having been proven to reach `listen` is the EADDRINUSE/crash shape that used to leave a ROTATED admin
 * secret, no record, and no line saying so -- the journal gap this line exists to close.
 *
 * `listened` is the supervisor's per-child proof that this very child answered `/_health` AT ITS OWN PID
 * (oauth-proxy-supervisor.js::_pollHealth's owned-pid success branch, the same one `waitForHealth` and the
 * post-spawn lead replay pass through). It is NOT a record read at exit time: a stop() unlinks the record
 * and a holder start() adopted and then deliberately retired also exits 143 with its record gone,
 * so a solely record-based test would report a healthy proxy as a failed spawn. Below the caller's
 * superseded-child guard ON PURPOSE: a late exit by a child a newer start() replaced owns none of this.
 *
 * @param {{child:{pid:number}, code:(number|null), listened:boolean, stopping?:boolean, write?:(line:string)=>void}} args
 * @returns {boolean} true when the line was written
 */
function logFailedSpawn({ child, code, listened, stopping = false, write = (line) => process.stderr.write(line) }) {
  if (stopping || code === 0 || listened) return false;
  write(`[oauth-proxy-supervisor] spawn failed before listening pid=${child.pid} code=${code}; admin secret was rotated\n`);
  return true;
}

// `clearExitRecord` is re-exported for the SUPERVISOR's own stop path (`_onProxyGone`: a child that exited
// while `_stopping` clears the record it left), which used to reach it through the supervisor's own require
// of stream-accounting. Moving that require here must not silently drop the other half of the read/clear
// pair -- that omission is exactly what tests-integration/restart-ledger.test.js caught as a late
// `ReferenceError: clearExitRecord is not defined` after its case had already passed.
module.exports = { childEnvFor, writeChildSecrets, readIncomingExitRecord, _startScopeMove, logRotatedSecret, logFailedSpawn, clearExitRecord };
