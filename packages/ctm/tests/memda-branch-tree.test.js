'use strict';

// Phase 2 of the durable-branch work: the visible conversation is a projection of
// the append-only message TREE (each message carries uuid + parentUuid, exactly
// like the Memda jsonl). Editing a prompt appends a SIBLING under the same parent;
// the visible thread is the root->leaf "active path" from a mutable head-leaf
// pointer; the pager on a node is its sibling set. These are the pure helpers that
// drive that projection — no DOM. Loaded under vm like memda-branch-attachments.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const historyIntegrity = require('../public/js/memda-history-integrity.js');

function loadMemdaSession(historyIntegrity) {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  // isConversationGraphMessage now reads sessionRuntimeHelpers().v2KindRenderer,
  // so this file must load memda-session-runtime-helpers.js into the SAME sandbox before
  // memda-session.js runs, or every buildMessageTree call throws "must load before this
  // operation".
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const docStub = new Proxy({}, { get: () => noopProxy });
  const sandbox = {
    window: historyIntegrity ? { MemdaHistoryIntegrity: historyIntegrity } : {}, document: docStub, navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (s) => s, DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

let ts = 100;
function node(uuid, parentUuid, role, content) {
  return { uuid, parentUuid: parentUuid || null, role, content, timestamp: ts++ };
}
// Build the comparison array in THIS realm — values returned from the vm have a
// different Array prototype, so deepEqual(strict) would reject a structural match.
function rc(list) { return Array.from(list || [], (x) => x.role + ':' + x.content); }

// Linear conversation: root -> u1 -> u2 -> u3 -> u4
function linear() {
  return [
    node('u1', null, 'user', 'first prompt'),
    node('u2', 'u1', 'assistant', 'first answer'),
    node('u3', 'u2', 'user', 'second prompt'),
    node('u4', 'u3', 'assistant', 'second answer'),
  ];
}
// Real jsonl shape: ASSISTANT records parent to TOOL-PART uuids (the agent appends
// tool_call/tool_result parts between the user prompt and the reply), NOT to the user
// message. The user/assistant-only tree must bridge those dangling edges to the linear
// predecessor, else activePathFromHead truncates and the old branch leaks as a duplicate
// (observed with MEMDA_BRANCH_TREE on).
function withToolPartEdges() {
  return [
    node('t1', null, 'user', 'first prompt'),
    node('t2', 'toolpartX', 'assistant', 'first answer'),    // dangling: parent is a tool part
    node('t3', 't2', 'user', 'second prompt'),               // valid: user -> assistant
    node('t4', 'toolpartY', 'assistant', 'second answer'),   // dangling
    node('t3b', 't2', 'user', 'second prompt v2'),           // sibling of t3 under t2 (valid edge)
    node('t4b', 'toolpartZ', 'assistant', 'second answer v2'), // dangling
  ];
}

test('activePathFromHead bridges dangling parent edges (assistant->toolpart), excluding the old branch', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withToolPartEdges());
  assert.deepEqual(rc(WS.activePathFromHead('t4b', tree)),
    ['user:first prompt', 'assistant:first answer', 'user:second prompt v2', 'assistant:second answer v2'],
    'the old t3/t4 branch is off the active path');
  // page back through the old sibling restores its whole tail
  assert.deepEqual(rc(WS.activePathFromHead('t4', tree)),
    ['user:first prompt', 'assistant:first answer', 'user:second prompt', 'assistant:second answer']);
});

test('pagerForNode + leaves work across dangling edges (sibling set under the shared assistant)', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withToolPartEdges());
  const a = WS.pagerForNode('t3', tree);
  const b = WS.pagerForNode('t3b', tree);
  assert.deepEqual({ i: a.index, t: a.total }, { i: 0, t: 2 });
  assert.deepEqual({ i: b.index, t: b.total }, { i: 1, t: 2 });
  assert.equal(WS.defaultHeadLeaf(tree), 't4b');
  assert.equal(WS.newestLeaf('t3b', tree), 't4b', 't4b attaches to t3b via the linear bridge');
});

// Edit u3 (mid-thread) -> sibling u3b under the same parent u2, then answer u4b.
function withEdit() {
  return linear().concat([
    node('u3b', 'u2', 'user', 'second prompt v2'),
    node('u4b', 'u3b', 'assistant', 'second answer v2'),
  ]);
}

test('buildMessageTree + activePathFromHead: linear chain returns the full path', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(linear());
  assert.deepEqual(rc(WS.activePathFromHead('u4', tree)),
    ['user:first prompt', 'assistant:first answer', 'user:second prompt', 'assistant:second answer']);
});

