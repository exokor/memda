'use strict';

// @test-inputs: ../lib/lead-work-policy.js ../lib/lead-work-tracker.js ../lib/api/permissions.js ../lib/api/ingress.js ../bin/codex-lead-work-hook.js
// The lead-work deny table, driven through all FOUR seams —
//   1. the pure policy (`decideLeadWork`),
//   2. the Claude PreToolUse hook (`handleApprovalHook` -> the real route resolver),
//   3. the Codex approval bridge (`decideCodexApprovalRequest` + `buildCodexApprovalResponse`),
//   4. Codex's native hooks — the PreToolUse route (`handleCodexPreToolUse`) and the
//      PostToolUse counting feed (`handleCodexHook`), plus the bin that renders Codex's wire.
//
// Failure mode under test: an autonomous lead running a full gate/census, or self-editing a
// fifth file in a prompt with no delegation, was previously only ADVISED (or parked for a
// human who is not there). The policy makes it a hard deny; workers are never denied.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');

const policy = require('../lib/lead-work-policy');
const tracker = require('../lib/lead-work-tracker');
const permissionsApi = require('../lib/api/permissions');
const ingressApi = require('../lib/api/ingress');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const approvalHook = require('../lib/approval-hook');
const { parseCodexApprovalRequest, buildCodexApprovalResponse } = require('../lib/codex-approval-bridge');
const { decideCodexApprovalRequest } = require('../lib/codex-approval-proxy-runtime');

const LONG_REASON = policy.LONG_COMMAND_REASON;
const EDIT_REASON = policy.SELF_EDIT_REASON;

// The five gate/suite patterns the policy names, plus the census shape. The
// wrapper/`&&`/env rows below pin the per-executed-clause classification.
const LONG_COMMANDS = [
  { name: 'test-gate', command: 'bash tools/test-gate.sh --commit', rule: 'test-gate' },
  { name: 'run-test-suite --tier', command: 'node packages/ctm/bin/run-test-suite.js --tier unit', rule: 'run-test-suite-tier' },
  { name: 'run-test-suite --changed', command: 'node bin/run-test-suite.js --changed', rule: 'run-test-suite-tier' },
  { name: 'run-test-suite --full', command: 'node bin/run-test-suite.js --full', rule: 'run-test-suite-tier' },
  { name: 'run-hermetic --tier', command: 'node tests/run-hermetic.js --tier unit', rule: 'run-hermetic-tier' },
  { name: 'bare npm test', command: 'npm test', rule: 'npm-test-bare' },
  { name: 'npm test after &&', command: 'cd memda && npm test', rule: 'npm-test-bare' },
  { name: 'nightly-gate', command: 'bash tools/nightly-gate.sh', rule: 'nightly-gate' },
  { name: 'census', command: 'node packages/ctm/bin/delegation-outcome-census.js', rule: 'census' },
  // The same runs behind an env assignment or a `cd`, and a census with no --json file.
  { name: 'env assignment then bare npm test', command: 'FOO=1 npm test', rule: 'npm-test-bare' },
  { name: 'cd then run-test-suite --tier', command: 'cd packages/ctm && node bin/run-test-suite.js --tier unit', rule: 'run-test-suite-tier' },
  { name: 'census with no --json <file>', command: 'node bin/lead-wait-census.js --since x', rule: 'census' },
  // An exempt/neutral NEIGHBOUR never exempts the gate clause next to it.
  { name: 'gate then `; land submit` (the land clause does not exempt the gate)', command: 'bash tools/test-gate.sh --commit; land submit', rule: 'test-gate' },
  { name: '`git fetch && npm test` (a git prefix does not exempt the npm clause)', command: 'git fetch && npm test', rule: 'npm-test-bare' },
  // Transparent wrappers and shell `-c` strings are unwrapped, not exempted.
  { name: 'test-gate under timeout', command: 'timeout 600 bash tools/test-gate.sh --commit', rule: 'test-gate' },
  { name: 'nightly-gate under the bounded.js deadline wrapper', command: 'node tools/bounded.js --deadline-ms 5400000 -- bash tools/nightly-gate.sh', rule: 'nightly-gate' },
  { name: 'npm test inside bash -c', command: "bash -c 'npm test'", rule: 'npm-test-bare' },
  { name: 'run-test-suite --tier inside sh -lc', command: 'sh -lc "node bin/run-test-suite.js --tier unit"', rule: 'run-test-suite-tier' },
  // Lead review (five fixes).
  { name: 'a <<< here-string is NOT a heredoc — the rest of the line still runs', command: 'cat <<< "x"; npm test', rule: 'npm-test-bare' },
  { name: '`bash gate -n` passes -n TO the gate — it runs', command: 'bash tools/test-gate.sh -n', rule: 'test-gate' },
  { name: '`node suite --check` — --check after the script is not a syntax check', command: 'node bin/run-test-suite.js --check --tier unit', rule: 'run-test-suite-tier' },
  { name: 'command substitution in an env assignment executes the gate', command: 'FOO=$(bash tools/test-gate.sh --commit)', rule: 'test-gate' },
  { name: 'command substitution inside double quotes executes', command: 'echo "$(npm test)"', rule: 'npm-test-bare' },
  { name: 'backtick substitution inside double quotes executes', command: 'echo "`npm test`"', rule: 'npm-test-bare' },
  { name: '`--json=` with an empty value is not a census output file', command: 'node bin/lead-wait-census.js --json=', rule: 'census' },
  { name: 'timeout -k <value> still leaves the duration in front of the gate', command: 'timeout -k 5 600 bash tools/test-gate.sh', rule: 'test-gate' },
];

// Commands that must stay the lead's own (the reason text). The
// mention rows prove a gate PATH in an argument is not a gate RUN.
const ALLOWED_COMMANDS = [
  { name: 'integrated land.js', command: 'node packages/ctm/bin/land.js submit' },
  { name: 'land submit', command: 'land submit' },
  { name: 'git status', command: 'git status --short' },
  { name: 'single-file run-test-suite', command: 'node packages/ctm/bin/run-test-suite.js tests/approval-hook.test.js' },
  { name: 'single-file run-hermetic', command: 'node tests/run-hermetic.js tests/foo.test.js' },
  { name: 'census with --json to a file', command: 'node packages/ctm/bin/delegation-outcome-census.js --json /tmp/census.json' },
  { name: 'a plain command', command: 'ls -la' },
  // A gate/census PATH in a reading command is a mention, not a run.
  { name: 'wc a census script', command: 'wc -l bin/lead-wait-census.js' },
  { name: 'cat the nightly gate', command: 'cat tools/nightly-gate.sh' },
  { name: 'grep a gate path in a doc', command: "grep -n 'tools/test-gate.sh' AGENTS.md" },
  { name: 'test -e a census script', command: '[ -e bin/x-census.js ]' },
  { name: 'git log over a gate path', command: 'git log -- tools/test-gate.sh' },
  { name: 'sed a scorecard script', command: 'sed -n 1,40p bin/lead-scorecard.js' },
  { name: 'ls piped into grep', command: 'ls bin/ | grep census' },
  // The fast loop, landing, plain git, a heredoc commit message, and a census file.
  { name: 'relative single-file run-test-suite', command: 'node bin/run-test-suite.js tests/x.test.js' },
  { name: 'census with --json <file>', command: 'node bin/lead-wait-census.js --since x --json out.json' },
  { name: 'heredoc commit message that MENTIONS npm test', command: "git commit -F - <<'EOF'\nfix: npm test now passes\nEOF" },
  // A syntax check parses the script, it does not run it.
  { name: 'bash -n a gate', command: 'bash -n tools/test-gate.sh' },
  { name: 'node --check a script', command: 'node --check bin/lead-scorecard.js' },
  // Review edge cases that must stay allowed.
  { name: 'an unclosed heredoc is left exactly as written (no throw)', command: 'cat <<EOF\nno end' },
  { name: 'a SINGLE-quoted $( ) is literal text, never a run', command: "echo '$(npm test)'" },
  { name: '--json=<file> is a census output file', command: 'node bin/lead-wait-census.js --json=out.json' },
];

const CWD = '/proj/repo';

function leadEdit(overrides = {}) {
  return {
    toolName: 'Edit',
    filePath: 'lib/approval-hook.js',
    cwd: CWD,
    sessionRole: 'lead',
    editsThisPrompt: 5,
    promptHasDelegation: false,
    ...overrides,
  };
}

