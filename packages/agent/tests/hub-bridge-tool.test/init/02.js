'use strict';
const S = require('../state');
const pcallTool = require('../parts/01-call-tool');
const test = require('node:test');
const assert = require('node:assert/strict');
const CALLER = 'caller-session-1';
const HUB_SESSION_ID = '99999999-8888-7777-6666-555555555555';



test('a box miss calls session.context once with the ref and returns the hub answer', async () => {
  const local = { ok: true, found: false, sessions: [], messages: [], searched: [{ machine_id: 'box-1', status: 'miss' }] };
  const hubResult = {
    ok: true,
    found: true,
    sessions: [{ ctm_session_id: HUB_SESSION_ID, title: 'Hub work' }],
    messages: [{ role: 'user', content: 'from the hub' }],
    location: { machine_id: 'hub-1', machine_name: 'Hub B', source: 'local', stale: false },
    searched: [{ machine_id: 'hub-1', status: 'owner' }],
  };
  const { probes, bridgeCalls, result } = await pcallTool.withBoxCaller({ local, bridge: { ok: true, result: hubResult } },
    () => pcallTool.callToolNamed('memda_get_session', { ref: S.HUB_SESSION_REF, turn_limit: 7, byte_limit: 4096, cursor: 'c1', direction: 'newer' },
      { parentAgentSessionId: CALLER }));

  assert.equal(probes.length, 1, 'the caller session is probed once for its box-ness');
  assert.deepEqual(probes[0], { sessionId: CALLER });
  assert.equal(bridgeCalls.length, 1, 'exactly one session.context call');
  assert.equal(bridgeCalls[0].callerSessionId, CALLER);
  assert.equal(bridgeCalls[0].op, 'session.context');
  assert.equal(bridgeCalls[0].deadlineMs, 20000);
  assert.deepEqual(bridgeCalls[0].args, { ref: S.HUB_SESSION_REF, turn_limit: 7, byte_limit: 4096, cursor: 'c1', direction: 'newer' });

  const body = pcallTool.toolJson(result);
  assert.equal(body.found, true, 'the hub answer is the answer');
  assert.deepEqual(body.location, hubResult.location, 'and it says which machine answered');
  assert.deepEqual(body.messages, hubResult.messages);
  assert.deepEqual(body.searched, [{ machine_id: 'hub-1', status: 'owner' }, { machine_id: 'box-1', status: 'miss' }],
    'the hub list comes first, this machine\'s own miss is appended');
});

test('a failed bridge call keeps the local miss and names the hub in searched', async () => {
  const local = { ok: true, found: false, sessions: [], messages: [], searched: [{ machine_id: 'box-1', status: 'miss' }] };
  const { bridgeCalls, result } = await pcallTool.withBoxCaller({ local, bridge: { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } } },
    () => pcallTool.callToolNamed('memda_get_session', { ref: S.HUB_SESSION_REF }, { parentAgentSessionId: CALLER }));

  assert.equal(bridgeCalls.length, 1);
  const body = pcallTool.toolJson(result);
  assert.equal(body.ok, true, 'the local empty envelope is never thrown away');
  assert.equal(body.found, false);
  assert.deepEqual(body.searched, [
    { machine_id: 'box-1', status: 'miss' },
    { machine_name: 'Hub B', status: 'hub_unreachable' },
  ]);
});

test('a non-box caller, and one with no caller session, return the CTM answer as is', async () => {
  const local = { ok: true, found: false, sessions: [], messages: [], searched: [{ machine_id: 'hub-x', status: 'miss' }] };
  // The linked-source coverage envelope rides EVERY
  // memda_get_session answer, the no-bridge/no-caller-session paths included, so a complete read is
  // classified ok/empty instead of unknown. It is additive — the CTM answer passes
  // through unchanged and `coverage` sits on top; it is not the bridge (no call is made here). Pin
  // the whole object on both branches so nothing else can change unnoticed.
  const asIs = {
    ...local,
    coverage: {
      anchor: { kind: 'memda_get_session', id: S.HUB_SESSION_REF },
      shape: 'page',
      fetched: { count: 0 },
      complete: true,
      gaps: [],
    },
  };
  const nonBox = await pcallTool.withBoxCaller({ local, status: { role: 'none', hubs: [], session: null } },
    () => pcallTool.callToolNamed('memda_get_session', { ref: S.HUB_SESSION_REF }, { parentAgentSessionId: CALLER }));
  assert.equal(nonBox.probes.length, 1, 'the status is still read...');
  assert.equal(nonBox.bridgeCalls.length, 0, '...but a non-box session never calls the hub');
  assert.deepEqual(pcallTool.toolJson(nonBox.result), asIs);

  const anonymous = await pcallTool.withBoxCaller({ local },
    () => pcallTool.callToolNamed('memda_get_session', { ref: S.HUB_SESSION_REF }, {}));
  assert.equal(anonymous.probes.length, 0, 'no caller session, no probe');
  assert.equal(anonymous.bridgeCalls.length, 0);
  assert.deepEqual(pcallTool.toolJson(anonymous.result), asIs);
});

// =============================================================================================
// Cross-machine session context: the pool
// search. `memda_search_sessions` runs the LOCAL CTM search (`scope=pool`, so CTM fans its own pool
// out) and — on a BOX session — the hub's `session.search` op IN PARALLEL; the two rank orders are
// fused by the ONE shared `fusePoolResults`, and the answer names every machine it heard from. A
// failed hub never loses the local rows: its failure is a NAMED per-machine entry in `machines`.
// =============================================================================================

S.BOX_SELF = { instanceId: 'box-self', displayName: 'Box Self' };
S.BOX_STATUS_WITH_SELF = { ...S.BOX_STATUS, self: S.BOX_SELF };
S.LOCAL_ROW = { session_id: 'local-1', content_hash: 'hl', message_index: 0, role: 'user', snippet: 'a local needle' };
S.HUB_ROW = {
  session_id: 'hub-1', content_hash: 'hh', message_index: 0, role: 'user', snippet: 'the hub needle',
  machine_id: 'hub-1', machine_name: 'Hub B',
};

