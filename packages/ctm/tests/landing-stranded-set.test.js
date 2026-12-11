'use strict';
// Acceptance: the stranded set — the
// commits on local main that never reached origin, each with a first-seen time and a fixed reason.
//
// The fixture is a bare `origin` plus a clone whose main carries THREE commits past origin/main, one
// of which (the side branch's own commit) is reachable ONLY through the second parent of a merge. That
// third commit is the whole point: every first-parent helper in lib/landing drops it, which is how a
// fix can sit on one machine for hours without anything saying so.
//
// Every process this needs — git, and the real `land status --json` — goes through the
// shared scratch registry (tests/helpers/landing-world.js), which owns the temp dirs, the commit
// identity and the GIT_*-scrubbed environment (tools/git-test-env.js). This file therefore spawns
// nothing itself (tools/tier-placement-lint.js keeps a unit-tier `tests/` file that spawns its own git
// out of the tree), and every temp dir it creates is removed from its own `after()`.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const stranded = require('../lib/landing/stranded');

const { mkTmp, runOk, landSync, payloadOf, cleanup, IDENTITY } = createWorldRegistry();

function head(repo) {
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

function commit(repo, file, content, message) {
  fs.writeFileSync(path.join(repo, file), content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  return head(repo);
}

// `origin` (bare) + a clone at main whose divergence is: c1 -> (s1 off a side branch) -> merge, with
// origin/main still at the base commit.
function mkStrandedWorld() {
  const root = mkTmp('ctm-landing-stranded-');
  const originDir = path.join(root, 'origin.git');
  fs.mkdirSync(originDir);
  runOk(originDir, ['init', '-q', '--bare', '-b', 'main', '.']);
  const repo = path.join(root, 'repo');
  runOk(root, ['clone', '-q', originDir, repo]);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  const base = commit(repo, 'count.txt', 'base\n', 'base');
  runOk(repo, ['push', '-q', 'origin', 'main']);
  const c1 = commit(repo, 'a.txt', 'one\n', 'a1');
  runOk(repo, ['checkout', '-q', '-b', 'side']);
  const s1 = commit(repo, 'side.txt', 'side\n', 's1');
  runOk(repo, ['checkout', '-q', 'main']);
  runOk(repo, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
  const merge = head(repo);
  return { root, repo, originDir, base, c1, s1, merge, landing: path.join(repo, '.git', 'landing') };
}

function bySha(set) {
  return Object.fromEntries(set.items.map((item) => [item.sha, item]));
}

let worldA1; // validated/main points at the oldest stranded commit
let worldA2; // No validated ref at all
let worldB; // first-seen kept, pruning after origin advances
let worldC; // No origin ref
let worldD; // The CLI
let plainDir; // not a repository at all

before(() => {
  worldA1 = mkStrandedWorld();
  worldA2 = mkStrandedWorld();
  worldB = mkStrandedWorld();
  worldC = mkStrandedWorld();
  worldD = mkStrandedWorld();
  plainDir = mkTmp('ctm-landing-stranded-plain-');
});

after(async () => {
  await cleanup();
});

describe('stranded set', () => {
  test('three commits past origin, one reachable only through a side merge, each with its reason', () => {
    const world = worldA1;
    // The fixture first, so a failure below is read in the right context: plain rev-list sees 3
    // commits, `--first-parent` sees 2 (s1 arrived through the merge's SECOND parent).
    const plain = runOk(world.repo, ['rev-list', 'origin/main..main']).trim().split('\n');
    const firstParent = runOk(world.repo, ['rev-list', '--first-parent', 'origin/main..main']).trim().split('\n');
    assert.strictEqual(plain.length, 3, 'the fixture carries three commits past origin/main');
    assert.deepStrictEqual(firstParent.slice().sort(), [world.c1, world.merge].sort(), 's1 is second-parent only');

    // The validated tip is the OLDEST stranded commit: that one is already validated (this box just
    // has not pushed it); the two commits after it were never validated.
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.c1]);

    const set = stranded.strandedSet({ workdir: world.repo, root: world.landing, now: () => 1000 });
    assert.strictEqual(set.count, 3);
    assert.strictEqual(set.oldestAgeMs, 0);
    // Newest first: the branch tip leads, and the order is git's own plain-rev-list order (NOT the
    // first-parent sequence, which would have dropped s1).
    assert.strictEqual(set.items[0].sha, world.merge, 'the tip is the newest item');
    assert.deepStrictEqual(set.items.map((item) => item.sha), plain);
    const items = bySha(set);
    assert.strictEqual(items[world.merge].subject, 'merge side');
    assert.strictEqual(items[world.s1].subject, 's1');
    assert.strictEqual(items[world.c1].subject, 'a1');
    assert.strictEqual(items[world.c1].reason, 'not_synced', 'already validated, just not pushed');
    assert.strictEqual(items[world.s1].reason, 'past_validated');
    assert.strictEqual(items[world.merge].reason, 'past_validated');
    assert.deepStrictEqual(set.items.map((item) => item.firstSeenAt), [1000, 1000, 1000]);
  });

  test('with no validated ref every stranded commit is past_validated', () => {
    const world = worldA2;
    const set = stranded.strandedSet({ workdir: world.repo, root: world.landing });
    assert.strictEqual(set.count, 3);
    assert.deepStrictEqual(set.items.map((item) => item.reason), ['past_validated', 'past_validated', 'past_validated']);
  });

  test('no fetch — the set is measured against the local tracking ref as it stands', () => {
    // origin.git has never received c1/s1/merge, and the module has no network path of its own: the
    // set is the divergence from origin/main as the last sync left it.
    assert.strictEqual(runOk(worldA2.originDir, ['rev-parse', 'refs/heads/main']).trim(), worldA2.base);
  });
});

describe('stranded first-seen ledger', () => {
  test('the first sighting is kept across calls; a sha that reaches origin is pruned', () => {
    const world = worldB;
    const ledgerFile = path.join(world.landing, stranded.SEEN_FILE);

    const first = stranded.strandedSet({ workdir: world.repo, root: world.landing, now: () => 5000 });
    assert.strictEqual(first.count, 3);
    assert.deepStrictEqual(first.items.map((item) => item.firstSeenAt), [5000, 5000, 5000]);
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    assert.deepStrictEqual(
      Object.keys(ledger).filter((key) => key !== 'contract').sort(),
      [world.c1, world.s1, world.merge].sort(),
      'one ledger row per stranded sha',
    );

    // A later call keeps the FIRST sighting and only moves the age.
    const second = stranded.strandedSet({ workdir: world.repo, root: world.landing, now: () => 9000 });
    assert.deepStrictEqual(second.items.map((item) => item.firstSeenAt), [5000, 5000, 5000]);
    assert.strictEqual(second.oldestAgeMs, 4000);

    // Origin advances to c1: that sha is no longer stranded, so it is pruned from the ledger (the
    // other two keep the timestamps they already had).
    runOk(world.repo, ['push', '-q', 'origin', `${world.c1}:refs/heads/main`]);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'refs/remotes/origin/main']).trim(), world.c1);

    const third = stranded.strandedSet({ workdir: world.repo, root: world.landing, now: () => 12000 });
    assert.strictEqual(third.count, 2);
    assert.deepStrictEqual(third.items.map((item) => item.sha), [world.merge, world.s1]);
    assert.strictEqual(third.oldestAgeMs, 7000);
    const after = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    assert.ok(!Object.prototype.hasOwnProperty.call(after, world.c1), 'the now-synced sha is gone from the ledger');
    assert.strictEqual(after[world.s1], 5000);
    assert.strictEqual(after[world.merge], 5000);
  });
});

