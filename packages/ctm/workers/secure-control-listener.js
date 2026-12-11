'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  createEndpoint,
  endpointFromRecord,
  listenEndpoint,
  serverHandshake,
} = require('@memda/shared/platform/local-endpoint.js');

const ERROR_REPORT_FLUSH_MS = 1000;

// The control endpoint, not a filesystem
// path. POSIX ('unix') keeps today's sequence -- mkdir 0700, chmod 0700, unlink, listen, chmod 0600 --
// synchronously, because a failure there is the caller's fatal path today (a rejected promise would
// turn that exit into an unhandled rejection) and because the existing tests pin that exact order and
// its two stages. win32 ('pipe') delegates to the platform seam: there is no directory to make
// private and no socket file to protect, a failed listen (EADDRINUSE) is fatal rather than worked
// around, and the access boundary is the mutual handshake that `startHostControlServer` runs on every
// accepted socket.
function listenSecureControlServer(server, target, onReady, onFailure, options = {}) {
  const {
    mkdirSync = fs.mkdirSync,
    chmodSync = fs.chmodSync,
    unlinkSync = fs.unlinkSync,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    exit = (code) => process.exit(code),
    platform = process.platform,
  } = options;

  function fail(error, stage) {
    let exited = false;
    let timer = null;
    const exitOnce = () => {
      if (exited) return;
      exited = true;
      if (timer) clearTimeoutFn(timer);
      exit(1);
    };
    let closed = false;
    try {
      server.close();
      closed = true;
    } finally {
      if (!closed) {
        try {
          onFailure(error, stage, exitOnce);
        } finally {
          exitOnce();
        }
      } else {
        let reported = false;
        try {
          timer = setTimeoutFn(exitOnce, ERROR_REPORT_FLUSH_MS);
          onFailure(error, stage, exitOnce);
          reported = true;
        } finally {
          if (!reported) {
            exitOnce();
          }
        }
      }
    }
  }

  // A bare path is a POSIX Unix socket -- every caller before this change, and every POSIX caller
  // after it. An endpoint object is what the platform seam hands a Windows host.
  const endpoint = typeof target === 'string' ? createEndpoint({ socketPath: target, platform }) : target;
  if (endpoint.kind === 'pipe') {
    return listenEndpoint(server, endpoint).then(onReady, (error) => fail(error, 'socket'));
  }

  const socketDir = path.dirname(endpoint.address);
  try {
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    chmodSync(socketDir, 0o700);
  } catch (error) {
    fail(error, 'directory');
    return undefined;
  }
  try { unlinkSync(endpoint.address); } catch { /* expected: no stale socket to remove */ }
  server.listen(endpoint.address, () => {
    try {
      chmodSync(endpoint.address, 0o600);
    } catch (error) {
      fail(error, 'socket');
      return;
    }
    onReady();
  });
  return undefined;
}

// The host-side bootstrap, in one place so the host process itself stays under its
// frozen size. `source` is either the POSIX path the manager has always exported through the
// environment, or an endpoint object -- on win32 a named pipe whose secret arrives in the fork IPC
// init frame (`{ type: 'host-endpoint', endpoint }`), never in an environment variable a session's own
// child processes would inherit.
//
// On a pipe every accepted socket runs the mutual handshake before the first control frame is
// decoded, and a peer that speaks first, proves the wrong secret, or stalls is destroyed with
// nothing handled. On 'unix' the connection handler runs immediately -- exactly as today.
function startHostControlServer(server, source, handlers = {}) {
  const {
    onConnection,
    onReady,
    onFailure,
    onNoEndpoint = () => {},
    awaitEndpoint = false,
    ipc = process,
    whenReady = Promise.resolve(),
    options = {},
  } = handlers;
  let endpoint = typeof source === 'string'
    ? (source ? endpointFromRecord({ socketPath: source }) : null)
    : (source || null);

  // The endpoint is read per connection, so an init frame that arrives after the handoff settles
  // still governs the sockets accepted from then on.
  server.on('connection', (conn) => {
    if (!endpoint || endpoint.kind !== 'pipe') {
      onConnection(conn);
      return;
    }
    serverHandshake(conn, endpoint.secretHex).then(() => onConnection(conn), () => {
      // expected: the seam already destroyed an unauthenticated or stalled peer; nothing is handled
    });
  });

  const listen = () => whenReady.then(() => listenSecureControlServer(server, endpoint, onReady, onFailure, options));
  if (endpoint) {
    listen();
    return;
  }
  // No bootstrap path (the environment carried no path, i.e. win32). `awaitEndpoint` means the manager
  // HAS promised a `host-endpoint` frame over this fork IPC channel, so the host is not ready yet: it
  // must not report one (the manager would write the host record and dial a pipe that does not exist
  // yet, and the post-frame `onReady` would then be the second `ready` of the same boot). Without it,
  // today's behavior -- ready without a control socket -- then adopt one if the manager sends it.
  if (!awaitEndpoint) onNoEndpoint();
  ipc.on('message', (msg) => {
    if (endpoint || !msg || msg.type !== 'host-endpoint' || !msg.endpoint) return;
    endpoint = msg.endpoint;
    listen();
  });
}

module.exports = { ERROR_REPORT_FLUSH_MS, listenSecureControlServer, startHostControlServer };