test('partial narration remains in display order without becoming a sibling answer branch', () => {
  const WS = loadMemdaSession();
  const messages = [
    node('u1', null, 'user', 'deliver it'),
    { ...node('n1', 'u1', 'assistant', 'Checking the destination.'), metadata: { partial: true } },
    { ...node('n2', 'u1', 'assistant', 'Delivery verified against Slack.'), metadata: { partial: true } },
    node('a1', 'u1', 'assistant', 'Done.'),
  ];
  const tree = WS.buildMessageTree(messages);

  assert.deepEqual(rc(WS.activePathFromHead('a1', tree)), [
    'user:deliver it',
    'assistant:Done.',
  ]);
  assert.deepEqual(rc(WS._reinsertStrayRowsForTest(WS.activePathFromHead('a1', tree), messages)), [
    'user:deliver it',
    'assistant:Checking the destination.',
    'assistant:Delivery verified against Slack.',
    'assistant:Done.',
  ]);
  assert.equal(WS.pagerForNode('a1', tree), null, 'narration does not create an answer pager');
});

test('durable system activity remains visible without becoming a conversation branch', () => {
  const WS = loadMemdaSession();
  const messages = [
    node('u1', null, 'user', 'verify the contract'),
    {
      ...node('activity1', null, 'system', 'Memda activity log for this prompt.'),
      liveActivity: true,
      metadata: {
        source: 'memda-completed-turn-activity',
        ownerMessageUuid: 'u1',
        completed: true,
        turnSegments: [{
          kind: 'reasoning',
          availability: 'available',
          visibility: 'raw',
          text: 'Checked the provider contract.',
        }],
      },
    },
    node('a1', 'u1', 'assistant', 'Contract verified.'),
  ];
  const tree = WS.buildMessageTree(messages);

  assert.deepEqual(Object.keys(tree.nodes), ['u1', 'a1']);
  assert.deepEqual(rc(WS.activePathFromHead('a1', tree)), [
    'user:verify the contract',
    'assistant:Contract verified.',
  ]);
  const projected = WS._reinsertStrayRowsForTest(WS.activePathFromHead('a1', tree), messages);
  assert.deepEqual(rc(projected), [
    'user:verify the contract',
    'system:Memda activity log for this prompt.',
    'assistant:Contract verified.',
  ]);
  assert.equal(projected[1].metadata.turnSegments[0].visibility, 'raw');
});

test('activePathFromHead through a new sibling excludes the whole old tail', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withEdit());
  assert.deepEqual(rc(WS.activePathFromHead('u4b', tree)),
    ['user:first prompt', 'assistant:first answer', 'user:second prompt v2', 'assistant:second answer v2'],
    'old u3/u4 are off the active path');
});

test('activePathFromHead back through the old sibling restores the whole old tail', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withEdit());
  assert.deepEqual(rc(WS.activePathFromHead('u4', tree)),
    ['user:first prompt', 'assistant:first answer', 'user:second prompt', 'assistant:second answer']);
});

test('pagerForNode: a node whose parent has one child has no pager', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(linear());
  assert.equal(WS.pagerForNode('u1', tree), null);
  assert.equal(WS.pagerForNode('u3', tree), null);
});

test('pagerForNode: sibling set gives 0-based index and total (the < n/m > pager)', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withEdit());
  const a = WS.pagerForNode('u3', tree);
  const b = WS.pagerForNode('u3b', tree);
  assert.deepEqual({ index: a.index, total: a.total }, { index: 0, total: 2 });
  assert.deepEqual({ index: b.index, total: b.total }, { index: 1, total: 2 });
});

test('newestLeaf: walks down to the newest descendant', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withEdit());
  assert.equal(WS.newestLeaf('u2', tree), 'u4b', 'newest child chain from u2 ends at the edited tail leaf');
  assert.equal(WS.newestLeaf('u3', tree), 'u4', 'the old sibling subtree leaf');
});

test('defaultHeadLeaf: newest appended message is the active leaf', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withEdit());
  assert.equal(WS.defaultHeadLeaf(tree), 'u4b');
});

test('switchSiblingHead: paging left/right picks the adjacent sibling and its newest leaf', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withEdit());
  // From the active edited tail (u4b, whose user node u3b is sibling index 1), page back.
  assert.equal(WS.switchSiblingHead('u3b', -1, tree), 'u4', 'left -> old sibling u3 subtree leaf u4');
  assert.equal(WS.switchSiblingHead('u3', 1, tree), 'u4b', 'right -> edited sibling u3b subtree leaf u4b');
  assert.equal(WS.switchSiblingHead('u3b', 1, tree), null, 'no sibling to the right');
});