describe('decideLeadWork — the decision table (pure)', () => {
  for (const role of ['worker', 'unknown']) {
    test(`sessionRole=${role} is never denied — not for a gate, not past the budget`, () => {
      for (const { command } of LONG_COMMANDS) {
        assert.equal(
          policy.decideLeadWork({ toolName: 'Bash', command, cwd: CWD, sessionRole: role, editsThisPrompt: 0, promptHasDelegation: false }).deny,
          false, `command: ${command}`,
        );
      }
      assert.equal(policy.decideLeadWork(leadEdit({ sessionRole: role })).deny, false);
    });
  }

  test('each long command is denied for a lead with the reason and its rule name', () => {
    for (const { name, command, rule } of LONG_COMMANDS) {
      const d = policy.decideLeadWork({ toolName: 'Bash', command, cwd: CWD, sessionRole: 'lead', editsThisPrompt: 0, promptHasDelegation: false });
      assert.equal(d.deny, true, name);
      assert.equal(d.reasonCode, 'lead_long_command', name);
      assert.equal(d.rule, rule, name);
      // The fixed prefix the census matches, then the rule and the retry sentence.
      assert.ok(d.reason.startsWith(LONG_REASON), `${name}: ${d.reason}`);
      assert.ok(d.reason.includes(`(rule: ${rule})`), `${name}: ${d.reason}`);
    }
  });

  test('single-file tests, land submit, land.js and git are allowed', () => {
    for (const { name, command } of ALLOWED_COMMANDS) {
      const d = policy.decideLeadWork({ toolName: 'Bash', command, cwd: CWD, sessionRole: 'lead', editsThisPrompt: 9, promptHasDelegation: false });
      assert.equal(d.deny, false, name);
    }
  });

  test('the same gate-shaped text is allowed for a worker (the delegate runs it)', () => {
    const d = policy.decideLeadWork({ toolName: 'Bash', command: 'bash tools/test-gate.sh --commit', cwd: CWD, sessionRole: 'worker' });
    assert.equal(d.deny, false);
  });

  test('edits 1–4 are allowed, the 5th without a delegation is denied with the reason', () => {
    for (let edits = 0; edits < policy.SELF_EDIT_BUDGET; edits += 1) {
      assert.equal(policy.decideLeadWork(leadEdit({ editsThisPrompt: edits })).deny, false, `edits=${edits}`);
    }
    const d = policy.decideLeadWork(leadEdit({ editsThisPrompt: 4 }));
    assert.equal(d.deny, true);
    assert.equal(d.reasonCode, 'lead_self_edit_budget');
    assert.ok(d.reason.startsWith(EDIT_REASON), d.reason);
  });

  test('the 5th edit is allowed when the prompt launched a worker', () => {
    const d = policy.decideLeadWork(leadEdit({ editsThisPrompt: 54, promptHasDelegation: true }));
    assert.equal(d.deny, false);
  });

  test('exempt paths are allowed at any count; outside, only *.md/*.txt/memory files are exempt', () => {
    for (const filePath of [
      'docs/plan.md', 'notes/README.md', 'README.md', '.briefs/brief-7.md', '.claude/settings.json',
      'memory/MEMORY.md', 'memda/memory/notes.txt',
    ]) {
      assert.equal(policy.decideLeadWork(leadEdit({ filePath, editsThisPrompt: 9 })).deny, false, filePath);
    }
    // FLIP: an
    // outside `*.md`/`*.txt` IS exempt now — the 56 outside-cwd denials were briefs, scratch
    // commit messages and memory notes, never code. The two legacy assertions below are the only
    // rows whose expectation changed.
    assert.equal(policy.decideLeadWork(leadEdit({ filePath: '/outside/notes.md', editsThisPrompt: 5 })).deny, false);
    assert.equal(policy.decideLeadWork(leadEdit({ filePath: '../sibling/notes.md', editsThisPrompt: 5 })).deny, false);
    // Outside CODE is still budgeted — the exemption is the file type, not the location.
    assert.equal(policy.decideLeadWork(leadEdit({ filePath: '/outside/x.js', editsThisPrompt: 5 })).deny, true);
    // A non-exempt in-repo path at the budget is still denied.
    assert.equal(policy.decideLeadWork(leadEdit({ filePath: '/proj/repo/lib/x.js', editsThisPrompt: 5 })).deny, true);
  });

  // The
  // exemption is decided by the FILE'S OWN WORKTREE, never by where the session's cwd happens to be.
  test('a nested docs/ folder in the session\'s own worktree is exempt past the budget', () => {
    const cwd = '/r/.claude/worktrees/w';
    const d = policy.decideLeadWork(leadEdit({
      cwd,
      filePath: `${cwd}/packages/ctm/docs/x.html`,
      editsThisPrompt: 9,
    }));
    assert.equal(d.deny, false, JSON.stringify(d));
  });

  test('a sibling worktree\'s planning file is exempt; its CODE is not', () => {
    const cwd = '/r/.claude/worktrees/a';
    assert.equal(policy.decideLeadWork(leadEdit({
      cwd, filePath: '/r/.claude/worktrees/b/.claude/scratch/delegation-brief.md', editsThisPrompt: 9,
    })).deny, false, 'a brief in a sibling worktree is exactly the hand-off the rule asks for');
    assert.equal(policy.decideLeadWork(leadEdit({
      cwd, filePath: '/r/.claude/worktrees/b/lib/x.js', editsThisPrompt: 9,
    })).deny, true, 'a sibling worktree\'s code is not the lead\'s to edit');
  });

  test('from the repo root, worktree CODE is no longer exempt — but the repo\'s own .claude/ still is', () => {
    assert.equal(policy.decideLeadWork(leadEdit({
      cwd: '/r', filePath: '/r/.claude/worktrees/w/lib/x.js', editsThisPrompt: 5,
    })).deny, true, 'the `.claude/` exemption is anchored at a repo path\'s root');
    assert.equal(policy.decideLeadWork(leadEdit({
      cwd: '/r', filePath: '.claude/worktrees/w/lib/x.js', editsThisPrompt: 5,
    })).deny, true, 'the relative spelling of the same hole');
    assert.equal(policy.decideLeadWork(leadEdit({
      cwd: '/r', filePath: '/r/.claude/settings.json', editsThisPrompt: 5,
    })).deny, false, 'a worktree config is the lead\'s own');
  });

  test('an outside planning file is exempt; an outside code file is not', () => {
    for (const filePath of [
      '/Users/u/.claude/projects/p/memory/n.md', '/private/tmp/s/msg.txt', '/outside/notes.md',
      '../sibling/notes.md',
    ]) {
      assert.equal(policy.decideLeadWork(leadEdit({ filePath, editsThisPrompt: 5 })).deny, false, filePath);
    }
    for (const filePath of ['/outside/x.js', '../sibling/x.js']) {
      assert.equal(policy.decideLeadWork(leadEdit({ filePath, editsThisPrompt: 5 })).deny, true, filePath);
    }
  });

  test('the deny reason names the file and the count, keeps the fixed prefix, and carries no absolute path', () => {
    const d = policy.decideLeadWork(leadEdit({ filePath: `${CWD}/lib/x.js`, editsThisPrompt: 6 }));
    assert.equal(d.deny, true);
    assert.ok(d.reason.startsWith(EDIT_REASON), d.reason);
    assert.ok(d.reason.includes('lib/x.js'), d.reason);
    assert.ok(d.reason.includes('6 edits'), d.reason);
    assert.ok(d.reason.includes('Retrying this edit is refused'), d.reason);
    for (const banned of ['/Users/', '/home/', '/private/']) {
      assert.ok(!d.reason.includes(banned), `${banned} must never reach a reason: ${d.reason}`);
    }
    assert.equal(d.denyKey, 'self_edit_budget:lib/x.js');
    assert.equal(d.repeat, 1);
    // An OUTSIDE file is named by its basename only — forbids an absolute path in a reason.
    const outside = policy.decideLeadWork(leadEdit({ filePath: '/outside/dir/secret.js', editsThisPrompt: 6 }));
    assert.equal(outside.deny, true);
    assert.ok(outside.reason.includes('secret.js'), outside.reason);
    assert.ok(!outside.reason.includes('/outside/'), outside.reason);
    assert.equal(outside.denyKey, 'self_edit_budget:outside:secret.js');
  });

  test('classifyEditPath reports the location, the repo path, the shown name and the exemption', () => {
    assert.deepEqual(policy.classifyEditPath('', CWD), { location: '', repoPath: '', shown: '', exempt: false });
    assert.deepEqual(
      policy.classifyEditPath('/r/.claude/worktrees/w/proj/docs/x.html', '/r/.claude/worktrees/w'),
      { location: 'repo', repoPath: 'proj/docs/x.html', shown: 'proj/docs/x.html', exempt: true },
    );
    assert.deepEqual(
      policy.classifyEditPath(`${CWD}/lib/x.js`, CWD),
      { location: 'repo', repoPath: 'lib/x.js', shown: 'lib/x.js', exempt: false },
    );
    assert.deepEqual(
      policy.classifyEditPath('/outside/dir/notes.md', CWD),
      { location: 'outside', repoPath: '', shown: 'notes.md', exempt: true },
    );
    // Keep the exported alias honest: EDIT_EXEMPT_RE is EDIT_EXEMPT_REPO_RE.
    assert.equal(policy.EDIT_EXEMPT_RE, policy.EDIT_EXEMPT_REPO_RE);
    // relativePath keeps its contract (exported unchanged).
    assert.equal(policy.relativePath(`${CWD}/lib/x.js`, CWD), 'lib/x.js');
    assert.equal(policy.relativePath('lib/x.js', CWD), 'lib/x.js');
  });

  // A denial
  // carries a stable target key and escalates on a repeat.
  test('a prior denial for the same target escalates the reason; another target does not', () => {
    const args = leadEdit({ filePath: `${CWD}/lib/x.js`, editsThisPrompt: 5 });
    const first = policy.decideLeadWork({ ...args, deniesThisPrompt: {} });
    assert.equal(first.repeat, 1);
    assert.ok(!first.reason.includes('REPEATED'), first.reason);
    const second = policy.decideLeadWork({ ...args, deniesThisPrompt: { 'self_edit_budget:lib/x.js': 1 } });
    assert.equal(second.repeat, 2);
    assert.ok(second.reason.includes('REPEATED: refusal #2'), second.reason);
    assert.equal(second.denyKey, 'self_edit_budget:lib/x.js');
    // A count for a DIFFERENT target never escalates this one.
    const other = policy.decideLeadWork({ ...args, deniesThisPrompt: { 'self_edit_budget:lib/other.js': 5 } });
    assert.equal(other.repeat, 1);
    assert.ok(!other.reason.includes('REPEATED'), other.reason);
    // Long commands key on the matched rule name.
    const long = policy.decideLeadWork({
      toolName: 'Bash', command: 'npm test', cwd: CWD, sessionRole: 'lead',
      deniesThisPrompt: { 'long_command:npm-test-bare': 3 },
    });
    assert.equal(long.denyKey, 'long_command:npm-test-bare');
    assert.equal(long.repeat, 4);
    assert.ok(long.reason.includes('REPEATED: refusal #4'), long.reason);
  });

  test('the deny key is the TARGET, never the edit content', () => {
    const one = policy.decideLeadWork(leadEdit({ filePath: `${CWD}/lib/x.js`, editsThisPrompt: 5, old_string: 'attempt 1' }));
    const two = policy.decideLeadWork(leadEdit({ filePath: `${CWD}/lib/x.js`, editsThisPrompt: 6, old_string: 'attempt 2' }));
    assert.equal(one.denyKey, two.denyKey, 'a changed old_string is the same target');
    const other = policy.decideLeadWork(leadEdit({ filePath: `${CWD}/lib/y.js`, editsThisPrompt: 5 }));
    assert.notEqual(one.denyKey, other.denyKey, 'a different file is a different target');
  });

  // The census counts denials BY REASON TEXT (bin/lead-work-census.js:80-83), so every
  // reason this policy can produce must still match the regex for its own reasonCode. DENY_TEXT_RES
  // is not exported by that bin, so its two regexes are copied here verbatim — do not edit the bin.
  const CENSUS_DENY_TEXT_RES = [
    ['lead_long_command', /Delegate this: write a brief and call memda_delegate_implementation/],
    ['lead_self_edit_budget', /Self-edit budget \(4 per prompt without a delegation\) reached/],
  ];

  test('every reason still matches the census DENY_TEXT_RES entry for its reasonCode', () => {
    const denies = [
      policy.decideLeadWork(leadEdit({ filePath: `${CWD}/lib/x.js`, editsThisPrompt: 5 })),
      policy.decideLeadWork({
        ...leadEdit({ filePath: `${CWD}/lib/x.js`, editsThisPrompt: 5 }),
        deniesThisPrompt: { 'self_edit_budget:lib/x.js': 4 },
      }),
      policy.decideLeadWork({ toolName: 'Bash', command: 'npm test', cwd: CWD, sessionRole: 'lead' }),
      policy.decideLeadWork({
        toolName: 'Bash', command: 'npm test', cwd: CWD, sessionRole: 'lead',
        deniesThisPrompt: { 'long_command:npm-test-bare': 2 },
      }),
    ];
    for (const d of denies) {
      assert.equal(d.deny, true);
      const entry = CENSUS_DENY_TEXT_RES.find(([reasonCode]) => reasonCode === d.reasonCode);
      assert.ok(entry, `no census regex for reasonCode ${d.reasonCode}`);
      assert.match(d.reason, entry[1], `${d.reasonCode}: ${d.reason}`);
    }
  });

  test('edit tools are exactly Edit/Write/MultiEdit/NotebookEdit', () => {
    assert.deepEqual([...policy.EDIT_TOOLS], ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    for (const toolName of policy.EDIT_TOOLS) {
      assert.equal(policy.decideLeadWork(leadEdit({ toolName })).deny, true, toolName);
    }
    // A Read whose "command" is a path that merely contains a gate pattern is not denied.
    assert.equal(
      policy.decideLeadWork({ toolName: 'Read', command: 'tools/test-gate.sh', cwd: CWD, sessionRole: 'lead', editsThisPrompt: 9 }).deny,
      false,
    );
  });

  test('no env flag — neither new file reads process.env', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    for (const file of ['lead-work-policy.js', 'lead-work-tracker.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'lib', file), 'utf8');
      assert.doesNotMatch(src, /process\.env/, file);
    }
  });
});

// The rule is decided per EXECUTED CLAUSE. One case was a false deny on a command that
// only MENTIONS a gate path; another was a false allow where one exempt clause exempted the
// whole string. Both are pinned here, plus the two exported helpers.
describe('per-executed-clause classification', () => {
  function decide(command) {
    return policy.decideLeadWork({ toolName: 'Bash', command, cwd: CWD, sessionRole: 'lead', editsThisPrompt: 0, promptHasDelegation: false });
  }

  test('a gate/census path in a reading command is a mention, never a deny', () => {
    for (const command of [
      'wc -l bin/lead-wait-census.js',
      'cat tools/nightly-gate.sh',
      "grep -n 'tools/test-gate.sh' AGENTS.md",
      '[ -e bin/x-census.js ]',
      'git log -- tools/test-gate.sh',
      'sed -n 1,40p bin/lead-scorecard.js',
      'ls bin/ | grep census',
    ]) {
      assert.equal(decide(command).deny, false, command);
    }
  });

  test('every deny row keeps its rule name and the reason', () => {
    for (const { name, command, rule } of LONG_COMMANDS) {
      const d = decide(command);
      assert.equal(d.deny, true, name);
      assert.equal(d.rule, rule, name);
      assert.equal(d.reasonCode, 'lead_long_command', name);
      assert.ok(d.reason.startsWith(LONG_REASON), `${name}: ${d.reason}`);
    }
  });

  test('single-file runs, landing, git, heredocs and syntax checks stay allowed', () => {
    for (const { name, command } of ALLOWED_COMMANDS) {
      assert.equal(decide(command).deny, false, name);
    }
  });

  test('an exempt clause never exempts its neighbour, in either order', () => {
    assert.equal(decide('land submit && npm test').deny, true);
    assert.equal(decide('npm test; git status').deny, true);
    assert.equal(decide('node bin/run-test-suite.js tests/x.test.js && npm test').rule, 'npm-test-bare');
  });

  test('executedClause: env assignments and transparent wrappers are stripped', () => {
    assert.deepEqual(policy.executedClause('FOO=1 BAR="x y" npm test'), { program: 'npm', args: ['test'], text: 'npm test' });
    assert.deepEqual(policy.executedClause('env -i FOO=1 node bin/x.js'), { program: 'node', args: ['bin/x.js'], text: 'node bin/x.js' });
    assert.equal(policy.executedClause('timeout 600 bash tools/test-gate.sh --commit').program, 'bash');
    assert.equal(policy.executedClause('nice -n 5 node bin/x.js').program, 'node');
    assert.deepEqual(policy.executedClause('cd some-dir'), { program: 'cd', args: ['some-dir'], text: 'cd some-dir' });
    assert.deepEqual(
      policy.executedClause('node tools/bounded.js --deadline-ms 5400000 -- bash tools/nightly-gate.sh'),
      { program: 'bash', args: ['tools/nightly-gate.sh'], text: 'bash tools/nightly-gate.sh' },
    );
  });

  test('splitClauses: depth-0 separators only; quotes and $( ) keep theirs inside the clause', () => {
    assert.deepEqual(policy.splitClauses("echo 'a; b' && echo \"c; d\""), ["echo 'a; b'", 'echo "c; d"']);
    assert.deepEqual(policy.splitClauses('x$(f; g); h'), ['x$(f; g)', 'h']);
    assert.deepEqual(policy.splitClauses('a | b || c & d'), ['a', 'b', 'c', 'd']);
    assert.deepEqual(policy.splitClauses('  \n \t '), []);
  });

  test('a heredoc body is data: its `npm test` text is not a clause', () => {
    const command = "git commit -F - <<'EOF'\nfix: npm test now passes\nEOF";
    assert.equal(decide(command).deny, false);
    // The body alone is still classified as executed when it is NOT a heredoc.
    assert.equal(decide('npm test').deny, true);
  });

  test('malformed heredoc/quote text never throws and never truncates what follows', () => {
    for (const command of [
      'cat <<EOF\nno end',
      'cat <<< "x"; npm test',
      'echo "unterminated',
      "echo 'unterminated",
      'echo $(npm test',
      'echo `npm test',
    ]) {
      assert.doesNotThrow(() => decide(command), command);
    }
    // An unclosed heredoc keeps the trailing clause, so nothing is silently allowed.
    assert.equal(decide("cat <<EOF\nnpm test").rule, 'npm-test-bare');
    assert.equal(decide("cat <<'EOF'\nnpm test").rule, 'npm-test-bare');
  });
});

describe('lead-work-tracker — per-prompt counter', () => {
  beforeEach(() => tracker._resetForTest());

  test('notePrompt resets the counter and the delegation flag', () => {
    tracker.notePrompt('s1');
    tracker.noteEdit('s1');
    tracker.noteEdit('s1');
    assert.deepEqual(tracker.snapshot('s1'), { editsThisPrompt: 2, promptHasDelegation: false, deniesThisPrompt: {} });
    tracker.noteDelegation('s1');
    assert.equal(tracker.snapshot('s1').promptHasDelegation, true);
    tracker.notePrompt('s1');
    assert.deepEqual(tracker.snapshot('s1'), { editsThisPrompt: 0, promptHasDelegation: false, deniesThisPrompt: {} });
  });

  test('edits accumulate per session and are isolated between sessions', () => {
    tracker.noteEdit('a');
    tracker.noteEdit('a');
    tracker.noteEdit('b');
    assert.equal(tracker.snapshot('a').editsThisPrompt, 2);
    assert.equal(tracker.snapshot('b').editsThisPrompt, 1);
    assert.deepEqual(tracker.snapshot('never-seen'), { editsThisPrompt: 0, promptHasDelegation: false, deniesThisPrompt: {} });
  });

  // The per-prompt
  // denial memory the escalation reads.
  test('noteDeny counts per key, notePrompt resets, the key map is bounded, eviction drops it', () => {
    assert.equal(tracker.noteDeny('s1', 'self_edit_budget:lib/x.js'), 1);
    assert.equal(tracker.noteDeny('s1', 'self_edit_budget:lib/x.js'), 2);
    assert.equal(tracker.noteDeny('s1', 'long_command:npm-test-bare'), 1);
    assert.deepEqual(tracker.snapshot('s1').deniesThisPrompt, {
      'self_edit_budget:lib/x.js': 2, 'long_command:npm-test-bare': 1,
    });
    tracker.notePrompt('s1');
    assert.deepEqual(tracker.snapshot('s1').deniesThisPrompt, {}, 'notePrompt resets the denial map');
    assert.equal(tracker.noteDeny('s1', 'self_edit_budget:lib/x.js'), 1, 'and the count restarts');
    // An empty id or key is a no-op: nothing is named, nothing is counted, nothing throws.
    assert.equal(tracker.noteDeny('', 'self_edit_budget:lib/x.js'), 0);
    assert.equal(tracker.noteDeny('s2', ''), 0);
    assert.equal(tracker.noteDeny('s2', null), 0);
    assert.deepEqual(tracker.snapshot('s2').deniesThisPrompt, {});
    // Bounds: the 65th distinct key drops the OLDEST one, never the newest.
    for (let i = 0; i <= tracker.MAX_DENY_KEYS; i += 1) tracker.noteDeny('s3', `k-${i}`);
    const denies = tracker.snapshot('s3').deniesThisPrompt;
    assert.equal(Object.keys(denies).length, tracker.MAX_DENY_KEYS);
    assert.equal(denies['k-0'], undefined, 'the oldest key was dropped');
    assert.equal(denies[`k-${tracker.MAX_DENY_KEYS}`], 1, 'the newest key is kept');
    // A session evicted by MAX_SESSIONS loses its denial memory with its entry.
    tracker.noteDeny('cold', 'self_edit_budget:lib/x.js');
    for (let i = 0; i < tracker.MAX_SESSIONS + 5; i += 1) tracker.noteDeny(`sess-${i}`, 'k');
    assert.deepEqual(tracker.snapshot('cold').deniesThisPrompt, {}, 'the evicted session lost its denies');
  });

  test('promptHasDelegation comes from noteDelegation', () => {
    tracker.notePrompt('s');
    tracker.noteDelegation('s');
    assert.equal(tracker.snapshot('s').promptHasDelegation, true);
  });

  test('promptHasDelegation falls back to worker_sessions rows created since the prompt', () => {
    const before = new Date(Date.now() - 60000).toISOString();
    const after = new Date(Date.now() + 60000).toISOString();
    tracker.configure({
      dbModule: {
        listLiveWorkerSessions: () => [
          { parent_ctm_session_id: 'other-lead', created_at: after },
          { parent_ctm_session_id: 'lead-x', created_at: before },
          { parent_ctm_session_id: 'lead-y', created_at: after },
        ],
      },
    });
    tracker.notePrompt('lead-x');
    assert.equal(tracker.snapshot('lead-x').promptHasDelegation, false, 'a row for this lead BEFORE promptAt does not count');
    tracker.notePrompt('lead-y');
    assert.equal(tracker.snapshot('lead-y').promptHasDelegation, true, 'a row for this lead at/after promptAt counts');
    assert.equal(tracker.snapshot('other-lead').promptHasDelegation, false, 'a different lead\'s rows never count');
  });

  test('the map is bounded (oldest evicted) and tolerates a throwing dbModule', () => {
    for (let i = 0; i < tracker.MAX_SESSIONS + 20; i += 1) tracker.noteEdit(`s-${i}`);
    assert.equal(tracker.snapshot('s-0').editsThisPrompt, 0, 'oldest session evicted');
    assert.equal(tracker.snapshot(`s-${tracker.MAX_SESSIONS + 19}`).editsThisPrompt, 1, 'newest kept');
    tracker.configure({ dbModule: { listLiveWorkerSessions: () => { throw new Error('db down'); } } });
    tracker.notePrompt('s-boom');
    assert.equal(tracker.snapshot('s-boom').promptHasDelegation, false, 'a DB failure never throws');
  });
});

describe('ingress — the tracker is fed from the Claude hook stream', () => {
  test('a sub-agent PostToolUse edit (agent_id/agent_type) never advances the lead counter', () => {
    ingressApi.observeLeadWork('start', { ctm_id: 'lead-r9', hook_event_name: 'UserPromptSubmit' });
    for (let i = 0; i < 3; i += 1) {
      ingressApi.observeLeadWork('PostToolUse', { ctm_id: 'lead-r9', tool_name: 'Edit', tool_input: {}, agent_id: 'a1', agent_type: 'general-purpose' });
    }
    assert.equal(tracker.snapshot('lead-r9').editsThisPrompt, 0);
    ingressApi.observeLeadWork('PostToolUse', { ctm_id: 'lead-r9', tool_name: 'Edit', tool_input: {} });
    assert.equal(tracker.snapshot('lead-r9').editsThisPrompt, 1);
  });

  beforeEach(() => tracker._resetForTest());

  test('UserPromptSubmit resets; edit PostToolUse counts; delegation PostToolUse exempts', () => {
    ingressApi.configure({});
    ingressApi.observeLeadWork('start', { ctm_id: 'lead-1', hook_event_name: 'UserPromptSubmit' });
    ingressApi.observeLeadWork('PostToolUse', { ctm_id: 'lead-1', tool_name: 'Edit', tool_input: {} });
    ingressApi.observeLeadWork('PostToolUse', { ctm_id: 'lead-1', tool_name: 'Write', tool_input: {} });
    assert.equal(tracker.snapshot('lead-1').editsThisPrompt, 2);
    ingressApi.observeLeadWork('PostToolUse', {
      ctm_id: 'lead-1',
      tool_name: 'mcp__memda__memda_delegate_implementation',
      tool_response: { content: [{ type: 'text', text: '{"ctm_session_id":"worker-9"}' }] },
    });
    assert.equal(tracker.snapshot('lead-1').promptHasDelegation, true);
    // A new prompt resets both.
    ingressApi.observeLeadWork('start', { ctm_id: 'lead-1', hook_event_name: 'UserPromptSubmit' });
    assert.deepEqual(tracker.snapshot('lead-1'), { editsThisPrompt: 0, promptHasDelegation: false, deniesThisPrompt: {} });
  });

  test('a delegation tool with no response field is a no-op (and never throws)', () => {
    ingressApi.configure({});
    ingressApi.observeLeadWork('PostToolUse', { ctm_id: 'lead-2', tool_name: 'mcp__memda__memda_resume_worker' });
    assert.equal(tracker.snapshot('lead-2').promptHasDelegation, false);
  });
});

// ---------------------------------------------------------------------------
// The Claude seam: handleApprovalHook through the REAL route resolver.
// ---------------------------------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function driveHook(payload, { live, decideApproval, park }) {
  const seen = { decideApproval: 0, park: 0, ledger: [], diagnostics: [] };
  permissionsApi.configure({
    now: Date.now,
    findLiveSessionByAnyId: () => live,
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async (...args) => { seen.park += 1; return park ? park(...args) : 'allow'; },
    recordSessionDiagnostic: (id, kind, payload0) => seen.diagnostics.push({ id, kind, payload: payload0 }),
    approvalAgent: { decideApproval: async (...args) => { seen.decideApproval += 1; return decideApproval(...args); } },
    dbModule: {
      addApprovalDecision: async (input) => { seen.ledger.push(input); return 1; },
      listLiveWorkerSessions: () => [],
    },
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
  });
  const body = JSON.stringify(payload);
  const res = responseRecorder();
  return new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) { if (event === 'data') cb(body); if (event === 'end') Promise.resolve(cb()).then(() => resolve({ res, seen })); },
    }, res);
  });
}

