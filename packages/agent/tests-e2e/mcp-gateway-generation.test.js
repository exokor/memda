'use strict';

// The gateway's identity is its CLOSURE — every repo file the process actually
// loaded, plus the packaging lockfiles — not just the worker file's own bytes
// (an edit under packages/agent/lib or an MCP SDK bump used to leave the
// generation equal, so a surviving gateway kept serving old code). This file pins
// scope move, real closure and adopt-or-replace.
//
// No process.env mutation at module scope; every test builds its own env.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  computeGatewayIdentity, expectedGenerationFor, generationFor, REPO_ROOT, GATEWAY_LOCKFILES,
} = require('../lib/mcp-gateway-generation');
const { McpGatewayClient } = require('../lib/mcp-gateway-client');
const { waitFor } = require('../../../tools/wait-for');
const { isWorkspaceTree } = require('@memda/shared/lockfiles');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const MEMDA_DIR = path.join(__dirname, '..');
const WORKER_PATH = path.join(MEMDA_DIR, 'workers', 'mcp-gateway-process.js');
const CONFIG_PATH = '/tmp/memda-mcp-gw-generation-test.json'; // never read: only its PATH feeds the hash
// The layout, never a spelling of it: this project's directory is `memda` in tools and
// `packages/agent` in the OSS export (tools/lib-repo-layout.js projectDirs), and the gateway's
// lockfiles come from the same tree (packages/shared/lockfiles.js) — one per package in tools, the single
// root lockfile of a workspace in the export.
const AGENT_DIR = projectDirs(REPO_ROOT)['memda'];
const AGENT_LOCK = `${AGENT_DIR}/package-lock.json`;
const AGENT_LOCKFILES = isWorkspaceTree(REPO_ROOT) ? ['package-lock.json'] : [AGENT_LOCK, 'package-lock.json'];

// A fixture worker that honours mcp-gateway-process.js's IPC contract just
// enough for lifecycle testing (same shape as tests-e2e/mcp-gateway-client.test.js).
const FAKE_WORKER_READY = `
process.send({ type: 'ready', port: 0 });
process.on('message', (m) => { if (m && m.type === 'shutdown') process.exit(0); });
setInterval(() => {}, 1000);
`;

function captureLog(t) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  t.after(() => { console.log = original; });
  return lines;
}

// The lockfiles come from the product's own list, not a spelling of this tree: a package-level
// lockfile exists in tools but not in a workspace-consolidated export, which has only the root
// lockfile. Every listed lockfile that exists on disk must be in the closure, and at
// least one must exist (the MCP SDK pin is part of the identity).
const SDK_LOCK = GATEWAY_LOCKFILES[0]; // the package lockfile that pins the MCP SDK, where one exists
function assertLockfilesInClosure(closureFiles, root) {
  const present = GATEWAY_LOCKFILES.filter((rel) => fs.existsSync(path.join(root, ...rel.split('/'))));
  assert.ok(present.length > 0, `no listed lockfile exists under ${root}`);
  for (const rel of present) assert.ok(closureFiles.includes(rel), `${rel} (the MCP SDK pin) is part of the identity`);
}

// ---------------------------------------------------------------------------
// The closure is real: it covers the gateway's own modules and the
// memda lockfile that pins the MCP SDK.
// ---------------------------------------------------------------------------

test('computeGatewayIdentity covers the worker\'s own libs and lockfiles (synthetic cache)', () => {
  const cache = {
    [path.join(REPO_ROOT, 'packages', 'agent', 'lib', 'mcp-gateway-generation.js')]: {},
    [path.join(REPO_ROOT, 'packages', 'agent', 'workers', 'mcp-gateway-process.js')]: {},
    [path.join(REPO_ROOT, 'node_modules', 'ignored', 'index.js')]: {}, // must never join the closure
  };
  const identity = computeGatewayIdentity(CONFIG_PATH, { cache, repoRoot: REPO_ROOT });

  assert.match(identity.generation, /^[0-9a-f]{64}$/, 'generation is a 64-hex sha256');
  assert.match(identity.closureHash, /^[0-9a-f]{64}$/);
  assert.ok(identity.closureFiles.includes('packages/agent/lib/mcp-gateway-generation.js'));
  assert.ok(identity.closureFiles.includes('packages/agent/workers/mcp-gateway-process.js'));
  assertLockfilesInClosure(identity.closureFiles, REPO_ROOT);
  assert.ok(!identity.closureFiles.some((f) => f.includes('node_modules')));
  assert.deepEqual([...GATEWAY_LOCKFILES], AGENT_LOCKFILES);
});

