'use strict';

// The CLI half of oauth-proxy.js.
// It lives here so oauth-proxy.js stays inside its hard 1500-line ceiling, and nothing in this file is
// reachable from an embedded start() -- only from `node oauth-proxy.js`.
//
// Two ways in, distinguished by ONE thing: whether there is an IPC channel.
//   * the supervisor spawns the proxy with the admin secret on STDIN: read one line, start
//     serving, and the secret is only ever used for the loopback admin calls above;
//   * a PREDECESSOR performing an upgrade handoff spawns it with an `ipc` channel and no stdin
//     at all (`stdio: ['ignore', logFd, logFd, 'ipc']`): the three `handoff/v1*` messages carry the two
//     listening sockets, the admin secret and the memory-only token state, and this process is the
//     SUCCESSOR. It publishes its own identity and answers `ready` -- the predecessor stops accepting
//     only after that answer, which is why the answer is sent from start(), not from here.

// The lifecycle-line identity prefix. It is DEFINED in handoff.js -- the module both
// oauth-proxy.js and this CLI already load -- and re-exported below; see handoff._lp's comment for why
// it does not live here (oauth-proxy.js is at its 1500-line ceiling and must not require this CLI).
const { _lp } = require('./handoff');
// The stop this CLI reacts to is the platform seam's shutdown request.
const { onShutdownRequest, supportsGracefulSignal } = require('@memda/shared/platform/process-tree.js');

const LOOPBACK_HOST = '127.0.0.1';
const LOOPBACK_REFUSAL_EXIT_CODE = 78;
const STARTUP_FAILURE_EXIT_CODE = 1;
const SIGTERM_EXIT_CODE = 143;

// Test seam: truthy => the successor does everything a successor does EXCEPT send `ready`, so
// a test can observe the predecessor's bounded wait from outside both processes. It is read through a
// local `env` binding -- the shape lib/hermetic-agent-launch-guard.js uses for its own test-only
// switches -- and it reaches a successor because the supervisor's `childEnv = { ...process.env }` and the
// predecessor's `env: process.env` both pass it through. There is no operator flag here.
function _holdReadyFlag(env = process.env) {
  return String(env.CTM_TEST_HANDOFF_SUCCESSOR_HOLD_READY || '') === '1';
}

/**
 * Test seam: the CLI is the ONLY caller that arms the proxy's own linger timer, and this is its
 * idle window. It is read through a local `env` binding, exactly like `_holdReadyFlag` above, so a child
 * spawned by a test can be observed leaving its window in about a second instead of fifteen minutes; the
 * production value comes from handoff.js (`PROXY_LINGER_MS`, === HOST_LINGER_MS). No operator flag, and
 * no production path ever sets this.
 */
function _lingerMsFlag(env = process.env, handoff) {
  const raw = Number(env.CTM_TEST_PROXY_LINGER_MS);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : handoff.PROXY_LINGER_MS;
}

/** The CLI's bind host, resolved once from the environment exactly as it always was. */
function _resolveHost(env = process.env) {
  const raw = env.OAUTH_PROXY_HOST;
  return typeof raw === 'string' && raw.length > 0 ? raw : LOOPBACK_HOST;
}

