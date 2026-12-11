'use strict';
// Lifecycle: WorkerStreamObserver replaces WorkerTurnCounter (Claude-only) with a
// provider-aware two-grammar parser. It still buffers partial lines across chunk boundaries and
// caps a runaway pending buffer, but `feed()` now returns a boolean (true iff a new turn was
// counted this call) and the class also tracks activity, a throttle signal, and a terminal
// outcome. The old name (`WorkerTurnCounter`) is kept as an alias so the three PTY feed sites
// compile unchanged.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { WorkerStreamObserver, WorkerTurnCounter } = require('../lib/worker-turn-counter');
function jsonl(obj) { return JSON.stringify(obj) + '\n'; }
function assistantLine(id) { return jsonl({ type: 'assistant', message: { id } }); }
// A stateful stand-in for git over a real temp directory (unit-tier files spawn no processes): `head` is the committed
// content, the worktree is read from disk; status/diff honour a trailing `-- <pathspec...>` exactly like the real commands.
function createFakeGit(dir, head) {
  const walk = (rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    return entry.isDirectory() ? walk(child) : [child];
  });
  const calls = [];
  const runGit = async (args) => {
    calls.push(args);
    const at = args.indexOf('--');
    const spec = at >= 0 ? args.slice(at + 1) : [];
    const inSpec = (file) => spec.length === 0 || spec.some((p) => file === p || file.startsWith(`${p.replace(/\/+$/, '')}/`));
    const files = walk().filter(inSpec).sort();
    const changed = files.filter((f) => f in head && fs.readFileSync(path.join(dir, f), 'utf8') !== head[f]);
    const untracked = files.filter((f) => !(f in head));
    if (args[0] === 'status') return Buffer.from([...changed.map((f) => ` M ${f}\0`), ...untracked.map((f) => `?? ${f}\0`)].join(''));
    if (args[0] === 'rev-parse') return Buffer.from('abc123\n');
    if (args.includes('--numstat')) return Buffer.from(changed.map((f) => `1\t1\t${f}\0`).join(''));
    if (args.includes('--binary')) return Buffer.from(changed.map((f) => `diff ${f}\n${fs.readFileSync(path.join(dir, f), 'utf8')}`).join('\n'));
    throw new Error(`unexpected git command ${args[0]}`);
  };
  return { runGit, calls };
}
describe('worker progress guard (off the poll path)', () => {
  const { createProgressGuard, attachProgressGuard, BUDGET_TICK_MS } = require('../lib/session-create/worker-progress-guard');
  const toolLine = (id, name, input) => jsonl({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });

  function fixture(recipe = {}, { now = () => 1000, onAdvisory } = {}) {
    const observer = new WorkerStreamObserver({ agent: 'claude' });
    const stops = [];
    const timers = [];
    const guard = createProgressGuard({
      session: {}, observer, now, onAdvisory,
      recipe: { workerProfile: 'implementation', ...recipe },
      setTimer: (fn, ms) => { const handle = { fn, ms, cleared: false, unref() {} }; timers.push(handle); return handle; },
      clearTimer: (handle) => { handle.cleared = true; },
      onStop: (code, evidence) => stops.push([code, evidence]),
    });
    return { observer, guard, stops, timers };
  }

  it('40 no-write turns record one advisory and never stop the worker', () => {
    const f = fixture();
    f.guard.start(1000);
    for (let i = 1; i <= 38; i += 1) f.observer.feed(assistantLine(`n${i}`));
    assert.equal(f.guard.record().advisories.length, 0, 'no advisory below the limit');
    f.observer.feed(assistantLine('n39'));
    f.observer.feed(assistantLine('n40'));
    for (let i = 41; i <= 60; i += 1) f.observer.feed(assistantLine(`n${i}`));
    assert.deepEqual(f.stops, []);
    assert.equal(f.guard.record().stopped, null);
    assert.equal(f.guard.record().advisories.length, 1);
    assert.equal(f.guard.record().advisories[0].kind, 'no_verified_write_action');
  });

  it('noProgressTerminalTurns 10 advises at 10 and never stops', () => {
    const f = fixture({ noProgressTerminalTurns: 10 });
    f.guard.start(1000);
    for (let i = 1; i <= 9; i += 1) f.observer.feed(assistantLine(`n${i}`));
    assert.equal(f.guard.record().advisories.length, 0);
    f.observer.feed(assistantLine('n10'));
    assert.equal(f.guard.record().advisories.length, 1);
    for (let i = 11; i <= 30; i += 1) f.observer.feed(assistantLine(`n${i}`));
    assert.deepEqual(f.stops, []);
    assert.equal(f.guard.record().advisories.length, 1);
  });

  it('the no-write advisory wakes the lead exactly once per generation; later turns do not wake again', () => {
    const woke = [];
    const f = fixture({ noProgressTerminalTurns: 10 }, { onAdvisory: (kind) => woke.push(kind) });
    f.guard.start(1000);
    for (let i = 1; i <= 9; i += 1) f.observer.feed(assistantLine(`n${i}`));
    assert.deepEqual(woke, []);
    f.observer.feed(assistantLine('n10'));
    assert.deepEqual(woke, ['no_verified_write_action']);
    for (let i = 11; i <= 25; i += 1) f.observer.feed(assistantLine(`n${i}`));
    assert.deepEqual(woke, ['no_verified_write_action'], 'a second turn event after the advisory does not fire it again');
  });

  it('a completed write resets the no-write streak (historic writer, then 39 turns, no stop)', () => {
    const f = fixture();
    f.guard.start(1000);
    f.observer.feed(toolLine('e1', 'Edit', { file: 'a' }));
    f.observer.feed(jsonl({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1' }] } }));
    for (let i = 1; i <= 39; i += 1) f.observer.feed(assistantLine(`w${i}`));
    assert.deepEqual(f.stops, []);
    assert.equal(f.guard.record().noWriteTurns, 39, 'the completed write resets the streak before the 39 later turns');
  });

  const resultLine = (id, text, isError) => jsonl({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] } });
  const callAndResult = (observer, id, name, input, text, isError) => {
    observer.feed(toolLine(id, name, input));
    observer.feed(resultLine(id, text, isError));
  };

  it('four identical (action, observation) results stop; differing observations or an interleaved change never do', () => {
    const same = fixture();
    same.guard.start(1000);
    for (let i = 1; i <= 4; i += 1) callAndResult(same.observer, `s${i}`, 'Bash', { command: 'npm test' }, 'cached   output\n');
    assert.deepEqual(same.stops, [['worker_repeated_action', { limit: 4, used: 4 }]]);
    assert.equal(same.guard.record().stopped, 'worker_repeated_action');

    const differing = fixture();
    differing.guard.start(1000);
    for (let i = 1; i <= 8; i += 1) callAndResult(differing.observer, `d${i}`, 'Bash', { command: 'npm test' }, `run ${i}`);
    assert.deepEqual(differing.stops, []);

    const mixed = fixture();
    mixed.guard.start(1000);
    for (let i = 1; i <= 3; i += 1) callAndResult(mixed.observer, `a${i}`, 'Bash', { command: 'ls' }, 'same');
    callAndResult(mixed.observer, 'p', 'Bash', { command: 'ls' }, 'different');
    for (let i = 4; i <= 6; i += 1) callAndResult(mixed.observer, `a${i}`, 'Bash', { command: 'ls' }, 'same');
    assert.deepEqual(mixed.stops, []);
    assert.equal(mixed.guard.record().repeated.observationRepeats, 3);
  });

  it('a tool call alone no longer drives repetition, and null input or no observation text never counts', () => {
    const f = fixture();
    f.guard.start(1000);
    for (let i = 1; i <= 8; i += 1) f.observer.feed(toolLine(`t${i}`, 'Bash', { command: 'ls' }));
    assert.deepEqual(f.stops, []);
    const unknown = fixture();
    unknown.guard.start(1000);
    for (let i = 1; i <= 8; i += 1) callAndResult(unknown.observer, `u${i}`, 'Bash', undefined, 'same');
    for (let i = 1; i <= 8; i += 1) callAndResult(unknown.observer, `v${i}`, 'Bash', { command: 'ls' }, '   ');
    assert.deepEqual(unknown.stops, []);
  });

  it('three identical erroring calls stop; two, or a success between, do not', () => {
    const three = fixture();
    three.guard.start(1000);
    for (let i = 1; i <= 3; i += 1) callAndResult(three.observer, `e${i}`, 'Bash', { command: 'make' }, `error at ${i}`, true);
    assert.deepEqual(three.stops, [['worker_repeated_error', { limit: 3, used: 3 }]]);

    const two = fixture();
    two.guard.start(1000);
    for (let i = 1; i <= 2; i += 1) callAndResult(two.observer, `w${i}`, 'Bash', { command: 'make' }, `error at ${i}`, true);
    assert.deepEqual(two.stops, []);
    assert.deepEqual(two.guard.record().repeatedError, { name: 'Bash', count: 2 });

    const broken = fixture();
    broken.guard.start(1000);
    for (let i = 1; i <= 2; i += 1) callAndResult(broken.observer, `x${i}`, 'Bash', { command: 'make' }, `error at ${i}`, true);
    callAndResult(broken.observer, 'ok', 'Bash', { command: 'make' }, 'built');
    for (let i = 3; i <= 4; i += 1) callAndResult(broken.observer, `x${i}`, 'Bash', { command: 'make' }, `error at ${i}`, true);
    assert.deepEqual(broken.stops, []);
  });

  it('attachProgressGuard onBudgetStop kills with worker_lead_stop + SIGTERM for a lead stop, worker_budget_stop with no signal for a budget stop', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const run = async (stopKind) => {
      const kills = [];
      const session = { id: 'w0stop-' + stopKind, agentRole: 'worker', _workerAgent: 'claude', _workerProfile: 'implementation', ptyProcess: { kill: (...a) => kills.push(a) } };
      const row = { runtime_json: '{}' };
      const deps = {
        dbModule: { getWorkerSession: () => row, updateWorkerSession: () => true },
        oauthProxySupervisor: { getWorkerBudget: async () => ({ budget: { stop: { kind: stopKind, generation: 1 }, lease: 1 } }), renewWorkerLease: async () => ({ accepted: false }) },
      };
      attachProgressGuard(session, { recipe: { workerProfile: 'implementation', requestPolicy: { revision: 'p1' }, route: 'glm-route' }, generation: 1, deps });
      session._progressGuard.start(Date.now());
      t.mock.timers.tick(BUDGET_TICK_MS + 1);
      for (let i = 0; i < 20 && !kills.length; i += 1) await new Promise((resolve) => setImmediate(resolve));
      session._progressGuard.stop && session._progressGuard.stop();
      return { kills, session };
    };
    const lead = await run('worker_lead_stop');
    assert.deepEqual(lead.kills, [['SIGTERM']]);
    assert.equal(lead.session._killReason, 'worker_lead_stop');
    const budget = await run('provider_request_budget');
    assert.deepEqual(budget.kills, [[]]);
    assert.equal(budget.session._killReason, 'worker_budget_stop');
  });

  it('200 read turns with changing observations and no writes record one advisory, no stop', () => {
    const session = { id: 'w2c', _workerAgent: 'claude', _workerProfile: 'implementation', ptyProcess: { kills: 0, kill() { this.kills += 1; } } };
    let row = { runtime_json: JSON.stringify({ generation: 1 }) };
    const deps = { dbModule: { getWorkerSession: () => row, updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; } } };
    attachProgressGuard(session, { recipe: { workerProfile: 'implementation' }, generation: 1, deps });
    for (let i = 1; i <= 200; i += 1) {
      session._workerTurnCounter.feed(jsonl({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'tool_use', id: `r${i}`, name: i % 2 ? 'Read' : 'Grep', input: { target: `f${i}` } }] } }));
      session._workerTurnCounter.feed(resultLine(`r${i}`, `content ${i}`));
    }
    assert.equal(session.ptyProcess.kills, 0);
    assert.equal(session._progressStop, undefined);
    assert.equal(JSON.parse(row.runtime_json).progressStop, undefined);
    assert.equal(session._progressGuard.record().advisories.length, 1);
    assert.equal(session._progressGuard.record().stopped, null);
  });

  describe('real stream shapes through the observer and the guard', () => {
    it('an identical cached npm test result trips at the 4th identical result', () => {
      const f = fixture();
      f.guard.start(1000);
      for (let i = 1; i <= 3; i += 1) callAndResult(f.observer, `n${i}`, 'Bash', { command: 'npm test', description: 'run tests' }, [{ type: 'text', text: '> test\n(cached)\n' }]);
      assert.deepEqual(f.stops, []);
      callAndResult(f.observer, 'n4', 'Bash', { command: 'npm test', description: 'run tests' }, [{ type: 'text', text: '> test\n(cached)\n' }]);
      assert.deepEqual(f.stops, [['worker_repeated_action', { limit: 4, used: 4 }]]);
    });

    it('read-phase shape: 52 distinct Read/Grep calls with distinct outputs never trip', () => {
      const f = fixture();
      f.guard.start(1000);
      for (let i = 1; i <= 52; i += 1) callAndResult(f.observer, `r${i}`, i % 2 ? 'Read' : 'Grep', { path: `src/f${i}.js` }, `body of file ${i}`);
      assert.deepEqual(f.stops, []);
      assert.equal(f.guard.record().advisories.length, 1, 'advisory only');
    });

    it('poll shape: the same Bash command with changing output 50 times never trips', () => {
      const f = fixture();
      f.guard.start(1000);
      for (let i = 1; i <= 50; i += 1) callAndResult(f.observer, `q${i}`, 'Bash', { command: 'tail -n1 build.log' }, `progress ${i}%`);
      assert.deepEqual(f.stops, []);
    });

    it('codex shape: a command_execution repeated 4 times with identical output trips; a changing output does not', () => {
      const codexFixture = () => {
        const observer = new WorkerStreamObserver({ agent: 'codex' });
        const stops = [];
        const guard = createProgressGuard({
          session: {}, observer, now: () => 1000, recipe: { workerProfile: 'implementation' },
          setTimer: () => ({ unref() {} }), clearTimer: () => {}, onStop: (code, evidence) => stops.push([code, evidence]),
        });
        guard.start(1000);
        return { observer, stops };
      };
      const done = (id, output, extra = {}) => jsonl({ type: 'item.completed', item: { id, type: 'command_execution', command: 'pytest -q', aggregated_output: output, exit_code: 0, status: 'completed', ...extra } });
      const same = codexFixture();
      for (let i = 1; i <= 4; i += 1) same.observer.feed(done(`c${i}`, '3 passed\n'));
      assert.deepEqual(same.stops, [['worker_repeated_action', { limit: 4, used: 4 }]]);
      const changing = codexFixture();
      for (let i = 1; i <= 8; i += 1) changing.observer.feed(done(`c${i}`, `${i} passed`));
      assert.deepEqual(changing.stops, []);
      const failing = codexFixture();
      for (let i = 1; i <= 3; i += 1) failing.observer.feed(done(`c${i}`, `boom ${i}`, { exit_code: 1, status: 'failed' }));
      assert.deepEqual(failing.stops, [['worker_repeated_error', { limit: 3, used: 3 }]]);
    });

    it('codex fix-and-retest: test(exit 1) -> patch -> test(exit 1) never trips; without patches the 3rd erroring identical command does', () => {
      const codexFixture = () => {
        const observer = new WorkerStreamObserver({ agent: 'codex' });
        const stops = [];
        const results = [];
        observer.onEvent((event) => { if (event.type === 'tool_result') results.push(event); });
        const guard = createProgressGuard({
          session: {}, observer, now: () => 1000, recipe: { workerProfile: 'implementation' },
          setTimer: () => ({ unref() {} }), clearTimer: () => {}, onStop: (code, evidence) => stops.push([code, evidence]),
        });
        guard.start(1000);
        return { observer, stops, results, guard };
      };
      const test = (id) => jsonl({ type: 'item.completed', item: { id, type: 'command_execution', command: 'npm test', aggregated_output: 'FAIL 1 test\n', exit_code: 1, status: 'failed' } });
      const patch = (id) => jsonl({ type: 'item.completed', item: { id, type: 'file_change', changes: [{ path: `src/a${id}.js`, kind: 'update' }], status: 'completed' } });
      const loop = codexFixture();
      for (let i = 1; i <= 5; i += 1) { loop.observer.feed(test(`t${i}`)); loop.observer.feed(patch(`p${i}`)); }
      loop.observer.feed(test('t6'));
      assert.deepEqual(loop.stops, []);
      const patchResults = loop.results.filter((event) => event.name === 'file_change');
      assert.equal(patchResults.length, 5);
      assert.equal(patchResults[0].isError, false);
      assert.equal(patchResults[0].observationHash, null);
      assert.equal(typeof patchResults[0].canonicalInput, 'string');
      assert.equal(loop.guard.record().repeatedError, null);

      const noPatch = codexFixture();
      for (let i = 1; i <= 3; i += 1) noPatch.observer.feed(test(`t${i}`));
      assert.deepEqual(noPatch.stops, [['worker_repeated_error', { limit: 3, used: 3 }]]);
    });

    it('emits at most one tool_result per id and exports observationHash with whitespace normalisation', () => {
      const { observationHash } = require('../lib/worker-turn-counter');
      assert.equal(observationHash('a  b\n c'), observationHash(' a b c '));
      assert.equal(observationHash(''), null);
      assert.equal(observationHash(undefined), null);
      const observer = new WorkerStreamObserver({ agent: 'claude' });
      const events = [];
      observer.onEvent((event) => { if (event.type === 'tool_result') events.push(event); });
      observer.feed(toolLine('d1', 'Read', { path: 'x' }));
      observer.feed(resultLine('d1', 'one'));
      observer.feed(resultLine('d1', 'one'));
      assert.equal(events.length, 1);
      assert.equal(events[0].name, 'Read');
      assert.equal(events[0].isError, false);
      assert.equal(events[0].observationHash, observationHash('one'));
    });
  });

  it('the timer enforces the deadline with no event, and a stopped guard never fires again', () => {
    let clock = 1000;
    const f = fixture({ executionProfile: { values: { deadlineMs: 5000 } } }, { now: () => clock });
    f.guard.start(1000);
    assert.equal(f.timers.length, 1);
    assert.equal(f.timers[0].ms, 60000);
    clock = 7000;
    f.timers[0].fn();
    assert.deepEqual(f.stops, [['worker_deadline_exceeded', { limit: 5000, used: 6000 }]]);
    assert.equal(f.timers.every((t) => t.cleared || t === f.timers[0]), true);
    f.timers[0].fn();
    f.observer.feed(assistantLine('late'));
    assert.equal(f.stops.length, 1);
  });

  describe('Bash-used workspace verification', () => {
    function bashFixture(verifyResults, { pending = () => 0 } = {}) {
      const observer = new WorkerStreamObserver({ agent: 'claude' });
      const stops = [];
      let calls = 0;
      const guard = createProgressGuard({
        session: {}, observer, now: () => 1000, recipe: { workerProfile: 'implementation' },
        setTimer: () => ({ unref() {} }), clearTimer: () => {},
        onStop: (code, evidence) => stops.push([code, evidence]),
        bashCalls: () => 3, pendingShellCalls: pending,
        verifyWorkspaceUnchanged: async () => { const r = verifyResults[Math.min(calls, verifyResults.length - 1)]; calls += 1; return r; },
      });
      guard.start(1000);
      return { observer, guard, stops, calls: () => calls };
    }
    const turns = (observer, from, to) => { for (let i = from; i <= to; i += 1) observer.feed(assistantLine(`b${i}`)); };
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    it('verify false: no stop and the streak resets', async () => {
      const f = bashFixture([false]);
      turns(f.observer, 1, 40); await flush();
      assert.deepEqual(f.stops, []);
      assert.equal(f.guard.record().noWriteTurns, 0);
      assert.equal(f.guard.record().advisories.length, 0, 'advisory can fire again later');
    });

    it('verify true: records one advisory, never stops, verifying exactly once', async () => {
      const f = bashFixture([true]);
      turns(f.observer, 1, 39); await flush();
      assert.equal(f.guard.record().advisories.length, 0);
      turns(f.observer, 40, 40); await flush();
      turns(f.observer, 41, 42); await flush();
      assert.deepEqual(f.stops, []);
      assert.equal(f.guard.record().advisories.length, 1);
      assert.equal(f.calls(), 1);
    });

    it('verify null: no stop, and re-verified only after 5 further turns', async () => {
      const f = bashFixture([null]);
      turns(f.observer, 1, 40); await flush();
      assert.equal(f.calls(), 1);
      for (let i = 41; i <= 44; i += 1) { turns(f.observer, i, i); await flush(); }
      assert.equal(f.calls(), 1);
      turns(f.observer, 45, 45); await flush();
      assert.equal(f.calls(), 2);
      assert.deepEqual(f.stops, []);
    });

    it('a pending shell call defers verification to the next event', async () => {
      let pending = 1;
      const f = bashFixture([true], { pending: () => pending });
      turns(f.observer, 1, 40); await flush();
      assert.equal(f.calls(), 0);
      assert.deepEqual(f.stops, []);
      pending = 0;
      turns(f.observer, 41, 41); await flush();
      assert.equal(f.calls(), 1);
      assert.deepEqual(f.stops, []);
      assert.equal(f.guard.record().advisories.length, 1);
    });

    it('bashCalls 0 advises at the limit without calling verify', () => {
      let calls = 0;
      const observer = new WorkerStreamObserver({ agent: 'claude' });
      const stops = [];
      createProgressGuard({
        session: {}, observer, now: () => 1000, recipe: { workerProfile: 'implementation' },
        setTimer: () => ({ unref() {} }), clearTimer: () => {}, onStop: (c, e) => stops.push([c, e]),
        bashCalls: () => 0, pendingShellCalls: () => 0, verifyWorkspaceUnchanged: async () => { calls += 1; return true; },
      }).start(1000);
      turns(observer, 1, 40);
      assert.equal(stops.length, 0);
      assert.equal(calls, 0);
    });
  });

  it('50 event deliveries and 20 timer ticks over crossed thresholds yield exactly one stop', () => {
    let clock = 1000;
    const f = fixture({ noProgressTerminalTurns: 2, executionProfile: { values: { deadlineMs: 10 } } }, { now: () => clock });
    f.guard.start(1000);
    clock = 99999;
    const handle = f.timers[0];
    for (let i = 0; i < 50; i += 1) f.observer.feed(i % 2 ? assistantLine(`c${i}`) : toolLine(`c${i}`, 'Bash', { command: 'ls' }));
    for (let i = 0; i < 20; i += 1) handle.fn();
    assert.equal(f.stops.length, 1);
  });

  it('a legacy profile is inert', () => {
    const f = fixture({ workerProfile: 'legacy', noProgressTerminalTurns: 2 });
    f.guard.start(1000);
    assert.equal(f.timers.length, 0);
    for (let i = 0; i < 10; i += 1) f.observer.feed(toolLine(`l${i}`, 'Bash', { command: 'ls' }));
    assert.deepEqual(f.stops, []);
    assert.deepEqual(f.guard.record().advisories, []);
  });

  describe('proxied workers: the proxy owns the budget', () => {
    const STOP = { stop: { kind: 'worker_deadline_exceeded', limit: 1800000, used: 1800000, lease: 1, leaseCeiling: 4 } };
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    function proxiedFixture({ read, recipe = {}, now = () => 1000 } = {}) {
      const observer = new WorkerStreamObserver({ agent: 'claude' });
      const timers = [];
      const stops = [];
      const budgetStops = [];
      let reads = 0;
      const guard = createProgressGuard({
        session: {}, observer, now, proxied: true,
        recipe: { workerProfile: 'implementation', ...recipe },
        setTimer: (fn, ms) => { const handle = { fn, ms, cleared: false, unref() {} }; timers.push(handle); return handle; },
        clearTimer: (handle) => { handle.cleared = true; },
        onStop: (code, evidence) => stops.push([code, evidence]),
        readBudget: () => { reads += 1; return read(); },
        onBudgetStop: (snapshot) => budgetStops.push(snapshot),
      });
      guard.start(1000);
      return { observer, guard, timers, stops, budgetStops, reads: () => reads };
    }

    it('a tick reads the proxy budget on the 15 s cadence, calls onBudgetStop once, and a following observer error event does not repeat it', async () => {
      const f = proxiedFixture({ read: async () => STOP });
      assert.equal(f.timers[0].ms, BUDGET_TICK_MS);
      assert.equal(BUDGET_TICK_MS, 15000);
      f.timers[0].fn();
      await flush();
      assert.equal(f.budgetStops.length, 1);
      assert.equal(f.budgetStops[0].stop.kind, 'worker_deadline_exceeded');
      f.observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '403 Forbidden' }));
      await flush();
      assert.equal(f.budgetStops.length, 1, 'once only');
    });

    it('a CLI error/terminal event reads the proxy budget immediately, without waiting for a tick', async () => {
      const f = proxiedFixture({ read: async () => STOP });
      f.observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '403 Forbidden' }));
      await flush();
      assert.equal(f.reads(), 1);
      assert.equal(f.budgetStops.length, 1);
    });

    it('no stop in the snapshot is no kill, reads never overlap, and a rejected read is never a stop', async () => {
      let resolveRead;
      const f = proxiedFixture({ read: () => new Promise((resolve) => { resolveRead = resolve; }) });
      f.timers[0].fn();
      f.timers[f.timers.length - 1].fn();
      assert.equal(f.reads(), 1, 'an in-flight read blocks another');
      resolveRead({ stop: null });
      await flush();
      assert.equal(f.budgetStops.length, 0);
      const g = proxiedFixture({ read: async () => { throw Object.assign(new Error('proxy down'), { code: 'ECONNREFUSED' }); } });
      const warns = [];
      const realWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(' '));
      try { g.timers[0].fn(); await flush(); g.timers[g.timers.length - 1].fn(); await flush(); } finally { console.warn = realWarn; }
      assert.equal(g.budgetStops.length, 0);
      assert.equal(g.stops.length, 0);
      assert.equal(warns.length, 1, 'a rejected read is logged once per 10 failures');
    });

    it('a proxied guard never trips worker_deadline_exceeded itself, even long past the deadline', async () => {
      let clock = 1000;
      const f = proxiedFixture({ read: async () => ({ stop: null }), recipe: { executionProfile: { values: { deadlineMs: 5000 } } }, now: () => clock });
      clock = 10_000_000;
      f.timers[0].fn();
      f.observer.feed(assistantLine('late'));
      await flush();
      assert.deepEqual(f.stops, []);
      assert.deepEqual(f.budgetStops, []);
    });

    it('attachProgressGuard on a proxied recipe persists the snapshot as runtime.requestBudget and kills once with worker_budget_stop; a proxyless recipe never reads the proxy', async () => {
      let row = { runtime_json: JSON.stringify({ generation: 1, keep: true }) };
      let reads = 0;
      const snapshot = { generation: 1, terminalCode: 'worker_deadline_exceeded', ...STOP };
      const deps = {
        dbModule: { getWorkerSession: () => row, updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; } },
        oauthProxySupervisor: { getWorkerBudget: async (id, gen) => { reads += 1; assert.equal(gen, 1); return { budget: snapshot }; } },
      };
      const recipe = { workerProfile: 'implementation', route: 'glm-route', requestPolicy: { maxProviderRequests: 128 } };
      const session = { id: 'w2', _workerAgent: 'claude', _workerProfile: 'implementation', ptyProcess: { kills: 0, kill() { this.kills += 1; } } };
      const guard = attachProgressGuard(session, { recipe, generation: 1, deps });
      session._workerTurnCounter.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '403' }));
      await flush();
      session._workerTurnCounter.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '403' }));
      await flush();
      guard.stop();
      assert.equal(session.ptyProcess.kills, 1);
      assert.equal(session._killReason, 'worker_budget_stop');
      const runtime = JSON.parse(row.runtime_json);
      assert.equal(runtime.keep, true);
      assert.equal(runtime.requestBudget.stop.kind, 'worker_deadline_exceeded');
      assert.ok(reads >= 1);

      const legacy = { id: 'w3', _workerAgent: 'claude', _workerProfile: 'implementation', ptyProcess: { kill() {} } };
      const before = reads;
      const g2 = attachProgressGuard(legacy, { recipe: { workerProfile: 'implementation', route: 'anthropic-oauth', requestPolicy: { maxProviderRequests: 128 } }, generation: 1, deps });
      legacy._workerTurnCounter.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '403' }));
      await flush();
      g2.stop();
      assert.equal(reads, before, 'the anthropic-oauth route is proxyless');
    });
  });

  describe('polled budget lastThrottle lands on the session', () => {
    it('a polled snapshot carrying lastThrottle sets session._workerLastThrottle', async () => {
      const observer = new WorkerStreamObserver({ agent: 'claude' });
      const session = {};
      let ticks = null;
      const guard = createProgressGuard({
        session, observer, now: () => 1000, proxied: true, generation: 1, recipe: { workerProfile: 'implementation' },
        readBudget: async () => ({ generation: 1, lastThrottle: { at: 900, retryAfterMs: 20000 } }),
        setTimer: (fn) => { ticks = fn; return 1; }, clearTimer() {},
      });
      guard.start(1000);
      assert.ok(ticks, 'a budget tick is armed');
      ticks();
      await new Promise((resolve) => setImmediate(resolve));
      guard.stop();
      assert.deepEqual(session._workerLastThrottle, { at: 900, retryAfterMs: 20000 });
    });
  });

  describe('stopped guard aborts in-flight fingerprint captures', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    function abortFixture() {
      const observer = new WorkerStreamObserver({ agent: 'claude' });
      const captures = [];
      const guard = createProgressGuard({
        session: {}, observer, now: () => 1000, proxied: true, generation: 1,
        recipe: { workerProfile: 'implementation' },
        setTimer: () => ({ unref() {} }), clearTimer: () => {},
        captureFingerprint: (signal) => new Promise((resolve, reject) => {
          const entry = { signal, resolve };
          captures.push(entry);
          if (signal) signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      });
      return { guard, captures };
    }

    it('stop() aborts the signal handed to an in-flight capture', async () => {
      const f = abortFixture();
      f.guard.start(1000);
      assert.equal(f.captures.length, 1);
      assert.ok(f.captures[0].signal instanceof AbortSignal);
      assert.equal(f.captures[0].signal.aborted, false);
      f.guard.stop();
      assert.equal(f.captures[0].signal.aborted, true);
      await flush();
    });

    it('a capture that resolves after stop changes nothing', async () => {
      const f = abortFixture();
      f.guard.start(1000);
      const before = JSON.stringify(f.guard.record());
      f.guard.stop();
      f.captures[0].resolve('late-fingerprint');
      await flush();
      assert.equal(JSON.stringify(f.guard.record()), before);
    });

    it('a settled capture is released: stop() aborts only captures still in flight', async () => {
      const f = abortFixture();
      f.guard.start(1000);
      f.captures[0].resolve('fp-1');
      await flush();
      f.guard.stop();
      assert.equal(f.captures[0].signal.aborted, false, 'a settled capture is not aborted by a later stop');
    });
  });

  describe('progress-renewed leases', () => {
    const { RENEW_AT } = require('../lib/session-create/worker-progress-guard');
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const snap = (over = {}) => ({
      stop: null, lease: 1, leaseCeiling: 4, startedAt: 0, requestCount: 0, knownOutputTokens: 0, reservedOutputTokens: 0,
      limits: { maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1800000 }, ...over,
    });
    function leaseFixture({ snapshots, writes = { n: 0 }, bash = { n: 0 }, fingerprints = [], renewResult = { accepted: true }, proxied = true, now = () => 1000, ownedPaths = [], captureFingerprint = null }) {
      const observer = new WorkerStreamObserver({ agent: 'claude' });
      const timers = [];
      const renewals = [];
      const renewed = [];
      const budgetStops = [];
      let i = 0;
      let fp = 0;
      const guard = createProgressGuard({
        session: {}, observer, now, proxied, generation: 1, ownedPaths,
        recipe: { workerProfile: 'implementation' },
        setTimer: (fn, ms) => { const handle = { fn, ms, cleared: false, unref() {} }; timers.push(handle); return handle; },
        clearTimer: (handle) => { handle.cleared = true; },
        writeToolCalls: () => writes.n, bashCalls: () => bash.n,
        readBudget: async () => snapshots[Math.min(i++, snapshots.length - 1)],
        renewLease: async (req) => { renewals.push(req); return renewResult; },
        captureFingerprint: captureFingerprint || (async () => fingerprints[Math.min(fp++, fingerprints.length - 1)] ?? null),
        onRenew: (entry) => renewed.push(entry),
        onBudgetStop: (s) => budgetStops.push(s),
      });
      guard.start(1000);
      const tick = async () => { timers[timers.length - 1].fn(); await flush(); await flush(); };
      return { guard, renewals, renewed, budgetStops, tick, writes, bash };
    }

    it('RENEW_AT is 0.75', () => assert.equal(RENEW_AT, 0.75));

    it('renews lease 1 -> 2 at 96/128 requests when writes increased since the checkpoint, and reports the trigger', async () => {
      const f = leaseFixture({ snapshots: [snap({ requestCount: 96 })] });
      f.writes.n = 3;
      await f.tick();
      assert.deepEqual(f.renewals, [{ generation: 1, lease: 2 }]);
      assert.deepEqual(f.renewed, [{ at_ms: 1000, lease: 2, trigger: 'requests', writes: 3, ceiling: 4, evidence: 'writer_actions' }]);
      assert.deepEqual(f.budgetStops, []);
    });

    it('does not renew below 0.75, nor when writes and bash are unchanged', async () => {
      const low = leaseFixture({ snapshots: [snap({ requestCount: 95 })] });
      low.writes.n = 3;
      await low.tick();
      assert.deepEqual(low.renewals, []);
      const idle = leaseFixture({ snapshots: [snap({ requestCount: 120 })] });
      await idle.tick();
      assert.deepEqual(idle.renewals, []);
    });

    it('renews on the deadline dimension (startedAt 0, deadlineMs 1000, now 800) and on output tokens', async () => {
      const d = leaseFixture({ snapshots: [snap({ limits: { maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 1000 } })], now: () => 800 });
      d.writes.n = 1;
      await d.tick();
      assert.equal(d.renewed[0].trigger, 'deadline');
      const o = leaseFixture({ snapshots: [snap({ knownOutputTokens: 150000, reservedOutputTokens: 50000 })] });
      o.writes.n = 1;
      await o.tick();
      assert.equal(o.renewed[0].trigger, 'output');
    });

    it('a renewal moves the checkpoint: the same writes do not renew again; new writes do; never lease 5; one renewal per read', async () => {
      const f = leaseFixture({ snapshots: [snap({ requestCount: 100 }), snap({ lease: 2, requestCount: 200, limits: { maxProviderRequests: 256, maxOutputTokensTotal: 512000, deadlineMs: 3600000 } }), snap({ lease: 2, requestCount: 200, limits: { maxProviderRequests: 256, maxOutputTokensTotal: 512000, deadlineMs: 3600000 } }), snap({ lease: 4, requestCount: 480, limits: { maxProviderRequests: 512, maxOutputTokensTotal: 1024000, deadlineMs: 7200000 } })] });
      f.writes.n = 2;
      await f.tick();
      assert.equal(f.renewals.length, 1, 'one renewal per read');
      await f.tick();
      assert.equal(f.renewals.length, 1, 'no new writes since the checkpoint');
      f.writes.n = 5;
      await f.tick();
      assert.deepEqual(f.renewals.map((r) => r.lease), [2, 3]);
      f.writes.n = 9;
      await f.tick();
      assert.deepEqual(f.renewals.map((r) => r.lease), [2, 3], 'lease 4 is the ceiling: never asks for 5');
    });

    it('Bash-only progress renews only when the OWNED-paths fingerprint changed from the checkpoint', async () => {
      const changed = leaseFixture({ snapshots: [snap({ requestCount: 100 })], fingerprints: ['aaa', 'bbb'], ownedPaths: ['a.js'] });
      await flush();
      changed.bash.n = 4;
      await changed.tick();
      assert.equal(changed.renewals.length, 1);
      const same = leaseFixture({ snapshots: [snap({ requestCount: 100 })], fingerprints: ['aaa', 'aaa'], ownedPaths: ['a.js'] });
      await flush();
      same.bash.n = 4;
      await same.tick();
      assert.deepEqual(same.renewals, []);
      const unknown = leaseFixture({ snapshots: [snap({ requestCount: 100 })], fingerprints: [null], ownedPaths: ['a.js'] });
      await flush();
      unknown.bash.n = 4;
      await unknown.tick();
      assert.deepEqual(unknown.renewals, [], 'an unknown fingerprint is not progress');
    });

    it('with no owned paths a changed workspace fingerprint never renews; writer actions still do', async () => {
      const f = leaseFixture({ snapshots: [snap({ requestCount: 100 })], fingerprints: ['aaa', 'bbb', 'ccc'], ownedPaths: [] });
      await flush();
      f.bash.n = 4;
      await f.tick();
      assert.deepEqual(f.renewals, [], 'bash + a changed whole-workspace fingerprint is not the worker\'s evidence');
      f.writes.n = 1;
      await f.tick();
      assert.equal(f.renewals.length, 1);
      assert.equal(f.renewed[0].evidence, 'writer_actions');
    });

    describe('owned-path fingerprint over a worktree', () => {
      const os = require('node:os');
      const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
      const mkRepo = () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-fingerprint-'));
        fs.writeFileSync(path.join(dir, 'a.js'), 'a\n'); fs.writeFileSync(path.join(dir, 'b.js'), 'b\n');
        return dir;
      };
      const fpOf = (dir) => {
        const fake = createFakeGit(dir, { 'a.js': 'a\n', 'b.js': 'b\n' });
        return async () => (await captureWorkerProgress(dir, { paths: ['a.js'], runGit: fake.runGit })).fingerprint;
      };

      it('meta-test (load): 200 distinct unowned file edits across 10 ticks never renew; an a.js edit renews once with owned_fingerprint evidence', async () => {
        const dir = mkRepo();
        try {
          const f = leaseFixture({ snapshots: [snap({ requestCount: 100 })], ownedPaths: ['a.js'], captureFingerprint: fpOf(dir) });
          await flush(); await flush();
          let n = 0;
          for (let tickNo = 1; tickNo <= 10; tickNo += 1) {
            for (let k = 0; k < 20; k += 1) fs.writeFileSync(path.join(dir, `unowned-${n++}.js`), `x${n}\n`);
            fs.writeFileSync(path.join(dir, 'b.js'), `b${tickNo}\n`);
            f.bash.n = tickNo;
            await f.tick();
          }
          assert.equal(n, 200);
          assert.deepEqual(f.renewals, [], 'unowned edits at 75% of the deadline/requests never renew');
          fs.writeFileSync(path.join(dir, 'a.js'), 'changed\n');
          f.bash.n = 11;
          await f.tick();
          assert.equal(f.renewals.length, 1);
          assert.equal(f.renewed[0].evidence, 'owned_fingerprint');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      });
    });

    it('source pin: when owned paths exist the guard\'s captures always carry paths', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'lib/session-create/worker-progress-guard.js'), 'utf8');
      assert.match(src, /ownedPaths\.length > 0 && bash > checkpoint\.bash && checkpoint\.fingerprint/, 'the fingerprint branch is gated on owned paths');
      const captures = src.match(/await capture\(cwd, \{[^}]*\}\)/g) || [];
      assert.equal(captures.length, 2);
      for (const c of captures) assert.match(c, /paths: ownedPaths\.length \? ownedPaths : null/, c);
    });

    it('a refused renewal is logged once and is never a stop; the checkpoint is not moved', async () => {
      const f = leaseFixture({ snapshots: [snap({ requestCount: 100 })], renewResult: { accepted: false, code: 'lease_stale' } });
      f.writes.n = 2;
      const warns = [];
      const realWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(' '));
      try { await f.tick(); await f.tick(); } finally { console.warn = realWarn; }
      assert.equal(f.renewals.length, 2, 'it keeps asking while progress is unchanged and the proxy refuses');
      assert.equal(warns.filter((w) => /renewal refused/.test(w)).length, 1);
      assert.deepEqual(f.renewed, []);
      assert.deepEqual(f.budgetStops, []);
    });

    it('a snapshot with a stop record stops and never renews; a proxyless guard never renews', async () => {
      const stopped = leaseFixture({ snapshots: [snap({ requestCount: 128, stop: { kind: 'provider_request_budget' } })] });
      stopped.writes.n = 2;
      await stopped.tick();
      assert.deepEqual(stopped.renewals, []);
      assert.equal(stopped.budgetStops.length, 1);
      const proxyless = leaseFixture({ snapshots: [snap({ requestCount: 128 })], proxied: false });
      proxyless.writes.n = 2;
      await proxyless.tick().catch(() => {});
      assert.deepEqual(proxyless.renewals, []);
    });

    it('attachProgressGuard wires renewWorkerLease and persists runtime.lease with the renewal history', async () => {
      let row = { runtime_json: JSON.stringify({ generation: 1, keep: true }) };
      const calls = [];
      const deps = {
        dbModule: { getWorkerSession: () => row, updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; } },
        oauthProxySupervisor: {
          getWorkerBudget: async () => ({ budget: snap({ requestCount: 100, startedAt: Date.now() }) }),
          renewWorkerLease: async (id, req) => { calls.push([id, req]); return { http_status: 200, accepted: true, lease: req.lease }; },
        },
        captureWorkerProgress: async () => ({ fingerprint: 'fp', partial: false }),
      };
      const recipe = { workerProfile: 'implementation', route: 'glm-route', cwd: '/tmp/x', requestPolicy: { maxProviderRequests: 128 } };
      const session = { id: 'wl', _workerAgent: 'claude', _workerProfile: 'implementation', ptyProcess: { kill() {} } };
      const guard = attachProgressGuard(session, { recipe, generation: 1, deps });
      session._workerTurnCounter.feed(jsonl({ type: 'assistant', message: { id: 'a1', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/tmp/x/f.js', content: 'x' } }] } }));
      session._workerTurnCounter.feed(jsonl({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }));
      session._workerTurnCounter.feed(jsonl({ type: 'result', subtype: 'success', result: 'ok' }));
      await flush(); await flush();
      guard.stop();
      assert.deepEqual(calls, [['wl', { generation: 1, lease: 2 }]]);
      const runtime = JSON.parse(row.runtime_json);
      assert.equal(runtime.keep, true);
      assert.equal(runtime.lease.generation, 1);
      assert.equal(runtime.lease.lease, 2);
      assert.equal(runtime.lease.ceiling, 4);
      assert.equal(runtime.lease.renewals.length, 1);
      assert.equal(runtime.lease.renewals[0].trigger, 'requests');
    });
  });

  it('a terminal stream result ends the guard without a stop', () => {
    const f = fixture({ noProgressTerminalTurns: 2 });
    f.guard.start(1000);
    f.observer.feed(jsonl({ type: 'result', subtype: 'success', result: 'ok' }));
    for (let i = 0; i < 5; i += 1) f.observer.feed(assistantLine(`t${i}`));
    assert.deepEqual(f.stops, []);
  });

  it('attachProgressGuard persists runtime.progressStop on a repetition stop, kills once, and marks the session', () => {
    let row = { runtime_json: JSON.stringify({ generation: 1, keep: true }) };
    const session = { id: 'w1', _workerAgent: 'claude', _workerProfile: 'implementation', ptyProcess: { kills: 0, kill() { this.kills += 1; } } };
    const deps = { dbModule: { getWorkerSession: () => row, updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; } } };
    attachProgressGuard(session, { recipe: { workerProfile: 'implementation' }, generation: 2, deps });
    for (let i = 1; i <= 6; i += 1) callAndResult(session._workerTurnCounter, `z${i}`, 'Bash', { command: 'ls' }, 'same');
    assert.equal(session.ptyProcess.kills, 1);
    assert.equal(session._progressStopRequested, true);
    const runtime = JSON.parse(row.runtime_json);
    assert.equal(runtime.keep, true);
    assert.equal(runtime.progressStop.terminalCode, 'worker_repeated_action');
    assert.equal(runtime.progressStop.generation, 2);
    assert.equal(runtime.progressStop.limit, 4);
    assert.equal(runtime.progressStop.used, 4);
    assert.equal(session._progressGuard.record().stopped, 'worker_repeated_action');
  });

  // ---- every worker death gets a name -----------------------------------------------------------

  // killSessionProcess stamps session._killReason BEFORE the pty's kill() runs -- the
  // fake kill records the value at call time, so a late stamp would read as undefined here.
  // A null session returns without throwing, and the [worker-kill] audit
  // line is emitted ONLY for agentRole:'worker' sessions -- user-close and shutdown call this
  // helper for every session, and those kills must not log. (These assertions moved from
  // the deleted killWorkerProcess to lib/session-class.js killSessionProcess.)
  it("killSessionProcess stamps _killReason before the pty kill runs; worker kills log, others do not", (t) => {
    const { killSessionProcess } = require('../lib/session-class');
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });

    // A null session is a no-op, never a throw.
    assert.doesNotThrow(() => killSessionProcess(null, 'user_close'));
    assert.equal(killSessionProcess(null, 'user_close'), '');

    const seen = [];
    const fakeSession = { id: 'kill-a1', agentRole: 'worker', ptyProcess: { kill() { seen.push(this === fakeSession.ptyProcess ? fakeSession._killReason : 'wrong-pty'); } } };
    assert.equal(killSessionProcess(fakeSession, 'worker_deadline_exceeded'), '');
    assert.deepEqual(seen, ['worker_deadline_exceeded']); // the reason was already stamped when kill() executed
    assert.equal(fakeSession._killReason, 'worker_deadline_exceeded');
    assert.ok(warnings.some((w) => /\[worker-kill\] session=kill-a1 reason=worker_deadline_exceeded/.test(w)), `expected a [worker-kill] log line, got ${JSON.stringify(warnings)}`);

    // A non-worker session still stamps the reason and kills, but logs nothing.
    const nonWorkerWarningsBefore = warnings.length;
    const nonWorker = { id: 'kill-nonworker', ptyProcess: { kill() { seen.push(this === nonWorker.ptyProcess ? nonWorker._killReason : 'wrong-pty'); } } };
    assert.equal(killSessionProcess(nonWorker, 'user_close'), '');
    assert.equal(nonWorker._killReason, 'user_close');
    assert.equal(seen[seen.length - 1], 'user_close');
    assert.equal(warnings.length, nonWorkerWarningsBefore, `a non-worker kill must not log, got ${JSON.stringify(warnings.slice(nonWorkerWarningsBefore))}`);

    // Long-reason truncation + a kill failure both keep the contract.
    const long = { id: 'kill-long-reason', ptyProcess: { kill() {} } };
    killSessionProcess(long, 'r'.repeat(200));
    assert.equal(long._killReason.length, 64);

    const thrown = [];
    const failing = { id: 'kill-failing', agentRole: 'worker', ptyProcess: { kill() { thrown.push(failing._killReason); throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } } };
    assert.equal(killSessionProcess(failing, 'ctm_shutdown'), 'kill_failed');
    assert.deepEqual(thrown, ['ctm_shutdown']); // stamped first even on the failure path
  });

  // No raw worker-pty kill remains outside worker-progress-guard.js -- every CTM kill
  // routes through the reason-stamping helper. The same assertion function must FAIL for the
  // raw form ('session.ptyProcess.kill();'), proving the check itself has teeth (meta-test).
  it('server.js, delegate-worker.js and response.js contain no raw ptyProcess.kill() call', () => {
    const ROOT = path.join(__dirname, '..');
    const RAW_KILL_RE = /ptyProcess\??\.kill\(\)/;
    const assertNoRawKills = (sourceText, fileLabel) => {
      const offending = sourceText.split('\n').filter((line) => RAW_KILL_RE.test(line) && !/^\s*\/\//.test(line));
      assert.equal(offending.length, 0, `${fileLabel} still kills the worker pty directly: ${JSON.stringify(offending)}`);
    };
    for (const rel of ['server.js', 'lib/session-create/delegate-worker.js', 'lib/session-create/response.js']) {
      assertNoRawKills(fs.readFileSync(path.join(ROOT, rel), 'utf8'), rel);
    }
    // Meta-test: the same assertion rejects the historical raw form.
    assert.throws(() => assertNoRawKills('session.ptyProcess.kill();\n', 'meta'), /still kills the worker pty directly/);
    assert.throws(() => assertNoRawKills('try { session.ptyProcess?.kill(); } catch {}\n', 'meta'), /still kills the worker pty directly/);
    assert.throws(() => assertNoRawKills('try { session.ptyProcess && session.ptyProcess.kill(); } catch {}\n', 'meta'), /still kills the worker pty directly/);
    // The one kill authority IS the one allowed home of the raw call.
    const authority = fs.readFileSync(path.join(ROOT, 'lib/session-class.js'), 'utf8');
    assert.ok(RAW_KILL_RE.test(authority), 'lib/session-class.js must keep the single real kill');
  });
});
describe('WorkerStreamObserver: denied tool calls', () => {
  const { WorkerStreamObserver } = require('../lib/worker-turn-counter');
  const line = (o) => `${JSON.stringify(o)}\n`;
  it('records permission_denied events and the final result permission_denials, deduped by tool+path', () => {
    const obs = new WorkerStreamObserver({ agent: 'claude', now: () => 42 });
    obs.feed(line({ type: 'system', subtype: 'permission_denied', tool_name: 'Edit', tool_input: { file_path: '/w/b.js' } }));
    obs.feed(line({ type: 'system', subtype: 'permission_denied', tool_name: 'Edit', tool_input: { file_path: '/w/b.js' } }));
    obs.feed(line({ type: 'result', subtype: 'success', result: 'done', permission_denials: [
      { tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: '/w/b.js' } },
      { tool_name: 'Write', tool_use_id: 't2', tool_input: { file_path: '/w/c.js' } },
      { tool_name: 'Bash', tool_use_id: 't3', tool_input: { command: 'ls' } },
    ] }));
    assert.deepEqual(obs.deniedToolCalls, [
      { tool: 'Edit', path: '/w/b.js', at_ms: 42 },
      { tool: 'Write', path: '/w/c.js', at_ms: 42 },
      { tool: 'Bash', path: null, at_ms: 42 },
    ]);
    obs.deniedToolCalls.push({ tool: 'x' });
    assert.equal(obs.deniedToolCalls.length, 3, 'the getter returns a copy');
  });
  it('bounds the list at 64 entries', () => {
    const obs = new WorkerStreamObserver({ agent: 'claude' });
    for (let i = 0; i < 100; i += 1) obs.feed(line({ type: 'system', subtype: 'permission_denied', tool_name: 'Edit', tool_input: { file_path: `/w/${i}.js` } }));
    assert.equal(obs.deniedToolCalls.length, 64);
  });
  // The fixture below is the CLI emitter's field list -- `tool_name` + `tool_use_id` and NO
  // `tool_input` (read from the CLI binary), which is why `path` is null here. The path
  // must come from the `tool_use` the observer recorded earlier under the same id. (The `result`
  // line's own `permission_denials` entries DO carry `tool_input`, which the case above keeps.)
  it('a real-shape permission_denied resolves its path from the earlier tool_use, and emits one denied event', () => {
    const obs = new WorkerStreamObserver({ agent: 'claude', now: () => 42 });
    const events = [];
    obs.onEvent((event) => events.push(event));
    obs.feed(line({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/w/x.js' } }] },
    }));
    const realDenial = {
      type: 'system', subtype: 'permission_denied', tool_name: 'Edit', tool_use_id: 't1', agent_id: 'agent-1',
      decision_reason_type: 'rule', decision_reason_code: 'no-approval-surface',
      decision_reason: 'this session has no approval surface', message: 'Edit was denied',
    };
    assert.equal('tool_input' in realDenial, false, 'the real emitter carries no tool_input');
    obs.feed(line(realDenial));
    obs.feed(line(realDenial)); // the same (tool, path) pair again
    assert.deepEqual(obs.deniedToolCalls, [{ tool: 'Edit', path: '/w/x.js', at_ms: 42 }]);
    const denied = events.filter((event) => event.type === 'denied');
    assert.deepEqual(denied, [{
      type: 'denied', tool: 'Edit', path: '/w/x.js', tool_use_id: 't1', reason: 'rule',
    }], 'one denied event for the FIRST refusal of the pair, with the resolved path');
  });
  it('a denial whose tool_use was never seen keeps path null (never a guess)', () => {
    const obs = new WorkerStreamObserver({ agent: 'claude', now: () => 42 });
    const events = [];
    obs.onEvent((event) => events.push(event));
    obs.feed(line({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 'never-seen' }));
    assert.deepEqual(obs.deniedToolCalls, [{ tool: 'Bash', path: null, at_ms: 42 }]);
    assert.deepEqual(events.filter((event) => event.type === 'denied'), [
      { type: 'denied', tool: 'Bash', path: null, tool_use_id: 'never-seen', reason: null },
    ]);
  });
});
// The fixture is the sequence a CLI in `--output-format stream-json --verbose`
// mode emits: the model starts a `run_in_background` Bash task, replies, and ends its turn -- a
// `result` arrives WHILE the task is live, then the process runs a second turn once the task
// finishes. Ids are made up; only the grammar matters.
describe('a turn end while a background task is live emits turn_end_waiting before terminal', () => {
  const { WorkerStreamObserver } = require('../lib/worker-turn-counter');
  const line = (o) => `${JSON.stringify(o)}\n`;
  const BACKGROUND_TASK = { task_id: 'bgtask0001', run_id: 'run-0001', task_type: 'local_bash', description: 'Start background job' };
  const sequence = [
    { type: 'system', subtype: 'background_tasks_changed', tasks: [BACKGROUND_TASK], session_id: '00000000-0000-4000-8000-0000000000a1' },
    { type: 'system', subtype: 'task_started', task_id: 'bgtask0001', tool_use_id: 'toolu_fake0001', is_backgrounded: true, task_type: 'local_bash' },
    { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', num_turns: 3, result: 'STARTED' },
    { type: 'system', subtype: 'task_updated', task_id: 'bgtask0001', patch: { status: 'completed' } },
    { type: 'system', subtype: 'task_notification', task_id: 'bgtask0001', status: 'completed' },
    { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
    { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', num_turns: 1, result: 'The background job finished ...' },
  ];

  it('the sequence emits exactly one turn_end_waiting (background_tasks 1) before the first terminal', () => {
    const obs = new WorkerStreamObserver({ agent: 'claude' });
    const events = [];
    obs.onEvent((event) => events.push(event));
    for (const record of sequence) obs.feed(line(record));
    assert.deepEqual(events.filter((event) => event.type === 'turn_end_waiting'), [{ type: 'turn_end_waiting', background_tasks: 1 }]);
    const waitingAt = events.findIndex((event) => event.type === 'turn_end_waiting');
    const firstTerminalAt = events.findIndex((event) => event.type === 'terminal');
    assert.ok(firstTerminalAt >= 0 && waitingAt < firstTerminalAt, 'turn_end_waiting arrives before the turn-end terminal');
  });

  it('a result with no live task (tasks:[] or no background_tasks_changed ever seen) emits nothing new', () => {
    const cleared = new WorkerStreamObserver({ agent: 'claude' });
    const clearedEvents = [];
    cleared.onEvent((event) => clearedEvents.push(event));
    cleared.feed(line({ type: 'system', subtype: 'background_tasks_changed', tasks: [BACKGROUND_TASK] }));
    cleared.feed(line({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }));
    cleared.feed(line({ type: 'result', subtype: 'success', result: 'done' }));
    assert.deepEqual(clearedEvents.filter((event) => event.type === 'turn_end_waiting'), []);

    const silent = new WorkerStreamObserver({ agent: 'claude' });
    const silentEvents = [];
    silent.onEvent((event) => silentEvents.push(event));
    silent.feed(line({ type: 'result', subtype: 'success', result: 'done' }));
    assert.deepEqual(silentEvents.filter((event) => event.type === 'turn_end_waiting'), []);
  });

  it('the event fires at most once per observer, and a non-array tasks payload is ignored', () => {
    const obs = new WorkerStreamObserver({ agent: 'claude' });
    const events = [];
    obs.onEvent((event) => events.push(event));
    obs.feed(line({ type: 'system', subtype: 'background_tasks_changed', tasks: 'nonsense' })); // ignored, count stays 0
    assert.deepEqual(events.filter((event) => event.type === 'turn_end_waiting'), []);
    obs.feed(line({ type: 'system', subtype: 'background_tasks_changed', tasks: [BACKGROUND_TASK] }));
    obs.feed(line({ type: 'result', subtype: 'success', result: 'one' }));
    obs.feed(line({ type: 'result', subtype: 'success', result: 'two' }));
    assert.equal(events.filter((event) => event.type === 'turn_end_waiting').length, 1);
  });
});

describe('cliReportedCostUsd', () => {
  it('equals the result total_cost_usd, and the deprecated costUsd alias returns the same value', () => {
    const obs = new WorkerStreamObserver({ agent: 'claude' });
    assert.equal(obs.cliReportedCostUsd, null);
    obs.feed(JSON.stringify({ type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.25 }) + '\n');
    assert.equal(obs.cliReportedCostUsd, 0.25);
    assert.equal(obs.costUsd, obs.cliReportedCostUsd);
  });
});
