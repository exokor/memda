'use strict';

// The raw-loopback-socket ATTRIBUTION that fills the session-links ledger's caller column — the /proc
// process-tree walk, the non-descendant/unattributed cases, and the LIVE-socket
// preference over the portless snapshot.
//
// This is the integration half of the ledger's contract, in tests-integration/ because it spawns real
// `process.execPath` children, binds a real loopback TCP port, and opens the production db ladder — the
// signals the tier-placement lint reads as integration/e2e. The store, read-route, the input GATE,
// listener-payload and darwin-seam cases (no process, no port, no `require('../db')`) stay in
// tests/session-links.test.js.
//
// Hermetic: no port is ever bound on 3456/3457, no CTM instance is started or restarted, and every rig
// is reaped by OPEN_RIGS' `after`. The darwin socket table / process table case is answered on this
// linux box only through the `platform` + `launch` seams, so it needs no process and stays in the
// unit-tier file.
// @test-inputs: ../lib/peer-process.js

const assert = require('node:assert/strict');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { after, describe, it } = require('node:test');

const peerProcess = require('../lib/peer-process');
const { withClonedDb } = require('../tests/helpers/temp-db');

const IS_LINUX = process.platform === 'linux';

/** A loopback ws + request snapshot, the shape server/init/08.js builds. */
function loopbackWs({ origin = '' } = {}) {
  const headers = {};
  if (origin) headers.origin = origin;
  return { auth: { source: 'loopback' }, _ctmRequest: { headers, socket: {} } };
}

// ------------------------------------------------------------------------------------------------
// The process-tree rig: a real "session PTY" stand-in whose GRANDCHILD opens a real loopback TCP
// connection and writes its own pid down the wire. The test process is the server.
// ------------------------------------------------------------------------------------------------
async function startRig() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const accepted = new Promise((resolve) => server.once('connection', resolve));
  const clientSource = [
    "const net = require('node:net');",
    `const s = net.connect(${port}, '127.0.0.1', () => { s.write(String(process.pid)); });`,
    "s.on('error', () => process.exit(1));",
    'setInterval(() => {}, 1000);',
  ].join(' ');
  const childSource = [
    "const { spawn } = require('node:child_process');",
    `const g = spawn(process.execPath, ['-e', ${JSON.stringify(clientSource)}], { stdio: ['ignore', 'ignore', 'inherit'] });`,
    'g.on("exit", () => process.exit(0));',
  ].join(' ');
  const child = spawn(process.execPath, ['-e', childSource], { stdio: ['ignore', 'ignore', 'inherit'] });
  const sock = await accepted;
  const grandchildPid = await new Promise((resolve) => {
    let buffer = '';
    sock.on('data', (chunk) => {
      buffer += String(chunk);
      const trimmed = buffer.trim();
      if (trimmed) resolve(Number(trimmed));
    });
  });
  return {
    sock,
    childPid: child.pid,
    grandchildPid,
    close() {
      try { sock.destroy(); } catch { /* expected: the rig is shutting down; a dead socket is fine */ }
      try { child.kill('SIGKILL'); } catch { /* expected: the child may already have exited */ }
      try { server.close(); } catch { /* expected: the server is closing anyway */ }
    },
  };
}

const OPEN_RIGS = [];
after(() => { for (const rig of OPEN_RIGS.splice(0)) rig.close(); });

// ================================================================================================
// Integration half — the v98 table on the REAL core file, through the production resolver
// ================================================================================================
//
// The unit-tier file proves the DDL, its idempotence and the boot catalog against in-memory handles;
// this case opens the REAL db.js ladder on a cloned store and asserts the production resolver sees the
// table. It lives in this tier because a literal `require('../db')` in a unit-tier file is the
// tier-placement lint's `requires-heavy-module` signal.

