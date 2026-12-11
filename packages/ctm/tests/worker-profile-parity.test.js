'use strict';

// The read-only
// `review` worker profile is accepted at the door and budgeted as a proxied worker.
// ONE frozen profile list feeds the create normalizer, the resume rules and the trial parser;
// this file pins the list itself, the normalizer door, the trial parser's door, and the two
// budget sentences -- the review one (whose lease renews on report growth) and the
// implementation one.
//
// (worker lifecycle: awake budget): both proxied
// sentences now name host-AWAKE work time and the one bounded final response CTM may request near
// the allowance; both also separate the per-lease awake allowance from the generation's own 24 h
// absolute expiry, which D4 measures from GENERATION MINT and no renewal extends (so it is never
// stated as task elapsed/remaining time, and a reviewer's report-growth renewal does not remove it).
// The versions pinned here were updated in this same change -- the request numbers, the no-charge
// resume and the proxyless turn-cap sentence are unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');

const { WORKER_PROFILES, normalizeWorkerRequest } = require('../lib/create/worker-role-profile');
const { budgetSentence, renderedBriefWithBudget, probeDoorSentence, PROBE_DOOR_TOOL_SENTENCE, PROBE_DOOR_UNAVAILABLE_SENTENCE } = require('../lib/session-create/worker-brief');
const { buildProbeMount } = require('../lib/lane-probe/mount');
const { parseArgs } = require('../bin/worker-trial-lib');

// The proxy sentences for the same values (base 128 requests / 30 minutes, lease 1 of 8, 0 used),
// profile omitted for the implementation one.
const IMPLEMENTATION_SENTENCE = 'Budget: 128 provider requests per lease; this task may use up to 1024 (0 used so far, 128 left at lease 1 of 8). Work time is host-awake time: 30 minutes per lease, so this lease allows 30 minutes of awake work; independently, this generation expires 24 hours after it was minted, and a renewal never extends that absolute expiry. A lease renews in place while you make verifiable progress (file writes), and a resume by your lead never costs one. Near the allowance CTM may ask for one final bounded response; make no new tool calls or edits after it. Write your report before you stop making changes; your lead can resume you.';
const REVIEW_SENTENCE = "Budget: 128 provider requests per lease; each run stops after 30 minutes of host-awake time. Your lease renews only when your report grows: write a report skeleton within your first 15 tool calls, then add each finding as you confirm it. You have no shell on this machine; say what you could not verify. Independently, this generation expires 24 hours after it was minted and nothing extends that absolute expiry. Near the allowance CTM may ask for one final bounded response; make no new tool calls after it. Your lead can resume you.";
const VALUES = { maxProviderRequests: 128, deadlineMs: 1800000 };

test('WORKER_PROFILES is the frozen canonical profile list', () => {
  assert.deepEqual([...WORKER_PROFILES], ['legacy', 'implementation', 'review']);
  assert.equal(Object.isFrozen(WORKER_PROFILES), true, 'the profile list is frozen');
  assert.throws(() => { WORKER_PROFILES.push('research'); }, TypeError);
});

test('every profiled value is accepted by the normalizer and an unknown value is refused', () => {
  for (const profile of WORKER_PROFILES) {
    assert.equal(normalizeWorkerRequest({ workerProfile: profile }).workerProfile, profile, profile);
  }
  assert.throws(
    () => normalizeWorkerRequest({ workerProfile: 'research' }),
    (error) => {
      assert.equal(error.code, 'worker_profile_invalid');
      assert.equal(error.message, 'worker_profile must be legacy, implementation or review');
      return true;
    },
  );
});

// The launch-param builder accepts every canonical profile for BOTH agents, and
// still refuses an unknown profile. The minimal opts mirror what the argv tests pass.
test('resolveWorkerLaunchParams accepts every canonical profile for both agents; an unknown profile throws', () => {
  const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
  const base = {
    alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: 'ctmw_' + '7'.repeat(32), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  };
  for (const workerProfile of WORKER_PROFILES) {
    for (const agent of ['claude', 'codex']) {
      const launch = resolveWorkerLaunchParams({ ...base, agent, workerProfile, claudeVersion: '9.9.9' });
      assert.equal(launch.cmd, agent, `${agent}/${workerProfile}`);
    }
  }
  assert.throws(
    () => resolveWorkerLaunchParams({ ...base, agent: 'claude', workerProfile: 'research' }),
    /unsupported worker profile "research"/,
  );
});

