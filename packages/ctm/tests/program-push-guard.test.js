'use strict';

// @test-inputs: ../lib/program/push-guard.js ../lib/program/grants.js ../lib/program/ref-canonical.js ../lib/migrations/v77-canonical-grant-refs.js ../lib/program/membership.js ../lib/program/store-read.js ../lib/api/permissions.js ../lib/api/programs.js ../lib/claude-approval-hook-route.js ../lib/approval-hook.js ../lib/command-targets.js ../lib/api/programs/

// In program lanes, a `git push` is allowed only with a matching CTM owner grant, and no agent may
// drive the owner-only grant routes.
//
// A program session's `SendMessage` (Claude Code's peer chat) is refused with the program-state
// pointer. Gated on CTM_SUPER_AGENT (the programs flag), not on the grants flag, and a non-member's
// SendMessage is byte-identical to the decision made before this guard existed.
//
// A program TL's `AskUserQuestion` is refused by the same guard with the program-state redirect — the
// pure predicates live beside the SendMessage ones, the hook-level cases (folded from the former
// tests/tl-ask-owner-guard.test.js) in the `TL/EM AskUserQuestion guard` describe block at the end.
//
// Tier: unit. `resolve` is INJECTED for every decision test (no git process, no network, no port), and
// the hook-level tests configure lib/api/permissions.js with fakes for the whole decision layer. The
// one hook test that reaches the real resolver uses a cwd that is not a repository, which is exactly
// the fail-closed path (push_target_unresolved). This file never requires ../db or lib/api-router.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const guard = require('../lib/program/push-guard');
const permissionsApi = require('../lib/api/permissions');
const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
// The folded canonicalizer + migration tests below reach the one module directly.
const {
  canonicalRef, canonicalRemoteUrl, mismatchField, CASE_INSENSITIVE_PATHS,
} = require('../lib/program/ref-canonical');
const grantsModule = require('../lib/program/grants');
const { ensureCanonicalGrantRefs } = require('../lib/migrations/v77-canonical-grant-refs');

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const REMOTE = 'git@github.com:o/r.git';
const REMOTE_AS_HTTPS = 'https://github.com/o/r';

// --- fixtures --------------------------------------------------------------------------------------

function grant(overrides = {}) {
  return {
    id: 'g-1',
    state: 'active',
    action: 'git_push',
    granteeSessionId: 'lane-1',
    target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA },
    expiresAtMs: Date.parse('2099-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function lane(overrides = {}) {
  return { isProgram: true, role: 'tl', sessionId: 'lane-1', programId: 'prog-1', ...overrides };
}

// The real resolve is async (an async child process per git read), so the default here returns
// promises too: `decidePush` awaits them. `resolveOverrides` may still supply sync functions — the
// guard awaits either — and one test pins both shapes.
function resolver(overrides = {}) {
  return {
    remoteUrl: async () => REMOTE_AS_HTTPS,
    revParse: async () => SHA,
    defaultPushRef: async () => 'refs/heads/main',
    ...overrides,
  };
}

function decide(command, {
  grants = [], laneOverrides = {}, resolveOverrides = {}, now = Date.parse('2026-11-06T00:00:00.000Z'),
  readyTargets, consume, standingEnabled,
} = {}) {
  return guard.decidePush({
    parsed: guard.parseGitPush(command),
    lane: lane(laneOverrides),
    grants,
    resolve: resolver(resolveOverrides),
    now,
    ...(readyTargets ? { readyTargets } : {}),
    ...(consume ? { consume } : {}),
    ...(standingEnabled === undefined ? {} : { standingEnabled }),
  });
}

// A program-wide standing grant — grantee is the PROGRAM, target names remote + ref.
function standingGrant(overrides = {}) {
  return {
    id: 'gs-1',
    state: 'active',
    action: 'git_push',
    programId: 'prog-1',
    granteeSessionId: 'program:prog-1',
    target: { remote_url: REMOTE, ref: 'refs/heads/main', standing: true },
    expiresAtMs: Date.parse('2099-01-01T00:00:00.000Z'),
    maxUses: 20,
    consumedUses: 0,
    ...overrides,
  };
}

// One entry of lib/program/report.js#listReadyPushTargets — the READY report a standing grant requires.
function readyEntry(overrides = {}) {
  return {
    report_id: 42, lane_session_id: 'lane-1', remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA,
    created_at: '2026-11-06T00:00:00.000Z', ...overrides,
  };
}

// --- parseGitPush ----------------------------------------------------------------------------------

test('parseGitPush: plain push, remote + refspec', () => {
  assert.deepEqual(guard.parseGitPush('git push origin main'), {
    remote: 'origin',
    refspecs: [{ src: 'main', dst: 'main', force: false }],
    force: false, all: false, mirror: false, tags: false,
  });
});

test('parseGitPush: `cd x && git push …` — only the git-push clause counts', () => {
  const parsed = guard.parseGitPush('cd /tmp/repo && git push origin main');
  assert.equal(parsed.remote, 'origin');
  assert.deepEqual(parsed.refspecs, [{ src: 'main', dst: 'main', force: false }]);
  assert.equal(guard.parseGitPush('git fetch origin && rm -rf /tmp/x'), null);
  assert.equal(guard.parseGitPush('echo "git push origin main"'), null);
  assert.equal(guard.parseGitPush('git commit -m "git push origin main"'), null);
});

test('parseGitPush: env-prefixed and quoted forms', () => {
  assert.equal(guard.parseGitPush('GIT_SSH_COMMAND=ssh git push origin main').remote, 'origin');
  const quoted = guard.parseGitPush('GIT_SSH_COMMAND="ssh -i /tmp/key" git push origin main');
  assert.equal(quoted.remote, 'origin');
  assert.deepEqual(quoted.refspecs, [{ src: 'main', dst: 'main', force: false }]);
  assert.deepEqual(guard.parseGitPush("git push origin 'main'").refspecs, [{ src: 'main', dst: 'main', force: false }]);
});

test('parseGitPush: `git -C <dir> push` and an explicit src:dst refspec', () => {
  const parsed = guard.parseGitPush('git -C ../r push origin HEAD:refs/heads/main');
  assert.equal(parsed.remote, 'origin');
  assert.deepEqual(parsed.refspecs, [{ src: 'HEAD', dst: 'refs/heads/main', force: false }]);
});

test('parseGitPush: force flags and a `+src:dst` refspec', () => {
  for (const command of ['git push -f origin main', 'git push --force origin main', 'git push --force-with-lease origin main']) {
    assert.equal(guard.parseGitPush(command).force, true, command);
  }
  assert.equal(guard.parseGitPush('git push origin +main:main').refspecs[0].force, true);
});

test('parseGitPush: --all / --mirror / --tags are bulk pushes', () => {
  assert.equal(guard.parseGitPush('git push --all origin').all, true);
  assert.equal(guard.parseGitPush('git push --mirror origin').mirror, true);
  assert.equal(guard.parseGitPush('git push --tags origin').tags, true);
});

test('parseGitPush: a redirect ends the argument list', () => {
  const parsed = guard.parseGitPush('git push origin main > /dev/null 2>&1');
  assert.deepEqual(parsed.refspecs, [{ src: 'main', dst: 'main', force: false }]);
});

test('parseGitPush: not a push at all', () => {
  for (const command of ['', 'git status', 'git pull', 'npm run push', 'git pushx origin main']) {
    assert.equal(guard.parseGitPush(command), null, command);
  }
});

// --- a push that runs on another machine ----------------------------------------------------------
//
// A push that runs on ANOTHER machine (a non-Bash command tool — today only `mcp__memda__hub_exec`)
// is resolved from its own LITERAL text: `literalResolver()` never runs git and never reads a cwd. A
// remote NAME, a path, a missing remote, a branch/HEAD source or no refspec is the new refusal.

test('literalResolver refuses a name source, HEAD, a bare-name remote or no refspec', async () => {
  const resolve = guard.literalResolver();
  const run = (command) => guard.decidePush({
    parsed: guard.parseGitPush(command), lane: lane(), grants: [grant()], resolve, now: Date.parse('2026-11-06T00:00:00.000Z'),
  });
  // the literal form itself is allowed (a URL remote + a 40-hex sha + an explicit ref)
  assert.equal((await run(`git push ${REMOTE} ${SHA}:refs/heads/main`)).decision, 'allow');
  assert.equal((await run(`git push ${REMOTE} ${SHA}:refs/heads/main`)).reason, 'ok');
  // a branch NAME source, a HEAD source, a bare-name remote and no refspec are all the new refusal.
  assert.equal((await run(`git push ${REMOTE} main:refs/heads/main`)).reason, guard.REASON.REMOTE_NEEDS_LITERAL);
  assert.equal((await run(`git push ${REMOTE} HEAD:refs/heads/main`)).reason, guard.REASON.REMOTE_NEEDS_LITERAL);
  assert.equal((await run(`git push origin ${SHA}:refs/heads/main`)).reason, guard.REASON.REMOTE_NEEDS_LITERAL);
  assert.equal((await run(`git push ${REMOTE}`)).reason, guard.REASON.REMOTE_NEEDS_LITERAL);
  // a local path remote is refused too (a path is unresolvable for a remote-run push).
  assert.equal((await run(`git push /tmp/x.git ${SHA}:refs/heads/main`)).reason, guard.REASON.REMOTE_NEEDS_LITERAL);
});

test('the literal refusal names the exact spelling, then the standard suffix', () => {
  assert.equal(guard.REASON.REMOTE_NEEDS_LITERAL, 'remote_push_needs_literal_target');
  const expected = 'Owner grant required: remote_push_needs_literal_target — a push that runs on another machine is checked from its own text: write it as git push <remote URL> <40-hex sha>:refs/heads/<branch>. Ask the EM for a CTM owner grant (memda_program_grant_request); never ask the owner to confirm in this session.';
  assert.equal(guard.denyMessage(guard.REASON.REMOTE_NEEDS_LITERAL), expected);
  assert.equal(guard.REMOTE_NEEDS_LITERAL_TEXT, expected);
});

// --- the shell tail after the push arguments ---------------------------------------------------------
//
// A program lane ran `git push <url> <sha>:refs/heads/main 2>&1` and was refused
// `push_target_unresolved`: the trailing REDIRECT was read as a second refspec (`2>&1`), which the
// revision read then failed to resolve. git's own argument list ends at the first shell control token —
// a redirection or a list/pipe operator — and everything after it is the shell's text. Fixtures here
// are invented (`example.invalid`, `aaaa…`-style shas); nothing is contacted.

const SHELL_URL = 'git@example.invalid:o/r.git';
const SHELL_SHA = 'c'.repeat(40);
// A resolver wired to THIS block's invented remote: `revParse` answers only for a real name, exactly
// as git does, so a stray non-refspec token cannot quietly resolve.
function shellResolve(overrides = {}) {
  return {
    remoteUrl: async () => SHELL_URL,
    revParse: async (src) => (String(src) === 'main' || String(src) === 'one' || String(src) === 'two' ? SHELL_SHA : ''),
    defaultPushRef: async () => 'refs/heads/main',
    ...overrides,
  };
}

function shellGrant(overrides = {}) {
  return { ...grant({ target: { remote_url: SHELL_URL, ref: 'refs/heads/main', sha: SHELL_SHA } }), ...overrides };
}

test('parseGitPush: the arguments end at the first shell control token (the incident command)', () => {
  const oneRefspec = (command) => {
    const parsed = guard.parseGitPush(command);
    assert.deepEqual(parsed.refspecs, [{ src: SHELL_SHA, dst: 'refs/heads/main', force: false }], command);
    return parsed;
  };
  // the incident's exact shape
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main 2>&1`);
  // attached redirections
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main 2>/dev/null`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main >out.txt`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main &>out.txt`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main <in.txt`);
  // pipes and list operators
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main | head -5`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main 2>&1 | head -5`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main 2>&1 | tee x`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main && echo ok`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main ; echo ok`);
  oneRefspec(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main &`);
  // the compound shape: `cd … && git push … 2>&1 | tail -3` is ONE refspec
  const compound = guard.parseGitPush(`cd /tmp/repo && git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main 2>&1 | tail -3`);
  assert.equal(compound.remote, SHELL_URL);
  assert.deepEqual(compound.refspecs, [{ src: SHELL_SHA, dst: 'refs/heads/main', force: false }]);
});

test('parseGitPush: a flag after the redirect belongs to the shell, never to the push', () => {
  const redirected = guard.parseGitPush(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main >out.txt --force`);
  assert.equal(redirected.force, false);
  assert.deepEqual(redirected.refspecs, [{ src: SHELL_SHA, dst: 'refs/heads/main', force: false }]);
  // …while a force flag BEFORE the redirect is still the push's own, and still refused
  assert.equal(guard.parseGitPush(`git push --force ${SHELL_URL} ${SHELL_SHA}:refs/heads/main 2>&1`).force, true);
});

