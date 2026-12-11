'use strict';

// @test-inputs: ../lib/program/push-guard.js ../lib/api/permissions.js ../lib/api/programs.js
//   ../lib/claude-approval-hook-route.js ../lib/approval-hook.js ../lib/command-targets.js
//   ../lib/program/grants.js ../lib/program/membership.js ../lib/program/store-read.js
//   ../lib/program/report.js ../lib/process-launch.js ../../../tools/git-test-env.js

// Regression, 2026-11-17: "push guard refuses a valid lane push with push_target_unresolved".
//
// THE INCIDENT. A program lane (role tl) ran
//   `git push git@github.com:<owner>/<repo>.git <40-hex sha>:refs/heads/main`
// from its own linked worktree, into which the commit's objects had been fetched with
// `git fetch --no-write-fetch-head <scratch> <sha>` — present, on no ref. The PreToolUse hook
// refused it `Owner grant required: push_target_unresolved.` three times in seven minutes, and again
// from a second clone; a matching grant was valid at the same moment, and `git rev-parse --verify
// --quiet <sha>^{commit}` printed that sha in that same directory in 2 ms. Load average was ~24, and
// the primary had restarted shortly before.
//
// WHAT COULD DIFFER. For that command the guard makes exactly ONE read: the revision
// (`lib/api/permissions.js#gitResolver.revParse` — the remote is a URL, so `remoteUrl` answers from
// the text). And the guard reported a FAILED read (`push_target_unresolved`) for a target that was
// resolvable — the read is the only step that can differ between the hook and a shell. Two defects
// followed from that, and each block below pins one:
//
//   1. the guard asked for a read it never needed. A refspec source that already carries the full
//      object id IS the target; `git push <url> <sha>:refs/heads/main` has nothing to resolve. The
//      read existed only to turn a NAME into an id, so any read failure at all — a 3 s budget missed
//      under load, a child killed by a signal, a spawn the kernel refused, the spawn broker
//      dying mid-flight — converted a perfectly resolvable push into a refusal.
//   2. a read that FAILED was indistinguishable from a read that ANSWERED "no such revision". git's
//      clean miss exits 1 with no output; a killed or refused read is a different fact. The resolver
//      now retries the second shape ONCE and never the first.
//
// Tier: unit. Hermetic throughout — temp repositories under os.tmpdir(), a local scratch repo as the
// "remote", invented owner/repo names, and a fixture `git` on PATH that counts its invocations. No
// network, no push (only `rev-parse`/`remote` reads), no port, no CTM db, no real data home.

const assert = require('node:assert/strict');
const { describe, test, before, after } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../lib/program/push-guard');
const permissionsApi = require('../lib/api/permissions');
const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

// --- fixtures --------------------------------------------------------------------------------------

const SHA = 'a'.repeat(40); // the commit a grant names (invented; no repository is asked about it)
const OTHER_SHA = 'b'.repeat(40);
const ZERO_SHA = '0'.repeat(40);
const REMOTE = 'git@github.com:acme/widgets.git'; // invented owner/repo — never contacted
const REF = 'refs/heads/main';
const LANE = 'lane-sess-1';
const PROGRAM = 'prog-1';
const GRANT_NOW_MS = Date.parse('2026-11-17T00:00:00.000Z');

/** The command shape: one refspec, a remote URL, the sha itself as the source. */
function shaPushCommand(sha = SHA, { remote = REMOTE, ref = REF } = {}) {
  return `git push ${remote} ${sha}:${ref}`;
}