// a review worker is never OFFERED a tool its permission rules always refuse. From ONE source, the
// review profile adds REVIEW_ONLY_DENIED_TOOLS to the shared WORKER_DENIED_TOOLS -- in the argv
// (`--disallowedTools`) AND the role JSON (`disallowedTools`), which is the same array. An
// implementation worker stays byte-identical to the base commit's: its list is WORKER_DENIED_TOOLS.
test('a review launch denies the five review-only tools in argv and role JSON; an implementation launch is unchanged', () => {
  const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
  const { WORKER_DENIED_TOOLS, REVIEW_ONLY_DENIED_TOOLS, workerDeniedTools } = require('../lib/session-create/worker-launch-sandbox');
  const base = {
    agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: 'ctmw_' + '7'.repeat(32), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md', claudeVersion: '9.9.9',
  };
  const REVIEW_ONLY = ['Bash', 'Monitor', 'WebSearch', 'WebFetch', 'NotebookEdit'];
  assert.deepEqual([...REVIEW_ONLY_DENIED_TOOLS], REVIEW_ONLY, 'the review-only list is exactly five');
  for (const tool of REVIEW_ONLY) assert.equal(WORKER_DENIED_TOOLS.includes(tool), false, `${tool} is not already in the shared list`);

  const review = resolveWorkerLaunchParams({ ...base, workerProfile: 'review' });
  const expectedReview = [...WORKER_DENIED_TOOLS, ...REVIEW_ONLY_DENIED_TOOLS];
  const reviewDenyAt = review.args.indexOf('--disallowedTools');
  assert.ok(reviewDenyAt >= 0, 'the review argv carries --disallowedTools');
  assert.equal(review.args[reviewDenyAt + 1], expectedReview.join(' '));
  const reviewValue = review.args[reviewDenyAt + 1].split(' ');
  for (const tool of [...WORKER_DENIED_TOOLS, ...REVIEW_ONLY]) assert.ok(reviewValue.includes(tool), `the review argv denies ${tool}`);
  assert.equal(review.args.filter((a) => a === '--disallowedTools').length, 1, 'exactly one --disallowedTools');
  const reviewRole = JSON.parse(review.args[review.args.indexOf('--agents') + 1])['ctm-implementation-worker'];
  assert.deepEqual(reviewRole.disallowedTools, expectedReview, 'the role JSON carries the same array as the argv');

  // An implementation worker's deny list is exactly the shared list -- byte-identical.
  const impl = resolveWorkerLaunchParams({ ...base, workerProfile: 'implementation' });
  assert.equal(impl.args[impl.args.indexOf('--disallowedTools') + 1], WORKER_DENIED_TOOLS.join(' '));
  assert.deepEqual(JSON.parse(impl.args[impl.args.indexOf('--agents') + 1])['ctm-implementation-worker'].disallowedTools, [...WORKER_DENIED_TOOLS]);
  assert.deepEqual(workerDeniedTools('implementation'), [...WORKER_DENIED_TOOLS]);
  assert.deepEqual(workerDeniedTools(), [...WORKER_DENIED_TOOLS], 'the default profile is implementation');
  assert.deepEqual(workerDeniedTools('review'), expectedReview);
});

test('the trial parser accepts every canonical profile and refuses an unknown one', () => {
  // The minimal valid argv worker-trial-runner.test.js uses; only --worker-profile changes.
  const base = ['--brief', '/a/brief.md', '--routes', 'route:model', '--worktree', '/repo', '--out', '/out', '--port', '9999'];
  for (const profile of WORKER_PROFILES) {
    assert.equal(parseArgs([...base, '--worker-profile', profile]).workerProfile, profile, profile);
  }
  assert.throws(
    () => parseArgs([...base, '--worker-profile', 'research']),
    /--worker-profile must be legacy, implementation or review/,
  );
});

test('a proxied review budget sentence states the report-growth renewal truthfully', () => {
  assert.equal(budgetSentence({ proxied: true, values: VALUES, profile: 'review' }), REVIEW_SENTENCE);
  // Same base/minutes validation as every other path: an invalid base yields no sentence.
  assert.equal(budgetSentence({ proxied: true, values: { ...VALUES, maxProviderRequests: 0 }, profile: 'review' }), '');
});