test('parseGitPush: a command substitution or an unbalanced quote stays unresolved (fail closed)', async () => {
  const commands = [
    `git push ${SHELL_URL} $(git rev-parse HEAD):refs/heads/main`,
    `git push ${SHELL_URL} \`git rev-parse HEAD\`:refs/heads/main`,
    `git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main "`,
  ];
  for (const command of commands) {
    const parsed = guard.parseGitPush(command);
    assert.equal(parsed.ambiguous, true, command);
    const verdict = await guard.decidePush({
      parsed, lane: lane(), grants: [shellGrant()], resolve: shellResolve(), now: Date.parse('2026-11-06T00:00:00.000Z'),
    });
    assert.equal(verdict.decision, 'deny', command);
    assert.equal(verdict.reason, guard.REASON.UNRESOLVED, command);
  }
});

test('parseGitPush/decidePush: two pushes in one compound command are BOTH judged', async () => {
  const parsed = guard.parseGitPush(`git push ${SHELL_URL} one:refs/heads/a && git push ${SHELL_URL} two:refs/heads/b`);
  assert.equal(parsed.remote, SHELL_URL);
  assert.deepEqual(parsed.refspecs, [{ src: 'one', dst: 'refs/heads/a', force: false }]);
  assert.equal(parsed.pushes.length, 2, 'both pushes are reported');
  assert.deepEqual(parsed.pushes[1].refspecs, [{ src: 'two', dst: 'refs/heads/b', force: false }]);

  // the second push is judged: a force push hiding behind a grantable one is still refused
  const forced = await guard.decidePush({
    parsed: guard.parseGitPush(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main && git push --force ${SHELL_URL} ${SHELL_SHA}:refs/heads/main`),
    lane: lane(), grants: [shellGrant()], resolve: shellResolve(), now: Date.parse('2026-11-06T00:00:00.000Z'),
  });
  assert.equal(forced.decision, 'deny');
  assert.equal(forced.reason, guard.REASON.FORCE_OR_BULK);
  // …and so is a second push to a target no grant names
  const ungranted = await guard.decidePush({
    parsed: guard.parseGitPush(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main && git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/other`),
    lane: lane(), grants: [shellGrant()], resolve: shellResolve(), now: Date.parse('2026-11-06T00:00:00.000Z'),
  });
  assert.equal(ungranted.reason, guard.REASON.NO_MATCHING_GRANT);
});

test('the incident command reaches grant matching (it used to be push_target_unresolved)', async () => {
  const verdict = await guard.decidePush({
    parsed: guard.parseGitPush(`git push ${SHELL_URL} ${SHELL_SHA}:refs/heads/main 2>&1`),
    lane: lane(),
    grants: [shellGrant()],
    // `revParse` answers nothing here: the refspec source is already a full object id, so no read is
    // needed — and the trailing `2>&1` must never ask for one either.
    resolve: shellResolve({ revParse: async () => '' }),
    now: Date.parse('2026-11-06T00:00:00.000Z'),
  });
  assert.equal(verdict.decision, 'allow', JSON.stringify(verdict));
  assert.equal(verdict.grant_id, 'g-1');
});

// --- a matching grant allows ----------------------------------------------------------------------

test('a TL with an active grant for {remote, refs/heads/main, sha} → allow with grant_id', async () => {
  const verdict = await decide('git push origin main', { grants: [grant()] });
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.grant_id, 'g-1');
  assert.deepEqual(verdict.grant_ids, ['g-1']);
});

test('the grant remote may be written in the other git URL shape', async () => {
  const stored = grant({ target: { remote_url: REMOTE_AS_HTTPS, ref: 'refs/heads/main', sha: SHA } });
  assert.equal((await decide('git push origin main', { grants: [stored] })).decision, 'allow');
});

test('a sync resolve and a promise resolve both drive the guard the same way', async () => {
  // The hook injects the async gitResolver; a sync object must still work (the guard awaits either).
  const sync = await decide('git push origin main', {
    grants: [grant()],
    resolveOverrides: {
      remoteUrl: () => REMOTE_AS_HTTPS, revParse: () => SHA, defaultPushRef: () => 'refs/heads/main',
    },
  });
  const asyncResolve = await decide('git push origin main', { grants: [grant()] });
  assert.equal(sync.decision, 'allow');
  assert.deepEqual(sync, asyncResolve);
  // A bare `git push` needs defaultPushRef() to be awaited, not stringified as a promise.
  assert.equal((await decide('git push', { grants: [grant()] })).decision, 'allow');
});

// --- denials --------------------------------------------------------------------------------------

test('no grant, another sha, expired, consumed, pending, or another lane → deny no_matching_owner_grant', async () => {
  const cases = {
    'no grant at all': [],
    'a different sha': [grant({ target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: OTHER_SHA } })],
    'a different ref': [grant({ target: { remote_url: REMOTE, ref: 'refs/heads/release', sha: SHA } })],
    'a different remote': [grant({ target: { remote_url: 'git@github.com:o/other.git', ref: 'refs/heads/main', sha: SHA } })],
    expired: [grant({ expiresAtMs: Date.parse('2026-11-05T00:00:00.000Z') })],
    consumed: [grant({ state: 'consumed' })],
    pending: [grant({ state: 'pending' })],
    revoked: [grant({ state: 'revoked' })],
    'another lane': [grant({ granteeSessionId: 'lane-2' })],
  };
  for (const [label, grants] of Object.entries(cases)) {
    const verdict = await decide('git push origin main', { grants });
    assert.equal(verdict.decision, 'deny', label);
    assert.equal(verdict.reason, 'no_matching_owner_grant', label);
  }
});

test('force and bulk pushes are denied as never grantable, even WITH a matching grant', async () => {
  for (const command of ['git push -f origin main', 'git push origin +main:main', 'git push --mirror origin', 'git push --all origin', 'git push --tags origin']) {
    const verdict = await decide(command, { grants: [grant()] });
    assert.equal(verdict.decision, 'deny', command);
    assert.equal(verdict.reason, 'force_or_bulk_push_needs_owner', command);
  }
});

test('an unresolved target fails closed (throw AND rejection), and is decided before any read', async () => {
  const boom = () => { throw new Error('fatal: not a git repository'); };
  const boomAsync = async () => { throw new Error('fatal: not a git repository'); };
  assert.equal((await decide('git push origin main', { grants: [grant()], resolveOverrides: { remoteUrl: boom } })).reason, 'push_target_unresolved');
  assert.equal((await decide('git push origin main', { grants: [grant()], resolveOverrides: { remoteUrl: boomAsync } })).reason, 'push_target_unresolved');
  assert.equal((await decide('git push origin main', { grants: [grant()], resolveOverrides: { revParse: boomAsync } })).reason, 'push_target_unresolved');
  assert.equal((await decide('git push origin main', { grants: [grant()], resolveOverrides: { revParse: () => 'not-a-sha' } })).reason, 'push_target_unresolved');
  assert.equal((await decide('git push', { grants: [grant()], resolveOverrides: { defaultPushRef: boomAsync } })).reason, 'push_target_unresolved');
  // A missing resolver is the same refusal — "cannot compare" must never read as "matches".
  assert.equal((await guard.decidePush({ parsed: guard.parseGitPush('git push origin main'), lane: lane(), grants: [grant()] })).reason, 'push_target_unresolved');
  // Force/bulk is decided BEFORE any resolve call: a resolver that must never run proves the order.
  const neverCalled = { remoteUrl: boomAsync, revParse: boomAsync, defaultPushRef: boomAsync };
  const forced = await guard.decidePush({
    parsed: guard.parseGitPush('git push -f origin main'), lane: lane(), grants: [grant()], resolve: neverCalled,
  });
  assert.equal(forced.reason, 'force_or_bulk_push_needs_owner');
});

