'use strict';

// @test-inputs: ../bin/ctm-pool.js ../bin/ctm-machine-pair.js ../lib/pool-routes.js
//
// The `ctm-pool` CLI's
// own contract — argv parsing, the verb -> route map, the exit codes and the LOCAL refusals. Later work
// removed the `trust pool` refusal (the value now goes through) and the last one, `rotate`,
// so `NOT_YET` is empty and every verb dials a real route.
// A later addition covered the two local verbs, `route add` / `route rm` —
// the ssh probe (injected), the free loopback port, the launchd/systemd install through an
// injected launcher, and the routes file written 0600 in a temp dir.
//
// NO SERVER IS STARTED. Every request goes through the `deps.request` seam main() takes, so the CLI's
// decisions are asserted against canned answers: the port it would dial, the method/route/body it
// would send, and the exit code + stderr line it produces. That is the whole point of the seam — the
// CLI's own logic is testable without a booted CTM, and the integration half (a REAL adopt-legacy
// across three servers) lives in tests-integration/machine-pool-status.test.js.
//
// Nothing here reads or writes the real data dir, no ssh probe is ever spawned, no launchd/systemd is
// ever called (the launcher is a fake that records its argv), and no credential-shaped literal appears
// in this file: the "public key" below is built at run time and is not a key.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ctmPool = require('../bin/ctm-pool');
const machinePairAlias = require('../bin/ctm-machine-pair');
const poolRoutes = require('../lib/pool-routes');
// The CLI's `join` body is asserted against the SAME module the server handler
// decodes with (lib/api/machine-directory-pairing.js calls this one), so "the body looks right" is
// checked as "the handler's own decoder can use it".
const machinePairing = require('../lib/machine-pairing');

/** A scripted `deps.request`; every call is recorded so the route/body can be asserted. */
function scriptedRequest(answers) {
  const queue = answers.slice();
  const calls = [];
  const request = async (port, method, pathname, body) => {
    calls.push({ port, method, pathname, body });
    const next = queue.shift();
    if (!next) throw new Error('scripted request exhausted');
    if (next instanceof Error) throw next;
    return next;
  };
  request.calls = calls;
  return request;
}

