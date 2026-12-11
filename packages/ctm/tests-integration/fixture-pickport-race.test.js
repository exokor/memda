'use strict';

// Is the shared server fixture's port fallback a real test-helpers race, or a red herring?
//
// The suspect: `pickPort()`'s fallback (`listen(0)` on 127.0.0.1, then close) only proves a
// number was free a moment ago. Between that close and the caller's bind the port is owned
// by nobody, so the OS may hand the SAME number to a sibling test process's own probe --
// two children, one port, EADDRINUSE for whichever binds second. `_usedPorts` only guards
// re-hand-outs WITHIN one process, so it cannot close a cross-process window.
//
// Evidence the fix must answer:
//   * A cross-process race: two concurrent probe processes can be handed the very same
//     number, and the deterministic form (`pickPortNumber()` -> a sibling binds
//     first -> the intended binder fails) reproduces as EADDRINUSE.
//   * POST-FIX the fallback draws from a private block below the kernel's ephemeral range
//     (31000..32399) recorded in a host-wide allocation file behind an advisory lock, so no
//     two concurrent fixture processes can be handed the same number.
//
// This file drives that race directly. It must always run the FALLBACK path (a leased
// CTM_TEST_RESERVED_PORTS entry would skip it), so the children it spawns clear the lease
// variables and the parent asserts on the raw numbers the children report.
const assert = require('node:assert/strict');
const test = require('node:test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { pickPortNumber, pickPort, startServer } = require('../tests/helpers/server-fixture');

const FIXTURE_PATH = require.resolve('../tests/helpers/server-fixture');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fixture-pickport-race-'));

// The child: probe N numbers through the real helper (fallback path), announce them, then
// bind every one and HOLD it. Holding is what makes the assertion meaningful -- a child that
// bound and exited would free its number for the next round and mask a duplicate.
const CHILD_SOURCE = `
'use strict';
const net = require('node:net');
const { pickPortNumber } = require(${JSON.stringify(FIXTURE_PATH)});
const COUNT = Number(process.argv[2]);
const settleMs = Number(process.argv[3] || 250);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const ports = [];
  for (let i = 0; i < COUNT; i += 1) ports.push(await pickPortNumber());
  process.stdout.write('PICKED ' + ports.join(',') + '\\n');
  // Let every sibling finish probing before anyone binds: this is exactly the window the
  // pre-fix probe-and-close leaves open.
  await sleep(settleMs);
  const held = [];
  const failed = [];
  for (const port of ports) {
    const server = net.createServer();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      held.push(server);
    } catch (err) {
      failed.push(port + ':' + (err && err.code));
    }
  }
  process.stdout.write('BIND ' + (failed.length ? 'FAIL ' + failed.join(' ') : 'OK') + ' n=' + held.length + '\\n');
  // Hold every socket until the parent kills us.
  process.stdin.resume();
})().catch((err) => { process.stdout.write('CHILD_ERROR ' + (err && err.stack || err) + '\\n'); process.exit(1); });
`;

const CHILD_PATH = path.join(SCRATCH, 'pickport-child.js');
fs.writeFileSync(CHILD_PATH, CHILD_SOURCE);

test.after(() => {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

// Children must NOT see a lease, or they would take the lease path and never probe.
function childEnv() {
  const env = { ...process.env, CTM_TEST_RESERVED_PORTS: '', CTM_TEST_SLOT_RESERVATION: '' };
  delete env.CTM_TEST_RESERVED_PORTS;
  delete env.CTM_TEST_SLOT_RESERVATION;
  return env;
}

// Spawn a child and resolve once it has reported its bind result (the child then HOLDS its
// sockets, so its numbers stay owned and a later round cannot be blamed on it). The caller
// kills the returned proc once the whole round has resolved -- killing a child mid-round
// would free its numbers for a still-probing sibling and manufacture a false duplicate.
function runChild(count, settleMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CHILD_PATH, String(count), String(settleMs)], {
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill('SIGKILL');
      reject(new Error(`child did not reach BIND within 20s; output so far:\n${out}`));
    }, 20000);
    proc.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (!settled && /\nBIND /.test(out)) {
        settled = true;
        clearTimeout(timer);
        resolve({ out, proc });
      }
    });
    proc.stderr.on('data', (chunk) => { out += chunk.toString(); });
    proc.once('exit', (code, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`child exited early code=${code} signal=${sig}; output:\n${out}`));
    });
  });
}

function parsePicks(out) {
  const line = out.split('\n').find((l) => l.startsWith('PICKED '));
  if (!line) throw new Error(`no PICKED line in child output:\n${out}`);
  return line.slice('PICKED '.length).trim().split(',').map(Number);
}

