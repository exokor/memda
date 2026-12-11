'use strict';

// Integration acceptance contracts:
// Extracted into their own cohesive part so init/02.js stays inside the
// per-file cap, exactly like parts/02-delivery-contracts.js and parts/03-source-authority-contracts.js.
//
// Everything here drives the PRODUCTION modules through their existing dependency seams:
//   * lib/agent-memory-repository-bootstrap.js — the thin accessor the bootstrap builds;
//   * lib/api/agent-memory.js — the real scope route, configured with the real DI surface;
//   * lib/agent-memory-broker.js — the real broker over capturing seams;
//   * lib/agent-memory-bootstrap.js — the REAL seam wiring, read back through a patched
//     `prompt-origin-runtime.configure` (the same trick init/02.js already uses for `api.configure`).
//
// The host fixtures are SYNTHETIC (`/srv/...`, host-a/host-b) and are built to the exact shape the
// production validators require — canonical absolute root/gitDir/commonDir, the `<commonDir>\0<gitDir>`
// key, a v2 incarnation whose inode pair the observation-local v1 fence agrees with, and the verified
// worktree back-reference flag. The bindings status comes from the REAL production parser
// (`buildWorkspaceBindingsStatus`), so the DTO the resolver trusts is the one production builds.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
const { createMemoryRepositoryIdentity } = require('../../../lib/agent-memory-repository-bootstrap');

const ID_PREFIX = 'memory-repository:v1:';
const ID_DOMAIN = 'agent-memory-repository/v1\n';
const POLICY_VERSION = 1;
const TOOLS_REMOTE = 'github.com/Example/Tools';
const HOST_A = 'host-a';
const HOST_B = 'host-b';
const ROOT_A = '/srv/portable/tools';
const ROOT_B = '/mnt/host-b/tools';
const LOGICAL = 'tools';

// The documented recipe, recomputed here so this file never simply echoes the implementation.
function expectedPortableId(logicalId, remoteKey) {
  const digest = crypto.createHash('sha256')
    .update(`${ID_DOMAIN}${JSON.stringify([POLICY_VERSION, logicalId, remoteKey])}`, 'utf8')
    .digest('hex');
  return `${ID_PREFIX}${digest}`;
}

// ONE verified observation in the exact shape the production validator accepts.
function observation({ root, remote, freshness = 'fresh' }) {
  const commonDir = `${root}/.git`;
  return {
    freshness,
    workspace: {
      root,
      gitDir: commonDir,
      commonDir,
      key: `${commonDir}\u0000${commonDir}`,
      incarnation: 'v2:101:202',
      filesystemFence: '16777233:101:16777233:202',
      linkedWorktreeVerified: true,
      memoryRemoteKey: normalizeGitRemote(remote) || null,
    },
    checkout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: 'a'.repeat(40) },
  };
}

// A runtime stub whose two accessors are the SAME objects the serving runtime publishes: the fresh
// registered observation (`gitSnapshot`) and the canonical descriptor derived from it
// (`describeSession`, which in production is exactly `{ repo: commonDir, path: root, ... }`).
function runtimeFor(snapshot) {
  const descriptor = {
    id: 'sess-1',
    branch: 'main',
    repo: snapshot.workspace.commonDir,
    path: snapshot.workspace.root,
  };
  return { gitSnapshot: () => snapshot, describeSession: () => descriptor };
}