function grant(overrides = {}) {
  return {
    id: 'g-1',
    state: 'active',
    action: 'git_push',
    granteeSessionId: LANE,
    target: { remote_url: REMOTE, ref: REF, sha: SHA },
    expiresAtMs: Date.parse('2099-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function lane(overrides = {}) {
  return { isProgram: true, role: 'tl', sessionId: LANE, programId: PROGRAM, home: '', ...overrides };
}

/** `decidePush` with an injected resolver. `reader` counts/blanks the revision reads it is asked for. */
function decide(command, { grants = [grant()], resolveOverrides = {}, reader = null } = {}) {
  const calls = reader || [];
  return guard.decidePush({
    parsed: guard.parseGitPush(command),
    lane: lane(),
    grants,
    now: GRANT_NOW_MS,
    resolve: {
      remoteUrl: async (remote) => (String(remote || '').includes('/') || String(remote || '').includes(':') ? String(remote) : ''),
      revParse: async (src) => { calls.push(String(src)); return SHA; },
      defaultPushRef: async () => REF,
      ...resolveOverrides,
    },
  }).then((verdict) => ({ verdict, calls }));
}

// --- the program fixture the hook reads (the same shape lib/program/membership.js#programContextFor
//     and lib/api/permissions.js#readPushGrants ask for) -------------------------------------------

const PROGRAM_ROW = {
  id: PROGRAM, slug: 'widgets', title: 'Widgets', em_ctm_session_id: 'em-sess-1',
  charter_json: null, charter_version: 1, state: 'active', ended_at: null, created_at: null, updated_at: null,
};

/** A grant row exactly as `lib/program/grants.js#toGrantRow` reads it off the DB. */
function grantRow({ sha = SHA, remote = REMOTE, ref = REF } = {}) {
  return {
    id: 'g-1',
    program_id: PROGRAM,
    grantee_session_id: LANE,
    requested_by: 'em-sess-1',
    action: 'git_push',
    target_json: JSON.stringify({ remote_url: remote, ref, sha }),
    quote: 'push it',
    state: 'active',
    attestation_json: null,
    expires_at: '2099-01-01T00:00:00.000Z',
    max_uses: 1,
    consumed_uses: 0,
    result_json: null,
    label: null,
    created_at: null,
    updated_at: null,
  };
}

function programDb({ member = { ctm_session_id: LANE, program_id: PROGRAM, role: 'tl' }, grants = [] } = {}) {
  const handle = {
    prepare(sql) {
      if (/FROM program_members/.test(sql)) {
        return {
          get: (id) => (member && member.ctm_session_id === String(id)
            ? { ticket_id: null, rulings_seen_version: 0, joined_at: null, ...member }
            : undefined),
        };
      }
      if (/FROM programs\b/.test(sql)) return { get: () => PROGRAM_ROW };
      if (/FROM program_grants/.test(sql)) return { all: () => grants };
      return { get: () => undefined, all: () => [] };
    },
  };
  return { dbFor: (domain) => (domain === 'programs' ? handle : null), getDomainDb: () => handle, addApprovalDecision: async () => 1 };
}

const seen = { decideApproval: 0, warns: [], diagnostics: [] };

function configureHook({ dbModule = programDb(), sessionCwd = '' } = {}) {
  seen.decideApproval = 0;
  seen.warns.length = 0;
  seen.diagnostics.length = 0;
  permissionsApi.configure({
    now: () => GRANT_NOW_MS,
    findLiveSessionByAnyId: (id) => (String(id) === LANE ? { id: LANE, cwd: sessionCwd, title: '', agentRole: 'worker' } : null),
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => 'ask',
    recordSessionDiagnostic: (id, kind, payload) => { seen.diagnostics.push(payload); },
    approvalAgent: {
      decideApproval: async () => { seen.decideApproval += 1; return { decision: 'allow', decidedBy: 'auto', reason: 'auto' }; },
    },
    dbModule: { addApprovalDecision: async () => 1 },
    logError: () => {}, logInfo: () => {},
    logWarn: (line) => { seen.warns.push(String(line)); },
    ...(dbModule === null ? {} : { dbModule }),
  });
}

async function runHook(payload) {
  const body = JSON.stringify(payload);
  const res = {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(value) { this.body = String(value == null ? '' : value); return this; },
  };
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(body);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  return res;
}

function bashPayload(command, cwd) {
  return {
    session_id: LANE, cwd, tool_name: 'Bash',
    tool_input: { command }, permission_mode: 'default',
  };
}

function hookOutput(response) {
  return JSON.parse(response.body || '{}').hookSpecificOutput || {};
}

// --- the fixture `git` on PATH ----------------------------------------------------------------------
//
// Every read the guard makes in the hook path runs `git` from PATH, so a fixture `git` first on PATH
// is how this file drives the exact failure the incident could not see: a read that dies before it
// answers. The fixture counts its invocations (so a test can tell ONE read from a RETRY), dies on
// SIGTERM while its `die` toggle exists, and is the real git everywhere else.

const world = {
  tmpRoot: '', repo: '', sha: '', objectsOnly: '', binDir: '', countFile: '', dieFile: '',
  realGit: '', savedPath: undefined, hookGrant: null,
};

function fixtureGit(cwd, args) {
  return execFileSync(world.realGit, args, {
    cwd,
    env: { ...sanitizedGitEnv({ ...process.env }) },
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fixtureGit(dir, ['init', '-q', '-b', 'main']);
  fixtureGit(dir, ['config', 'user.email', 'fixture@example.com']);
  fixtureGit(dir, ['config', 'user.name', 'Fixture']);
  fixtureGit(dir, ['config', 'commit.gpgsign', 'false']);
}

function commit(dir, name, text) {
  fs.writeFileSync(path.join(dir, name), text);
  fixtureGit(dir, ['add', name]);
  fixtureGit(dir, ['commit', '-q', '-m', `add ${name}`]);
  return fixtureGit(dir, ['rev-parse', 'HEAD']).trim();
}

/** A fresh repo with `origin` set to `url` and one commit; returns `{ dir, sha }`. */
function repoWithOrigin(dir, url, name) {
  initRepo(dir);
  fixtureGit(dir, ['remote', 'add', 'origin', url]);
  return { dir, sha: commit(dir, name, `${name} in ${dir}\n`) };
}

/** Every fixture-`git` invocation since the last `resetFixtureGit()`, as its argument line. */
function fixtureGitLog() {
  if (!fs.existsSync(world.countFile)) return [];
  return fs.readFileSync(world.countFile, 'utf8').split('\n').filter(Boolean);
}

/** How many times the fixture `git` was entered since the last `resetFixtureGit()`. */
function fixtureGitCalls() {
  return fixtureGitLog().length;
}

function resetFixtureGit({ dieFirst = false } = {}) {
  fs.writeFileSync(world.countFile, '');
  if (dieFirst) fs.writeFileSync(world.dieFile, '');
  else fs.rmSync(world.dieFile, { force: true });
}

before(() => {
  world.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'push-guard-unresolved-'));
  // The REAL git, resolved BEFORE the fixture directory is prepended to PATH.
  world.realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim() || 'git';

  // 1. A lane worktree: a real repository with one commit on `main`, pushed by name.
  world.repo = path.join(world.tmpRoot, 'lane-worktree');
  initRepo(world.repo);
  world.sha = commit(world.repo, 'work.txt', 'the owner said push\n');

  // 2. The incident's shape: the same commit's objects in a repository with NO ref pointing at them
  //    (`--no-write-fetch-head`, and nothing else written), exactly what the lane had after its sync.
  world.objectsOnly = path.join(world.tmpRoot, 'objects-only');
  initRepo(world.objectsOnly);
  fixtureGit(world.objectsOnly, ['fetch', '-q', '--no-write-fetch-head', world.repo, world.sha]);

  // 3. The fixture `git` on PATH, with its counter and its die-once toggle.
  world.binDir = path.join(world.tmpRoot, 'git-on-path');
  world.countFile = path.join(world.tmpRoot, 'git-calls.txt');
  world.dieFile = path.join(world.tmpRoot, 'git-die-once');
  fs.mkdirSync(world.binDir, { recursive: true });
  fs.writeFileSync(path.join(world.binDir, 'git'), `#!/bin/sh
# Fixture git: count the call (one line per invocation), die on the first one while the toggle
# exists, otherwise be the real git.
count='${world.countFile}'
die='${world.dieFile}'
n=$(wc -l < "$count" 2>/dev/null | tr -d ' \\n')
[ -n "$n" ] || n=0
printf '%s\\n' "$*" >> "$count"
if [ "$n" = "0" ] && [ -f "$die" ]; then
  kill -TERM $$
fi
exec '${world.realGit}' "$@"
`, { mode: 0o755 });
  world.savedPath = process.env.PATH;
  process.env.PATH = `${world.binDir}${path.delimiter}${process.env.PATH || ''}`;
  world.hookGrant = grantRow({ sha: world.sha });
});

after(() => {
  if (world.savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = world.savedPath;
  if (world.tmpRoot) fs.rmSync(world.tmpRoot, { recursive: true, force: true });
});

// --- 1. a literal object id is the target ------------------------------------------------------------------

describe('a refspec source that is already a full object id', () => {
  test('is recognised as a literal, whatever the case or padding', () => {
    assert.equal(guard.literalSha(SHA), SHA);
    assert.equal(guard.literalSha(SHA.toUpperCase()), SHA);
    assert.equal(guard.literalSha(`  ${SHA}  `), SHA);
    assert.equal(guard.literalSha('a'.repeat(39)), '');
    assert.equal(guard.literalSha('a'.repeat(41)), '');
    assert.equal(guard.literalSha('main'), '');
    assert.equal(guard.literalSha('v1.2.3'), '');
    assert.equal(guard.literalSha(''), '');
    assert.equal(guard.literalSha(null), '');
    assert.equal(guard.literalSha(ZERO_SHA), ZERO_SHA, 'the null id parses as a literal — decidePush refuses it');
  });

  test('is parsed out of the incident command: one refspec, a remote URL, the sha as source', () => {
    const parsed = guard.parseGitPush(shaPushCommand());
    assert.equal(parsed.remote, REMOTE);
    assert.deepEqual(parsed.refspecs, [{ src: SHA, dst: REF, force: false }]);
    assert.equal(parsed.force, false);
  });

  test('is resolved WITHOUT any repository read — a read that throws cannot refuse it', async () => {
    const boom = async () => { throw Object.assign(new Error('Command failed: git rev-parse'), { killed: true, signal: 'SIGTERM', code: null }); };
    const { verdict, calls } = await decide(shaPushCommand(), { resolveOverrides: { revParse: boom } });
    assert.equal(verdict.decision, 'allow', JSON.stringify(verdict));
    assert.equal(verdict.reason, 'ok');
    assert.equal(verdict.grant_id, 'g-1');
    assert.deepEqual(calls, [], 'the sha is the target; the resolver is never asked');
  });

  test('still denies when the grant names another sha (the literal is compared, not trusted)', async () => {
    const { verdict, calls } = await decide(shaPushCommand(), { grants: [grant({ target: { remote_url: REMOTE, ref: REF, sha: OTHER_SHA } })] });
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.reason, 'no_matching_owner_grant');
    assert.deepEqual(calls, []);
  });

  test('refuses the null id: `git push <url> 0000…0:refs/heads/main` DELETES the branch', async () => {
    const { verdict, calls } = await decide(shaPushCommand(ZERO_SHA));
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.reason, 'push_target_unresolved');
    assert.deepEqual(calls, [], 'refused by its text, never compared to a grant');
  });

  test('a NAME is still resolved through the read — exactly once', async () => {
    const { verdict, calls } = await decide(`git push ${REMOTE} main`);
    assert.equal(verdict.decision, 'allow', JSON.stringify(verdict));
    assert.deepEqual(calls, ['main']);
  });
});

// --- 2. a failed read is not an answer ---------------------------------------------------------------------

describe('a transient git read failure', () => {
  test('is retried once, so a resolvable push is still allowed (the 2026-11-17 refusal)', async () => {
    resetFixtureGit({ dieFirst: true });
    configureHook({ dbModule: programDb({ grants: [world.hookGrant] }), sessionCwd: world.repo });
    const response = await runHook(bashPayload(`git push ${REMOTE} main`, world.repo));
    const out = hookOutput(response);
    assert.equal(out.permissionDecision, 'allow', JSON.stringify(response.body));
    assert.equal(seen.decideApproval, 0, 'a covered push asks nobody');
    assert.equal(seen.diagnostics.at(-1).decidedBy, 'program-owner-grant', 'the owner grant covers the push');
    assert.equal(fixtureGitCalls(), 2, `one read died on SIGTERM, the retry answered; calls=${JSON.stringify(fixtureGitLog())}`);
    assert.equal(seen.warns.filter((line) => /transiently/.test(line)).length, 1, 'the retry is reported, not silent');
  });

  test('is not confused with git\'s own clean miss, which is answered at once', async () => {
    resetFixtureGit();
    configureHook({ dbModule: programDb({ grants: [world.hookGrant] }), sessionCwd: world.repo });
    const response = await runHook(bashPayload(`git push ${REMOTE} no-such-branch`, world.repo));
    const out = hookOutput(response);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(response.body));
    assert.match(out.permissionDecisionReason, /^Owner grant required: push_target_unresolved\./);
    assert.equal(fixtureGitCalls(), 1, `git answered "no such revision" — never retried; calls=${JSON.stringify(fixtureGitLog())}`);
    assert.deepEqual(seen.warns.filter((line) => /transiently/.test(line)), []);
  });

  test('keeps a repository the read cannot even start in fail-closed', async () => {
    resetFixtureGit();
    configureHook({ dbModule: programDb({ grants: [world.hookGrant] }), sessionCwd: world.repo });
    const response = await runHook(bashPayload(`git push ${REMOTE} main`, path.join(world.tmpRoot, 'no-such-dir')));
    assert.match(hookOutput(response).permissionDecisionReason, /^Owner grant required: push_target_unresolved\./);
    assert.deepEqual(fixtureGitLog(), [], 'a cwd that does not exist never runs git — the spawn itself fails');
  });
});