test('a box caller fuses the local CTM rows with the hub op and names both machines', async () => {
  const local = { ok: true, source: 'ctm-api', results: [S.LOCAL_ROW] };
  const hubResult = {
    ok: true,
    results: [S.HUB_ROW],
    machines: [{ machine_id: 'hub-1', machine_name: 'Hub B', status: 'ok', count: 1 }],
  };
  const { searches, probes, bridgeCalls, result } = await pcallTool.withSearchCaller(
    { local, bridge: { ok: true, result: hubResult } },
    () => pcallTool.searchSessions({ query: 'parser', limit: 5 }, { parentAgentSessionId: CALLER }),
  );

  assert.equal(searches.length, 1, 'the local CTM search always runs');
  assert.deepEqual(searches[0], { query: 'parser', limit: 5, scope: 'pool', caller_session_id: CALLER },
    'CTM fans its own pool out, carrying the caller id for its own artifact leg');
  assert.equal(probes.length, 1, 'the caller session is probed once for its box-ness');
  assert.deepEqual(probes[0], { sessionId: CALLER });
  assert.equal(bridgeCalls.length, 1, 'exactly one session.search call');
  assert.equal(bridgeCalls[0].callerSessionId, CALLER);
  assert.equal(bridgeCalls[0].op, 'session.search');
  assert.equal(bridgeCalls[0].deadlineMs, 20000, 'the bounded bridge deadline');
  assert.deepEqual(bridgeCalls[0].args, { query: 'parser', limit: 5 });

  const body = pcallTool.toolJson(result);
  assert.deepEqual(body.results.map((row) => row.session_id), ['local-1', 'hub-1'],
    'both rank orders survive the fusion');
  assert.deepEqual(body.results.map((row) => row.machine_id), ['box-self', 'hub-1'],
    'every row keeps the machine it came from');
  assert.deepEqual(body.results.map((row) => row.machine_name), ['Box Self', 'Hub B']);
  assert.deepEqual(body.machines, [
    { machine_id: 'hub-1', machine_name: 'Hub B', status: 'ok', count: 1 },
    { machine_id: 'box-self', machine_name: 'Box Self', status: 'ok', count: 1 },
  ]);
  assert.equal(body.sources.ctm_db.ok, true, 'the existing sources block is untouched');
});

test('a non-box caller makes no bridge call and relays CTM\'s answer as is', async () => {
  const local = { ok: true, source: 'ctm-api', results: [S.LOCAL_ROW], machines: [{ machine_id: 'hub-1', machine_name: 'Hub B', status: 'ok', count: 2 }] };
  const { probes, bridgeCalls, result } = await pcallTool.withSearchCaller(
    { local, status: { role: 'none', hubs: [], session: null } },
    () => pcallTool.searchSessions({ query: 'parser', limit: 5 }, { parentAgentSessionId: CALLER }),
  );

  assert.equal(probes.length, 1, 'the status is still read...');
  assert.equal(bridgeCalls.length, 0, '...but a non-box session never calls the hub');
  const body = pcallTool.toolJson(result);
  assert.deepEqual(body.results.map((row) => row.session_id), ['local-1']);
  assert.deepEqual(body.machines, local.machines, "CTM's own census is relayed");

  const anonymous = await pcallTool.withSearchCaller({ local },
    () => pcallTool.searchSessions({ query: 'parser', limit: 5 }, {}));
  assert.equal(anonymous.probes.length, 0, 'no caller session, no probe');
  assert.equal(anonymous.bridgeCalls.length, 0);
  assert.deepEqual(pcallTool.toolJson(anonymous.result).machines, local.machines, "CTM's own census is relayed");
});

test('a failed bridge keeps the local rows and names the hub in machines', async () => {
  const local = { ok: true, source: 'ctm-api', results: [S.LOCAL_ROW] };
  const { bridgeCalls, result } = await pcallTool.withSearchCaller(
    { local, bridge: { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } } },
    () => pcallTool.searchSessions({ query: 'parser', limit: 5 }, { parentAgentSessionId: CALLER }),
  );

  assert.equal(bridgeCalls.length, 1);
  const body = pcallTool.toolJson(result);
  assert.deepEqual(body.results.map((row) => row.session_id), ['local-1'], 'the local answer is never lost');
  assert.deepEqual(body.machines, [
    { machine_id: 'box-self', machine_name: 'Box Self', status: 'ok', count: 1 },
    { machine_name: 'Hub B', status: 'hub_unreachable' },
  ]);
});

// =============================================================================================
// A session on a HUB — a machine with no hub of its own that dials pool members, so
// CTM answers role:'none' with a non-empty `members` — keeps the four HOST tools and hides only the
// three hub-only ones. That partial answer is FINAL (no re-probe timer, no list_changed), and the
// text tells the truth: the work runs on the machine `machine` names, and nobody ssh's to a member.
// =============================================================================================

S.HUB_STATUS = {
  role: 'none',
  hubs: [],
  members: [{ instanceId: 'b1', displayName: 'box-a' }],
  session: null,
  self: { instanceId: 'h1', displayName: 'Hub' },
};

test('a hub status hides exactly the three hub-only tools and keeps the five host tools', async () => {
  assert.deepEqual([...S.hubBridgeClient.HOST_TOOLS],
    ['hub_exec', 'hub_read_file', 'hub_list', 'hub_put_file', 'hub_machine_state']);
  assert.equal(Object.isFrozen(S.hubBridgeClient.HOST_TOOLS), true, 'HOST_TOOLS is frozen');
  assert.equal(S.hubBridgeClient.reachesMembers(S.HUB_STATUS), true, 'a non-empty members list is the hub signal');
  assert.equal(S.hubBridgeClient.reachesMembers({ role: 'none', members: [] }), false, 'an empty list is not');
  assert.equal(S.hubBridgeClient.reachesMembers(null), false, 'and neither is an unreachable CTM');
  assert.equal(S.hubBridgeClient.reachesMembers('nope'), false, 'nor a non-object status');

  const stub = pcallTool.withStatusStub(S.HUB_STATUS);
  try {
    const { hide } = await S.hubBridgeClient.resolveHideTools({ tools: S.MCP_TOOLS, env: {}, sessionId: 'sess-hub' });
    assert.deepEqual([...hide].sort(), ['hub_mcp_call', 'hub_mcp_list_tools', 'hub_session_read'],
      'exactly the three hub-only tools are hidden');

    const listed = pcallTool.listToolNames({ hideTools: hide });
    for (const name of S.hubBridgeClient.HOST_TOOLS) assert.ok(listed.includes(name), `${name} is listed on a hub`);
    for (const name of ['hub_session_read', 'hub_mcp_list_tools', 'hub_mcp_call']) {
      assert.ok(!listed.includes(name), `${name} is hidden on a hub (its op is not relayable)`);
    }
  } finally { stub.restore(); }
});

test('no members, role box and an unreachable CTM keep today\'s sets', async () => {
  const cases = [
    [{ role: 'none', hubs: [], members: [] }, 8, 'no members: the whole hub_* family hides, as today'],
    [{ role: 'box', hubs: [], members: [] }, 0, 'a box session lists everything, as today'],
    [null, 0, 'an unreachable CTM lists everything, as today'],
  ];
  for (const [body, expected, why] of cases) {
    const stub = pcallTool.withStatusStub(body);
    try {
      const { hide } = await S.hubBridgeClient.resolveHideTools({ tools: S.MCP_TOOLS, env: {}, sessionId: 'sess-b' });
      assert.equal(hide.size, expected, why);
    } finally { stub.restore(); }
  }
});