test('buildMessageTree tolerates missing uuids and cycles without throwing', () => {
  const WS = loadMemdaSession();
  const msgs = [node('a', null, 'user', 'a'), { role: 'assistant', content: 'no-uuid' }, node('b', 'a', 'assistant', 'b')];
  const tree = WS.buildMessageTree(msgs);
  assert.deepEqual(rc(WS.activePathFromHead('b', tree)), ['user:a', 'assistant:b']);
  // self-cycle must not infinite-loop
  const cyc = WS.buildMessageTree([{ uuid: 'x', parentUuid: 'x', role: 'user', content: 'x', timestamp: 1 }]);
  assert.deepEqual(rc(WS.activePathFromHead('x', cyc)), ['user:x']);
});

test('buildMessageTree can admit only the verified checkpoint prefix', () => {
  const WS = loadMemdaSession();
  const messages = [
    { uuid: 'u1', displayParentUuid: '', role: 'user', content: 'prompt', historyIndex: 0 },
    { uuid: 'a1', displayParentUuid: 'u1', role: 'assistant', content: 'answer', historyIndex: 1 },
    { uuid: 'bad', displayParentUuid: 'missing', role: 'assistant', content: 'bad tail', historyIndex: 2 },
  ];
  const tree = WS.buildMessageTree(messages, { maxHistoryIndex: 1, repairEnabled: false });
  assert.deepEqual(Object.keys(tree.nodes).sort(), ['a1', 'u1']);
  assert.equal(tree.integrity.valid, true);
});

// --- displayParentUuid: the server-resolved exact edge (the live-engagement fix) ---
// In production the Memda jsonl threads parentUuid through tool_call/tool_result records,
// so an assistant's RAW parentUuid points to a tool part that is NOT in the rendered node
// set. Before, buildMessageTree bridged the dangling edge to the linear predecessor (a
// heuristic). Now readMemdaCtmHistory resolves displayParentUuid = nearest displayed
// ancestor, and buildMessageTree prefers it — so an edit-resend's two user siblings parent
// the SAME prior assistant and the old branch is excluded from the active path.
function dnode(uuid, displayParentUuid, role, content, rawParent) {
  return { uuid, parentUuid: rawParent || ('toolpart-of-' + uuid), displayParentUuid, role, content, timestamp: ts++ };
}
function withDisplayEdit() {
  // u1 -> a1 ; then user u2(old)->a2(old) and edited sibling u2b(new)->a2b(new), both under a1.
  return [
    dnode('u1', '', 'user', 'p1'),
    dnode('a1', 'u1', 'assistant', 'r1'),
    dnode('u2', 'a1', 'user', 'p2-old'),
    dnode('a2', 'u2', 'assistant', 'r2-old'),
    dnode('u2b', 'a1', 'user', 'p2-new'),
    dnode('a2b', 'u2b', 'assistant', 'r2-new'),
  ];
}

test('displayParentUuid drives the active path even when raw parents are tool parts', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withDisplayEdit());
  // The edited tail is the active path; the OLD branch (p2-old/r2-old) must NOT appear.
  assert.deepEqual(
    rc(WS.activePathFromHead('a2b', tree)),
    ['user:p1', 'assistant:r1', 'user:p2-new', 'assistant:r2-new'],
    'active path follows the displayParentUuid spine, old branch excluded'
  );
  // u2 and u2b are siblings under a1 (proves the duplicate is tucked behind the pager).
  assert.equal(tree.parentOf['u2'], 'a1');
  assert.equal(tree.parentOf['u2b'], 'a1');
  const pager = WS.pagerForNode('u2b', tree);
  assert.equal(pager.total, 2, 'two sibling versions');
  assert.equal(pager.index, 1, 'edited version is the second');
});

test('displayParentUuid="" resolves a root user (parent is the tree root, not a rendered node)', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withDisplayEdit());
  const rootParent = tree.parentOf['u1'];
  assert.ok(!tree.nodes[rootParent], 'root user does not parent to any rendered message');
  assert.deepEqual(rc(WS.activePathFromHead('u1', tree)), ['user:p1'], 'active path starts cleanly at the root user');
});

test('an explicit missing display parent is a page boundary only while older rows remain', () => {
  const WS = loadMemdaSession();
  const suffix = [
    dnode('u2', 'a1-not-loaded', 'user', 'suffix prompt'),
    dnode('a2', 'u2', 'assistant', 'suffix answer'),
  ];

  const partialTree = WS.buildMessageTree(suffix, { allowPageBoundary: true });
  assert.equal(partialTree.integrity.valid, true);
  assert.equal(partialTree.integrity.pageBoundaryCount, 1);
  assert.deepEqual(rc(WS.activePathFromHead('a2', partialTree)), ['user:suffix prompt', 'assistant:suffix answer']);

  const completeTree = WS.buildMessageTree(suffix, { allowPageBoundary: false });
  assert.equal(completeTree.integrity.valid, false);
  assert.equal(completeTree.integrity.danglingParentCount, 1);
  assert.notEqual(completeTree.parentOf.u2, completeTree.parentOf.a2, 'missing explicit edge is never bridged to a predecessor');
});

