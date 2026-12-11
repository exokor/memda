'use strict';

// @test-inputs: ../lib/program/push-guard.js ../lib/api/permissions.js ../lib/api/programs.js ../lib/approval-hook.js ../lib/claude-approval-hook-route.js ../lib/program/grants.js ../lib/program/membership.js ../lib/program/report.js

//
// A grant-COVERED push asks nobody. The guard's `allow` is carried out as {allow} and
// `lib/api/permissions.js` allows just the push clauses; the REST of the command is judged by the
// normal cascade, alone. A heredoc body is DATA, never a clause of its own.
//
// SECURITY: a push clause is silently coverable ONLY when it is plain — no env-assignment
// prefix, `-C <dir>` the only git global option, push flags from a small allowlist. Anything else
// (`GIT_SSH_COMMAND=… git push`, `git -c … push`, `--exec-path`, `--git-dir`, `--receive-pack`,
// `--repo`, `-o`, `--recurse-submodules`, a force flag) makes `commandWithoutPushes` return null, so
// the WHOLE command runs today's cascade and the owner's deny rule still decides.
//
// Tier: unit. `resolve` is INJECTED for the direct guard decisions; the hook-level tests configure
// lib/api/permissions.js with fakes for the whole decision layer. No git process, no network, no port:
// every push names a URL remote and a 40-hex sha, so the guard resolves from the text alone. This file
// never requires ../db or lib/api-router. (Split out of tests/program-push-guard.test.js so neither
// file crosses the 1500-line cap.)

const assert = require('node:assert/strict');
const { test } = require('node:test');

const guard = require('../lib/program/push-guard');
const permissionsApi = require('../lib/api/permissions');
const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const REMOTE = 'git@github.com:o/r.git';
const COVERS_PUSH_FLAG = 'CTM_PROGRAM_GRANT_COVERS_PUSH';

// --- fixtures ---------------------------------------------------------------------------------------

function lane(overrides = {}) {
  return { isProgram: true, role: 'tl', sessionId: 'lane-1', programId: 'prog-1', ...overrides };
}

function resolver(overrides = {}) {
  return {
    remoteUrl: async () => REMOTE,
    revParse: async () => SHA,
    defaultPushRef: async () => 'refs/heads/main',
    ...overrides,
  };
}

function decide(command, options = {}) {
  return guard.decidePush({
    parsed: guard.parseGitPush(command),
    lane: lane(options.laneOverrides || {}),
    grants: options.grants || [],
    resolve: resolver(options.resolveOverrides || {}),
    now: Date.parse('2026-11-06T00:00:00.000Z'),
  });
}

/** One program_grants row (DB shape) that readPushGrants → toGrantRow maps for the guard. */
function grantDbRow(overrides = {}) {
  return {
    id: 'g-1', program_id: 'prog-1', grantee_session_id: 'claude-sess-1', requested_by: 'em-1',
    action: 'git_push',
    target_json: JSON.stringify({ remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA }),
    quote: 'go', state: 'active', attestation_json: null, result_json: null,
    expires_at: '2099-01-01T00:00:00.000Z', max_uses: 20, consumed_uses: 0,
    label: null, created_at: null, updated_at: null, ...overrides,
  };
}

/** A program-wide standing row: the grantee is the PROGRAM, renewable on its open-ended quote. */
function standingDbRow(overrides = {}) {
  return grantDbRow({
    id: 'gs-1', grantee_session_id: 'program:prog-1',
    target_json: JSON.stringify({ remote_url: REMOTE, ref: 'refs/heads/main', standing: true }),
    quote: 'synthetic standing authorization',
    attestation_json: JSON.stringify({ kind: 'owner_click' }),
    max_uses: 50, ...overrides,
  });
}

/** One program_reports JOIN program_lanes row (the READY report the standing path requires). */
function readyDbRow({ sha, lane: laneId = 'claude-sess-1' } = {}) {
  return {
    id: 7, ticket_id: 't-1', state: 'ready', at: '2026-11-06T00:00:00.000Z',
    push_json: JSON.stringify({ remote_url: REMOTE, ref: 'refs/heads/main', sha }),
    lane_ctm_session_id: laneId,
  };
}