test('a partial answer arms no timer and is final (no re-probe past HIDE_RECHECK_MS)', async () => {
  const stub = pcallTool.withStatusStub(S.HUB_STATUS);
  const timers = pcallTool.fakeTimers();
  const writes = [];
  try {
    let clock = 0;
    const options = await S.hubBridgeClient.proxyInitializeOptions({
      writeMessage: (message) => writes.push(message),
      env: {},
      sessionId: 'sess-hub-final',
      now: () => clock,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });
    assert.equal(options.listChanged, true, 'the proxy still advertises the capability');
    assert.equal(options.hubContext.kind, 'hub', 'the hub context rides the same probe');
    assert.equal(timers.timers.length, 0, 'a partial answer arms no re-probe interval');
    assert.deepEqual(writes, [], 'and pushes nothing');
    assert.equal(stub.calls.length, 1, 'exactly one probe');

    clock = S.hubBridgeClient.HIDE_RECHECK_MS - 1;
    const within = await S.hubBridgeClient.hideTools({ sessionId: 'sess-hub-final', env: {}, now: () => clock });
    assert.equal(within.size, 3, 'the memoised partial set stands');
    assert.equal(stub.calls.length, 1, 'no second fetch within HIDE_RECHECK_MS');

    clock = S.hubBridgeClient.HIDE_RECHECK_MS + 1;
    const after = await S.hubBridgeClient.hideTools({ sessionId: 'sess-hub-final', env: {}, now: () => clock });
    assert.equal(after.size, 3);
    assert.equal(stub.calls.length, 1, 'a partial answer is FINAL: no re-probe even past the interval');
  } finally { stub.restore(); }
});

test('the four host-tool descriptions say never ssh, drop the old phrasing, and stay <= 600 chars', () => {
  const byName = Object.fromEntries(S.MCP_TOOLS.map((tool) => [tool.name, tool]));
  // `hub_machine_state` joined HOST_TOOLS, so this loop names the four
  // Host tools explicitly rather than iterating the set; the new tool's own description is
  // pinned by its own test below.
  for (const name of ['hub_exec', 'hub_read_file', 'hub_list', 'hub_put_file']) {
    const tool = byName[name];
    assert.ok(tool, `${name} is served`);
    assert.ok(tool.description.includes('never ssh'), `${name} says "never ssh"`);
    assert.equal(tool.description.includes('machine driving this session'), false, `${name} drops the old phrasing`);
    assert.ok(tool.description.length <= 600, `${name} description is ${tool.description.length} chars (max 600)`);
  }

  // hub_session_read names no machine as the owner's and points the location question at
  // the presence tool; the same holds for the two browser tools.
  assert.equal(byName.hub_session_read.description,
    `Read a CTM session on another pool machine (machine=<name>). A localhost:3456 link points at the `
    + `machine whose browser showed it; to learn where the owner is, call memda_owner_presence.`);
  assert.equal(byName.hub_mcp_call.description,
    `Call a tool on a browser MCP server running on the machine that hosts the owner's Chrome (see chromeHost in /api/hub-bridge/status). DESTRUCTIVE: it can drive and modify a real browser. Use that machine's browser. Server 'playwright' is a separate automation browser (good for localhost pages). Server 'chrome-devtools' attaches to the user's real Chrome, and Chrome asks the user to allow it the first time. Claude leads signed in with claude.ai may prefer native Claude in Chrome if it lists the hub browser. The first use needs the user to approve 'browser' for this session in the CTM session toolbar, then retry once.`);
});

test('boxContext names a hub\'s members, and the hub block is rendered from them', async () => {
  const stub = pcallTool.withStatusStub(S.HUB_STATUS);
  try {
    const context = await S.hubBridgeClient.boxContext({ sessionId: 'sess-ctx', env: {} });
    // Each member arrives as `{name, aliases, coordinator}` so the block can render
    // the name an agent types, its relay-label aliases and its coordinator mark.
    assert.deepEqual(context, {
      kind: 'hub', selfName: 'Hub',
      members: [{ name: 'box-a', aliases: [], coordinator: false }],
    });
  } finally { stub.restore(); }

  const block = S.PROTOCOL.buildBoxContextBlock({ kind: 'hub', selfName: 'Hub', members: ['box-a'] });
  assert.ok(block.includes("'Hub'"), `the hub names itself: ${JSON.stringify(block)}`);
  assert.ok(block.includes('box-a'), 'and the pool members it reaches');
  assert.ok(block.includes('machine='), 'and the machine=<name> argument');
  assert.ok(block.includes('Never ssh'), 'and rejects ssh');
  assert.ok(block.length <= S.PROTOCOL.BOX_CONTEXT_MAX_CHARS, `hub block is ${block.length} chars`);

  // The HUB branch is byte-identical to its pre-change output (captured from the unmodified code
  // before this change): hub sessions already had the members sentence, and nothing here may touch it.
  // The one addition is the
  // connect-time clause, which rides the hub block's tail (RESERVED -- the member list is what yields at
  // the cap), so the pre-change bytes are unchanged and the clause is appended verbatim.
  assert.equal(
    S.PROTOCOL.buildBoxContextBlock({ kind: 'hub', selfName: 'Hub', members: ['box-a'] }),
    `Machine context: this session runs on 'Hub', which reaches these pool members: box-a. To run a command, read or list files, or copy a file on one of them, use hub_exec / hub_read_file / hub_list / hub_put_file with machine=<name> (the user grants access on first use). Never ssh to a pool member.`
      + S.PROTOCOL.BOX_LIVE_STATE_CLAUSE,
  );
});

// =============================================================================================
// The BOX block names the members this box reaches THROUGH its hubs, and the four
// host tools stop quoting invented machine names.
// =============================================================================================