test('page-boundary sentinels do not invent siblings across different unloaded parents', () => {
  const WS = loadMemdaSession();
  const suffix = [
    dnode('u2', 'older-parent-a', 'user', 'branch a'),
    dnode('u3', 'older-parent-b', 'user', 'branch b'),
  ];

  const tree = WS.buildMessageTree(suffix, { allowPageBoundary: true });
  assert.equal(tree.integrity.valid, true);
  assert.notEqual(tree.parentOf.u2, tree.parentOf.u3);
  assert.equal(WS.pagerForNode('u2', tree), null);
  assert.equal(WS.pagerForNode('u3', tree), null);

  const actualSiblings = WS.buildMessageTree([
    dnode('u4', 'older-shared-parent', 'user', 'version one'),
    dnode('u5', 'older-shared-parent', 'user', 'version two'),
  ], { allowPageBoundary: true });
  assert.deepEqual(
    { index: WS.pagerForNode('u5', actualSiblings).index, total: WS.pagerForNode('u5', actualSiblings).total },
    { index: 1, total: 2 },
  );
});

test('applyTreeProjection fails complete to audit order for invalid explicit topology', () => {
  const WS = loadMemdaSession();
  const history = [
    dnode('u1', '', 'user', 'root'),
    dnode('a1', 'u1', 'assistant', 'answer'),
    dnode('u2', 'missing-parent', 'user', 'detached but still visible'),
  ];
  const ws = {
    messages: history.slice(),
    auditMessages: history.slice(),
    headUuid: '',
    headFrozen: false,
    _histHasOlder: false,
    _historyProjectionValid: true,
    _historyInvalidVerdictCount: 1,
  };

  assert.equal(WS.applyTreeProjection(ws), false);
  assert.equal(ws.historyIntegrityError, 'dangling_display_parent');
  assert.deepEqual(rc(ws.messages), [
    'user:root',
    'assistant:answer',
    'user:detached but still visible',
  ]);
  assert.equal(WS.branchTreeActive(ws), false);
});

function withRootEditReplay() {
  return [
    { uuid: 'u1', role: 'user', content: 'root prompt old', timestamp: 1, displayParentUuid: '' },
    { uuid: 'a1', role: 'assistant', content: 'root answer old', timestamp: 2, parentUuid: 'u1', displayParentUuid: 'u1' },
    {
      uuid: 'u1b', role: 'user', content: 'root prompt edited', timestamp: 3, displayParentUuid: '',
      metadata: { branchEdit: true, forkedFromMessageId: 'u1' },
    },
    { uuid: 'a1b', role: 'assistant', content: 'root answer edited', timestamp: 4, parentUuid: 'u1b', displayParentUuid: 'u1b' },
  ];
}

test('editing the first prompt replays as a root sibling, not a child of the old answer', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree(withRootEditReplay());
  assert.deepEqual(
    rc(WS.activePathFromHead('a1b', tree)),
    ['user:root prompt edited', 'assistant:root answer edited'],
    'edited root prompt starts a new root branch and hides the old root branch'
  );
  const pager = WS.pagerForNode('u1b', tree);
  assert.deepEqual({ index: pager.index, total: pager.total }, { index: 1, total: 2 });
  assert.equal(tree.parentOf['u1b'], tree.parentOf['u1'], 'old and edited root prompts share the root parent');
});

test('unmarked disconnected root prompts are adopted onto the linear predecessor', () => {
  const WS = loadMemdaSession();
  const history = [
    { uuid: 'u1', role: 'user', content: 'first historical prompt', timestamp: 1, displayParentUuid: '' },
    { uuid: 'a1', role: 'assistant', content: 'first historical answer', timestamp: 2, displayParentUuid: 'u1' },
    { uuid: 'u2', role: 'user', content: 'resumed prompt without ancestry', timestamp: 3, displayParentUuid: '' },
    { uuid: 'a2', role: 'assistant', content: 'resumed answer', timestamp: 4, displayParentUuid: 'u2' },
    { uuid: 'u3', role: 'user', content: '/compact', timestamp: 5, displayParentUuid: 'a2' },
    { uuid: 'a3', role: 'assistant', content: 'Nothing to compact yet', timestamp: 6, displayParentUuid: 'u3' },
  ];
  const ws = {
    messages: history.slice(),
    auditMessages: history.slice(),
    headUuid: '',
    headFrozen: false,
    _histHasOlder: false,
    _historyProjectionValid: true,
  };

  assert.equal(WS.applyTreeProjection(ws), true);
  assert.equal(ws.historyIntegrityError, '');
  assert.deepEqual(rc(ws.messages), [
    'user:first historical prompt',
    'assistant:first historical answer',
    'user:resumed prompt without ancestry',
    'assistant:resumed answer',
    'user:/compact',
    'assistant:Nothing to compact yet',
  ]);
  assert.equal(WS.branchTreeActive(ws), true);
  assert.equal(ws._branchTree.integrity.adoptedRootPromptCount, 1);
  assert.equal(ws._branchTree.parentOf.u2, 'a1');
});

