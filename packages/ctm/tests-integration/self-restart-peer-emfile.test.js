'use strict';
// @test-inputs: ../lib/self-restart-peer.js ../lib/hub-bridge-self-restart-op.js ../lib/hub-bridge.js

// The second vantage survives the fault it exists for.
//
// Design basis (MEASURED) — at EMFILE a
// process can still round-trip on a socket it ALREADY holds, while a NEW `net.connect` fails.
// The peer therefore routes the vantage ask box → hub over the hub-bridge CONTROL link the box already has,
// never over a fresh connection.
//
// How this is proved: a child process under a REAL `ulimit -n 64` opens its link to a stub hub in
// the parent FIRST, exhausts its fd table, checks that a new connection really does fail on fd
// exhaustion, and then asks its vantage/lease/incident questions over the link it already had. The
// parent serves those with the REAL op handler (lib/hub-bridge.js#handleRequest through
// lib/hub-bridge-self-restart-op.js) and an INJECTED probe, so the answer that comes back is the
// op's own contract and not a canned string.
//
// Hermetic: every path is under os.tmpdir()/mkdtempSync(); the listener binds kernel-assigned
// port 0 on loopback and is closed, with its sockets, in the same test; no process.env is set at
// module top level.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const hubBridge = require('../lib/hub-bridge');
const { registerSelfRestartOps } = require('../lib/hub-bridge-self-restart-op');

const PEER_MODULE = path.resolve(__dirname, '../lib/self-restart-peer.js');
const BOX_A = 'box-a';
const EXHAUST_ERRNOS = ['EMFILE', 'ENFILE'];

const CHILD_SCRIPT = `'use strict';
// Runs under \`ulimit -n 64\`. Order matters: open the link, then exhaust, then ask.
const net = require('net');
const fs = require('fs');
const path = require('path');
const { createSelfRestartPeer } = require(process.argv[2]);

const port = Number(process.argv[3]);
const blobDir = process.argv[4];

const sock = net.connect({ host: '127.0.0.1', port });
let buf = '';
const pending = [];
sock.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    const resolve = pending.shift();
    if (resolve) resolve(JSON.parse(line));
  }
});
sock.on('error', () => { /* the harness reads settle(); a dead link shows up as no verdict */ });

function rpc(op, args) {
  return new Promise((resolve) => {
    pending.push(resolve);
    sock.write(JSON.stringify({ op, args }) + '\\n');
  });
}

(async () => {
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });

  // Exhaust the fd table with a REGULAR-file leak, so the fds are real descriptors.
  const blob = path.join(blobDir, 'blob.bin');
  fs.writeFileSync(blob, 'x');
  const leaked = [];
  let exhaustErr = '';
  for (;;) {
    try { leaked.push(fs.openSync(blob, 'r')); } catch (err) { exhaustErr = (err && err.code) || 'error'; break; }
  }

  // A connection opened NOW must fail: that is the fault this check exists for.
  const newConnect = await new Promise((resolve) => {
    let probe;
    try { probe = net.connect({ host: '127.0.0.1', port }); }
    catch (err) { resolve((err && err.code) || 'error'); return; }
    probe.once('connect', () => { probe.destroy(); resolve('connected'); });
    probe.once('error', (err) => { probe.destroy(); resolve((err && err.code) || 'error'); });
  });

  const peer = createSelfRestartPeer({
    call: (req) => rpc(req.op, req.args),
    listHubs: () => [{ hubInstanceId: 'hub-one', hubDisplayName: 'hub-one' }],
    now: Date.now,
    deadlineMs: 8000,
  });

  const vantage = await peer.askVantage({ cause: 'fd_exhausted' });
  const lease = await peer.askLease({ cause: 'fd_exhausted', restartId: 'r-emfile' });
  const incident = await peer.reportIncident({ key: 'box-a:fd_exhausted', trigger: 'fd_exhausted', evidence: { fd: { soft: 64 } } });

  process.stdout.write(JSON.stringify({ exhaustErr, leaked: leaked.length, newConnect, vantage, lease, incident }) + '\\n', () => process.exit(0));
})().catch((err) => {
  process.stdout.write(JSON.stringify({ fatal: (err && err.stack) || String(err) }) + '\\n', () => process.exit(3));
});
`;