// ── Stdin secrets (CLI mode only) ───────────────────────────
// Reads up to TWO lines from stdin at process start. Never env, never argv.
//   line 1 = the admin secret   (authenticates CTM -> proxy on /_admin/...)
//   line 2 = the legacy caller secret (authenticates the legacy OAuth relay's callers)
//
// The framing is BACKWARD-SAFE in both directions, and that is why it is one write and not a
// handshake: the supervisor writes both lines in ONE write() and then ends stdin, so a reader that
// stops after line 1 (any build before this change) still gets the admin secret unchanged; and a writer that
// sends only line 1 (an older CTM adopting a newer proxy) leaves the caller secret unset, which
// refuses every legacy request rather than falling back to one.
//
// The reader must therefore never WAIT for a second line: a single-line writer that holds stdin open
// is a real (legacy) caller -- tests included -- and blocking on it would mean the proxy never
// starts. A complete line is settled as soon as it is on the wire: two complete lines settle
// immediately; one complete line settles on the next turn, which is after any continuation of the same
// write has landed in the buffer. Nothing here can hang the process.
function _readSecretsFromStdin(input = process.stdin) {
  return new Promise((resolve) => {
    if (!input || input.isTTY) {
      resolve({ adminSecret: null, clientSecret: null });
      return;
    }
    let buffer = '';
    let settled = false;
    let waitingForMore = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      input.removeListener('data', onData);
      input.removeListener('end', settle);
      input.removeListener('close', settle);
      const lines = buffer.split('\n');
      resolve({
        adminSecret: (lines[0] || '').trim() || null,
        clientSecret: (lines[1] || '').trim() || null,
      });
    };
    function onData(chunk) {
      buffer += String(chunk);
      // 'a\nb\n' splits into ['a', 'b', '']: both lines are complete, which is the normal path (CTM
      // writes the pair in ONE write) and costs no turn at all.
      if (buffer.split('\n').length >= 3) {
        settle();
        return;
      }
      // One line (or none) so far. Give the same write one more turn to be delivered before settling,
      // so a split delivery cannot silently drop the second line -- and never wait longer than that.
      if (!waitingForMore && buffer.includes('\n')) {
        waitingForMore = true;
        setImmediate(settle);
      }
    }
    input.on('data', onData);
    input.once('end', settle);
    input.once('close', settle);
  });
}

/** The admin-secret half alone, for callers (and tests) that only care about that one value. */
function _readAdminSecretFromStdin(input = process.stdin) {
  return _readSecretsFromStdin(input).then((secrets) => secrets.adminSecret);
}

/**
 * Record the exit, say it once, then leave. Semantics are unchanged -- nothing drains, and
 * 128+15 keeps the supervisor's `code !== 0` classification of a SIGTERM exactly as it is today.
 */
function _installSigtermHandler({ startedContext, streamAccountingMod, instanceRecord, handoff }) {
  // POSIX registers exactly the SIGTERM listener it did before; win32 has no signal, so
  // the supervisor asks through the IPC `platform-shutdown` message (it is only reachable when this
  // process was spawned with an `ipc` channel -- the handoff case; a supervisor-spawned proxy has
  // none, and the supervisor's `killTree` is then the stop that lands -- see oauth-proxy-supervisor).
  const onSigterm = () => {
    const ctx = startedContext();
    if (!ctx) {
      process.exit(SIGTERM_EXIT_CODE);
      return;
    }
    const openStreams = ctx.streamAccounting.count();
    // An explicit stop leaves no record, so the next boot spawns rather than adopts. A
    // PREDECESSOR that is draining a handoff is the one exception: the record on disk already names its
    // successor, and removing it would take the live proxy out of the next boot's reach.
    if (!handoff.isDraining()) instanceRecord.unlinkInstanceRecord({ dataDir: ctx.dataDir });
    streamAccountingMod.writeExitRecord({ dataDir: ctx.dataDir, reason: 'SIGTERM', openStreams })
      .catch((err) => {
        // REPORT: the exit code below still classifies this stop, so a failed write is not fatal.
        console.error(`[model-proxy] exit record not written: ${(err && err.code) || 'unknown'}`);
      })
      .then(() => {
        console.log(`[model-proxy] ${_lp()} exit reason=SIGTERM open_streams=${openStreams}`);
        process.exit(SIGTERM_EXIT_CODE);
      });
  };
  if (supportsGracefulSignal()) process.on('SIGTERM', onSigterm);
  else onShutdownRequest(onSigterm, { signals: ['SIGTERM'] });
}

/**
 * The CLI entry point, called by oauth-proxy.js's `require.main === module` block with its own
 * dependencies injected (so this module never requires oauth-proxy.js back).
 *
 * @param {object} input
 * @param {Function} input.start oauth-proxy.js's start()
 * @param {object} input.streamAccountingMod lib/model-proxy/stream-accounting.js
 * @param {object} input.instanceRecord lib/model-proxy/proxy-instance-record.js
 * @param {object} input.handoff lib/model-proxy/handoff.js
 * @param {Function} [input.startedContext] getter for the context of the server this process started
 * @param {string} [input.loopbackErrorCode] the named refusal code start() rejects with
 */