test('history repair kill switch preserves the legacy ambiguous-root fail-closed behavior', () => {
  const WS = loadMemdaSession();
  const tree = WS.buildMessageTree([
    { uuid: 'u1', role: 'user', content: 'first', timestamp: 1, displayParentUuid: '' },
    { uuid: 'a1', role: 'assistant', content: 'answer', timestamp: 2, displayParentUuid: 'u1' },
    { uuid: 'u2', role: 'user', content: 'second', timestamp: 3, displayParentUuid: '' },
  ], { repairEnabled: false });

  assert.equal(tree.integrity.valid, false);
  assert.equal(tree.integrity.reason, 'ambiguous_root_history');
  assert.equal(tree.parentOf.u2, tree.parentOf.u1);
});

test('timestamp-zero runtime sidecars stay visible without entering the conversation graph', () => {
  const WS = loadMemdaSession();
  const history = [
    { uuid: 'u1', role: 'user', content: 'prompt', timestamp: 100, displayParentUuid: '', historyIndex: 0 },
    { uuid: 'a1', role: 'assistant', content: 'answer', timestamp: 200, displayParentUuid: 'u1', historyIndex: 1 },
    {
      uuid: 'diag1',
      role: 'system',
      content: 'runtime diagnostic',
      timestamp: 0,
      displayParentUuid: '',
      historyIndex: 2,
      runtimeDiagnostic: { severity: 'error' },
    },
  ];
  const tree = WS.buildMessageTree(history);

  assert.equal(tree.integrity.valid, true);
  assert.equal(tree.integrity.adoptedIslandCount, 0);
  assert.equal(tree.parentOf.diag1, undefined);
  assert.equal(WS.defaultHeadLeaf(tree), 'a1');
  assert.deepEqual(rc(WS.activePathFromHead(WS.newestLeaf('a1', tree), tree)), [
    'user:prompt',
    'assistant:answer',
  ]);
  const ws = {
    messages: history.slice(),
    auditMessages: history.slice(),
    historyView: 'branch',
    _tombstonedSourceIds: {},
    _historyProjectionValid: true,
  };
  assert.equal(WS.applyTreeProjection(ws), true);
  assert.deepEqual(rc(ws.messages), [
    'user:prompt',
    'assistant:answer',
    'system:runtime diagnostic',
  ]);
});

test('durable order metadata wins over contradictory timestamps for siblings and heads', () => {
  const WS = loadMemdaSession();
  const history = [
    { uuid: 'u1', role: 'user', content: 'root', timestamp: 100, displayParentUuid: '', historyIndex: 0 },
    { uuid: 'old', role: 'assistant', content: 'older sibling', timestamp: 9999, displayParentUuid: 'u1', historyIndex: 1, orderKey: '0001' },
    { uuid: 'new', role: 'assistant', content: 'newer sibling', timestamp: 1, displayParentUuid: 'u1', historyIndex: 2, orderKey: '0002' },
  ];
  const tree = WS.buildMessageTree(history);

  assert.deepEqual(Array.from(tree.childrenOf.u1), ['old', 'new']);
  assert.equal(WS.defaultHeadLeaf(tree), 'new');
});

// --- Robust engagement: applyTreeProjection + graftOptimisticSibling (the LIVE,
// pre-reload edit-resend path the user actually drives). These exercise the fix for
// the all-or-nothing uuid gate that left the tree inert and collapsed an edit into a
// linear append. DOM-free: applyTree
// projection/graft only touch the ws object + tree helpers.
function makeWs(messages) { return { messages, headUuid: '', headFrozen: false }; }

test('applyTreeProjection engages the tree and projects the active path on a settled session', () => {
  const WS = loadMemdaSession();
  const w = makeWs(linear());
  assert.equal(WS.applyTreeProjection(w), true, 'projection applies');
  assert.equal(WS.branchTreeActive(w), true, 'tree engaged');
  assert.deepEqual(rc(w.messages),
    ['user:first prompt', 'assistant:first answer', 'user:second prompt', 'assistant:second answer']);
});

