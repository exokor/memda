// Unit tests for the pure prune-planner in lib/agent-hooks-prune.js.
// No filesystem, no network — every predicate is a stub.

const { test } = require('node:test');
const assert = require('node:assert');

const { EventEmitter } = require('node:events');
const { planPruneClaudeHooks, probeClaudePruneCandidatePort } = require('../lib/agent-hooks-prune');

/** Injectable stand-in for net.Socket so the probe's timeout branch can be
 *  exercised deterministically, without a real (slow, flaky) network wait. */
function makeStubSocket() {
  const emitter = new EventEmitter();
  emitter.unref = () => {};
  emitter.setTimeout = () => {};
  emitter.destroy = () => {};
  emitter.connect = () => {};
  return emitter;
}

function ctmGroup({ port, dir = '/ctm/bin', route = 'start', matcher, marker = true }) {
  const command = `node "${dir}/claude-hook.js" ${port} ${route}`;
  const hook = marker
    ? { type: 'command', command, timeout: 5, __ctmMarker: `ctm:${port}:${dir}` }
    : { type: 'command', command, timeout: 5 };
  return { ...(matcher ? { matcher } : {}), hooks: [hook] };
}

function userGroup(command = '/usr/local/bin/my-notifier') {
  return { hooks: [{ type: 'command', command }] };
}

function ctmHook({ port, dir = '/ctm/bin', route = 'start', marker = true }) {
  const command = `node "${dir}/claude-hook.js" ${port} ${route}`;
  return marker
    ? { type: 'command', command, timeout: 5, __ctmMarker: `ctm:${port}:${dir}` }
    : { type: 'command', command, timeout: 5 };
}