test('an omitted profile keeps the implementation budget sentence byte-for-byte', () => {
  assert.equal(budgetSentence({ proxied: true, values: VALUES }), IMPLEMENTATION_SENTENCE);
  assert.equal(budgetSentence({ proxied: true, values: VALUES, profile: 'implementation' }), IMPLEMENTATION_SENTENCE);
  // The implementation sentence names host-awake work time, the per-lease allowance, the
  // separate 24 h absolute expiry measured from the generation's mint and the bounded final response
  // -- and keeps the task request cap and the no-charge resume it already had.
  assert.match(IMPLEMENTATION_SENTENCE, /this task may use up to 1024 \(0 used so far, 128 left at lease 1 of 8\)/);
  assert.match(IMPLEMENTATION_SENTENCE, /Work time is host-awake time: 30 minutes per lease, so this lease allows 30 minutes of awake work/);
  assert.match(IMPLEMENTATION_SENTENCE, /independently, this generation expires 24 hours after it was minted, and a renewal never extends that absolute expiry/);
  assert.equal(/the task expires|after it started/.test(IMPLEMENTATION_SENTENCE), false, 'D4: the absolute expiry is per generation, never a task-wide clock');
  assert.match(IMPLEMENTATION_SENTENCE, /a resume by your lead never costs one/);
  assert.match(IMPLEMENTATION_SENTENCE, /Near the allowance CTM may ask for one final bounded response; make no new tool calls or edits after it\./);
  // The review sentence now states its renewal truthfully (renewal on report growth),
  // keeps the same awake basis plus the generation's own independent absolute expiry, and the final
  // response -- and it never carries the retired false claim that the lease does not renew.
  assert.match(REVIEW_SENTENCE, /30 minutes of host-awake time/);
  assert.match(REVIEW_SENTENCE, /Your lease renews only when your report grows/);
  assert.match(REVIEW_SENTENCE, /write a report skeleton within your first 15 tool calls/);
  assert.match(REVIEW_SENTENCE, /Independently, this generation expires 24 hours after it was minted and nothing extends that absolute expiry/);
  assert.match(REVIEW_SENTENCE, /one final bounded response; make no new tool calls after it\./);
  assert.equal(/lease does not renew/.test(REVIEW_SENTENCE), false, 'the review sentence never claims the lease does not renew');
  assert.equal(/renews in place/.test(REVIEW_SENTENCE), false, 'a reviewer renews on report growth, never on the task-total "renews in place" promise');
  // A proxyless worker keeps its own turn cap + report checkpoint: no lease rule is invented for it.
  assert.equal(budgetSentence({ proxied: false, values: { maxProviderRequests: 128, deadlineMs: 1800000, maxTurns: 60 } }),
    'Budget: 60 turns. Write your report by turn 48; your lead can resume you.');
  // Same base/minutes validation as before: a zero base still yields no sentence at all.
  assert.equal(budgetSentence({ proxied: true, values: { ...VALUES, maxProviderRequests: 0 } }), '');
});

test('renderedBriefWithBudget threads the profile into the rendered budget section', () => {
  const rendered = { renderedText: 'body\n', renderedSha256: 'unused' };
  const review = renderedBriefWithBudget(rendered, VALUES, { proxied: true, profile: 'review' });
  const implementation = renderedBriefWithBudget(rendered, VALUES, { proxied: true, profile: 'implementation' });
  const unspecified = renderedBriefWithBudget(rendered, VALUES, { proxied: true });
  assert.match(review.renderedText, /Your lease renews only when your report grows/);
  // The rendered review brief must NOT carry the retired false claim.
  assert.equal(/lease does not renew/.test(review.renderedText), false, '"lease does not renew" is absent from the rendered review brief');
  assert.match(implementation.renderedText, /A lease renews in place/);
  assert.equal(implementation.renderedText, unspecified.renderedText);
  assert.notEqual(review.renderedText, implementation.renderedText);
});

// (worker access parity, read-only shell; claude-sandbox-ubuntu-userns-
// host-fix): the review shell is ONE decision, read twice. The caller cannot
// widen the tool set: it picks only between "no shell" (today's list, Bash denied) and the sandboxed
// Read+Bash grant, and the role JSON's disallowedTools is always exactly the argv's --disallowedTools.
// An ungranted reviewer therefore keeps today's argv AND today's sentence, byte for byte.
const REVIEW_SHELL_REPORT = '/tmp/ctmworkers1000/Iaaaaaaaa/Wbbbbbbbbbbbb/reports/11111111-2222-3333-4444-555555555555.md';
const REVIEW_SHELL_BASE = {
  agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: 'ctmw_' + '7'.repeat(32), proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: REVIEW_SHELL_REPORT, claudeVersion: '9.9.9', workerProfile: 'review',
  gitCommonDir: '/tmp/proj/.git',
};
const GRANTED_REVIEW_SHELL = { granted: true, reason: 'ok', pathPrefix: '/usr/local/libexec/ctm-claude-sandbox/bin' };
const UNGRANTED_REVIEW_SHELL = { granted: false, reason: 'nested_userns_denied' };

