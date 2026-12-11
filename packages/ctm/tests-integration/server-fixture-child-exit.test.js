'use strict';

// The shared server fixture must (a) observe its CHILD dying at boot instead of
// polling a dead port until the hang guard (which the launcher then kills anonymously),
// and (b) never leave an orphaned fixture server behind holding its leased port when the
// test process is killed without running its 'exit' handler.
//
// The two defects and their evidence live in tests/helpers/server-fixture.js startServer().
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer, pickPort } = require('../tests/helpers/server-fixture');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-child-exit-'));

function dataDirFor(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The child's environment as the OS saw it at exec — never `process.env` of the test
// process, which is what startServer() reads from. Linux only: /proc/<pid>/environ (NUL
// separated). Null on any other platform.
//
// darwin is NOT readable for this child: server.js sets process.title, and on macOS Node
// writes the title over the argv/environ block that `ps eww` reports, so `ps eww -p <pid>`
// shows the title and no environment at all (a title-setting child reports only its title
// over that block; a child that sets no title shows its full env up to 128 KB, detached or
// not; `launchctl procinfo` would read the exec-time environ but requires root).
function readChildEnv(pid) {
  if (process.platform === 'linux') {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    return parseEnv(raw.split('\0'));
  }
  return null;
}

function parseEnv(entries) {
  const env = {};
  for (const entry of entries) {
    const idx = entry.indexOf('=');
    if (idx > 0) env[entry.slice(0, idx)] = entry.slice(idx + 1);
  }
  return env;
}

function hasExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function skipUnlessChildEnvReadable(t) {
  if (process.platform === 'linux') return false;
  t.skip(process.platform === 'darwin'
    ? 'macOS: server.js sets process.title, which overwrites the environ block ps reads (see readChildEnv)'
    : `no /proc environ read on ${process.platform}`);
  return true;
}

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

// The child cannot bind the held port; server.js exhausts its fast EADDRINUSE
// retries and force-exits (lib/server-listeners.js onFatal → process.exit(1)). Before the
// fix the test process polled the dead port until the hang guard; the fixture must instead
// reject promptly, naming the exit, and still carry the child's log tail.
//
// Run in the DEFAULT configuration: the relay-ingress Unix-socket listener still binds in a
// mkdtemp'd dataDir, but the coordinator was taught that relay ingress serves only relay
// traffic, so its `listening` no longer counts as CTM serving — the dead primary port stays
// fatal exactly as if relay were off.
test('startServer rejects with the child exit reason when the leased port is already held', async () => {
  // The holder has to be a port THIS process already owns — `startServer({ port })` refuses an
  // arbitrary literal. It must also be bound ATOMICALLY with the hand-out. A scheduler
  // lease names a bare number nothing holds until the caller binds it, so a sibling in the shared
  // 30000-30999 band can take it in that window — a `listen EADDRINUSE`, where the EADDRINUSE the
  // test manufactures can come from the WRONG binder (its own
  // holder, not the fixture child). Force the fixture's fallback allocator instead: it probes and
  // BINDS a number itself and hands back the still-listening server, which this test adopts
  // as the holder, so nothing sits unbound between the pick and the bind. The cleared lease vars
  // are a copy — `process.env` is never mutated — and `startServer` is handed the port explicitly,
  // so it never re-picks. The same shape is driven by
  // tests-integration/fixture-pickport-race.test.js.
  const { port, server: holder } = await pickPort({
    env: { ...process.env, CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: '' },
  });
  assert.ok(holder, 'the fallback allocator must hand back an already-listening probe to adopt');
  // A bare net.Server has no closeAllConnections() — track the sockets ourselves.
  const sockets = new Set();
  holder.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  try {
    await assert.rejects(
      startServer({ dataDir: dataDirFor('held-port'), port }),
      (err) => {
        assert.match(String(err && err.message), /exited before ready/);
        assert.match(String(err && err.message), /code=\d+ signal=/);
        assert.match(String(err && err.message), /server-fixture log \(last 4000 chars\):/);
        return true;
      },
    );
  } finally {
    // The aborted readiness poll leaves its last in-flight HTTP request sitting on our
    // holder's socket (waitFor stops polling but never cancels the request — tools/wait-for.js
    // is out of scope for this change), and net.Server.close() waits for open connections,
    // so closing without this would hang the test AND leave the process holding a live
    // socket. Drop the sockets first.
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => holder.close(resolve));
  }
});

// A normal boot still works: readiness resolves, the child carries the
// orphan self-reap flag, no fixture listener survives readiness, and stop() reaps the child.
test('a successful startServer carries CTM_EXIT_IF_ORPHANED=1 and stop() still resolves', async (t) => {
  if (skipUnlessChildEnvReadable(t)) return;
  const server = await startServer({ dataDir: dataDirFor('orphan-env') });
  try {
    assert.equal(server.proc.listenerCount('exit'), 0, 'no fixture exit listener may survive readiness');
    assert.equal(server.proc.listenerCount('error'), 0, 'no fixture error listener may survive readiness');
    const childEnv = readChildEnv(server.pid);
    assert.ok(childEnv, 'child environment must be readable');
    assert.equal(childEnv.CTM_EXIT_IF_ORPHANED, '1');
  } finally {
    await server.stop();
  }
  assert.ok(hasExited(server.proc), 'stop() must leave the child reaped');
});

// The orphan flag is a default, not a mandate: a caller that needs the old behaviour
// (e.g. a test that deliberately reparents the child) can still turn it off via `env`.
test('a caller can still override CTM_EXIT_IF_ORPHANED through env', async (t) => {
  if (skipUnlessChildEnvReadable(t)) return;
  const server = await startServer({
    dataDir: dataDirFor('orphan-override'),
    env: { CTM_EXIT_IF_ORPHANED: '0' },
  });
  try {
    const childEnv = readChildEnv(server.pid);
    assert.ok(childEnv, 'child environment must be readable');
    assert.equal(childEnv.CTM_EXIT_IF_ORPHANED, '0');
  } finally {
    await server.stop();
  }
});
