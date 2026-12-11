'use strict';

// The portable repository id is produced from the owner's trusted repositories.
//
//   A root registered in the owner-only `trusted_repo_roots` setting resolves an id, and two
//          machines whose checkouts live at DIFFERENT paths but carry the same repository remote
//          (`git@example.test:acme/app.git` on one, `https://example.test/acme/app` on the other)
//          resolve the SAME id.
//   A checkout no registration names resolves null with `repository_binding_unavailable`; a
//          registered checkout whose observation proves no actual remote resolves null with
//          `repository_remote_unavailable`. A non-empty setting that does not name this checkout is
//          `repository_binding_unproved` — the resolver's own names, read off REPOSITORY_SCOPE_REASONS.
//   An environment registration still wins and still yields exactly the id it yields today.
//   A linked worktree of a registered root resolves the ROOT's id.
//   The scope answer carries the reason and the per-reason counts since boot, and no value in
//          them contains a path, a remote or a label.
//   The synthesized label passes the parser's `_explicitLogicalId` unchanged, and two machines
//          whose checkouts point at DIFFERENT remotes resolve two different ids.
//   The OBSERVATION-side decision (server/init/11.js#observeWorkspace via
//          shouldCollectMemoryRemote) is true for EITHER registration source, false for neither, and
//          total when the setting reader throws — without it the resolver half above can never see a
//          remote in production.
//
// The fixtures are REAL git repositories under os.tmpdir() (`git init` + `git remote add` +
// `git worktree add`) with INVENTED remotes (`example.test`), so the origin actually parsed at the
// resolver's registration site is a real `.git/config`. They come from the shared git fixture
// helper, never from an inline subprocess call in this file: this file is unit-tier, and both
// tools/classify-test-tier.js (a subprocess call is an integration/e2e signal) and
// tools/tier-placement-lint.js's git-spawn rule (every fixture env goes through tools/git-test-env.js)
// treat an inline literal call as a violation — see the helper's own header, which says the same.
// The setting reader is injected, so no CTM process, no port and no live setting is touched;
// nothing here writes inside the tree.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { gitIn, makeRepoTracker } = require('./helpers/git-repo-fixture');

const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
const { REPOSITORY_SCOPE_REASONS, resolveMemoryRepositoryIdentity } = require('../lib/agent-memory-repository-scope');
const {
  createMemoryRepositoryIdentity,
  getMemoryRepositoryLookupCounts,
  shouldCollectMemoryRemote,
  _resetMemoryRepositoryLookupCounts,
} = require('../lib/agent-memory-repository-bootstrap');
const trustedRepos = require('../lib/trusted-repos');

const ID_DOMAIN = 'agent-memory-repository/v1\n';
const POLICY_VERSION = 1;
const ID_PREFIX = 'memory-repository:v1:';
const HOST = 'host-a';
const APP_SSH = 'git@example.test:acme/app.git';
const APP_HTTPS = 'https://example.test/acme/app';
const OTHER = 'git@example.test:acme/other.git';

// The label the bootstrap synthesizes for one remote key: 'remote-' + sha256(remoteKey)[0..32]. 32 hex
// characters, so the parser's `_explicitLogicalId` can only return it unchanged.
function settingLabel(remoteKey) {
  return `remote-${crypto.createHash('sha256').update(remoteKey, 'utf8').digest('hex').slice(0, 32)}`;
}

// The documented recipe, recomputed here so this file never simply echoes the implementation.
function expectedPortableId(logicalId, remoteKey) {
  const digest = crypto.createHash('sha256')
    .update(`${ID_DOMAIN}${JSON.stringify([POLICY_VERSION, logicalId, remoteKey])}`, 'utf8')
    .digest('hex');
  return `${ID_PREFIX}${digest}`;
}

// ONE fresh, verified observation in the exact shape the production validator accepts (`root`,
// gitDir/commonDir, the `<commonDir>\0<gitDir>` key, a v2 incarnation the observation-local fence
// agrees with, the verified back-reference flag) plus the optional ACTUAL remote key.
function observation({ root, gitDir, commonDir, remote = null, freshness = 'fresh' }) {
  return {
    freshness,
    workspace: {
      root,
      gitDir,
      commonDir,
      key: `${commonDir}\u0000${gitDir}`,
      incarnation: 'v2:11:22',
      filesystemFence: '16777233:11:16777233:22',
      linkedWorktreeVerified: true,
      ...(remote === null ? {} : { memoryRemoteKey: normalizeGitRemote(remote) || null }),
    },
    checkout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: 'a'.repeat(40) },
  };
}