test('role JSON and argv deny lists agree for both reviewShell values, and only a grant offers Bash', () => {
  const { resolveWorkerLaunchParams, REVIEW_CLAUDE_ALLOWED_TOOLS, REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS } = require('../lib/create/resolve-launch-params');
  const { REVIEW_SHELL_DENIED_TOOLS, WORKER_DENIED_TOOLS } = require('../lib/session-create/worker-launch-sandbox');
  assert.deepEqual([...REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS], ['Read', 'Bash'], 'the shell allow list is Read+Bash, frozen');
  assert.equal(REVIEW_SHELL_DENIED_TOOLS.includes('Bash'), false, 'a shelled reviewer is not denied Bash');
  assert.equal(WORKER_DENIED_TOOLS.includes('Bash'), false, 'and Bash was never in the shared list');

  for (const [label, reviewShell, wantBash] of [['not granted', UNGRANTED_REVIEW_SHELL, false], ['granted', GRANTED_REVIEW_SHELL, true]]) {
    const launch = resolveWorkerLaunchParams({ ...REVIEW_SHELL_BASE, reviewShell });
    const argvDeny = launch.args[launch.args.indexOf('--disallowedTools') + 1].split(' ');
    const role = JSON.parse(launch.args[launch.args.indexOf('--agents') + 1])['ctm-implementation-worker'];
    assert.deepEqual(role.disallowedTools, argvDeny, `${label}: the role JSON and the argv carry the SAME deny list`);
    assert.equal(argvDeny.includes('Bash'), !wantBash, `${label}: Bash is ${wantBash ? 'offered' : 'denied'}`);
    const allowed = launch.args[launch.args.indexOf('--allowedTools') + 1].split(' ');
    assert.deepEqual(allowed, [...(wantBash ? REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS : REVIEW_CLAUDE_ALLOWED_TOOLS), `Edit(//${REVIEW_SHELL_REPORT.slice(1)})`], `${label}: the fixed allow list plus the report rule, and nothing else`);
    assert.equal(Object.prototype.hasOwnProperty.call(role, 'tools'), false, `${label}: the role still inherits the native tool set (no tools key)`);
  }
  // The ungranted reviewer is byte-identical to a launch that never knew about reviewShell at all.
  assert.deepEqual(
    resolveWorkerLaunchParams({ ...REVIEW_SHELL_BASE, reviewShell: UNGRANTED_REVIEW_SHELL }).args,
    resolveWorkerLaunchParams({ ...REVIEW_SHELL_BASE }).args,
  );
});