test('removes a CTM group whose script path no longer exists', () => {
  const data = { hooks: { SessionStart: [ctmGroup({ port: 4021, dir: '/deleted/worktree/bin' })] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: (p) => p !== '/deleted/worktree/bin/claude-hook.js',
    portListening: () => true,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 1);
  assert.strictEqual(plan.kept, 0);
  assert.strictEqual('SessionStart' in plan.data.hooks, false, 'event dropped when it only had CTM groups');
});

test('removes a CTM group for a non-own port with no listener', () => {
  const data = { hooks: { Stop: [ctmGroup({ port: 51000 })] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: (port) => port !== 51000,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 1);
  assert.strictEqual('Stop' in plan.data.hooks, false);
});

test('keeps the own-port group even when portListening reports false', () => {
  const data = { hooks: { Stop: [ctmGroup({ port: 3456 })] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => false,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, false);
  assert.strictEqual(plan.kept, 1);
  assert.strictEqual(plan.data.hooks.Stop.length, 1);
});

// ─── the own-port rule ──
// A repo directory rename left
// this CTM's own-port entries pointing at a script path that no longer existed; the boot
// prune deleted all ten, then the post-prune refresh (which only rewrites `outdated`)
// had nothing left to repair and ~/.claude/settings.json ended at `"hooks": {}`.

test('keeps THIS CTM\'s own-port entry when its script path no longer exists (repo rename)', () => {
  const group = { hooks: [{ type: 'command', command: 'node "/tmp/x/claude-task-manager/bin/claude-hook.js" 3456 stop', timeout: 30 }] };
  const data = { hooks: { Stop: [group] } };
  const plan = planPruneClaudeHooks(data, {
    ownPort: 3456,
    scriptExists: () => false, // the pre-rename script is gone
    portListening: () => true,
  });
  assert.strictEqual(plan.changed, false, 'an own-port entry is never stale');
  assert.strictEqual(plan.removedStale, 0);
  assert.deepStrictEqual(plan.removed, []);
  assert.strictEqual(plan.kept, 1);
  assert.strictEqual(plan.data, data, 'nothing to write: the same settings object comes back');
  assert.strictEqual(plan.data.hooks.Stop.length, 1);
  assert.strictEqual(plan.data.hooks.Stop[0], group, 'the entry (old path and all) survives for the post-prune refresh to rewrite');
});

test('an OTHER-port entry whose script no longer exists is still removed as stale', () => {
  const data = { hooks: { Stop: [ctmGroup({ port: 4123, dir: '/deleted/claude-task-manager/bin' })] } };
  const plan = planPruneClaudeHooks(data, {
    ownPort: 3456,
    scriptExists: (p) => p !== '/deleted/claude-task-manager/bin/claude-hook.js',
    portListening: () => true,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 1);
  assert.deepStrictEqual(plan.removed.map((r) => r.reason), ['stale']);
  assert.strictEqual('Stop' in plan.data.hooks, false);
});

test('an OTHER-port entry with nothing listening is still removed as stale', () => {
  const data = { hooks: { Stop: [ctmGroup({ port: 4123 })] } };
  const plan = planPruneClaudeHooks(data, {
    ownPort: 3456,
    scriptExists: () => true,
    portListening: (port) => port !== 4123,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 1);
  assert.deepStrictEqual(plan.removed.map((r) => r.reason), ['stale']);
});

test('the own-port rule does not weaken duplicate collapse for own-port groups', () => {
  const g1 = ctmGroup({ port: 3456, matcher: 'foo' });
  const g2 = ctmGroup({ port: 3456, matcher: 'foo' });
  const data = { hooks: { SessionStart: [g1, g2] } };
  const plan = planPruneClaudeHooks(data, {
    ownPort: 3456,
    scriptExists: () => false, // both survive the stale check now, so collapse is what removes one
    portListening: () => true,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 0);
  assert.strictEqual(plan.removedDuplicates, 1);
  assert.strictEqual(plan.kept, 1);
  assert.strictEqual(plan.data.hooks.SessionStart.length, 1);
  assert.strictEqual(plan.data.hooks.SessionStart[0], g1);
});

test('keeps a group whose port is listening', () => {
  const data = { hooks: { Stop: [ctmGroup({ port: 4100 })] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => true,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, false);
  assert.strictEqual(plan.kept, 1);
});

test('recognizes a legacy entry lacking __ctmMarker via the command shape', () => {
  const data = { hooks: { Stop: [ctmGroup({ port: 51000, marker: false })] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => false,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 1);
});

test('collapses exact duplicate CTM groups to one, keeping the first', () => {
  const g1 = ctmGroup({ port: 4100, matcher: 'foo' });
  const g2 = ctmGroup({ port: 4100, matcher: 'foo' });
  const data = { hooks: { SessionStart: [g1, g2] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => true,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedDuplicates, 1);
  assert.strictEqual(plan.kept, 1);
  assert.strictEqual(plan.data.hooks.SessionStart.length, 1);
  assert.strictEqual(plan.data.hooks.SessionStart[0], g1);
});

test('never touches a non-CTM hook group in the same event', () => {
  const data = { hooks: { SessionStart: [ctmGroup({ port: 51000 }), userGroup()] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => false,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 1);
  assert.strictEqual(plan.data.hooks.SessionStart.length, 1);
  assert.strictEqual(plan.data.hooks.SessionStart[0], data.hooks.SessionStart[1]);
});

test('preserves other top-level settings keys byte-identical', () => {
  const data = {
    model: 'opus',
    somethingElse: { nested: [1, 2, 3] },
    hooks: { SessionStart: [ctmGroup({ port: 51000 })] },
  };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => false,
    ownPort: 3456,
  });
  assert.strictEqual(plan.data.model, 'opus');
  assert.deepStrictEqual(plan.data.somethingElse, { nested: [1, 2, 3] });
});

test('changed === false and identical data when nothing to prune', () => {
  const data = { hooks: { Stop: [ctmGroup({ port: 4100 }), userGroup()] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => true,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, false);
  assert.strictEqual(plan.removedStale, 0);
  assert.strictEqual(plan.removedDuplicates, 0);
  assert.deepStrictEqual(plan.data, data);
});

test('drops an event key that only ever contained stale CTM groups', () => {
  const data = { hooks: { SessionStart: [ctmGroup({ port: 51000 })] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => false,
    ownPort: 3456,
  });
  assert.strictEqual('SessionStart' in plan.data.hooks, false);
});

test('keeps an event key that also has user hooks after pruning stale CTM groups', () => {
  const data = { hooks: { SessionStart: [ctmGroup({ port: 51000 }), userGroup()] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => false,
    ownPort: 3456,
  });
  assert.strictEqual('SessionStart' in plan.data.hooks, true);
  assert.strictEqual(plan.data.hooks.SessionStart.length, 1);
});

test('mixed group: a stale CTM hook is removed but the user hook in the SAME group survives', () => {
  const mixedGroup = { matcher: 'foo', hooks: [ctmHook({ port: 51000 }), { type: 'command', command: '/usr/local/bin/my-notifier' }] };
  const data = { hooks: { SessionStart: [mixedGroup] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => false, // stale: nothing listening on 51000
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, true);
  assert.strictEqual(plan.removedStale, 1);
  assert.strictEqual('SessionStart' in plan.data.hooks, true, 'group survives because a non-CTM hook remains');
  assert.strictEqual(plan.data.hooks.SessionStart.length, 1);
  assert.strictEqual(plan.data.hooks.SessionStart[0].hooks.length, 1);
  assert.strictEqual(plan.data.hooks.SessionStart[0].hooks[0].command, '/usr/local/bin/my-notifier');
});

test('mixed group: a non-stale CTM hook and the user hook both survive untouched', () => {
  const mixedGroup = { matcher: 'foo', hooks: [ctmHook({ port: 4100 }), { type: 'command', command: '/usr/local/bin/my-notifier' }] };
  const data = { hooks: { SessionStart: [mixedGroup] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => true,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, false);
  assert.strictEqual(plan.data.hooks.SessionStart[0].hooks.length, 2);
});

test('marker wins over command-shape parsing for a single hook', () => {
  // The marker claims port 4100 (listening); the command string (if parsed on its own)
  // would claim port 51000 (not listening). The marker must decide, so this group survives.
  const hook = {
    type: 'command',
    command: 'node "/ctm/bin/claude-hook.js" 51000 start',
    __ctmMarker: 'ctm:4100:/ctm/bin',
  };
  const data = { hooks: { Stop: [{ hooks: [hook] }] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: (port) => port === 4100,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, false, 'the marker-derived port (4100, listening) must win, not the command-derived port (51000)');
});

test('prune keeps a live PostModelSwitch (route "model") CTM group', () => {
  const data = { hooks: { PostModelSwitch: [ctmGroup({ port: 4100, route: 'model' })] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => true,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, false);
  assert.strictEqual(plan.kept, 1);
  assert.strictEqual(plan.data.hooks.PostModelSwitch.length, 1);
});

test('probe: a connect timeout is inconclusive and fails SAFE toward "listening" (kept)', async () => {
  const stub = makeStubSocket();
  const resultPromise = probeClaudePruneCandidatePort(51000, 500, { createSocket: () => stub });
  stub.emit('timeout');
  const result = await resultPromise;
  assert.strictEqual(result, true, 'a timeout must never be classified as "not listening"');
});

test('probe: only a confirmed ECONNREFUSED classifies a port as not listening', async () => {
  const stub = makeStubSocket();
  const resultPromise = probeClaudePruneCandidatePort(51000, 500, { createSocket: () => stub });
  stub.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
  const result = await resultPromise;
  assert.strictEqual(result, false);
});

test('probe: a real connect still classifies as listening', async () => {
  const stub = makeStubSocket();
  const resultPromise = probeClaudePruneCandidatePort(51000, 500, { createSocket: () => stub });
  stub.emit('connect');
  const result = await resultPromise;
  assert.strictEqual(result, true);
});

test('duplicate signature includes timeout: groups differing only in timeout are NOT collapsed', () => {
  const g1 = { matcher: 'foo', hooks: [{ type: 'command', command: ctmHook({ port: 4100 }).command, timeout: 5, __ctmMarker: 'ctm:4100:/ctm/bin' }] };
  const g2 = { matcher: 'foo', hooks: [{ type: 'command', command: ctmHook({ port: 4100 }).command, timeout: 9, __ctmMarker: 'ctm:4100:/ctm/bin' }] };
  const data = { hooks: { SessionStart: [g1, g2] } };
  const plan = planPruneClaudeHooks(data, {
    scriptExists: () => true,
    portListening: () => true,
    ownPort: 3456,
  });
  assert.strictEqual(plan.changed, false, 'different timeout means not an exact duplicate');
  assert.strictEqual(plan.removedDuplicates, 0);
  assert.strictEqual(plan.kept, 2);
});

test('the duplicated unmarked live shape collapses to one entry per event, writes no marker, and reports what it removed', () => {
  const cmd = (route) => `node "/srv/project/packages/ctm/bin/claude-hook.js" 3456 ${route}`;
  const grp = (route, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd(route), timeout: 5 }] });
  const user = { matcher: 'Grep|Glob', hooks: [{ type: 'command', command: '~/.claude/hooks/gate', timeout: 5 }] };
  const data = { hooks: {
    Notification: [grp('idle'), grp('idle')],
    PreToolUse: [grp('menu', '.*'), user, grp('menu', '.*')],
    Stop: [grp('stop'), grp('stop')],
  } };
  const res = planPruneClaudeHooks(data, { scriptExists: () => true, portListening: () => true, ownPort: 3456 });
  assert.strictEqual(res.changed, true);
  assert.strictEqual(res.removedDuplicates, 3);
  assert.ok(!('stamped' in res), 'the prune no longer stamps markers');
  assert.deepStrictEqual(res.removed.map((r) => `${r.reason}:${r.event}`).sort(), ['duplicate:Notification', 'duplicate:PreToolUse', 'duplicate:Stop']);
  assert.ok(res.removed.every((r) => r.command.includes('claude-hook.js')));
  assert.strictEqual(res.data.hooks.Notification.length, 1);
  assert.strictEqual(res.data.hooks.Stop.length, 1);
  assert.strictEqual(res.data.hooks.PreToolUse.length, 2);
  assert.ok(res.data.hooks.PreToolUse.includes(user), 'user hook untouched');
  for (const g of [res.data.hooks.Notification[0], res.data.hooks.Stop[0], res.data.hooks.PreToolUse[0]]) {
    assert.ok(!('__ctmMarker' in g.hooks[0]), 'a legacy entry is not stamped');
  }
  // Second pass over the pruned output changes nothing (no duplicates left).
  const again = planPruneClaudeHooks(res.data, { scriptExists: () => true, portListening: () => true, ownPort: 3456 });
  assert.strictEqual(again.changed, false);
});
