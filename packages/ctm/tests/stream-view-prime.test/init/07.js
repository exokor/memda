// @test-inputs: ../../../public/css/app.css
'use strict';
const S = require('../state');
const path = require('path');



// ── Folded in from the former tests/stream-view-live-row.test.js ─────────────
// (test-file-count ratchet: the three describes moved here unchanged, nested
// under one wrapper. This file already loads stream-view.js with its DOM/fetch
// shims — the module-level `SV` above is that same copy — so the moved file's
// `before()` loader is not repeated. Its assertions were written against
// node:assert/strict, so the wrapper re-binds `assert` to strict mode; the
// module-level legacy `assert` is only shadowed inside this wrapper.)
//
// The render dispatch for a live user row that carries no kind.
//
// The server stamps data.kind/data.provenance on every live user row. The client therefore
// FAILS CLOSED for a type:'user' event that carries no kind: it is shown as a context note, never
// as the human's prompt. A kind-carrying row is passed through byte-for-byte — no
// _cleanSystemXml on the live lane, so a stamped prompt's text reaches the store exactly as the
// durable one does.
//
// stream-view.js runs under Node via the same DOM/global shims as tests/stream-view-fingerprint-telemetry.test.js.

S.describe('stream-view-live-row', () => {
  const assert = require('node:assert/strict');

  // Synthetic text only: the exact hand-back shape, no real
  // transcript content.
  const HAND_BACK_TEXT = 'Another Claude session sent a message:\n'
    + '<agent-message from="a0000000000000001">\n[Subagent hand-back] body</agent-message>\n\ntrailer';

  S.describe('_liveRowFromStreamEvent — a kind-less user row fails closed', () => {
    S.test('is exported on the Node test surface', () => {
      assert.equal(typeof S.SV._liveRowFromStreamEvent, 'function');
    });

    S.test('a kind-less hand-back row becomes a notice, never the human prompt', () => {
      const row = S.SV._liveRowFromStreamEvent({
        type: 'user',
        timestamp: '2026-10-16T10:00:00.000Z',
        data: { type: 'user', text: HAND_BACK_TEXT },
      });
      assert.equal(row.kind, 'context_note', 'a kind-less user row is a notice');
      assert.equal(row.provenance, 'harness_context');
      assert.equal(row.text, HAND_BACK_TEXT.trim(), 'raw text trimmed, never tag-stripped');
      assert.notEqual(row.kind, 'user_prompt', 'the phantom-turn trigger must be unreachable');
      // The old branch deleted the <agent-message> block and kept the harness trailer as a prompt.
      assert.ok(row.text.includes('<agent-message'), 'the tag block survives: no client-side cleaning');
      assert.ok(row.text.includes('[Subagent hand-back] body</agent-message>'), 'the block body is retained verbatim');
    });

    S.test('a plain kind-less user row (no tags at all) also fails closed', () => {
      const row = S.SV._liveRowFromStreamEvent({ type: 'user', timestamp: 1, data: { type: 'user', text: 'fix the bug' } });
      assert.equal(row.kind, 'context_note');
      assert.equal(row.provenance, 'harness_context');
      assert.equal(row.text, 'fix the bug');
    });

    S.test('a bare provenance with no kind is not a contract: still fails closed', () => {
      const row = S.SV._liveRowFromStreamEvent({
        type: 'user', timestamp: 1, data: { type: 'user', text: 'x', provenance: 'human' },
      });
      assert.equal(row.kind, 'context_note');
      assert.equal(row.provenance, 'harness_context', 'the pair is the contract; provenance alone is ignored');
    });

    S.test('a kind-less user row whose text is entirely injected blocks is not dropped', () => {
      const text = '<system-reminder>only a note</system-reminder>';
      const row = S.SV._liveRowFromStreamEvent({ type: 'user', timestamp: 1, data: { type: 'user', text } });
      assert.equal(row.kind, 'context_note');
      assert.equal(row.provenance, 'harness_context');
      assert.equal(row.text, text, 'kept verbatim, not emptied');
    });
  });

  S.describe('_liveRowFromStreamEvent — a kind-carrying row is untouched', () => {
    S.test('stamped peer note keeps kind, provenance and text byte-for-byte', () => {
      const row = S.SV._liveRowFromStreamEvent({
        type: 'user',
        timestamp: 5,
        data: { type: 'user', kind: 'context_note', provenance: 'peer', text: HAND_BACK_TEXT },
      });
      assert.equal(row.kind, 'context_note');
      assert.equal(row.provenance, 'peer');
      assert.equal(row.text, HAND_BACK_TEXT, 'no trim, no cleaning: byte-for-byte');
    });

    S.test('a stamped human prompt is NOT cleaned', () => {
      const text = 'fix <system-reminder>x</system-reminder>';
      const row = S.SV._liveRowFromStreamEvent({
        type: 'user',
        timestamp: 5,
        data: { type: 'user', kind: 'user_prompt', provenance: 'human', text },
      });
      assert.equal(row.kind, 'user_prompt');
      assert.equal(row.provenance, 'human');
      assert.equal(row.text, text, 'live text must equal the durable text for reconciliation');
    });

    S.test('a top-level kind/provenance works too (envelope form)', () => {
      const row = S.SV._liveRowFromStreamEvent({
        type: 'user', timestamp: 6, kind: 'context_note', provenance: 'peer', data: { type: 'user', text: 'note body' },
      });
      assert.equal(row.kind, 'context_note');
      assert.equal(row.provenance, 'peer');
      assert.equal(row.text, 'note body');
    });
  });

  S.describe('_liveRowFromStreamEvent — the other kinds are unchanged', () => {
    S.test('assistant becomes assistant_final', () => {
      const row = S.SV._liveRowFromStreamEvent({ type: 'assistant', timestamp: 2, data: { type: 'assistant', text: 'done' } });
      assert.equal(row.kind, 'assistant_final');
      assert.equal(row.provenance, '');
      assert.equal(row.text, 'done');
    });

    S.test('summary becomes a context_note', () => {
      const row = S.SV._liveRowFromStreamEvent({ type: 'summary', timestamp: 2, data: { type: 'summary', text: 'sum' } });
      assert.equal(row.kind, 'context_note');
      assert.equal(row.provenance, '');
      assert.equal(row.text, 'sum');
    });

    S.test('a kind-carrying assistant row keeps its kind', () => {
      const row = S.SV._liveRowFromStreamEvent({
        type: 'assistant', timestamp: 2, data: { type: 'assistant', kind: 'assistant_progress', text: 'partial' },
      });
      assert.equal(row.kind, 'assistant_progress');
      assert.equal(row.text, 'partial');
    });

    S.test('reasoning_hidden survives the empty-text guard', () => {
      const row = S.SV._liveRowFromStreamEvent({
        type: 'assistant', timestamp: 2, data: { type: 'assistant', kind: 'reasoning_hidden', text: '' },
      });
      assert.equal(row.kind, 'reasoning_hidden');
    });

    S.test('a blank kind-less user row is not a row', () => {
      assert.equal(S.SV._liveRowFromStreamEvent({ type: 'user', timestamp: 1, data: { type: 'user', text: '   ' } }), null);
      assert.equal(S.SV._liveRowFromStreamEvent({ type: 'user', timestamp: 1, data: { type: 'user', text: '' } }), null);
    });

    S.test('an unknown kind-less type is not a row', () => {
      assert.equal(S.SV._liveRowFromStreamEvent({ type: 'system', timestamp: 1, data: { type: 'system', text: 'x' } }), null);
      assert.equal(S.SV._liveRowFromStreamEvent({ timestamp: 1, data: {} }), null);
    });

    S.test('tool activity is never a conversation row', () => {
      assert.equal(S.SV._liveRowFromStreamEvent({ type: 'tool_use', timestamp: 1, data: { type: 'tool_use', text: 'Read' } }), null);
      assert.equal(S.SV._liveRowFromStreamEvent({ type: 'assistant', timestamp: 1, data: { type: 'assistant', text: '[Tool: Read]' } }), null);
    });

    S.test('null / undefined input is not a row', () => {
      assert.equal(S.SV._liveRowFromStreamEvent(null), null);
      assert.equal(S.SV._liveRowFromStreamEvent(undefined), null);
    });
  });
});

