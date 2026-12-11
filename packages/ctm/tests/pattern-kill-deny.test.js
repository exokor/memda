'use strict';

// The pattern-kill rule (lib/lead-work-policy.js#patternKillDenial).
//
// Failure mode under test: a worker stopped OTHER sessions' work by selecting their processes by name
//   ps -eo pid,args | grep -E "…" | grep -v grep | awk '{print $1}' | xargs kill
// and SIGTERMed them. Every session on this host shares ONE pid space, so a kill whose pid list is
// chosen by NAME or PATTERN is never scoped to the caller's own work. The rule therefore refuses
// those shapes outright, for every session — it is NOT the session-budget rule and never reads a session
// role, because a worker's pattern-kill is exactly as destructive as a lead's — and its reason names
// the explicit-pid alternative.
//
// The deny/allow tables below are the pure-function contract, so this file stays in the unit tier.
// The two seams that SERVE the rule -- the Claude menu route and the Codex PreToolUse route -- are
// pinned end-to-end in the integration tier, which spawns both real hook bins (the "pattern-kill" tests
// in tests-integration/status-hook-routes.test.js).
//
// @test-inputs: ../lib/lead-work-policy.js

const { test } = require('node:test');
const assert = require('node:assert/strict');

const policy = require('../lib/lead-work-policy');

const bash = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

// Every name/pattern spelling the rule must refuse.
const DENY_COMMANDS = [
  ['a pattern-kill pipeline', `ps -eo pid,args | grep -E "worker-a.js|install-b.sh" | grep -v grep | awk '{print $1}' | xargs kill`],
  ['pkill', 'pkill -f bounded.js'],
  ['killall', 'killall node'],
  ['pkill after a ;', 'cd /tmp; pkill -f x'],
  ['pkill after &&', 'true && pkill -f x'],
  ['pkill after a pipe', 'echo x | pkill -f x'],
  ['pkill inside a command substitution', 'echo "$(pkill -f x)"'],
  ['pkill inside backticks', 'echo `pkill -f x`'],
  ['pkill after sudo', 'sudo pkill -f x'],
  ['pkill behind a wrapper flag', 'sudo -u someone pkill -f x'],
  ['pkill inside a shell -c script', `bash -c "pkill -f x"`],
  ['pkill inside an ssh command string', `ssh host "pkill -f x"`],
  ['pkill inside an ssh string after ssh options', `ssh -p 2222 host "sudo pkill -f x"`],
  ['pgrep fed into xargs kill', 'pgrep -f node | xargs kill'],
  ['ps fed into xargs kill', `ps -eo pid,args | awk '{print $1}' | xargs kill`],
  ['kill with a substituted name lookup', 'kill $(pgrep -f node)'],
  ['kill with a substituted pipeline', 'kill $(ps aux | grep node)'],
  ['kill that names nothing', 'ps aux | grep node | kill -9'],
  ['lsof fed into xargs kill', 'lsof -t /var/run/x | xargs kill'],
  ['fuser -k', 'fuser -k 8080/tcp'],
  ['fuser -n tcp -k', 'fuser -n tcp -k 80'],
  ['Stop-Process -Name', 'Stop-Process -Name node'],
  ['Get-Process piped to Stop-Process', 'Get-Process node | Stop-Process'],
  ['taskkill /IM', 'taskkill /IM node.exe'],
  ['Stop-Process -Name through ssh', `ssh host "Stop-Process -Name node"`],
  ['Stop-Process -Name through PowerShell', `powershell -Command "Stop-Process -Name node"`],
  ['taskkill /IM through cmd', 'cmd.exe /c taskkill /IM node.exe'],
  // A pid list DERIVED inside a loop is still name-selected: the operand is a variable, so the rule
  // reads where the LIST came from. `pgrep … | while read p` and `for p in $(pgrep …)` are the
  // same shape written as a loop, and the loop hides nothing from it.
  ['pgrep piped into a while-read loop', 'pgrep -f x | while read p; do kill $p; done'],
  ['ps|grep|awk piped into a while-read loop', `ps aux | grep foo | awk '{print $2}' | while read p; do kill -9 "$p"; done`],
  ['for over a pgrep substitution', 'for p in $(pgrep x); do kill $p; done'],
  ['for over a ps|grep|awk substitution', `for p in $(ps -eo pid,args | grep foo | awk '{print $1}'); do kill $p; done`],
  ['for over a braced, quoted loop variable', 'for p in $(pgrep x); do kill "${p}"; done'],
  ['while-read loop fed by a process substitution', 'while read p; do kill "$p"; done < <(pgrep -f x)'],
  ['until-read loop fed by a process substitution', `until read p; do kill $p; done < <(ps aux | grep foo)`],
  ['the loop variable negated (its whole process group)', 'pgrep -f x | while read p; do kill -9 -- -$p; done'],
  ['a wrapper inside a name-fed loop body', `for p in $(ps aux | grep x | awk '{print $1}'); do sudo kill -9 $p; done`],
  ['a name-fed loop inside a shell -c script', `bash -c "for p in \\$(pgrep x); do kill \\$p; done"`],
  ['a name-fed loop inside a single-quoted -c script', `bash -c 'for p in $(pgrep x); do kill $p; done'`],
  ['xargs -r kill fed by ps', `ps aux | grep x | awk '{print $1}' | xargs -r kill`],
];