describe('stranded set, absent refs', () => {
  test('a missing origin ref is a null summary, never a throw', () => {
    const world = worldC;
    runOk(world.repo, ['update-ref', '-d', 'refs/remotes/origin/main']);
    assert.strictEqual(stranded.strandedSummary({ workdir: world.repo, root: world.landing }), null);
    assert.strictEqual(stranded.strandedSet({ workdir: world.repo, root: world.landing }), null);
  });

  test('a directory that is not a repository is a null summary, never a throw', () => {
    assert.strictEqual(stranded.strandedSummary({ workdir: plainDir, root: path.join(plainDir, 'landing') }), null);
  });
});

describe('land status --json', () => {
  test('the status payload carries the stranded key', () => {
    const world = worldD;
    const result = landSync(null, world.repo, ['status', '--json']);
    assert.strictEqual(result.status, 0, `land status exited ${result.status}: ${result.stderr}`);
    const payload = payloadOf(result);
    assert.ok(Object.prototype.hasOwnProperty.call(payload, 'stranded'), 'the payload has a stranded key');
    assert.strictEqual(payload.stranded.count, 3, JSON.stringify(payload.stranded));
    assert.strictEqual(payload.stranded.items[0].sha, world.merge);
    assert.strictEqual(payload.stranded.items[0].subject, 'merge side');
    assert.strictEqual(payload.stranded.oldestAgeMs, 0);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Acceptance: the pool-channel transport for `land forward`.
 * A stranded box hands its packet to the
 * integrator over the CTM hub-bridge lane as the PURPOSE-SCOPED op `landing.forward` (tier 'none')
 * instead of `fs.put` + `exec` (both tier 'exec', which a box only allows behind a user grant — 6 of 6
 * forwards were refused `hub_grant_required`). Nothing here shells out, and nothing needs a trust file.
 *
 * PURE UNIT TEST: no child_process, no git spawn, no network. `callBridge` is injected, so every
 * bridge answer — accepted, refused, unreachable — is a plain object here. The scratch files live under
 * os.tmpdir() and are removed in `after()`. The one child process this file can possibly cause is the
 * ssh transport's own spawnSync, and that is exactly what the "no ssh" cases assert does NOT happen
 * (its shim would leave a marker file).
 * ---------------------------------------------------------------------------------------------- */

const crypto = require('node:crypto');
const os = require('node:os');

const forward = require('../lib/landing/forward');
const forwardOp = require('../lib/landing/forward-op');
const pool = require('../lib/landing/forward-pool-transport');

// The op a packet rides, and the identity that carries it: a MIRROR pool member (the bridge body's
// `machine`) plus the CTM session on it (the lane resolves the caller's machine FROM the session), so
// both are invented ids. The session is uuid-shaped because the receiver validates `--session` against
// its own rule.
const OP = 'landing.forward';
const MIRROR_MACHINE = 'box-member-b';
const SESSION = 'deadbeef-8a4d-4e19-b7c2-9d0e1f3a6b58';

const tmps = [];
// Env this file owns (read/replace in before(), restore in after() — never set at module top).
const ENV_KEYS = [
  'PATH', 'CTM_PORT', 'DEV_CTM_PORT', 'CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN',
  'CTM_SESSION_MEMORY_API_BASE_URL', 'CTM_API_BASE_URL', 'CTM_BASE_URL',
];
let savedEnv = {};

function mkPoolTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmps.push(dir);
  return dir;
}

// The ssh/scp shims: `sshTransport` calls `scp -o BatchMode=yes -q <src> <remote>:<dest>` and
// `ssh -o BatchMode=yes <remote> <command>`. Each shim only records that it WAS RUN — the whole
// point is to prove the pool path never reaches them.
let shims = null;
function sshMarkers() {
  return {
    scp: path.join(shims, 'scp.was-run'),
    ssh: path.join(shims, 'ssh.was-run'),
  };
}

before(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  delete process.env.CTM_TOKEN;
  delete process.env.MEMDA_CTM_TOKEN;
  delete process.env.CTM_API_TOKEN;
  delete process.env.CTM_SESSION_MEMORY_API_BASE_URL;
  delete process.env.CTM_API_BASE_URL;
  delete process.env.CTM_BASE_URL;
  delete process.env.DEV_CTM_PORT;
  process.env.CTM_PORT = '3999';
  shims = mkPoolTmp('forward-pool-shims-');
  const { scp, ssh } = sshMarkers();
  fs.writeFileSync(path.join(shims, 'scp'), `#!/bin/sh\ntouch "${scp}"\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(shims, 'ssh'), `#!/bin/sh\ntouch "${ssh}"\nexit 0\n`, { mode: 0o755 });
  process.env.PATH = `${shims}${path.delimiter}${process.env.PATH}`;
});

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of tmps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  tmps.length = 0;
});

function sha(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** A recorder that answers ONE canned reply (or a function of the request). */
function bridgeStub(reply = { ok: true, result: {} }) {
  const calls = [];
  return {
    calls,
    fn: async (request) => {
      calls.push(request);
      return typeof reply === 'function' ? reply(request) : reply;
    },
  };
}

/**
 * The integrator's half of the op, in memory: it ACCUMULATES the chunks the way the receiver's inbox
 * does (`<file>:<uploadId>` holds the bytes received so far), so a case can read back exactly what the
 * receiver would have written — which is what makes "the file arrived intact" an assertion instead of
 * an assumption. `refuse(request)` answers a `{code,message}` refusal for the requests a case wants
 * refused (null = accepted).
 */
function opBridge({ refuse = () => null } = {}) {
  const calls = [];
  const parts = new Map();
  const keyOf = (args) => `${args.file}:${args.uploadId}`;
  return {
    calls,
    parts,
    fn: async (request) => {
      calls.push(request);
      const refusal = refuse(request);
      if (refusal) return { ok: false, error: refusal };
      const args = request.args || {};
      if (args.stage === 'probe') {
        return { ok: true, result: { ok: true, op_version: forwardOp.FORWARD_OP_VERSION, role: 'integrator', boxId: 'box-a', integrator: 'box-a' } };
      }
      if (args.stage === 'chunk') {
        const held = parts.get(keyOf(args)) || Buffer.alloc(0);
        assert.equal(args.offset, held.length, 'a chunk arrives at the offset the part already holds');
        const slice = Buffer.from(args.data, 'base64');
        assert.equal(args.chunkSha256, sha(slice), 'the chunk carries the digest of its own bytes');
        parts.set(keyOf(args), Buffer.concat([held, slice]));
        return { ok: true, result: { ok: true, received: held.length + slice.length } };
      }
      if (args.stage === 'commit') {
        const whole = parts.get(keyOf(args)) || Buffer.alloc(0);
        return { ok: true, result: { ok: true, path: `/srv/integrator/landing-inbox/box-b/j1/${args.file}`, bytes: whole.length, sha256: args.sha256 } };
      }
      if (args.stage === 'abort') {
        parts.delete(keyOf(args));
        return { ok: true, result: { ok: true, removed: true } };
      }
      if (args.stage === 'import') {
        return { ok: true, result: { status: 0, stdout: `${JSON.stringify({ contract: 1, ok: true, jobId: 'j-remote-1' })}\n`, stderr: '' } };
      }
      throw new Error(`the transport sent an unexpected stage: ${JSON.stringify(args.stage)}`);
    },
  };
}

/** One packet on disk: a bundle of `chunks` chunks (each `PUT_CHUNK_BYTES`) and its JSON packet. */
function packetOnDisk(dir, { chunks = 1, packet = '{}', name = 'j1' } = {}) {
  const bundlePath = path.join(dir, `land-forward-${name}.bundle`);
  const packetPath = path.join(dir, `land-forward-${name}.json`);
  const bundle = crypto.randomBytes((chunks - 1) * pool.PUT_CHUNK_BYTES + Math.max(1, Math.floor(pool.PUT_CHUNK_BYTES / 2)));
  fs.writeFileSync(bundlePath, bundle);
  fs.writeFileSync(packetPath, packet);
  return { bundlePath, packetPath, bundle, packet: Buffer.from(packet) };
}

/** Every stage the transport sent, in order. */
function stagesOf(calls) {
  return calls.map((request) => (request.args || {}).stage);
}

describe('forwardPacket ships the packet as the one purpose-scoped op', () => {
  test('chunk...commit for BOTH files, then ONE import — every call `op: landing.forward`', async () => {
    const dir = mkPoolTmp('forward-op-ship-');
    const files = packetOnDisk(dir, { chunks: 3 });
    const bridge = opBridge();
    const transport = pool.createPoolTransport({
      machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn,
    });

    const result = await transport.forwardPacket({
      bundlePath: files.bundlePath, packetPath: files.packetPath, repo: '/srv/integrator/tools',
      from: 'box-b', jobId: 'j1', session: SESSION,
    });

    // The import's own answer, in the shape the ssh path's `exec` produced — forward.js parses it as is.
    assert.deepEqual(result, { status: 0, stdout: `${JSON.stringify({ contract: 1, ok: true, jobId: 'j-remote-1' })}\n`, stderr: '' });

    // ONE op for everything, and one stage sequence: bundle (3 chunks) → commit → proofs (1 chunk) →
    // commit → import. No fs.put, no exec, no abort.
    assert.deepEqual([...new Set(bridge.calls.map((request) => request.op))], [OP]);
    assert.deepEqual(stagesOf(bridge.calls), ['chunk', 'chunk', 'chunk', 'commit', 'chunk', 'commit', 'import']);
    // The op's own name is the RECEIVER's (never a second literal): a rename on either side fails here.
    assert.equal(OP, forwardOp.FORWARD_OP);

    // Every request carries the caller identity the lane resolves the caller's machine from, and the
    // target member — never a command string and never a destination the caller chose.
    for (const request of bridge.calls) {
      assert.equal(request.callerSessionId, SESSION);
      assert.equal(request.machine, MIRROR_MACHINE);
      assert.equal(request.args.repo, '/srv/integrator/tools');
      assert.equal(request.args.from, 'box-b');
      assert.equal(request.args.jobId, 'j1');
      assert.equal(request.args.command, undefined, 'no command is built on this path');
    }
    // The two files really arrived, byte for byte, under the derived names the receiver files them as.
    const bundleKey = [...bridge.parts.keys()].find((entry) => entry.startsWith('bundle:'));
    const proofsKey = [...bridge.parts.keys()].find((entry) => entry.startsWith('proofs:'));
    assert.deepEqual(bridge.parts.get(bundleKey), files.bundle);
    assert.deepEqual(bridge.parts.get(proofsKey), files.packet);
    // One upload id per file, distinct, in the receiver's own 32-hex shape (PUT_UPLOAD_ID_RE).
    assert.notEqual(bundleKey.split(':')[1], proofsKey.split(':')[1]);
    assert.match(bundleKey.split(':')[1], /^[a-f0-9]{32}$/);
    // The import names the SUBMITTING session (the receiver records it beside the forwarder).
    const imported = bridge.calls.find((request) => request.args.stage === 'import');
    assert.deepEqual(imported.args, { stage: 'import', repo: '/srv/integrator/tools', from: 'box-b', jobId: 'j1', session: SESSION });
    // The commit names the whole file — the receiver checks its size and digest against its own part.
    const commitCall = bridge.calls.find((request) => request.args.stage === 'commit' && request.args.file === 'bundle');
    assert.equal(commitCall.args.size, files.bundle.length);
    assert.equal(commitCall.args.sha256, sha(files.bundle));
    assert.equal(commitCall.args.overwrite, undefined, 'the receiver owns overwrite (a re-forward replaces its own packet)');
    assert.equal(fs.existsSync(sshMarkers().scp), false, 'nothing fell back to scp');
    assert.equal(fs.existsSync(sshMarkers().ssh), false, 'nothing fell back to ssh');
  });

  test('forward.send() relays the import answer through the transport seam, with no shell involved', async () => {
    const dir = mkPoolTmp('forward-op-send-');
    const files = packetOnDisk(dir, { chunks: 1 });
    const bridge = opBridge();
    const transport = pool.createPoolTransport({
      machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn,
    });

    // The packet shape `buildPacket` returns (jobId at the top level) and the one a REPLAY reads back
    // from the outbox (the same id under `meta`) — both reach the transport as the ref-path segment.
    for (const packet of [{ ...files, jobId: 'j1' }, { ...files, meta: { jobId: 'j1' } }]) {
      const result = await forward.send(packet, { transport, integratorRepo: '/srv/integrator/tools', from: 'box-b', session: SESSION });
      assert.equal(result.ok, true);
      assert.equal(result.integratorJobId, 'j-remote-1');
      assert.equal(result.status, 0);
      assert.equal(result.payload.jobId, 'j-remote-1');
    }
    assert.deepEqual([...new Set(bridge.calls.map((request) => request.op))], [OP]);
    for (const request of bridge.calls.filter((entry) => entry.args.stage === 'import')) {
      assert.equal(request.args.jobId, 'j1', 'both packet shapes carry the job id the receiver files it under');
    }
    assert.equal(fs.existsSync(sshMarkers().ssh), false);
  });

  test('an integrator that REFUSES the import is data send() relays (never a transport throw)', async () => {
    const dir = mkPoolTmp('forward-op-refuse-');
    const files = packetOnDisk(dir, { chunks: 1 });
    const refusalPayload = { contract: 1, ok: false, error: { code: 'conflict_at_submit', message: 'branch conflicts with main' }, paths: ['src/base.txt'] };
    const bridge = opBridge();
    const transport = pool.createPoolTransport({
      machine: MIRROR_MACHINE,
      callerSessionId: SESSION,
      callBridge: async (request) => {
        if ((request.args || {}).stage === 'import') {
          bridge.calls.push(request);
          return { ok: true, result: { status: 3, stdout: `${JSON.stringify(refusalPayload)}\n`, stderr: '' } };
        }
        return bridge.fn(request);
      },
    });
    const result = await forward.send({ ...files, jobId: 'j1' }, { transport, integratorRepo: '/srv', from: 'box-b', session: SESSION });
    assert.equal(result.ok, false);
    assert.deepEqual(result.payload, refusalPayload);
    assert.equal(result.status, 3);
  });

  test('probe() asks the integrator for its own verdict, normalized, and writes nothing else', async () => {
    const bridge = opBridge();
    const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn });
    const probe = await transport.probe({ repo: '/srv/integrator/tools' });
    assert.deepEqual(probe, { ok: true, opVersion: 1, role: 'integrator', boxId: 'box-a', integrator: 'box-a' });
    assert.equal(bridge.calls.length, 1, 'a probe is ONE read');
    assert.deepEqual(bridge.calls[0], {
      callerSessionId: SESSION,
      op: OP,
      args: { stage: 'probe', repo: '/srv/integrator/tools' },
      machine: MIRROR_MACHINE,
      deadlineMs: pool.PROBE_DEADLINE_MS,
    });
  });
});