test('a frozen delete head never advances back into the tombstoned tail', () => {
  const WS = loadMemdaSession();
  const w = makeWs(linear());
  w.headUuid = 'u2';
  w.headFrozen = true;
  assert.equal(WS.applyTreeProjection(w), true);
  assert.deepEqual(rc(w.messages), ['user:first prompt', 'assistant:first answer']);
});

test('a frozen delete head remains authoritative over a stale integrity branch projection', () => {
  const source = linear();
  const WS = loadMemdaSession({
    projectHistoryView: (integrity) => integrity.activeBranchMessages,
  });
  const w = {
    messages: source.slice(),
    auditMessages: source.slice(),
    historyView: 'branch',
    historyIntegrity: { activeBranchMessages: source.slice() },
    headUuid: 'u2',
    headFrozen: true,
  };
  assert.equal(WS.applyTreeProjection(w), true);
  assert.deepEqual(rc(w.messages), ['user:first prompt', 'assistant:first answer'],
    'rerender must not resurrect the deleted tail from stale integrity state');
});

test('a frozen empty head keeps a deleted root conversation empty', () => {
  const WS = loadMemdaSession();
  const w = makeWs(linear());
  w.headUuid = '';
  w.headFrozen = true;
  assert.equal(WS.applyTreeProjection(w), true);
  assert.deepEqual(rc(w.messages), []);
});

test('canonical tombstones hide a deleted turn subtree on a fresh reload', () => {
  const WS = loadMemdaSession();
  const source = linear();
  const w = { messages: source.slice(), auditMessages: source.slice(), historyView: 'branch', headUuid: '', headFrozen: false };
  w._tombstonedSourceIds = { u3: true };
  assert.equal(WS.applyTreeProjection(w), true);
  assert.deepEqual(rc(w.messages), ['user:first prompt', 'assistant:first answer']);
  assert.equal(w._branchTree.nodes.u3, undefined, 'the deleted prompt is not pageable');
  assert.equal(w._branchTree.nodes.u4, undefined, 'the deleted prompt descendants are not pageable');
});

test('audit view retains every canonical message while branch state remains available', () => {
  const WS = loadMemdaSession();
  const source = withRootEditReplay();
  const w = { messages: source.slice(), auditMessages: source.slice(), historyView: 'audit', headUuid: '', headFrozen: false };
  assert.equal(WS.applyTreeProjection(w), true);
  assert.equal(w.messages.length, source.length, 'audit view remains complete');
  assert.ok(w._branchTree && w._branchTree.nodes.u1b, 'branch graph is still available');
  WS.setHistoryView(w, 'branch');
  assert.deepEqual(rc(w.messages), ['user:root prompt edited', 'assistant:root answer edited']);
  WS.setHistoryView(w, 'audit');
  assert.equal(w.messages.length, source.length, 'switching back is lossless');
});

test('LIVE edit-resend grafts a < 2/2 > sibling and tucks the old branch behind < 1/2 > (pre-reload)', () => {
  const WS = loadMemdaSession();
  const w = makeWs(linear());
  WS.applyTreeProjection(w);
  const original = w.messages.find((m) => m.uuid === 'u3'); // the "second prompt" user node
  const edited = { uuid: 'u3b', parentUuid: 'u2', displayParentUuid: original.displayParentUuid, role: 'user', content: 'second prompt v2', timestamp: 99999 };
  WS.graftOptimisticSibling(w, original, edited);
  // The edited prompt is now the active tail; the old u3/u4 turn is off the path.
  assert.deepEqual(rc(w.messages),
    ['user:first prompt', 'assistant:first answer', 'user:second prompt v2'],
    'live edit-resend shows the new prompt, old branch hidden');
  assert.equal(w.headUuid, 'u3b', 'head advanced to the edited sibling');
  const pager = WS.pagerForNode('u3b', w._branchTree);
  assert.deepEqual({ index: pager.index, total: pager.total }, { index: 1, total: 2 }, '< 2/2 > on the new prompt');
  const oldPager = WS.pagerForNode('u3', w._branchTree);
  assert.deepEqual({ index: oldPager.index, total: oldPager.total }, { index: 0, total: 2 }, 'old prompt is < 1/2 >');
});