test('the real worker process reports that same closure shape', () => {
  // A fresh `node -e` requires the actual worker module first, so its own
  // require.cache is the closure the gateway would really compute at listen.
  const script = `
    require(${JSON.stringify(WORKER_PATH)});
    const { computeGatewayIdentity } = require(${JSON.stringify(path.join(MEMDA_DIR, 'lib', 'mcp-gateway-generation.js'))});
    process.stdout.write(JSON.stringify(computeGatewayIdentity(${JSON.stringify(CONFIG_PATH)})));
  `;
  const raw = execFileSync(process.execPath, ['-e', script], {
    cwd: MEMDA_DIR, encoding: 'utf8', timeout: 60000,
  });
  const identity = JSON.parse(raw);
  assert.match(identity.generation, /^[0-9a-f]{64}$/);
  assert.ok(identity.closureFiles.includes('packages/agent/workers/mcp-gateway-process.js'));
  assert.ok(identity.closureFiles.includes('packages/agent/lib/mcp-gateway-generation.js'));
  assertLockfilesInClosure(identity.closureFiles, REPO_ROOT);
  assert.ok(identity.closureFiles.length > 3, `expected a real closure, got ${JSON.stringify(identity.closureFiles)}`);
});

// ---------------------------------------------------------------------------
// The client's adopt-or-replace oracle.
// ---------------------------------------------------------------------------

test('editing a listed file flips the expected generation; an unlisted file does not', (t) => {
  // A throwaway repo root: two small "source" files under the project's lib directory plus its
  // lockfile, exactly the shape collectClosureFiles understands. The directory name comes from the
  // layout table, so the fixture is the same shape in tools and in the OSS export.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gw-closure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const libDir = path.join(root, AGENT_DIR, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const workerCopy = path.join(libDir, 'gateway.js');
  const sibling = path.join(libDir, 'sibling.js');
  const lock = path.join(root, ...SDK_LOCK.split('/'));
  fs.writeFileSync(workerCopy, 'module.exports = 1;\n');
  fs.writeFileSync(sibling, 'module.exports = 2;\n');
  fs.writeFileSync(lock, '{"lockfileVersion": 3}\n');

  const cache = { [workerCopy]: {}, [sibling]: {} };
  const identity = () => computeGatewayIdentity(CONFIG_PATH, { cache, repoRoot: root });
  const expected = () => expectedGenerationFor(
    { generation: identity().generation, closureFiles: identity().closureFiles },
    workerCopy, CONFIG_PATH, { repoRoot: root },
  );

  const first = identity();
  assert.ok(first.closureFiles.includes(`${AGENT_DIR}/lib/gateway.js`));
  assert.ok(first.closureFiles.includes(`${AGENT_DIR}/lib/sibling.js`));
  assert.ok(first.closureFiles.includes(SDK_LOCK));
  assert.equal(expected(), first.generation, 'a gateway reporting its own closure is adoptable');

  // A file that IS in the closure changes it…
  fs.writeFileSync(sibling, 'module.exports = 222;\n');
  const afterListedEdit = identity();
  assert.notEqual(afterListedEdit.generation, first.generation, 'editing a listed file must change the generation');
  assert.notEqual(expected(), first.generation);

  // …as does the lockfile (the MCP SDK pin)…
  fs.writeFileSync(lock, '{"lockfileVersion": 3, "x": 1}\n');
  const afterLockEdit = identity();
  assert.notEqual(afterLockEdit.generation, afterListedEdit.generation, 'a lockfile change must change the generation');

  // …but a file the gateway never loaded must not.
  fs.writeFileSync(path.join(libDir, 'unlisted.js'), 'module.exports = 3;\n');
  const afterUnlistedEdit = identity();
  assert.equal(afterUnlistedEdit.generation, afterLockEdit.generation, 'an unloaded file must not change the generation');
  assert.equal(expected(), afterLockEdit.generation);
});