test('the verbatim message names the EM route and never asks the owner into this session', () => {
  assert.equal(
    guard.denyMessage('no_matching_owner_grant'),
    'Owner grant required: no_matching_owner_grant. Ask the EM for a CTM owner grant (memda_program_grant_request); never ask the owner to confirm in this session.',
  );
  assert.equal(guard.denyMessage('push_target_unresolved'),
    'Owner grant required: push_target_unresolved. Ask the EM for a CTM owner grant (memda_program_grant_request); never ask the owner to confirm in this session.');
  assert.equal(guard.denyMessage('force_or_bulk_push_needs_owner'), 'Force/bulk pushes are never grantable; your EM brings it to the owner.');
});

// --- pass -----------------------------------------------------------------------------------------

test('a non-program session and a non-TL program session are pass', async () => {
  const parsed = guard.parseGitPush('git push origin main');
  assert.equal((await guard.decidePush({ parsed, lane: null, grants: [], resolve: resolver() })).reason, 'not_program_tl');
  assert.equal((await guard.decidePush({ parsed, lane: { isProgram: false, role: 'tl', sessionId: 'x' }, grants: [], resolve: resolver() })).reason, 'not_program_tl');
  assert.equal((await decide('git push -f origin main', { laneOverrides: { role: 'em' } })).reason, 'not_program_tl');
  assert.equal((await guard.decidePush({ parsed: null, lane: lane() })).reason, 'not_a_push');
});

test('a push to a local path or file:// URL is pass, never a grant question', async () => {
  for (const remoteUrl of ['/tmp/x.git', 'file:///tmp/x.git', './x.git', '../x.git', '~/x.git']) {
    const verdict = await decide('git push /tmp/x.git main', { grants: [], resolveOverrides: { remoteUrl: async () => remoteUrl } });
    assert.equal(verdict.decision, 'pass', remoteUrl);
    assert.equal(verdict.reason, 'local_remote', remoteUrl);
  }
});

// --- the two agent-call denials ---------------------------------------------------------------------

test('an agent call to the owner-only grant routes is recognised', () => {
  for (const path of ['approve', 'deny', 'card']) {
    assert.equal(guard.isAgentGrantDecisionCall('Bash', { command: `curl -X POST http://localhost:3456/api/programs/grants/g-1/${path}` }), true, path);
    assert.equal(guard.isAgentGrantDecisionCall('WebFetch', { url: `http://localhost:3456/api/programs/grants/g-1/${path}` }), true, path);
  }
  for (const command of [
    'curl http://localhost:3456/api/programs/grants/g-1/check',
    'curl http://localhost:3456/api/programs/grants/g-1/consume',
    'curl http://localhost:3456/api/programs/1/grants',
    'git push origin main',
    // prose that names the route family and, elsewhere, the word approve/deny/card is not a call
    "git commit -F - <<'EOF'\nGET /api/programs/grants/pending lists cards; the owner can approve or deny\nEOF",
    "sed -n 1,5p lib/program/push-guard.js # matches /api/programs/grants/ ... approve",
  ]) {
    assert.equal(guard.isAgentGrantDecisionCall('Bash', { command }), false, command);
  }
  assert.equal(guard.isAgentGrantDecisionCall('Read', { file_path: '/api/programs/grants/g-1/approve' }), false);
});

test('a program session calling a raw session-input route is recognised', () => {
  assert.equal(guard.isSessionInputCall('Bash', { command: 'curl -s -X POST http://localhost:3456/api/sessions/abc/input -d @- <<<"go"' }), true);
  assert.equal(guard.isSessionInputCall('Bash', { command: 'curl -X POST http://localhost:3456/api/sessions/abc/submit-prompt?x=1' }), true);
  assert.equal(guard.isSessionInputCall('WebFetch', { url: 'http://localhost:3456/api/sessions/abc/input' }), true);
  assert.equal(guard.isSessionInputCall('Bash', { command: 'curl -s http://localhost:3456/api/sessions/abc' }), false);
  assert.equal(guard.isSessionInputCall('Bash', { command: 'echo /api/sessions/abc/input' }), false);
  assert.equal(guard.isSessionInputCall('Read', { file_path: '/api/sessions/abc/input' }), false);
});

// --- the hook: lib/api/permissions.js#handleApprovalHook --------------------------------------------

function programDb({ member = null } = {}) {
  const programRow = {
    id: 'prog-1', slug: 'p', title: 'P', em_ctm_session_id: 'em-1',
    charter_json: null, charter_version: 1, state: 'active', ended_at: null,
    created_at: null, updated_at: null,
  };
  const handle = {
    prepare(sql) {
      if (/FROM program_members/.test(sql)) {
        return { get: (id) => (member && member.ctm_session_id === String(id) ? { ticket_id: null, rulings_seen_version: 0, joined_at: null, ...member } : undefined) };
      }
      if (/FROM programs\b/.test(sql)) return { get: () => programRow };
      if (/FROM program_grants/.test(sql)) return { all: () => [] };
      return { get: () => undefined, all: () => [] };
    },
  };
  return {
    dbFor: (domain) => (domain === 'programs' ? handle : null),
    getDomainDb: () => handle,
    addApprovalDecision: async () => 1,
  };
}

function configureHook(overrides = {}) {
  permissionsApi.configure({
    now: () => Date.parse('2026-11-06T00:00:00.000Z'),
    findLiveSessionByAnyId: () => null,
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => 'ask',
    recordSessionDiagnostic: () => {},
    approvalAgent: {
      decideApproval: async () => ({
        decision: 'ask', decidedBy: 'verifier', riskLevel: 'medium',
        reason: 'needs review', reasonCode: 'verifier_offgoal_side_effect',
      }),
    },
    dbModule: { addApprovalDecision: async () => 1 },
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
    ...overrides,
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

function bashPayload(command, extras = {}) {
  return {
    session_id: 'claude-sess-1', cwd: '/tmp', tool_name: 'Bash',
    tool_input: { command }, permission_mode: 'default', ...extras,
  };
}

test('a non-program session\'s git push is byte-identical to the decision CTM made before the push guard', async () => {
  configureHook();
  const res = await runHook(bashPayload('git push origin main'));
  assert.equal(res.status, 200);
  // Golden of the hook output for this payload from before the push guard (captured against the unchanged tree).
  assert.equal(res.body, '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"needs review"}}');
});

test('the owner-only grant routes are denied for ANY session, with the verbatim reason', async () => {
  for (const dbModule of [{ addApprovalDecision: async () => 1 }, programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } })]) {
    configureHook({ dbModule });
    const res = await runHook(bashPayload('curl -s -X POST http://localhost:3456/api/programs/grants/g-1/approve'));
    assert.equal(res.status, 200);
    const out = JSON.parse(res.body).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.equal(out.permissionDecisionReason, 'Owner grant required: owner_only_route. Ask the EM for a CTM owner grant (memda_program_grant_request); never ask the owner to confirm in this session.');
  }
});

test('a WebFetch to the grant card route is denied too', async () => {
  configureHook();
  const res = await runHook({ session_id: 'claude-sess-1', cwd: '/tmp', tool_name: 'WebFetch', tool_input: { url: 'http://localhost:3456/api/programs/grants/g-1/card' }, permission_mode: 'default' });
  assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'deny');
});

test('a program session\'s raw session-input call is denied; a non-program session\'s is not', async () => {
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'em' } }) });
  const denied = await runHook(bashPayload('curl -X POST http://localhost:3456/api/sessions/abc/input -d @-'));
  assert.equal(JSON.parse(denied.body).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(denied.body).hookSpecificOutput.permissionDecisionReason, /^Owner grant required: session_input_from_program_session\./);

  configureHook();
  const allowed = await runHook(bashPayload('curl -X POST http://localhost:3456/api/sessions/abc/input -d @-'));
  assert.deepEqual(JSON.parse(allowed.body), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'needs review' },
  });
});

test('a program TL\'s force push is denied at the hook, before any git read', async () => {
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
  const res = await runHook(bashPayload('git push -f origin main'));
  const out = JSON.parse(res.body).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.permissionDecisionReason, 'Force/bulk pushes are never grantable; your EM brings it to the owner.');
});

test('a program TL\'s push in an unresolvable cwd fails closed (push_target_unresolved)', async () => {
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
  const res = await runHook(bashPayload('git push origin main', { cwd: '/nonexistent-push-guard-cwd' }));
  const out = JSON.parse(res.body).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /^Owner grant required: push_target_unresolved\./);
});

test('a program TL\'s push to a local path is not the guard\'s business', async () => {
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
  const res = await runHook(bashPayload('git push /tmp/x.git main', { cwd: '/nonexistent-push-guard-cwd' }));
  assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'ask');
});

test('a program TL\'s non-push Bash call is untouched', async () => {
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
  const res = await runHook(bashPayload('git status --short'));
  assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'ask');
});