// ── Folded in from the former tests/conversation-live-peer-note.test.js ──────
// (test-file-count ratchet: the describe moved here unchanged. `SV` is this
// file's already-loaded stream-view.js copy and `assert` is re-bound to
// node:assert/strict inside the wrapper, matching the moved file.)
//
// A live peer note (data.kind:'context_note', data.provenance:'peer') folds into the resident durable
// turn as an entry and never mints a provisional turn. The durable page that later carries the same
// notes (with different, durable stable keys) replaces them — no duplicate, no phantom. The
// store is not changed; the fix is the client branch, and it is what these expectations pin.
//
// The negative control replays the SAME scenario with kind-less events, i.e. an old server:
// the client still fails closed, so the store still sees zero provisional turns.
//
// Synthetic ids and text only.

S.describe('conversation-live-peer-note', () => {
  const assert = require('node:assert/strict');
  const { createConversationTimeline } = S.__require(path.resolve(S.__dirname, '../public/js/conversation-timeline-store.js'));

  const TURN_ID = 't00007';
  const SESSION_ID = 'sess-live-peer-note';
  const GENERATION = '2';

  const PEER_TEXTS = [
    'Another Claude session sent a message:\n<agent-message from="a0000000000000001">\n[Subagent hand-back] report one</agent-message>\n\ntrailer one',
    'Another Claude session sent a message:\n<agent-message from="a0000000000000001">\n[Subagent hand-back] report two</agent-message>\n\ntrailer two',
    'Another Claude session sent a message:\n<agent-message from="a0000000000000002">\n[Subagent hand-back] report three</agent-message>\n\ntrailer three',
  ];

  // The durable page: one human prompt, the three peer notes as durable context_note entries and the
  // answer. `durableKeys` differ from the live keys, exactly as a reload would serve them.
  function durableTurn({ withPeerNotes }) {
    const entries = withPeerNotes
      ? PEER_TEXTS.map((text, index) => ({
        kind: 'context_note', stableKey: `durable-note-${index + 1}`, provenance: 'peer', text, createdAtMs: 1100 + index,
      }))
      : [];
    entries.push({
      kind: 'answer', stableKeys: ['durable-answer-1'], text: 'durable answer',
      createdAtMs: 5900, final: true, hiddenReasoningCount: 0,
    });
    return {
      turnId: TURN_ID,
      ordinal: 7,
      kind: 'human',
      cursor: `00007|a|${TURN_ID}|7`,
      startedAtMs: 1000,
      endedAtMs: 6000,
      rowCount: entries.length,
      byteCount: 400,
      prompt: { stableKey: 'census-prompt', text: 'run the census', createdAtMs: 1000, provenance: 'human' },
      entries,
    };
  }

  function liveRow(evt) {
    const row = S.SV._liveRowFromStreamEvent(evt);
    assert.ok(row, `_liveRowFromStreamEvent produced no row for ${JSON.stringify(evt)}`);
    return row;
  }

  function peerEntries(store) {
    const turn = store.turnById(TURN_ID);
    return (turn?.entries || []).filter(entry => entry.kind === 'context_note' && entry.provenance === 'peer');
  }

  function contextEntries(store) {
    const turn = store.turnById(TURN_ID);
    return (turn?.entries || []).filter(entry => entry.kind === 'context_note');
  }

  function assertNoPhantom(store, step) {
    assert.equal(store.diagnostics().provisionalCount, 0, `${step}: no provisional turn may exist`);
    assert.equal(store.turnWindow().length, 1, `${step}: the durable turn stays the only turn`);
    assert.equal(store.turnWindow()[0].turnId, TURN_ID, `${step}: still the durable turn`);
  }

  // The live lane of one scenario. `stamped` mirrors the new server (kind + provenance); the
  // kind-less form is today's producer.
  function buildLiveRows(stamped) {
    const peerEvents = PEER_TEXTS.map((text, index) => (stamped
      ? { type: 'user', timestamp: 2000 + index * 100, data: { type: 'user', kind: 'context_note', provenance: 'peer', text } }
      : { type: 'user', timestamp: 2000 + index * 100, data: { type: 'user', text } }));
    const assistantEvent = {
      type: 'assistant', timestamp: 5000, data: { type: 'assistant', text: 'live answer' },
    };
    return { peerRows: peerEvents.map(liveRow), assistantRow: liveRow(assistantEvent) };
  }

  function runScenario(stamped) {
    const store = createConversationTimeline(SESSION_ID);
    const steps = {};

    // 1. prime with the durable turn (prompt + answer only: the notes arrive live).
    store.mergeTurns([durableTurn({ withPeerNotes: false })], { direction: 'prime', generation: GENERATION });
    steps.primed = store.diagnostics().provisionalCount;
    assertNoPhantom(store, 'prime');

    // 2. three live peer notes, ascending timestamps after the turn started, no turnId.
    const { peerRows, assistantRow } = buildLiveRows(stamped);
    for (const row of peerRows) {
      assert.equal(row.turnId, '', 'a live stream row carries no turnId');
      store.mergeLiveRow(row);
      assertNoPhantom(store, 'live peer note');
    }
    steps.afterPeerNotes = { provisional: store.diagnostics().provisionalCount, notes: contextEntries(store).length };
    assert.equal(contextEntries(store).length, 3, 'three live notes folded into the resident turn');
    if (stamped) assert.equal(peerEntries(store).length, 3, 'the stamps survive into the store');
    else assert.equal(peerEntries(store).length, 0, 'a kind-less row is a harness_context note, not a peer note');

    // 3. one live assistant row folds into the same turn.
    store.mergeLiveRow(assistantRow);
    steps.afterAssistant = { provisional: store.diagnostics().provisionalCount, notes: contextEntries(store).length };
    assertNoPhantom(store, 'live assistant');

    // 4. the durable page, now carrying the same three notes under durable keys plus the answer.
    store.mergeTurns([durableTurn({ withPeerNotes: true })], { direction: 'prime', generation: GENERATION });
    steps.afterDurable = { provisional: store.diagnostics().provisionalCount, notes: contextEntries(store).length };
    assertNoPhantom(store, 'durable page');
    assert.equal(contextEntries(store).length, 3, 'the durable notes replace the live ones: no duplicate');
    assert.equal(peerEntries(store).length, 3, 'exactly the durable peer notes remain');

    return steps;
  }

  S.describe('live peer notes never mint a phantom turn', () => {
    S.test('the stamped live lane replays to provisional 0 and three peer notes at every step', () => {
      const steps = runScenario(true);
      assert.equal(steps.primed, 0);
      assert.equal(steps.afterPeerNotes.provisional, 0);
      assert.equal(steps.afterPeerNotes.notes, 3);
      assert.equal(steps.afterAssistant.provisional, 0);
      assert.equal(steps.afterAssistant.notes, 3);
      assert.equal(steps.afterDurable.provisional, 0);
      assert.equal(steps.afterDurable.notes, 3);
    });

    S.test('negative control: the same scenario with kind-less events also stays at provisional 0', () => {
      const steps = runScenario(false);
      assert.equal(steps.primed, 0);
      assert.equal(steps.afterPeerNotes.provisional, 0, 'an old server cannot mint a phantom through the new client');
      assert.equal(steps.afterPeerNotes.notes, 3);
      assert.equal(steps.afterAssistant.provisional, 0);
      assert.equal(steps.afterDurable.provisional, 0);
      assert.equal(steps.afterDurable.notes, 3, 'durable-first: the kind-less live notes are replaced, not stacked');
    });

    // The mechanism the fix removes, proved against the store itself: a live row that claims
    // user_prompt/human opens a provisional turn that no durable page can reconcile away when the
    // prompt text does not match (the earlier client produced this row from a kind-less hand-back,
    // because _cleanSystemXml deleted the tag block and left the trailer as "the prompt").
    S.test('a live row claiming user_prompt/human is what the store turns into a phantom', () => {
      const store = createConversationTimeline(`${SESSION_ID}-mechanism`);
      store.mergeTurns([durableTurn({ withPeerNotes: false })], { direction: 'prime', generation: GENERATION });
      assert.equal(store.diagnostics().provisionalCount, 0);

      // What the OLD client branch produced for a kind-less hand-back row: the tag block stripped,
      // the harness trailer left behind, labelled as the human's prompt.
      store.mergeLiveRow({
        turnId: '', stableKey: 'live:old-client:handback', kind: 'user_prompt', provenance: 'human',
        text: 'Another Claude session sent a message:\n\ntrailer one', createdAtMs: 2000,
      });
      assert.equal(store.diagnostics().provisionalCount, 1, 'the store mints a provisional turn for that row');
      assert.equal(store.turnWindow().length, 2, 'and it is a second, phantom turn beside the durable one');
    });
  });
});