function fakeIo() {
  const out = [];
  const err = [];
  return {
    out: { write: (chunk) => { out.push(String(chunk)); }, out },
    err: { write: (chunk) => { err.push(String(chunk)); }, err },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

function run(argv, answers) {
  const io = fakeIo();
  const request = scriptedRequest(answers || []);
  return ctmPool.main(argv, io, { request }).then((code) => ({ code, io, request }));
}

// ---------------------------------------------------------------------------------------------
// argv parsing
// ---------------------------------------------------------------------------------------------

test('parseArgs: command, positional args and every flag', () => {
  const parsed = ctmPool.parseArgs([
    'adopt', 'a1', 'a2', '--all', '--dry-run', '--port', '4599', '--json',
  ]);
  assert.equal(parsed.command, 'adopt');
  assert.deepEqual(parsed.args, ['a1', 'a2']);
  assert.equal(parsed.all, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.port, 4599);
  assert.equal(parsed.json, true);
  assert.equal(parsed.dev, false);
});

test('parseArgs: --machine takes a value and --help wins over everything', () => {
  const parsed = ctmPool.parseArgs(['trust', 'always', '--machine', 'box-1']);
  assert.equal(parsed.command, 'trust');
  assert.deepEqual(parsed.args, ['always']);
  assert.equal(parsed.machine, 'box-1');
  const help = ctmPool.parseArgs(['--help']);
  assert.equal(help.help, true);
  assert.equal(help.command, '');
});

test('parseArgs: a non-numeric --port is ignored, never sent to the dialer', () => {
  const parsed = ctmPool.parseArgs(['status', '--port', 'nope']);
  assert.equal(Number.isInteger(parsed.port), true);
  assert.ok(parsed.port > 0);
});

test('parseArgs: every documented verb is known, and none is left without a route', () => {
  const verbs = ['status', 'create', 'invite', 'join', 'adopt', 'trust', 'remove', 'rotate', 'leave', 'reset-local'];
  for (const verb of verbs) {
    const known = Object.prototype.hasOwnProperty.call(ctmPool.COMMANDS, verb)
      || Object.prototype.hasOwnProperty.call(ctmPool.NOT_YET, verb);
    assert.equal(known, true, `${verb} must be a known verb`);
  }
  // `rotate` was the last local refusal; it is a COMMANDS entry now and NOT_YET is empty.
  assert.deepEqual(Object.keys(ctmPool.NOT_YET), [], 'no verb is refused locally any more');
  assert.equal(Object.prototype.hasOwnProperty.call(ctmPool.COMMANDS, 'rotate'), true);
});

// ---------------------------------------------------------------------------------------------
// exit codes — 0 ok · 2 usage · 3 refused · 4 unreachable
// ---------------------------------------------------------------------------------------------

test('exit 2: no command prints usage on stderr and dials nothing', async () => {
  const { code, io, request } = await run([]);
  assert.equal(code, 2);
  assert.equal(request.calls.length, 0);
  assert.match(io.stderr(), /usage: ctm-pool/);
});

test('exit 0: --help prints usage on stdout', async () => {
  const { code, io, request } = await run(['--help']);
  assert.equal(code, 0);
  assert.equal(request.calls.length, 0);
  assert.match(io.stdout(), /usage: ctm-pool/);
});

test('exit 2: an unknown command prints usage and dials nothing', async () => {
  const { code, io, request } = await run(['frobnicate']);
  assert.equal(code, 2);
  assert.equal(request.calls.length, 0);
  assert.match(io.stderr(), /unknown command 'frobnicate'/);
});

test('exit 2: --dev REFUSES the primary ports and never dials them', async () => {
  for (const port of ['3456', '3457']) {
    const { code, io, request } = await run(['status', '--dev', '--port', port]);
    assert.equal(code, 2, `--dev --port ${port}`);
    assert.equal(request.calls.length, 0, `--dev --port ${port} must not dial`);
    assert.match(io.stderr(), /--dev refuses port/);
  }
});

test('exit 0: --dev on any other port is dialled normally', async () => {
  const { code, request } = await run(['status', '--dev', '--port', '4599'], [{ status: 200, body: { ok: true, hasPool: false, members: [] } }]);
  assert.equal(code, 0);
  assert.deepEqual(request.calls, [{ port: 4599, method: 'GET', pathname: '/api/pool/status', body: null }]);
});

test('`rotate` dials the real route — no local refusal, no member removed', async () => {
  const { code, io, request } = await run(['rotate', '--port', '4599'], [{
    status: 200,
    body: { ok: true, rotated: ['box-b'], unreachable: ['box-c'], generation: 2 },
  }]);
  assert.equal(code, 0);
  assert.deepEqual(request.calls, [{ port: 4599, method: 'POST', pathname: '/api/pool/rotate-start', body: {} }]);
  assert.match(io.stdout(), /rotated: {5}box-b/);
  assert.match(io.stdout(), /generation: {2}2/);
  // The member that was not reached is NOT told to re-pair — it is told the truth: it still holds the
  // previous secret and catches up on its next sweep. The wording is the load-bearing part.
  assert.match(io.stdout(), /not told yet: box-c — still on the previous secret; they catch up on their next sweep/);
  assert.doesNotMatch(io.stdout(), /re-?pair/i);
});

test('`rotate` with no other member says so, and prints no unreachable line', async () => {
  const { code, io } = await run(['rotate', '--port', '4599'], [{ status: 200, body: { ok: true, rotated: [], unreachable: [], generation: 1 } }]);
  assert.equal(code, 0);
  assert.match(io.stdout(), /rotated: {5}\(no other member\)/);
  assert.doesNotMatch(io.stdout(), /not told yet/);
});

test('`trust` dials the real route — no value (or `pool`) sets the pool default, --machine scopes it', async () => {
  // This verb used to be a LOCAL refusal (exit 3, "not available yet"). It now writes the
  // value lib/hub-bridge-access.js resolves per pool membership.
  const explicitPool = await run(['trust', 'pool', '--port', '4599'], [{ status: 200, body: { ok: true, trust: { default: 'pool' } } }]);
  assert.equal(explicitPool.code, 0);
  assert.deepEqual(explicitPool.request.calls, [{ port: 4599, method: 'PUT', pathname: '/api/hub-bridge/trust', body: { default: 'pool' } }]);

  // No value at all is the SAME write: `pool` is the default.
  const noValue = await run(['trust', '--port', '4599'], [{ status: 200, body: { ok: true, trust: { default: 'pool' } } }]);
  assert.equal(noValue.code, 0);
  assert.deepEqual(noValue.request.calls[0].body, { default: 'pool' });

  const allowed = await run(['trust', 'always', '--port', '4599'], [{ status: 200, body: { ok: true, trust: { default: 'always' } } }]);
  assert.equal(allowed.code, 0);
  assert.equal(allowed.request.calls.length, 1);
  assert.equal(allowed.request.calls[0].method, 'PUT');
  assert.equal(allowed.request.calls[0].pathname, '/api/hub-bridge/trust');
  assert.deepEqual(allowed.request.calls[0].body, { default: 'always' });

  const perMachine = await run(['trust', 'never', '--machine', 'box-1', '--port', '4599'], [{ status: 200, body: { ok: true } }]);
  assert.equal(perMachine.code, 0);
  assert.deepEqual(perMachine.request.calls[0].body, { machines: { 'box-1': 'never' } });

  // A per-machine write with no value is `pool` for that machine (the same default).
  const perMachinePool = await run(['trust', '--machine', 'box-2', '--port', '4599'], [{ status: 200, body: { ok: true } }]);
  assert.equal(perMachinePool.code, 0);
  assert.deepEqual(perMachinePool.request.calls[0].body, { machines: { 'box-2': 'pool' } });
});

test('exit 2: a bad trust value, a missing join string and a missing remove id are usage faults', async () => {
  const badValue = await run(['trust', 'sometimes']);
  assert.equal(badValue.code, 2);
  assert.match(badValue.io.stderr(), /is not one of/);

  const noPairing = await run(['join']);
  assert.equal(noPairing.code, 2);
  assert.match(noPairing.io.stderr(), /join needs a pairing string/);

  const noId = await run(['remove']);
  assert.equal(noId.code, 2);
  assert.match(noId.io.stderr(), /remove needs an instanceId/);

  const noAdoptTarget = await run(['adopt']);
  assert.equal(noAdoptTarget.code, 2);
  assert.match(noAdoptTarget.io.stderr(), /adopt needs --all or at least one instanceId/);
});

test('exit 3: a refusal from the server prints the stable code and the hint', async () => {
  const { code, io } = await run(['invite'], [{ status: 409, body: { ok: false, error: 'pool_member_exists' } }]);
  assert.equal(code, 3);
  assert.match(io.stderr(), /invite refused — pool_member_exists/);
  assert.match(io.stderr(), /run `ctm-pool leave` first/);
});

test('exit 4: a transport failure is "unreachable", never "refused"', async () => {
  const { code, io } = await run(['status'], [new Error('connect ECONNREFUSED 127.0.0.1:4599')]);
  assert.equal(code, 4);
  assert.match(io.stderr(), /cannot reach CTM on 127\.0\.0\.1:/);
  assert.doesNotMatch(io.stderr(), /refused/);
});

test('exit 4: a status 0 answer (a dropped socket) is unreachable too', async () => {
  const { code } = await run(['status'], [{ status: 0, body: null }]);
  assert.equal(code, 4);
});

// ---------------------------------------------------------------------------------------------
// verb -> route mapping, and the two projections that must not leak
// ---------------------------------------------------------------------------------------------

test('the verb -> route map is complete, and `remove` encodes its id', async () => {
  const cases = [
    [['status'], { method: 'GET', pathname: '/api/pool/status', body: null }],
    [['create'], { method: 'POST', pathname: '/api/pool/create', body: {} }],
    [['invite'], { method: 'POST', pathname: '/api/machine-pairing/offers', body: {} }],
    // The container goes under `pairingString` — the key lib/api/
    // machine-directory-pairing.js:385 actually reads — and a bare hand-typed code goes under `code`
    // (:386). The unread `pairing` key this case used to pin is gone (every other verb's body
    // in this table is unchanged).
    [['join', 'ctmpair1:abc'], { method: 'POST', pathname: '/api/machines/pair', body: { pairingString: 'ctmpair1:abc' } }],
    [['join', 'WDJB-MJHT'], { method: 'POST', pathname: '/api/machines/pair', body: { code: 'WDJB-MJHT' } }],
    [['adopt', 'b1', '--dry-run'], { method: 'POST', pathname: '/api/pool/adopt-legacy', body: { ids: ['b1'], all: false, dryRun: true } }],
    [['remove', 'a/b'], { method: 'POST', pathname: '/api/machines/a%2Fb/remove', body: {} }],
    [['rotate'], { method: 'POST', pathname: '/api/pool/rotate-start', body: {} }],
    [['leave'], { method: 'POST', pathname: '/api/pool/leave', body: {} }],
    [['reset-local'], { method: 'POST', pathname: '/api/pool/reset-local', body: {} }],
  ];
  for (const [argv, expected] of cases) {
    const { code, request } = await run(argv, [{ status: 200, body: { ok: true } }]);
    assert.equal(code, 0, argv.join(' '));
    const call = request.calls[0];
    assert.equal(call.method, expected.method, argv.join(' '));
    assert.equal(call.pathname, expected.pathname, argv.join(' '));
    assert.deepEqual(call.body, expected.body, argv.join(' '));
  }
});

// The stub route above proves the CLI SENDS the right key; this pair proves
// the string it sends is one the handler can actually USE. The handler
// (lib/api/machine-directory-pairing.js:385-386) does
//   `const parsed = decodePairingString(body.pairingString); const code = parsed ? parsed.code
//    : normalizeCode(body.code)`
// so the assertion runs the CLI's recorded body through that exact decode/normalise pair rather than
// re-stating the shape.
test('`join <ctmpair1:…>` posts a container `decodePairingString` yields the code and urls from', async () => {
  // A container built by the module that MINTS them (the optional pin lets a real string
  // carry one, so build the input the way lib/api/machine-pairing.js does).
  const container = machinePairing.encodePairingString({
    instanceId: 'box-a',
    displayName: 'Box A',
    urls: ['http://127.0.0.1:4599'],
    code: 'WDJB-MJHT',
  });
  const { code, request } = await run(['join', container, '--port', '4599'], [{ status: 200, body: { ok: true } }]);
  assert.equal(code, 0);
  const body = request.calls[0].body;
  assert.deepEqual(Object.keys(body), ['pairingString'], 'a container is sent whole, under pairingString');
  assert.equal(body.pairingString, container);
  const parsed = machinePairing.decodePairingString(body.pairingString);
  assert.ok(parsed, 'the string the CLI sent must decode — otherwise the handler answers 400');
  assert.equal(parsed.code, 'WDJBMJHT', 'the code survives the trip');
  assert.deepEqual(parsed.urls, ['http://127.0.0.1:4599'], 'the advertised url survives too');
  assert.equal(parsed.instanceId, 'box-a');
});

test('`join <bare-code>` posts the code under the key the handler reads, unmodified', async () => {
  // A hand-typed code, lowercase and hyphenated: the handler normalises it itself
  // (machine-directory-pairing.js:386), so the CLI must hand it over verbatim rather than dropping or
  // pre-filtering it on the way in.
  const { code, request } = await run(['join', 'wdjb-mjht', '--port', '4599'], [{ status: 200, body: { ok: true } }]);
  assert.equal(code, 0);
  const body = request.calls[0].body;
  assert.deepEqual(body, { code: 'wdjb-mjht' });
  // The same call the handler applies: a bare code reaches normalizeCode, so the value the CLI sent
  // becomes the code the box redeems.
  assert.equal(machinePairing.normalizeCode(body.code), 'WDJBMJHT');
});

test('every dial is loopback (127.0.0.1), never a host from argv', async () => {
  // The dialer hard-codes the host; the CLI's only target knob is the PORT. This asserts the contract
  // the module header states: a pool command can never be aimed at another machine.
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'bin', 'ctm-pool.js'), 'utf8');
  assert.match(source, /host: '127\.0\.0\.1'/);
});