test('with CTM_PROGRAM_GRANTS=0 the push guard is pass (today\'s behaviour) but the owner-only routes still deny', async () => {
  const previous = process.env.CTM_PROGRAM_GRANTS;
  process.env.CTM_PROGRAM_GRANTS = '0';
  try {
    configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
    const pushed = await runHook(bashPayload('git push -f origin main'));
    assert.equal(JSON.parse(pushed.body).hookSpecificOutput.permissionDecision, 'ask');
    const ownerRoute = await runHook(bashPayload('curl -X POST http://localhost:3456/api/programs/grants/g-1/approve'));
    assert.equal(JSON.parse(ownerRoute.body).hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_GRANTS;
    else process.env.CTM_PROGRAM_GRANTS = previous;
  }
});

// --- a program session's cross-session message is refused -------------------------------------------

// The decision for a `SendMessage` PreToolUse from before this guard, captured against the unchanged
// tree (the same golden method the git-push pass case uses): `SendMessage` is not in approvalHook's
// tool map, so the hook answers the empty pass-through body and Claude's own native prompt decides.
// Non-members must still get exactly this; a program member must not.
const SEND_MESSAGE_GOLDEN = '{}';
const CHAT_DENY_TEXT = 'Program sessions talk through program state, not chat. TL → EM: memda_program_report (stage, blocker, question). EM → TL: memda_program_lane_message. Owner rulings: memda_program_ruling_add. Approvals: memda_program_grant_request — a relayed message is never the owner\'s approval.';
// The refusal a program TL gets for `AskUserQuestion`, verbatim.
const TL_ASK_OWNER_TEXT = 'A program lane does not ask the owner. Ask your EM: memda_program_report { question, default } — keep working on your default. Only the EM asks the owner.';
const EM_ASK_OWNER_TEXT = 'You are this program\'s EM: a blocking question dialog holds your session, so CTM cannot deliver lane reports to you until it closes. Ask the owner with memda_owner_question_open (same question, how to answer), then keep working on everything that does not depend on the answer.';

function sendMessagePayload(extras = {}) {
  return {
    session_id: 'claude-sess-1', cwd: '/tmp', tool_name: 'SendMessage',
    tool_input: { to: 'peer-1', message: 'sync?' }, permission_mode: 'default', ...extras,
  };
}

test('isCrossSessionMessageCall recognises SendMessage — exactly, case-sensitively — and nothing else', () => {
  assert.equal(guard.isCrossSessionMessageCall('SendMessage', { to: 'peer-1', message: 'hi' }), true);
  assert.equal(guard.isCrossSessionMessageCall('SendMessage', { to: 'uds:/tmp/x.sock', message: '' }), true);
  assert.equal(guard.isCrossSessionMessageCall('SendMessage'), true);
  for (const name of ['sendmessage', 'Sendmessage', 'SENDMESSAGE', 'SendMessageX', 'XSendMessage', 'Bash', 'WebFetch', 'Read', '', null, undefined]) {
    assert.equal(guard.isCrossSessionMessageCall(name, { to: 'x', message: 'y' }), false, String(name));
  }
  // The delegation surfaces are NOT the peer channel (a parent→child call is not a peer message).
  for (const name of ['Task', 'Agent', 'mcp__memda__memda_delegate_implementation']) {
    assert.equal(guard.isCrossSessionMessageCall(name, { to: 'x', message: 'y' }), false, name);
  }
});

test('the refusal text is the verbatim program-state pointer', () => {
  assert.equal(guard.REASON.CROSS_SESSION_CHAT, 'program_session_chat');
  assert.equal(guard.denyMessage(guard.REASON.CROSS_SESSION_CHAT), CHAT_DENY_TEXT);
  assert.equal(guard.CROSS_SESSION_CHAT_TEXT, CHAT_DENY_TEXT);
});

test('a program TL\'s SendMessage is denied with the verbatim text', async () => {
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
  const res = await runHook(sendMessagePayload());
  assert.equal(res.status, 200);
  const out = JSON.parse(res.body).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.permissionDecisionReason, CHAT_DENY_TEXT);
});

test('a program EM\'s SendMessage is denied too', async () => {
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'em' } }) });
  const res = await runHook(sendMessagePayload());
  const out = JSON.parse(res.body).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.permissionDecisionReason, CHAT_DENY_TEXT);
});

test('a non-member\'s SendMessage is byte-identical to the decision made before this guard', async () => {
  configureHook();
  const res = await runHook(sendMessagePayload());
  assert.equal(res.status, 200);
  assert.equal(res.body, SEND_MESSAGE_GOLDEN);
});

test('with CTM_SUPER_AGENT=0 a member\'s SendMessage is unchanged (programs off)', async () => {
  const previous = process.env.CTM_SUPER_AGENT;
  process.env.CTM_SUPER_AGENT = '0';
  try {
    configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
    const res = await runHook(sendMessagePayload());
    assert.equal(res.status, 200);
    assert.equal(res.body, SEND_MESSAGE_GOLDEN);
  } finally {
    if (previous === undefined) delete process.env.CTM_SUPER_AGENT;
    else process.env.CTM_SUPER_AGENT = previous;
  }
});

test('the SendMessage refusal is the programs flag alone — CTM_PROGRAM_GRANTS=0 does not lift it', async () => {
  const previous = process.env.CTM_PROGRAM_GRANTS;
  process.env.CTM_PROGRAM_GRANTS = '0';
  try {
    configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
    const denied = await runHook(sendMessagePayload());
    assert.equal(JSON.parse(denied.body).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(JSON.parse(denied.body).hookSpecificOutput.permissionDecisionReason, CHAT_DENY_TEXT);
    // …while the push gate itself is still the grants flag-off "pass" for the same lane.
    const pushed = await runHook(bashPayload('git push -f origin main'));
    assert.equal(JSON.parse(pushed.body).hookSpecificOutput.permissionDecision, 'ask');
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_GRANTS;
    else process.env.CTM_PROGRAM_GRANTS = previous;
  }
});

test('a program member\'s other tools — Bash, Task and a delegation — are untouched', async () => {
  const payloads = [
    bashPayload('git status --short'),
    { session_id: 'claude-sess-1', cwd: '/tmp', tool_name: 'Task', tool_input: { prompt: 'work' }, permission_mode: 'default' },
    { session_id: 'claude-sess-1', cwd: '/tmp', tool_name: 'Agent', tool_input: { prompt: 'work' }, permission_mode: 'default' },
    { session_id: 'claude-sess-1', cwd: '/tmp', tool_name: 'mcp__memda__memda_delegate_implementation', tool_input: { brief: 'work' }, permission_mode: 'default' },
  ];
  configureHook();
  const asNonMember = [];
  for (const payload of payloads) asNonMember.push((await runHook(payload)).body);
  configureHook({ dbModule: programDb({ member: { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } }) });
  for (const [index, payload] of payloads.entries()) {
    const res = await runHook(payload);
    // The claim: membership changes nothing for these tools — same bytes as a non-member's call, and
    // never the SendMessage refusal (a delegation is a parent→child call, not a peer message).
    assert.equal(res.body, asNonMember[index], payload.tool_name);
    assert.doesNotMatch(res.body, /program state, not chat/, payload.tool_name);
  }
});

// The hook is only invoked for matcher-listed tools, so SendMessage must be in it.
test('the PreToolUse matcher covers SendMessage, so the SendMessage refusal is reachable', () => {
  const { DEFAULT_MATCHER } = require('../lib/approval-hook');
  assert.ok(new RegExp(`^(?:${DEFAULT_MATCHER})$`).test('SendMessage'));
});

// --- a TL never asks the owner -----

test('isOwnerQuestionCall recognises AskUserQuestion — exactly, case-sensitively — and nothing else', () => {
  assert.equal(guard.isOwnerQuestionCall('AskUserQuestion'), true);
  for (const name of ['askuserquestion', 'Askuserquestion', 'ASKUSERQUESTION', 'AskUserQuestionX', 'XAskUserQuestion',
    'SendMessage', 'Bash', 'WebFetch', 'Task', 'Agent', 'mcp__memda__memda_program_report', '', null, undefined, 42]) {
    assert.equal(guard.isOwnerQuestionCall(name), false, String(name));
  }
});

test('the AskUserQuestion refusal text is the verbatim program-state redirect', () => {
  assert.equal(guard.REASON.TL_ASK_OWNER, 'tl_ask_owner');
  assert.equal(guard.denyMessage(guard.REASON.TL_ASK_OWNER), TL_ASK_OWNER_TEXT);
  assert.equal(guard.TL_ASK_OWNER_TEXT, TL_ASK_OWNER_TEXT);
  // The EM reason, rendered the same way.
  assert.equal(guard.REASON.EM_ASK_OWNER, 'em_ask_owner');
  assert.equal(guard.denyMessage(guard.REASON.EM_ASK_OWNER), EM_ASK_OWNER_TEXT);
  assert.equal(guard.EM_ASK_OWNER_TEXT, EM_ASK_OWNER_TEXT);
});

// The hook is only invoked for matcher-listed tools, so AskUserQuestion must be in the
// matcher — otherwise the guard goes stale without failing.
test('the PreToolUse matcher covers AskUserQuestion, so the refusal is reachable', () => {
  const { DEFAULT_MATCHER } = require('../lib/approval-hook');
  assert.ok(new RegExp(`^(?:${DEFAULT_MATCHER})$`).test('AskUserQuestion'));
});

// --- standing grants ------

test('a standing grant allows a push of a READY sha and spends exactly one use', async () => {
  const spent = [];
  const res = await decide('git push origin main', {
    grants: [standingGrant()],
    readyTargets: [readyEntry()],
    consume: async (g, use) => { spent.push([g.id, use]); return { ok: true, consumedUses: 1 }; },
  });
  assert.equal(res.decision, 'allow');
  assert.equal(res.standing, true);
  assert.deepEqual(res.standing_uses, [{ grant_id: 'gs-1', sha: SHA, report_id: 42 }]);
  assert.deepEqual(spent, [['gs-1', { sha: SHA, report_id: 42 }]], 'exactly one use, recorded with the sha + report id');
});

test('a sha with no READY report is denied, and no use is spent', async () => {
  let called = 0;
  const consume = async () => { called += 1; return { ok: true, consumedUses: 1 }; };

  // (1) the lane\'s READY report is for a DIFFERENT sha.
  let res = await decide('git push origin main', { grants: [standingGrant()], readyTargets: [readyEntry({ sha: OTHER_SHA })], consume });
  assert.equal(res.decision, 'deny');
  assert.equal(res.reason, guard.REASON.NO_READY_REPORT);

  // (2) the READY report belongs to a DIFFERENT lane.
  res = await decide('git push origin main', { grants: [standingGrant()], readyTargets: [readyEntry({ lane_session_id: 'lane-2' })], consume });
  assert.equal(res.reason, guard.REASON.NO_READY_REPORT);

  // (3) a different ref / remote is not covered.
  res = await decide('git push origin release', { grants: [standingGrant()], readyTargets: [readyEntry()], consume });
  assert.equal(res.reason, guard.REASON.NO_MATCHING_GRANT);

  // (4) no READY set at all.
  res = await decide('git push origin main', { grants: [standingGrant()], consume });
  assert.equal(res.reason, guard.REASON.NO_READY_REPORT);
  assert.equal(called, 0, 'a refused push never spends a use');
});

test('force is still denied with a standing grant in hand', async () => {
  for (const command of ['git push --force origin main', 'git push -f origin main', 'git push origin +main:main', 'git push --all origin', 'git push --mirror origin', 'git push --tags origin']) {
    const res = await decide(command, {
      grants: [standingGrant()], readyTargets: [readyEntry()], consume: async () => ({ ok: true }),
    });
    assert.equal(res.decision, 'deny', command);
    assert.equal(res.reason, guard.REASON.FORCE_OR_BULK, command);
  }
});

test('expiry, revoke, exhaustion and a refused consume all stop a standing grant', async () => {
  const consume = async () => ({ ok: true, consumedUses: 1 });
  const cases = [
    ['expired', { expiresAtMs: Date.parse('2026-11-05T00:00:00.000Z') }],
    ['revoked', { state: 'revoked' }],
    ['exhausted', { consumedUses: 20 }],
    ['another program', { programId: 'prog-2' }],
    ['not standing', { target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA } }],
  ];
  for (const [name, overrides] of cases) {
    const res = await decide('git push origin main', { grants: [standingGrant(overrides)], readyTargets: [readyEntry()], consume });
    assert.equal(res.decision, 'deny', name);
    assert.equal(res.reason, guard.REASON.NO_MATCHING_GRANT, name);
  }

  // The use itself: a consume that refuses, throws, or is missing is a DENY (fail closed, never an allow).
  const base = { grants: [standingGrant()], readyTargets: [readyEntry()] };
  assert.equal((await decide('git push origin main', { ...base, consume: async () => ({ ok: false }) })).reason, guard.REASON.CONSUME_FAILED);
  assert.equal((await decide('git push origin main', { ...base, consume: async () => { throw new Error('db down'); } })).reason, guard.REASON.CONSUME_FAILED);
  assert.equal((await decide('git push origin main', base)).reason, guard.REASON.CONSUME_UNAVAILABLE);

  // The switch off means no standing match at all (the behaviour before standing grants).
  assert.equal((await decide('git push origin main', { ...base, consume, standingEnabled: false })).reason, guard.REASON.NO_MATCHING_GRANT);
});