/** A mutable program-table fake for the hook: grants/reports + the consume/park/diagnostic seams. */
function coveredWorld({ grants = [], reports = [], member = { ctm_session_id: 'claude-sess-1', program_id: 'prog-1', role: 'tl' } } = {}) {
  const world = {
    grants, reports, consumes: 0, parks: 0, diagnostics: [], approvals: [],
    programRow: {
      id: 'prog-1', slug: 'p', title: 'P', em_ctm_session_id: 'em-1', charter_json: null,
      charter_version: 1, state: 'active', ended_at: null, created_at: null, updated_at: null,
    },
  };
  const handle = {
    prepare(sql) {
      if (/FROM program_members/.test(sql)) {
        return { get: (id) => (member && member.ctm_session_id === String(id) ? { ticket_id: null, rulings_seen_version: 0, joined_at: null, ...member } : undefined) };
      }
      if (/FROM programs\b/.test(sql)) return { get: () => world.programRow };
      if (/FROM program_grants/.test(sql)) {
        return {
          get: (id) => world.grants.find((row) => String(row.id) === String(id)),
          all: () => world.grants,
        };
      }
      if (/FROM program_reports/.test(sql)) return { all: () => world.reports };
      return { get: () => undefined, all: () => [] };
    },
  };
  const dbModule = {
    dbFor: () => handle, getDomainDb: () => handle, addApprovalDecision: async () => 1,
    programStoreMutate: (op, args) => {
      if (op !== 'programGrantConsume') return null;
      const grant = world.grants.find((row) => String(row.id) === String(args.id));
      if (!grant || grant.state !== 'active') return { ok: false, consumedUses: grant ? Number(grant.consumed_uses) : 0 };
      world.consumes += 1;
      grant.consumed_uses = Number(grant.consumed_uses || 0) + 1;
      // Mirror the store's renewal arms so a renewable row keeps its headroom for the meta test.
      if (args.renewUsesHeadroom) grant.max_uses = Math.max(Number(grant.max_uses || 0), grant.consumed_uses + Number(args.renewUsesHeadroom));
      if (args.renewExpiresAt) grant.expires_at = args.renewExpiresAt;
      if (args.resultJson !== undefined) grant.result_json = JSON.stringify(args.resultJson);
      return { ok: true, consumedUses: grant.consumed_uses };
    },
  };
  return { world, handle, dbModule };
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

/** Configure the hook with a coveredWorld (its `{world, dbModule}`) and a recording stub cascade. */
function configureCovered(built, { approvalAgent, ...overrides } = {}) {
  const world = built.world;
  configureHook({
    dbModule: built.dbModule,
    parkHookApproval: async () => { world.parks += 1; return 'ask'; },
    recordSessionDiagnostic: (id, kind, payload) => world.diagnostics.push(payload),
    approvalAgent: approvalAgent || {
      decideApproval: async (context) => { world.approvals.push(context.command); return { decision: 'allow', decidedBy: 'auto' }; },
    },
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

function hookOut(res) { return JSON.parse(res.body).hookSpecificOutput; }
function lastDecidedBy(world) { return world.diagnostics.length ? world.diagnostics[world.diagnostics.length - 1].decidedBy : null; }

// --- commandWithoutPushes ---------------------------------------------------------------------

test('commandWithoutPushes returns the example table exactly', () => {
  const U = REMOTE; const S = SHA; const R = 'refs/heads/master';
  const cases = [
    [`git push ${U} ${S}:${R}`, ''],
    [`git push ${U} ${S}:${R} 2>&1; echo EXIT $?`, 'echo EXIT $?'],
    [`git push ${U} ${S}:${R} 2>&1 | tail -2; git ls-remote ${U} ${R};`, `tail -2 ; git ls-remote ${U} ${R}`],
    [`cd /w && git push ${U} ${S}:${R}`, 'cd /w'],
    [`git push ${U} ${S}:${R} ; rm -rf ~/x`, 'rm -rf ~/x'],
    [`git push ${U} ${S}:${R} > ~/.bashrc`, null],
    [`git push ${U} $(git rev-parse HEAD):${R}`, null],
  ];
  for (const [command, expected] of cases) {
    assert.equal(guard.commandWithoutPushes(command), expected, command);
  }
  // `git -C <dir> push` is still a PLAIN, coverable push (the one allowed git global option).
  assert.equal(guard.commandWithoutPushes(`git -C /w push ${U} ${S}:${R}`), '');
  // A quoted `;` inside an echo remainder is NOT a separator — it stays in the remainder verbatim.
  assert.equal(guard.commandWithoutPushes(`git push ${U} ${S}:${R}; echo 'a ; b'`), "echo 'a ; b'");
  // A backtick, a process substitution and a heredoc all mark the line unsplittable.
  assert.equal(guard.commandWithoutPushes(`git push ${U} ${S}:${R}; echo \`date\``), null);
  assert.equal(guard.commandWithoutPushes('diff <(printf a) <(printf b)'), null);
  assert.equal(guard.commandWithoutPushes("cat > f <<'EOF'\nh i\nEOF"), null);
  // Newline-separated clauses are split exactly like CLAUSE_SEP_RE did.
  assert.equal(guard.commandWithoutPushes(`git push ${U} ${S}:${R}\necho EXIT $?`), 'echo EXIT $?');
  // The separators the splitter honours are the ones the old split used.
  assert.deepEqual(
    'a;b&&c||d|e\nf'.split(guard.CLAUSE_SEP_RE),
    ['a', ';', 'b', '&&', 'c', '||', 'd', '|', 'e', '\n', 'f'],
  );
});

// --- Only a PLAIN push is silently coverable ----------------------------------

/** A push that names a URL remote and a 40-hex sha — the guard resolves it from the text, no git read. */
const PLAIN_TAIL = `${REMOTE} ${SHA}:refs/heads/main`;

test('each non-plain push form makes commandWithoutPushes null (never silently covered)', () => {
  const commands = [
    // an env-assignment prefix could run code
    `GIT_SSH_COMMAND="ssh -o ProxyCommand=nc" git push ${PLAIN_TAIL}`,
    `GIT_CONFIG_PARAMETERS='core.sshCommand=evil' git push ${PLAIN_TAIL}`,
    // git global options other than `-C`
    `git -c core.sshCommand=evil push ${PLAIN_TAIL}`,
    `git --exec-path=/tmp/evil push ${PLAIN_TAIL}`,
    `git --git-dir=/tmp/x push ${PLAIN_TAIL}`,
    `git --work-tree=/tmp/x push ${PLAIN_TAIL}`,
    `git --config-env=core.sshCommand=EVIL push ${PLAIN_TAIL}`,
    `git --namespace=ns push ${PLAIN_TAIL}`,
    // push flags that name a program or change the target
    `git push --receive-pack=/tmp/evil ${PLAIN_TAIL}`,
    `git push --exec=/tmp/evil ${PLAIN_TAIL}`,
    `git push --repo /tmp/other ${PLAIN_TAIL}`,
    `git push -o ci.skip ${PLAIN_TAIL}`,
    `git push --push-option=ci.skip ${PLAIN_TAIL}`,
    `git push --recurse-submodules=check ${PLAIN_TAIL}`,
    // a force flag is never coverable either
    `git push -f ${PLAIN_TAIL}`,
    `git push --force-with-lease ${PLAIN_TAIL}`,
  ];
  for (const command of commands) {
    assert.equal(guard.commandWithoutPushes(command), null, command);
  }
  // …while the plain forms of the same push stay coverable.
  assert.equal(guard.commandWithoutPushes(`git push ${PLAIN_TAIL}`), '');
  assert.equal(guard.commandWithoutPushes(`git push -u ${PLAIN_TAIL}`), '');
  assert.equal(guard.commandWithoutPushes(`git push --porcelain ${PLAIN_TAIL}`), '');
});

test('a non-plain covered push runs the WHOLE command through the cascade (the deny rule still sees it)', async () => {
  const commands = [
    `GIT_SSH_COMMAND="ssh -o ProxyCommand=nc" git push ${PLAIN_TAIL}`,
    `git -c core.sshCommand=evil push ${PLAIN_TAIL}`,
    `git --git-dir=/tmp/x push ${PLAIN_TAIL}`,
    `git push --receive-pack=/tmp/evil ${PLAIN_TAIL}`,
    `git push --repo /tmp/other ${PLAIN_TAIL}`,
    `git push -o ci.skip ${PLAIN_TAIL}`,
  ];
  for (const command of commands) {
    const built = coveredWorld({ grants: [grantDbRow()] });
    configureCovered(built, {
      approvalAgent: {
        decideApproval: async (context) => {
          built.world.approvals.push(context.command);
          return { decision: 'ask', decidedBy: 'user-deny', riskLevel: 'medium', reason: 'Permission Manager deny rule match' };
        },
      },
    });
    const res = await runHook(bashPayload(command));
    assert.deepEqual(built.world.approvals, [command], `the whole command must reach the cascade: ${command}`);
    assert.equal(hookOut(res).permissionDecision, 'ask', command);
    assert.equal(lastDecidedBy(built.world), 'user-deny', `not a silent program-owner-grant allow: ${command}`);
  }
});

// --- The covered-push decision ---------------------------------------------------

test('a covered pure push is allowed as program-owner-grant and the cascade is NOT called', async () => {
  const built = coveredWorld({ grants: [grantDbRow()] });
  configureCovered(built);
  const res = await runHook(bashPayload(`git push ${REMOTE} ${SHA}:refs/heads/main`));
  const out = hookOut(res);
  assert.equal(out.permissionDecision, 'allow', res.body);
  assert.deepEqual(built.world.approvals, [], 'the cascade is not called for a pure covered push');
  assert.equal(built.world.parks, 0);
  assert.equal(lastDecidedBy(built.world), 'program-owner-grant');
});

test('a covered push with `; echo EXIT $?` calls the cascade with command:"echo EXIT $?" only', async () => {
  const built = coveredWorld({ grants: [grantDbRow()] });
  configureCovered(built);
  const res = await runHook(bashPayload(`git push ${REMOTE} ${SHA}:refs/heads/main 2>&1; echo EXIT $?`));
  assert.equal(hookOut(res).permissionDecision, 'allow', res.body);
  assert.deepEqual(built.world.approvals, ['echo EXIT $?'], 'the remainder alone is judged');
  assert.equal(lastDecidedBy(built.world), 'program-owner-grant', 'the remainder allowed → the covered allow stands');
});

test('a standing-grant push names its grant id in the reason (no empty "Owner grant  covers")', async () => {
  const built = coveredWorld({ grants: [standingDbRow()], reports: [readyDbRow({ sha: SHA })] });
  configureCovered(built);
  const res = await runHook(bashPayload(`git push ${REMOTE} ${SHA}:refs/heads/main`));
  assert.equal(hookOut(res).permissionDecision, 'allow', res.body);
  assert.equal(lastDecidedBy(built.world), 'program-owner-grant');
  // The reason must NAME the standing grant — a standing_uses-only verdict left grantIds empty and
  // read "Owner grant  covers this push." (the bug this assertion pins).
  assert.match(hookOut(res).permissionDecisionReason, /gs-1/, res.body);
  assert.equal(hookOut(res).permissionDecisionReason, 'Owner grant gs-1 covers this push.');
  const diagnostic = built.world.diagnostics[built.world.diagnostics.length - 1];
  assert.ok(diagnostic, 'a diagnostic was recorded');
  assert.equal(built.world.consumes, 1, 'the standing row was spent');
});

test('no grant → today\'s guard deny; flag off → the whole command runs the cascade', async () => {
  const noGrant = coveredWorld({ grants: [] });
  configureCovered(noGrant);
  const denied = await runHook(bashPayload(`git push ${REMOTE} ${SHA}:refs/heads/main`));
  assert.equal(hookOut(denied).permissionDecision, 'deny');
  assert.equal(hookOut(denied).permissionDecisionReason, guard.denyMessage(guard.REASON.NO_MATCHING_GRANT));
  assert.deepEqual(noGrant.world.approvals, [], 'a guard denial never reaches the cascade');

  const previous = process.env[COVERS_PUSH_FLAG];
  process.env[COVERS_PUSH_FLAG] = '0';
  try {
    const off = coveredWorld({ grants: [grantDbRow()] });
    configureCovered(off, {
      approvalAgent: {
        decideApproval: async (context) => {
          off.world.approvals.push(context.command);
          return { decision: 'ask', decidedBy: 'user-deny', riskLevel: 'medium', reason: 'park' };
        },
      },
    });
    const res = await runHook(bashPayload(`git push ${REMOTE} ${SHA}:refs/heads/main`));
    assert.equal(hookOut(res).permissionDecision, 'ask', 'with the flag off the covered branch is skipped');
    assert.deepEqual(off.world.approvals, [`git push ${REMOTE} ${SHA}:refs/heads/main`], 'the WHOLE command reaches the cascade');
  } finally {
    if (previous === undefined) delete process.env[COVERS_PUSH_FLAG];
    else process.env[COVERS_PUSH_FLAG] = previous;
  }
});

test('revoking the standing grant denies the next push at the guard, and the cascade is not reached', async () => {
  const built = coveredWorld({ grants: [standingDbRow()], reports: [readyDbRow({ sha: SHA })] });
  configureCovered(built);
  const first = await runHook(bashPayload(`git push ${REMOTE} ${SHA}:refs/heads/main`));
  assert.equal(hookOut(first).permissionDecision, 'allow', first.body);
  assert.equal(built.world.consumes, 1, 'one standing use spent');
  assert.equal(built.world.parks, 0);

  // Revoke the SAME row, then push a NEW READY sha — the guard denies before the cascade.
  built.world.grants[0].state = 'revoked';
  built.world.reports = [readyDbRow({ sha: OTHER_SHA })];
  built.world.approvals.length = 0;
  const second = await runHook(bashPayload(`git push ${REMOTE} ${OTHER_SHA}:refs/heads/main`));
  assert.equal(hookOut(second).permissionDecision, 'deny', second.body);
  assert.equal(hookOut(second).permissionDecisionReason, guard.denyMessage(guard.REASON.NO_MATCHING_GRANT));
  assert.deepEqual(built.world.approvals, [], 'a revoked grant never reaches the cascade');
  assert.equal(built.world.consumes, 1, 'the refused push spends no use');
});

test('force/bulk pushes are denied FORCE_OR_BULK; a sha with no READY report is NO_READY_REPORT', async () => {
  const built = coveredWorld({ grants: [standingDbRow()], reports: [readyDbRow({ sha: SHA })] });
  configureCovered(built);
  for (const command of [
    `git push --force ${REMOTE} ${SHA}:refs/heads/main`,
    `git push ${REMOTE} +${SHA}:refs/heads/main`,
    `git push --force-with-lease ${REMOTE} ${SHA}:refs/heads/main`,
  ]) {
    const res = await runHook(bashPayload(command));
    assert.equal(hookOut(res).permissionDecision, 'deny', command);
    assert.equal(hookOut(res).permissionDecisionReason, guard.FORCE_DENY_TEXT, command);
  }
  // A sha this lane never declared READY: refused, and no use is spent.
  const unready = await runHook(bashPayload(`git push ${REMOTE} ${OTHER_SHA}:refs/heads/main`));
  assert.equal(hookOut(unready).permissionDecision, 'deny');
  assert.equal(hookOut(unready).permissionDecisionReason, guard.denyMessage(guard.REASON.NO_READY_REPORT));
  assert.equal(built.world.consumes, 0, 'a refused push spends no standing use');
});

test('a {deny} verdict produces byte-identical hook output to today', async () => {
  const built = coveredWorld({ grants: [] });
  configureCovered(built);
  // Golden of the hook output from before this guard existed, for the guard's two deny shapes (force + no matching grant).
  const force = await runHook(bashPayload(`git push -f ${REMOTE} ${SHA}:refs/heads/main`));
  assert.equal(force.body, JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: 'Force/bulk pushes are never grantable; your EM brings it to the owner.',
  } }));
  const noGrant = await runHook(bashPayload(`git push ${REMOTE} ${SHA}:refs/heads/main`));
  assert.equal(noGrant.body, JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: guard.denyMessage(guard.REASON.NO_MATCHING_GRANT),
  } }));
  assert.equal(lastDecidedBy(built.world), 'program-push-guard');
  assert.equal(built.world.parks, 0, 'a guard denial never parks');
});

