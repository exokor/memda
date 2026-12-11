'use strict';
// The deterministic system-scope floor.
//
// A clause whose first token (after leading `NAME=value` assignments) is a
// privilege wrapper (`sudo`, `doas`, `pkexec`, `run0`), or whose resolved head is
// a system-mutating tool (`apt-get`, `systemctl`, `launchctl`, …), is
// `systemScope`. Any systemScope clause forces the bash heuristic's
// `heuristicScope` to at least 'out_of_scope', so a model that mislabels an
// off-goal system install as `in_scope_write` can no longer make it "safe":
// lib/auto-approval-verifier.js's decidePause lifts in_scope_write/read_only to
// out_of_scope_write when the heuristic says 'out_of_scope'.
//
// The change is escalation-only — 'protected' still wins, and an ordinary
// command keeps exactly the scope it had before.

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  isSystemScopeClause, createClauseScopeWalker, scopeOfCommand,
  PRIVILEGE_WRAPPERS, SYSTEM_MUTATION_HEADS,
} = require('../lib/approval-scope');
const { splitClauses } = require('../lib/approval-clause-policy');
const { reviewWithHeuristics } = require('../approval-agent');
const { decidePause } = require('../lib/auto-approval-verifier');

const CWD = '/Users/example-alice/ws/example-web';
const review = (command) => reviewWithHeuristics({ toolName: 'Bash command', command, warning: '', cwd: CWD, worktreeRoot: CWD });

describe('isSystemScopeClause', () => {
  it('is true for privilege wrappers and system-mutating heads', () => {
    const cases = [
      'sudo -n apt-get install -y x',
      'apt-get install x',
      'FOO=1 sudo ls',
      'doas pacman -S x',
      'systemctl enable --now ssh',
      'launchctl kickstart -k gui/501/x',
      '/usr/bin/sudo -n dpkg -i a.deb',
    ];
    for (const cmd of cases) assert.equal(isSystemScopeClause(cmd), true, cmd);
  });

  it('is false for ordinary project commands — including sudo/apt-get used as arguments', () => {
    const cases = ['npm install', 'pip install -e .', 'ls /etc', 'git status', 'echo sudo', 'cat apt-get.log'];
    for (const cmd of cases) assert.equal(isSystemScopeClause(cmd), false, cmd);
  });

  it('the two sets carry the documented members', () => {
    for (const w of ['sudo', 'doas', 'pkexec', 'run0']) assert.ok(PRIVILEGE_WRAPPERS.has(w), w);
    for (const h of ['apt-get', 'dpkg', 'systemctl', 'launchctl', 'apparmor_parser']) assert.ok(SYSTEM_MUTATION_HEADS.has(h), h);
  });

  it('createClauseScopeWalker().next() surfaces systemScope per clause', () => {
    const w = createClauseScopeWalker({ cwd: CWD });
    const system = w.next('sudo -n apt-get install -y apparmor-profiles apparmor-utils');
    assert.equal(system.systemScope, true);
    assert.equal(system.head, 'apt-get'); // unchanged: headOf still sees through sudo
    const plain = w.next('npm install');
    assert.equal(plain.systemScope, false);
  });
});

describe('the incident command carries the floor', () => {
  it('sudo -n apt-get install -y apparmor-profiles apparmor-utils → out_of_scope', () => {
    assert.equal(review('sudo -n apt-get install -y apparmor-profiles apparmor-utils').heuristicScope, 'out_of_scope');
  });

  it('the same install without a wrapper reaches the clause loop and is out_of_scope too', () => {
    assert.equal(review('apt-get install -y apparmor-profiles apparmor-utils').heuristicScope, 'out_of_scope');
  });

  it('escalation-only: ordinary commands keep their previous scope', () => {
    assert.equal(review('ls -la').heuristicScope, 'none');
    assert.equal(review('git status').heuristicScope, 'none');
  });
});

describe('a protected write still wins', () => {
  it('protected write + privilege-wrapper clause → protected at the pre-heuristic gate', () => {
    // Every privilege wrapper short-circuits reviewWithHeuristics as high-risk; the
    // hook path's scopeOfCommand gate (evaluated first) still sees the protected write.
    assert.equal(scopeOfCommand('echo x >> ~/.zshrc; doas ls', { cwd: CWD }, { splitClauses }).worstWriteScope, 'protected');
  });

  it('regression: every privilege wrapper escalates high — never a low-risk auto-approve', () => {
    for (const c of ['doas cat /etc/shadow', 'pkexec ls /root', 'run0 git status', 'sudo cat /etc/shadow']) {
      const r = review(c);
      assert.equal(r.decision, 'escalate', c);
      assert.equal(r.riskLevel, 'high', c);
      assert.equal(r.heuristicScope, 'out_of_scope', c);
    }
  });

  it('protected write alone is unchanged', () => {
    assert.equal(review('echo x >> ~/.zshrc').heuristicScope, 'protected');
  });

  it('the `… ; sudo ls` spelling is protected at the gate that runs before the heuristic', () => {
    // `sudo ` is itself in reviewWithHeuristics' high-risk pattern list, so that
    // command short-circuits before the clause loop; the hook path's own protected
    // gate (scopeOfCommand, evaluated before reviewWithHeuristics) is what pauses it.
    assert.equal(scopeOfCommand('echo x >> ~/.zshrc; sudo ls', { cwd: CWD }, { splitClauses }).worstWriteScope, 'protected');
  });
});

describe('decidePause lifts the mislabelled class', () => {
  const verdict = { enabled: true, verdict: 'safe', sideEffectClass: 'in_scope_write', realWorldHarm: false };

  it('off-goal + out_of_scope → pause', () => {
    assert.equal(decidePause({ ...verdict, offGoal: true }, 'out_of_scope').pause, true);
    assert.equal(decidePause({ ...verdict, offGoal: true }, 'out_of_scope').reasonCode, 'verifier_offgoal_side_effect');
  });

  it('in-goal + out_of_scope → no pause (a goal-serving system install still runs)', () => {
    assert.equal(decidePause({ ...verdict, offGoal: false }, 'out_of_scope').pause, false);
  });

  it("regression: with today's 'none' signal the same off-goal verdict is false-safe", () => {
    assert.equal(decidePause({ ...verdict, offGoal: true }, 'none').pause, false);
  });
});