describe('the v98 table exists on the REAL core file through the production resolver', () => {
  it('creates the table on the REAL core file through the production resolver', async () => {
    await withClonedDb(async () => {
      // eslint-disable-next-line global-require
      const dbModule = require('../db');
      const coreDb = dbModule.dbFor('session_links');
      assert.equal(coreDb.prepare("SELECT name FROM sqlite_master WHERE name = 'session_links'").get().name, 'session_links');
    });
  });
});

// ================================================================================================
// Raw loopback socket attribution
// ================================================================================================

describe('a grandchild of a registered session pid is attributed (linux /proc)', { skip: !IS_LINUX ? 'linux-only process tree walk' : false }, () => {
  it('resolves the connecting GRANDCHILD and names the registered session from the walk', async () => {
    const rig = await startRig();
    OPEN_RIGS.push(rig);
    try {
      const resolved = await peerProcess.resolveLoopbackPeerPid(rig.sock);
      assert.equal(resolved.method, 'proc', 'the linux resolver answers with the /proc method');
      assert.equal(resolved.pid, rig.grandchildPid,
        `the connecting grandchild (${rig.grandchildPid}) is the resolved peer, not the test process (${process.pid})`);

      const map = new Map([[rig.childPid, 'sess-fake-pty']]);
      const ancestor = await peerProcess.nearestSessionAncestor(resolved.pid, map);
      assert.deepEqual(ancestor, { pid: rig.childPid, sessionId: 'sess-fake-pty' });

      // ...and the whole door: the ws is attributed to that session and the link names it.
      const ws = loopbackWs();
      ws._ctmRequest.socket = rig.sock;
      const attribution = await peerProcess.attributeWs(ws, ws._ctmRequest, { getSessionPidMap: async () => map });
      assert.deepEqual(attribution, { callerSessionId: 'sess-fake-pty', method: 'proc', ms: attribution.ms });
      assert.ok(Number.isFinite(attribution.ms) && attribution.ms >= 0);

      const written = [];
      const link = await peerProcess.recordLinkForSocket({
        ws, targetSessionId: 'the-new-session', kind: 'spawn', via: 'ws_create',
        record: async (row) => { written.push(row); return { inserted: true, row }; },
        getSessionPidMap: async () => map, machineId: 'machine-1',
      });
      assert.equal(link.row.callerSessionId, 'sess-fake-pty', 'the create link names the resolved caller');
      assert.equal(link.row.attribution, 'proc');
      assert.equal(link.row.kind, 'spawn');
      assert.equal(link.row.via, 'ws_create');
      assert.equal(written.length, 1);
    } finally {
      rig.close();
    }
  });
});

