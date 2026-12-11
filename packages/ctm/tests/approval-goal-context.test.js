'use strict';
// buildGoalContext latest/earlier/title.
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { buildGoalContext } = require('../lib/approval-goal-context');

describe('approval-goal-context (latest / earlier / title)', () => {
  test('newest prompt is latest, the rest are earlier oldest->newest, title carried', async () => {
    const runOp = async () => [{ text: 'newest' }, { text: 'mid' }, { text: 'old' }];
    const ctx = await buildGoalContext({ session: { id: 'sess-latest', title: 'T', cwd: '/w' }, runOp });
    assert.strictEqual(ctx.latest, 'newest');
    assert.deepStrictEqual(ctx.earlier, ['old', 'mid']);
    assert.strictEqual(ctx.title, 'T');
    assert.strictEqual(ctx.goalSource, 'user_prompts');
    assert.strictEqual(ctx.cwd, '/w');
    // The blob is UNCHANGED by this change: same rows, same title, same
    // oldest->newest join as before latest/earlier/title existed.
    assert.strictEqual(ctx.goal, 'Session: T\nold\n---\nmid\n---\nnewest');
  });

  test('latest is trimmed and head-truncated to 600 chars', async () => {
    const runOp = async () => [{ text: `  ${'n'.repeat(700)}  ` }];
    const ctx = await buildGoalContext({ session: { id: 'sess-latest-trunc' }, runOp });
    assert.strictEqual(ctx.latest.length, 600);
    assert.strictEqual(ctx.latest, 'n'.repeat(600));
    assert.deepStrictEqual(ctx.earlier, []);
  });

  test('earlier entries are whitespace-collapsed, truncated to 300 chars, empties dropped', async () => {
    // The production reader reads a wider row window and then slices to maxPrompts, so this
    // 5-row fixture sets maxPrompts to match — same _splitPrompts assertions.
    const runOp = async () => [
      { text: 'the newest one' },
      { text: '' },
      { text: '   ' },
      { text: 'second\n\tprompt   with   spacing' },
      { text: 'o'.repeat(400) },
    ];
    const ctx = await buildGoalContext({ session: { id: 'sess-latest-earlier' }, runOp, maxPrompts: 5 });
    assert.strictEqual(ctx.latest, 'the newest one');
    // oldest->newest of rows[1..]: whitespace-only rows vanish, the long one is
    // capped at 300, plain-whitespace runs collapse to single spaces.
    assert.deepStrictEqual(ctx.earlier, ['o'.repeat(300), 'second prompt with spacing']);
  });

  test('a non-array runOp result degrades like an empty read', async () => {
    const ctx = await buildGoalContext({ session: { id: 'sess-latest-nonarray' }, runOp: async () => null });
    assert.deepStrictEqual({ latest: ctx.latest, earlier: ctx.earlier, title: ctx.title, goalSource: ctx.goalSource },
      { latest: '', earlier: [], title: '', goalSource: 'none' });
  });

  test('memda_prompt branch: latest mirrors the session goal, no earlier, title carried', async () => {
    const ctx = await buildGoalContext({ session: { id: 'sess-memda', title: 'W', goal: 'repair worker execution', goalSource: 'memda_prompt', cwd: '/w' } });
    assert.strictEqual(ctx.goalSource, 'memda_prompt');
    assert.strictEqual(ctx.goal, 'repair worker execution');
    assert.strictEqual(ctx.latest, 'repair worker execution');
    assert.deepStrictEqual(ctx.earlier, []);
    assert.strictEqual(ctx.title, 'W');
  });

  test('runOp throw (error branch): latest/earlier/title are the empty defaults', async () => {
    const runOp = async () => { throw new Error('boom'); };
    const ctx = await buildGoalContext({ session: { id: 'sess-throw', title: 'T', cwd: '/w' }, runOp });
    assert.strictEqual(ctx.goalSource, 'none');
    assert.strictEqual(ctx.goal, '');
    assert.strictEqual(ctx.latest, '');
    assert.deepStrictEqual(ctx.earlier, []);
    assert.strictEqual(ctx.title, '');
  });

  test('no runOp/id (no-goal branch): latest/earlier/title are the empty defaults', async () => {
    const ctx = await buildGoalContext({ session: { title: 'T', cwd: '/w' } });
    assert.deepStrictEqual({ latest: ctx.latest, earlier: ctx.earlier, title: ctx.title, goalSource: ctx.goalSource },
      { latest: '', earlier: [], title: '', goalSource: 'none' });
  });

  test('CTM deliveries are dropped at read time; latest/earlier come from human rows', async () => {
    const rows = [
      { text: '[program sample] 2 updates\n- <session-ask id="ask_1" from="x"> do Y' },
      { text: '<session-ask id="ask_2" from="y"> hi' },
      { text: 'land the repair' },
      { text: 'fix X' },
      { text: 'start' },
    ];
    const ctx = await buildGoalContext({ session: { id: 'sess-delivery-a', title: 'T', cwd: '/w' }, runOp: async () => rows });
    assert.strictEqual(ctx.latest, 'land the repair');
    assert.deepStrictEqual(ctx.earlier, ['start', 'fix X']);
    assert.strictEqual(ctx.goalSource, 'user_prompts');
    assert.ok(!ctx.goal.includes('[program sample]'), `goal leaked the program delivery: ${ctx.goal}`);
    assert.ok(!ctx.goal.includes('<session-ask'), `goal leaked a session ask: ${ctx.goal}`);
    assert.strictEqual(ctx.goal, 'Session: T\nstart\n---\nfix X\n---\nland the repair');
  });

  test('an all-delivery read is "none" and is not cached (next call re-reads)', async () => {
    let calls = 0;
    const runOp = async () => { calls += 1; return [{ text: '[program sample] 2 updates\n- <session-ask id="ask_1" from="x"> do Y' }]; };
    const session = { id: 'sess-delivery-b', title: 'T', cwd: '/w' };
    const first = await buildGoalContext({ session, runOp });
    assert.strictEqual(first.goalSource, 'none');
    assert.strictEqual(first.latest, '');
    assert.deepStrictEqual(first.earlier, []);
    const second = await buildGoalContext({ session, runOp });
    assert.strictEqual(second.goalSource, 'none');
    assert.strictEqual(calls, 2, 'a none result must not be cached');
  });

  test('the read asks for at least GOAL_READ_ROWS (12) rows', async () => {
    let observedLimit = null;
    const runOp = async (op, args) => { observedLimit = args && args.limit; return [{ text: 'hi' }]; };
    await buildGoalContext({ session: { id: 'sess-delivery-c', cwd: '/w' }, runOp });
    assert.ok(observedLimit >= 12, `expected limit >= 12, got ${observedLimit}`);
  });

  test('a cache hit replays the new fields (not just the goal blob)', async () => {
    let calls = 0;
    const runOp = async () => { calls += 1; return [{ text: 'newest cached' }, { text: 'older cached' }]; };
    let now = 1000;
    const clock = () => now;
    const session = { id: 'sess-cache', title: 'C', cwd: '/w' };
    const first = await buildGoalContext({ session, runOp, now: clock, ttlMs: 60_000 });
    now += 1000;
    const second = await buildGoalContext({ session, runOp, now: clock, ttlMs: 60_000 });
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(
      { latest: second.latest, earlier: second.earlier, title: second.title, goal: second.goal, goalSource: second.goalSource, cwd: second.cwd },
      { latest: 'newest cached', earlier: ['older cached'], title: 'C', goal: first.goal, goalSource: 'user_prompts', cwd: '/w' },
    );
  });
});