/**
 * Run the child and collect its streams. It must be ASYNC spawn, never `spawnSync`: the stub hub
 * lives in THIS process and has to keep serving while the child runs, and `spawnSync` would block
 * this event loop for the child's whole life — the child would ask, get nothing, and report
 * `hub_deadline`, proving nothing about the link.
 */
function runChild(args, env) {
  return new Promise((resolve) => {
    const child = spawn('bash', args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => resolve({ status: -1, signal: null, stdout, stderr: `${stderr}\n${err.message}` }));
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

test('at EMFILE the vantage answer still arrives over the link opened before exhaustion', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ss-emfile-'));
  const dataDir = path.join(dir, 'data');
  const childPath = path.join(dir, 'child.js');
  fs.writeFileSync(childPath, CHILD_SCRIPT);

  hubBridge._resetForTests();
  hubBridge.configure({
    now: () => Date.now(),
    getMirrorSessionMachine: () => null,
    getLinkStore: () => ({ live: () => null }),
  });
  registerSelfRestartOps(hubBridge, {
    dataDir,
    probe: async () => ({ ok: false, code: 'ECONNRESET', url: 'http://box-a.example.invalid:1' }),
    listMachines: () => [{ instanceId: BOX_A, url: 'http://box-a.example.invalid:1', lastSeenAt: 1_764_000_000_000 }],
  });

  const sockets = new Set();
  let rid = 0;
  const incidents = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => { /* the child may die mid-reply; the harness owns the report */ });
    let buf = '';
    let chain = Promise.resolve();
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const req = JSON.parse(line);
        rid += 1;
        // The REAL hub path, with the identity riding the LINK — never the frame body.
        chain = chain.then(async () => {
          const reply = await hubBridge.handleRequest(
            { machineInstanceId: BOX_A },
            {
              type: 'hub-bridge-request',
              v: hubBridge.BRIDGE_VERSION,
              rid: `emfile-${rid}`,
              callerSessionId: '',
              op: req.op,
              args: req.args,
            },
            () => {},
          );
          if (String(req.op) === 'selfRestart.incident') incidents.push(reply);
          socket.write(`${JSON.stringify(reply)}\n`);
        }).catch(() => { /* a broken pipe after a reply is the child exiting; nothing to report here */ });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      runChild(
        ['-c', 'ulimit -n 64; exec "$NODE" "$1" "$2" "$3" "$4"', 'self-restart-peer-emfile', childPath, PEER_MODULE, String(port), dir],
        { ...process.env, NODE: process.execPath },
      ).then((res) => {
        try {
          assert.equal(res.status, 0, `child exited ${res.status}${res.signal ? ` (${res.signal})` : ''}\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
          const out = JSON.parse(res.stdout.trim().split('\n').pop());
          assert.equal(out.fatal, undefined, `child fatal: ${out.fatal}`);

          assert.ok(EXHAUST_ERRNOS.includes(out.exhaustErr), `the child reached fd exhaustion (${out.exhaustErr})`);
          assert.ok(out.leaked > 40, `the child leaked ${out.leaked} descriptors`);
          assert.equal(out.newConnect, 'EMFILE', 'a NEW connection at exhaustion fails EMFILE (measured)');

          // The answer travelled over the socket opened BEFORE exhaustion, through the real op handler.
          assert.equal(out.vantage.verdict, 'confirmed', JSON.stringify(out.vantage));
          assert.equal(out.vantage.hubs.length, 1);
          assert.equal(out.vantage.hubs[0].reached, false);
          assert.equal(out.vantage.hubs[0].code, 'ECONNRESET', 'the injected probe\'s verdict came back verbatim');
          assert.equal(out.vantage.hubs[0].url, 'http://box-a.example.invalid:1');

          // The lease and the incident ride the same link.
          assert.equal(out.lease.verdict, 'granted', JSON.stringify(out.lease));
          assert.equal(out.incident.acked, true, JSON.stringify(out.incident));

          // And the incident really landed in the hub's own store.
          assert.equal(incidents.length, 1);
          const stored = path.join(dataDir, 'self-restart', 'incidents', `${BOX_A}.json`);
          assert.ok(fs.existsSync(stored), `the incident was stored at ${stored}`);
          assert.equal(JSON.parse(fs.readFileSync(stored, 'utf8')).machineId, BOX_A);
          resolve();
        } catch (err) {
          reject(err);
        } finally {
          for (const socket of sockets) socket.destroy();
          server.close();
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }, (err) => {
        for (const socket of sockets) socket.destroy();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
        reject(err);
      });
    });
  });
});