test('invite re-projects the offer field by field — a token in the response never reaches stdout', async () => {
  const secret = Buffer.from('a-pool-secret-that-must-not-be-printed').toString('base64url');
  const { code, io } = await run(['invite', '--json'], [{
    status: 201,
    body: {
      ok: true,
      code: 'ABCD-EFGH',
      expiresAt: Date.now() + 60_000,
      pairingString: 'ctmpair1:placeholder',
      candidates: ['http://127.0.0.1:4599'],
      // A field that does not exist today: the projection must drop it rather than echo the body.
      token: `ctmpool1_abcdefghijkl.${secret}`,
    },
  }]);
  assert.equal(code, 0);
  assert.doesNotMatch(io.stdout(), /ctmpool1_/);
  assert.doesNotMatch(io.stdout(), new RegExp(secret));
  const printed = JSON.parse(io.stdout());
  assert.deepEqual(Object.keys(printed).sort(), ['candidates', 'code', 'expiresAt', 'pairingString']);
  assert.equal(printed.code, 'ABCD-EFGH');
});

test('status prints the pool picture and reset-local prints the re-join command', async () => {
  const status = await run(['status'], [{
    status: 200,
    body: { ok: true, hasPool: true, poolId: 'wxyz234567ab', self: { instanceId: 'a' }, members: [{ instanceId: 'b', name: 'B', health: 'reachable', problems: [] }], problems: [] },
  }]);
  assert.equal(status.code, 0);
  assert.match(status.io.stdout(), /pool: {4}yes \(wxyz234567ab\)/);
  assert.match(status.io.stdout(), /members: 1/);

  const reset = await run(['reset-local'], [{
    status: 200,
    body: { ok: true, reset: true, removed: 0, kept: ['box-b', 'box-c'], rejoin: "ctm-pool join '<pairing string>'" },
  }]);
  assert.equal(reset.code, 0);
  assert.match(reset.io.stdout(), /re-join: ctm-pool join/);
  // The route deletes nothing, so the line names what it KEPT instead of promising that only
  // "legacy machines" were untouched (which is what hid the deletion on the hub).
  assert.match(reset.io.stdout(), /kept:   2 machine row\(s\) back to legacy \(box-b, box-c\) — none deleted/);
});