describe('a non-descendant is recorded as an unattributed caller, and nothing is refused', () => {
  it('gives callerSessionId null, writes an empty caller with attribution none, and refuses nothing', async () => {
    const rig = await startRig();
    OPEN_RIGS.push(rig);
    try {
      // The map holds a pid that is not this connection's ancestor: the walk finds no session.
      const map = new Map([[2147483646, 'sess-not-an-ancestor']]);
      const resolved = await peerProcess.resolveLoopbackPeerPid(rig.sock);
      assert.equal(resolved.pid, rig.grandchildPid, 'the peer is still resolved — it is simply not a session');
      assert.equal(await peerProcess.nearestSessionAncestor(resolved.pid, map), null);

      // The door, through a resolver SPY: "the resolution itself still succeeded" is proven by the spy
      // running exactly once and returning the real peer pid — NOT by the answer's `method`, which
      // fixes to 'none' whenever no caller session is named: the recorded fact is
      // `caller=''`, `attribution='none'`, and a probe that succeeded but named nobody is exactly that.
      let resolveCalls = 0;
      const spyResolvePid = async (socket) => { resolveCalls += 1; return peerProcess.resolveLoopbackPeerPid(socket); };
      const ws = loopbackWs();
      ws._ctmRequest.socket = rig.sock;
      const attribution = await peerProcess.attributeWs(ws, ws._ctmRequest, {
        getSessionPidMap: async () => map, resolvePid: spyResolvePid,
      });
      assert.equal(resolveCalls, 1, 'the resolution ran, exactly once, and succeeded');
      assert.equal(attribution.callerSessionId, null, 'no session is named');
      assert.equal(attribution.method, 'none', "no caller session is recorded as attribution 'none'");

      const written = [];
      const link = await peerProcess.recordLinkForSocket({
        ws, targetSessionId: 'target-1', kind: 'drive', via: 'ws_input',
        record: async (row) => { written.push(row); return { inserted: true, row }; },
        getSessionPidMap: async () => map, machineId: 'machine-1',
      });
      assert.equal(written.length, 1, 'the link IS recorded — nothing is refused');
      assert.equal(link.row.callerSessionId, '');
      assert.equal(link.row.attribution, 'none');
      assert.equal(link.row.kind, 'drive');
      assert.equal(link.row.via, 'ws_input');
    } finally {
      rig.close();
    }
  });

  it('drops the caller==target case (a session driving itself is not a link)', async () => {
    const ws = loopbackWs();
    const written = [];
    const link = await peerProcess.recordLinkForSocket({
      ws, targetSessionId: 'same-session', kind: 'drive', via: 'ws_input',
      record: async (row) => { written.push(row); return { inserted: true, row }; },
      getSessionPidMap: async () => new Map([[4242, 'same-session']]),
      resolvePid: async () => ({ pid: 4242, method: 'proc', ms: 1 }),
    });
    assert.equal(link, null);
    assert.equal(written.length, 0);
  });
});

describe('the attribution seam is handed the LIVE socket, not the portless snapshot', { skip: !IS_LINUX ? 'linux-only process tree walk' : false }, () => {
  it('resolves through ws._socket (which carries the ports) and names the caller', async () => {
    const rig = await startRig();
    OPEN_RIGS.push(rig);
    try {
      const map = new Map([[rig.childPid, 'sess-live']]);
      // Exactly the production shape: server/init/08.js keeps only `remoteAddress` in the snapshot's
      // `socket`, while the live `ws._socket` is the accepted net.Socket with its ephemeral ports.
      const ws = loopbackWs();
      ws._socket = rig.sock;
      ws._ctmRequest.socket = { remoteAddress: '127.0.0.1' };
      const handed = [];
      const attribution = await peerProcess.attributeWs(ws, ws._ctmRequest, {
        resolvePid: async (sock) => { handed.push(sock); return peerProcess.resolveLoopbackPeerPid(sock); },
        getSessionPidMap: async () => map,
      });
      assert.equal(handed.length, 1, 'the resolver ran once');
      assert.equal(handed[0], rig.sock, 'the resolver was handed the LIVE socket, by identity');
      assert.ok(Number.isInteger(handed[0].remotePort) && handed[0].remotePort > 0, '...which carries the client port');
      assert.equal(attribution.method, 'proc', 'the /proc walk answers');
      assert.equal(attribution.callerSessionId, 'sess-live', 'the caller is named from the live socket');
    } finally {
      rig.close();
    }
  });

  it('the portless snapshot ALONE can never name a caller — the reason the live socket is preferred', async () => {
    const ws = loopbackWs();
    ws._socket = null; // no live socket (already closed / synthetic): the snapshot is the only fallback
    ws._ctmRequest.socket = { remoteAddress: '127.0.0.1' }; // byte-for-byte what 08.js snapshots
    let handed = 'unset';
    const attribution = await peerProcess.attributeWs(ws, ws._ctmRequest, {
      resolvePid: async (sock) => { handed = sock; return peerProcess.resolveLoopbackPeerPid(sock); },
      getSessionPidMap: async () => new Map([[4242, 'never']]),
    });
    assert.equal(handed, ws._ctmRequest.socket, 'with no live socket the snapshot is the documented fallback');
    assert.equal(attribution.method, 'none', 'a snapshot with no remotePort resolves to nothing');
    assert.equal(attribution.callerSessionId, null);
  });
});