function runtimeFor(snapshot) {
  return {
    gitSnapshot: () => snapshot,
    describeSession: () => ({ repo: snapshot.workspace.commonDir, path: snapshot.workspace.root }),
  };
}

// The accessor under test: runtime + env + the INJECTED setting reader. The remote reader is the real
// production one (a bounded read of the checkout's own `.git/config`), so the label under test is
// derived from a real git config.
function accessorFor({ snapshot, env = {}, roots = [], instanceId = HOST }) {
  return createMemoryRepositoryIdentity({
    runtime: runtimeFor(snapshot),
    env,
    instanceId: () => instanceId,
    trustedRepos: {
      listTrusted: () => roots,
      originRemoteUrlOf: (dir) => trustedRepos.originRemoteUrlOf(dir),
    },
  });
}

const repos = makeRepoTracker();
const dirs = {};

before(() => {
  // Each fixture is CANONICAL (`realpathSync`): the resolver compares canonical absolute paths, and
  // /tmp is a symlink on some hosts.
  dirs.app = fs.realpathSync(repos.make({ remoteUrl: APP_SSH }).dir); // the repository, machine A's path
  dirs.appB = fs.realpathSync(repos.make({ remoteUrl: APP_HTTPS }).dir); // the SAME repo, machine B's path (https)
  dirs.other = fs.realpathSync(repos.make({ remoteUrl: OTHER }).dir); // a different repository
  dirs.bare = fs.realpathSync(repos.make({}).dir); // a checkout with NO origin at all
  // A linked worktree of `dirs.app`: its `.git` is a file whose `commondir` is the MAIN checkout's
  // admin dir, which is where git keeps `config` — so the worktree resolves the root's registration.
  dirs.worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tagless-worktree-')));
  fs.rmdirSync(dirs.worktree);
  gitIn(dirs.app)('worktree', 'add', '-q', dirs.worktree, '-b', 'wt-branch');
});

after(() => {
  repos.cleanup();
  fs.rmSync(dirs.worktree, { recursive: true, force: true });
});

// The counters are process-wide (counted per reason in CTM). Each case starts from zero so its
// numbers are its own.
beforeEach(() => {
  _resetMemoryRepositoryLookupCounts();
});