describe('handleApprovalHook — deny at the Claude seam', () => {
  beforeEach(() => tracker._resetForTest());

  test('a lead 5th edit in a prompt with no delegation is denied, never parked, never cascaded', async () => {
    tracker.notePrompt('lead-1');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('lead-1');
    const { res, seen } = await driveHook({
      session_id: 'claude-abc', ctm_id: 'lead-1', cwd: CWD,
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/approval-hook.js` }, permission_mode: 'default',
    }, {
      live: { id: 'lead-1', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
      park: async () => { throw new Error('park must never run for a deny'); },
    });
    const body = JSON.parse(res.body);
    assert.equal(body.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(body.hookSpecificOutput.permissionDecisionReason.startsWith(EDIT_REASON), body.hookSpecificOutput.permissionDecisionReason);
    assert.equal(seen.decideApproval, 0, 'a deny short-circuits the approval cascade');
    assert.equal(seen.park, 0, 'nothing is parked');
    assert.equal(seen.ledger.length, 1, 'one closed denied ledger row');
    assert.equal(seen.ledger[0].decision, 'denied');
    assert.equal(seen.ledger[0].reasonCode, 'lead_self_edit_budget');
  });

  // Replay the observed
  // 6-in-a-row refusal — four edits noted, then six PreToolUse calls on ONE file, each with a
  // different `old_string` (the run measured). Refusal #1 is plain; #2..#6 escalate.
  test('the 6-in-a-row loop escalates from the 2nd refusal, one denial recorded per call', async () => {
    tracker.notePrompt('lead-loop');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('lead-loop');
    const reasons = [];
    for (let i = 0; i < 6; i += 1) {
      const { res, seen } = await driveHook({
        session_id: 'claude-loop', ctm_id: 'lead-loop', cwd: CWD,
        tool_name: 'Edit',
        tool_input: { file_path: `${CWD}/lib/x.js`, old_string: `attempt ${i}`, new_string: `attempt ${i + 1}` },
        permission_mode: 'default',
      }, {
        live: { id: 'lead-loop', cwd: CWD, title: '' },
        decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
        park: async () => { throw new Error('park must never run for a deny'); },
      });
      const body = JSON.parse(res.body);
      assert.equal(body.hookSpecificOutput.permissionDecision, 'deny', `attempt ${i}`);
      assert.equal(seen.decideApproval, 0, `attempt ${i} never reaches the cascade`);
      reasons.push(body.hookSpecificOutput.permissionDecisionReason);
    }
    assert.ok(reasons[0].startsWith(EDIT_REASON), reasons[0]);
    assert.ok(!reasons[0].includes('REPEATED'), `#1 must be plain: ${reasons[0]}`);
    for (let i = 1; i < 6; i += 1) {
      assert.ok(reasons[i].includes(`REPEATED: refusal #${i + 1}`), `#${i + 1}: ${reasons[i]}`);
    }
    assert.deepEqual(tracker.snapshot('lead-loop').deniesThisPrompt, { 'self_edit_budget:lib/x.js': 6 });
  });

  test('a worker 5th edit is allowed', async () => {
    tracker.notePrompt('worker-1');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('worker-1');
    const { res, seen } = await driveHook({
      session_id: 'claude-w', ctm_id: 'worker-1', cwd: CWD,
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/x.js` }, permission_mode: 'default',
    }, {
      live: { id: 'worker-1', cwd: CWD, agentRole: 'worker' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', reason: 'auto' }),
    });
    const body = JSON.parse(res.body);
    assert.equal(body.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(seen.decideApproval, 1, 'a worker still runs the normal cascade');
  });

  test('a lead gate command is denied with the reason', async () => {
    const { res, seen } = await driveHook({
      session_id: 'claude-lead', ctm_id: 'lead-2', cwd: CWD,
      tool_name: 'Bash', tool_input: { command: 'bash tools/test-gate.sh --commit' }, permission_mode: 'default',
    }, {
      live: { id: 'lead-2', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
      park: async () => { throw new Error('park must never run for a deny'); },
    });
    const body = JSON.parse(res.body);
    assert.equal(body.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(body.hookSpecificOutput.permissionDecisionReason.startsWith(LONG_REASON), body.hookSpecificOutput.permissionDecisionReason);
    assert.equal(seen.decideApproval, 0);
    assert.equal(seen.ledger[0].reasonCode, 'lead_long_command');
  });

  test('`node packages/ctm/bin/land.js submit` is allowed for a lead', async () => {
    const { res, seen } = await driveHook({
      session_id: 'claude-lead', ctm_id: 'lead-2', cwd: CWD,
      tool_name: 'Bash', tool_input: { command: 'node packages/ctm/bin/land.js submit' }, permission_mode: 'default',
    }, {
      live: { id: 'lead-2', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', reason: 'auto' }),
    });
    const body = JSON.parse(res.body);
    assert.equal(body.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(seen.decideApproval, 1);
  });

  test('with a delegation in this prompt the 5th edit reaches the normal cascade', async () => {
    tracker.notePrompt('lead-3');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('lead-3');
    tracker.noteDelegation('lead-3');
    const { res, seen } = await driveHook({
      session_id: 'claude-l3', ctm_id: 'lead-3', cwd: CWD,
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/x.js` }, permission_mode: 'default',
    }, {
      live: { id: 'lead-3', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', reason: 'auto' }),
    });
    assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(seen.decideApproval, 1);
  });

  test('a deny holds in every permission_mode (never deferred, never bypass-allowed)', async () => {
    for (const mode of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']) {
      const { res, seen } = await driveHook({
        session_id: 'claude-mode', ctm_id: 'lead-mode', cwd: CWD,
        tool_name: 'Bash', tool_input: { command: 'npm test' }, permission_mode: mode,
      }, {
        live: { id: 'lead-mode', cwd: CWD, title: '' },
        decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
        park: async () => { throw new Error(`park must never run for a deny (mode=${mode})`); },
      });
      assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'deny', `mode=${mode}`);
      assert.equal(seen.decideApproval, 0, `mode=${mode}`);
      assert.equal(seen.park, 0, `mode=${mode}`);
    }
  });

  test('an unknown/unresolvable session is never denied', async () => {
    tracker.notePrompt('lead-4');
    for (let i = 0; i < 9; i += 1) tracker.noteEdit('lead-4');
    const { res, seen } = await driveHook({
      session_id: 'claude-unknown', ctm_id: 'lead-4', cwd: CWD,
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/x.js` }, permission_mode: 'default',
    }, {
      live: null,
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', reason: 'auto' }),
    });
    assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(seen.decideApproval, 1);
  });
});

// ---------------------------------------------------------------------------
// A NATIVE sub-agent (Claude Code's Agent tool) is not the lead.
//
// A sub-agent runs inside the parent process, so its tool calls reach THIS same PreToolUse
// approval hook with the LEAD's session_id and resolve to the lead's session. Observed
// a native sub-agent handed a brief had its 5th Edit/Write denied with the LEAD's
// "Self-edit budget (4 per prompt without a delegation) reached" reason — the native lane, the
// fallback whenever routed delegation is down, was refused the exact hand-off the budget asks
// for. The payload carries the sub-agent identity (agent_id / agent_type — see
// lib/api/permissions.js#isSubagentHookPayload for the file:line evidence); a sub-agent call is
// judged as `sessionRole: 'worker'`, so neither the long-command nor the self-edit-budget rule
// applies. Every other rule in the cascade is unchanged.
// ---------------------------------------------------------------------------

describe('handleApprovalHook — a native sub-agent is not the lead', () => {
  beforeEach(() => tracker._resetForTest());

  test('a sub-agent payload is not denied by the self-edit budget; the same call without agent_id still is', async () => {
    tracker.notePrompt('lead-r9a');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('lead-r9a');
    // The sub-agent's Edit — carries `agent_id`, so it is judged as a worker and reaches the normal
    // cascade (which would deny it if the lead-work rule still saw the lead here).
    const sub = await driveHook({
      session_id: 'claude-r9a', ctm_id: 'lead-r9a', cwd: CWD, agent_id: '01example0000000001',
      agent_type: 'general-purpose',
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/approval-hook.js` }, permission_mode: 'default',
    }, {
      live: { id: 'lead-r9a', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', reason: 'auto' }),
      park: async () => { throw new Error('park() must never run for a sub-agent allow'); },
    });
    assert.equal(JSON.parse(sub.res.body).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(sub.seen.decideApproval, 1, 'a sub-agent call still runs the normal approval cascade');
    assert.equal(sub.seen.ledger.length, 0, 'an allowed call writes no deny/ask ledger row');
    // The SAME Edit from the lead (no agent identity) is still the 5th self-edit and denied.
    const lead = await driveHook({
      session_id: 'claude-r9a', ctm_id: 'lead-r9a', cwd: CWD,
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/approval-hook.js` }, permission_mode: 'default',
    }, {
      live: { id: 'lead-r9a', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
      park: async () => { throw new Error('park must never run for a deny'); },
    });
    const body = JSON.parse(lead.res.body);
    assert.equal(body.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(body.hookSpecificOutput.permissionDecisionReason.startsWith(EDIT_REASON), body.hookSpecificOutput.permissionDecisionReason);
    assert.equal(lead.seen.decideApproval, 0, 'a deny short-circuits the approval cascade');
    assert.equal(lead.seen.ledger[0].reasonCode, 'lead_self_edit_budget');
  });

  test('a sub-agent never consumes the lead budget — 3 sub-agent edits leave the lead its full 4, its own 5th is denied', async () => {
    tracker.notePrompt('lead-r9b');
    // Three sub-agent Edits through this same approval seam: each is allowed, each runs the normal
    // cascade, and none of them advances the lead's per-prompt self-edit counter.
    for (let i = 0; i < 3; i += 1) {
      const { res, seen } = await driveHook({
        session_id: 'claude-r9b', ctm_id: 'lead-r9b', cwd: CWD, agent_id: `sub-r9b-${i}`,
        tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/x.js` }, permission_mode: 'default',
      }, {
        live: { id: 'lead-r9b', cwd: CWD, title: '' },
        decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', reason: 'auto' }),
      });
      assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'allow', `sub-agent edit ${i}`);
      assert.equal(seen.decideApproval, 1, `sub-agent edit ${i} runs the normal cascade`);
      assert.equal(tracker.snapshot('lead-r9b').editsThisPrompt, 0, `sub-agent edit ${i} did not advance the lead counter`);
    }
    // The lead's own budget is untouched: four own edits pass …
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('lead-r9b');
    assert.equal(tracker.snapshot('lead-r9b').editsThisPrompt, 4);
    // … and its own 5th is denied, exactly as with no sub-agent in the prompt.
    const fifth = await driveHook({
      session_id: 'claude-r9b', ctm_id: 'lead-r9b', cwd: CWD,
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/x.js` }, permission_mode: 'default',
    }, {
      live: { id: 'lead-r9b', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
      park: async () => { throw new Error('park must never run for a deny'); },
    });
    assert.equal(JSON.parse(fifth.res.body).hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(JSON.parse(fifth.res.body).hookSpecificOutput.permissionDecisionReason.startsWith(EDIT_REASON));
  });

  test('a sub-agent long command is not denied by the lead-work rule; from the lead it still is', async () => {
    const sub = await driveHook({
      session_id: 'claude-r9c', ctm_id: 'lead-r9c', cwd: CWD, agent_id: '01example0000000002',
      agent_type: 'general-purpose',
      tool_name: 'Bash', tool_input: { command: 'bash tools/test-gate.sh --commit' }, permission_mode: 'default',
    }, {
      live: { id: 'lead-r9c', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', reason: 'auto' }),
      park: async () => { throw new Error('park() must never run for a sub-agent allow'); },
    });
    assert.equal(JSON.parse(sub.res.body).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(sub.seen.decideApproval, 1, 'a sub-agent gate run reaches the normal cascade');
    // From the lead (no agent identity) the same command is still the long-command deny.
    const lead = await driveHook({
      session_id: 'claude-r9c', ctm_id: 'lead-r9c', cwd: CWD,
      tool_name: 'Bash', tool_input: { command: 'bash tools/test-gate.sh --commit' }, permission_mode: 'default',
    }, {
      live: { id: 'lead-r9c', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
      park: async () => { throw new Error('park must never run for a deny'); },
    });
    const body = JSON.parse(lead.res.body);
    assert.equal(body.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(body.hookSpecificOutput.permissionDecisionReason.startsWith(LONG_REASON), body.hookSpecificOutput.permissionDecisionReason);
    assert.equal(lead.seen.decideApproval, 0);
    assert.equal(lead.seen.ledger[0].reasonCode, 'lead_long_command');
  });

  test('a main-thread payload that carries no agent identity keeps today\'s behavior (role unchanged)', async () => {
    tracker.notePrompt('lead-r9d');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('lead-r9d');
    const { res, seen } = await driveHook({
      session_id: 'claude-r9d', ctm_id: 'lead-r9d', cwd: CWD,
      tool_name: 'Edit', tool_input: { file_path: `${CWD}/lib/x.js` }, permission_mode: 'default',
    }, {
      live: { id: 'lead-r9d', cwd: CWD, title: '' },
      decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto' }),
      park: async () => { throw new Error('park must never run for a deny'); },
    });
    assert.equal(JSON.parse(res.body).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(seen.decideApproval, 0);
  });
});

// ---------------------------------------------------------------------------
// The Codex seam: decideCodexApprovalRequest + buildCodexApprovalResponse.
// ---------------------------------------------------------------------------

const CODEX_SESSION = { id: 'codex-lead', cwd: CWD, projectRoot: CWD };
const CODEX_AGENT = {
  decideApproval: async () => ({ decision: 'allow', decidedBy: 'auto', blocklistPolicyRevision: 'r1' }),
  getApprovalBlocklistPolicyRevision: () => 'r1',
};

function codexCommand(command) {
  const parsed = parseCodexApprovalRequest('item/commandExecution/requestApproval', {
    itemId: 'item-1', approvalId: 'appr-1', command, cwd: CWD,
  });
  parsed.request = { ...parsed.request, rpcId: 'rpc-1' };
  return parsed;
}

function codexPatch(files) {
  const fileChanges = {};
  for (const file of files) fileChanges[file] = { type: 'update' };
  const parsed = parseCodexApprovalRequest('applyPatchApproval', {
    conversationId: 'c', callId: 'k', cwd: CWD, fileChanges,
  });
  parsed.request = { ...parsed.request, rpcId: 'rpc-2' };
  return parsed;
}

// The SAME target with a DIFFERENT edit each time. The repeat counter keys on the TARGET
// (`denyKey`), not the edit text, so a fresh `old_string` must still escalate.
function codexPatchVariant(files, attempt) {
  const fileChanges = {};
  for (const file of files) fileChanges[file] = { type: 'update', oldString: `line ${attempt}` };
  const parsed = parseCodexApprovalRequest('applyPatchApproval', {
    conversationId: 'c', callId: `k${attempt}`, cwd: CWD, fileChanges,
  });
  parsed.request = { ...parsed.request, rpcId: `rpc-2-${attempt}` };
  return parsed;
}

describe('decideCodexApprovalRequest — at the Codex seam', () => {
  beforeEach(() => tracker._resetForTest());

  test('each long command is declined with the reason reaching the legacy response', async () => {
    for (const { name, command, rule } of LONG_COMMANDS) {
      const result = await decideCodexApprovalRequest({
        request: codexCommand(command), approvalAgent: CODEX_AGENT, session: CODEX_SESSION, sessionId: 'codex-lead',
      });
      assert.equal(typeof result, 'object', `${name}: a deny must carry a payload`);
      assert.equal(result.decision, 'deny', name);
      assert.ok(result.payload.rejection.startsWith(LONG_REASON), `${name}: ${result.payload.rejection}`);
      const wire = buildCodexApprovalResponse(result.decision, 'legacy', result.payload);
      assert.equal(wire.decision.denied.rejection, result.payload.rejection, name);
      assert.ok(wire.decision.denied.rejection.startsWith(LONG_REASON), name);
      assert.equal(rule, policy.decideLeadWork({ toolName: 'Bash', command, cwd: CWD, sessionRole: 'lead', editsThisPrompt: 0 }).rule);
    }
  });

  test('exempt commands are still allowed through the Codex path', async () => {
    for (const { name, command } of ALLOWED_COMMANDS) {
      const result = await decideCodexApprovalRequest({
        request: codexCommand(command), approvalAgent: CODEX_AGENT, session: CODEX_SESSION, sessionId: 'codex-lead',
      });
      assert.equal(result, 'allow', name);
    }
  });

  test('a Codex worker session is never declined', async () => {
    const result = await decideCodexApprovalRequest({
      request: codexCommand('bash tools/test-gate.sh --commit'),
      approvalAgent: CODEX_AGENT,
      session: { ...CODEX_SESSION, agentRole: 'worker' },
      sessionId: 'codex-lead',
    });
    assert.equal(result, 'allow');
  });

  test('four accepted patches count; the 5th non-exempt patch is declined with the reason', async () => {
    for (let i = 0; i < 4; i += 1) {
      const accepted = await decideCodexApprovalRequest({
        request: codexPatch([`${CWD}/lib/file${i}.js`]), approvalAgent: CODEX_AGENT, session: CODEX_SESSION, sessionId: 'codex-lead',
      });
      assert.equal(accepted, 'allow', `patch ${i}`);
    }
    assert.equal(tracker.snapshot('codex-lead').editsThisPrompt, 4, 'accepted patches were counted');
    const denied = await decideCodexApprovalRequest({
      request: codexPatch([`${CWD}/lib/file4.js`]), approvalAgent: CODEX_AGENT, session: CODEX_SESSION, sessionId: 'codex-lead',
    });
    assert.equal(denied.decision, 'deny');
    assert.ok(denied.payload.rejection.startsWith(EDIT_REASON), denied.payload.rejection);
    assert.equal(buildCodexApprovalResponse('deny', 'legacy', denied.payload).decision.denied.rejection, denied.payload.rejection);
  });

  // The proxy seam
  // replays the same loop, and a patch naming SEVERAL paths records exactly ONE denial.
  test('the proxy seam escalates the same loop and records one denial per multi-path patch', async () => {
    tracker.notePrompt('codex-lead');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('codex-lead');
    const reasons = [];
    for (let i = 0; i < 6; i += 1) {
      const result = await decideCodexApprovalRequest({
        request: codexPatchVariant([`${CWD}/lib/x.js`], i),
        approvalAgent: CODEX_AGENT,
        session: CODEX_SESSION,
        sessionId: 'codex-lead',
      });
      assert.equal(result.decision, 'deny', `attempt ${i}`);
      reasons.push(result.payload.rejection);
    }
    assert.ok(reasons[0].startsWith(EDIT_REASON), reasons[0]);
    assert.ok(!reasons[0].includes('REPEATED'), `#1 must be plain: ${reasons[0]}`);
    for (let i = 1; i < 6; i += 1) {
      assert.ok(reasons[i].includes(`REPEATED: refusal #${i + 1}`), `#${i + 1}: ${reasons[i]}`);
    }
    assert.deepEqual(tracker.snapshot('codex-lead').deniesThisPrompt, { 'self_edit_budget:lib/x.js': 6 });
    // A multi-path patch records only the FIRST denying path — never one denial per path.
    const multi = await decideCodexApprovalRequest({
      request: codexPatch([`${CWD}/lib/a.js`, `${CWD}/lib/b.js`]),
      approvalAgent: CODEX_AGENT,
      session: CODEX_SESSION,
      sessionId: 'codex-lead',
    });
    assert.equal(multi.decision, 'deny');
    assert.deepEqual(tracker.snapshot('codex-lead').deniesThisPrompt, {
      'self_edit_budget:lib/x.js': 6, 'self_edit_budget:lib/a.js': 1,
    });
  });

  test('a non-exempt path alongside an exempt one still declines; an all-exempt patch passes', async () => {
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('codex-lead');
    const mixed = await decideCodexApprovalRequest({
      request: codexPatch([`${CWD}/docs/plan.md`, `${CWD}/lib/x.js`]), approvalAgent: CODEX_AGENT, session: CODEX_SESSION, sessionId: 'codex-lead',
    });
    assert.equal(mixed.decision, 'deny', 'ANY non-exempt path past the budget declines the patch');
    tracker.notePrompt('codex-lead');
    for (let i = 0; i < 8; i += 1) tracker.noteEdit('codex-lead');
    const allExempt = await decideCodexApprovalRequest({
      request: codexPatch([`${CWD}/docs/plan.md`, `${CWD}/notes.md`]), approvalAgent: CODEX_AGENT, session: CODEX_SESSION, sessionId: 'codex-lead',
    });
    assert.equal(allExempt, 'allow');
  });

  test('the 5th patch is allowed when the prompt launched a worker (DB fallback)', async () => {
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('codex-lead');
    tracker.configure({ dbModule: { listLiveWorkerSessions: () => [{ parent_ctm_session_id: 'codex-lead', created_at: new Date(Date.now() + 1000).toISOString() }] } });
    const allowed = await decideCodexApprovalRequest({
      request: codexPatch([`${CWD}/lib/x.js`]), approvalAgent: CODEX_AGENT, session: CODEX_SESSION, sessionId: 'codex-lead',
    });
    assert.equal(allowed, 'allow');
  });
});

// ---------------------------------------------------------------------------
// (Codex parity via native hooks):
// the FOURTH seam — Codex's native hooks.
//
// Codex 0.167.0 runs `PreToolUse` hooks and reads their stdout, and CTM installs
// bin/codex-lead-work-hook.js as that hook (lib/agent-hooks-codex-toml.js#CODEX_HOOK_BINS). The
// hook POSTs to the loopback-only route `POST /hook/codex/pre-tool-use`, which answers the SAME
// decideLeadWork decision the Claude seam answers; the counting rides the PostToolUse stream CTM
// already receives at /hook/codex/stop. Before this, a Codex lead got neither the deny nor any
// count unless the opt-in app-server approval proxy was in `canary` mode.
// ---------------------------------------------------------------------------

// The Codex tool names the route maps onto the policy's own names.
const CODEX_SHELL = 'shell';
const CODEX_PATCH = 'apply_patch';

let codexSessions = {};

/** The CTM session map the route resolves `ctm_id` through (the injected getSession seam). */
function codexDeps(seen, overrides = {}) {
  return {
    isLocalhost: () => true,
    telemetryReceiver: { hookCodexStop: () => {} },
    observeHookCwd: () => {},
    observeWorkspaceActivity: () => {},
    recordSessionDiagnostic: (id, kind, details) => seen.diagnostics.push({ id, kind, details }),
    dbModule: { listLiveWorkerSessions: () => [], recordSessionEditPath: () => {} },
    getSession: (id) => codexSessions[id] || null,
    ...overrides,
  };
}

function requestStub(body) {
  return {
    headers: {},
    on(event, cb) { if (event === 'data') cb(body); if (event === 'end') cb(); },
  };
}

/** Drive the PreToolUse route handler and return the parsed answer + the diagnostics it wrote. */
function drivePreToolUse(payload, overrides = {}) {
  const seen = { diagnostics: [] };
  ingressApi.configure(codexDeps(seen, overrides));
  const res = responseRecorder();
  ingressApi.handleCodexPreToolUse(requestStub(JSON.stringify(payload)), res, new URL('http://localhost/hook/codex/pre-tool-use'));
  return { answer: res.body ? JSON.parse(res.body) : null, status: res.status, seen };
}

/** Drive the PostToolUse counting feed (`/hook/codex/stop`) exactly as Codex does. */
function drivePostToolUse(payload, overrides = {}) {
  const seen = { diagnostics: [] };
  ingressApi.configure(codexDeps(seen, overrides));
  const res = responseRecorder();
  ingressApi.handleCodexHook(requestStub(JSON.stringify(payload)), res, new URL('http://localhost/hook/codex/stop'));
  return { status: res.status, seen };
}

const codexPatchPayload = (file, turn = 'turn-1', extra = {}) => ({
  ctm_id: 'codex-lead', session_id: 'thread-1', turn_id: turn, cwd: CWD,
  tool_name: CODEX_PATCH, command: '', patch_paths: [file], ...extra,
});
const codexPostToolUse = (toolName, turn = 'turn-1', extra = {}) => ({
  ctm_id: 'codex-lead', session_id: 'thread-1', turn_id: turn, cwd: CWD, hook_event_name: 'PostToolUse', tool_name: toolName, ...extra,
});

describe('the Codex PreToolUse route (for a Codex lead)', () => {
  beforeEach(() => {
    tracker._resetForTest();
    ingressApi._resetCodexTurnBoundaryForTest();
    codexSessions = {
      'codex-lead': { id: 'codex-lead', cwd: CWD },
      'codex-worker': { id: 'codex-worker', cwd: CWD, agentRole: 'worker' },
    };
  });

  test('the 5th apply_patch of a prompt with no delegation is denied with the unchanged reason, one diagnostic, no command text', () => {
    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(drivePreToolUse(codexPatchPayload(`lib/file${i}.js`)).answer, { decision: 'allow' }, `patch ${i}`);
      drivePostToolUse(codexPostToolUse(CODEX_PATCH));
    }
    assert.equal(tracker.snapshot('codex-lead').editsThisPrompt, 4, 'the PostToolUse stream counted four self-edits');
    const fifth = drivePreToolUse(codexPatchPayload('lib/file4.js', 'turn-1', { command: 'apply_patch lib/file4.js' }));
    assert.equal(fifth.answer.decision, 'deny');
    assert.ok(fifth.answer.reason.startsWith(EDIT_REASON), fifth.answer.reason);
    assert.equal(fifth.status, 200, 'the route answers 200 with a decision body');
    assert.equal(fifth.seen.diagnostics.length, 1, 'exactly one diagnostic per deny');
    const [diag] = fifth.seen.diagnostics;
    assert.equal(diag.id, 'codex-lead');
    assert.equal(diag.kind, 'approval-hook');
    assert.equal(diag.details.reasonCode, 'lead_self_edit_budget');
    assert.equal(diag.details.route, 'deny');
    assert.equal(diag.details.decidedBy, 'policy');
    assert.equal(diag.details.tool, CODEX_PATCH);
    assert.doesNotMatch(JSON.stringify(diag.details), /apply_patch lib\/file4\.js/, 'the command text is never stored');
    assert.doesNotMatch(JSON.stringify(diag.details), /file4\.js/, 'nor a patch path');
  });

  test('a gate command (`bash tools/test-gate.sh --commit`) is denied with LONG_COMMAND_REASON and reasonCode lead_long_command', () => {
    const gate = drivePreToolUse({
      ctm_id: 'codex-lead', session_id: 'thread-1', turn_id: 'turn-1', cwd: CWD,
      tool_name: CODEX_SHELL, command: 'bash tools/test-gate.sh --commit', patch_paths: [],
    });
    assert.equal(gate.answer.decision, 'deny');
    assert.ok(gate.answer.reason.startsWith(LONG_REASON), gate.answer.reason);
    assert.equal(gate.seen.diagnostics.length, 1);
    assert.equal(gate.seen.diagnostics[0].details.reasonCode, 'lead_long_command');
    assert.doesNotMatch(JSON.stringify(gate.seen.diagnostics[0].details), /test-gate\.sh/, 'the command text is never stored');
  });

  // The SAME loop
  // through the Codex PreToolUse route — one denial per call, escalated once the SAME target has
  // been refused before in this turn.
  test('the Codex PreToolUse route escalates repeat refusals of one target in one turn', () => {
    // Open the turn with one allowed patch (the turn id is Codex's only per-prompt edge), then
    // count four self-edits so the next patch is over budget.
    assert.deepEqual(drivePreToolUse(codexPatchPayload('lib/open.js', 'turn-loop')).answer, { decision: 'allow' });
    for (let i = 0; i < 4; i += 1) drivePostToolUse(codexPostToolUse(CODEX_PATCH, 'turn-loop'));
    assert.equal(tracker.snapshot('codex-lead').editsThisPrompt, 4, 'four edits counted');

    const reasons = [];
    for (let i = 0; i < 6; i += 1) {
      const answer = drivePreToolUse(codexPatchPayload('lib/x.js', 'turn-loop', { old_string: `variant ${i}` })).answer;
      assert.equal(answer.decision, 'deny', `attempt ${i}`);
      reasons.push(answer.reason);
    }
    assert.ok(reasons[0].startsWith(EDIT_REASON), reasons[0]);
    assert.ok(!reasons[0].includes('REPEATED'), `#1 must be plain: ${reasons[0]}`);
    for (let i = 1; i < 6; i += 1) {
      assert.ok(reasons[i].includes(`REPEATED: refusal #${i + 1}`), `#${i + 1}: ${reasons[i]}`);
    }
    assert.deepEqual(tracker.snapshot('codex-lead').deniesThisPrompt, { 'self_edit_budget:lib/x.js': 6 });
  });

  test('a MENTION of a gate path (`cat tools/test-gate.sh`) is allowed', () => {
    const mention = drivePreToolUse({
      ctm_id: 'codex-lead', session_id: 'thread-1', turn_id: 'turn-1', cwd: CWD,
      tool_name: CODEX_SHELL, command: 'cat tools/test-gate.sh', patch_paths: [],
    });
    assert.deepEqual(mention.answer, { decision: 'allow' });
    assert.deepEqual(mention.seen.diagnostics, []);
  });

  test('a WORKER session is never denied — not past the budget, not for a gate', () => {
    tracker.notePrompt('codex-worker');
    for (let i = 0; i < 9; i += 1) tracker.noteEdit('codex-worker');
    const patch = drivePreToolUse({
      ctm_id: 'codex-worker', session_id: 'thread-w', turn_id: 'turn-1', cwd: CWD,
      tool_name: CODEX_PATCH, command: '', patch_paths: ['lib/x.js'],
    });
    assert.deepEqual(patch.answer, { decision: 'allow' });
    const gate = drivePreToolUse({
      ctm_id: 'codex-worker', session_id: 'thread-w', turn_id: 'turn-1', cwd: CWD,
      tool_name: CODEX_SHELL, command: 'bash tools/test-gate.sh --commit', patch_paths: [],
    });
    assert.deepEqual(gate.answer, { decision: 'allow' });
    assert.deepEqual(gate.seen.diagnostics, []);
  });

  test('a native sub-agent payload (agent_id) is worker work — never denied', () => {
    tracker.notePrompt('codex-lead');
    for (let i = 0; i < 9; i += 1) tracker.noteEdit('codex-lead');
    const sub = drivePreToolUse(codexPatchPayload('lib/x.js', 'turn-1', { agent_id: 'a1', agent_type: 'general-purpose' }));
    assert.deepEqual(sub.answer, { decision: 'allow' });
  });

  test('a delegation in the prompt lifts the edit budget (PostToolUse proof of a launched worker)', () => {
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('codex-lead');
    tracker.notePrompt('codex-lead');
    for (let i = 0; i < 4; i += 1) tracker.noteEdit('codex-lead');
    drivePostToolUse(codexPostToolUse('mcp__memda__memda_delegate_implementation', 'turn-1', {
      tool_response: { content: [{ type: 'text', text: '{"ctm_session_id":"worker-9"}' }] },
    }));
    assert.equal(tracker.snapshot('codex-lead').promptHasDelegation, true);
    const fifth = drivePreToolUse(codexPatchPayload('lib/file4.js'));
    assert.deepEqual(fifth.answer, { decision: 'allow' }, 'a delegated prompt is not budget-denied');
  });

  test('a new Codex turn opens a new prompt — the budget resets on the turn id', () => {
    for (let i = 0; i < 4; i += 1) {
      drivePreToolUse(codexPatchPayload(`lib/file${i}.js`, 'turn-1'));
      drivePostToolUse(codexPostToolUse(CODEX_PATCH, 'turn-1'));
    }
    assert.equal(drivePreToolUse(codexPatchPayload('lib/file4.js', 'turn-1')).answer.decision, 'deny');
    // Codex's only per-prompt edge on this path is the turn id (no UserPromptSubmit reaches CTM).
    assert.deepEqual(drivePreToolUse(codexPatchPayload('lib/file5.js', 'turn-2')).answer, { decision: 'allow' });
    assert.equal(tracker.snapshot('codex-lead').editsThisPrompt, 0, 'the new turn reset the counter');
  });

  test('in canary mode the route answers allow and feeds NOTHING — one patch advances the count once in default mode and zero times in canary', () => {
    const saved = process.env.CTM_CODEX_APPSERVER_READINESS;
    try {
      // Default mode: the PreToolUse answer + the PostToolUse hook advance the counter exactly once.
      drivePreToolUse(codexPatchPayload('lib/x.js'));
      drivePostToolUse(codexPostToolUse(CODEX_PATCH));
      assert.equal(tracker.snapshot('codex-lead').editsThisPrompt, 1, 'default mode counts the patch once');
      tracker._resetForTest();
      ingressApi._resetCodexTurnBoundaryForTest();
      for (let i = 0; i < 9; i += 1) tracker.noteEdit('codex-lead');
      // Canary: the app-server approval proxy is the only decider AND the only noteEdit caller
      // (lib/codex-approval-proxy-runtime.js:121), so this hook path must answer allow and count nothing.
      process.env.CTM_CODEX_APPSERVER_READINESS = 'proxy-canary';
      const gate = drivePreToolUse({
        ctm_id: 'codex-lead', session_id: 'thread-1', turn_id: 'turn-9', cwd: CWD,
        tool_name: CODEX_SHELL, command: 'bash tools/test-gate.sh --commit', patch_paths: [],
      });
      assert.deepEqual(gate.answer, { decision: 'allow' }, 'canary answers allow through the hook path');
      assert.deepEqual(gate.seen.diagnostics, [], 'and writes no deny diagnostic');
      drivePostToolUse(codexPostToolUse(CODEX_PATCH, 'turn-9'));
      assert.equal(tracker.snapshot('codex-lead').editsThisPrompt, 9, 'the hook path added no count in canary mode');
    } finally {
      if (saved === undefined) delete process.env.CTM_CODEX_APPSERVER_READINESS;
      else process.env.CTM_CODEX_APPSERVER_READINESS = saved;
    }
  });

  test('an unresolvable Codex session is never denied (fail open, like the Claude seam)', () => {
    tracker.notePrompt('codex-unknown');
    for (let i = 0; i < 9; i += 1) tracker.noteEdit('codex-unknown');
    const gate = drivePreToolUse({
      ctm_id: 'codex-unknown', session_id: 'thread-x', turn_id: 'turn-1', cwd: CWD,
      tool_name: CODEX_SHELL, command: 'bash tools/test-gate.sh --commit', patch_paths: [],
    });
    assert.deepEqual(gate.answer, { decision: 'allow' });
  });

  test('the route is loopback-only, exactly like /hook/codex/stop', () => {
    const gate = drivePreToolUse({
      ctm_id: 'codex-lead', session_id: 'thread-1', turn_id: 'turn-1', cwd: CWD,
      tool_name: CODEX_SHELL, command: 'bash tools/test-gate.sh --commit', patch_paths: [],
    }, { isLocalhost: () => false });
    assert.equal(gate.status, 403);
    assert.deepEqual(gate.answer, { error: 'localhost only' });
    assert.deepEqual(gate.seen.diagnostics, [], 'nothing is decided for a non-loopback caller');
  });
});