test('the box block names the reachable members, drops the clause with none, and never grows past the cap', () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  // The box head
  // names the `hub_* tools` family and says HOW a member is reached — at its own origin (LAN, url or
  // relay), the hub not being required — instead of leaving the hub as the unstated assumption.
  // The tail drives the CHROME HOST's browser — a fact about that machine, not a
  // claim about where the owner is — and points the location question at the presence tool.
  const ONE = 'Machine context: this session runs on the box \'b\'; the hub is \'h\'. '
    + 'memda_get_session takes a session link or id from any machine; hub_session_read and the other '
    + 'hub_* tools take machine=<member> -- reached directly at its own origin (LAN, url or relay); '
    + 'the hub is not required. Members: M. hub_mcp_list_tools/hub_mcp_call '
    + "drive the Chrome host's browser. Where the owner is: memda_owner_presence. Never ssh to a pool member."
    // The box block's tail now also carries the connect-time clause, always (no down sentence
    // in this case), so the exact-bytes pin includes it.
    + S.PROTOCOL.BOX_LIVE_STATE_CLAUSE;

  // One member: named in the ` Members: …` clause, and the sentence the incident agent needed is present.
  const one = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: ['M'] });
  assert.equal(one, ONE, 'one member renders the clause verbatim');
  assert.ok(one.includes('Members: M.'), 'the member is named');
  assert.ok(one.includes('Never ssh to a pool member'), 'and ssh is refused');
  assert.ok(one.length <= MAX, `block is ${one.length} chars (max ${MAX})`);

  // No members: the whole ` Members: …` clause is omitted (the head's `machine=<member>` sentence is
  // not the clause's marker, the clause's own ` Members: ` text is).
  const none = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: [] });
  assert.equal(none.includes(' Members: '), false, 'no members -> no member clause');
  assert.ok(none.includes('Never ssh to a pool member'), 'the rest of the block is untouched');
  assert.ok(none.length <= MAX);
  // A missing/blank roster behaves exactly like an empty one (an older CTM, or a fault).
  for (const relayMembers of [undefined, null, ['', '   '], 'nope']) {
    assert.equal(S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers }), none,
      `relayMembers=${JSON.stringify(relayMembers)} renders the no-member block`);
  }

  // Under load (a "Meta: block under load" probe): 64 members with 48-char names, hub up
  // AND hub down — the list truncates with "+N more", the block stays inside the cap, and the "Never
  // ssh" sentence survives (it is never the part that yields). The down sentence is carried too, so the
  // link state is never silently dropped.
  const many = Array.from({ length: 64 }, (_, index) => `member-${index}-${'x'.repeat(40)}`);
  const up = S.PROTOCOL.buildBoxContextBlock({ boxName: 'L', hubName: 'H', relayMembers: many });
  const down = S.PROTOCOL.buildBoxContextBlock({ boxName: 'L', hubName: 'H', hubConnected: false, relayMembers: many });
  for (const [label, block] of [['hub up', up], ['hub down', down]]) {
    assert.ok(block.length <= MAX, `${label}: block is ${block.length} chars (max ${MAX})`);
    assert.ok(block.includes('Never ssh to a pool member'), `${label}: the ssh sentence survives the truncation`);
    assert.ok(block.includes('hub_mcp_list_tools/hub_mcp_call'), `${label}: the tail is not cut mid-sentence`);
  }
  // The down sentence is 59 characters and the fixed prose gave up 61, so the down state keeps a
  // positive list budget — the members clause is no longer an UP-only expectation (naming the members is
  // exactly what "members still go direct" promises), and the list still truncates with "+N more".
  assert.match(up, / Members: [^.]*\+\d+ more\./, 'hub up: the list ends with "+N more"');
  assert.match(down, / Members: [^.]*\+\d+ more\./, 'hub down: the list is still named, also truncated');
  // The down sentence no longer says the hub is the only path.
  // The connect-time clause is appended AFTER the down sentence and the tail
  // is reserved, so with these names (and this 64-member list) the block fits exactly -- the down sentence
  // sits immediately before the clause and the clause closes the block, on both link states.
  assert.ok(down.endsWith(' Hub down; members still go direct (else peer_unreachable).' + S.PROTOCOL.BOX_LIVE_STATE_CLAUSE),
    'hub down: the block ends with the down sentence followed by the connect-time clause');
  assert.ok(up.endsWith(S.PROTOCOL.BOX_LIVE_STATE_CLAUSE),
    'hub up: the connect-time clause closes the block');
  assert.ok(up.includes('member-0-'), 'the names that DO fit are the real ones, in order');

  // Names long enough to eat the whole list budget: the block still yields its list rather than its
  // sentences — the two hard promises (≤ the cap, and the ssh refusal) hold for any name lengths.
  const worst = ['L'.repeat(48), 'H'.repeat(48)];
  for (const hubConnected of [true, false]) {
    const block = S.PROTOCOL.buildBoxContextBlock({ boxName: worst[0], hubName: worst[1], hubConnected, relayMembers: many });
    assert.ok(block.length <= MAX, `48-char box/hub names: ${block.length} chars (max ${MAX})`);
    assert.ok(block.includes('Never ssh to a pool member'), 'and the ssh refusal is still readable');
  }

  // A single very long name is clipped to 24 chars rather than spending the whole budget on itself.
  const long = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: ['y'.repeat(200)] });
  if (long.includes(' Members: ')) {
    assert.ok(!long.includes('y'.repeat(25)), 'a name is clipped to 24 chars');
  } else {
    assert.match(long, /\+1 more/, 'or it collapses to the truncation notice when it cannot fit at all');
  }
  assert.equal(S.PROTOCOL.BOX_CONTEXT_MEMBER_NAME_MAX_CHARS, 24, 'the clip is part of the contract');
});

// =============================================================================================
// The context block names a member's relay-label aliases and its coordinator mark, so
// an agent that hears the owner say "alpha" finds `alpha-0001`; legacy string members render unchanged.
// =============================================================================================

test('the hub block renders aliases and the coordinator mark, within the cap', () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  const block = S.PROTOCOL.buildBoxContextBlock({ kind: 'hub', selfName: 'Hub', members: [
    { name: 'alpha-0001', aliases: ['alpha'], coordinator: true },
    { name: 'box-b', aliases: ['laptop'] },
  ] });
  assert.ok(block.includes('alpha-0001 (coordinator; aka alpha)'), block);
  assert.ok(block.includes('box-b (aka laptop)'), block);
  assert.ok(block.length <= MAX, `hub block is ${block.length} chars (max ${MAX})`);
});

test('the box block renders the same shapes; legacy strings are byte-for-byte unchanged', () => {
  assert.ok(S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: [
    { name: 'alpha-0001', aliases: ['alpha'], coordinator: true },
  ] }).includes('alpha-0001 (coordinator; aka alpha)'));
  // The three short shapes: aka only, coordinator only, and a bare (legacy) name.
  assert.ok(S.PROTOCOL.buildBoxContextBlock({ kind: 'hub', selfName: 'H', members: [{ name: 'b', aliases: ['bb'] }] })
    .includes('b (aka bb)'));
  assert.ok(S.PROTOCOL.buildBoxContextBlock({ kind: 'hub', selfName: 'H', members: [{ name: 'a', coordinator: true }] })
    .includes('a (coordinator)'));
  // A bare string member renders exactly as today — the name alone, no decoration.
  assert.ok(S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: ['M'] })
    .includes(' Members: M.'), 'the legacy ` Members: M.` clause is unchanged');
});