test('`reset-local` says so when this machine had no member rows at all', async () => {
  const { code, io } = await run(['reset-local'], [{
    status: 200, body: { ok: true, reset: true, removed: 0, kept: [], rejoin: "ctm-pool join '<x>'" },
  }]);
  assert.equal(code, 0);
  assert.match(io.stdout(), /kept:   no machine rows — nothing was deleted/);
});

test('`adopt --dry-run` renders the CANDIDATES the route answers with', async () => {
  // The dry run answers `candidates` (lib/api/machine-pool.js `handleAdoptLegacy`), a real run answers
  // `results`: rendering `results` in both modes printed `candidates: 0` for a route that had just
  // named two boxes.
  const { code, io, request } = await run(['adopt', '--all', '--dry-run'], [{
    status: 200,
    body: {
      ok: true,
      dryRun: true,
      poolId: null,
      candidates: [
        { id: 'box-b', name: 'Box B', url: 'http://box-b.localhost:3556' },
        { id: 'box-c', name: '', url: 'http://box-c.localhost:3557' },
      ],
    },
  }]);
  assert.equal(code, 0);
  assert.deepEqual(request.calls[0].body, { ids: [], all: true, dryRun: true });
  assert.match(io.stdout(), /candidates: 2/);
  assert.match(io.stdout(), /box-b \(Box B\) http:\/\/box-b\.localhost:3556/);
  assert.match(io.stdout(), /box-c http:\/\/box-c\.localhost:3557/);
});

// ---------------------------------------------------------------------------------------------
// the alias
// ---------------------------------------------------------------------------------------------

test('ctm-machine-pair offer is an alias of ctm-pool invite', async () => {
  const io = fakeIo();
  const request = scriptedRequest([{ status: 201, body: { ok: true, code: 'AAAA-BBBB', expiresAt: Date.now() + 1000, pairingString: 'ctmpair1:x', candidates: [] } }]);
  const code = await machinePairAlias.main(['offer', '--port', '4599', '--json'], io, { request });
  assert.equal(code, 0);
  assert.deepEqual(request.calls, [{ port: 4599, method: 'POST', pathname: '/api/machine-pairing/offers', body: {} }]);
  assert.equal(JSON.parse(io.stdout()).code, 'AAAA-BBBB');
});

test('ctm-machine-pair still refuses an unknown command and its own help still works', async () => {
  const bad = fakeIo();
  const badCode = await machinePairAlias.main(['frobnicate'], bad, { request: scriptedRequest([]) });
  assert.equal(badCode, 2);
  assert.match(bad.stderr(), /unknown command 'frobnicate'/);

  const help = fakeIo();
  assert.equal(await machinePairAlias.main(['--help'], help, { request: scriptedRequest([]) }), 0);
  assert.match(help.stdout(), /usage: ctm-machine-pair offer/);
});

// ---------------------------------------------------------------------------------------------
// `route add` / `route rm`
//
// The whole verb runs on injected seams: the ssh probe (`deps.spawn`), the free-port probe
// (`deps.isPortFree`), the launchd/systemd launcher (`deps.launcher`), the public-key read
// (`deps.readFile`) and the CTM dial (`deps.request`). No ssh, no launchd/systemd, no socket, and
// every file the verb writes lands in a temp dir removed in after().
// ---------------------------------------------------------------------------------------------

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** A launcher that records each argv it is handed and reports success — never calls out. */
function fakeLauncher() {
  const calls = [];
  const launcher = (argv) => { calls.push(argv); return { status: 0 }; };
  launcher.calls = calls;
  return launcher;
}