test('graceful degradation: one uuid-less live row does not disable the pager (no all-or-nothing gate)', () => {
  const WS = loadMemdaSession();
  const msgs = linear();
  // A live/optimistic activity row WITHOUT a uuid, interleaved into the thread. Under
  // the old all-or-nothing gate this single row turned branchTreeActive false and an
  // edit-resend fell back to a linear append (the duplicate bug).
  msgs.splice(3, 0, { role: 'system', content: 'Memda is working', liveActivity: true, timestamp: 0 });
  const w = makeWs(msgs);
  assert.equal(WS.applyTreeProjection(w), true, 'projection still applies despite a uuid-less row');
  assert.equal(WS.branchTreeActive(w), true, 'tree engaged despite the stray row');
  assert.ok(rc(w.messages).includes('system:Memda is working'), 'the uuid-less row is kept in place, not dropped');
  // The stray row is NOT a tree node, so it cannot mint a spurious sibling pager.
  assert.equal(WS.pagerForNode('u3', w._branchTree), null, 'no spurious pager from the uuid-less neighbour');
  // And an edit-resend still produces a real < 2/2 > pager.
  const original = w.messages.find((m) => m.uuid === 'u3');
  const edited = { uuid: 'u3b', parentUuid: 'u2', role: 'user', content: 'second prompt v2', timestamp: 99999 };
  WS.graftOptimisticSibling(w, original, edited);
  const pager = WS.pagerForNode('u3b', w._branchTree);
  assert.deepEqual({ index: pager.index, total: pager.total }, { index: 1, total: 2 }, 'edit still branches to < 2/2 >');
});

test('tree projection preserves a uuid-less conversation row when integrity state is present', () => {
  const WS = loadMemdaSession(historyIntegrity);
  const messages = linear();
  messages.splice(3, 0, { role: 'assistant', content: 'uuid-less activity', timestamp: 0 });
  const w = {
    messages: messages.slice(),
    auditMessages: messages.slice(),
    historyIntegrity: historyIntegrity.buildMemdaHistoryState(messages),
    historyView: 'branch',
    headUuid: '',
    headFrozen: false,
  };
  assert.equal(WS.applyTreeProjection(w), true);
  assert.ok(rc(w.messages).includes('assistant:uuid-less activity'),
    'history integrity must not override the tree projection and drop a uuid-less durable row');
});

test('isSyntheticBranchUuid flags the non-durable open-turn head so it is never persisted', () => {
  const WS = loadMemdaSession();
  assert.equal(WS.isSyntheticBranchUuid('memda-open-turn-123'), true);
  assert.equal(WS.isSyntheticBranchUuid('u3'), false);
  assert.equal(WS.isSyntheticBranchUuid(''), false);
});

test('fully legacy session (no uuids anywhere) leaves the linear view untouched', () => {
  const WS = loadMemdaSession();
  const w = makeWs([
    { role: 'user', content: 'legacy a', timestamp: 1 },
    { role: 'assistant', content: 'legacy b', timestamp: 2 },
  ]);
  assert.equal(WS.applyTreeProjection(w), false, 'no uuid nodes -> no projection');
  assert.equal(WS.branchTreeActive(w), false, 'pager stays off for a uuid-less session');
  assert.deepEqual(rc(w.messages), ['user:legacy a', 'assistant:legacy b'], 'messages untouched');
});

test('transport-key-only history keeps its durable branch rows when an empty valid tree is built', () => {
  const WS = loadMemdaSession(historyIntegrity);
  const sessionId = 'memda-scoped-linear-history-fixture';
  const rows = [
    ['user', 'first prompt', 'linear-first-prompt'],
    ['assistant', 'first answer', 'linear-first-answer'],
    ['user', 'second prompt', 'linear-second-prompt'],
    ['assistant', 'second answer', 'linear-second-answer'],
  ].map(([role, content, key], index) => ({
    role,
    content,
    historyRowUuid: sessionId + ':' + key,
    timestamp: index + 1,
  }));
  const w = {
    messages: rows.slice(),
    auditMessages: rows.slice(),
    historyIntegrity: historyIntegrity.buildMemdaHistoryState(rows),
    historyView: 'branch',
    headUuid: '',
    headFrozen: false,
  };

  assert.equal(WS.applyTreeProjection(w), false, 'transport keys do not mint conversation nodes');
  assert.equal(WS.branchTreeActive(w), false, 'an empty valid tree keeps pager semantics off');
  assert.deepEqual(rc(w.messages), rc(rows), 'the branch view retains every durable transport-key row');
  assert.equal(w.messages.length, 4);
  assert.ok(w.messages.every((row) => row.uuid === undefined));

  WS.setHistoryView(w, 'audit');
  WS.setHistoryView(w, 'branch');
  assert.deepEqual(rc(w.messages), rc(rows), 'audit-to-branch switching remains lossless');
});