describe('bin/codex-lead-work-hook.js', () => {
  const BIN = require.resolve('../bin/codex-lead-work-hook.js');

  function startHookServer(onRequest) {
    return new Promise((resolve) => {
      const sockets = new Set();
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => onRequest(req, res, body));
      });
      server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
      server.listen(0, '127.0.0.1', () => resolve({
        port: server.address().port,
        close: () => { for (const socket of sockets) socket.destroy(); return new Promise((done) => server.close(() => done())); },
      }));
    });
  }

  // ASYNC spawn on purpose: the fixture server lives in THIS process, so a synchronous spawn would
  // block the very event loop that has to answer the bin.
  function runBin(port, payload) {
    return new Promise((resolve) => {
      const child = execFile(process.execPath, [BIN, String(port), 'PreToolUse'], {
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, CTM_SESSION_ID: 'ctm-codex-1', CODEX_THREAD_ID: 'thread-abc' },
      }, (error, stdout) => {
        resolve({ stdout, status: error && typeof error.code === 'number' ? error.code : (error ? -1 : 0) });
      });
      child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  }

  const PATCH_INPUT = {
    hook_event_name: 'PreToolUse',
    session_id: 'thread-abc',
    turn_id: 'turn-7',
    cwd: '/proj/repo',
    tool_name: 'apply_patch',
    tool_input: {
      input: ['*** Begin Patch', '*** Update File: src/app/server.js', '*** Add File: docs/new.md', '*** End Patch'].join('\n'),
    },
  };

  test('a deny prints EXACTLY the PreToolUse wire on stdout and exits 0', async () => {
    let posted = null;
    const server = await startHookServer((req, res, body) => {
      posted = { url: req.url, body: JSON.parse(body) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ decision: 'deny', reason: policy.SELF_EDIT_REASON }));
    });
    try {
      const run = await runBin(server.port, PATCH_INPUT);
      assert.equal(run.status, 0, 'exit 0');
      assert.equal(run.stdout, `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: policy.SELF_EDIT_REASON,
        },
      })}\n`, 'stdout is exactly the Codex PreToolUse deny wire');
      // The session identity the bin sends (the fields CTM resolves the lead through).
      assert.equal(posted.url, '/hook/codex/pre-tool-use');
      assert.equal(posted.body.ctm_id, 'ctm-codex-1');
      assert.equal(posted.body.session_id, 'thread-abc');
      assert.equal(posted.body.tool_name, 'apply_patch');
      assert.equal(posted.body.cwd, '/proj/repo');
      assert.equal(posted.body.turn_id, 'turn-7');
      assert.deepEqual(posted.body.patch_paths, ['src/app/server.js', 'docs/new.md']);
      assert.equal(posted.body.command, '');
    } finally {
      await server.close();
    }
  });

  test('an allow prints NOTHING and exits 0', async () => {
    let posted = null;
    const server = await startHookServer((req, res, body) => {
      posted = { url: req.url, body: JSON.parse(body) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ decision: 'allow' }));
    });
    try {
      const run = await runBin(server.port, PATCH_INPUT);
      assert.equal(run.status, 0);
      assert.equal(run.stdout, '', 'no output on allow');
      assert.ok(posted, 'the bin really did reach CTM (the empty stdout is an allow, not a failure)');
    } finally {
      await server.close();
    }
  });

  test('a non-200, a malformed payload and an unreachable CTM are all silent exit 0 (fail open)', async () => {
    const server = await startHookServer((req, res) => { res.writeHead(500).end('{"error":"boom"}'); });
    try {
      const non200 = await runBin(server.port, PATCH_INPUT);
      assert.equal(non200.status, 0);
      assert.equal(non200.stdout, '', 'a non-200 is no opinion');
      const malformed = await runBin(server.port, '{not json');
      assert.equal(malformed.status, 0);
      assert.equal(malformed.stdout, '', 'a malformed payload is no opinion');
    } finally {
      await server.close();
    }
    // A port the OS just handed out and nothing binds: ECONNREFUSED is the CTM-down case.
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const deadPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const refused = await runBin(deadPort, PATCH_INPUT);
    assert.equal(refused.status, 0);
    assert.equal(refused.stdout, '', 'an unreachable CTM is no opinion');
  });

  test('a CTM that never answers is dropped at the 1.5 s budget — silent, exit 0', async () => {
    const server = await startHookServer(() => { /* never respond */ });
    try {
      const run = await runBin(server.port, PATCH_INPUT);
      // status 0 (not -1) proves the bin ended itself: an execFile timeout kill reports a signal, never exit 0.
      assert.equal(run.status, 0, 'the bin, not the execFile timeout, ended it');
      assert.equal(run.stdout, '', 'a hung CTM is no opinion');
    } finally {
      await server.close();
    }
  });

  // ── The ARGV-form command (found by a live probe) ───────────────────────
  // A provider build may send `tool_input.command` as an ARGV ARRAY, e.g.
  // `["bash","-lc","bash tools/test-gate.sh --commit"]`. Joining it into one string lost the gate
  // deny: lib/lead-work-policy.js#_inlineScript unwraps `bash -lc <script>` by taking exactly the
  // ONE token after `-lc`, and in the joined string that token was the program `bash` itself, so
  // the clause matched no long-command rule. commandFromInput now hands the policy the script.
  //
  // The fixture CTM answers with the REAL decision (lib/api/ingress.js#codexLeadWorkDecision, the
  // pure function the /hook/codex/pre-tool-use route answers with), so the bin's own plain-payload
  // shape, its commandFromInput argv handling and its deny wire are what the assertions cover.
  const LEAD_CTM_ID = 'ctm-codex-1'; // the CTM_SESSION_ID runBin exports below

  function startDecisionServer() {
    const posted = [];
    const seen = { diagnostics: [] };
    ingressApi.configure(codexDeps(seen, {
      getSession: (id) => (id === LEAD_CTM_ID ? { id, cwd: CWD } : null),
    }));
    return startHookServer((req, res, body) => {
      const payload = JSON.parse(body);
      posted.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ingressApi.codexLeadWorkDecision(payload)));
    }).then((server) => ({ ...server, posted }));
  }

  const argvPayload = (command) => ({
    hook_event_name: 'PreToolUse',
    session_id: 'thread-abc',
    turn_id: 'turn-argv',
    cwd: '/proj/repo',
    tool_name: 'exec_command',
    tool_input: { command },
  });

  beforeEach(() => {
    tracker._resetForTest();
    ingressApi._resetCodexTurnBoundaryForTest();
  });

  test('an argv-form gate command is DENIED — the -lc script, not the joined string, reaches the policy', async () => {
    const server = await startDecisionServer();
    try {
      const run = await runBin(server.port, argvPayload(['bash', '-lc', 'bash tools/test-gate.sh --commit']));
      assert.equal(run.status, 0, 'exit 0');
      assert.equal(server.posted.length, 1, 'the bin reached CTM');
      assert.equal(server.posted[0].command, 'bash tools/test-gate.sh --commit', 'the -lc script is the command CTM judges');
      assert.equal(server.posted[0].tool_name, 'exec_command');
      // The reason is now composed (prefix + `(rule: <rule>)` + the retry sentence), so the
      // exact wire is built from the policy's own prefix rather than the bare prefix alone.
      const expectedReason = `${LONG_REASON} (rule: test-gate) Retrying this command is refused the same way.`;
      assert.equal(run.stdout, `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: expectedReason,
        },
      })}\n`, 'the gate deny reaches Codex');
    } finally {
      await server.close();
    }
  });

  test('an argv-form plain command (["bash","-lc","git status"]) is allowed', async () => {
    const server = await startDecisionServer();
    try {
      const run = await runBin(server.port, argvPayload(['bash', '-lc', 'git status']));
      assert.equal(run.status, 0);
      assert.equal(server.posted[0].command, 'git status', 'the -lc script is what executes');
      assert.equal(run.stdout, '', 'an allow prints nothing');
    } finally {
      await server.close();
    }
  });

  test('a non-shell argv (["git","status"]) keeps today\'s joined form', async () => {
    const server = await startDecisionServer();
    try {
      const run = await runBin(server.port, argvPayload(['git', 'status']));
      assert.equal(run.status, 0);
      assert.equal(server.posted[0].command, 'git status', 'a non-shell argv is joined exactly as before');
      assert.equal(run.stdout, '');
    } finally {
      await server.close();
    }
  });
});