test('when the list must shrink, aliases drop before names and the coordinator mark drops last', () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  // 12 members: their decorated form (name + aka) cannot all fit the list budget, but the names (with
  // the coordinator mark) can — so the aliases are the part that yields, never the names.
  // The connect-time clause is RESERVED in the tail, so the list budget shrank
  // by its 58 characters. The pre-change names (`member-${i}`) no longer fit: at the 600 cap the list drops
  // to bare truncated names and the coordinator mark with it, so the names are kept SHORT here (the
  // shortest change that keeps the `name (coordinator)` level fitting) while the aliases stay long (so
  // that level is the rich one that must yield) — the drop ORDER under test is unchanged, only the byte
  // size of the roster.
  const members = Array.from({ length: 12 }, (_, i) => ({
    name: `m${i}`, aliases: [`alias-${i}-${'y'.repeat(18)}`], coordinator: i === 0,
  }));
  const block = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: members });
  assert.ok(block.length <= MAX, `block is ${block.length} chars (max ${MAX})`);
  assert.equal(block.includes(' (aka '), false, 'aliases are dropped first');
  assert.ok(block.includes('m0'), 'the names survive');
  assert.ok(block.includes('m0 (coordinator)'), 'the coordinator mark is kept until last');
});

// =============================================================================================
// A pool member is reached DIRECTLY — the member's own LAN address or relay —
// and the hub is only the fallback; with the hub down the block says so and names `peer_unreachable`.
// =============================================================================================

test('the box block reaches pool members directly, never only "through the hub"', () => {
  const block = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', relayMembers: ['M'] });
  assert.ok(block.includes('directly'), 'the block says members are reached directly');
  assert.equal(block.includes('reach any pool member through the hub'), false,
    'no sentence presents "through the hub" as the only way');
});

test('with the hub down the block says calls still go direct and names peer_unreachable', () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  const many = Array.from({ length: 64 }, (_, index) => `member-${index}-${'x'.repeat(40)}`);
  for (const [label, relayMembers] of [['3 members', ['Lab Box A', 'Book-b', 'Hub C1']], ['64 long names', many]]) {
    const block = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', hubConnected: false, relayMembers });
    assert.ok(block.includes('still go direct'), `${label}: the down sentence says calls still go direct`);
    assert.ok(block.includes('peer_unreachable'), `${label}: and names peer_unreachable as the failure`);
    assert.ok(block.length <= MAX, `${label}: block is ${block.length} chars (max ${MAX})`);
  }
});

test('a status whose peers have candidates reaches members, so the host tools stay listed', async () => {
  const status = {
    role: 'none',
    members: [],
    peers: [{ instanceId: 'x', candidates: [{ kind: 'lan', url: 'https://lan-peer.invalid:3466' }] }],
  };
  assert.equal(S.hubBridgeClient.reachesMembers(status), true, 'a peer with a candidate reaches members');
  assert.equal(S.hubBridgeClient.reachesMembers({ ...status, peers: [{ instanceId: 'x', candidates: [] }] }), false,
    'a peer with no candidate reaches nothing');
  assert.equal(S.hubBridgeClient.reachesMembers({ role: 'none', members: [] }), false, 'no peers key and no members');
  for (const empty of [null, undefined, 'nope', 7, {}, { peers: null }, { peers: 'x' }, { peers: [null] }]) {
    assert.equal(S.hubBridgeClient.reachesMembers(empty), false, `reachesMembers(${JSON.stringify(empty)}) is false`);
  }

  // The visibility half: the hub is down and every lane is a direct peer lane, so the five
  // member-reaching HOST_TOOLS are listed. Which tools those are is the topology rule's, not this test's — the
  // host-only set is unchanged here, and the hub-only three stay hidden without a hub.
  const stub = pcallTool.withStatusStub(status);
  try {
    S.hubBridgeClient._resetForTests();
    const { hide } = await S.hubBridgeClient.resolveHideTools({ tools: S.MCP_TOOLS, env: {}, sessionId: 'sess-peers' });
    for (const name of S.hubBridgeClient.HOST_TOOLS) {
      assert.equal(hide.has(name), false, `${name} stays listed: a peer candidate reaches that member directly`);
    }
    assert.equal(S.hubBridgeClient.HOST_TOOLS.length, 5, 'the host set is five tools');
    assert.equal(hide.has('hub_mcp_list_tools'), true, 'the hub-only tools stay hidden without a hub');
  } finally {
    S.hubBridgeClient._resetForTests();
    stub.restore();
  }

  // A box session with no hub and a peer candidate lists the six member-reaching tools too.
  const boxStub = pcallTool.withStatusStub({ ...status, role: 'box' });
  try {
    S.hubBridgeClient._resetForTests();
    const { hide } = await S.hubBridgeClient.resolveHideTools({ tools: S.MCP_TOOLS, env: {}, sessionId: 'sess-peers-box' });
    for (const name of ['hub_exec', 'hub_read_file', 'hub_list', 'hub_put_file', 'hub_machine_state', 'hub_session_read']) {
      assert.equal(hide.has(name), false, `a box session lists ${name}`);
    }
  } finally {
    S.hubBridgeClient._resetForTests();
    boxStub.restore();
  }
});

test('no `machine` description quotes an invented machine name any more', () => {
  const names = ['box-a', 'box-b'];
  const hubTools = S.MCP_TOOLS.filter((tool) => tool.name.startsWith('hub_'));
  assert.ok(hubTools.length >= 4, 'the hub_* family is served');
  for (const tool of hubTools) {
    const machine = tool.inputSchema && tool.inputSchema.properties && tool.inputSchema.properties.machine;
    if (!machine) continue;
    for (const name of names) {
      assert.equal(machine.description.includes(name), false,
        `${tool.name}: the machine description must not quote '${name}' — it is not this pool's roster`);
    }
  }
  // The four host tools point at the ONE source of names the session actually has.
  const byName = Object.fromEntries(S.MCP_TOOLS.map((tool) => [tool.name, tool]));
  for (const name of ['hub_exec', 'hub_read_file', 'hub_list', 'hub_put_file']) {
    assert.ok(byName[name].inputSchema.properties.machine.description
      .includes('as listed in the Machine context line'), `${name} points at the Machine context line`);
  }
  // And nothing else in the served contract quotes them either (schemas, tool descriptions, guidance).
  const served = JSON.stringify(S.MCP_TOOLS);
  for (const name of names) assert.equal(served.includes(name), false, `no served text quotes '${name}'`);
});

// =============================================================================================
// A
// `hub_exec` whose command ssh's to a machine this session can already reach is refused LOCALLY,
// naming the call to make, and the bridge is never asked. The names come from the SAME memoised
// probe as the visibility gate (here a relay member, as a box session sees it). `options.env` is
// passed explicitly because a hermetic Memda child has no CTM (`MEMDA_CTM_API=0`); the probe then
// reads the stubbed status exactly as production reads a live one.
// =============================================================================================