function run({
  start,
  streamAccountingMod,
  instanceRecord,
  handoff,
  startedContext = () => null,
  loopbackErrorCode = 'EBIND_NOT_LOOPBACK',
} = {}) {
  const host = _resolveHost();
  if (host !== LOOPBACK_HOST) {
    // Refuse before ever touching stdin, so a bad --host/env doesn't hang waiting for an admin
    // secret that will never matter.
    console.error(`[oauth-proxy] ${loopbackErrorCode}: refusing to bind to "${host}" — must be 127.0.0.1`);
    process.exit(LOOPBACK_REFUSAL_EXIT_CODE);
    return;
  }
  const successor = typeof process.send === 'function';
  const startup = successor
    // The successor never reads stdin -- its secret and its data directory arrive in the
    // handoff message, and its listener is a socket it did not open.
    ? handoff.receiveInheritance().then((received) => ({
      host,
      adminSecret: received.inherited.adminSecret,
      // A successor serves the SAME legacy caller secret as the predecessor it took over from. A
      // predecessor from a build without one hands over none; the supervisor wrote the file before asking
      // for the handoff (proxy-instance-record.js ensureClientSecret), so the disk copy is the authority.
      clientSecret: received.inherited.clientSecret || instanceRecord.readClientSecret({ dataDir: received.inherited.dataDir }),
      dataDir: received.inherited.dataDir,
      inherited: { ...received.inherited, state: received.state, holdReady: _holdReadyFlag() },
    }))
    // A TTY, or stdin closing before a line arrived, is not a failure: the process simply serves with no
    // secrets, and its admin + legacy surfaces stay locked. The read itself already resolves nulls in
    // both of those cases, so this tail exists only for an unexpected stdin error.
    : _readSecretsFromStdin()
      .catch((/* expected: no line on stdin -- start with no secrets rather than not at all */) => ({ adminSecret: null, clientSecret: null }));

  startup
    // `lingerMs` is what makes THIS process (and only this one: an embedded start() passes none)
    // leave on its own once CTM has been gone for a full window.
    .then((args) => start({ ...args, lingerMs: _lingerMsFlag(process.env, handoff) }))
    .then(() => {
      if (successor) {
        // The successor outlives the predecessor that spawned it, so the channel it was born
        // with must never be what keeps it alive -- nor may its closure end it. `ready` is already sent.
        try {
          process.channel.unref();
        } catch (err) {
          // expected: nothing to detach when this process has no channel state left to manage.
          void err;
        }
      }
      _installSigtermHandler({ startedContext, streamAccountingMod, instanceRecord, handoff });
    })
    .catch((err) => {
      if (err && err.code === loopbackErrorCode) {
        console.error(`[oauth-proxy] ${err.code}: ${err.message}`);
        process.exit(LOOPBACK_REFUSAL_EXIT_CODE);
        return;
      }
      console.error(`[oauth-proxy] ${_lp()} failed to start: ${err.message}`);
      process.exit(STARTUP_FAILURE_EXIT_CODE);
    });
}

/**
 * The `require.main === module` entry: oauth-proxy.js calls exactly this, so its own CLI seams
 * (start, the accounting/record modules, the SIGTERM context) do not have to be spelled out at the bottom
 * of a file that is at its hard line ceiling. The require is deferred to call time, so loading THIS module
 * never loads oauth-proxy.js back -- and when the proxy is its own main, this module is loaded from
 * inside that same evaluation, by which point oauth-proxy.js's exports are complete.
 */
function runCli() {
  const proxy = require('../../oauth-proxy.js');
  return run({
    start: proxy.start,
    streamAccountingMod: require('./stream-accounting'),
    instanceRecord: require('./proxy-instance-record'),
    handoff: require('./handoff'),
    startedContext: proxy._startedContext,
    loopbackErrorCode: proxy.EBIND_NOT_LOOPBACK,
  });
}

module.exports = {
  run,
  runCli,
  // The lifecycle-line identity prefix, re-exported from handoff.js so a test can pin
  // the format from either side.
  _lp,
  _readSecretsFromStdin,
  _readAdminSecretFromStdin,
  _holdReadyFlag,
  _lingerMsFlag,
  _resolveHost,
};