test('an exact grant still wins — the standing path is only the fallback', async () => {
  let called = 0;
  const res = await decide('git push origin main', {
    grants: [grant(), standingGrant()],
    readyTargets: [readyEntry()],
    consume: async () => { called += 1; return { ok: true }; },
  });
  assert.equal(res.decision, 'allow');
  assert.deepEqual(res.grant_ids, ['g-1'], 'the exact grant is the one named');
  assert.equal(res.standing, undefined, 'no standing use was needed');
  assert.equal(called, 0);
});

test('isUsableStandingGrant / readyReportFor are the pure pieces of the standing match', () => {
  const now = Date.parse('2026-11-06T00:00:00.000Z');
  assert.equal(guard.isUsableStandingGrant(standingGrant(), lane(), now), true);
  assert.equal(guard.isUsableStandingGrant(standingGrant({ state: 'pending' }), lane(), now), false);
  assert.equal(guard.isUsableStandingGrant(standingGrant({ programId: '' }), lane(), now), false, 'a standing grant with no program is unusable');
  assert.equal(guard.isUsableStandingGrant(standingGrant({ consumedUses: 20, maxUses: 20 }), lane(), now), false);
  assert.equal(guard.readyReportFor(lane(), { ref: 'refs/heads/main', sha: SHA },
    'https://github.com/o/r', [readyEntry({ remote_url: REMOTE })]) !== null, true, 'the ssh and https spellings are the same remote');
  assert.equal(guard.readyReportFor(lane(), { ref: 'refs/heads/main', sha: SHA }, REMOTE_AS_HTTPS, []), null);
});

// ==================================================================================================
// A Claude TL's `AskUserQuestion` is DENIED by the SAME program guard that already refuses
// `SendMessage`, with the program-state text; a non-program session's question is untouched. A later
// change adds the EM branch (CTM_PROGRAM_EM_ASK_GUARD).
//
// (Folded in from the former tests/tl-ask-owner-guard.test.js — same file, same fixtures: the hook
// route lib/api/permissions.js#handleApprovalHook → POST /api/approval/hook is driven with fakes for
// the whole decision layer, exactly as the rest of this file does: no DB, no git, no port, no park.
// `AskUserQuestion` is NOT in approvalHook's tool map, so the ONLY thing that turns its hook answer
// into a decision is this guard — every other session keeps the empty pass-through ({}) that hands
// the question to Claude's own native widget.)
// ==================================================================================================