// --- 3. the incident's command, end to end over a real repository -------------------------------------------

describe('the incident command over a real repository', () => {
  test('a sha present with NO ref (objects only) resolves, and the grant then allows it', async () => {
    // The repository really is the incident's shape: the commit is there, nothing points at it.
    assert.equal(fixtureGit(world.objectsOnly, ['rev-parse', '--verify', '--quiet', `${world.sha}^{commit}`]).trim(), world.sha);
    assert.equal(fixtureGit(world.objectsOnly, ['for-each-ref']).trim(), '', 'no ref points at the sha');

    resetFixtureGit();
    configureHook({ dbModule: programDb({ grants: [world.hookGrant] }), sessionCwd: world.objectsOnly });
    const response = await runHook(bashPayload(shaPushCommand(world.sha), world.objectsOnly));
    const out = hookOutput(response);
    assert.equal(out.permissionDecision, 'allow', JSON.stringify(response.body));
    assert.equal(fixtureGitCalls(), 0, `the sha is the target: no read at all; calls=${JSON.stringify(fixtureGitLog())}`);
  });

  test('the same command with no grant resolves too — the refusal is the grant, never the target', async () => {
    resetFixtureGit();
    configureHook({ dbModule: programDb({ grants: [] }), sessionCwd: world.objectsOnly });
    const response = await runHook(bashPayload(shaPushCommand(world.sha), world.objectsOnly));
    const out = hookOutput(response);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(response.body));
    assert.match(out.permissionDecisionReason, /^Owner grant required: no_matching_owner_grant\./);
    assert.doesNotMatch(out.permissionDecisionReason, /push_target_unresolved/);
  });

  test('a payload with no cwd reads the SESSION\'s repository, never the server\'s own directory', async () => {
    resetFixtureGit();
    configureHook({ dbModule: programDb({ grants: [world.hookGrant] }), sessionCwd: world.repo });
    const response = await runHook(bashPayload(`git push ${REMOTE} main`, ''));
    assert.equal(hookOutput(response).permissionDecision, 'allow', JSON.stringify(response.body));
    assert.equal(fixtureGitCalls(), 1, `calls=${JSON.stringify(fixtureGitLog())}`);
  });
});