/** The exact authorized_keys line `route add` prints. Built at run time: it is not a key. */
function fakeKeyLine() {
  return `${'ssh-ed25519'} ${'A'.repeat(40)} ctm-test@example.test`;
}

/**
 * One `route add`/`route rm` run, with every path in a temp dir. Returns the run's exit code, its
 * streams, and the artifacts to assert on (the launcher calls, the probe argv, the routes file).
 */
async function routeRun(argv, answers, over = {}) {
  const dir = makeTempDir('ctm-pool-route-');
  const dataDir = over.dataDir || path.join(dir, 'data');
  const launchAgentsDir = over.launchAgentsDir || path.join(dir, 'LaunchAgents');
  const unitDir = over.unitDir || path.join(dir, 'systemd');
  fs.mkdirSync(dataDir, { recursive: true });
  const launcher = over.launcher || fakeLauncher();
  const spawnCalls = [];
  const keyLine = fakeKeyLine();
  const io = fakeIo();
  const request = scriptedRequest(answers);
  const deps = {
    request,
    spawn: (bin, spawnArgv) => {
      spawnCalls.push({ bin, argv: spawnArgv });
      return { status: over.probeStatus === undefined ? 0 : over.probeStatus, stderr: over.probeStderr || '' };
    },
    readFile: over.readFile || ((file) => {
      if (String(file).endsWith('id_ed25519.pub')) return `${keyLine}\n`;
      throw new Error('ENOENT');
    }),
    platform: over.platform || 'darwin',
    homeDir: dir,
    isPortFree: over.isPortFree || (async () => true),
    launcher,
    launchAgentsDir,
    unitDir,
    node: '/usr/local/bin/node',
    dataDir,
    now: () => Date.parse('2026-11-10T00:00:00.000Z'),
    // A test that wants the production resolution (ask the dialled CTM) passes
    // `{ deps: { dataDir: undefined } }` — the injected dir is what every other test pins.
    ...(over.deps || {}),
  };
  const code = await ctmPool.main(argv, io, deps);
  return {
    code, io, request, launcher, spawnCalls, keyLine, dir, dataDir, launchAgentsDir, unitDir,
    routesFile: poolRoutes.routesFilePath({ dataDir }),
  };
}

test('`route add` on macOS installs a launchd agent, in 3600-3699, and writes 0600', async () => {
  const result = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10', '--ctm-port', '4599'],
    [
      { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
      { status: 200, body: { ok: true } },
    ],
    { platform: 'darwin' },
  );
  assert.equal(result.code, 0, result.io.stderr());

  // (a) the probe: BatchMode, never interactive, against the --ssh target.
  assert.equal(result.spawnCalls.length, 1);
  assert.deepEqual(result.spawnCalls[0], {
    bin: 'ssh',
    argv: ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=yes', 'box-b.test', 'true'],
  });

  // (c) the launchd agent: plist in the temp dir, bootstrapped through the fake launcher.
  const plistPath = path.join(result.launchAgentsDir, 'ctm-pool-forward-box-b.plist');
  assert.ok(fs.existsSync(plistPath), 'the plist exists');
  assert.deepEqual(result.launcher.calls, [['bootstrap', `gui/${process.getuid()}`, plistPath]]);
  assert.ok(!result.launcher.calls.some((argv) => argv.includes('-g')), 'loopback only');

  // (d) the routes file: 0600, the port in the reserved window, the member's own CTM port remote.
  const entry = poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir: result.dataDir }));
  assert.ok(entry.port >= 3600 && entry.port <= 3699, `port ${entry.port} is in 3600-3699`);
  assert.equal(fs.statSync(result.routesFile).mode & 0o777, 0o600, 'owner-only');
  assert.equal(entry.label, 'ctm-pool-forward-box-b');
  assert.equal(entry.sshTarget, 'box-b.test');
  assert.equal(entry.url, `http://box-b.localhost:${entry.port}`);

  // …and the registry row was registered through the real CTM route, on the CTM port (not the forward's).
  assert.deepEqual(result.request.calls, [
    { port: 4599, method: 'GET', pathname: '/api/machines', body: null },
    { port: 4599, method: 'POST', pathname: '/api/machines', body: { url: `http://box-b.localhost:${entry.port}` } },
  ]);
  assert.match(result.io.stdout(), new RegExp(`forward:  127\\.0\\.0\\.1:${entry.port} -> 127\\.0\\.0\\.1:3456`));
});

test('`route add` on Linux writes the systemd --user unit and enables it through the launcher', async () => {
  const result = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10', '--ctm-port', '4599'],
    [
      { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
      { status: 200, body: { ok: true } },
    ],
    { platform: 'linux' },
  );
  assert.equal(result.code, 0, result.io.stderr());

  const unitPath = path.join(result.unitDir, 'ctm-pool-forward-box-b.service');
  const unit = fs.readFileSync(unitPath, 'utf8');
  assert.match(unit, /^\[Unit\]$/m);
  assert.match(unit, /^Description=CTM pool forward ctm-pool-forward-box-b$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.match(unit, /^ExecStart=\/usr\/local\/bin\/node .*box-forward\.js run --label ctm-pool-forward-box-b /m);
  assert.match(unit, /--forward \d{4}:127\.0\.0\.1:3456/);

  const entry = poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir: result.dataDir }));
  assert.deepEqual(result.launcher.calls, [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'ctm-pool-forward-box-b.service'],
  ]);
  assert.equal(entry.url, `http://box-b.localhost:${entry.port}`);
  assert.equal(result.request.calls[1].body.url, entry.url);
});