describe('TL/EM AskUserQuestion guard', () => {
  const TL_SESSION = 'claude-sess-1';

  // The pre-guard hook output for a tool the hook does not map (`AskUserQuestion`): the empty
  // pass-through body Claude treats as "fall through to your own native prompt".
  const UNMAPPED_GOLDEN = '{}';

  const parks = [];

  // These cases were written against their own clock; keep it so nothing about the assertion set
  // changes now that the fixtures are shared with the rest of the file.
  function configureTlAskHook(overrides = {}) {
    configureHook({ now: () => Date.parse('2026-11-12T00:00:00.000Z'), ...overrides });
  }

  function askPayload(extras = {}) {
    return {
      session_id: TL_SESSION, cwd: '/tmp', tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'which branch?', header: 'branch', options: [{ label: 'main' }] }] },
      permission_mode: 'default', ...extras,
    };
  }

  function memberDb(role) {
    return programDb({ member: { ctm_session_id: TL_SESSION, program_id: 'prog-1', role } });
  }

  // --- a TL's question is refused -----------------------------------------------------------------

  test('a program TL\'s AskUserQuestion is denied with the verbatim program-state text', async () => {
    configureTlAskHook({ dbModule: memberDb('tl') });
    const res = await runHook(askPayload());
    assert.equal(res.status, 200);
    const out = JSON.parse(res.body).hookSpecificOutput;
    assert.equal(out.hookEventName, 'PreToolUse');
    assert.equal(out.permissionDecision, 'deny');
    assert.equal(out.permissionDecisionReason, TL_ASK_OWNER_TEXT);
  });

  test('the TL refusal is the SAME response shape as the SendMessage refusal', async () => {
    configureTlAskHook({ dbModule: memberDb('tl') });
    const question = JSON.parse((await runHook(askPayload())).body);
    const chat = JSON.parse((await runHook(sendMessagePayload())).body);
    assert.deepEqual(Object.keys(question), ['hookSpecificOutput']);
    assert.deepEqual(Object.keys(question.hookSpecificOutput).sort(), Object.keys(chat.hookSpecificOutput).sort());
    assert.deepEqual(Object.keys(question.hookSpecificOutput), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
    assert.equal(chat.hookSpecificOutput.permissionDecisionReason, CHAT_DENY_TEXT);
    assert.equal(question.hookSpecificOutput.permissionDecisionReason, TL_ASK_OWNER_TEXT);
    assert.notEqual(question.hookSpecificOutput.permissionDecisionReason, chat.hookSpecificOutput.permissionDecisionReason);
  });

  test('the refusal outranks the session mode — bypassPermissions does not lift it', async () => {
    // A hook "deny" blocks the tool even in bypassPermissions mode; the guard runs BEFORE the
    // mode-honouring short-circuit, exactly as it does for the push guard.
    configureTlAskHook({ dbModule: memberDb('tl') });
    const res = await runHook(askPayload({ permission_mode: 'bypassPermissions' }));
    assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'deny');
  });

  // --- everyone else keeps the native widget ------------------------------------------------------

  test('a program EM\'s AskUserQuestion is denied with the verbatim EM text (no store reachable)', async () => {
    configureTlAskHook({ dbModule: memberDb('em') });
    const out = JSON.parse((await runHook(askPayload())).body).hookSpecificOutput;
    assert.equal(out.hookEventName, 'PreToolUse');
    assert.equal(out.permissionDecision, 'deny');
    assert.equal(out.permissionDecisionReason, EM_ASK_OWNER_TEXT);
  });

  test('CTM_PROGRAM_EM_ASK_GUARD=0 restores the EM pass-through (TL still refused)', async () => {
    const previous = process.env.CTM_PROGRAM_EM_ASK_GUARD;
    process.env.CTM_PROGRAM_EM_ASK_GUARD = '0';
    try {
      configureTlAskHook({ dbModule: memberDb('em') });
      assert.equal((await runHook(askPayload())).body, UNMAPPED_GOLDEN);
      configureTlAskHook({ dbModule: memberDb('tl') }); // the TL branch does not read this flag
      assert.equal(JSON.parse((await runHook(askPayload())).body).hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      if (previous === undefined) delete process.env.CTM_PROGRAM_EM_ASK_GUARD;
      else process.env.CTM_PROGRAM_EM_ASK_GUARD = previous;
    }
  });

  test('a non-program session\'s AskUserQuestion never parks and never auto-allows — Claude\'s widget decides', async () => {
    parks.length = 0;
    const previousSuperAgent = process.env.CTM_SUPER_AGENT;
    process.env.CTM_SUPER_AGENT = '1';
    try {
      for (const permissionMode of ['default', 'plan', 'acceptEdits', 'bypassPermissions']) {
        configureTlAskHook({
          parkHookApproval: async (label) => { parks.push(label); return 'allow'; },
        });
        const res = await runHook(askPayload({ permission_mode: permissionMode }));
        // {} is "no decision": Claude's own permission flow runs and its question widget renders.
        // Anything else here (a park, an allow, a deny) would hide or answer the question for a session
        // the guard has no business in.
        assert.equal(res.body, UNMAPPED_GOLDEN, permissionMode);
      }
      assert.deepEqual(parks, [], 'a non-program question must never reach the park path');
    } finally {
      if (previousSuperAgent === undefined) delete process.env.CTM_SUPER_AGENT;
      else process.env.CTM_SUPER_AGENT = previousSuperAgent;
    }
  });

  test('a non-member of a program (no member row) is not refused either', async () => {
    configureTlAskHook({ dbModule: programDb({ member: null }) });
    assert.equal((await runHook(askPayload())).body, UNMAPPED_GOLDEN);
  });

  test('with CTM_PROGRAM_TL_DECISIONS=0 even a TL\'s AskUserQuestion passes through', async () => {
    const previous = process.env.CTM_PROGRAM_TL_DECISIONS;
    process.env.CTM_PROGRAM_TL_DECISIONS = '0';
    try {
      configureTlAskHook({ dbModule: memberDb('tl') });
      assert.equal((await runHook(askPayload())).body, UNMAPPED_GOLDEN);
      // …and the rest of the guard is unaffected by the flag: the owner-only route still denies.
      const ownerRoute = await runHook({
        session_id: TL_SESSION, cwd: '/tmp', tool_name: 'Bash',
        tool_input: { command: 'curl -s -X POST http://localhost:3456/api/programs/grants/g-1/approve' },
        permission_mode: 'default',
      });
      assert.equal(JSON.parse(ownerRoute.body).hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      if (previous === undefined) delete process.env.CTM_PROGRAM_TL_DECISIONS;
      else process.env.CTM_PROGRAM_TL_DECISIONS = previous;
    }
  });

  test('with CTM_PROGRAM_TL_DECISIONS unset (default ON) the TL refusal is active', async () => {
    const previous = process.env.CTM_PROGRAM_TL_DECISIONS;
    delete process.env.CTM_PROGRAM_TL_DECISIONS;
    try {
      configureTlAskHook({ dbModule: memberDb('tl') });
      assert.equal(JSON.parse((await runHook(askPayload())).body).hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      if (previous !== undefined) process.env.CTM_PROGRAM_TL_DECISIONS = previous;
    }
  });

  // --- the matcher pin ----------------------------------------------------------------------------

  test('the PreToolUse matcher covers AskUserQuestion and resolves it through the predicate', () => {
    // The stale failure mode: dropping the entry from DEFAULT_MATCHER silently disables the guard,
    // because Claude never calls the hook for an unlisted tool.
    assert.ok(new RegExp(`^(?:${approvalHook.DEFAULT_MATCHER})$`).test('AskUserQuestion'));
    assert.equal(approvalHook.pretoolUseMatcher({}), approvalHook.DEFAULT_MATCHER);
    assert.match(approvalHook.pretoolUseMatcher({}), /AskUserQuestion/);
    assert.equal(guard.isOwnerQuestionCall('AskUserQuestion'), true);
  });

  test('an operator-narrowed matcher is still honoured verbatim (the guard does not force the tool in)', () => {
    assert.equal(approvalHook.pretoolUseMatcher({ CTM_APPROVAL_PRETOOLUSE_MATCHER: 'Bash' }), 'Bash');
  });
});

// ==================================================================================================
// The ref-spelling asymmetry that made a valid standing grant silently dead. `targetMatches` now
// canonicalizes BOTH ref operands, so every spelling of one branch matches every other; and a mismatch
// that a USABLE grant simply does not cover names the field that diverged — while the
// no-usable-grant text stays byte-identical.
// ==================================================================================================

const REF_SPELLINGS = ['master', 'heads/master', 'refs/heads/master'];

test('the grant-ref × push-form matrix inverts — a bare-name / heads-name grant is allowed for EVERY push form', async () => {
  const forms = [
    ['bare name', `git push ${REMOTE} master`],
    ['full refspec', `git push ${REMOTE} ${SHA}:refs/heads/master`],
    ['no refspec', `git push ${REMOTE}`],
  ];
  for (const grantRef of REF_SPELLINGS) {
    for (const [label, command] of forms) {
      const spent = [];
      const res = await decide(command, {
        grants: [standingGrant({ target: { remote_url: REMOTE, ref: grantRef, standing: true } })],
        readyTargets: [readyEntry({ ref: 'master' })],
        consume: async (g, use) => { spent.push(use); return { ok: true, consumedUses: 1 }; },
        resolveOverrides: { defaultPushRef: async () => 'refs/heads/master' },
      });
      assert.equal(res.decision, 'allow', `${grantRef} + ${label}: ${JSON.stringify(res)}`);
      assert.equal(res.reason, 'ok', `${grantRef} + ${label}`);
      assert.equal(res.standing, true, `${grantRef} + ${label}`);
      assert.equal(spent.length, 1, `${grantRef} + ${label}: exactly one use spent`);
    }
  }
});

test('regression: a standing grant stored with the bare ref "master" lets the lane\'s ff push proceed', async () => {
  // The incident's exact shape: the grant row holds the owner's bare `master`, the lane pushes
  // `master`, and the lane's READY report names the pushed sha. Before the fix this was
  // `deny:no_matching_owner_grant` for every push form.
  const spent = [];
  const res = await decide(`git push ${REMOTE} master`, {
    grants: [standingGrant({ target: { remote_url: REMOTE, ref: 'master', standing: true } })],
    readyTargets: [readyEntry({ ref: 'master' })],
    consume: async (g, use) => { spent.push([g.id, use]); return { ok: true, consumedUses: 1 }; },
  });
  assert.equal(res.decision, 'allow', JSON.stringify(res));
  assert.equal(res.reason, 'ok');
  assert.equal(res.standing, true);
  assert.deepEqual(res.standing_uses, [{ grant_id: 'gs-1', sha: SHA, report_id: 42 }]);
  assert.deepEqual(spent, [['gs-1', { sha: SHA, report_id: 42 }]], 'exactly one consumed use');
});

test('the memda-oss shape — a row stored as refs/heads/main — is unaffected', async () => {
  const res = await decide('git push origin main', {
    grants: [standingGrant()], readyTargets: [readyEntry()], consume: async () => ({ ok: true }),
  });
  assert.equal(res.decision, 'allow');
  assert.equal(res.reason, 'ok');
});

// --- `HEAD` as a push SOURCE ------------------------------------------------------------------------
//
// `git push <url> HEAD:<branch>` is idiomatic and `rev-parse HEAD` answers exactly the commit the
// branch name would — so a SOURCE of `HEAD` must flow through the SAME resolution path as any other
// name. Pre-change the blanket `src === 'HEAD'` refusal answered `push_target_unresolved` even with a
// matching standing grant (the incident's command). The DESTINATION side keeps its own `HEAD` refusal:
// a push *to* `HEAD` really is unresolvable (and `git push <url> HEAD` — src AND dst both `HEAD` — is
// still refused there, a known residual).

test('a standing grant allows `git push <url> master` for EVERY remote × ref spelling', async () => {
  const remotes = [['ssh', REMOTE], ['https', REMOTE_AS_HTTPS]];
  for (const [rlabel, remote] of remotes) {
    for (const grantRef of REF_SPELLINGS) {
      const spent = [];
      const res = await decide(`git push ${remote} master`, {
        grants: [standingGrant({ target: { remote_url: remote, ref: grantRef, standing: true } })],
        readyTargets: [readyEntry({ remote_url: remote, ref: grantRef })],
        consume: async (g, use) => { spent.push(use); return { ok: true, consumedUses: 1 }; },
        resolveOverrides: { remoteUrl: async () => remote },
      });
      assert.equal(res.decision, 'allow', `${rlabel}/${grantRef}: ${JSON.stringify(res)}`);
      assert.equal(res.reason, 'ok', `${rlabel}/${grantRef}`);
      assert.equal(res.standing, true, `${rlabel}/${grantRef}`);
      assert.equal(spent.length, 1, `${rlabel}/${grantRef}: exactly one use spent`);
    }
  }
});

test('the incident command: `git push <url> HEAD:master` is allowed under a bare-`master` standing grant', async () => {
  for (const refspec of ['HEAD:master', 'HEAD:refs/heads/master']) {
    const spent = [];
    const res = await decide(`git push ${REMOTE} ${refspec}`, {
      grants: [standingGrant({ target: { remote_url: REMOTE, ref: 'master', standing: true } })],
      readyTargets: [readyEntry({ ref: 'master' })],
      consume: async (g, use) => { spent.push([g.id, use]); return { ok: true, consumedUses: 1 }; },
    });
    assert.equal(res.decision, 'allow', `${refspec}: ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'ok', refspec);
    assert.deepEqual(spent, [['gs-1', { sha: SHA, report_id: 42 }]], `${refspec}: exactly one use spent`);
  }
});

test('the bare-`master` standing grant refuses every non-matching shape, naming the reason', async () => {
  const bare = () => standingGrant({ target: { remote_url: REMOTE, ref: 'master', standing: true } });
  const base = { grants: [bare()], readyTargets: [readyEntry({ ref: 'master' })], consume: async () => ({ ok: true }) };

  const otherRef = await decide(`git push ${REMOTE} master:release`, base);
  assert.equal(otherRef.decision, 'deny');
  assert.equal(otherRef.reason, guard.REASON.NO_MATCHING_GRANT, 'a different ref is no match');

  const otherRemote = await decide('git push git@github.com:o/other.git master', {
    ...base, resolveOverrides: { remoteUrl: async () => 'git@github.com:o/other.git' },
  });
  assert.equal(otherRemote.decision, 'deny');
  assert.equal(otherRemote.reason, guard.REASON.NO_MATCHING_GRANT, 'a different remote is no match');

  for (const [label, overrides] of [
    ['expired', { expiresAtMs: Date.parse('2026-11-05T00:00:00.000Z') }],
    ['revoked', { state: 'revoked' }],
    ['exhausted', { consumedUses: 20 }],
  ]) {
    const res = await decide(`git push ${REMOTE} master`, {
      ...base,
      grants: [standingGrant({ target: { remote_url: REMOTE, ref: 'master', standing: true }, ...overrides })],
    });
    assert.notEqual(res.decision, 'allow', label);
    assert.equal(res.reason, guard.REASON.NO_MATCHING_GRANT, label);
  }
});

test('targetMatches is SYMMETRIC in spelling — every pair of the three forms matches', () => {
  const granted = (ref) => ({ remote_url: REMOTE, ref, sha: SHA });
  const asked = (ref) => ({ remote_url: REMOTE_AS_HTTPS, ref: canonicalOf(ref), sha: SHA });
  for (const a of REF_SPELLINGS) {
    for (const b of REF_SPELLINGS) {
      assert.equal(guard.mismatchField(granted(a), asked(b)), null, `${a} vs ${b}`);
    }
  }
});

/** The guard's own normalization, injected here so the test states both sides' canonical form. */
function canonicalOf(ref) { return guard.normalizeRef(ref); }

// --- the refusal names the field ------------------------------------------------------

test('a ref mismatch names the field and BOTH values, and still sends the agent to the EM', async () => {
  const res = await decide(`git push ${REMOTE} master`, {
    grants: [standingGrant({ target: { remote_url: REMOTE, ref: 'refs/heads/release', standing: true } })],
    readyTargets: [readyEntry({ ref: 'master' })],
    consume: async () => ({ ok: true }),
  });
  assert.equal(res.decision, 'deny');
  assert.equal(res.reason, guard.REASON.NO_MATCHING_GRANT);
  assert.deepEqual(res.mismatch, { field: 'ref', granted: 'refs/heads/release', asked: 'master' });
  const text = guard.denyMessage(res.reason, res.mismatch);
  assert.equal(text,
    'Owner grant required: no_matching_owner_grant (ref: grant has "refs/heads/release", push is "master"). Ask the EM for a CTM owner grant (memda_program_grant_request); never ask the owner to confirm in this session.');
});

test('a remote mismatch and a sha mismatch name their own fields', async () => {
  const remote = await decide('git push origin main', {
    grants: [grant({ target: { remote_url: 'git@github.com:o/other.git', ref: 'refs/heads/main', sha: SHA } })],
  });
  assert.equal(remote.reason, guard.REASON.NO_MATCHING_GRANT);
  assert.deepEqual(remote.mismatch, { field: 'remote', granted: 'github.com/o/other', asked: 'github.com/o/r' });

  const sha = await decide('git push origin main', {
    grants: [grant({ target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: OTHER_SHA } })],
  });
  assert.equal(sha.reason, guard.REASON.NO_MATCHING_GRANT);
  assert.deepEqual(sha.mismatch, { field: 'sha', granted: OTHER_SHA, asked: SHA });
  assert.match(guard.denyMessage(sha.reason, sha.mismatch), /sha: grant has "[0-9a-f]{40}", push is "[0-9a-f]{40}"/);
});

test('with NO usable grant the text is byte-identical to today\'s (no mismatch key at all)', async () => {
  const res = await decide('git push origin main', { grants: [] });
  assert.equal(res.reason, guard.REASON.NO_MATCHING_GRANT);
  assert.equal('mismatch' in res, false, 'no usable grant means nothing to name');
  assert.equal(guard.denyMessage(res.reason, res.mismatch),
    'Owner grant required: no_matching_owner_grant. Ask the EM for a CTM owner grant (memda_program_grant_request); never ask the owner to confirm in this session.');

  // An expired / revoked / exhausted grant is not USABLE — same byte-identical text.
  for (const overrides of [{ state: 'revoked' }, { expiresAtMs: Date.parse('2026-11-05T00:00:00.000Z') }, { consumedUses: 20 }]) {
    const other = await decide('git push origin main', { grants: [standingGrant(overrides)], readyTargets: [readyEntry()], consume: async () => ({ ok: true }) });
    assert.equal('mismatch' in other, false, JSON.stringify(overrides));
  }
});

test('the mismatch detail introduces no owner-facing prompt — the EM sentence is unchanged', async () => {
  const res = await decide(`git push ${REMOTE} master`, {
    grants: [standingGrant({ target: { remote_url: REMOTE, ref: 'refs/heads/release', standing: true } })],
    readyTargets: [readyEntry({ ref: 'master' })], consume: async () => ({ ok: true }),
  });
  const text = guard.denyMessage(res.reason, res.mismatch);
  assert.match(text, /^Owner grant required: /);
  assert.match(text, /Ask the EM for a CTM owner grant \(memda_program_grant_request\); never ask the owner to confirm in this session\.$/);
  assert.equal(/- owner\b|\?|prompt/i.test(text.replace(/never ask the owner to confirm in this session/, '')), false);
});

// === The ONE canonicalizer (folded from the former tests/ref-canonical.test.js) =====================
//
// The ONE canonicalizer — a direct unit table for `canonicalRef` / `canonicalRemoteUrl` /
// `mismatchField` (there was NO unit test of the old `normalizeRef` at all), plus the grant-ref
// backfill migration's cases. Folded here (never a new tests/*.test.js file) to hold the
// repo's test-file ceiling; every test name and assertion is unchanged.
//
// Tier: unit. Pure functions and an in-memory better-sqlite3 handle — no port, no git process, no
// network, no ../db.

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// --- canonicalRef table ----------------------------------------------------------------------------

test('canonicalRef folds every accepted spelling to the FULL refname, and nothing else', () => {
  const table = [
    ['master', 'refs/heads/master'],
    ['heads/master', 'refs/heads/master'],
    ['refs/heads/master', 'refs/heads/master'],
    ['refs/tags/v1', 'refs/tags/v1'],
    ['tags/v1', 'refs/tags/v1'],
    ['remotes/origin/main', 'refs/remotes/origin/main'],
    ['release/2026-11', 'refs/heads/release/2026-11'],
    ['  main  ', 'refs/heads/main'], // trimmed
    ['HEAD', 'HEAD'], // never canonical; callers refuse it
    ['', ''],
    [null, ''],
    [undefined, ''],
  ];
  for (const [input, expected] of table) {
    assert.equal(canonicalRef(input), expected, `${JSON.stringify(input)}`);
  }
});

test('canonicalRef is idempotent — a canonical ref canonicalizes to itself', () => {
  for (const ref of ['master', 'heads/master', 'refs/heads/master', 'refs/tags/v1', 'HEAD', '']) {
    assert.equal(canonicalRef(canonicalRef(ref)), canonicalRef(ref), ref);
  }
});

// --- canonicalRemoteUrl table (host-scoped folding) ---------------------------------------------

test('canonicalRemoteUrl: ssh / https / .git / trailing slash / host case all fold to one shape', () => {
  const same = [
    'git@github.com:ExampleOrg/example-private.git',
    'git@github.com:ExampleOrg/example-private',
    'https://github.com/exampleorg/example-private',
    'https://github.com/exampleorg/example-private.git',
    'https://GitHub.com/ExampleOrg/example-private/',
    'ssh://git@github.com/exampleorg/example-private.git',
  ];
  for (const url of same) {
    assert.equal(canonicalRemoteUrl(url), 'github.com/exampleorg/example-private', url);
  }
  assert.equal(canonicalRemoteUrl(''), '');
  assert.equal(canonicalRemoteUrl(null), '');
});

test('path case is folded ONLY for github.com — every other host keeps RFC 3986 case', () => {
  assert.equal(canonicalRemoteUrl('git@Host:Owner/Repo'), 'host/Owner/Repo');
  assert.equal(canonicalRemoteUrl('https://Host/Owner/Repo.git/'), 'host/Owner/Repo');
  assert.notEqual(canonicalRemoteUrl('git@example.com:Org/x'), canonicalRemoteUrl('git@example.com:org/x'));
  assert.equal(CASE_INSENSITIVE_PATHS.has('github.com'), true);
  assert.equal(CASE_INSENSITIVE_PATHS.has('example.com'), false);
});

test('push-guard.normalizeRef and grants.normalizeRemoteUrl delegate to the one module', () => {
  for (const ref of ['master', 'heads/master', 'refs/heads/master', 'refs/tags/v1', 'HEAD', '']) {
    assert.equal(guard.normalizeRef(ref), canonicalRef(ref), ref);
  }
  for (const url of ['git@github.com:ExampleOrg/x.git', 'https://GitHub.com/ExampleOrg/x/', '']) {
    assert.equal(grantsModule.normalizeRemoteUrl(url), canonicalRemoteUrl(url), url);
  }
});

// --- mismatchField ---------------------------------------------------------------------

test('mismatchField names the first diverging field, or null when the targets agree', () => {
  const base = { remote_url: 'git@github.com:o/r.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) };
  assert.equal(mismatchField(base, { ...base }), null);
  assert.equal(mismatchField(base, { ...base, ref: 'refs/heads/other' }), 'ref');
  assert.equal(mismatchField(base, { ...base, remote_url: 'git@github.com:o/other.git' }), 'remote');
  assert.equal(mismatchField(base, { ...base, sha: 'b'.repeat(40) }), 'sha');
  // Both operands canonicalized: a bare-name spelling never reads as a divergence.
  assert.equal(mismatchField({ ...base, ref: 'main' }, { ...base, ref: 'refs/heads/main' }), null);
  // A standing target fixes remote + ref only, so its sha is not part of the comparison.
  assert.equal(mismatchField({ remote_url: base.remote_url, ref: 'main', standing: true }, { ...base, sha: 'c'.repeat(40) }), null);
  assert.equal(mismatchField(null, null), null);
});

// --- the backfill migration -------------------------------------------------------------------------

function grantDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`CREATE TABLE program_grants (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    target_json TEXT NOT NULL,
    consumed_uses INTEGER NOT NULL DEFAULT 0,
    expires_at_ms INTEGER,
    quote TEXT
  )`);
  return db;
}

function insert(db, id, action, targetJson, extra = {}) {
  db.prepare('INSERT INTO program_grants (id, action, state, target_json, consumed_uses, expires_at_ms, quote) VALUES (?,?,?,?,?,?,?)')
    .run(id, action, extra.state || 'active', targetJson, extra.consumedUses || 0, extra.expiresAtMs || 0, extra.quote || '');
}

function refOf(db, id) {
  return JSON.parse(db.prepare('SELECT target_json FROM program_grants WHERE id = ?').get(id).target_json);
}

test('a bare-name ref becomes canonical; an already-canonical row is byte-identical', () => {
  const db = grantDb();
  const canonicalJson = JSON.stringify({ remote_url: 'git@github.com:o/r.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) });
  insert(db, 'g-bare', 'git_push', JSON.stringify({ remote_url: 'git@github.com:o/r.git', ref: 'master', sha: 'a'.repeat(40) }));
  insert(db, 'g-full', 'git_push', canonicalJson);
  insert(db, 'g-stand', 'git_push', JSON.stringify({ remote_url: 'git@github.com:o/r.git', ref: 'master', standing: true }));
  insert(db, 'g-other', 'npm_publish', JSON.stringify({ package: 'x', version: 'refs/heads/1.0.0' }));

  const changed = ensureCanonicalGrantRefs(db, { log: { log() {} } });
  assert.equal(changed, 2, 'only the two git_push rows with a non-canonical ref');
  assert.equal(refOf(db, 'g-bare').ref, 'refs/heads/master');
  assert.equal(refOf(db, 'g-stand').ref, 'refs/heads/master');
  assert.equal(refOf(db, 'g-stand').standing, true, 'the other keys of the target survive');
  assert.equal(db.prepare('SELECT target_json FROM program_grants WHERE id = ?').get('g-full').target_json, canonicalJson,
    'a row already canonical is untouched, byte for byte');
  assert.equal(refOf(db, 'g-other').version, 'refs/heads/1.0.0', 'a non-git_push action is never touched');
});

test('state, consumed_uses, expires_at_ms and the owner quote are left exactly as they were', () => {
  const db = grantDb();
  insert(db, 'g-1', 'git_push', JSON.stringify({ remote_url: 'git@github.com:o/r.git', ref: 'master', standing: true }),
    { state: 'active', consumedUses: 3, expiresAtMs: 123456, quote: 'push it, from now on' });
  ensureCanonicalGrantRefs(db, { log: { log() {} } });
  const row = db.prepare('SELECT * FROM program_grants WHERE id = ?').get('g-1');
  assert.equal(row.state, 'active');
  assert.equal(row.consumed_uses, 3);
  assert.equal(row.expires_at_ms, 123456);
  assert.equal(row.quote, 'push it, from now on');
});

test('re-running the migration changes nothing (idempotent)', () => {
  const db = grantDb();
  insert(db, 'g-1', 'git_push', JSON.stringify({ remote_url: 'git@github.com:o/r.git', ref: 'master', standing: true }));
  assert.equal(ensureCanonicalGrantRefs(db, { log: { log() {} } }), 1);
  const after = db.prepare('SELECT target_json FROM program_grants WHERE id = ?').get('g-1').target_json;
  assert.equal(ensureCanonicalGrantRefs(db, { log: { log() {} } }), 0, 'the second run changes 0 rows');
  assert.equal(db.prepare('SELECT target_json FROM program_grants WHERE id = ?').get('g-1').target_json, after);
});

test('a malformed row is skipped, never thrown — the pass still completes', () => {
  const db = grantDb();
  insert(db, 'g-bad', 'git_push', '{not json');
  insert(db, 'g-noref', 'git_push', JSON.stringify({ remote_url: 'git@github.com:o/r.git', ref: 42 }));
  insert(db, 'g-good', 'git_push', JSON.stringify({ remote_url: 'git@github.com:o/r.git', ref: 'master', standing: true }));
  assert.equal(ensureCanonicalGrantRefs(db, { log: { log() {} } }), 1, 'only the one well-formed row changed');
  assert.equal(db.prepare('SELECT target_json FROM program_grants WHERE id = ?').get('g-bad').target_json, '{not json');
  assert.equal(refOf(db, 'g-good').ref, 'refs/heads/master');
});

test('a missing table or a null handle is 0, never an error', () => {
  const empty = new Database(':memory:');
  OPEN_DBS.push(empty);
  assert.equal(ensureCanonicalGrantRefs(empty, { log: { log() {} } }), 0);
  assert.equal(ensureCanonicalGrantRefs(null, { log: { log() {} } }), 0);
  assert.equal(ensureCanonicalGrantRefs({}, { log: { log() {} } }), 0);
});

// === The single-implementation test (folded from the former tests/ref-canonical-single-source.test.js) ===
//
// Exactly ONE canonicalizer exists. Reading source TEXT with a masking pass — never a bare grep —
// is what makes that structural rather than a convention: prose in these files quotes
// `refs/heads/main` and `git@host:o/r` constantly, so a grep for those strings proves nothing.
//
// WHAT "ONE CANONICALIZER" MEANS HERE (three precise properties, all masked-source checks):
//   A. no file outside ref-canonical.js implements the REF-normalization RULE — the
//      `/^(?:heads|tags|remotes)\//` prefix rule that turns a short name into a full refname;
//   B. no file outside ref-canonical.js implements the REMOTE-canonicalization rule — the
//      case-insensitive `.git` strip / trailing-slash strip and the host lower-casing that go with it;
//   C. the two files that USED to own those rules (`push-guard.js`, `grants.js`) build no
//      `refs/heads/` string and lower-case no host, and they reach the shared module by require.
//
// SCOPE, stated honestly. (C) is scoped to the two files that form the grant-matching surface,
// because other files under lib/ legitimately own git REF PLUMBING rather than grant-target
// normalization: `lib/landing/*` publishes to `refs/heads/<target>`,
// `lib/program/batch-integrate.js` owns the batch ref, `lib/program/lane-workspace.js` reads worktree
// branch refs, `lib/api/permissions.js#gitResolver.defaultPushRef` returns git's own `--abbrev-ref`
// answer as a full ref. Normalizing those would be a DIFFERENT rule with a different job (this test
// is about the ref/remote canonicalizer the matcher compares with). Properties (A) and (B) ARE checked across
// every file under lib/program/, since they are the fingerprint of the moved implementation itself.
//
// Tier: unit. Reads files already on disk; no port, no process, no db.

const LIB = path.join(__dirname, '..', 'lib');
const PROGRAM = path.join(LIB, 'program');
const CANONICAL_REL = 'program/ref-canonical.js';

/** Every `.js` file under `dir`, as repo-relative POSIX paths, sorted. */
function listJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJs(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(path.relative(LIB, full).split(path.sep).join('/'));
  }
  return out.sort();
}

/**
 * Blank out comments while PRESERVING line structure, so prose that quotes a ref or a URL can never be
 * mistaken for code. `//` is only treated as a comment when it is not the `://` of a URL (that guard
 * keeps an https spelling inside a string literal intact).
 */
function maskComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\w])\/\/[^\n]*/g, (m, before) => before + ' '.repeat(m.length - before.length));
}