test('no closureFiles, or a closure that does not name the worker, is a mismatch (null)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gw-closure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workerCopy = path.join(root, AGENT_DIR, 'lib', 'gateway.js');
  fs.mkdirSync(path.dirname(workerCopy), { recursive: true });
  fs.writeFileSync(workerCopy, 'x\n');

  // An older gateway reports no closure at all.
  assert.equal(expectedGenerationFor({ generation: 'deadbeef' }, workerCopy, CONFIG_PATH, { repoRoot: root }), null);
  assert.equal(expectedGenerationFor({}, workerCopy, CONFIG_PATH, { repoRoot: root }), null);
  // A non-array / empty closure is equally uncomparable.
  assert.equal(expectedGenerationFor({ closureFiles: [] }, workerCopy, CONFIG_PATH, { repoRoot: root }), null);
  assert.equal(expectedGenerationFor({ closureFiles: 'nope' }, workerCopy, CONFIG_PATH, { repoRoot: root }), null);

  // A closure that never names THIS worker file (a stale copy squatting the
  // port) is a mismatch even though every file it does name hashes
  // identically.
  const otherStatus = { closureFiles: [`${AGENT_DIR}/lib/gateway.js`, SDK_LOCK] };
  assert.equal(
    expectedGenerationFor(otherStatus, path.join(root, AGENT_DIR, 'lib', 'other-worker.js'), CONFIG_PATH, { repoRoot: root }),
    null,
  );
  // Sanity: the same status IS comparable for the worker it names.
  const named = expectedGenerationFor(otherStatus, workerCopy, CONFIG_PATH, { repoRoot: root });
  assert.match(named, /^[0-9a-f]{64}$/);
  assert.equal(named, generationFor(require('@memda/ctm/lib/host-closure-hash')
    .hashClosureFiles(otherStatus.closureFiles, { repoRoot: root }), CONFIG_PATH));
});

// /_status is UNAUTHENTICATED: `closureFiles` is untrusted input that the
// probe would otherwise hand to fs.readFileSync. Every malformed shape must be
// refused (=> replace) with ZERO file reads, and the well-formed control list
// must still compare (proving the guard is a shape filter, not a blanket ban).
test('SECURITY: malformed closureFiles shapes are refused (null) and read no files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gw-closure-sec-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gw-outside-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const workerRel = `${AGENT_DIR}/lib/gateway.js`;
  const workerCopy = path.join(root, workerRel);
  fs.mkdirSync(path.dirname(workerCopy), { recursive: true });
  fs.writeFileSync(workerCopy, 'x\n');
  // Two real, readable files an attacker would want named: one inside the root
  // (reachable only by an ABSOLUTE path) and one outside it (reachable only by
  // `..` traversal). Both must stay unread.
  const secretIn = path.join(root, 'secret.txt');
  const secretOut = path.join(outside, 'secret.txt');
  fs.writeFileSync(secretIn, 'top secret\n');
  fs.writeFileSync(secretOut, 'top secret\n');

  // Every hostile list ALSO names the genuine worker file, so workerPath
  // membership on its own would have let it through.
  const hostileLists = {
    absolute: [workerRel, secretIn],
    absoluteTraversalTarget: [workerRel, secretOut],
    traversal: [workerRel, path.relative(root, secretOut)],
    bareDotDot: [workerRel, '..'],
    nul: [workerRel, 'packages/agent/lib/a\u0000b.js'],
    backslash: [workerRel, 'memda\\lib\\a.js'],
    nonStringNumber: [workerRel, 42],
    nonStringNull: [workerRel, null],
    nonStringObject: [workerRel, { toString: () => workerRel }],
    // 2001 entries: one over the 2000 cap, each individually well-formed — the
    // refusal must come from the size cap, not from a malformed entry.
    oversize: [workerRel, ...Array.from({ length: 2000 }, (_, i) => `packages/agent/lib/f${i}.js`)],
  };
  assert.ok(
    hostileLists.traversal.includes('..') === false && hostileLists.traversal.some((e) => e.split('/').includes('..')),
    'sanity: the traversal case is relative and really does escape the root',
  );
  assert.equal(hostileLists.oversize.length, 2001, 'sanity: the oversize case is one entry over the cap');

  const realReadFileSync = fs.readFileSync;
  const reads = [];
  fs.readFileSync = function spyReadFileSync(file, ...rest) {
    reads.push(String(file));
    return realReadFileSync.call(this, file, ...rest);
  };
  t.after(() => { fs.readFileSync = realReadFileSync; });

  for (const [name, closureFiles] of Object.entries(hostileLists)) {
    reads.length = 0;
    const result = expectedGenerationFor({ closureFiles }, workerCopy, CONFIG_PATH, { repoRoot: root });
    assert.equal(result, null, `${name}: a malformed closure must be refused (null => replace)`);
    assert.deepEqual(reads, [], `${name}: the probe must not read any file from an untrusted list`);
  }

  // Control: the SAME shape minus the hostile entry still compares, and really
  // did read the listed file — the guard rejects shapes, not everything.
  reads.length = 0;
  const control = expectedGenerationFor({ closureFiles: [workerRel] }, workerCopy, CONFIG_PATH, { repoRoot: root });
  assert.match(control, /^[0-9a-f]{64}$/, 'a well-formed closure must still be comparable');
  assert.ok(reads.includes(workerCopy), `the control must read ${workerCopy}; read instead: ${JSON.stringify(reads)}`);
});