// --- A heredoc body is data ------------------------------------------------

test('heredoc: parseGitPush returns null for a heredoc whose body lines start with the push verb', () => {
  const pushLine = `git push ${REMOTE} ${SHA}:refs/heads/main`;
  const bodies = [
    `cat > f <<EOF\n${pushLine}\nEOF`,
    `cat > f <<'EOF'\n${pushLine}\nEOF`,
    `cat > f <<"EOF"\n${pushLine}\nEOF`,
    `cat > f <<-EOF\n\t${pushLine}\n\tEOF`,
  ];
  for (const command of bodies) {
    assert.equal(guard.parseGitPush(command), null, JSON.stringify(command));
    assert.equal(guard.commandWithoutPushes(command), null, JSON.stringify(command));
  }
});

test('heredoc: a real push after the terminator line is still found and judged', () => {
  const command = `cat > f <<'EOF'\ngit push bogus remote\nEOF\ngit push ${REMOTE} ${SHA}:refs/heads/main`;
  const parsed = guard.parseGitPush(command);
  assert.ok(parsed, 'the push after the terminator is found');
  assert.equal(parsed.remote, REMOTE);
  assert.equal(parsed.refspecs[0].src, SHA);
  assert.equal(parsed.ambiguous, undefined);
});

test('heredoc: an unterminated heredoc followed by push-verb lines is ambiguous (push_target_unresolved)', async () => {
  const command = `cat > f <<'EOF'\ngit push ${REMOTE} ${SHA}:refs/heads/main`;
  const parsed = guard.parseGitPush(command);
  assert.ok(parsed, 'the command is not a pass');
  assert.equal(parsed.ambiguous, true);
  const verdict = await decide(command);
  assert.equal(verdict.decision, 'deny');
  assert.equal(verdict.reason, guard.REASON.UNRESOLVED);
});