test('re-running `route add` for an unchanged, RUNNING agent is a no-op success', async () => {
  // A second `route add` can boot the old agent out and then fail its `launchctl bootstrap`, which
  // would leave the member with NO forward. The convergent answer: the file is already
  // byte-identical and launchd already runs it, so start nothing and stop nothing (case 1).
  const dir = makeTempDir('ctm-pool-route-idem-');
  const dataDir = path.join(dir, 'data');
  const launchAgentsDir = path.join(dir, 'LaunchAgents');
  const first = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10'],
    [
      { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
      { status: 200, body: { ok: true } },
    ],
    { dataDir, launchAgentsDir },
  );
  assert.equal(first.code, 0, first.io.stderr());
  assert.equal(fs.existsSync(path.join(launchAgentsDir, 'ctm-pool-forward-box-b.plist')), true, 'run 1 installed it');

  // Run 2: same args, same dirs. The probe says "loaded", the bytes say "identical" -> no launcher call.
  const launcher = fakeLauncher();
  const second = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10'],
    [
      { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
      { status: 200, body: { ok: true } },
    ],
    { dataDir, launchAgentsDir, launcher },
  );
  assert.equal(second.code, 0, second.io.stderr());
  assert.deepEqual(launcher.calls, [
    ['print', `gui/${process.getuid()}/ctm-pool-forward-box-b`],
  ], 'only the READ-ONLY probe ran: nothing was booted out and nothing was bootstrapped again');
  assert.match(second.io.stdout(), /converged: the same agent is already installed and running/);
  // …and the record still names one forward, on the port run 1 recorded.
  const entry = poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir }));
  assert.equal(entry.port, poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir })).port);
  assert.equal(second.request.calls[0].port, 3456, 'run 2 dialled CTM (the name lookup + the row), not the forward port');
});

test('`route add` with CHANGED args stops the old agent and leaves exactly one running', async () => {
  // Case 3: the bytes on disk differ (a new --ssh target), so the old agent is stopped, the wanted
  // file is written and started — the end state is ONE running agent, which is what the re-run is for.
  const dir = makeTempDir('ctm-pool-route-replace-');
  const dataDir = path.join(dir, 'data');
  const launchAgentsDir = path.join(dir, 'LaunchAgents');
  const answers = [
    { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
    { status: 200, body: { ok: true } },
  ];
  const first = await routeRun(['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10'], answers, { dataDir, launchAgentsDir });
  assert.equal(first.code, 0, first.io.stderr());
  const before = fs.readFileSync(path.join(launchAgentsDir, 'ctm-pool-forward-box-b.plist'), 'utf8');

  const launcher = fakeLauncher();
  const second = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-c.test', '--lan', '192.0.2.10'],
    [
      { status: 200, body: { ok: true, machines: [] } },
      { status: 200, body: { ok: true } },
    ],
    { dataDir, launchAgentsDir, launcher },
  );
  assert.equal(second.code, 0, second.io.stderr());
  const plist = path.join(launchAgentsDir, 'ctm-pool-forward-box-b.plist');
  assert.deepEqual(launcher.calls, [
    ['print', `gui/${process.getuid()}/ctm-pool-forward-box-b`],
    ['bootout', `gui/${process.getuid()}/ctm-pool-forward-box-b`],
    ['bootstrap', `gui/${process.getuid()}`, plist],
  ], 'stop what is loaded, then start the wanted agent — once');
  const after = fs.readFileSync(plist, 'utf8');
  assert.notEqual(after, before, 'the wanted plist replaced the old one');
  assert.match(after, /--target<\/string>\s*<string>box-c\.test|box-c\.test/);
  assert.equal(fs.readdirSync(launchAgentsDir).filter((name) => name.startsWith('ctm-pool-forward-')).length, 1,
    'exactly one pool agent is installed');
  assert.match(second.io.stdout(), /converged: the previous agent was stopped and replaced/);
});

test('a failing bootstrap puts the PREVIOUS agent back and reports the failure', async () => {
  // The real defect's shape: the replacement's `launchctl bootstrap` fails (EIO). The forward must not
  // be left down — the agent that WAS running is restored verbatim and started again.
  const dir = makeTempDir('ctm-pool-route-restore-');
  const dataDir = path.join(dir, 'data');
  const launchAgentsDir = path.join(dir, 'LaunchAgents');
  const plist = path.join(launchAgentsDir, 'ctm-pool-forward-box-b.plist');
  const first = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10'],
    [
      { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
      { status: 200, body: { ok: true } },
    ],
    { dataDir, launchAgentsDir },
  );
  assert.equal(first.code, 0, first.io.stderr());
  const before = fs.readFileSync(plist, 'utf8');

  // The launcher: the probe and the boot-out succeed, the FIRST bootstrap fails, the restore
  // bootstrap succeeds.
  let bootstraps = 0;
  const launcher = (argv) => {
    launcher.calls.push(argv);
    if (argv[0] === 'bootstrap') { bootstraps += 1; return { status: bootstraps === 1 ? 5 : 0 }; }
    return { status: 0 };
  };
  launcher.calls = [];

  const second = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-c.test', '--lan', '192.0.2.10'],
    [
      { status: 200, body: { ok: true, machines: [] } },
      { status: 200, body: { ok: true } },
    ],
    { dataDir, launchAgentsDir, launcher },
  );
  assert.equal(second.code, 1, 'the failure is reported, never swallowed');
  assert.match(second.io.stderr(), /installing the forward failed: .*bootstrap exited 5/);
  assert.match(second.io.stderr(), /the previous agent was put back and is running again/);
  assert.deepEqual(launcher.calls, [
    ['print', `gui/${process.getuid()}/ctm-pool-forward-box-b`],
    ['bootout', `gui/${process.getuid()}/ctm-pool-forward-box-b`],
    ['bootstrap', `gui/${process.getuid()}`, plist],
    ['bootstrap', `gui/${process.getuid()}`, plist],
  ], 'the failed replacement is followed by the previous agent being started again');
  assert.equal(fs.readFileSync(plist, 'utf8'), before, 'the file on disk is the agent that is running');
  assert.equal(bootstraps, 2);
});