test('probe-and-adopt treats a status with no closureFiles as a mismatch', async (t) => {
  // A live "old gateway": healthz OK, /_status present but too old (no
  // closureFiles). The client must not adopt it — it falls through to the
  // existing mismatch teardown.
  const server = http.createServer((req, res) => {
    if (req.url === '/_healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pid: 4242, port: 0, generation: 'deadbeef', servers: {} }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gw-adopt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = new McpGatewayClient({
    workerPath: WORKER_PATH,
    configPath: CONFIG_PATH,
    // No admin token file exists here, so even a MATCHING generation could not
    // be adopted — but the mismatch is decided before any admin call.
    adminTokenFile: path.join(dir, 'absent.token'),
    env: { ...process.env, MEMDA_MCP_GATEWAY_SURVIVE: '1' },
  });

  const result = await client._probeAndAdopt(port);
  assert.deepEqual(result, { adopted: false, reason: 'generation-mismatch' });
});

// ---------------------------------------------------------------------------
// The scope move in _spawn() is fire-and-forget and reported.
// ---------------------------------------------------------------------------

function writeFakeWorker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gw-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, FAKE_WORKER_READY);
  return workerPath;
}

test('_spawn moves the forked gateway into its own scope and logs the outcome', async (t) => {
  const workerPath = writeFakeWorker(t);
  const calls = [];
  const lines = captureLog(t);
  const client = new McpGatewayClient({
    workerPath,
    env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' }, // no probe-and-adopt: this test is about _spawn only
    moveToOwnScope: (pid, options) => {
      calls.push([pid, options]);
      return Promise.resolve({ moved: true, unit: 'ctm-host-mcp-gateway-x.scope', reason: null, ms: 6 });
    },
  });
  t.after(async () => { await client.stop(); });

  await client.start();
  assert.equal(client.status().running, true, 'the gateway still reaches ready');
  assert.equal(calls.length, 1, 'exactly one scope move per fork');
  assert.equal(calls[0][0], client.status().pid, 'the move targets the forked child pid');
  assert.deepEqual(calls[0][1], { label: 'mcp-gateway' });

  await waitFor(() => lines.some((l) => l.includes('[mcp-gateway] scope')), { label: 'scope log line' });
  const line = lines.find((l) => l.includes('[mcp-gateway] scope'));
  assert.match(line, /^\[mcp-gateway] scope pid=\d+ moved=true \(\+\d+ms\)$/);
});

test('a REJECTED scope move is logged with moved=false and the gateway still becomes ready', async (t) => {
  const workerPath = writeFakeWorker(t);
  const lines = captureLog(t);
  const client = new McpGatewayClient({
    workerPath,
    env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' },
    moveToOwnScope: () => Promise.reject(new Error('busctl exploded')),
  });
  t.after(async () => { await client.stop(); });

  await client.start();
  assert.equal(client.status().running, true, 'a failed scope move must never block readiness');

  await waitFor(() => lines.some((l) => l.includes('[mcp-gateway] scope')), { label: 'scope failure log line' });
  const line = lines.find((l) => l.includes('[mcp-gateway] scope'));
  assert.match(line, /^\[mcp-gateway] scope pid=\d+ moved=false reason=busctl exploded \(\+\d+ms\)$/);
});