describe('registration: the owner-only setting is a second registration source', () => {
  it('one repository, two paths, two remote spellings — ONE id from the setting', () => {
    const remoteKey = normalizeGitRemote(APP_SSH);
    assert.equal(remoteKey, 'example.test/acme/app');
    const label = settingLabel(remoteKey);
    assert.match(label, /^remote-[0-9a-f]{32}$/, 'the synthesized label is 32 hex chars');
    const expected = expectedPortableId(label, remoteKey);

    // Machine A: the checkout IS the registered root, observed with its actual remote.
    const accessorA = accessorFor({
      snapshot: observation({
        root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'), remote: APP_SSH,
      }),
      roots: [dirs.app],
    });
    assert.equal(accessorA({ id: 'sess-1' }), expected);

    // Machine B: a DIFFERENT absolute path and the https spelling of the same remote — same id.
    const accessorB = accessorFor({
      snapshot: observation({
        root: dirs.appB, gitDir: path.join(dirs.appB, '.git'), commonDir: path.join(dirs.appB, '.git'), remote: APP_HTTPS,
      }),
      roots: [dirs.appB],
      instanceId: 'host-b',
    });
    assert.equal(accessorB({ id: 'sess-1' }), expected);

    // A DIFFERENT remote under the same host resolves a DIFFERENT id.
    const accessorOther = accessorFor({
      snapshot: observation({
        root: dirs.other, gitDir: path.join(dirs.other, '.git'), commonDir: path.join(dirs.other, '.git'), remote: OTHER,
      }),
      roots: [dirs.other],
    });
    assert.notEqual(accessorOther({ id: 'sess-1' }), expected);
    assert.equal(accessorOther({ id: 'sess-1' }),
      expectedPortableId(settingLabel(normalizeGitRemote(OTHER)), normalizeGitRemote(OTHER)));
  });

  it('the synthesized label survives the parser unchanged', () => {
    // The label is proven EXPLICIT (not a generated `workspace-N`) by the resolver only, so the check
    // is the resolver's own verdict: a label the parser had rewritten would resolve nothing at all.
    const parsed = require('../lib/hosted-primary-runtime').buildWorkspaceBindingsStatus({
      env: { CTM_WORKSPACE_BINDINGS: `${settingLabel('example.test/acme/app')}=${dirs.app}` },
      manifest: { instanceId: HOST },
    });
    assert.equal(parsed.bindings.length, 1);
    assert.equal(parsed.bindings[0].explicitLogicalId, true, 'an explicit <label>=<path> line is proof');
    assert.equal(parsed.bindings[0].id, settingLabel('example.test/acme/app'),
      'the parser did not rewrite the label (a rewritten label would name a different repository)');
  });

  it('a linked worktree of a registered root resolves the ROOT id', () => {
    const snapshot = observation({
      root: dirs.worktree,
      gitDir: path.join(dirs.app, '.git', 'worktrees', path.basename(dirs.worktree)),
      commonDir: path.join(dirs.app, '.git'),
      remote: APP_SSH,
    });
    const accessor = accessorFor({ snapshot, roots: [dirs.app] });
    assert.equal(accessor({ id: 'sess-1' }),
      expectedPortableId(settingLabel(normalizeGitRemote(APP_SSH)), normalizeGitRemote(APP_SSH)));
    // The real config the label came from belongs to the MAIN checkout, not to the worktree.
    assert.equal(trustedRepos.originRemoteUrlOf(dirs.worktree), APP_SSH);
    assert.equal(trustedRepos.originRemoteUrlOf(dirs.app), APP_SSH);
  });

  it('every refusal carries the resolver\'s own fixed reason', () => {
    const appObs = () => observation({
      root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'), remote: APP_SSH,
    });

    // Nothing registered anywhere (empty environment, empty setting).
    const none = accessorFor({ snapshot: appObs(), env: {}, roots: [] });
    assert.deepEqual(
      { id: none({ id: 'sess-1' }), ...none.resolution({ id: 'sess-1' }) }.reason,
      'repository_binding_unavailable',
    );
    assert.equal(none.resolution({ id: 'sess-1' }).memory_repository_id, null);

    // A NON-EMPTY setting that does not name this checkout: registered, but not THIS checkout.
    const unproved = accessorFor({ snapshot: appObs(), roots: [dirs.other] });
    assert.equal(unproved.resolution({ id: 'sess-1' }).reason, 'repository_binding_unproved');

    // Registered, but the OBSERVATION proves no actual remote (nothing portable can be hashed).
    const noRemote = accessorFor({
      snapshot: observation({
        root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'),
      }),
      roots: [dirs.app],
    });
    assert.equal(noRemote.resolution({ id: 'sess-1' }).reason, 'repository_remote_unavailable');

    // A registered root whose OWN config has no origin yields no registration line at all, so it can
    // never become a portable identity — null, with the environment's own verdict.
    const bare = accessorFor({
      snapshot: observation({
        root: dirs.bare, gitDir: path.join(dirs.bare, '.git'), commonDir: path.join(dirs.bare, '.git'), remote: null,
      }),
      roots: [dirs.bare],
    });
    assert.equal(trustedRepos.originRemoteUrlOf(dirs.bare), null, 'a checkout with no origin has no remote');
    assert.equal(bare.resolution({ id: 'sess-1' }).reason, 'repository_binding_unavailable');

    // A stale observation is unproved whatever the registration says.
    const stale = accessorFor({ snapshot: observation({
      root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'),
      remote: APP_SSH, freshness: 'stale',
    }), roots: [dirs.app] });
    assert.equal(stale.resolution({ id: 'sess-1' }).reason, 'repository_checkout_unproved');

    // Every reason produced above is a member of the CLOSED vocabulary (no free text can cross).
    for (const reason of ['repository_binding_unavailable', 'repository_binding_unproved',
      'repository_remote_unavailable', 'repository_checkout_unproved']) {
      assert.ok(REPOSITORY_SCOPE_REASONS.includes(reason), `${reason} is a closed-vocabulary reason`);
    }
  });

  it('an environment registration still wins and yields exactly its old id', () => {
    const envId = expectedPortableId('tools', normalizeGitRemote(APP_SSH));
    // The setting names ANOTHER repository: the environment spelling is consulted first and wins.
    const accessor = accessorFor({
      snapshot: observation({
        root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'), remote: APP_SSH,
      }),
      env: { CTM_WORKSPACE_BINDINGS: `tools=${dirs.app}` },
      roots: [dirs.other],
    });
    assert.equal(accessor({ id: 'sess-1' }), envId);
    assert.equal(accessor.resolution({ id: 'sess-1' }).registration_source, 'env');
    // And the golden resolver contract is untouched: the same inputs through the pure primitive.
    const parsed = require('../lib/hosted-primary-runtime').buildWorkspaceBindingsStatus({
      env: { CTM_WORKSPACE_BINDINGS: `tools=${dirs.app}` }, manifest: { instanceId: HOST },
    });
    assert.deepEqual(resolveMemoryRepositoryIdentity({
      snapshot: observation({
        root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'), remote: APP_SSH,
      }),
      descriptor: { repo: path.join(dirs.app, '.git'), path: dirs.app },
      bindingsStatus: parsed,
      instanceId: HOST,
    }), { memory_repository_id: envId, reason: null });
    // The environment spelling still REFUSES the setting source: only 'env' and 'setting' are current.
    assert.deepEqual(resolveMemoryRepositoryIdentity({
      snapshot: observation({
        root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'), remote: APP_SSH,
      }),
      descriptor: { repo: path.join(dirs.app, '.git'), path: dirs.app },
      bindingsStatus: { ...parsed, source: 'db' },
      instanceId: HOST,
    }), { memory_repository_id: null, reason: 'repository_binding_unavailable' });
  });

  it('the reason and the per-reason counts since boot ride the scope answer, without a path or a remote', () => {
    const api = require('../lib/api/agent-memory');
    const session = { id: 'sess-1', cmd: 'claude', sessionToken: 'prov-1', _modelProcessGeneration: 7 };
    const appObs = () => observation({
      root: dirs.app, gitDir: path.join(dirs.app, '.git'), commonDir: path.join(dirs.app, '.git'), remote: APP_SSH,
    });
    const configure = (accessor) => api.configure({
      getSession: () => session,
      findLiveSessionByAnyId: () => session,
      getRepositoryIdentity: () => '/repo/local',
      getMemoryRepositoryIdentity: accessor,
      recordSessionDiagnostic: () => {},
    });
    try {
      // (a) Registered and resolved: the reason is null and the since-boot counts report the lookup.
      const resolved = accessorFor({ snapshot: appObs(), roots: [dirs.app] });
      configure(resolved);
      const ok = api.trustedIdentity(session).identity;
      assert.equal(ok.memory_repository_id,
        expectedPortableId(settingLabel(normalizeGitRemote(APP_SSH)), normalizeGitRemote(APP_SSH)));
      assert.equal(ok.memory_repository_reason, null);
      assert.deepEqual(ok.memory_repository_lookups, { resolved: 1, unresolved: {} });

      // (b) Registered but unproved: the reason is the resolver's own fixed code, counted per reason.
      const unproved = accessorFor({ snapshot: appObs(), roots: [dirs.other] });
      configure(unproved);
      const refused = api.trustedIdentity(session).identity;
      assert.equal(refused.memory_repository_id, null);
      assert.equal(refused.memory_repository_reason, 'repository_binding_unproved');
      // The counts are since BOOT, so they still carry the one resolved lookup from (a).
      assert.deepEqual(refused.memory_repository_lookups, {
        resolved: 1, unresolved: { repository_binding_unproved: 1 },
      });

      // (c) NOTHING registered: there is nothing to explain, so no field is added at all (the payload
      // a pre-change caller reads is byte-for-byte the payload it read before).
      const none = accessorFor({ snapshot: appObs(), env: {}, roots: [] });
      configure(none);
      const bareIdentity = api.trustedIdentity(session).identity;
      assert.equal(bareIdentity.memory_repository_id, null);
      assert.equal('memory_repository_reason' in bareIdentity, false);
      assert.equal('memory_repository_lookups' in bareIdentity, false);

      // (d) No value in the portable axis names the checkout, the root or the remote.
      const rendered = JSON.stringify([ok, refused, bareIdentity]);
      for (const secret of [dirs.app, dirs.other, APP_SSH, APP_HTTPS, 'example.test']) {
        assert.equal(rendered.includes(secret), false, `the payload never carries ${secret}`);
      }
      // (e) The process-wide counters agree with what the answers reported.
      const counts = getMemoryRepositoryLookupCounts();
      assert.equal(counts.resolved, 1);
      assert.deepEqual(counts.unresolved, {
        repository_binding_unproved: 1,
        repository_binding_unavailable: 1,
      });
    } finally {
      api._resetForTest();
    }
  });

  // The OBSERVATION side is the production half of the same decision —
  // with no registration anywhere, server/init/11.js#observeWorkspace never asks the worktree worker
  // for the checkout's actual origin remote, so no portable id can be produced and a machine that
  // registers nothing keeps the earlier child contract exactly.
  it('shouldCollectMemoryRemote is true for either registration source, false for neither, and total', () => {
    const calls = () => {
      const seen = { n: 0 };
      return {
        seen,
        listTrusted: () => { seen.n += 1; return [dirs.app]; },
        listTrustedEmpty: () => { seen.n += 1; return []; },
      };
    };

    // (a) The environment spelling alone is enough — and the setting is never even read (the env check
    // is pure and first, so a machine that sets the variable pays nothing for the setting).
    const envOnly = calls();
    assert.equal(shouldCollectMemoryRemote({
      env: { CTM_WORKSPACE_BINDINGS: `tools=${dirs.app}` }, listTrusted: envOnly.listTrusted,
    }), true);
    assert.equal(envOnly.seen.n, 0, 'an explicit env registration never reads the setting');

    // (b) The owner-only setting alone is enough: a machine with no environment variable at all (the
    // real production state) still collects the remote for a root the owner registered.
    const settingOnly = calls();
    assert.equal(shouldCollectMemoryRemote({ env: {}, listTrusted: settingOnly.listTrusted }), true);
    assert.equal(settingOnly.seen.n, 1);

    // (c) Neither source: nothing to collect, and the setting's own empty answer is honoured.
    assert.equal(shouldCollectMemoryRemote({ env: {}, listTrusted: calls().listTrustedEmpty }), false);
    assert.equal(shouldCollectMemoryRemote({ env: {}, listTrusted: null }), false);
    assert.equal(shouldCollectMemoryRemote({}), false, 'a defaulted env and no reader is false, never a throw');
    // An unrelated environment variable is not a registration.
    assert.equal(shouldCollectMemoryRemote({ env: { CTM_WORKSPACE_BINDINGS: '' }, listTrusted: calls().listTrustedEmpty }), false);

    // (d) An unreadable setting is "registers nothing" — false, and never a throw into the observation path.
    assert.equal(shouldCollectMemoryRemote({
      env: {},
      listTrusted: () => { throw new Error(`EACCES: ${dirs.app}`); },
    }), false);
  });
});