// The original cases above remain byte-for-byte in their original order.
S.test('declared inputs preserve stream reads and execution ownership', () => {
  const assert = require('node:assert/strict');
  // The family's own paths come from the tree's layout resolver, never from a spelled literal
  // (tools/layout-literal-lint.js), so the proof reads the same in this checkout and in the
  // memda-oss export, where the project directory is `packages/ctm`.
  const CTM = require('../../../../../tools/lib-repo-layout').projectDirs().ctm;
  const TESTS = `${CTM}/tests`;
  const FAMILY = `${TESTS}/stream-view-prime.test`;
  const ENTRY = `${TESTS}/stream-view-prime.test.js`;
  const READER = `${FAMILY}/init/07.js`;
  const READ_READER = `${FAMILY}/init/02.js`;
  // The manifest slug is the entry path with `/` -> `-` (tools/split-file/emit-cjs.js slugFor).
  const MANIFEST = `lint/split-manifests/${ENTRY.replace(/\//g, '-')}.json`;
  const READ_TARGET = `${CTM}/public/css/app.css`;
  const EXEC_TARGET = `${CTM}/public/js/conversation-timeline-store.js`;
  const EXPECTED_COUNTS = [[`${FAMILY}/init/01.js`, 3], [`${FAMILY}/init/07.js`, 1]];
  // This proof recognizes only these emitted readers and their loader. It does not
  // evaluate general JavaScript or infer a target for arbitrary dynamic requires.
  const fsC = require('node:fs');
  const pathC = require('node:path');
  const osC = require('node:os');
  const cryptoC = require('node:crypto');
  const digestC = require('../../../../../tools/test-input-digest');
  const graphC = require('../../../../../tools/test-impact-graph');
  const proverC = require('../../../../../tools/forwarded-require-sites');
  const REPO = pathC.resolve(S.__dirname, '../../..');
  const sourceOf = (rel) => require('node:fs').readFileSync(pathC.join(REPO, rel), 'utf8');
  const manifest = JSON.parse(sourceOf(MANIFEST));
  const FIXED_ASSET = cryptoC.createHash('sha256').update('fixed-input-ownership-control').digest('hex');
  const functionTypes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  const blockTypes = new Set(['BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'SwitchStatement', 'StaticBlock']);
  function patternNames(node) {
    if (!node) return [];
    if (node.type === 'Identifier') return [node.name];
    if (node.type === 'ObjectPattern') return node.properties.flatMap((p) => patternNames(p.type === 'RestElement' ? p.argument : p.value));
    if (node.type === 'ArrayPattern') return node.elements.flatMap(patternNames);
    if (node.type === 'RestElement') return patternNames(node.argument);
    if (node.type === 'AssignmentPattern') return patternNames(node.left);
    return [];
  }
  function mutationTargets(node) {
    if (!node) return [];
    if (node.type === 'Identifier' || node.type === 'MemberExpression') return [node];
    if (node.type === 'ObjectPattern') return node.properties.flatMap((p) => mutationTargets(p.type === 'RestElement' ? p.argument : p.value));
    if (node.type === 'ArrayPattern') return node.elements.flatMap(mutationTargets);
    if (node.type === 'RestElement') return mutationTargets(node.argument);
    if (node.type === 'AssignmentPattern') return mutationTargets(node.left);
    return [];
  }
  const propertyOf = (node) => !node.computed && node.property.type === 'Identifier' ? node.property.name
    : node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : null;
  function analyse(source) {
    const ast = proverC.parseSource(source);
    if (!ast) return null;
    const root = { parent: null, fn: true, program: true, names: new Map() };
    const writes = [], calls = [], escapes = [];
    const declarations = new WeakSet();
    let opaque = false;
    function mark(node) {
      if (!node) return;
      if (node.type === 'Identifier') declarations.add(node);
      else if (node.type === 'ObjectPattern') node.properties.forEach((p) => mark(p.type === 'RestElement' ? p.argument : p.value));
      else if (node.type === 'ArrayPattern') node.elements.forEach(mark);
      else if (node.type === 'RestElement') mark(node.argument);
      else if (node.type === 'AssignmentPattern') mark(node.left);
    }
    function declare(scope, pattern, kind, init = null, initScope = scope) {
      mark(pattern);
      for (const name of patternNames(pattern)) {
        const prior = scope.names.get(name);
        // A repeated var without an initializer must not erase its declaration.
        if (prior && kind === 'var') { if (init) writes.push({ name, property: undefined, scope }); continue; }
        scope.names.set(name, { scope, kind, init: pattern.type === 'Identifier' ? init : null, initScope });
      }
    }
    function visit(node, scope, parent = null, key = '') {
      if (!node || typeof node.type !== 'string') return;
      let current = scope;
      if (functionTypes.has(node.type)) {
        if (node.type === 'FunctionDeclaration' && node.id) declare(scope, node.id, 'function');
        current = { parent: scope, fn: true, names: new Map() };
        if (node.type === 'FunctionExpression' && node.id) declare(current, node.id, 'function-name');
        node.params.forEach((p) => declare(current, p, 'parameter'));
      } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
        if (node.type === 'ClassDeclaration' && node.id) declare(scope, node.id, 'class');
        current = { parent: scope, fn: false, names: new Map() };
        if (node.id) declare(current, node.id, 'class-name');
      } else if (blockTypes.has(node.type)) {
        current = { parent: scope, fn: false, names: new Map() };
        if (node.type === 'CatchClause') declare(current, node.param, 'catch');
      }
      if (node.type === 'VariableDeclaration') for (const d of node.declarations) {
        let holder = current;
        if (node.kind === 'var') while (holder.parent && !holder.fn) holder = holder.parent;
        declare(holder, d.id, node.kind, d.init, current);
      }
      if (node.type === 'WithStatement' || node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'eval') opaque = true;
      const mutation = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      for (const target of mutationTargets(mutation)) {
        if (target.type === 'Identifier') writes.push({ name: target.name, property: undefined, scope: current, node });
        else if (target.object.type === 'Identifier') writes.push({ name: target.object.name, property: propertyOf(target), scope: current, node });
      }
      if (node.type === 'CallExpression') calls.push({ node, scope: current });
      if (node.type === 'Identifier' && !declarations.has(node) && parent) {
        const member = parent.type === 'MemberExpression' && (parent.object === node || parent.property === node && !parent.computed);
        const propertyKey = ['Property', 'MethodDefinition'].includes(parent.type) && key === 'key' && !parent.computed;
        const bindingWrite = parent.type === 'AssignmentExpression' && parent.left === node || parent.type === 'UpdateExpression' && parent.argument === node;
        if (!member && !propertyKey && !bindingWrite && !['LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent.type)) escapes.push({ name: node.name, scope: current });
      }
      for (const childKey of Object.keys(node)) {
        const value = node[childKey];
        if (Array.isArray(value)) value.forEach((child) => { if (child && typeof child.type === 'string') visit(child, current, node, childKey); });
        else if (value && typeof value.type === 'string') visit(value, current, node, childKey);
      }
    }
    visit(ast, root);
    const resolve = (name, scope) => { for (let s = scope; s; s = s.parent) if (s.names.has(name)) return s.names.get(name); return null; };
    const same = (row, name, scope) => row.name === name && resolve(row.name, row.scope) === resolve(name, scope);
    const globalRequire = (scope) => !resolve('require', scope) && !writes.some((w) => w.name === 'require' && !resolve('require', w.scope));
    const importSpec = (binding) => {
      const call = binding?.init;
      return binding?.kind === 'const' && call?.type === 'CallExpression' && call.callee.type === 'Identifier' && call.callee.name === 'require'
        && globalRequire(binding.initScope) && call.arguments.length === 1 && call.arguments[0].type === 'Literal'
        && typeof call.arguments[0].value === 'string' ? call.arguments[0].value : null;
    };
    const intact = (name, scope, state = false) => !escapes.some((row) => same(row, name, scope))
      && !writes.some((row) => same(row, name, scope) && (!state || row.property === undefined || row.property === null || row.property === '__dirname'));
    return { ast, root, calls, writes, resolve, globalRequire, importSpec, intact, opaque };
  }
  function resolveOnDisk(from, spec) {
    if (typeof spec !== 'string' || !spec.startsWith('.')) return null;
    const base = pathC.posix.normalize(pathC.posix.join(pathC.posix.dirname(from), spec));
    return [base, `${base}.js`, `${base}.json`, `${base}.node`].find((rel) => {
      try { return fsC.statSync(pathC.join(REPO, rel)).isFile(); } catch { return false; }
    }) || null;
  }
  // main's loader opens with the reload guard (tools/split-file/emit-cjs.js reloadGuardLines):
  // when the cached state object still belongs to another entry module it evicts this split's own files
  // from require.cache before re-requiring them. That preamble imports nothing and captures nothing, so
  // the proof reads the loader body with exactly that canonical statement removed -- and only that exact
  // shape, so no import or capture can hide inside it.
  function reloadGuard(statement) {
    const member = (node, object, property) => node?.type === 'MemberExpression' && !node.computed
      && node.object.type === 'Identifier' && node.object.name === object && propertyOf(node) === property;
    if (statement?.type !== 'IfStatement' || statement.alternate) return false;
    const test = statement.test;
    if (test.type !== 'LogicalExpression' || test.operator !== '&&') return false;
    if (test.left.type !== 'BinaryExpression' || test.left.operator !== '===' || test.left.right.type !== 'Literal'
      || test.left.right.value !== 'function' || test.left.left.type !== 'UnaryExpression'
      || test.left.left.operator !== 'typeof' || !member(test.left.left.argument, 'require', 'resolve')) return false;
    if (!member(test.right, 'require', 'cache') || statement.consequent.type !== 'BlockStatement') return false;
    return !hidesImport(statement.consequent);
  }
  function hidesImport(value) {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(hidesImport);
    if (typeof value.type !== 'string') return false;
    if (value.type === 'ImportExpression'
      || value.type === 'CallExpression' && value.callee.type === 'Identifier' && value.callee.name === 'require') return true;
    return Object.keys(value).some((key) => hidesImport(value[key]));
  }
  function loaderProof(source) {
    const parsed = proverC.parseSource(source);
    if (!parsed) return false;
    const body = parsed.body.filter((statement) => !statement.directive);
    if (!body.length || !reloadGuard(body[0])) return false;
    const a = analyse(source.slice(0, body[0].start) + source.slice(body[0].end));
    if (!a || a.opaque || !a.globalRequire(a.root)) return false;
    const imports = [], captures = [];
    for (const statement of a.ast.body) {
      if (statement.directive) continue;
      if (statement.type === 'VariableDeclaration' && statement.kind === 'const' && statement.declarations.length === 1) {
        const d = statement.declarations[0];
        if (d.id.type !== 'Identifier' || resolveOnDisk(ENTRY, a.importSpec(a.resolve(d.id.name, a.root))) !== manifest.state) return false;
        imports.push({ name: d.id.name, file: manifest.state }); continue;
      }
      if (statement.type !== 'ExpressionStatement') return false;
      const e = statement.expression;
      if (e.type === 'CallExpression' && e.callee.type === 'Identifier' && e.callee.name === 'require' && e.arguments.length === 1
        && e.arguments[0].type === 'Literal' && typeof e.arguments[0].value === 'string') {
        imports.push({ file: resolveOnDisk(ENTRY, e.arguments[0].value) }); continue;
      }
      if (e.type !== 'AssignmentExpression' || e.operator !== '=' || e.left.type !== 'MemberExpression' || e.left.computed
        || e.left.object.type !== 'Identifier' || e.right.type !== 'Identifier') return false;
      captures.push({ object: e.left.object.name, property: propertyOf(e.left), value: e.right.name, node: e });
    }
    const state = imports.filter((row) => row.name);
    if (state.length !== 1 || imports.some((row) => !row.file) || imports.length !== manifest.files.length - 1) return false;
    if (JSON.stringify(imports.map((row) => row.file).sort()) !== JSON.stringify(manifest.files.filter((rel) => rel !== ENTRY).sort())) return false;
    const expected = new Map([['__module', 'module'], ['__require', 'require'], ['__dirname', '__dirname'], ['__filename', '__filename']]);
    if (captures.length !== expected.size || new Set(captures.map((c) => c.property)).size !== expected.size) return false;
    if (captures.some((c) => c.object !== state[0].name || expected.get(c.property) !== c.value || a.resolve(c.value, a.root))) return false;
    return a.writes.length === captures.length && a.writes.every((w) => captures.some((c) => c.node === w.node));
  }
  function derive(reader, source, method) {
    const a = analyse(source);
    if (!a || a.opaque) return null;
    const calls = a.calls.filter(({ node }) => node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.object.type === 'Identifier' && propertyOf(node.callee) === method);
    if (calls.length !== 1) return null;
    const { node, scope } = calls[0], receiver = node.callee.object.name;
    if (method === 'readFileSync') {
      if (!['fs', 'node:fs'].includes(a.importSpec(a.resolve(receiver, scope))) || !a.intact(receiver, scope)) return null;
    }
    const operand = node.arguments[0];
    if (operand?.type !== 'CallExpression' || operand.callee.type !== 'MemberExpression' || operand.callee.computed
      || operand.callee.object.type !== 'Identifier' || !['join', 'resolve'].includes(propertyOf(operand.callee))) return null;
    const pathName = operand.callee.object.name;
    if (!['path', 'node:path'].includes(a.importSpec(a.resolve(pathName, scope))) || !a.intact(pathName, scope)) return null;
    const head = operand.arguments[0];
    if (head?.type !== 'MemberExpression' || head.computed || head.object.type !== 'Identifier' || propertyOf(head) !== '__dirname') return null;
    const stateName = head.object.name, state = a.resolve(stateName, scope);
    if (state?.scope !== a.root || resolveOnDisk(reader, a.importSpec(state)) !== manifest.state || !a.intact(stateName, scope, true)) return null;
    if (method === '__require' && (a.resolve(receiver, scope) !== state || receiver !== stateName)) return null;
    const pieces = operand.arguments.slice(1);
    if (!pieces.length || pieces.some((p) => p.type !== 'Literal' || typeof p.value !== 'string')) return null;
    if (method === 'readFileSync' && (node.arguments.length !== 2 || node.arguments[1].type !== 'Literal' || node.arguments[1].value !== 'utf8')) return null;
    return pathC.resolve(REPO, pathC.dirname(ENTRY), ...pieces.map((p) => p.value));
  }
  function gitBlob(bytes) {
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return cryptoC.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
  }
  function worldShas(root) {
    const rows = new Map();
    function walk(directory, prefix = '') {
      for (const child of fsC.readdirSync(directory, { withFileTypes: true })) {
        if (child.name.startsWith('.')) continue;
        const rel = prefix ? `${prefix}/${child.name}` : child.name;
        if (child.isDirectory()) walk(pathC.join(directory, child.name), rel);
        else rows.set(rel, gitBlob(require('node:fs').readFileSync(pathC.join(directory, child.name))));
      }
    }
    walk(root); return rows;
  }
  // Exercise the actual planner wrapper without a child process: these temporary
  // worlds are outside Git. Only its Git-discovery boundary is replaced with
  // that exact result; parsing, cache, registry validation and READ expansion run.
  const Module = require('node:module');
  const graphPath = require.resolve('../../../../../tools/test-impact-graph');
  const graphModule = new Module(graphPath, module);
  graphModule.filename = graphPath;
  graphModule.paths = Module._nodeModulePaths(pathC.dirname(graphPath));
  const graphRequire = Module.createRequire(graphPath);
  graphModule.require = (specifier) => ['node:child_process', 'child_process'].includes(specifier) ? {
    spawnSync(command, args) {
      assert.equal(command, 'git');
      assert.deepEqual(args, ['rev-parse', '--show-toplevel']);
      return { status: 128, stdout: '', stderr: 'fatal: not a git repository' };
    },
    execFileSync() { throw new Error('unexpected child process in ownership unit'); },
  } : graphRequire(specifier);
  graphModule._compile(sourceOf('tools/test-impact-graph.js'), graphPath);
  const unitPlanner = graphModule.exports;
  // The synthetic worlds spell the same layout the real family does, from the same resolver.
  const W_ENTRY = `${TESTS}/owner.test.js`;
  const W_STATE = `${TESTS}/owner.test/state.js`;
  const W_READ = `${TESTS}/owner.test/init/read.js`;
  const W_DYNAMIC = `${TESTS}/owner.test/init/dynamic.js`;
  const W_UNRELATED = `${CTM}/public/js/unrelated.js`;
  function checkWorlds() {
    for (const variant of ['shipped', 'headers-stripped', ...(EXEC_TARGET ? ['argument', 'read-only', 'wrong-target'] : [])]) {
      const root = fsC.mkdtempSync(pathC.join(osC.tmpdir(), 'declared-input-owner-'));
      const abs = (rel) => pathC.join(root, rel);
      function put(rel, text) { fsC.mkdirSync(pathC.dirname(abs(rel)), { recursive: true }); fsC.writeFileSync(abs(rel), text); }
      const header = (from, target) => `// @test-inputs: ${pathC.posix.relative(pathC.posix.dirname(from), target)}\n`;
      const pinned = variant !== 'headers-stripped';
      const row = { file: W_DYNAMIC, line: 0, kind: EXEC_TARGET && !['argument', 'read-only'].includes(variant) ? 'resolves' : 'argument' };
      if (row.kind === 'resolves') row.resolves = [variant === 'wrong-target' ? W_UNRELATED : EXEC_TARGET];
      put(W_ENTRY, (pinned ? header(W_ENTRY, READ_TARGET) : '') + "'use strict';\nconst S = require('./owner.test/state');\nS.__module=module; S.__require=require; S.__dirname=__dirname; S.__filename=__filename;\nrequire('./owner.test/init/read');\nrequire('./owner.test/init/dynamic');\n");
      put(W_STATE, "'use strict';\nmodule.exports=Object.create(null);\n");
      put(W_READ, (pinned ? header(W_READ, READ_TARGET) : '') + "'use strict';\nconst S=require('../state');\nconst fs=require('fs');\nconst path=require('path');\nmodule.exports=fs.readFileSync(path.resolve(S.__dirname, '" + pathC.posix.relative(pathC.posix.dirname(W_ENTRY), READ_TARGET) + "'), 'utf8');\n");
      put(W_DYNAMIC, (variant === 'read-only' ? header(W_DYNAMIC, EXEC_TARGET) : '') + "'use strict';\nconst S=require('../state');\nconst path=require('path');\nmodule.exports=S.__require(" + (EXEC_TARGET ? "path.resolve(S.__dirname, '" + pathC.posix.relative(pathC.posix.dirname(W_ENTRY), EXEC_TARGET) + "')" : 'INPUT') + ');\n');
      put(READ_TARGET, 'read input\n');
      if (EXEC_TARGET) put(EXEC_TARGET, "module.exports={value:1};\n");
      put(W_UNRELATED, "module.exports=0;\n");
      put('lint/split-manifests/owner.json', JSON.stringify({ version: 1, kind: 'node-test-shared', entry: W_ENTRY, state: W_STATE, files: [W_ENTRY, W_STATE, W_READ, W_DYNAMIC] }));
      put('tests/dynamic-requires.json', JSON.stringify({ version: 1, sites: [row] }));
      try {
        const graph = unitPlanner.loadOrBuildGraph(root, { roots: [CTM], cachePath: abs('.cache/graph.json'), blobShaMapImpl: () => worldShas(root) }).graph;
        const selected = (target) => graphC.selectTests(graph, [target], { tests: [W_ENTRY] }).selected.has(W_ENTRY);
        const digest = () => digestC.digestForTest(W_ENTRY, { rootDir: root, graph, tier: 'unit', component: 'ctm', blobShaOf: worldShas(root), assetDigestFor: () => FIXED_ASSET });
        const rows = (result) => new Map(result.manifest.map(([kind, key, value]) => [`${kind}:${key}`, value]));
        assert.equal(graph.scanErrors.size, 0);
        assert.equal(graph.rawDynamicCounts.get(W_DYNAMIC), 1, 'the actual forwarded call is qualified before declarations');
        assert.equal(graph.dynamicCounts.has(W_DYNAMIC), false, 'the registry discharges that uncertainty');
        const baseline = digest();
        assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
        assert.equal(rows(baseline).get('asset:ctm'), FIXED_ASSET);
        assert.equal(selected(READ_TARGET), pinned, `${variant}: selection follows the declared read`);
        assert.equal(rows(baseline).has(`source-read:${READ_TARGET}`), pinned);
        if (EXEC_TARGET) {
          const executes = !['argument', 'read-only', 'wrong-target'].includes(variant);
          assert.equal((graph.edges.get(W_DYNAMIC) || new Set()).has(EXEC_TARGET), executes);
          assert.equal(digestC.closureFor(graph, W_ENTRY).has(EXEC_TARGET), executes);
          assert.equal((graph.execEdges.get(W_DYNAMIC) || new Set()).has(EXEC_TARGET), false, 'a module load is not a spawned executable');
          assert.equal((graph.readEdges.get(W_DYNAMIC) || new Set()).has(EXEC_TARGET), variant === 'read-only');
          assert.equal(selected(EXEC_TARGET), executes || variant === 'read-only');
          if (executes) {
            const original = require('node:fs').readFileSync(abs(EXEC_TARGET));
            put(EXEC_TARGET, Buffer.concat([original, Buffer.from('// changed\n')]));
            assert.notEqual(digest().digest, baseline.digest);
            assert.equal(rows(digest()).get(`closure:${EXEC_TARGET}`), gitBlob(require('node:fs').readFileSync(abs(EXEC_TARGET))));
            put(EXEC_TARGET, original); assert.equal(digest().digest, baseline.digest);
            fsC.unlinkSync(abs(EXEC_TARGET)); assert.notEqual(digest().digest, baseline.digest);
            put(EXEC_TARGET, original); assert.equal(digest().digest, baseline.digest);
          }
        }
        const originalRead = require('node:fs').readFileSync(abs(READ_TARGET));
        put(READ_TARGET, Buffer.concat([originalRead, Buffer.from('changed\n')]));
        if (pinned) {
          assert.notEqual(digest().digest, baseline.digest, 'with assets fixed the read itself changes the digest');
          assert.equal(rows(digest()).get(`source-read:${READ_TARGET}`), gitBlob(require('node:fs').readFileSync(abs(READ_TARGET))));
        } else assert.equal(digest().digest, baseline.digest, 'the stripped world uses its own source hashes and baseline');
        put(READ_TARGET, originalRead); assert.equal(digest().digest, baseline.digest);
        fsC.unlinkSync(abs(READ_TARGET));
        if (pinned) assert.throws(digest, /declared input not found/, 'a deleted literal declaration fails closed');
        else assert.equal(digest().digest, baseline.digest);
        put(READ_TARGET, originalRead); assert.equal(digest().digest, baseline.digest);
        put(W_UNRELATED, 'module.exports=2;\n');
        if (variant !== 'wrong-target') { assert.equal(digest().digest, baseline.digest); assert.equal(selected(W_UNRELATED), false); }
      } finally { fsC.rmSync(root, { recursive: true, force: true }); }
    }
  }
  const entrySource = sourceOf(ENTRY), readerSource = sourceOf(READ_READER);
  assert.equal(loaderProof(entrySource), true, 'the real loader imports its exact family and captures unshadowed module globals');
  const counts = proverC.qualifiedForwardedCounts({ root: REPO, candidates: manifest.files });
  assert.deepEqual([...counts].sort(), EXPECTED_COUNTS.slice().sort(), 'the shared prover certifies every actual forwarded holder');
  for (const member of manifest.files.filter((file) => file !== ENTRY)) {
    const a = analyse(sourceOf(member));
    assert.ok(a && !a.opaque, `family member parses: ${member}`);
    for (const [name, binding] of a.root.names) if (resolveOnDisk(member, a.importSpec(binding)) === manifest.state) {
      assert.equal(a.intact(name, a.root, true), true, `the entry dirname stays intact in ${member}`);
    }
  }
  const target = derive(READ_READER, readerSource, 'readFileSync');
  assert.equal(target, pathC.join(REPO, READ_TARGET), 'the real literal operand derives the declared input');
  assert.deepEqual(digestC.parseDeclaredInputs(pathC.join(REPO, ENTRY)), [target]);
  assert.deepEqual(digestC.parseDeclaredInputs(pathC.join(REPO, READ_READER)), [target], 'the physical reader must own its own declaration');
  const declared = digestC.declaredTestInputShas(REPO, [ENTRY, READ_READER], { blobShaOf: new Map([[READ_TARGET, gitBlob(sourceOf(READ_TARGET))]]) });
  assert.equal(new Map(declared).get(READ_TARGET), gitBlob(sourceOf(READ_TARGET)));
  assert.match(new Map(declared).get(READ_TARGET), /^[0-9a-f]{40}$/);
  if (EXEC_TARGET) {
    assert.equal(derive(READER, sourceOf(READER), '__require'), pathC.join(REPO, EXEC_TARGET));
    const row = JSON.parse(sourceOf('tests/dynamic-requires.json')).sites.find((site) => site.file === READER);
    assert.ok(row); assert.equal(row.kind, 'resolves'); assert.equal(row.line, 0); assert.deepEqual(row.resolves, [EXEC_TARGET]);
  }
  const read = analyse(readerSource).calls.find(({ node }) => node.callee.type === 'MemberExpression'
    && node.callee.object.type === 'Identifier' && propertyOf(node.callee) === 'readFileSync').node;
  const expression = readerSource.slice(read.start, read.end);
  const replaced = (replacement) => readerSource.slice(0, read.start) + replacement + readerSource.slice(read.end);
  const reject = (source, label) => { assert.notEqual(source, readerSource); assert.equal(derive(READ_READER, source, 'readFileSync'), null, label); };
  const fsName = read.callee.object.name, pathName = read.arguments[0].callee.object.name, stateName = read.arguments[0].arguments[0].object.name;
  reject(replaced(`(function(${fsName}) { return ${expression}; })(CUSTOM)`), 'an fs parameter is not the builtin');
  reject(replaced(`(function() { return ${expression}; var ${fsName}; })()`), 'var shadows the builtin before its declaration');
  reject(replaced(`(function() { return ${expression}; function ${fsName}() {} })()`), 'a function declaration binds in its containing scope');
  reject(replaced(`(function() { try { throw CUSTOM; } catch (${fsName}) { return ${expression}; } })()`), 'catch parameters shadow the builtin');
  reject(replaced(`(function() { const { ${fsName} } = CUSTOM; return ${expression}; })()`), 'destructured bindings shadow the builtin');
  reject(replaced(`(function(require) { const ${fsName} = require('fs'); return ${expression}; })(CUSTOM)`), 'a fake require cannot import the builtin');
  reject(replaced(`(function(${stateName}) { return ${expression}; })(CUSTOM)`), 'a state parameter is not the loader state');
  reject(replaced(`(${fsName}.readFileSync = CUSTOM, ${expression})`), 'the actual fs member cannot be overwritten');
  reject(replaced(`(${pathName}.resolve = CUSTOM, ${expression})`), 'a mutated path object is not immutable');
  reject(replaced(`(${stateName}.__dirname = '/wrong-base', ${expression})`), 'the reader cannot overwrite its logical dirname');
  reject(replaced(`(${stateName}[KEY] = CUSTOM, ${expression})`), 'a computed state write cannot be proven safe');
  reject(replaced(`(Object.assign(${fsName}, CUSTOM), ${expression})`), 'an escaping builtin cannot establish its method identity');
  assert.equal(loaderProof(entrySource.replace('S.__require = require;', 'S.__require = CUSTOM;')), false);
  assert.equal(loaderProof(entrySource.replace('S.__dirname = __dirname;', 'S.__dirname = CUSTOM;')), false);
  const stateBinding = analyse(readerSource).root.names.get(stateName);
  reject(readerSource.slice(0, stateBinding.init.start) + "({ __dirname: '/wrong-base' })" + readerSource.slice(stateBinding.init.end), 'a plain object is not the physical state import');
  checkWorlds();
});
