'use strict';

// Memda mirror of packages/ctm/tests/helpers/server-fixture.js's
// `_reservedPorts()/_pickPort()`.
//
// A test file that boots an in-process server for a CHILD process to connect
// to needs a port number BEFORE the child spawns. The naive way to get one --
// `net.createServer().listen(0)`, read `.address().port`, `close()`, then use
// the freed number later -- is a probe-then-discard TOCTOU: between close()
// and the later bind, any other process on the host (another test file, the
// scheduler's next fixture, an unrelated dev server) can grab the same
// ephemeral port. That is rule H-8 (listen-zero-probe) in tools/test-hygiene-lint.js.
//
// The fix: never let a chosen port sit idle. Two supported shapes --
//   1. `pickPort()` returns a port already leased to this test file by the
//      scheduler (CTM_TEST_RESERVED_PORTS) when one is available -- no bind at
//      all, so there's nothing to race.
//   2. When no lease is available (this file invoked directly, outside the
//      scheduler), `pickPort()` binds an OS ephemeral port and hands the SAME
//      listening handle back to the caller instead of closing it -- the caller
//      uses that handle (or the number, immediately) rather than being given
//      just a number to rebind later. `pickPortNumber()` is the convenience
//      wrapper for the (rarer, but sometimes unavoidable -- e.g. a port that
//      must be told to a child on its command line before anything can bind
//      it) case where only the number is needed; it still prefers a lease
//      first and only falls back to bind+immediately-close as a last resort,
//      matching the CTM helper's `_pickPort()` shape exactly.
//
// Usage:
//   const { pickPort, pickPortNumber, reservedPorts } = require('./reserved-ports');
//   const { port, server } = await pickPort(); // server is a live net.Server
//   // ... hand `port` to the child, THEN close `server` right before/at the
//   // point the child (or your own in-process server) takes over the port.

const net = require('node:net');

const _usedPorts = new Set();

function reservedPorts() {
  return String(process.env.CTM_TEST_RESERVED_PORTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
}

// Returns { port, server }. `server` is `null` when the port came from a
// lease (nothing was bound -- there's nothing to close). When `server` is
// non-null it is ALREADY LISTENING on `port`; the caller must not discard it
// without something taking over that port immediately (a child inheriting
// it, or the caller closing it right before its own bind) -- see the module
// doc comment above for why an intervening gap is exactly the bug this
// helper exists to prevent.
function pickPort() {
  for (const port of reservedPorts()) {
    if (!_usedPorts.has(port)) {
      _usedPorts.add(port);
      return Promise.resolve({ port, server: null });
    }
  }
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      _usedPorts.add(port);
      resolve({ port, server: probe });
    });
  });
}

// Convenience wrapper for callers that only need the number (e.g. to put on a
// child's command line before the child itself binds it). Prefers a lease
// (no bind at all); only when no lease exists does it fall back to
// bind-then-immediately-close -- the same trade-off the CTM `_pickPort()`
// makes, and no worse than that helper, but `pickPort()` above is strictly
// safer when a live handle can be used instead. Reach for this only when the
// port number must exist before anything can bind it.
async function pickPortNumber() {
  const { port, server } = await pickPort();
  if (!server) return port;
  await new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  return port;
}

module.exports = { reservedPorts, pickPort, pickPortNumber };