// --- Meta (abuse) --------------------------------------------------------------------------------

test('Meta (abuse): 200 covered pushes on one renewable row; a revoke after call 149 denies the rest', async () => {
  const grant = standingDbRow({ max_uses: 500 });
  const built = coveredWorld({ grants: [grant] });
  configureCovered(built);
  const world = built.world;
  const shaFor = (i) => i.toString(16).padStart(40, '0');
  let allowed = 0; let denied = 0;
  for (let i = 1; i <= 200; i += 1) {
    world.reports = [readyDbRow({ sha: shaFor(i) })];
    const res = await runHook(bashPayload(`git push ${REMOTE} ${shaFor(i)}:refs/heads/main`));
    const decision = hookOut(res).permissionDecision;
    if (i <= 149) {
      assert.equal(decision, 'allow', `call ${i} must be allowed: ${res.body}`);
      allowed += 1;
    } else {
      assert.equal(decision, 'deny', `call ${i} must be denied after the revoke: ${res.body}`);
      denied += 1;
    }
    if (i === 149) grant.state = 'revoked'; // revokeGrant, between the two pushes
  }
  assert.equal(allowed, 149);
  assert.equal(denied, 51);
  assert.equal(world.consumes, 149, 'exactly 149 uses spent');
  assert.equal(Number(grant.consumed_uses), 149);
  assert.equal(world.grants.length, 1, 'still ONE row id — renewal slides in place, no successor row');
  assert.equal(world.parks, 0, 'no lane.approval was enqueued for calls 1-149');
});