// The
// planner's CLOSED `task_kind` (bug|feature|other) rides the attempt observation so live recognition can
// be COUNTED. The write boundary re-reads the literal from the raw observation and re-bounds it itself —
// never trusting the producer — and OMITS it entirely when it is absent or out of set, so a pre-change
// record stays byte-identical.
describe('the attempt observation admits the closed task_kind', () => {
  const attempt = (observation) => ({
    status: 'empty', client: 'claude', session_id: 'sess-wpg', observation,
  });

  it('keeps an in-set bug/feature/other literal beside plan_outcome/planner_ms', () => {
    const api = require('../lib/api/agent-memory');
    try {
      for (const kind of ['bug', 'feature', 'other']) {
        const seen = [];
        api.configure({ recordSessionDiagnostic: (sessionId, event, payload) => seen.push({ sessionId, event, payload }) });
        api.reportAttemptDiagnostic(attempt({ plan_outcome: 'planned', planner_ms: 12, task_kind: kind }));
        assert.equal(seen.length, 1, `one diagnostic per attempt (${kind})`);
        assert.equal(seen[0].event, 'agent-memory-attempt');
        assert.equal(seen[0].payload.observation.task_kind, kind);
        assert.equal(seen[0].payload.observation.plan_outcome, 'planned');
        assert.equal(seen[0].payload.observation.planner_ms, 12);
      }
    } finally {
      api._resetForTest();
    }
  });

  it('OMITS an out-of-set or non-string literal, and a record with none is unchanged', () => {
    const api = require('../lib/api/agent-memory');
    try {
      for (const bad of ['maybe', 'BUG', 'bugs', 7, true, null, ['bug'], { kind: 'bug' }]) {
        const seen = [];
        api.configure({ recordSessionDiagnostic: (sessionId, event, payload) => seen.push({ payload }) });
        api.reportAttemptDiagnostic(attempt({ plan_outcome: 'planned', planner_ms: 5, task_kind: bad }));
        assert.equal('task_kind' in seen[0].payload.observation, false, `drops ${JSON.stringify(bad)}`);
        assert.deepEqual(seen[0].payload.observation, { plan_outcome: 'planned', planner_ms: 5 });
      }
      // A producer that sends NO task_kind (every record before this change) is byte-identical.
      const seen = [];
      api.configure({ recordSessionDiagnostic: (sessionId, event, payload) => seen.push({ payload }) });
      api.reportAttemptDiagnostic(attempt({ plan_outcome: 'declined' }));
      assert.deepEqual(seen[0].payload.observation, { plan_outcome: 'declined' });
    } finally {
      api._resetForTest();
    }
  });
});

