'use strict';
// @test-inputs: ../../../lint/file-size-baseline.json ../../../public/js/stream-view.js ../../../public/m/app.js
const S = require('../state');
const assert = require('node:assert/strict');



// The operator Stop control for ONE declared
// background shell — the desktop hover-card line and the phone sheet are the same line builder, and the
// pending window is driven by an injected clock (no timer is armed anywhere, no real wait in these tests).
S.describe('operator stop button', () => {
  const BW = require('../../../public/js/background-work.js');
  const { normalizeSessionMessagesPayload } = require('../../../public/m/private-api.js');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const T = 1_800_000_000_000;
  const cap = (value) => String(value); // the card's own fmt.cap
  const age = () => '2m ago'; // the card's own fmt.age
  const shell = (id) => ({ id, type: 'shell', label: `sleep ${id}`, since: T - 120_000 });
  const agentTask = (id) => ({ id, type: 'subagent', label: `Explore ${id}`, since: T - 120_000 });

  // The fake-document pattern of the block above, plus the handler registry a click needs.
  function el(tag) {
    return {
      tagName: String(tag || 'div').toUpperCase(),
      style: {}, dataset: {}, children: [], handlers: {}, textContent: '', disabled: false,
      append(...nodes) { for (const node of nodes) this.appendChild(node); },
      appendChild(node) { this.children.push(node); node.parentNode = this; return node; },
      addEventListener(type, fn) { this.handlers[type] = fn; },
      remove() { const p = this.parentNode; if (p) p.children = p.children.filter((n) => n !== this); this.removed = true; },
    };
  }

  function doc() {
    return {
      listeners: [],
      createElement: (tag) => el(tag),
      body: el('body'),
      addEventListener(type, fn) { this.listeners.push({ type, fn }); },
      querySelector: () => null,
    };
  }

  const find = (node, pred, out = []) => {
    if (pred(node)) out.push(node);
    for (const child of node.children || []) find(child, pred, out);
    return out;
  };
  const stops = (node) => find(node, (n) => n.tagName === 'BUTTON' && n.dataset.tooltipBackgroundStop === '1');
  const statusOf = (node) => find(node, (n) => n.dataset.tooltipBackgroundStatus === '1')[0];
  const click = (node) => node.handlers.click({}); // the click handler returns its own promise

  function transport(reply) {
    const calls = [];
    return {
      calls,
      request: (path, options) => { calls.push({ path, options }); return Promise.resolve(typeof reply === 'function' ? reply() : reply); },
    };
  }

  S.it('Stop renders on shell lines only, and only with fmt.sessionId', () => {
    const d = doc();
    const work = { count: 2, tasks: [shell('b1'), agentTask('a1')] };
    const body = BW.tooltipBody(d, work, { cap, age, sessionId: 'ac3b1' });
    assert.equal(body.children.length, 2);
    assert.equal(stops(body.children[0]).length, 1, 'the shell line carries the Stop control');
    assert.equal(stops(body.children[0])[0].textContent, 'Stop');
    assert.equal(stops(body.children[1]).length, 0, 'a non-shell line never does');
    const plain = BW.tooltipBody(d, work, { cap, age });
    assert.equal(stops(plain).length, 0, 'without a session id no control is added');
    assert.equal(BW.tooltipBody(d, { count: 0, tasks: [] }, { cap, age, sessionId: 'ac3b1' }), null);
  });

  S.it('a cancelled confirm sends nothing; a confirmed click sends exactly one bodiless POST', async () => {
    const d = doc();
    const t = transport({ ok: true, status: 200 });
    const base = { cap, age, request: t.request };
    const cancelled = BW.tooltipBody(d, { tasks: [shell('b2')] }, { ...base, sessionId: 'ac3b2-no', confirm: () => false });
    assert.equal(await click(stops(cancelled)[0]), null);
    assert.equal(t.calls.length, 0, 'Cancel sends nothing at all');
    assert.equal(statusOf(cancelled).textContent, '', 'and leaves no status text');
    const sent = BW.tooltipBody(d, { tasks: [shell('b2')] }, { ...base, sessionId: 'ac3b2-yes', confirm: () => true });
    await click(stops(sent)[0]);
    assert.deepEqual(t.calls, [{ path: '/api/sessions/ac3b2-yes/background/b2/stop', options: { method: 'POST' } }]);
    const odd = BW.tooltipBody(d, { tasks: [{ id: 'x y', type: 'shell', label: 'sleep 1', since: T }] }, { ...base, sessionId: 'a/b c', confirm: () => true });
    await click(stops(odd)[0]);
    assert.equal(t.calls[1].path, '/api/sessions/a%2Fb%20c/background/x%20y/stop', 'both ids are encodeURIComponent-ed');
  });

  S.it('200 shows "stopping…" disabled; a non-200 shows "not stopped: <code>" enabled', async () => {
    const d = doc();
    const ok = transport({ ok: true, status: 200 });
    const line = BW.tooltipBody(d, { tasks: [shell('b3')] }, { cap, age, sessionId: 'ac3b3-ok', confirm: () => true, request: ok.request });
    const button = stops(line)[0];
    assert.equal(statusOf(line).textContent, '', 'nothing is claimed before the click');
    await click(button);
    assert.equal(statusOf(line).textContent, 'stopping…');
    assert.equal(button.disabled, true, 'the control is disabled while the stop is pending');
    assert.equal(await click(button), null, 'a disabled control sends no second request');
    assert.equal(ok.calls.length, 1);
    const bad = transport({ ok: false, status: 400, json: async () => ({ error: 'ambiguous' }) });
    const line2 = BW.tooltipBody(d, { tasks: [shell('b3')] }, { cap, age, sessionId: 'ac3b3-bad', confirm: () => true, request: bad.request });
    const button2 = stops(line2)[0];
    await click(button2);
    assert.equal(statusOf(line2).textContent, 'not stopped: ambiguous');
    assert.equal(button2.disabled, false, 'the control is live again');
    const thrower = transport(() => Promise.reject(Object.assign(new Error('nope'), { code: 'task_not_declared' })));
    const line3 = BW.tooltipBody(d, { tasks: [shell('b3')] }, { cap, age, sessionId: 'ac3b3-throw', confirm: () => true, request: thrower.request });
    await click(stops(line3)[0]);
    assert.equal(statusOf(line3).textContent, 'not stopped: task_not_declared', 'a thrown code is reported the same way');
  });

  S.it('"stopping…" ends when a later render omits the task id, or after 30 s', async () => {
    const d = doc();
    let now = T;
    BW.setClock(() => now);
    try {
      const t = transport({ ok: true, status: 200 });
      const fmt = { cap, age, sessionId: 'ac3b4', confirm: () => true, request: t.request };
      const line = BW.tooltipBody(d, { tasks: [shell('b4')] }, fmt);
      await click(stops(line)[0]);
      assert.equal(statusOf(line).textContent, 'stopping…');
      const again = BW.tooltipBody(d, { tasks: [shell('b4')] }, fmt);
      assert.equal(statusOf(again).textContent, 'stopping…', 'a render that still lists the id keeps the state');
      BW.tooltipBody(d, { tasks: [shell('other')] }, fmt);
      const back = BW.tooltipBody(d, { tasks: [shell('b4')] }, fmt);
      assert.equal(statusOf(back).textContent, '', 'a render that no longer lists the id drops it');
      assert.equal(stops(back)[0].disabled, false);
      const line2 = BW.tooltipBody(d, { tasks: [shell('b4')] }, fmt);
      await click(stops(line2)[0]);
      assert.equal(statusOf(line2).textContent, 'stopping…');
      now += BW.STOP_PENDING_MS;
      const expired = BW.tooltipBody(d, { tasks: [shell('b4')] }, fmt);
      assert.equal(statusOf(expired).textContent, '', 'the 30 s window ended the pending state');
      assert.equal(stops(expired)[0].disabled, false);
      assert.equal(t.calls.length, 2, 'no timer armed, no extra request');
    } finally {
      BW.setClock(null);
    }
  });

  S.it('installPhoneStop opens the sheet on a #detail-status tap only for a shell card', async () => {
    const d = doc();
    const t = transport({ ok: true, status: 200 });
    const statusTarget = { closest: (sel) => (sel === '#detail-status' ? {} : null) };
    let card = { id: 'phone-1', backgroundWork: { count: 1, tasks: [agentTask('a1')] } };
    BW.installPhoneStop({ document: d, request: t.request, confirm: () => true, currentCard: () => card });
    assert.equal(d.listeners.length, 1, 'exactly one delegated listener');
    const tap = (target) => d.listeners[0].fn({ target });
    assert.equal(tap(statusTarget), null, 'a card with no shell task opens nothing');
    assert.equal(tap({ closest: () => null }), null, 'a tap outside #detail-status opens nothing');
    assert.equal(d.body.children.length, 0);
    card = { id: 'phone/2', backgroundWork: { count: 2, tasks: [shell('b9'), agentTask('a2')] } };
    const sheet = tap(statusTarget);
    assert.ok(sheet, 'the sheet opens for a shell card');
    assert.equal(d.body.children.length, 1);
    assert.equal(stops(d.body).length, 1, 'only the shell line carries Stop');
    const close = find(d.body, (n) => n.tagName === 'BUTTON' && n.textContent === 'Close')[0];
    assert.ok(close, 'a Close control exists');
    // never global fetch: the injected request is the one and only transport
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => { throw new Error('the phone must never reach global fetch'); };
    try {
      await click(stops(d.body)[0]);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(t.calls, [{ path: '/api/sessions/phone%2F2/background/b9/stop', options: { method: 'POST' } }]);
    assert.equal(statusOf(d.body).textContent, 'stopping…');
    await click(close);
    assert.equal(d.body.children.length, 0, 'Close dismisses the sheet');
  });

  S.it('normalizeSessionMessagesPayload keeps the page shape for every input form', () => {
    const arr = [{ id: 1 }];
    assert.deepEqual(normalizeSessionMessagesPayload(arr), { messages: arr, hasMore: false, nextOffset: 1, total: 1, pageKind: 'messages', conversationBudget: null });
    assert.equal(normalizeSessionMessagesPayload(arr).messages, arr, 'the array is handed on, never copied');
    const msgs = [{ id: 2 }];
    assert.deepEqual(normalizeSessionMessagesPayload({ messages: msgs }), { messages: msgs, hasMore: false, nextOffset: 1, total: 1, pageKind: '', conversationBudget: null });
    assert.equal(normalizeSessionMessagesPayload({ data: msgs }).messages, msgs);
    assert.equal(normalizeSessionMessagesPayload({ items: msgs }).messages, msgs);
    assert.deepEqual(normalizeSessionMessagesPayload(undefined), { messages: [], hasMore: false, nextOffset: 0, total: 0, pageKind: '', conversationBudget: null });
    const budget = { used: 1 };
    assert.deepEqual(normalizeSessionMessagesPayload({ data: msgs, has_more: true, next_offset: 7, total: 20, page_kind: 'turns', conversationBudget: budget }), {
      messages: msgs, hasMore: true, nextOffset: 7, total: 20, pageKind: 'turns', conversationBudget: budget,
    });
    assert.equal(normalizeSessionMessagesPayload({ data: msgs, hasMore: true, nextOffset: 3, pageKind: 'messages' }).nextOffset, 3);
    assert.equal(normalizeSessionMessagesPayload({ data: msgs, conversationBudget: 'x' }).conversationBudget, null);
    const appSrc = fsMod.readFileSync(pathMod.join(S.__dirname, '../public/m/app.js'), 'utf8');
    assert.ok(!appSrc.includes('function normalizeSessionMessagesPayload('), 'app.js no longer defines it');
    assert.match(appSrc, /window\.CTMMobilePrivateApi\.normalizeSessionMessagesPayload\(\w+\)/, 'the one call site reads the shipped module');
    assert.ok(appSrc.includes('window.BackgroundWork?.installPhoneStop?.({'), 'the phone installs the stop sheet');
  });

  S.it('app.js and stream-view.js stay at or under their ceilings, with the session id on both cards', () => {
    // The ceiling is the ratchet's own: the file's lint/file-size-baseline.json entry, else the config's maxFileLines
    // (an A4-split tree freezes neither file). Lines come from the file's own bytes (a Buffer read), as the ratchet counts them.
    const ceilings = JSON.parse(fsMod.readFileSync(pathMod.join(S.__dirname, '../lint/file-size-baseline.json'), 'utf8')).files;
    const ceilingOf = (rel) => ceilings[rel] ?? require('../../../lint/file-size.config.json').maxFileLines;
    const lines = (rel) => fsMod.readFileSync(pathMod.join(S.__dirname, '..', rel)).toString('utf8').split('\n').length - 1;
    for (const rel of ['public/m/app.js', 'public/js/stream-view.js']) {
      assert.ok(Number.isInteger(ceilingOf(rel)) && lines(rel) <= ceilingOf(rel), `${rel} is ${lines(rel)} lines (ceiling ${ceilingOf(rel)})`);
    }
    const stream = fsMod.readFileSync(pathMod.join(S.__dirname, '../public/js/stream-view.js'), 'utf8');
    assert.equal((stream.match(/\{ cap: _tooltipCap, age: _tooltipAge, sessionId: /g) || []).length, 2, 'both hover-card call sites pass the session id');
  });
});
// Split input ownership followup. The mechanical split moved every product reader into init/02.js
// and init/03.js, where the reads are `path.join(S.__dirname, ...)`: `S.__dirname` is a load-time property
// of the state object, so tools/test-impact-graph.js cannot resolve those reads and the result cache
// could not see them. The logical entry therefore declares the four product files with a
// `// @test-inputs:` header. This contract derives the expected set from the ACTUAL emitted reader sources
// (never a canned list) and proves each declared file moves the logical entry's own input digest.
S.it('input ownership: the logical entry declares exactly the product files its emitted readers read', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const testsDir = S.__dirname; // the LOGICAL entry directory: what S.__dirname stands for at runtime
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir); // the marker walk: `packages/` is not the root in the export
  const entryAbs = path.join(testsDir, 'session-status-ledger-background.test.js');
  const fragment = 'session-status-ledger-background.test';
  const readerRels = ['session-status-ledger-background.test.js', `${fragment}/parts/01-turn-then.js`, `${fragment}/init/01.js`,
    `${fragment}/init/02.js`, `${fragment}/init/03.js`, `${fragment}/state.js`];
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  // --- the product inputs, derived from the emitted readers' own AST (aliases, never spellings) ---
  const walk = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit);
    }
  };
  // `const fs = require('node:fs')` / `const fsMod = require('node:fs')` / `const path = require('node:path')`
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  // `path.join(S.__dirname, ...)` -> { segments, dynamicArgs } | null
  const anchoredJoin = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier' || !pathNames.has(node.callee.object.name)) return null;
    const [anchor, ...rest] = node.arguments;
    if (!anchor || anchor.type !== 'MemberExpression' || anchor.computed) return null;
    if (anchor.object.type !== 'Identifier' || anchor.object.name !== 'S' || anchor.property.name !== '__dirname') return null;
    const segments = [];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  const literalInputs = new Set();
  const loopInputs = new Set();
  const unresolvedDynamic = [];
  for (const relPath of readerRels) {
    const ast = acorn.parse(readSource(relPath), { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    const fsAliases = new Set();
    const pathAliases = new Set();
    const loopArrays = new Map(); // loop variable -> its literal array
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path');
      if (pathAlias) pathAliases.add(pathAlias);
      if (node.type === 'ForOfStatement' && node.left.type === 'VariableDeclaration' && node.right.type === 'ArrayExpression'
        && node.right.elements.length > 0 && node.right.elements.every((element) => element && element.type === 'Literal' && typeof element.value === 'string')) {
        const declared = node.left.declarations[0];
        if (declared && declared.id.type === 'Identifier') loopArrays.set(declared.id.name, node.right.elements.map((element) => element.value));
      }
    });
    walk(ast, (node) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync' || node.callee.object.type !== 'Identifier' || !fsAliases.has(node.callee.object.name)) return;
      const join = anchoredJoin(node.arguments[0], pathAliases);
      if (!join) return; // a temp-dir/fixture read: not anchored at the logical entry, never a product input
      if (join.dynamicArgs.length === 0) { literalInputs.add(path.posix.join(...join.segments)); return; }
      const candidates = join.dynamicArgs.map((name) => loopArrays.get(name));
      if (candidates.some((elements) => !elements)) { unresolvedDynamic.push(`${relPath}: ${join.segments.join('/')}`); return; }
      for (const elements of candidates) for (const element of elements) loopInputs.add(path.posix.join(...join.segments, element));
    });
  }
  const derived = [...literalInputs].sort();
  const declared = digestLib.parseDeclaredInputs(entryAbs).map((abs) => path.relative(testsDir, abs)).sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through S.__dirname');
  assert.deepEqual(unresolvedDynamic, [], 'every dynamic S.__dirname read must be a literal loop over known files');
  assert.deepEqual([...loopInputs].filter((input) => !literalInputs.has(input)), [],
    'every file the dynamic lines(rel) loop reads must also have its own literal read site');
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  assert.deepEqual(declared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !declared.includes(input)).join(' ') || 'none'}; extra: ${declared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);

  // --- result-cache proof: the declaration is what makes each asset move the logical entry's digest ---
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked and outside the real entry's dependency closure
  const assetRels = derived.map(toRepoRel);
  const world = new Map();
  for (const name of readerRels) {
    world.set(`packages/ctm/tests/${name}`, readSource(name));
  }
  // A digest probe needs input identities, not another read of the product files.
  // Keep only actual reader bytes in readText; asset/control identities are synthetic.
  for (const relPath of [...assetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(readerRels.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    resourceClass: ['pure'],
    blobShaOf: new Map([...map].map(([relPath, text]) => [relPath, crypto.createHash('sha256').update(text).digest('hex')])),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => 'fixed-asset-digest', // held fixed: only the declared input shas may move the digest
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
});