test('canonical-loaded transport-key-only history keeps the empty-tree branch authority', () => {
  const WS = loadMemdaSession(historyIntegrity);
  const rows = [
    { role: 'user', content: 'first prompt', historyRowUuid: 'transport:first', timestamp: 1 },
    { role: 'assistant', content: 'first answer', historyRowUuid: 'transport:second', timestamp: 2 },
  ];
  const w = {
    messages: rows.slice(),
    auditMessages: rows.slice(),
    historyIntegrity: historyIntegrity.buildMemdaHistoryState(rows),
    _canonicalProjectionLoaded: true,
    historyView: 'branch',
    headUuid: '',
    headFrozen: false,
  };

  assert.equal(WS.applyTreeProjection(w), false);
  WS.setHistoryView(w, 'audit');
  WS.setHistoryView(w, 'branch');
  assert.deepEqual(rc(w.messages), rc(rows), 'canonical data does not replace durable linear rows with an empty integrity branch');
});

test('automatic retry considers only the latest user prompt', () => {
  const WS = loadMemdaSession();
  const failed = { uuid: 'failed', role: 'user', content: 'repeat me', attachments: [], attempts: [{ status: 'failed' }] };
  const newer = { uuid: 'newer', role: 'user', content: 'different', attachments: [] };
  assert.equal(WS.automaticRetryPrompt({ messages: [failed, newer] }, 'repeat me', []), null,
    'an older failure cannot capture a later composer send');
  assert.equal(WS.automaticRetryPrompt({ messages: [newer, failed] }, 'repeat me', []), failed,
    'the latest byte-identical failed prompt is retryable');
});

// The websocket wire now carries `kind` again (server.js fix), but
// isConversationGraphMessage's kind filter was the LEGACY sidecar namespace
// ({conversation, activity, runtime_diagnostic}) -- every v2 durable kind failed it, so
// EVERY row (including user_prompt) dropped out of buildMessageTree and the turn
// rendered "No response recorded". The predicate now also keeps a v2 row
// whose v2KindRenderer maps to 'prompt'/'answer'/'narration' (turn-owned kinds --
// 'turn-reasoning'/'turn-terminal' -- stay excluded; they still reach rendering via
// reinsertStrayRows, which never gates on uuid).
test('isConversationGraphMessage keeps v2 prompt/answer/narration kinds and '
  + 'still excludes turn-owned/legacy-sidecar kinds, so buildMessageTree yields a real tree', () => {
  const WS = loadMemdaSession();
  const rows = [
    { uuid: 'v2-prompt', parentUuid: null, role: 'user', kind: 'user_prompt', content: 'Do the thing.', timestamp: 1 },
    { uuid: 'v2-final', parentUuid: 'v2-prompt', role: 'assistant', kind: 'assistant_final', content: 'Done.', timestamp: 2 },
    { uuid: 'v2-reasoning', parentUuid: 'v2-prompt', role: 'assistant', kind: 'assistant_reasoning', content: 'thinking...', timestamp: 3 },
    { uuid: 'v2-terminal', parentUuid: 'v2-prompt', role: 'assistant', kind: 'assistant_progress_summary', content: 'failed: boom', timestamp: 4 },
    { uuid: 'legacy-diag', parentUuid: 'v2-prompt', role: 'assistant', kind: 'runtime_diagnostic', content: 'diag', timestamp: 5 },
    { uuid: 'legacy-activity', parentUuid: 'v2-prompt', role: 'assistant', kind: 'activity', content: 'activity note', timestamp: 6 },
    { uuid: 'kindless-answer', parentUuid: 'v2-prompt', role: 'assistant', content: 'kind-less answer', timestamp: 7 },
  ];

  const tree = WS.buildMessageTree(rows);

  assert.ok(tree.nodes['v2-prompt'], 'the user_prompt row must be a tree node (this is exactly the bug: it used to drop out)');
  assert.ok(tree.nodes['v2-final'], 'the assistant_final row must be a tree node');
  assert.ok(tree.nodes['kindless-answer'], 'a kind-less assistant row must still be a tree node (legacy behavior preserved)');
  assert.equal(tree.nodes['v2-reasoning'], undefined, 'turn-reasoning stays excluded from the graph (rendered via reinsertStrayRows instead)');
  assert.equal(tree.nodes['v2-terminal'], undefined, 'turn-terminal stays excluded from the graph');
  assert.equal(tree.nodes['legacy-diag'], undefined, 'the legacy runtime_diagnostic sidecar kind stays excluded');
  assert.equal(tree.nodes['legacy-activity'], undefined, 'the legacy activity sidecar kind stays excluded');

  assert.equal(Object.keys(tree.nodes).length, 3, 'exactly the 3 graph-eligible rows became nodes');
  assert.equal(tree.integrity.valid, true, 'a v2 turn with its prompt present must project with no integrity error');
  assert.equal(tree.integrity.reason, '');
});