test('the review budget sentence follows the shell decision and stays truthful about it', () => {
  const { budgetSentence, reviewShellSentence } = require('../lib/session-create/worker-brief');
  const shell = (reviewShell) => budgetSentence({ proxied: true, values: VALUES, profile: 'review', reviewShell });

  assert.equal(shell(GRANTED_REVIEW_SHELL), REVIEW_SENTENCE.replace(
    'You have no shell on this machine; say what you could not verify.',
    'You have a read-only shell: git log/show/diff (use `git show main:<path>` to read main), lints run; any write outside $TMPDIR and any network access fail.',
  ));
  assert.equal(shell(UNGRANTED_REVIEW_SHELL), REVIEW_SENTENCE.replace(
    'You have no shell on this machine; say what you could not verify.',
    'You have no shell on this machine (nested_userns_denied); say what you could not verify.',
  ));
  assert.equal(shell(undefined), REVIEW_SENTENCE, 'an omitted reviewShell keeps today\'s sentence byte-for-byte');
  assert.equal(shell({ granted: false }), REVIEW_SENTENCE.replace(
    'You have no shell on this machine; say what you could not verify.',
    'You have no shell on this machine (probe_unavailable); say what you could not verify.',
  ), 'a reasonless non-grant names the missing probe rather than printing "undefined"');

  // The clause-level contract: neither brokered test form works on a remote box, so a
  // caller that passes no testCommand gets "lints run" -- never a dangling "and run".
  assert.equal(reviewShellSentence(GRANTED_REVIEW_SHELL), ' You have a read-only shell: git log/show/diff (use `git show main:<path>` to read main), lints run; any write outside $TMPDIR and any network access fail.');
  assert.match(reviewShellSentence({ granted: true, reason: 'ok', testCommand: 'node bin/run-test-suite.js tests/x.test.js' }), /lints and node bin\/run-test-suite\.js tests\/x\.test\.js run;/);
  assert.equal(reviewShellSentence(undefined), ' You have no shell on this machine; say what you could not verify.');
  // A granted reviewer's sentence names the sandbox's two hard limits, so the worker knows what fails.
  assert.match(reviewShellSentence(GRANTED_REVIEW_SHELL), /any write outside \$TMPDIR and any network access fail/);
  // The rendered brief threads the same decision through (the caller passes reviewShell down).
  const rendered = { renderedText: 'body\n', renderedSha256: 'unused' };
  const grantedBrief = renderedBriefWithBudget(rendered, VALUES, { proxied: true, profile: 'review', reviewShell: GRANTED_REVIEW_SHELL });
  const ungrantedBrief = renderedBriefWithBudget(rendered, VALUES, { proxied: true, profile: 'review', reviewShell: UNGRANTED_REVIEW_SHELL });
  assert.match(grantedBrief.renderedText, /You have a read-only shell: git log\/show\/diff/);
  assert.match(ungrantedBrief.renderedText, /You have no shell on this machine \(nested_userns_denied\)/);
  assert.notEqual(grantedBrief.renderedText, ungrantedBrief.renderedText);
});

// ---------------------------------------------------------------------------------------------
// The PROBE door is offered
// to BOTH worker profiles -- whole-server `mcp__ctm-probe` is appended to the implementation
// profile's default list and to the review profile's fixed list, for BOTH reviewShell values -- and
// the brief gains ONE sentence naming `probe_run`. The sentence is a CONSTANT: identical bytes for
// every model, harness and route, and nothing at all when the door is not mounted.
// ---------------------------------------------------------------------------------------------

const PROBE_MOUNT = buildProbeMount({
  repoRoot: '/opt/tools',
  tokenPath: '/var/lib/ctm-test/data/lane-probe/tokens/11111111-2222-3333-4444-555555555555',
  port: 3456,
  nodePath: '/usr/local/bin/node',
});

test('mcp__ctm-probe joins BOTH claude profile allow-lists, for both reviewShell values, and only when mounted', () => {
  const { resolveWorkerLaunchParams, REVIEW_CLAUDE_ALLOWED_TOOLS, REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS } = require('../lib/create/resolve-launch-params');
  const reportRule = `Edit(//${REVIEW_SHELL_REPORT.slice(1)})`;
  const allowedOf = (launch) => launch.args[launch.args.indexOf('--allowedTools') + 1].split(' ');

  // implementation profile: the door tool is APPENDED to today's list, never substituted for it.
  const impl = resolveWorkerLaunchParams({ ...REVIEW_SHELL_BASE, workerProfile: 'implementation', probe: PROBE_MOUNT });
  assert.deepEqual(allowedOf(impl), [...allowedOf(resolveWorkerLaunchParams({ ...REVIEW_SHELL_BASE, workerProfile: 'implementation' })), 'mcp__ctm-probe']);
  assert.ok(allowedOf(impl).includes('mcp__ctm-probe'));
  assert.equal(allowedOf(impl).includes('Grep'), false, 'the implementation profile still has no Grep');

  for (const [label, reviewShell, base] of [
    ['not granted', UNGRANTED_REVIEW_SHELL, REVIEW_CLAUDE_ALLOWED_TOOLS],
    ['granted', GRANTED_REVIEW_SHELL, REVIEW_CLAUDE_SHELL_ALLOWED_TOOLS],
  ]) {
    const launch = resolveWorkerLaunchParams({ ...REVIEW_SHELL_BASE, reviewShell, probe: PROBE_MOUNT });
    assert.deepEqual(allowedOf(launch), [...base, reportRule, 'mcp__ctm-probe'], `${label}: the fixed list + the report rule + the door, in that order`);
    // …and with no mount the list is exactly what it was before this change.
    assert.deepEqual(allowedOf(resolveWorkerLaunchParams({ ...REVIEW_SHELL_BASE, reviewShell })), [...base, reportRule], `${label}: unchanged without the mount`);
  }
  assert.deepEqual([...REVIEW_CLAUDE_ALLOWED_TOOLS], ['Read', 'Grep', 'Glob'], 'the base review list is untouched');
});