// --- 4. a push is resolved in the directory it runs in --------------------------
//
// The guard used to resolve every push in the CALLER's cwd: a `cd <other-repo> && git push origin main`
// was read against the session's own repo, so a push into repo B was compared to repo A's origin — the
// wrong-repo ALLOW (and the incident's wrong-repo DENY) both live here. These cases drive the real
// `programGuardDeny` → real `gitResolver` → the fixture `git` over real repositories.

describe('a push is resolved in the directory it runs in', () => {
  test('`cd B && git push origin main` is judged against B, never the session cwd (A)', async () => {
    const urlA = 'git@github.com:acme/repo-a.git';
    const urlB = 'git@github.com:acme/repo-b.git';
    const a = repoWithOrigin(path.join(world.tmpRoot, 'repo-a'), urlA, 'a.txt');
    const b = repoWithOrigin(path.join(world.tmpRoot, 'repo-b'), urlB, 'b.txt');
    const a2 = repoWithOrigin(path.join(world.tmpRoot, 'repo-a2'), urlA, 'a2.txt');

    resetFixtureGit();
    // The session cwd is repo A: its origin (urlA) HAS a grant and its `main` resolves — the exact
    // wrong-repo ALLOW the old resolution produced for a push that actually ran in repo B.
    configureHook({
      dbModule: programDb({ grants: [
        grantRow({ remote: urlA, ref: REF, sha: a.sha }),
        grantRow({ remote: urlA, ref: REF, sha: a2.sha }),
      ] }),
      sessionCwd: a.dir,
    });

    const denied = await runHook(bashPayload(`cd ${b.dir} && git push origin main`, a.dir));
    const out = hookOutput(denied);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(denied.body));
    assert.match(out.permissionDecisionReason, /^Owner grant required: no_matching_owner_grant\b/);

    // …and the literal form into a granted repo is allowed, resolved in ITS directory (repo A2), not
    // in the session cwd (repo B, whose origin has no grant).
    const allowed = await runHook(bashPayload(`cd ${a2.dir} && git push origin ${a2.sha}:refs/heads/main`, b.dir));
    assert.equal(hookOutput(allowed).permissionDecision, 'allow', JSON.stringify(allowed.body));
  });

  test('a repo whose pushurl differs from its url is judged against the pushurl', async () => {
    const fetchUrl = 'git@github.com:acme/fetch-only.git';
    const pushUrl = 'git@github.com:acme/push-only.git';
    const c = repoWithOrigin(path.join(world.tmpRoot, 'repo-c'), fetchUrl, 'c.txt');
    fixtureGit(c.dir, ['remote', 'set-url', '--push', 'origin', pushUrl]);

    resetFixtureGit();
    configureHook({ dbModule: programDb({ grants: [grantRow({ remote: pushUrl, ref: REF, sha: c.sha })] }), sessionCwd: c.dir });
    const allowed = await runHook(bashPayload(`git push origin ${c.sha}:refs/heads/main`, c.dir));
    assert.equal(hookOutput(allowed).permissionDecision, 'allow', JSON.stringify(allowed.body));

    // …and the fetch url is NOT what git pushes to: a grant naming only the fetch url does not match.
    configureHook({ dbModule: programDb({ grants: [grantRow({ remote: fetchUrl, ref: REF, sha: c.sha })] }), sessionCwd: c.dir });
    const denied = await runHook(bashPayload(`git push origin ${c.sha}:refs/heads/main`, c.dir));
    assert.equal(hookOutput(denied).permissionDecision, 'deny', JSON.stringify(denied.body));
    assert.match(hookOutput(denied).permissionDecisionReason, /^Owner grant required: no_matching_owner_grant\b/);
  });

  test('an empty resolved directory is push_target_unresolved — never the server cwd', async () => {
    resetFixtureGit();
    configureHook({ dbModule: programDb({ grants: [grantRow()] }), sessionCwd: '' });
    const denied = await runHook(bashPayload(`git push ${REMOTE} main`, ''));
    const out = hookOutput(denied);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(denied.body));
    assert.match(out.permissionDecisionReason, /^Owner grant required: push_target_unresolved\./);
    assert.equal(fixtureGitCalls(), 0, 'an empty cwd never runs git in the server directory');
  });
});