S.POOL_STATUS = {
  role: 'none',
  hubs: [],
  poolMembers: 0,
  session: null,
  relayMembers: [{ instanceId: 'member-m-1', displayName: 'M' }],
};

test('hub_exec refuses an ssh to a pool member before sending anything', async () => {
  const stub = pcallTool.withStatusStub(S.POOL_STATUS);
  try {
    const refused = await pcallTool.withStubbedBridge(
      () => ({ ok: true, result: { exit_code: 0, stdout: '', stderr: '', timed_out: false } }),
      async () => {
        await assert.rejects(
          () => S.hubBridgeClient.runHubTool('hub_exec', { command: "ssh M 'uptime'" }, CALLER, { env: {} }),
          (error) => {
            assert.equal(error.code, 'use_machine_param');
            assert.match(error.message, /^use_machine_param: don't ssh to pool member 'M'/);
            assert.match(error.message, /machine: 'M'/);
            return true;
          },
        );
        // The member's INSTANCE ID is a name too, and the refusal still names the display name.
        await assert.rejects(
          () => S.hubBridgeClient.runHubTool('hub_exec', { command: 'ssh member-m-1 uptime' }, CALLER, { env: {} }),
          (error) => {
            assert.equal(error.code, 'use_machine_param');
            assert.match(error.message, /machine: 'M'/);
            return true;
          },
        );
        return null;
      },
    );
    assert.deepEqual(refused.calls, [], 'a refused command sends ZERO bridge requests');

    // A destination that is not a pool member is none of this machine's business: it reaches the bridge.
    const allowed = await pcallTool.withStubbedBridge(
      () => ({ ok: true, result: { exit_code: 0 } }),
      () => S.hubBridgeClient.runHubTool('hub_exec', { command: 'ssh github.com' }, CALLER, { env: {} }),
    );
    assert.equal(allowed.calls.length, 1, 'an ssh elsewhere is passed through');
    assert.equal(allowed.calls[0].op, 'exec');
    assert.equal(allowed.result.ok, true);

    // A relay member reached as `user@name` (the incident's near-miss) is refused too.
    await pcallTool.withStubbedBridge(
      () => ({ ok: true, result: {} }),
      async () => {
        await assert.rejects(
          () => S.hubBridgeClient.runHubTool('hub_exec', { command: 'ssh -o BatchMode=yes user@m uptime' }, CALLER, { env: {} }),
          (error) => error.code === 'use_machine_param',
        );
        return null;
      },
    );
  } finally { stub.restore(); }
});

test('a bare-name roster refuses too (an older CTM shape)', async () => {
  // Some CTMs announce members as plain names rather than rows; those names are still names.
  const stub = pcallTool.withStatusStub({ role: 'none', hubs: [], poolMembers: 0, session: null, members: ['M'] });
  try {
    const refused = await pcallTool.withStubbedBridge(
      () => ({ ok: true, result: {} }),
      async () => {
        await assert.rejects(
          () => S.hubBridgeClient.runHubTool('hub_exec', { command: "ssh M 'uptime'" }, 'caller-strings', { env: {} }),
          (error) => {
            assert.equal(error.code, 'use_machine_param');
            assert.match(error.message, /machine: 'M'/);
            return true;
          },
        );
        return null;
      },
    );
    assert.deepEqual(refused.calls, [], 'still nothing sent');
  } finally { stub.restore(); }
});

test('an unreadable probe refuses nothing (no names known) — the command runs', async () => {
  const stub = pcallTool.withStatusStub(null); // CTM unreachable / older CTM
  try {
    const result = await pcallTool.withStubbedBridge(
      () => ({ ok: true, result: { exit_code: 0 } }),
      () => S.hubBridgeClient.runHubTool('hub_exec', { command: "ssh M 'uptime'" }, CALLER, { env: {} }),
    );
    assert.equal(result.calls.length, 1, 'with no status there are no names, so nothing is refused');
  } finally { stub.restore(); }
});

// =============================================================================================
// The agent text tells the truth about reach. A pool member is reached at its
// OWN origin — its LAN address, its own url, or its relay origin — with no hub required; a member
// whose `status.reach` row has NO origin is named WITH the pool's own literal fix; and an advertised
// but UNVERIFIED address no longer makes the client claim direct reach, so the visibility gate reads
// `reach` instead of a bare candidate. No MCP tool is added, renamed or re-schema'd.
// =============================================================================================

const REACH_FIX = 'tools/relay-ops.sh enroll --name box-a --ssh <user@box-a>';
const REACH_PEERS = [{ instanceId: 'ctm-box-a-1', candidates: [{ kind: 'relay', url: 'https://box-a.r.example.test', lastOkAt: 0 }] }];
const REACH_SELF = {
  origin: null, verified: null, at: 0, code: '', reason: 'not_enrolled',
  fix: 'tools/relay-ops.sh enroll --name box-self --ssh <user@box-self>',
};
const REACH_MEMBER = (extra) => ({
  instanceId: 'ctm-box-a-1', displayName: 'box-a', origin: null, verified: false, lastOkAt: 0,
  reason: 'not_enrolled', fix: REACH_FIX, ...extra,
});
// A POLICY-FORBIDDEN member — a managed laptop that runs no relay software by policy
// and is reached on its LAN (off-LAN, through a LAN member). Its row keeps reason `relay_forbidden_by_policy`
// and a short notice sentence as its fix, which names no `tools/relay-ops.sh` verb.
const REACH_POLICY_FIX = 'none — reachable only on the LAN by policy (no relay on this machine)';
// The block's own clause for such a row: the quoted+clipped name, then the notice sentence, and NO
// ` -- fix: ` tail — so the row is never read as a gap to enroll.
const policyClause = (name) => ` '${name}' is reachable only on the LAN by policy (no relay on this machine)`;
const REACH_POLICY_MEMBER = (extra) => ({
  instanceId: 'ctm-examplelaptop-1', displayName: 'Example Laptop', origin: null, verified: false, lastOkAt: 0,
  reason: 'relay_forbidden_by_policy', fix: REACH_POLICY_FIX, ...extra,
});
/** A non-box session (role 'none', no roster of its own) that dials one member through the peer lane. */
const REACH_STATUS = (member) => ({
  role: 'none', hubs: [], poolMembers: 0, members: [], session: null,
  peers: REACH_PEERS,
  reach: { self: REACH_SELF, members: [member] },
});
const REACH_GAP_STATUS = REACH_STATUS(REACH_MEMBER());
const REACH_PROVEN_STATUS = REACH_STATUS(REACH_MEMBER({ origin: 'https://box-a.r.example.test', verified: true, reason: null, fix: null }));
/** The same status, but as the session's own box context (role 'box' with a connected hub). */
const reachBoxStatus = (reach) => ({
  role: 'box', hubs: [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub B', connected: true }],
  poolMembers: 0, members: [], session: null, self: { instanceId: 'box-self', displayName: 'Box Self' }, reach,
});

async function withReachStatus(status, body) {
  const stub = pcallTool.withStatusStub(status);
  S.hubBridgeClient._resetForTests();
  try { return await body(); } finally { S.hubBridgeClient._resetForTests(); stub.restore(); }
}

test('an unverified address never claims direct reach; a proven origin does', async () => {
  // The one fact both statuses share is the peer candidate: an address the machine has NOT reached yet.
  assert.equal(S.hubBridgeClient.reachesMembers(REACH_PROVEN_STATUS), true,
    'a member whose own origin is published AND verified is direct reach');
  assert.equal(S.hubBridgeClient.reachesMembers(REACH_GAP_STATUS), false,
    'the same candidate, unverified and origin-less, is not');

  // The second half of "verified": a peer-lane candidate of that member that ANSWERED is proof
  // too, even while the published stamp is missing.
  const dialled = REACH_STATUS(REACH_MEMBER({ origin: 'https://box-a.r.example.test', lastOkAt: 1794797343571 }));
  assert.equal(S.hubBridgeClient.reachesMembers(dialled), true, 'a relay candidate that answered proves reach');

  // A status with NO `reach` key (an older CTM) keeps today's answer: a mixed-version pool is never
  // stripped of its direct lane. `members` (the machine's own dial roster) keeps its meaning too.
  const older = { role: 'none', hubs: [], members: [], session: null, peers: REACH_PEERS };
  assert.equal(S.hubBridgeClient.reachesMembers(older), true, 'no reach key -> the old candidate rule');
  assert.equal(S.hubBridgeClient.reachesMembers({ ...older, peers: [{ instanceId: 'x', candidates: [] }] }), false);

  // The visibility gate reads the same answer: nothing proves reach, so the whole hub_* family hides...
  const gapHide = await withReachStatus(
    REACH_GAP_STATUS, () => S.hubBridgeClient.resolveHideTools({ tools: S.MCP_TOOLS, env: {}, sessionId: 'sess-reach-gap' }));
  assert.equal(gapHide.hide.size, 8, 'an unproven candidate hides the whole hub_* family');

  // ...and a proven origin keeps the five member-reaching host tools listed, hiding only the hub-only three.
  const provenHide = await withReachStatus(
    REACH_PROVEN_STATUS, () => S.hubBridgeClient.resolveHideTools({ tools: S.MCP_TOOLS, env: {}, sessionId: 'sess-reach-proven' }));
  for (const name of S.hubBridgeClient.HOST_TOOLS) {
    assert.equal(provenHide.hide.has(name), false, `${name} stays listed: a proven origin reaches that member`);
  }
  assert.deepEqual([...provenHide.hide].sort(), ['hub_mcp_call', 'hub_mcp_list_tools', 'hub_session_read'],
    'only the hub-only three stay hidden without a hub');
});

test('the box text states the origin, and names a no-origin member with its fix', async () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  const gapContext = await withReachStatus(
    reachBoxStatus(REACH_GAP_STATUS.reach), () => S.hubBridgeClient.boxContext({ sessionId: 'ctx-gap', env: {} }));
  const provenContext = await withReachStatus(
    reachBoxStatus(REACH_PROVEN_STATUS.reach), () => S.hubBridgeClient.boxContext({ sessionId: 'ctx-proven', env: {} }));
  const olderContext = await withReachStatus(
    reachBoxStatus(undefined), () => S.hubBridgeClient.boxContext({ sessionId: 'ctx-older', env: {} }));

  // The gap travels as `{name, fix, reason?}` rows (the status row adds `reason`), and only
  // while there is something to report — an older CTM's status (no `reach` key at all) carries no such
  // key, so its context object is byte-identical to before.
  assert.deepEqual(gapContext.reachGaps, [{ name: 'box-a', fix: REACH_FIX, reason: 'not_enrolled' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(gapContext, 'reach'), false,
    'the raw reach block is not copied into the context — only the gaps it names');
  assert.equal(Object.prototype.hasOwnProperty.call(provenContext, 'reachGaps'), false,
    'a proven member is not a gap');
  assert.equal(Object.prototype.hasOwnProperty.call(olderContext, 'reachGaps'), false,
    'a status without reach carries no gaps');
  assert.equal(JSON.stringify(olderContext), JSON.stringify({ boxName: 'Box Self', hubName: 'Hub B', hubConnected: true, relayMembers: [] }),
    'the whole context object is unchanged for an older CTM');

  const gapBlock = S.PROTOCOL.buildBoxContextBlock(gapContext);
  const provenBlock = S.PROTOCOL.buildBoxContextBlock(provenContext);
  assert.notEqual(gapBlock, provenBlock, 'the two sentences differ');
  assert.equal(provenBlock, S.PROTOCOL.buildBoxContextBlock({ boxName: 'Box Self', hubName: 'Hub B', hubConnected: true }),
    'a pool with no gap renders the block it always did');

  for (const [label, block] of [['no-origin member', gapBlock], ['proven member', provenBlock]]) {
    // Each member is reached at its own origin (LAN, its own url, or its relay origin) and the
    // hub is not required — stated in the fixed prose, so it holds in every link state.
    assert.match(block, /own origin/, `${label}: the origin is named`);
    assert.ok(block.includes('(LAN, url or relay)'), `${label}: the origin kinds are named`);
    assert.ok(block.includes('the hub is not required'), `${label}: the hub is not required`);
    assert.equal(block.includes('through the hub'), false, `${label}: no sentence says the hub is the only way`);
    assert.equal(/only (reach|way)[^.]*hub|hub[^.]*only (reach|way)/i.test(block), false,
      `${label}: the hub is never presented as the only path`);
    assert.ok(block.length <= MAX, `${label}: block is ${block.length} chars (max ${MAX})`);
  }

  // The member with no origin is NAMED, with the pool's own literal fix, in one clause.
  assert.ok(gapBlock.includes("No origin for 'box-a'"), `the member is named: ${JSON.stringify(gapBlock)}`);
  assert.ok(gapBlock.includes(REACH_FIX), 'and the literal fix is quoted verbatim');
  assert.equal(provenBlock.includes('No origin for'), false, 'a proven member produces no gap clause');
  // A second gap collapses to a count rather than growing the block without bound. (Its fix is a real
  // relay-ops verb — the old "none — this machine dials out (reverse reach)" sentence is gone;
  // Policy-forbidden machines are a whole clause of their own now, see the test below.)
  const twoGaps = S.PROTOCOL.buildBoxContextBlock({ ...gapContext, reachGaps: [{ name: 'box-a', fix: REACH_FIX }, { name: 'hub', fix: 'tools/relay-ops.sh doctor --probe --name hub' }] });
  assert.ok(twoGaps.includes("No origin for 'box-a'") && twoGaps.includes('(+1 more)'), 'the rest collapse to a count');
  assert.ok(twoGaps.length <= MAX, `two gaps: block is ${twoGaps.length} chars (max ${MAX})`);
  // A gap with no fix still names the member (never a silent blank) and never invents a command.
  const noFix = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', reachGaps: [{ name: 'box-a' }] });
  assert.ok(noFix.includes("No origin for 'box-a'."), `named without a fix: ${JSON.stringify(noFix)}`);
  assert.equal(noFix.includes('-- fix:'), false, 'and no fix is invented');

  // The down state keeps both halves: the gap clause (with its fix) AND the down sentence -- which
  // now sits immediately before the connect-time clause, which closes the block. The reserved
  // tail is what survives; the HEAD's generic prose is what yields to make room for the fix clause.
  const gapDown = S.PROTOCOL.buildBoxContextBlock({ ...gapContext, hubConnected: false });
  assert.ok(gapDown.includes(REACH_FIX), 'hub down: the fix survives');
  assert.ok(gapDown.endsWith(' Hub down; members still go direct (else peer_unreachable).' + S.PROTOCOL.BOX_LIVE_STATE_CLAUSE),
    'hub down: the block ends with the down sentence followed by the connect-time clause');
  assert.ok(gapDown.length <= MAX, `hub down + gap: block is ${gapDown.length} chars (max ${MAX})`);
});

test('a policy-forbidden member renders the LAN-only notice clause, never an enroll fix', async () => {
  const MAX = S.PROTOCOL.BOX_CONTEXT_MAX_CHARS;
  // A box whose pool has one real gap (box-a) and one policy-forbidden company laptop (Example Laptop).
  const mixed = await withReachStatus(
    reachBoxStatus({ self: REACH_SELF, members: [REACH_MEMBER(), REACH_POLICY_MEMBER()] }),
    () => S.hubBridgeClient.boxContext({ sessionId: 'ctx-policy', env: {} }));
  // The policy row is CARRIED THROUGH with its reason, so the block can tell it from a real gap.
  assert.deepEqual(mixed.reachGaps, [
    { name: 'box-a', fix: REACH_FIX, reason: 'not_enrolled' },
    { name: 'Example Laptop', fix: REACH_POLICY_FIX, reason: 'relay_forbidden_by_policy' },
  ]);

  const block = S.PROTOCOL.buildBoxContextBlock(mixed);
  // The real gap keeps today's clause, byte-for-byte.
  assert.ok(block.includes(` No origin for 'box-a' -- fix: ${REACH_FIX}.`), `the gap clause is unchanged: ${JSON.stringify(block)}`);
  // The policy member gets its own short clause, with NO `-- fix:` tail and no enroll command.
  assert.ok(block.includes(`${policyClause('Example Laptop')}.`), `the policy clause is named: ${JSON.stringify(block)}`);
  assert.equal(block.includes(REACH_POLICY_FIX), false, 'the policy fix text is never quoted as an action');
  assert.equal(block.includes('Example Laptop -- fix:'), false, 'a policy member is never rendered as a -- fix: gap');
  assert.equal(/relay-ops\.sh[^.]*corp-laptop/i.test(block), false, 'no enroll command is invented for the policy member');
  assert.ok(block.length <= MAX, `mixed block is ${block.length} chars (max ${MAX})`);

  // A pool with ONLY a policy member renders the policy clause and no gap clause at all.
  const policyOnly = await withReachStatus(
    reachBoxStatus({ self: REACH_SELF, members: [REACH_POLICY_MEMBER()] }),
    () => S.hubBridgeClient.boxContext({ sessionId: 'ctx-policy-only', env: {} }));
  const policyOnlyBlock = S.PROTOCOL.buildBoxContextBlock(policyOnly);
  assert.ok(policyOnlyBlock.includes(`${policyClause('Example Laptop')}.`), 'the policy clause renders alone');
  assert.equal(policyOnlyBlock.includes('No origin for'), false, 'no gap clause for a policy-only pool');
  assert.equal(policyOnlyBlock.includes('relay-ops.sh'), false, 'a policy-only pool names no relay-ops verb at all');
  assert.ok(policyOnlyBlock.length <= MAX, `policy-only block is ${policyOnlyBlock.length} chars (max ${MAX})`);

  // Several policy members collapse to a count — and that count never absorbs the real gap beside them.
  const twoPolicy = S.PROTOCOL.buildBoxContextBlock({
    ...mixed,
    reachGaps: [
      { name: 'box-a', fix: REACH_FIX, reason: 'not_enrolled' },
      { name: 'Example Laptop', fix: REACH_POLICY_FIX, reason: 'relay_forbidden_by_policy' },
      { name: 'Example Laptop 2', fix: REACH_POLICY_FIX, reason: 'relay_forbidden_by_policy' },
    ],
  });
  assert.ok(twoPolicy.includes(` No origin for 'box-a' -- fix: ${REACH_FIX}.`), 'the single gap keeps its own clause');
  assert.ok(twoPolicy.includes(`${policyClause('Example Laptop')} (+1 more).`), `two policy rows collapse: ${JSON.stringify(twoPolicy)}`);
  assert.ok(twoPolicy.length <= MAX, `two-policy block is ${twoPolicy.length} chars (max ${MAX})`);

  // An older CTM: a reach row with NO `reason` is a plain gap, byte-for-byte as before.
  const olderRow = S.PROTOCOL.buildBoxContextBlock({ boxName: 'b', hubName: 'h', reachGaps: [{ name: 'box-a', fix: REACH_FIX }] });
  assert.ok(olderRow.includes(` No origin for 'box-a' -- fix: ${REACH_FIX}.`), 'a reason-less row renders the old gap clause');
  assert.equal(olderRow.includes('is reachable only on the LAN by policy'), false, 'no policy clause without a reason');
});

test('the tool surface is unchanged — no tool is added, renamed or re-schema\'d', () => {
  const names = S.MCP_TOOLS.map((tool) => tool.name);
  assert.deepEqual(names.filter((name) => name.startsWith('hub_')).sort(), [
    'hub_exec', 'hub_list', 'hub_machine_state', 'hub_mcp_call', 'hub_mcp_list_tools',
    'hub_put_file', 'hub_read_file', 'hub_session_read',
  ], 'the hub_* family is exactly the eight tools it was');
  // The reach text lives in the block, not in a new tool: no served name is about reach/origin.
  assert.equal(names.filter((name) => /reach|origin|peer/.test(name)).length, 0, 'no reach tool was added');
});