describe('refusals are typed, aborted, and classified', () => {
  test('a refused CHUNK sends `abort` (best effort) and throws the lane\'s own code', async () => {
    const dir = mkPoolTmp('forward-op-chunk-refused-');
    const files = packetOnDisk(dir, { chunks: 2 });
    const bridge = opBridge({ refuse: (request) => (request.args.stage === 'chunk' && request.args.offset > 0 ? { code: 'too_large', message: 'over the 64 MiB inbox cap' } : null) });
    const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn });

    await assert.rejects(
      () => transport.forwardPacket({ bundlePath: files.bundlePath, packetPath: files.packetPath, repo: '/srv', from: 'box-b', jobId: 'j1', session: SESSION }),
      (error) => {
        assert.equal(error.code, pool.REFUSED_CODE);
        assert.equal(error.detail.code, 'too_large');
        assert.match(error.message, /too_large/);
        return true;
      },
    );
    // The first refusal is the answer: ONE abort for the file that had a part, and no import.
    assert.deepEqual(stagesOf(bridge.calls), ['chunk', 'chunk', 'abort']);
    const [first, second, abortCall] = bridge.calls;
    assert.equal(abortCall.args.file, 'bundle');
    assert.equal(abortCall.args.uploadId, second.args.uploadId, 'the abort names the upload that was in flight');
    assert.equal(abortCall.args.uploadId, first.args.uploadId);
    assert.equal(fs.existsSync(sshMarkers().scp), false, 'a refusal is never retried over scp');
  });

  test('a refused COMMIT sends `abort` too', async () => {
    const dir = mkPoolTmp('forward-op-commit-refused-');
    const files = packetOnDisk(dir, { chunks: 1 });
    const bridge = opBridge({ refuse: (request) => (request.args.stage === 'commit' ? { code: 'sha256_mismatch', message: 'the part does not hash to the commit' } : null) });
    const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn });
    await assert.rejects(
      () => transport.forwardPacket({ bundlePath: files.bundlePath, packetPath: files.packetPath, repo: '/srv', from: 'box-b', jobId: 'j1', session: SESSION }),
      (error) => error.code === pool.REFUSED_CODE && error.detail.code === 'sha256_mismatch',
    );
    assert.deepEqual(stagesOf(bridge.calls), ['chunk', 'commit', 'abort']);
  });

  test('a local budget expiry aborts the part it had already sent, and never sends an import', async () => {
    const dir = mkPoolTmp('forward-op-budget-');
    const files = packetOnDisk(dir, { chunks: 3 });
    const bridge = opBridge();
    // The clock reads 0 for the first four reads (the start, the first chunk's check and deadline, the
    // second chunk's check) and is past the file's budget afterwards — a target that answers but crawls.
    let reads = 0;
    const transport = pool.createPoolTransport({
      machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn, now: () => (reads++ < 4 ? 0 : 10 * pool.PUT_DEADLINE_MS),
    });
    await assert.rejects(
      () => transport.forwardPacket({ bundlePath: files.bundlePath, packetPath: files.packetPath, repo: '/srv', from: 'box-b', jobId: 'j1', session: SESSION }),
      (error) => {
        assert.equal(error.code, pool.REFUSED_CODE);
        assert.equal(error.detail.code, 'forward_deadline');
        return true;
      },
    );
    const stages = stagesOf(bridge.calls);
    assert.equal(stages[stages.length - 1], 'abort', 'the partial upload is released');
    assert.equal(stages.includes('import'), false, 'a file that never committed is never imported');
  });

  test('an unreadable packet file is a NAMED refusal, not a bare ENOENT', async () => {
    const dir = mkPoolTmp('forward-op-missing-');
    const bridge = opBridge();
    const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn });
    await assert.rejects(
      () => transport.forwardPacket({ bundlePath: path.join(dir, 'gone.bundle'), packetPath: path.join(dir, 'gone.json'), repo: '/srv', from: 'box-b', jobId: 'j1' }),
      (error) => {
        assert.equal(error.code, pool.REFUSED_CODE);
        assert.equal(error.detail.code, 'source_unreadable');
        return true;
      },
    );
    assert.deepEqual(bridge.calls, [], 'nothing was asked of the lane');
  });

  test('op_unknown / relay_op_not_allowed / relay_unsupported are TRANSIENT (a rollout), the refusals are not', async () => {
    // The mirror's own classification of what the transport threw: transient parks the job and replays
    // the same packet; permanent finishes it `failed/forward_failed`.
    async function refusalFor(code, stage) {
      const dir = mkPoolTmp('forward-op-refusal-');
      const files = packetOnDisk(dir, { chunks: 1 });
      const bridge = opBridge({ refuse: (request) => (request.args.stage === stage ? { code, message: `${code} happened` } : null) });
      const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn });
      try {
        await transport.forwardPacket({ bundlePath: files.bundlePath, packetPath: files.packetPath, repo: '/srv', from: 'box-b', jobId: 'j1', session: SESSION });
        assert.fail(`expected a ${code} refusal`);
      } catch (error) {
        assert.equal(error.code, pool.REFUSED_CODE);
        assert.equal(error.detail.code, code);
        return error;
      }
      return null;
    }
    // Rollout: an integrator (or hub) that does not carry the op yet. The job must WAIT, not fail.
    // (The refusal is staged on a CHUNK — the first request a real forward sends at a target that
    // does not know the op would be answered `op_unknown` there too.)
    for (const code of ['op_unknown', 'relay_op_not_allowed', 'relay_unsupported']) {
      assert.equal(forward.isTransientForwardError(await refusalFor(code, 'chunk')), true, `${code} is transient`);
    }
    // The receiver's own verdicts are permanent: a box that is not the integrator, or a repo that
    // is not a landing checkout, will not become one by waiting.
    for (const code of ['not_integrator', 'repo_invalid', 'segment_invalid', 'hub_grant_required']) {
      assert.equal(forward.isTransientForwardError(await refusalFor(code, 'chunk')), false, `${code} is permanent`);
    }
  });

  test('the transient set is the rollout/link set, and a bare refusal is not in it', () => {
    const refusalOf = (code) => {
      const error = new Error(`${code}: refused`);
      error.code = 'forward_transport_refused';
      error.detail = { code, message: `${code}: refused` };
      return error;
    };
    for (const code of ['op_unknown', 'relay_op_not_allowed', 'relay_unsupported', 'hub_unreachable', 'timed_out', 'target_side_unreachable']) {
      assert.equal(forward.isTransientForwardError(refusalOf(code)), true, `${code} is transient`);
    }
    for (const code of ['not_integrator', 'repo_invalid', 'segment_invalid', 'too_large', 'source_unreadable', 'forward_deadline']) {
      assert.equal(forward.isTransientForwardError(refusalOf(code)), false, `${code} is permanent`);
    }
    const bare = new Error('refused');
    bare.code = 'forward_transport_refused';
    assert.equal(forward.isTransientForwardError(bare), false, 'a refusal with no lane reason names nothing to wait for');
  });

  test('inspect() reads the integrator\'s job through the op — one call, the child\'s own answer', async () => {
    const bridge = opBridge();
    const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridge.fn });
    const stdout = `${JSON.stringify({ contract: 1, job: { id: 'jr-int-7', state: 'queued' } })}\n`;
    const call = bridgeStub({ ok: true, result: { status: 0, stdout, stderr: '' } });
    const reading = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: call.fn });
    assert.deepEqual(await reading.inspect({ repo: '/srv/integrator/tools', jobId: 'jr-int-7' }), { status: 0, stdout, stderr: '' });
    assert.equal(call.calls.length, 1, 'a read-back is ONE op call');
    assert.deepEqual(call.calls[0], {
      callerSessionId: SESSION,
      op: OP,
      args: { stage: 'inspect', repo: '/srv/integrator/tools', jobId: 'jr-int-7' },
      machine: MIRROR_MACHINE,
      deadlineMs: pool.INSPECT_TIMEOUT_MS,
    });
    // An old integrator that does not know the stage is the SAME transient class as an old one that
    // does not know the op: the wait loop and the watcher report it and retry.
    const old = pool.createPoolTransport({
      machine: MIRROR_MACHINE, callerSessionId: SESSION,
      callBridge: bridgeStub({ ok: false, error: { code: 'op_unknown', message: 'unknown bridge op: landing.forward' } }).fn,
    });
    await assert.rejects(() => old.inspect({ repo: '/srv', jobId: 'jr-int-7' }), (error) => {
      assert.equal(error.code, pool.REFUSED_CODE);
      assert.equal(error.detail.code, 'op_unknown');
      assert.equal(forward.isTransientForwardError(error), true, 'a rollout read is transient');
      return true;
    });
    assert.equal(bridge.calls.length, 0, 'the unused recorder was never asked');
  });

  test('`land wait` reads the forwarded job through the op and writes the state back locally', async () => {
    // The whole read-back path, in process: a mirror's job in state `forwarded`, one poll through
    // `syncForwardedOnce` with the POOL transport (which has no `exec` at all), and the integrator's
    // own answer landing on the local record.
    const root = path.join(mkPoolTmp('forward-op-readback-'), 'landing');
    fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
    const id = 'job-readback-1';
    fs.writeFileSync(path.join(root, 'jobs', `${id}.json`), JSON.stringify({
      contract: 1,
      id,
      state: 'forwarded',
      branch: 'work',
      reason: null,
      forwarded: { integrator: 'box-a', integratorJobId: 'j-remote-1', base: 'a'.repeat(40), at: '2026-01-01T00:00:00.000Z', proofs: 0 },
    }));
    const ctx = { cwd: root, root, top: root, common: root, landing: root };
    const payload = { contract: 1, job: { id: 'j-remote-1', state: 'running', reason: null } };
    const call = bridgeStub({ ok: true, result: { status: 0, stdout: `${JSON.stringify(payload)}\n`, stderr: '' } });
    const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: call.fn });
    assert.equal(transport.exec, undefined, 'this carrier has no exec: the read rides the op');

    // A non-terminal answer is reported, not written back.
    assert.deepEqual(await forward.syncForwardedOnce(ctx, id, { transport, integratorRepo: '/srv/tools' }), { terminal: false, remote: payload.job });
    // A terminal one IS written onto the local job, exactly as the ssh carrier's read does it.
    const terminal = { ok: true, result: { status: 0, stdout: `${JSON.stringify({ contract: 1, job: { id: 'j-remote-1', state: 'landed', reason: null, train: 'b'.repeat(40) } })}\n`, stderr: '' } };
    const synced = await forward.syncForwardedOnce(ctx, id, {
      transport: pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridgeStub(terminal).fn }),
      integratorRepo: '/srv/tools',
    });
    assert.equal(synced.terminal, true);
    const local = JSON.parse(fs.readFileSync(path.join(root, 'jobs', `${id}.json`), 'utf8'));
    assert.equal(local.state, 'landed');
    assert.equal(local.forwarded.remoteState, 'landed');
    assert.equal(local.forwarded.landedCommit, 'b'.repeat(40));
    assert.deepEqual(call.calls.map((request) => request.args.stage), ['inspect'], 'no chunk, no import, no exec');
  });

  test('probe() travels the same refusal mapping (an old integrator answers op_unknown)', async () => {
    const transport = pool.createPoolTransport({
      machine: MIRROR_MACHINE, callerSessionId: SESSION,
      callBridge: bridgeStub({ ok: false, error: { code: 'op_unknown', message: 'unknown bridge op: landing.forward' } }).fn,
    });
    await assert.rejects(() => transport.probe({ repo: '/srv' }), (error) => {
      assert.equal(error.code, pool.REFUSED_CODE);
      assert.equal(error.detail.code, 'op_unknown');
      assert.equal(forward.isTransientForwardError(error), true);
      return true;
    });
  });
});