// A RECALLED turn that injected NOTHING still gets a shadow-only ledger
// row, so the judge's need-first label can see it. The row is exactly the shadow row — the
// turn-derived receipt key, arm 'shadow', outcome 'selected' — but here with EMPTY note_ids/ranks/
// scores (nothing was withheld either). A genuine selection (status `ok`, a receipt), a `refused`, a
// `skipped` turn, and a turn with no turn key write nothing.
//
// THE SINK'S STATUS NAMES (verified against the code). The attempt sink
// admits exactly ATTEMPT_STATUSES = ['ok','empty','degraded','refused','skipped']
// (lib/api/agent-memory.js:110; the broker returns the same five from agent-memory-broker.js). The
// third zero-note name, `declined`, is NOT an attempt status: it is the PLANNER's
// plan_outcome (`PLAN_OUTCOMES` in lib/agent-memory-plan-fields.js), and a planner-declined turn
// reaches this sink as `status: 'empty'` with reason `planner_declined`. So the zero-note set is the
// code's own spelling, ['empty', 'degraded'] — `declined` is covered by `empty`.
describe('a zero-note recalled turn writes one shadow-only ledger row', () => {
  const attempt = (over = {}) => ({
    session_id: 'sess-z', client: 'claude', prompt_id: 'turn-z',
    included: 0, receipt_id: null, observation: null, backend_codes: [], ...over,
  });
  const recorder = () => {
    const ops = [];
    return { ops, transport: (op, payload) => { ops.push({ op, payload }); return { ok: true }; } };
  };

  it('status empty (a no-candidate or planner-declined turn) and degraded + a turn key + no shadow ids dispatch ONE shadow-only row with empty note_ids', () => {
    const api = require('../lib/api/agent-memory');
    try {
      const cases = [
        // The no-candidate empty turn.
        { status: 'empty', reason: 'no_candidates' },
        // The planner-DECLINED turn: the code spells it status 'empty' + observation.plan_outcome 'declined'.
        { status: 'empty', reason: 'planner_declined', observation: { plan_outcome: 'declined', planner_ms: 0 } },
        // A recall that could not answer.
        { status: 'degraded', reason: 'recall_degraded' },
      ];
      for (const over of cases) {
        const { ops, transport } = recorder();
        api.configure({ recordSessionDiagnostic: () => {}, injectionTransport: transport });
        api.reportAttemptDiagnostic(attempt(over));
        assert.equal(ops.length, 1, `exactly one shadow-only row for ${JSON.stringify(over)}`);
        const { op, payload } = ops[0];
        assert.equal(op, 'recordMemoryInjection');
        assert.equal(payload.receipt_id, api.shadowOnlyReceiptId('sess-z', 'turn-z'), 'the turn-derived shadow key');
        assert.equal(payload.receipt_id.startsWith('sh-'), true);
        assert.equal(payload.session_id, 'sess-z');
        assert.equal(payload.prompt_id, 'turn-z');
        assert.equal(payload.arm, 'shadow');
        assert.equal(payload.outcome, 'selected');
        assert.deepEqual(payload.note_ids, [], 'a zero-note row holds no note ids');
        assert.deepEqual(payload.ranks, []);
        assert.deepEqual(payload.scores, []);
        assert.equal(payload.notice_chars, 0, 'nothing was rendered');
        assert.deepEqual(payload.shadow_ids, [], 'a shadow row never spawns a sibling');
      }
      // The planner decline's own plan telemetry rides the row, exactly as the withheld-only path does.
      const { ops, transport } = recorder();
      api.configure({ recordSessionDiagnostic: () => {}, injectionTransport: transport });
      api.reportAttemptDiagnostic(attempt({ status: 'empty', reason: 'planner_declined', observation: { plan_outcome: 'declined', planner_ms: 0 } }));
      assert.equal(ops[0].payload.plan_outcome, 'declined');
      assert.equal(ops[0].payload.planner_ms, 0);
    } finally {
      api._resetForTest();
    }
  });

  it('refused, skipped, a real selection (ok / selected) and a missing turn key dispatch none', () => {
    const api = require('../lib/api/agent-memory');
    try {
      const { ops, transport } = recorder();
      api.configure({ recordSessionDiagnostic: () => {}, injectionTransport: transport });
      api.reportAttemptDiagnostic(attempt({ status: 'refused', reason: 'caller_unresolved' }));
      api.reportAttemptDiagnostic(attempt({ status: 'skipped', reason: 'machine_turn' }));
      // A real selection carried a receipt and notes; it is never a zero-note row.
      api.reportAttemptDiagnostic(attempt({ status: 'ok', receipt_id: 'rcpt-z', included: 2 }));
      api.reportAttemptDiagnostic(attempt({ status: 'selected', receipt_id: 'rcpt-z', included: 2 }));
      api.reportAttemptDiagnostic(attempt({ status: 'empty', prompt_id: '' }));        // empty turn key
      api.reportAttemptDiagnostic(attempt({ status: 'empty', prompt_id: undefined })); // absent turn key
      assert.deepEqual(ops, [], 'no zero-note row without a zero-note status AND a turn key');
    } finally {
      api._resetForTest();
    }
  });

  it('a replay of the same turn maps to the SAME receipt key, so the store INSERT OR IGNOREs the second row', () => {
    // The CTM-side half of the no-op: the key is derived from the turn (session + prompt), never minted
    // per call. The store-side half — that the second identical row is dropped — runs only where the
    // real ledger lives: tests-integration/memory-injections-store.test.js (the replay case), which
    // This change does not own.
    const api = require('../lib/api/agent-memory');
    try {
      const { ops, transport } = recorder();
      api.configure({ recordSessionDiagnostic: () => {}, injectionTransport: transport });
      const record = attempt({ status: 'empty', reason: 'no_candidates' });
      api.reportAttemptDiagnostic(record);
      api.reportAttemptDiagnostic(record);
      assert.equal(ops.length, 2, 'each call dispatches (the store, not the sink, dedupes)');
      assert.equal(ops[0].payload.receipt_id, ops[1].payload.receipt_id, 'a replay re-derives the same key');
      assert.equal(ops[0].payload.receipt_id, api.shadowOnlyReceiptId('sess-z', 'turn-z'));
    } finally {
      api._resetForTest();
    }
  });

  // (a zero-note shadow row must never enter the no-repeat window — listDeliveredNoteIds returns
  // only DELIVERED inject ids) is a property of the REAL store (lib/storage/memory-injections-store.js
  // reads `arm='inject' AND outcome='delivered'`), so its test belongs beside it in
  // tests-integration/memory-injections-store.test.js — a file this change does not own. Named, not edited.
});