test('the probe-door sentence rides the budget section for BOTH profiles, and is absent when the door is not offered', () => {
  // The one sentence, and the two honest states of it.
  assert.match(PROBE_DOOR_TOOL_SENTENCE, /`probe_run`/);
  assert.match(PROBE_DOOR_TOOL_SENTENCE, /receipt id to cite/);
  assert.equal(probeDoorSentence({ mounted: true }), PROBE_DOOR_TOOL_SENTENCE);
  assert.equal(probeDoorSentence({ mounted: false, reason: 'mint_failed' }), PROBE_DOOR_UNAVAILABLE_SENTENCE);
  assert.equal(probeDoorSentence({ mounted: false }), PROBE_DOOR_UNAVAILABLE_SENTENCE);
  assert.equal(probeDoorSentence(undefined), '', 'an un-threaded launch renders nothing');
  assert.equal(probeDoorSentence(null), '');

  // review profile: inserted after the shell clause, before "Independently, …".
  assert.equal(
    budgetSentence({ proxied: true, values: VALUES, profile: 'review', probeDoor: { mounted: true } }),
    REVIEW_SENTENCE.replace(' Independently,', `${PROBE_DOOR_TOOL_SENTENCE} Independently,`),
  );
  // implementation profile: inserted after the awake-basis clause, before "A lease renews in place …".
  assert.equal(
    budgetSentence({ proxied: true, values: VALUES, profile: 'implementation', probeDoor: { mounted: true } }),
    IMPLEMENTATION_SENTENCE.replace(' A lease renews in place', `${PROBE_DOOR_TOOL_SENTENCE} A lease renews in place`),
  );
  // both profiles state the unavailability, in the same slot.
  assert.equal(
    budgetSentence({ proxied: true, values: VALUES, profile: 'review', probeDoor: { mounted: false, reason: 'mint_failed' } }),
    REVIEW_SENTENCE.replace(' Independently,', `${PROBE_DOOR_UNAVAILABLE_SENTENCE} Independently,`),
  );
  assert.equal(
    budgetSentence({ proxied: true, values: VALUES, profile: 'implementation', probeDoor: { mounted: false, reason: 'harness_without_mcp' } }),
    IMPLEMENTATION_SENTENCE.replace(' A lease renews in place', `${PROBE_DOOR_UNAVAILABLE_SENTENCE} A lease renews in place`),
  );
  // omitted ⇒ today's sentences byte-for-byte.
  assert.equal(budgetSentence({ proxied: true, values: VALUES, profile: 'review' }), REVIEW_SENTENCE);
  assert.equal(budgetSentence({ proxied: true, values: VALUES }), IMPLEMENTATION_SENTENCE);
  assert.equal(budgetSentence({ proxied: true, values: VALUES, probeDoor: { mounted: false } }).includes('probe_run'), false);

  // anti-goal: ONE constant sentence -- no model, harness, route, port or path is interpolated,
  // so every model reads identical bytes.
  assert.equal(/\$\{|model|claude|codex|dsh|http|\/tmp|3456/i.test(PROBE_DOOR_TOOL_SENTENCE), false, 'the tool sentence names no model/harness/route');
  const twice = budgetSentence({ proxied: true, values: VALUES, profile: 'review', probeDoor: { mounted: true } });
  assert.equal(twice, budgetSentence({ proxied: true, values: VALUES, profile: 'review', probeDoor: { mounted: true } }));
});

test('renderedBriefWithBudget threads the probe door into the rendered budget section', () => {
  const rendered = { renderedText: 'body\n', renderedSha256: 'unused' };
  const withDoor = renderedBriefWithBudget(rendered, VALUES, { proxied: true, profile: 'implementation', probeDoor: { mounted: true } });
  const withoutDoor = renderedBriefWithBudget(rendered, VALUES, { proxied: true, profile: 'implementation' });
  const unavailable = renderedBriefWithBudget(rendered, VALUES, { proxied: true, profile: 'review', probeDoor: { mounted: false, reason: 'mint_failed' } });
  assert.match(withDoor.renderedText, /call `probe_run`/);
  assert.equal(withoutDoor.renderedText.includes('probe_run'), false, 'no door sentence without a mount');
  assert.match(unavailable.renderedText, /The probe door is unavailable in this session\./);
  assert.notEqual(withDoor.renderedText, withoutDoor.renderedText);
});