// Every explicit-pid spelling the rule must let through.
const ALLOW_COMMANDS = [
  ['kill with a numeric pid', 'kill 4321'],
  ['kill -9 with several numeric pids', 'kill -9 4321 8765'],
  ['kill with a quoted variable', 'kill "$PID"'],
  ['kill with a braced variable', 'kill ${PID}'],
  ['kill with a pid-file read', 'kill "$(cat run/session.pid)"'],
  ['kill -0 probe', 'kill -0 4321'],
  ['kill -s with a signal name', 'kill -s TERM 4321'],
  ['kill -l lists signals', 'kill -l'],
  ['Stop-Process -Id', 'Stop-Process -Id 4321'],
  ['taskkill /PID', 'taskkill /PID 4321'],
  ['read-only ps', 'ps -eo pid,args'],
  ['read-only pgrep', 'pgrep -af node'],
  ['read-only ss', 'ss -ltnp'],
  ['read-only lsof', 'lsof -i :3456'],
  ['fuser without -k', 'fuser -v 8080/tcp'],
  ['docker kill names a container', 'docker kill web'],
  ['a pattern word inside a text read', 'grep -rn pkill lib'],
  // The agent's OWN job, pid or process group is explicit too: `%<job>`, `$!`, a negative number, and
  // `--` is only the operand separator.
  ['kill a job spec', 'kill %1'],
  ['kill the last background pid', 'kill $!'],
  ['kill a process group by variable', 'kill -- -$PGID'],
  ['kill a process group after a signal flag', 'kill -TERM -- -12345'],
  ['kill -9 a process group', 'kill -9 -- -12345'],
  ['kill a job spec after -s', 'kill -s KILL %2'],
  ['kill this shell itself', 'kill $$'],
  ['two job specs at once', 'kill %1 %2'],
  // A pid list that comes from a FILE was named by the caller, not selected by name.
  ['for over a pid file read', 'for p in $(cat pids.txt); do kill $p; done'],
  ['while-read loop over a pid file', 'while read p; do kill $p; done < .briefs/x/pids.txt'],
  ['while-read loop over a pid file inside a -c script', `bash -c 'while read p; do kill $p; done < x.pids'`],
  // A loop that reads a name-selected list but stops an EXPLICIT pid is not a pattern kill.
  ['name-fed loop whose body kills an explicit pid', 'pgrep -f x | while read p; do kill 4321; done'],
];

test('every name/pattern kill is refused with the explicit-pid reason, and every explicit pid is allowed', () => {
  for (const [label, command] of DENY_COMMANDS) {
    assert.equal(policy.patternKillDenial(bash(command)), policy.PATTERN_KILL_REASON, label);
  }
  for (const [label, command] of ALLOW_COMMANDS) {
    assert.equal(policy.patternKillDenial(bash(command)), null, label);
  }
  // The reason is one line and names the alternative the agent has to reach for instead.
  assert.ok(!policy.PATTERN_KILL_REASON.includes('\n'));
  assert.match(policy.PATTERN_KILL_REASON, /explicit numeric pid/);
  assert.match(policy.PATTERN_KILL_REASON, /TaskStop/);
});

test('the rule is role-free and never fires outside a Bash PreToolUse call', () => {
  // A worker is refused exactly like a lead: no role is read.
  assert.equal(policy.patternKillDenial({ ...bash('pkill -f x'), session_role: 'worker' }), policy.PATTERN_KILL_REASON);
  assert.equal(policy.patternKillDenial({ ...bash('pkill -f x'), session_role: 'lead' }), policy.PATTERN_KILL_REASON);
  // A non-Bash tool whose input merely carries a `command` string is not a shell launch.
  assert.equal(policy.patternKillDenial({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { command: 'pkill -f x' } }), null);
  // Nor is any other hook event, and a malformed hook is an allow, never a throw.
  assert.equal(policy.patternKillDenial({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'pkill -f x' } }), null);
  assert.equal(policy.patternKillDenial(null), null);
  assert.equal(policy.patternKillDenial([]), null);
  assert.equal(policy.patternKillDenial({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }), null);
});