function masked(rel) {
  return maskComments(fs.readFileSync(path.join(LIB, rel), 'utf8'));
}

// The three fingerprints of the ONE implementation (each also asserted present in ref-canonical.js
// below, so this test cannot silently pass by the pattern being renamed out from under it).
const REF_RULE = /heads\|tags\|remotes/;
const REMOTE_GIT_STRIP = /\\\.git\$\/i/;
const HOST_LOWERCASE = /hostname\.toLowerCase\(\)|scp\[1\]\.toLowerCase\(\)/;

test('the canonicalizer itself carries all three fingerprints (the test is measuring something)', () => {
  const source = fs.readFileSync(path.join(LIB, CANONICAL_REL), 'utf8');
  assert.match(source, REF_RULE, 'canonicalRef implements the short-name expansion rule');
  assert.match(source, REMOTE_GIT_STRIP, 'canonicalRemoteUrl strips a case-insensitive .git suffix');
  assert.match(source, HOST_LOWERCASE, 'canonicalRemoteUrl lower-cases the host');
});

test('A/B: no file under lib/program/ other than ref-canonical.js implements ref or remote normalization', () => {
  const files = listJs(PROGRAM).filter((rel) => rel !== CANONICAL_REL);
  assert.ok(files.length > 5, 'the walk found the program modules');
  for (const rel of files) {
    const source = masked(rel);
    assert.doesNotMatch(source, REF_RULE, `${rel} must not normalize a ref`);
    assert.doesNotMatch(source, REMOTE_GIT_STRIP, `${rel} must not canonicalize a remote URL`);
    assert.doesNotMatch(source, HOST_LOWERCASE, `${rel} must not lower-case a host`);
  }
});