function registerPortableScopeContracts({ S, presponseRecorder }) {
  test('two hosts with different local checkouts but one explicit registration derive ONE portable id', () => {
    // Host A: the registered checkout itself.
    const accessorA = createMemoryRepositoryIdentity({
      runtime: runtimeFor(observation({ root: ROOT_A, remote: 'git@github.com:Example/Tools.git' })),
      env: { CTM_WORKSPACE_BINDINGS: `${LOGICAL}=${ROOT_A}` },
      instanceId: () => HOST_A,
    });
    const idA = accessorA({ id: 'sess-1' });
    assert.equal(idA, expectedPortableId(LOGICAL, TOOLS_REMOTE));

    // Host B: a DIFFERENT path and a different host identity, the same registration and the same
    // ACTUAL remote — so the same portable id. Neither the path nor the host is hashed.
    const accessorB = createMemoryRepositoryIdentity({
      runtime: runtimeFor(observation({ root: ROOT_B, remote: 'https://github.com/Example/Tools' })),
      env: { CTM_WORKSPACE_BINDINGS: `${LOGICAL}=${ROOT_B}` },
      instanceId: () => HOST_B,
    });
    assert.equal(accessorB({ id: 'sess-1' }), idA);

    // No primed host identity: nothing can be attributed here — null, never a guess.
    assert.equal(createMemoryRepositoryIdentity({
      runtime: runtimeFor(observation({ root: ROOT_A, remote: 'git@github.com:Example/Tools.git' })),
      env: { CTM_WORKSPACE_BINDINGS: `${LOGICAL}=${ROOT_A}` },
      instanceId: () => null,
    })({ id: 'sess-1' }), null);
    // No registration at all, and a STALE observation, are both unproved.
    assert.equal(createMemoryRepositoryIdentity({
      runtime: runtimeFor(observation({ root: ROOT_A, remote: 'git@github.com:Example/Tools.git' })),
      env: {},
      instanceId: () => HOST_A,
    })({ id: 'sess-1' }), null);
    assert.equal(createMemoryRepositoryIdentity({
      runtime: runtimeFor(observation({ root: ROOT_A, remote: 'git@github.com:Example/Tools.git', freshness: 'stale' })),
      env: { CTM_WORKSPACE_BINDINGS: `${LOGICAL}=${ROOT_A}` },
      instanceId: () => HOST_A,
    })({ id: 'sess-1' }), null);
    // A different ACTUAL remote under the same label is a DIFFERENT repository.
    assert.equal(createMemoryRepositoryIdentity({
      runtime: runtimeFor(observation({ root: ROOT_A, remote: 'git@github.com:Example/Other.git' })),
      env: { CTM_WORKSPACE_BINDINGS: `${LOGICAL}=${ROOT_A}` },
      instanceId: () => HOST_A,
    })({ id: 'sess-1' }), expectedPortableId(LOGICAL, 'github.com/Example/Other'));
    // A generated label is not an explicit registration, so it proves nothing.
    assert.equal(createMemoryRepositoryIdentity({
      runtime: runtimeFor(observation({ root: ROOT_A, remote: 'git@github.com:Example/Tools.git' })),
      env: { CTM_WORKSPACE_BINDINGS: JSON.stringify([{ hostPath: ROOT_A }]) },
      instanceId: () => HOST_A,
    })({ id: 'sess-1' }), null);
  });

  test('API: the scope answer carries the portable axis beside the unchanged local one, never from the request', async () => {
    const session = presponseRecorder.claudeSession({ id: 'sess-p4', sessionToken: 'prov-p4' });
    const rows = [];
    const errors = [];
    let portable = 'memory-repository:v1:aaaa';
    const realError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      S.agentMemoryApi.configure({
        clock: presponseRecorder.fakeClock(),
        getSession: () => session,
        findLiveSessionByAnyId: () => session,
        getRepositoryIdentity: () => '/repo/local',
        getMemoryRepositoryIdentity: () => portable,
        recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
      });
      await presponseRecorder.withRuntimeToken('tok', async () => {
        const scope = async (query) => {
          const req = presponseRecorder.request('GET');
          req.headers = S.bearer('tok');
          const res = presponseRecorder.responseRecorder();
          S.agentMemoryApi.handleScope(req, res, new URL(`http://localhost/api/agent-memory/scope?${query}`));
          await res.ended;
          return { status: res.status, body: JSON.parse(res.body) };
        };
        const ok = await scope('agent_session_id=sess-p4&memory_repository_id=/tmp/evil&repository_id=/tmp/evil');
        assert.equal(ok.status, 200);
        assert.deepEqual([ok.body.repository_id, ok.body.memory_repository_id],
          ['/repo/local', 'memory-repository:v1:aaaa'], 'both axes come from the trusted accessors');
        assert.equal(JSON.stringify(ok.body).includes('/tmp/evil'), false, 'the request never names an axis');

        // A null accessor answer is the honest unknown, and the rest of the answer is untouched.
        portable = null;
        const nulled = await scope('agent_session_id=sess-p4');
        assert.deepEqual([nulled.status, nulled.body.memory_repository_id, nulled.body.repository_id],
          [200, null, '/repo/local']);
        // A DI that THROWS is a FIXED reason and a null axis — the turn still answers, and no
        // exception text (which may carry a private path) crosses the boundary.
        S.agentMemoryApi.configure({
          clock: presponseRecorder.fakeClock(),
          getSession: () => session,
          findLiveSessionByAnyId: () => session,
          getRepositoryIdentity: () => '/repo/local',
          getMemoryRepositoryIdentity: () => { throw new Error('private path /srv/secret'); },
        });
        const threw = await scope('agent_session_id=sess-p4');
        assert.deepEqual([threw.status, threw.body.memory_repository_id, threw.body.repository_id],
          [200, null, '/repo/local']);
        assert.equal(errors.some((line) => line.includes('reason=repository_scope_failed')), true,
          'the failure is reported with its fixed reason code');
        assert.equal(errors.some((line) => line.includes('/srv/secret')), false,
          'and the exception text never crosses that boundary');
      });
      // The two accessor-backed answers were recorded through the ring the first configure injected;
      // the throwing case's configure carries none, so it adds nothing.
      assert.equal(rows.length, 2, 'the scope verdict is recorded once per answered call');
    } finally {
      console.error = realError;
    }
  });

  test('bootstrap: ONE accessor feeds both the API answer and the controlled prompt identity', () => {
    const memoryBootstrap = require('../../../lib/agent-memory-bootstrap');
    const api = require('../../../lib/api/agent-memory');
    const promptOriginRuntime = require('../../../lib/prompt-origin-runtime');
    const session = presponseRecorder.claudeSession();
    const hostA = runtimeFor(observation({ root: ROOT_A, remote: 'git@github.com:Example/Tools.git' }));
    const fakeS = {
      getSession: () => session,
      _bootBuildSha: 'f'.repeat(40),
      _workspaceTrackingRuntime: hostA,
      telemetryReceiver: { captureMemoryHookIdentity: () => null },
    };
    const fakeBroadcast = { findLiveSessionByAnyId: () => session };
    const fakeWsOutbound = { recordSessionDiagnostic: () => {} };

    const realApiConfigure = api.configure;
    const realApiRegister = api.register;
    const realOriginConfigure = promptOriginRuntime.configure;
    let apiDeps = null;
    let originDeps = null;
    api.configure = (given) => { apiDeps = given; };
    api.register = () => {};
    promptOriginRuntime.configure = (given) => { originDeps = given; };
    try {
      memoryBootstrap.configureForServer({ S: fakeS, broadcastAnalysis: fakeBroadcast, wsOutbound: fakeWsOutbound });
    } finally {
      api.configure = realApiConfigure;
      api.register = realApiRegister;
      promptOriginRuntime.configure = realOriginConfigure;
      promptOriginRuntime._resetForTest();
    }
    assert.equal(typeof apiDeps.getMemoryRepositoryIdentity, 'function');
    assert.equal(typeof originDeps.getIdentity, 'function');
    // BOTH consumers answer the SAME thing for the same session — one resolver, two consumers. In this
    // DB-less process the boot-primed host identity is unset, so the honest answer on both sides is
    // null (never a guess, and never a fallback to the local identity).
    const fromApi = apiDeps.getMemoryRepositoryIdentity(session);
    const fromOrigin = originDeps.getIdentity(session);
    assert.equal(fromApi, fromOrigin.memoryRepositoryId);
    assert.equal(fromOrigin.memoryRepositoryId, null, 'no primed host identity => unknown, never guessed');
    // The local axes are unchanged and still come from the workspace runtime's canonical descriptor.
    assert.equal(fromOrigin.repositoryId, `${ROOT_A}/.git`);
    assert.equal(originDeps.getIdentity({ id: 'nope' }).memoryRepositoryId, null);
  });

  // ── the registered-repository list ──────
  // The registered-repository list the Memda import loop reads before it stamps a native proof on a
  // row. ONE fresh ROOT session descriptor per repository, in the exact shape the production builder
  // accepts (`_checkoutOf`): a fresh snapshot whose workspace.commonDir IS the descriptor's repo.
  function nativeRepoWorld(id, root) {
    const commonDir = `${root}/.git`;
    const session = { id, cmd: 'claude', sessionToken: `prov-${id}`, _modelProcessGeneration: 1 };
    return {
      session,
      describe: () => ({ id, branch: 'main', repo: commonDir }),
      snapshot: () => ({ freshness: 'fresh', workspace: { root, gitDir: commonDir, commonDir } }),
    };
  }

  test('API: GET /api/agent-memory/repositories is refused exactly as the scope route, and lists only registered repositories', async () => {
    const api = require('../../../lib/api/agent-memory');
    const nativeScope = require('../../../lib/agent-memory-native-scope');
    const { encodeClaudeProjectSegment: encodeNs } = require('../../../lib/resume-cwd');
    const one = nativeRepoWorld('sess-one', '/srv/repo/one');
    const two = nativeRepoWorld('sess-two', '/srv/repo/two');
    const worlds = [one, two];
    const bySession = new Map(worlds.map((w) => [w.session, w]));
    const builtWith = [];
    const PORTABLE_ONE = 'memory-repository:v1:one';
    // The ONE portable accessor (the real bootstrap's shape): repository `one` resolves an id from the
    // owner's setting registration, `two` proves a checkout but is registered nowhere.
    const resolutionBySession = new Map([
      [one.session, { memory_repository_id: PORTABLE_ONE, reason: null, registration_source: 'setting', lookups: { resolved: 1, unresolved: {} } }],
      [two.session, {
        memory_repository_id: null,
        reason: 'repository_binding_unavailable',
        registration_source: null,
        lookups: { resolved: 1, unresolved: { repository_binding_unavailable: 1 } },
      }],
    ]);
    const accessor = () => null;
    accessor.resolution = (session) => resolutionBySession.get(session)
      || { memory_repository_id: null, reason: 'repository_scope_unavailable', registration_source: null, lookups: { resolved: 0, unresolved: {} } };

    api.configure({
      // The REAL builder, wired exactly the way lib/agent-memory-bootstrap.js wires it — so the sentinel
      // has to travel through the production function for the list to exist at all.
      buildNativeMemoryScope: (repositoryId) => {
        builtWith.push(repositoryId);
        return nativeScope.createNativeMemoryScope({
          listSessions: () => worlds.map((w) => w.session),
          describeSession: (session) => (bySession.has(session) ? bySession.get(session).describe() : null),
          getGitSnapshot: (session) => (bySession.has(session) ? bySession.get(session).snapshot() : null),
          encodeClaudeProjectSegment: encodeNs,
          claudeRoot: '/home/u/.claude',
          codexRoot: '/home/u/.codex',
          repositoryId,
        });
      },
      getMemoryRepositoryIdentity: accessor,
    });

    // `header` is what the caller SENDS; the process's expected token is always 'tok' (hygiene: the
    // env token is installed and restored by withRuntimeToken, never left set).
    const call = (which, header = 'tok') => presponseRecorder.withRuntimeToken('tok', async () => {
      const req = presponseRecorder.request('GET');
      req.headers = header ? { authorization: `Bearer ${header}` } : {};
      const res = presponseRecorder.responseRecorder();
      if (which === 'repositories') api.handleRepositories(req, res);
      else api.handleScope(req, res, new URL('http://localhost/api/agent-memory/scope?agent_session_id=sess-one'));
      await res.ended;
      return { status: res.status, body: res.body };
    });

    try {
      // The caller proof IS the scope route's — the same status and the same body, with no token
      // at all and with a wrong one. This answer names every repository on the host, so an unproven
      // caller must not be able to read it (nor make the builder run).
      const scopeRefusal = await call('scope', null);
      const repoRefusal = await call('repositories', null);
      assert.deepEqual([repoRefusal.status, repoRefusal.body], [scopeRefusal.status, scopeRefusal.body]);
      assert.deepEqual(JSON.parse(repoRefusal.body), { ok: false, error: 'caller_unauthenticated' });
      assert.equal((await call('repositories', 'wrong-token')).status, 401);
      assert.equal(builtWith.length, 0, 'a refused caller never reaches the builder');

      const answer = await call('repositories');
      assert.equal(answer.status, 200, answer.body);
      const body = JSON.parse(answer.body);
      assert.equal(body.ok, true);
      // ONE builder, asked for EVERY repository: the sentinel crossed the seam, and no repository id was
      // invented by the route.
      assert.equal(builtWith.length, 1);
      assert.equal(builtWith[0], nativeScope.ALL_REPOSITORIES);
      assert.deepEqual(body.repositories.map((entry) => entry.memory_repository_id), [PORTABLE_ONE]);
      assert.deepEqual(body.repositories.map((entry) => entry.repository_id), ['/srv/repo/one/.git']);
      // The bindings ARE the scope answer's objects: same source/repository pair, one per provider.
      assert.deepEqual(
        body.repositories[0].native_memory.bindings.map((binding) => [binding.source, binding.repository_id]),
        [['claude-memory', '/srv/repo/one/.git'], ['codex-memory', '/srv/repo/one/.git']],
      );
      assert.equal(body.repositories[0].native_memory.version, 1);
      // The repository that proves a checkout but resolves no portable id is COUNTED, not listed — and
      // its path never crosses the wire.
      assert.deepEqual(body.unregistered, { repository_binding_unavailable: 1 });
      assert.equal(JSON.stringify(body).includes('/srv/repo/two'), false, 'an unregistered repository is counted, never listed');

      // A seam that cannot be read is 503, never an empty 200 list: an empty list would read as "this
      // machine registers nothing" and would unregister every repository on it.
      api.configure({});
      const unwired = await call('repositories');
      assert.deepEqual([unwired.status, JSON.parse(unwired.body)], [503, { ok: false, error: 'native_scope_unavailable' }]);
    } finally {
      api.configure({});
    }
  });

  test('broker: the portable axis joins the identity recheck and the in-flight key', async () => {
    const { createAgentMemoryBroker } = require('../../../lib/agent-memory-broker');
    const base = { ctm_session_id: 'ctm-1', provider_session_id: 'prov-1', process_generation: 3, client: 'codex' };
    const claim = { ...base, repository_id: '/repo/local' };
    const identityOf = (portable) => ({ ...base, session_id: 'ctm-1', repository_id: '/repo/local', memory_repository_id: portable });
    const NO_TIMER = { setTimeout: () => 0, clearTimeout: () => {}, now: () => 0 };
    const okPayload = { status: 'ok', prompt_context: 'ctx', included_ids: [] };

    // (a) The portable axis MOVING across the await is an identity change: the pre-await result is not
    // handed to the post-await identity.
    const answers = [identityOf('portable-1'), identityOf('portable-2')];
    const brokerMoved = createAgentMemoryBroker({
      clock: NO_TIMER,
      resolveSession: async () => answers.shift() || identityOf('portable-2'),
      recall: async () => okPayload,
    });
    const changed = await brokerMoved.prepare({ ...claim, prompt: 'remember the tabs rule' });
    assert.equal(changed.status, 'refused');
    assert.equal(changed.reason, 'identity_changed');

    // (b) Two callers that differ ONLY in the portable axis never coalesce onto one in-flight recall.
    let resolutions = 0;
    let releaseFirst = null;
    const recalls = [];
    const brokerShared = createAgentMemoryBroker({
      clock: NO_TIMER,
      // The TRUSTED resolver moves the portable axis between the two callers; the CLAIM is identical,
      // so only the portable axis can keep them apart.
      resolveSession: async () => {
        resolutions += 1;
        return identityOf(resolutions === 1 ? 'portable-1' : 'portable-2');
      },
      recall: () => {
        recalls.push(recalls.length);
        if (recalls.length === 1) {
          return new Promise((resolve) => { releaseFirst = () => resolve(okPayload); });
        }
        return okPayload;
      },
    });
    const first = brokerShared.prepare({ ...claim, prompt: 'same query' });
    const second = brokerShared.prepare({ ...claim, prompt: 'same query' });
    // A causal barrier, not a sleep: both prepares must genuinely have reached their backend call.
    for (let turn = 0; turn < 50 && recalls.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(recalls.length, 2, 'a different portable identity is a different in-flight key');
    releaseFirst();
    await Promise.all([first, second]);
  });
}

module.exports = { registerPortableScopeContracts };