function duplicatePorts(ports) {
  const seen = new Set();
  const duplicates = new Set();
  for (const port of ports) {
    if (seen.has(port)) duplicates.add(port);
    seen.add(port);
  }
  return [...duplicates];
}

// Same-process control: `_usedPorts` plus simultaneous binds already make this safe, and it
// pins that the fallback allocator itself never repeats a number.
test('concurrent pickPortNumber() calls in one process hand out distinct numbers', async () => {
  const ports = await Promise.all(Array.from({ length: 32 }, () => pickPortNumber()));
  assert.equal(new Set(ports).size, ports.length, `duplicate port in ${JSON.stringify(ports)}`);
});

// The race this file exists for: several concurrent PROCESSES (a bare `node --test` runs each
// test file in its own process) each probing via the fallback and then binding. Pre-fix this
// produced duplicate hand-outs; post-fix it must be zero in every round.
test('concurrent probe processes never receive the same fallback port', async () => {
  const ROUNDS = 3;
  const CHILDREN = 8;
  const PORTS_PER_CHILD = 8;
  const perRound = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const running = await Promise.all(Array.from({ length: CHILDREN }, () => runChild(PORTS_PER_CHILD, 300)));
    try {
      const picks = [];
      for (const { out } of running) {
        const bindLine = out.split('\n').find((l) => l.startsWith('BIND ')) || '';
        assert.ok(bindLine.startsWith('BIND OK'),
          `a child failed to bind its own ports (EADDRINUSE is the port collision):\n${out}`);
        picks.push(...parsePicks(out));
      }
      const duplicates = duplicatePorts(picks);
      perRound.push(duplicates);
      assert.deepEqual(duplicates, [],
        `round ${round}: the fallback handed the SAME port to two concurrent children: ${JSON.stringify(duplicates)} (all picks: ${JSON.stringify(picks)})`);
    } finally {
      for (const { proc } of running) proc.kill('SIGKILL');
    }
  }
  console.log(`[pickport-race] ${ROUNDS} rounds x ${CHILDREN} processes x ${PORTS_PER_CHILD} probes = ${ROUNDS * CHILDREN * PORTS_PER_CHILD} concurrent fallback probes; duplicates per round: ${JSON.stringify(perRound)}`);
});

// The fallback must stay inside its private block: below the kernel's ephemeral range so the
// OS never hands the same number to an unrelated listener, and disjoint from the test-slot
// broker's own block (30000..30999).
test('fallback ports come from the private block below the ephemeral range', async () => {
  const running = await Promise.all(Array.from({ length: 4 }, () => runChild(2, 50)));
  try {
    for (const { out } of running) {
      for (const port of parsePicks(out)) {
        assert.ok(port >= 31000 && port <= 32399, `fallback port ${port} escaped the fixture block 31000..32399`);
      }
    }
  } finally {
    for (const { proc } of running) proc.kill('SIGKILL');
  }
});

// A second failure mode: on a failed boot the child's output reached artifacts only as
// a string tail inside err.message -- the success handle (and its getLog()) never exists, so
// a caller catching the throw had no structured way to dump the child's log. The fixture now
// attaches it to the error too.
test('a failed fixture boot exposes the child log on the thrown error', async () => {
  // Hold the picked port so the child's own bind cannot succeed (the same shape
  // tests-integration/server-fixture-child-exit.test.js uses: adopt pickPort()'s listening
  // probe rather than closing and re-binding it). Track sockets: the aborted readiness poll
  // leaves its last in-flight request on this holder, and net.Server.close() waits for open
  // connections, so closing without dropping them would hang the test.
  const { port, server: probe } = await pickPort();
  const holder = probe || net.createServer();
  const sockets = new Set();
  holder.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  if (!probe) {
    await new Promise((resolve, reject) => {
      holder.once('error', reject);
      holder.listen(port, '127.0.0.1', resolve);
    });
  }
  const dataDir = path.join(SCRATCH, 'doomed-boot');
  try {
    await assert.rejects(startServer({ dataDir, port }), (err) => {
      assert.equal(typeof err.getLog, 'function', 'the thrown error must carry getLog()');
      assert.equal(typeof err.childLog, 'string', 'the thrown error must carry the captured log');
      assert.equal(err.getLog(), err.childLog, 'getLog() mirrors the attached child log');
      assert.match(String(err.message), /server-fixture log \(last 4000 chars\):/);
      return true;
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => holder.close(resolve));
  }
});