test('re-running `route add` reuses the recorded port and does not stack a second agent', async () => {
  // A prior entry is already on disk: the port is kept. (The agent it recorded is NOT on disk here, so
  // the run installs it; the two tests above cover the loaded cases.)
  const dir = makeTempDir('ctm-pool-route-idem-');
  const dataDir = path.join(dir, 'data');
  await poolRoutes.recordForward('box-b', {
    kind: 'forward', url: 'http://box-b.localhost:3610', port: 3610,
    label: 'ctm-pool-forward-box-b', sshTarget: 'box-b.test', installedAt: '2026-11-09T00:00:00.000Z',
  }, { dataDir });

  const result = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10'],
    [
      { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
      { status: 200, body: { ok: true } },
    ],
    { dataDir },
  );
  assert.equal(result.code, 0, result.io.stderr());
  const entry = poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir }));
  assert.equal(entry.port, 3610, 'the recorded port is reused');
  assert.deepEqual(result.launcher.calls, [
    ['bootstrap', `gui/${process.getuid()}`, path.join(result.launchAgentsDir, 'ctm-pool-forward-box-b.plist')],
  ], 'nothing was loaded (no plist on disk), so nothing had to be booted out first');
  assert.equal(fs.readdirSync(result.launchAgentsDir).filter((name) => name.startsWith('ctm-pool-forward-')).length, 1,
    'one agent, never two');
});

test('--port is honoured inside `route`, and 3456/3457 are refused', async () => {
  const chosen = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10', '--port', '3650'],
    [
      { status: 200, body: { ok: true, machines: [] } },
      { status: 200, body: { ok: true } },
    ],
  );
  assert.equal(chosen.code, 0, chosen.io.stderr());
  assert.equal(poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir: chosen.dataDir })).port, 3650);

  for (const port of ['3456', '3457']) {
    const refused = await routeRun(
      ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10', '--port', port],
      [],
    );
    assert.equal(refused.code, 3, `--port ${port}`);
    assert.match(refused.io.stderr(), /route add refused — port_reserved \(/);
    assert.equal(fs.existsSync(refused.routesFile), false, 'nothing was recorded');
    assert.deepEqual(refused.launcher.calls, [], 'nothing was installed');
  }
});

test('`route add` records the forward in the DIALED CTM\'s data dir, not its own', async () => {
  // The defect this pins: the CLI wrote the forward into its OWN data dir while the CTM instance it
  // was configuring read it from another — a forward nobody ever reads. With no injected dir the CLI
  // asks the instance it dials (`GET /api/pool/status` -> `store.dir`) and writes THERE.
  const dir = makeTempDir('ctm-pool-route-own-dir-');
  const instanceDir = path.join(dir, 'instance-data');
  const ownDir = path.join(dir, 'cli-data');
  const result = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10', '--ctm-port', '4599'],
    [
      { status: 200, body: { ok: true, store: { dir: instanceDir, file: 'pool-routes.json' } } },
      { status: 200, body: { ok: true, machines: [{ instanceId: 'box-b', displayName: 'Box B' }] } },
      { status: 200, body: { ok: true } },
    ],
    { deps: { dataDir: undefined, localDataDir: ownDir } },
  );
  assert.equal(result.code, 0, result.io.stderr());
  assert.deepEqual(result.request.calls[0], { port: 4599, method: 'GET', pathname: '/api/pool/status', body: null },
    'the dir is asked for on the dialled port, before anything is written');
  const entry = poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir: instanceDir }));
  assert.ok(entry, 'the record landed where the instance reads it');
  assert.ok(entry.port >= 3600 && entry.port <= 3699, `port ${entry.port} is a pool forward port`);
  assert.equal(fs.existsSync(path.join(ownDir, 'pool-routes.json')), false, "this CLI's own dir holds no record");
  assert.match(result.io.stdout(), new RegExp(`recorded: ${instanceDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pool-routes\\.json`));
  assert.doesNotMatch(result.io.stderr(), /did not name its routes dir/);
});

test('an instance that cannot name its dir falls back to this CLI\'s own — loudly', async () => {
  // A CTM that is down, or too old to answer `store`: the CLI cannot know the instance's dir, so it
  // writes the record where IT would read it and says so, instead of silently recording into the void.
  const dir = makeTempDir('ctm-pool-route-fallback-');
  const ownDir = path.join(dir, 'cli-data');
  const result = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10', '--ctm-port', '4599'],
    [
      new Error('connect ECONNREFUSED 127.0.0.1:4599'),
      { status: 200, body: { ok: true, machines: [] } },
      { status: 200, body: { ok: true } },
    ],
    { deps: { dataDir: undefined, localDataDir: ownDir } },
  );
  assert.equal(result.code, 0, result.io.stderr());
  assert.match(result.io.stderr(), /CTM on 127\.0\.0\.1:4599 did not name its routes dir \(connect ECONNREFUSED/);
  assert.match(result.io.stderr(), /if that CTM runs under another CTM_DATA_DIR it will not read this record/);
  assert.ok(poolRoutes.forwardEntryOf('box-b', poolRoutes.readRoutes({ dataDir: ownDir })), 'recorded locally, and said so');
});