describe('the pool transport carries the op and nothing else', () => {
  test('forward-pool-transport.js has no exec op and no fs.put call', () => {
    const source = fs.readFileSync(require.resolve('../lib/landing/forward-pool-transport'), 'utf8');
    // The expected string scan: a shell path that comes back fails HERE rather than at the
    // first real forward. Comments are stripped (prose may name what the file replaced), but STRING
    // LITERALS are kept — a body op is a string, so masking strings would hide exactly what this
    // checks.
    const { stripComments } = require('../../../tools/lib/lint-mask.js');
    const code = stripComments(source);
    assert.equal(/op:\s*['"`]exec['"`]/.test(code), false, 'no exec op may be sent');
    assert.equal(/['"`]exec['"`]/.test(code), false, 'the exec op name is not used at all');
    assert.equal(/fs\.put/.test(code), false, 'no fs.put call (or reference) may remain');
    // The one op it DOES send is the receiver's own name, through the one constant.
    assert.match(code, /op:\s*FORWARD_OP/, 'every call is built from the one FORWARD_OP constant');
  });

  test('forward-op.js runs its import with a literal argv and no shell', () => {
    const source = fs.readFileSync(require.resolve('../lib/landing/forward-op'), 'utf8');
    const { stripComments } = require('../../../tools/lib/lint-mask.js');
    const code = stripComments(source);
    // The ONE argv — `land.js import …` — is literals plus validated segments, and the launcher
    // is the brokered execFile (node's default `shell: false`, and lib/process-launch refuses an
    // explicit one), so no caller can add an argument or a metacharacter.
    assert.match(code, /'import', '--repo', repo, '--bundle', bundlePath, '--proofs', proofsPath, '--from', from/);
    assert.equal(/shell:\s*true/.test(code), false, 'no shell is ever requested');
    assert.equal(/\bexecSync\b/.test(code), false, 'nothing blocks the CTM event loop');
  });
});

describe('the pool transport is selected by config and maps to the typed refusal', () => {
  test('transportFor selects the op-carrying transport from `via: pool` without touching ssh', async () => {
    const bridge = opBridge();
    // A real directory that is not a repository: the box-local `landing.integratorMachine` read finds
    // nothing, so the caller's `machine` is the target.
    const transport = forward.transportFor(mkPoolTmp('forward-op-select-'), {
      via: 'pool', machine: MIRROR_MACHINE, integratorRepo: '/srv/integrator/tools', session: SESSION, callBridge: bridge.fn,
    });
    assert.equal(typeof transport.probe, 'function');
    assert.equal(typeof transport.forwardPacket, 'function');
    assert.equal(transport.put, undefined, 'the shell-era methods are gone: there is no second path');
    assert.equal(transport.exec, undefined);
    await transport.probe({ repo: '/srv/integrator/tools' });
    assert.equal(bridge.calls.length, 1);
    assert.equal(fs.existsSync(sshMarkers().scp), false, 'the pool transport did not shell out to scp');
    assert.equal(fs.existsSync(sshMarkers().ssh), false, 'the pool transport did not shell out to ssh');
  });

  test('the box-local landing.integratorMachine names the pool member, not the committed box id', async () => {
    // The smallest repository git recognises, written by hand (a unit-tier file spawns nothing itself):
    // its LOCAL config maps the committed box id to the pool member.
    const repo = mkPoolTmp('forward-op-member-');
    fs.mkdirSync(path.join(repo, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(repo, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[landing]\n\tintegratorMachine = member-x\n');
    const bridge = opBridge();
    const transport = forward.transportFor(repo, {
      via: 'pool', machine: 'box-neutral-id', integratorRepo: '/srv', session: SESSION, callBridge: bridge.fn,
    });
    await transport.probe({ repo: '/srv' });
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].machine, 'member-x', 'the hub is asked for the pool member this clone maps the id to');
  });

  test('an unknown landing.transport is a refusal, not a silent ssh', () => {
    assert.throws(() => forward.transportFor('/not/a/repo', { via: 'carrier-pigeon', machine: MIRROR_MACHINE, integratorRepo: '/srv' }), (error) => {
      assert.equal(error.code, 'integrator_unreachable');
      assert.equal(error.via, 'carrier-pigeon');
      return true;
    });
  });

  test('hub_grant_required surfaces as forward_transport_refused with the bridge code', async () => {
    const refusal = { ok: false, error: { code: 'hub_grant_required', message: 'no exec grant for this session', tier: 'exec' } };
    const dir = mkPoolTmp('forward-op-grant-');
    const files = packetOnDisk(dir, { chunks: 1 });
    const transport = pool.createPoolTransport({ machine: MIRROR_MACHINE, callerSessionId: SESSION, callBridge: bridgeStub(refusal).fn });
    await assert.rejects(() => transport.probe({ repo: '/srv' }), (error) => {
      assert.equal(error.code, pool.REFUSED_CODE);
      assert.equal(error.detail.code, 'hub_grant_required');
      assert.match(error.message, /hub_grant_required/);
      return true;
    });
    await assert.rejects(
      () => transport.forwardPacket({ bundlePath: files.bundlePath, packetPath: files.packetPath, repo: '/srv', from: 'box-b', jobId: 'j1', session: SESSION }),
      (error) => {
        assert.equal(error.code, pool.REFUSED_CODE);
        assert.equal(error.detail.code, 'hub_grant_required');
        return true;
      },
    );
    assert.equal(fs.existsSync(sshMarkers().ssh), false, 'a refusal is never retried over ssh');
    assert.equal(fs.existsSync(sshMarkers().scp), false, 'a refusal is never retried over ssh');
  });

  test('relay_op_not_allowed / hub_unreachable keep their own code inside the typed refusal', async () => {
    for (const code of ['relay_op_not_allowed', 'hub_unreachable', 'caller_session_not_on_machine']) {
      const transport = pool.createPoolTransport({
        machine: MIRROR_MACHINE, callerSessionId: SESSION,
        callBridge: bridgeStub({ ok: false, error: { code, message: `${code} happened` } }).fn,
      });
      await assert.rejects(() => transport.probe({ repo: '/srv' }), (error) => {
        assert.equal(error.code, pool.REFUSED_CODE);
        assert.equal(error.detail.code, code);
        assert.equal(error.detail.message, `${code} happened`);
        return true;
      });
    }
  });

  test('an empty stage answer is read as "nothing", never as an invented success', async () => {
    const transport = pool.createPoolTransport({
      machine: MIRROR_MACHINE, callerSessionId: SESSION,
      callBridge: bridgeStub({ ok: true, result: null }).fn,
    });
    // A probe with no fields is still `ok` (the lane accepted it); a caller that needs a boxId reads
    // null rather than a guess.
    assert.deepEqual(await transport.probe({ repo: '/srv' }), { ok: true, opVersion: null, role: null, boxId: null, integrator: null });
    // And an import that answers no `status` is reported as "no status", never as 0.
    const dir = mkPoolTmp('forward-op-empty-');
    const files = packetOnDisk(dir, { chunks: 1 });
    const result = await transport.forwardPacket({ bundlePath: files.bundlePath, packetPath: files.packetPath, repo: '/srv', from: 'box-b', jobId: 'j1' });
    assert.deepEqual(result, { status: null, stdout: '', stderr: '' });
  });

  test('an unnamed target member is a refusal (it would silently put the packet on the hub)', () => {
    assert.throws(() => pool.createPoolTransport({ machine: '  ', callBridge: bridgeStub().fn }), (error) => {
      assert.equal(error.code, pool.REFUSED_CODE);
      assert.equal(error.detail.code, 'machine_required');
      return true;
    });
  });

  test('the default client posts the local CTM call route (and never throws on a transport fault)', async () => {
    const seen = [];
    const fetchImpl = async (url, options) => {
      seen.push({ url, body: JSON.parse(options.body) });
      return { text: async () => JSON.stringify({ ok: true, result: { op_version: 1, role: 'integrator' } }) };
    };
    const client = pool.createCtmBridgeClient({ fetchImpl });
    // The base URL is the same resolution every other CTM client uses (CTM_PORT here, set in before()).
    assert.equal(pool.resolveApiBaseUrl(), 'http://127.0.0.1:3999');

    const call = await client.callBridge({
      callerSessionId: SESSION, op: OP, args: { stage: 'probe', repo: '/srv' }, machine: MIRROR_MACHINE, deadlineMs: pool.PROBE_DEADLINE_MS,
    });
    assert.equal(call.ok, true);
    assert.equal(seen[0].url, 'http://127.0.0.1:3999/api/hub-bridge/call');
    // The body is the tool-level call, verbatim: the ONE route every hub op takes. There is no /put
    // route on this path, because no file travels outside the op.
    assert.deepEqual(seen[0].body, {
      callerSessionId: SESSION, op: OP, args: { stage: 'probe', repo: '/srv' }, machine: MIRROR_MACHINE, deadlineMs: pool.PROBE_DEADLINE_MS,
    });
    assert.equal(client.putFile, undefined, 'the box-side put route is not part of this transport');

    // A non-JSON body is an unreachable lane, not a thrown exception: the caller has ONE error shape.
    assert.deepEqual(await pool.createCtmBridgeClient({ fetchImpl: async () => ({ text: async () => '' }) }).callBridge({ callerSessionId: SESSION, op: OP }), {
      ok: false, error: { code: 'hub_unreachable', message: 'hub bridge returned an unexpected body' },
    });
    const failing = pool.createCtmBridgeClient({ fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:3999'); } });
    assert.deepEqual(await failing.callBridge({ callerSessionId: SESSION, op: OP }), {
      ok: false, error: { code: 'hub_unreachable', message: 'connect ECONNREFUSED 127.0.0.1:3999' },
    });
  });
});

describe('the ssh path is still the default, and it is the only shell path left', () => {
  test('transportFor with no `landing.transport` still builds scp/ssh', () => {
    const dir = mkPoolTmp('forward-op-ssh-');
    // The smallest repository git recognises, with the two local keys the ssh transport needs.
    fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[landing]\n\tintegratorRemote = box-a\n\tintegratorRepo = /srv/tools\n');
    const transport = forward.transportFor(dir, {});
    assert.equal(typeof transport.put, 'function');
    assert.equal(typeof transport.exec, 'function');
    assert.equal(transport.forwardPacket, undefined, 'the ssh transport carries no op: forward.js branches on this');
  });

  test('positive control: the ssh shims ARE live, so "no marker" really means "no ssh"', () => {
    const dir = mkPoolTmp('forward-op-control-');
    const local = path.join(dir, 'control.bundle');
    fs.writeFileSync(local, 'b');
    const { scp } = sshMarkers();
    // The default transport, run for real against the shims (no network, no remote): it copies the
    // file and leaves its marker, which is the only reason the negative assertions above mean
    // anything in this environment.
    forward.sshTransport({ remote: 'box-a', repo: '/srv/tools' }).put(local);
    assert.equal(fs.existsSync(scp), true, 'the scp shim ran, so a missing marker is real evidence');
    fs.rmSync(scp, { force: true });
    fs.rmSync(sshMarkers().ssh, { force: true });
  });
});