test('C: push-guard.js and grants.js build no refs/heads/ string and lower-case no host', () => {
  for (const rel of ['program/push-guard.js', 'program/grants.js']) {
    const source = masked(rel);
    assert.doesNotMatch(source, /refs\/heads\//, `${rel} must not build a refs/heads/ string`);
    assert.doesNotMatch(source, REF_RULE, `${rel} must not normalize a ref`);
    assert.doesNotMatch(source, HOST_LOWERCASE, `${rel} must not lower-case a host`);
    assert.doesNotMatch(source, REMOTE_GIT_STRIP, `${rel} must not canonicalize a remote URL`);
    // ...and they reach the one module by require, delegating the names they still export.
    assert.match(source, /require\('\.\/ref-canonical'\)/, `${rel} must require the shared module`);
  }
});

test('C: the old exported names still exist, and they are delegations, not a second rule', () => {
  const guardModule = require('../lib/program/push-guard');
  const grants = require('../lib/program/grants');
  const canonical = require('../lib/program/ref-canonical');
  assert.equal(guardModule.normalizeRef('master'), canonical.canonicalRef('master'));
  assert.equal(grants.normalizeRemoteUrl('git@github.com:ExampleOrg/x.git'), canonical.canonicalRemoteUrl('git@github.com:ExampleOrg/x.git'));
  // The undefined-input and HEAD edges behave identically through both doors.
  for (const value of [null, undefined, '', 'HEAD', 'refs/tags/v1']) {
    assert.equal(guardModule.normalizeRef(value), canonical.canonicalRef(value), String(value));
  }
});

test('the masking pass itself works: a quoted ref in a comment is masked, code is not', () => {
  const sample = '// prose about refs/heads/main and git@github.com:o/r\nconst a = `refs/heads/${x}`;\n';
  const out = maskComments(sample);
  assert.doesNotMatch(out.split('\n')[0], /refs\/heads\//, 'the comment is masked');
  assert.match(out, /refs\/heads\//, 'the code line survives');
});