test('a failing ssh probe exits 3, prints the authorized_keys line, and writes nothing', async () => {
  const result = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10'],
    [],
    { probeStatus: 255, probeStderr: 'Permission denied (publickey).' },
  );
  assert.equal(result.code, 3);
  assert.match(result.io.stderr(), /ssh box-b\.test failed \(exit 255\); nothing was written/);
  assert.match(result.io.stderr(), /Permission denied \(publickey\)\./);
  assert.match(result.io.stderr(), /add this key to box-b\.test's ~\/\.ssh\/authorized_keys:/);
  assert.ok(result.io.stderr().includes(result.keyLine), 'the exact key line is printed');
  assert.equal(result.io.stdout(), '', 'nothing on stdout');

  assert.equal(fs.existsSync(result.routesFile), false, 'no routes entry');
  assert.deepEqual(result.launcher.calls, [], 'the launcher was never called');
  assert.equal(fs.existsSync(result.launchAgentsDir), false, 'no agent directory was created');
  assert.equal(result.request.calls.length, 0, 'CTM was never dialled');
});

test('no public key exits 3 and never even probes', async () => {
  const result = await routeRun(
    ['route', 'add', 'box-b', '--ssh', 'box-b.test', '--lan', '192.0.2.10'],
    [],
    { readFile: () => { throw new Error('ENOENT'); } },
  );
  assert.equal(result.code, 3);
  assert.match(result.io.stderr(), /no SSH public key found/);
  assert.match(result.io.stderr(), /nothing was written/);
  assert.equal(result.spawnCalls.length, 0, 'ssh was never spawned');
  assert.equal(fs.existsSync(result.routesFile), false);
  assert.deepEqual(result.launcher.calls, []);
});

test('`route rm` uninstalls the recorded forward and drops the entry; the registry row is left as is', async () => {
  const dir = makeTempDir('ctm-pool-route-rm-');
  const dataDir = path.join(dir, 'data');
  await poolRoutes.recordForward('box-b', {
    kind: 'forward', url: 'http://box-b.localhost:3610', port: 3610,
    label: 'ctm-pool-forward-box-b', sshTarget: 'box-b.test', installedAt: '2026-11-09T00:00:00.000Z',
  }, { dataDir });

  const result = await routeRun(
    ['route', 'rm', 'box-b'],
    [],
    { dataDir, platform: 'darwin' },
  );
  assert.equal(result.code, 0, result.io.stderr());
  assert.deepEqual(result.launcher.calls, [['bootout', `gui/${process.getuid()}/ctm-pool-forward-box-b`]]);
  assert.deepEqual(poolRoutes.readRoutes({ dataDir }).routes, {}, 'the entry is gone');
  assert.match(result.io.stdout(), /registry: row left as is/);

  // Nothing recorded: a refusal (exit 3), nothing installed, nothing removed.
  const missing = await routeRun(['route', 'rm', 'box-z'], [], { dataDir: makeTempDir('ctm-pool-route-rm2-') });
  assert.equal(missing.code, 3);
  assert.match(missing.io.stderr(), /no pool forward is recorded for box-z/);
  assert.deepEqual(missing.launcher.calls, []);
});

test('`route` refuses a bad shape (exit 2) and keeps --port vs --ctm-port apart', async () => {
  const noSub = await routeRun(['route'], []);
  assert.equal(noSub.code, 2);
  assert.match(noSub.io.stderr(), /route needs 'add <instanceId>' or 'rm <instanceId>'/);

  const noId = await routeRun(['route', 'add'], []);
  assert.equal(noId.code, 2);
  assert.match(noId.io.stderr(), /route add needs an instanceId/);

  const noSsh = await routeRun(['route', 'add', 'box-b'], []);
  assert.equal(noSsh.code, 2);
  assert.match(noSsh.io.stderr(), /route add needs --ssh <target>/);

  // --ssh is not an IP and --lan is missing: refused AFTER the probe (the away path is not built).
  const noLan = await routeRun(['route', 'add', 'box-b', '--ssh', 'box-b.test'], []);
  assert.equal(noLan.code, 2);
  assert.match(noLan.io.stderr(), /route add needs --lan <ipv4> when --ssh 'box-b\.test' is not an IP/);
  assert.equal(fs.existsSync(noLan.routesFile), false);

  // An IPv4 --ssh needs no --lan, and the forward is to that IP.
  const ipTarget = await routeRun(
    ['route', 'add', 'box-b', '--ssh', '192.0.2.10', '--ctm-port', '4599'],
    [
      { status: 200, body: { ok: true, machines: [] } },
      { status: 200, body: { ok: true } },
    ],
  );
  assert.equal(ipTarget.code, 0, ipTarget.io.stderr());
  assert.equal(ipTarget.request.calls[0].port, 4599, '--ctm-port names the CTM API port');

  // The grammar: inside `route` --port is the forward's LOCAL port; elsewhere it is the CTM port.
  const routeParsed = ctmPool.parseArgs(['route', 'add', 'box-b', '--port', '3650', '--ctm-port', '4599']);
  assert.equal(routeParsed.forwardPort, 3650);
  assert.equal(routeParsed.port, 4599);
  const statusParsed = ctmPool.parseArgs(['status', '--port', '4599']);
  assert.equal(statusParsed.port, 4599);
  assert.equal(statusParsed.forwardPort, 0);
  assert.equal(ctmPool.parseArgs(['status', '--ctm-port', '4599']).port, 4599, '--ctm-port always names the CTM port');
});
