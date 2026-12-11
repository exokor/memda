'use strict';
const S = require('../state');
const validV2 = require('../parts/01-valid-v2');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// The per-machine "which transport last
// worked" store, driven directly here (its one production reader is the dial path).
const lastGood = require('../../../lib/machine-link-last-good');
// Two more machine ids this block dials (each init file is its own module scope, so the
// constants 02.js declares are not visible here).
const OTHER_BOX_ID = 'box-instance-other';
const UNTRACKED_BOX_ID = 'box-instance-untracked';



S.test('`session-image-refs-updated` (ctmSessionId) and `toast` (sessionId) route to their session\'s viewer only', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const { a, b, socket } = validV2.twoSessionViewers(h);

  socket.frame({ type: 'session-image-refs-updated', ctmSessionId: 's1', reason: 'attached' });
  assert.equal(a.frames.length, 1, 'the s1 viewer got the image-refs frame');
  assert.equal(b.frames.length, 0, 'the s2 viewer did not');

  socket.frame({ type: 'toast', sessionId: 's1', level: 'warning', message: 'x' });
  assert.equal(a.frames.length, 2, 'the s1 viewer got the toast too');
  assert.equal(b.frames.length, 0, 'and the s2 viewer still got nothing');

  // The mirror direction on the second type.
  socket.frame({ type: 'toast', sessionId: 's2', level: 'warning', message: 'y' });
  assert.equal(b.frames.length, 1, 'the s2 viewer got ITS OWN toast');
  assert.equal(a.frames.length, 2);
  S.link._resetForTests();
});

S.test('a frame naming no session reaches nobody and is reported exactly ONCE per (link, type)', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const warnings = [];
  const h = S.makeDeps({ log: { warn: (message) => warnings.push(message) } });
  const { a, b, socket } = validV2.twoSessionViewers(h);

  socket.frame({ type: 'mystery' });
  socket.frame({ type: 'mystery' });
  socket.frame({ type: 'mystery' });

  assert.equal(a.frames.length, 0, 'an unroutable frame is delivered to nobody');
  assert.equal(b.frames.length, 0);
  assert.equal(warnings.length, 1, 'exactly ONE report for three unroutable frames of one type on one link');
  assert.match(warnings[0], /type=mystery/, 'and the report names the dropped frame type');
  assert.match(warnings[0], /names no session/);

  // The link still delivers a routable frame — the drop is per-frame, not a broken link.
  socket.frame({ type: 'toast', sessionId: 's2', level: 'warning', message: 'z' });
  assert.equal(b.frames.length, 1, 'a routable frame after the drops is still delivered');
  assert.equal(warnings.length, 1, 'and it adds no report');

  // A DIFFERENT unnamed type is reported once as well (the key is (link, type)).
  socket.frame({ type: 'mystery-2' });
  assert.equal(warnings.length, 2, 'a second unroutable TYPE logs its own single line');
  S.link._resetForTests();
});
// ---------------------------------------------------------------------------------------------
// A box's PLANNED
// restart is announced on the link and is a health VERDICT, never a failure — see lib/machine-planned-restart.js.
// ---------------------------------------------------------------------------------------------

S.test('a 1012/CTM-restart close notes a planned restart; CTM shutdown and a 1006 drop do not', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const notes = [];
  const h = S.makeDeps({ notePlannedRestart: (id, opts) => { notes.push([id, opts]); return Promise.resolve(); } });

  S.readyLink(h).socket.emit('close', 1012, 'CTM restart');
  assert.deepEqual(notes, [[S.BOX, { source: 'close-1012' }]], 'the close code AND reason are the announcement');

  for (const [code, reason] of [[1012, 'CTM shutdown'], [1006, '']]) {
    S.FakeBoxSocket.reset();
    S.link._resetForTests();
    notes.length = 0;
    S.readyLink(h).socket.emit('close', code, reason);
    assert.deepEqual(notes, [], `${code} ${reason} is not a planned restart`);
  }
  S.link._resetForTests();
});

S.test('a server-restarting frame notes source frame and is never relayed to a viewer', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const notes = [];
  const h = S.makeDeps({ notePlannedRestart: (id, opts) => { notes.push([id, opts]); return Promise.resolve(); } });
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const viewer = S.fakeCtx('viewer');
  S.link.interceptRelay(viewer.ctx, { type: 'attach', id: 's1' }, h.deps);
  const socket = S.FakeBoxSocket.last();
  socket.hello();
  const before = viewer.frames.length;

  socket.frame({ type: 'server-restarting' });

  assert.deepEqual(notes, [[S.BOX, { source: 'frame' }]], 'the frame is a health verdict for the registry');
  assert.equal(viewer.frames.length, before, 'it names no session, so no viewer receives it');
  S.link._resetForTests();
});

S.test('remoteRows during restarting keeps the live rows and their original status', () => {
  const catalog = require('../../../lib/remote-machine-catalog');
  catalog._resetForTests();
  const machine = { instanceId: S.BOX, displayName: 'Box Alpha', url: S.BOX_URL, enabled: true, health: 'restarting' };
  catalog.configure({ registry: { listMachines: () => ({ machines: [machine] }) }, db: {}, now: () => 1_800_000_000_000 });
  catalog.recordSessionList(S.BOX, [{ id: 's-live', label: 'live', status: 'running' }]);
  const rows = catalog.remoteRows();

  assert.equal(rows.length, 1, 'a restarting box still contributes its live catalog');
  assert.equal(rows[0].status, 'running', 'the session keeps its ORIGINAL status — it is not parked');
  assert.equal(rows[0].machineHealth, 'restarting');
  assert.equal(rows.some((row) => row.parkReason === catalog.SYNC_MIRROR_PARK_REASON), false,
    'no row is parked while the box is restarting');
  catalog._resetForTests();
});

S.test('the catalog lifecycle forward refuses a restarting box with machine_restarting', async () => {
  const catalog = require('../../../lib/remote-machine-catalog');
  catalog._resetForTests();
  const machine = { instanceId: S.BOX, displayName: 'Box Alpha', url: S.BOX_URL, enabled: true, health: 'restarting' };
  catalog.configure({ registry: { listMachines: () => ({ machines: [machine] }) }, db: {}, now: () => 1 });
  catalog.recordSessionList(S.BOX, [{ id: 's-mirror' }]);
  const res = S.fakeRes();

  const handled = await catalog.forwardLifecycleRequest(
    { method: 'POST', url: '/api/sessions/s-mirror/park' }, res, 's-mirror', 'park', {},
  );

  assert.equal(handled, true, 'answered here — no local action runs');
  assert.equal(res.status, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'machine_restarting', 'its own code, so the client retries instead of falling back locally');
  assert.match(body.error, /restarting/);
  catalog._resetForTests();
});

S.test('the session forward refuses a restarting box with machine_restarting', async () => {
  const forward = require('../../../lib/remote-session-forward');
  const mirror = { machineInstanceId: S.BOX, machineName: 'Box Alpha' };
  const machine = { instanceId: S.BOX, displayName: 'Box Alpha', url: S.BOX_URL, enabled: true, health: 'restarting' };
  const res = S.fakeRes();

  const handled = await forward.maybeForwardSessionRequest(
    { method: 'GET' }, res, new URL('http://hub.test/api/sessions/s-mirror/image-drafts'), 's-mirror',
    { catalog: { getMirrorSessionMachine: () => mirror, machineRowForMirror: () => machine } },
  );

  assert.equal(handled, true);
  assert.equal(res.status, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'machine_restarting');
  assert.match(body.error, /restarting/);
});
// ---------------------------------------------------------------------------------------------
// Ownership: the reply pins read
// box-handler files as TEXT through `fs.readFileSync(path.join(S.REPO_ROOT, <array value>))`. That
// argument shape is unresolvable for the impact graph, so the ownership has to be DECLARED on the
// logical entry and on the physical reader AND proven to move the canonical selector and digest.
//
// Bounded by construction: this probe parses only this family's loader/reader text and derives the
// expected targets from the reader's AST (read-site shapes + the frozen array literals + the
// S.REPO_ROOT binding chain), and drives the real tools/test-impact-graph.js and
// tools/test-input-digest.js APIs over a synthetic asset world. No git, no repo scan, no child
// process, no db, no socket -- and never a canned filename list used as the oracle.
// ---------------------------------------------------------------------------------------------
S.test('input ownership: reply readers declare their real source files', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const g = require('../../../../../tools/test-impact-graph.js');
  const d = require('../../../../../tools/test-input-digest.js');

  const TESTS_DIR = path.resolve(__dirname, '..', '..');
  const ROOT = path.resolve(TESTS_DIR, '..', '..', '..');
  const ENTRY = path.join(TESTS_DIR, 'remote-machine-link.test.js');
  const READER = path.join(__dirname, '02.js');
  const ROOT_BINDING_FILE = path.join(__dirname, '01.js');
  const STATE = path.join(__dirname, '..', 'state.js');
  const PART = path.join(__dirname, '..', 'parts', '01-valid-v2.js');
  const SELF = __filename;
  const CONTROL = 'packages/ctm/api-prompts.js';
  const toRel = (abs) => path.relative(ROOT, abs).split(path.sep).join('/');
  const own = [ENTRY, STATE, PART, ROOT_BINDING_FILE, READER, SELF];
  const ownText = new Map(own.map((abs) => [toRel(abs), fs.readFileSync(abs, 'utf8')]));
  const declarations = new Map([
    ['tests/test-contracts.json', '{"version":1,"contracts":[]}\n'],
    ['tests/dynamic-requires.json', '{"version":1,"sites":[]}\n'],
  ]);
  // Every read the canonical APIs make is answered from this bounded world; an unexpected read is a
  // loud failure rather than a silent repo scan.
  const readText = (relPath) => {
    if (ownText.has(relPath)) return ownText.get(relPath);
    if (declarations.has(relPath)) return declarations.get(relPath);
    throw new Error(`bounded ownership probe: unexpected source read of ${relPath}`);
  };
  const parse = (text, label) => {
    try { return acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, locations: true }); }
    catch (error) { throw new Error(`${label} does not parse: ${error.message}`); }
  };
  const each = (node, fn) => {
    if (!node || typeof node.type !== 'string') return;
    fn(node);
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) value.forEach((child) => each(child, fn));
      else if (value && typeof value.type === 'string') each(value, fn);
    }
  };
  const memberPath = (node) => {
    if (!node) return null;
    if (node.type === 'Identifier') return node.name;
    if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
      const object = memberPath(node.object);
      return object ? `${object}.${node.property.name}` : null;
    }
    return null;
  };
  const aliasSets = (ast) => {
    const requires = new Map();
    each(ast, (n) => {
      if (n.type !== 'VariableDeclarator' || n.id.type !== 'Identifier' || !n.init) return;
      const init = n.init;
      if (init.type === 'CallExpression' && init.callee.type === 'Identifier' && init.callee.name === 'require'
        && init.arguments.length === 1 && init.arguments[0].type === 'Literal') requires.set(n.id.name, init.arguments[0].value);
    });
    return {
      fs: new Set([...requires].filter(([, spec]) => spec === 'node:fs' || spec === 'fs').map(([name]) => name)),
      path: new Set([...requires].filter(([, spec]) => spec === 'node:path' || spec === 'path').map(([name]) => name)),
    };
  };
  const frozenArraysIn = (ast) => {
    const found = new Map();
    each(ast, (n) => {
      if (n.type !== 'AssignmentExpression' || n.operator !== '=') return;
      const name = memberPath(n.left);
      if (!name) return;
      let value = n.right;
      if (value.type === 'CallExpression' && value.callee.type === 'MemberExpression' && value.callee.property.name === 'freeze' && value.arguments.length === 1) value = value.arguments[0];
      if (value.type === 'ArrayExpression') found.set(name, value);
    });
    return found;
  };

  const readerAst = parse(ownText.get(toRel(READER)), 'the physical reader');
  const readerAliases = aliasSets(readerAst);
  assert.equal(readerAliases.fs.size > 0, true, 'the reader must bind fs by module specifier, never by bare name');
  assert.equal(readerAliases.path.size > 0, true, 'the reader must bind path by module specifier, never by bare name');
  const arrays = frozenArraysIn(readerAst);
  assert.equal(arrays.has('S.BOX_REPLY_PINS'), true, 'the reader must define the reply-pin array');
  assert.equal(arrays.has('S.BOX_REPLY_SOURCES'), true, 'the reader must define the reply-source array');

  const pinSources = arrays.get('S.BOX_REPLY_PINS').elements.map((element, index) => {
    assert.equal(element.type, 'ObjectExpression', `BOX_REPLY_PINS[${index}] must be an object literal`);
    const property = element.properties.find((p) => p.type === 'Property' && !p.computed && (p.key.name || p.key.value) === 'source');
    assert.equal(Boolean(property && property.value.type === 'Literal' && typeof property.value.value === 'string'), true,
      `BOX_REPLY_PINS[${index}] must carry a literal source`);
    return property.value.value;
  });
  const sourceList = arrays.get('S.BOX_REPLY_SOURCES').elements.map((element, index) => {
    assert.equal(element.type, 'Literal', `BOX_REPLY_SOURCES[${index}] must be a string literal`);
    return element.value;
  });
  // The AST derivation and the live frozen arrays must agree: neither is the oracle for the other.
  assert.deepEqual(pinSources, S.BOX_REPLY_PINS.map((pin) => pin.source), 'the parsed pin sources must equal the live frozen array');
  assert.deepEqual(sourceList, [...S.BOX_REPLY_SOURCES], 'the parsed source list must equal the live frozen array');

  const bindingAst = parse(ownText.get(toRel(ROOT_BINDING_FILE)), 'the repo-root binding file');
  const rootPathAliases = aliasSets(bindingAst).path;
  let rootSegments = null;
  each(bindingAst, (n) => {
    if (n.type !== 'AssignmentExpression' || memberPath(n.left) !== 'S.REPO_ROOT') return;
    const call = n.right;
    assert.equal(call.type, 'CallExpression', 'S.REPO_ROOT must be an initializer expression');
    assert.equal(call.callee.type === 'MemberExpression' && call.callee.property.name === 'join'
      && call.callee.object.type === 'Identifier' && rootPathAliases.has(call.callee.object.name), true,
    'S.REPO_ROOT must be built with the node:path binding');
    assert.equal(memberPath(call.arguments[0]), 'S.__dirname', 'S.REPO_ROOT must be rooted at the entry __dirname binding');
    rootSegments = call.arguments.slice(1).map((segment) => segment.value);
  });
  assert.deepEqual(rootSegments, ['..'], 'S.REPO_ROOT must climb exactly one level from the test dir to the app dir');
  const REPO_ROOT = path.resolve(TESTS_DIR, '..');
  assert.equal(path.resolve(S.REPO_ROOT), REPO_ROOT, 'the parsed root must match the live reader root');

  // packages/ctm/server.js is a split entry now, so the reader
  // builds each path exactly as before and hands it to the reader's own `readRepoSource` helper, which
  // passes it to tests/helpers/source-slice.js's logical-source reader (the loader plus every emitted
  // part). The helper is resolved from the reader's OWN AST -- one parameter, forwarded to a single
  // `readLogicalSource` call behind a `require` the canonical resolver maps to that shared reader --
  // never accepted by name alone.
  const readHelperParams = new Map();
  each(readerAst, (n) => {
    if (n.type !== 'VariableDeclarator' || n.id.type !== 'Identifier' || !n.init
      || n.init.type !== 'ArrowFunctionExpression' || n.init.params.length !== 1
      || n.init.params[0].type !== 'Identifier') return;
    const logicalCalls = [];
    const specs = [];
    each(n.init, (inner) => {
      if (inner.type !== 'CallExpression') return;
      if (inner.callee.type === 'Identifier' && inner.callee.name === 'require'
        && inner.arguments.length === 1 && inner.arguments[0].type === 'Literal'
        && typeof inner.arguments[0].value === 'string') specs.push(inner.arguments[0].value);
      if (inner.callee.type === 'MemberExpression' && !inner.callee.computed
        && inner.callee.property.type === 'Identifier' && inner.callee.property.name === 'readLogicalSource') logicalCalls.push(inner);
    });
    if (logicalCalls.length !== 1 || specs.length !== 1) return;
    const resolved = g.resolveSpecifier(READER, specs[0], ROOT, g.DEFAULT_ROOTS);
    if (!resolved || resolved !== path.join(TESTS_DIR, 'helpers', 'source-slice.js')) return;
    const argument = logicalCalls[0].arguments[0];
    if (!argument) return;
    let forwardsParam = false;
    each(argument, (inner) => { if (inner.type === 'Identifier' && inner.name === n.init.params[0].name) forwardsParam = true; });
    if (!forwardsParam) return;
    readHelperParams.set(n.id.name, resolved);
  });
  assert.equal(readHelperParams.size, 1,
    'the reader hands its product paths to exactly one helper, and that helper is the shared logical-source reader');

  const readSites = [];
  each(readerAst, (n) => {
    if (n.type !== 'CallExpression') return;
    const callee = n.callee;
    const anchored = (argument) => {
      assert.equal(Boolean(argument && argument.type === 'CallExpression' && argument.callee.type === 'MemberExpression'
        && argument.callee.property.name === 'join' && argument.callee.object.type === 'Identifier'
        && readerAliases.path.has(argument.callee.object.name)), true, `reader:${n.loc.start.line} must read through path.join`);
      assert.equal(memberPath(argument.arguments[0]), 'S.REPO_ROOT', `reader:${n.loc.start.line} must join the repo root binding`);
    };
    if (callee.type === 'Identifier' && readHelperParams.has(callee.name)) {
      assert.equal(n.arguments.length, 1, `reader:${n.loc.start.line} must hand the logical-source helper exactly one path`);
      anchored(n.arguments[0]);
      readSites.push({ line: n.loc.start.line, selector: n.arguments[0].arguments[1] });
      return;
    }
    if (callee.type !== 'MemberExpression' || callee.computed || callee.property.name !== 'readFileSync') return;
    if (callee.object.type !== 'Identifier' || !readerAliases.fs.has(callee.object.name)) return;
    anchored(n.arguments[0]);
    readSites.push({ line: n.loc.start.line, selector: n.arguments[0].arguments[1] });
  });
  assert.equal(readSites.length, 2, 'the physical reader owns exactly two product-source text-read sites');

  const loops = [];
  const maps = [];
  each(readerAst, (n) => {
    if (n.type === 'ForOfStatement' && n.left.type === 'VariableDeclaration' && n.left.declarations[0].id.type === 'Identifier') {
      loops.push({ name: n.left.declarations[0].id.name, over: memberPath(n.right) });
    }
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed
      && n.callee.property.name === 'map' && n.arguments[0]
      && ['ArrowFunctionExpression', 'FunctionExpression'].includes(n.arguments[0].type)
      && n.arguments[0].params[0] && n.arguments[0].params[0].type === 'Identifier') {
      maps.push({ name: n.arguments[0].params[0].name, over: memberPath(n.callee.object) });
    }
  });

  const derived = new Set();
  for (const site of readSites) {
    const selector = site.selector;
    if (selector.type === 'MemberExpression' && selector.object.type === 'Identifier') {
      const loop = loops.find((entry) => entry.name === selector.object.name);
      assert.equal(Boolean(loop && loop.over && arrays.has(loop.over)), true,
        `reader:${site.line} reads ${memberPath(selector)}, which must come from a for..of over a frozen array literal`);
      for (const element of arrays.get(loop.over).elements) {
        const property = element.properties.find((p) => p.type === 'Property' && (p.key.name || p.key.value) === selector.property.name);
        assert.equal(Boolean(property && property.value.type === 'Literal'), true,
          `every ${loop.over} entry must carry a literal ${selector.property.name}`);
        derived.add(property.value.value);
      }
    } else if (selector.type === 'Identifier') {
      const map = maps.find((entry) => entry.name === selector.name);
      assert.equal(Boolean(map && map.over && arrays.has(map.over)), true,
        `reader:${site.line} reads ${selector.name}, which must come from a .map() over a frozen array literal`);
      for (const element of arrays.get(map.over).elements) {
        assert.equal(element.type, 'Literal', `every ${map.over} element must be a string literal`);
        derived.add(element.value);
      }
    } else {
      assert.fail(`reader:${site.line} uses an unrecognised read selector shape: ${memberPath(selector) || selector.type}`);
    }
  }
  const derivedTargets = [...new Set([...derived].map((spec) => toRel(path.join(REPO_ROOT, spec))))].sort();
  assert.equal(derivedTargets.length, new Set([...S.BOX_REPLY_SOURCES, ...S.BOX_REPLY_PINS.map((pin) => pin.source)]).size,
    'the derived target set must be exactly the union of the two frozen arrays');
  assert.equal(derivedTargets.length, 8, 'the reader derives eight distinct product-source targets');
  for (const target of derivedTargets) {
    assert.equal(fs.existsSync(path.join(ROOT, target)), true, `derived target ${target} must be a real file`);
  }

  const world = [...new Set([...derivedTargets, ...ownText.keys(), ...declarations.keys(), CONTROL])].sort();
  const blobShaOf = new Map(world.map((file) => [file, crypto.createHash('sha256').update(file).digest('hex').slice(0, 40)]));
  for (const sha of blobShaOf.values()) assert.match(sha, /^[0-9a-f]{40}$/, 'the synthetic world must carry valid blob shas');

  // 1. The declarations themselves, expanded over the synthetic world by the CANONICAL expander.
  const expand = (globs) => {
    const out = new Set();
    for (const glob of globs) {
      const re = g.globRe(toRel(glob));
      let matched = 0;
      for (const file of world) if (re.test(file)) { out.add(file); matched += 1; }
      assert.equal(matched > 0, true, `declared glob ${toRel(glob)} must match at least one file of the probe world`);
    }
    return [...out].sort();
  };
  const entryGlobs = d.parseDeclaredInputsFromText(ENTRY, ownText.get(toRel(ENTRY)));
  const readerGlobs = d.parseDeclaredInputsFromText(READER, ownText.get(toRel(READER)));
  assert.deepEqual(expand(entryGlobs), derivedTargets, 'the logical entry must declare exactly the derived reader targets');
  assert.deepEqual(expand(readerGlobs), derivedTargets, 'the physical reader must declare exactly the derived reader targets');

  // 2. The canonical declaration expansion, from the entry, from the reader, and over the whole closure.
  const declared = (members) => d.declaredTestInputShas(ROOT, members, { blobShaOf, graphLib: g, readText }).map(([file]) => file).sort();
  assert.deepEqual(declared([toRel(ENTRY)]), derivedTargets, 'canonical expansion from the logical entry');
  assert.deepEqual(declared([toRel(READER)]), derivedTargets, 'canonical expansion from the physical reader');
  assert.deepEqual(declared([...ownText.keys()]), derivedTargets, 'canonical expansion over the whole loader closure');

  // 3. The canonical selector over the declared read edges.
  const entryAst = parse(ownText.get(toRel(ENTRY)), 'the logical entry');
  const loaderMembers = [];
  each(entryAst, (n) => {
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require'
      && n.arguments[0] && n.arguments[0].type === 'Literal' && n.arguments[0].value.startsWith('./')) {
      const resolved = g.resolveSpecifier(ENTRY, n.arguments[0].value, ROOT, g.DEFAULT_ROOTS);
      assert.equal(Boolean(resolved), true, `the entry require ${n.arguments[0].value} must resolve through the canonical resolver`);
      loaderMembers.push(toRel(resolved));
    }
  });
  assert.deepEqual(loaderMembers.slice().sort(), [toRel(STATE), toRel(PART), toRel(ROOT_BINDING_FILE), toRel(READER), toRel(SELF)].sort(),
    'the entry must load exactly this family own state/parts/init files');
  const entryRel = toRel(ENTRY);
  const edges = new Map([[entryRel, new Set(loaderMembers)]]);
  for (const member of loaderMembers) if (!edges.has(member)) edges.set(member, new Set());
  const reverse = new Map();
  for (const [source, targets] of edges) for (const target of targets) {
    if (!reverse.has(target)) reverse.set(target, new Set());
    reverse.get(target).add(source);
  }
  const readEdges = new Map();
  for (const declarer of [entryRel, toRel(READER)]) readEdges.set(declarer, new Set(declared([declarer])));
  const readReverse = new Map();
  for (const [source, targets] of readEdges) for (const target of targets) {
    if (!readReverse.has(target)) readReverse.set(target, new Set());
    readReverse.get(target).add(source);
  }
  const graph = {
    edges, reverse, readEdges, readReverse,
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
    scanErrors: new Map(), undeclaredSourceReads: new Map(), unknownBaseReads: new Map(),
  };
  for (const target of derivedTargets) {
    const selection = g.selectTests(graph, [target], { tests: [entryRel] });
    assert.equal(selection.selected.has(entryRel), true, `${target} must select the logical entry`);
    assert.equal(selection.unmapped.includes(target), false, `${target} must be mapped, never unmapped`);
  }
  assert.equal(g.selectTests(graph, [CONTROL], { tests: [entryRel] }).selected.has(entryRel), false,
    'the unrelated control must not select the logical entry');

  // 4. The canonical digest, with a FIXED asset digest so only real inputs can move it.
  const fixedAssetDigest = crypto.createHash('sha256').update('fixed-assets').digest('hex');
  const fixedAsset = () => fixedAssetDigest;
  const digestOf = (blobMap) => d.digestForTest(entryRel, {
    graph, rootDir: ROOT, tier: 'unit', fileTimeoutMs: 60000, resourceClass: ['pure'], component: 'ctm',
    blobShaOf: blobMap, readText, assetDigestFor: fixedAsset,
  }).digest;
  const baseline = digestOf(blobShaOf);
  assert.match(baseline, /^[0-9a-f]{64}$/, 'the canonical probe must return a real digest');
  const mutate = (blobMap, file) => {
    const next = new Map(blobMap);
    const current = next.get(file);
    next.set(file, `${current[0] === 'f' ? '0' : 'f'}${current.slice(1)}`);
    return next;
  };
  for (const target of derivedTargets) {
    assert.notEqual(digestOf(mutate(blobShaOf, target)), baseline, `${target} must move the logical entry digest`);
  }
  assert.equal(digestOf(mutate(blobShaOf, CONTROL)), baseline, 'the unrelated control must not move the logical entry digest');
});

// ---------------------------------------------------------------------------------------------
// Dial address: the machine's url is LIVE state. `lib/machine-registry-reach.js viewFields()`
// overlays a reach-linked machine with its loopback egress port while the link is up, and a
// re-attach after EADDRINUSE binds a NEW port (`lib/reach-links.js _bindEgress`). So every dial must
// read the row AGAIN: the credential is already recomputed per dial from the same live map, and a
// snapshot taken at link creation pairs THIS dial's credential with a previous, dead address. Nothing
// then corrects it — `_openKeyed` reuses an existing link without re-reading the row, and the 60 s
// idle close that would recycle it is held off by every in-flight catalog request
// (`_holdCatalogUser`). Without the re-read the credential is paired with a dead address: the socket
// opens and is closed before any hello (4001/'invalid_token' on the direct leg, ECONNREFUSED on a
// dead egress port), and every catalog poll ends `machine_unreachable` at exactly CATALOG_TIMEOUT_MS
// while plain HTTP and the probe sweep stay healthy.
// ---------------------------------------------------------------------------------------------

S.test('a re-dial uses the machine row’s CURRENT url, not the one captured at link creation', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  let url = S.BOX_URL;
  const h = S.makeDeps({
    machineRow: (id) => (id === S.BOX
      ? { instanceId: S.BOX, displayName: 'Box Alpha', url, enabled: true, health: 'reachable' }
      : null),
  });
  const l = S.link.openLink(S.BOX, h.deps);
  assert.ok(l, 'the first dial opens a link');
  assert.equal(S.FakeBoxSocket.last().url, 'ws://127.0.0.1:9/ws', 'the first dial uses the row as it stood');

  // The row moves underneath the link: a live reach link overlays its egress port, and a re-attach
  // after EADDRINUSE binds a NEW one.
  url = 'http://127.0.0.1:61234';

  // The socket dies (1006 = no close frame: a dropped transport) and the full-jitter retry runs.
  S.FakeBoxSocket.last().emit('close', 1006, '');
  assert.equal(h.timers.pendingTimeoutDelays().length, 1, 'one reconnect is scheduled');
  h.timers.fireNextTimeout();

  assert.equal(S.FakeBoxSocket.instances.length, 2, 'the retry dialled a second socket');
  assert.equal(S.FakeBoxSocket.last().url, 'ws://127.0.0.1:61234/ws',
    'the retry dials the address the row names NOW — a stale snapshot re-dials a dead port forever');
  S.link._resetForTests();
});

S.test('an unchanged row is never re-reported, and a registry fault keeps the last known address', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const seen = [];
  let reads = 0;
  const h = S.makeDeps({
    machineRow: (id) => {
      if (id !== S.BOX) return null;
      reads += 1;
      if (reads > 2) throw new Error('registry unavailable');
      return { instanceId: S.BOX, displayName: 'Box Alpha', url: S.BOX_URL, enabled: true, health: 'reachable' };
    },
  });
  const l = S.link.openLink(S.BOX, h.deps);
  assert.ok(l, 'the first dial opens a link');
  h.deps.log.warn = (line) => seen.push(String(line));

  S.FakeBoxSocket.last().emit('close', 1006, '');
  h.timers.fireNextTimeout(); // the row is unchanged: no report
  assert.equal(seen.filter((line) => line.includes('dial address moved')).length, 0,
    'an unchanged address is never reported');

  S.FakeBoxSocket.last().emit('close', 1006, '');
  h.timers.fireNextTimeout(); // the registry read throws: the last known address is still dialled
  assert.equal(S.FakeBoxSocket.last().url, 'ws://127.0.0.1:9/ws', 'a registry fault keeps the last known address');
  S.link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The HUB LINK dial and the row's pin. The persistent hub link
// (lib/remote-machine-link.js) is the SECOND dial lane that must resolve a pin from the machine row,
// and it shares the dial prologue (`preparePeerDial` -> `peerWsOptions(url, deps.row)`) with the
// proxy lane. The failure mode: `[remote-machine-link] link <L>: machine_tls_pin_missing` on a row
// that DOES hold a valid `lanTls` — the lane never handed the row over, so every dial was refused on a
// url it could prove nothing about, and the machine never came up over its LAN while plain HTTP and
// the probe sweep stayed healthy.
// ---------------------------------------------------------------------------------------------

// A private-LAN origin, assembled (never a literal): the same classifier idiom the peer-transport
// suite uses for `isPrivateLanHost`.
const ip = (...octets) => octets.join('.');
const LAN_ORIGIN = `https://${ip(10, 4, 0, 5)}:4443`;

S.test('the hub LINK dials a PINNED private-LAN row under its pin, and still refuses BY NAME a row that pins nothing', () => {
  const PIN = 'ab'.repeat(32); // a canonical 64-hex pin — invented, like every id in this suite

  // (a) the row publishes a pin for its LAN origin: the dial is the PINNED `wss:` dial, not a refusal.
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const pinned = S.makeDeps({
    machineRow: (id) => (id === S.BOX
      ? {
        instanceId: S.BOX,
        displayName: 'Box Alpha',
        url: LAN_ORIGIN,
        urls: [LAN_ORIGIN],
        lanTls: { fingerprint: PIN, urls: [LAN_ORIGIN] },
        enabled: true,
        health: 'reachable',
      }
      : null),
  });
  const opened = S.link.openLink(S.BOX, pinned.deps);
  assert.ok(opened, 'a pinned LAN row opens a link');
  assert.equal(S.FakeBoxSocket.instances.length, 1, 'the dial reached the WebSocket constructor — it was not refused');
  const socket = S.FakeBoxSocket.last();
  assert.equal(socket.url, `wss://${ip(10, 4, 0, 5)}:4443/ws`,
    'the link dials the row\'s LAN origin over wss');
  assert.equal(socket.options.rejectUnauthorized, false, 'the pin, not the trust store, is the subject');
  assert.equal(typeof socket.options.createConnection, 'function', 'the pinned connection factory rides the dial');
  assert.equal(typeof socket.options.checkServerIdentity, 'function', 'and so does the fingerprint comparator');
  S.link._resetForTests();

  // (b) a LAN row with NO pin is still refused BY NAME, never dialled unverified — the pin rule is intact.
  S.FakeBoxSocket.reset();
  const seen = [];
  const unpinned = S.makeDeps({
    machineRow: (id) => (id === S.BOX
      ? { instanceId: S.BOX, displayName: 'Box Alpha', url: LAN_ORIGIN, urls: [LAN_ORIGIN], enabled: true, health: 'reachable' }
      : null),
  });
  unpinned.deps.log.warn = (line) => seen.push(String(line));
  const refused = S.link.openLink(S.BOX, unpinned.deps);
  assert.ok(refused, 'the link exists; only its dial is refused');
  assert.equal(S.FakeBoxSocket.instances.length, 0, 'an unpinned LAN https dial never opens a socket');
  assert.ok(seen.some((line) => line.includes('machine_tls_pin_missing')),
    `the refusal is named, not an opaque fetch failure: ${JSON.stringify(seen)}`);
  S.link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// PURPOSE HOLDS. Holding a link (`ambient` = the mesh's coordinator interest, `bridge` = a box→hub
// op in flight) cancels the 60 s idle close; a release arms it only when EVERY user has gone, is
// idempotent, and never force-closes a link another user still holds.
// ---------------------------------------------------------------------------------------------

S.test('purpose holds: holding cancels the idle close, the release arms it only when every user is gone, and it is idempotent', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const { link: l } = S.readyLink(h);

  const releaseAmbient = S.link.holdPurpose(l, 'ambient', h.deps);
  assert.equal(typeof releaseAmbient, 'function', 'holdPurpose returns an idempotent release closure');
  assert.deepEqual(S.link.heldPurposes(l), ['ambient']);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'a held link never arms the idle close');

  const releaseBridge = S.link.holdPurpose(l, 'bridge', h.deps);
  assert.deepEqual(S.link.heldPurposes(l), ['ambient', 'bridge'], 'two purposes are tracked independently');
  assert.equal(releaseAmbient(), true);
  assert.equal(releaseAmbient(), false, 'a second release is a no-op');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'the bridge hold still keeps the link open');

  assert.equal(releaseBridge(), true);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000], 'the LAST release arms the original 60 s idle');
  h.timers.fireNextTimeout();
  assert.equal(l.closed, true, 'and firing it still closes the link');
  S.link._resetForTests();
});

S.test('purpose holds: the vocabulary is CLOSED — an invalid purpose is refused with NO mutation', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const { link: l } = S.readyLink(h);

  // Every one of these is a name no release path could produce again: a coercion, a trimmed/padded
  // variant, a case variant, a longer name, a non-string, or a name that is merely shaped like a
  // purpose. Each must be refused by its ORIGINAL value — no trim, no slice, no String().
  const invalid = ['', ' ', 'AMBIENT', 'Ambient', ' ambient', 'ambient ', 'other', 'ambient2',
    'bridge ', 'a'.repeat(64), 42, 0, null, undefined, true, {}, ['ambient'], { purpose: 'ambient' }];
  for (const purpose of invalid) {
    assert.equal(S.link.holdPurpose(l, purpose, h.deps), null, `holdPurpose refuses ${JSON.stringify(purpose)}`);
  }
  assert.deepEqual(S.link.heldPurposes(l), [], 'no invalid name is ever recorded');
  assert.equal(Number(l.purposeUsers) || 0, 0, 'and no purpose counter moved');
  assert.equal(l.idleTimer, null, 'and no timer was armed or cancelled');

  // The two CLOSED names still work, independently and idempotently.
  const releaseAmbient = S.link.holdPurpose(l, 'ambient', h.deps);
  const releaseBridge = S.link.holdPurpose(l, 'bridge', h.deps);
  assert.deepEqual(S.link.heldPurposes(l), ['ambient', 'bridge']);
  assert.equal(l.purposeUsers, 2);
  assert.equal(releaseAmbient(), true);
  assert.equal(releaseAmbient(), false, 'a refused-then-valid call still releases once');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'the bridge hold keeps the link open');
  assert.equal(releaseBridge(), true);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000], 'and the last release arms the original idle');
  S.link._resetForTests();
});

S.test('viewers and catalog requests stay users too — releasing the ambient hold leaves them holding the link', async () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const { link: l } = S.readyLink(h);
  const tab = S.fakeCtx('purpose-tab');

  S.link.viewSession(l, 's1', tab.ctx, h.deps);
  const pending = S.link.requestSessionList(l, h.deps); // one in-flight catalog user
  assert.equal(l.catalogUsers, 1, 'the catalog request is a link user');
  const releaseAmbient = S.link.holdPurpose(l, 'ambient', h.deps);
  // The 60 s IDLE close is what this asserts. The one pending timeout here is the in-flight catalog
  // request's OWN CATALOG_TIMEOUT_MS deadline (a per-request hang guard, released on its reply) — a
  // different timer with a different owner, never the idle close (cf. init/02's catalog test).
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [S.link.CATALOG_TIMEOUT_MS],
    'the only pending timeout is the catalog request\'s own deadline: no 60 s idle close is armed');
  assert.equal(releaseAmbient(), true);
  assert.deepEqual(S.link.heldPurposes(l), [], 'the purpose hold is gone');
  assert.equal(l.closed, false, 'a viewer and a catalog request still hold the link: no force close');
  assert.equal(h.timers.pendingTimeoutDelays().includes(60000), false, 'and no idle close is armed while either holds');

  // The catalog reply releases ITS user; the viewer still holds.
  S.FakeBoxSocket.last().frame({ type: 'sessions', sessions: [] });
  const listed = await pending;
  assert.equal(listed.ok, true, 'the catalog reply settles the in-flight request');
  assert.deepEqual(listed.rows, []);
  assert.equal(l.catalogUsers, 0);
  assert.equal(h.timers.pendingTimeoutDelays().includes(60000), false, 'the viewer still holds');

  S.link.releaseViewer(l, 's1', tab.ctx, h.deps);
  assert.equal(h.timers.pendingTimeoutDelays().includes(60000), true, 'the last user (the viewer) arms the idle close');
  S.link._resetForTests();
});

S.test('an actual hub-bridge-request takes a bridge hold; an ambient release DURING the op does not close the socket', async () => {
  const { waitFor, hangGuardMsFor } = require('../../../../../tools/wait-for');
  const hubBridge = require('../../../lib/hub-bridge');
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const { link: l, socket } = S.readyLink(h);

  // Known caller ownership: the hub mirrors 's1' from THIS box, so the request is admissible.
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-purpose', displayName: 'hub' }),
    getMirrorSessionMachine: (sessionId) => (sessionId === 's1' ? { machineInstanceId: S.BOX } : null),
    audit: null,
    decide: null,
    refreshMachineCatalog: null,
  });
  // A DEFERRED tier-none op, registered through the REAL seam (and restored in the finally).
  let beginOp = null;
  let finishOp = null;
  const opStarted = new Promise((resolve) => { beginOp = resolve; });
  hubBridge.registerOp('ping', {
    tier: 'none',
    run: async () => { beginOp(); return new Promise((resolve) => { finishOp = resolve; }); },
  });

  const releaseAmbient = S.link.holdPurpose(l, 'ambient', h.deps);
  try {
    socket.frame({ type: 'hub-bridge-request', v: 1, rid: 'r-purpose', op: 'ping', callerSessionId: 's1', args: {} });
    await opStarted; // causal barrier: the op is running, so the bridge hold is taken
    assert.deepEqual(S.link.heldPurposes(l), ['ambient', 'bridge'].sort());
    assert.equal(socket.closed, false);

    // The mesh drains (its ambient interest is released) WHILE the command is still awaited.
    assert.equal(releaseAmbient(), true);
    assert.deepEqual(S.link.heldPurposes(l), ['bridge']);
    assert.equal(socket.closed, false, 'an ambient release never closes a live bridge op');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'and arms no idle close while the op holds');

    // The op completes: exactly one reply crosses, then the bridge release arms the idle close.
    finishOp({ ok: true, pong: 1 });
    await waitFor(() => socket.sent.some((f) => f.type === 'hub-bridge-response' && f.rid === 'r-purpose'),
      { timeoutMs: hangGuardMsFor(), label: 'hub-bridge reply' });
    await waitFor(() => h.timers.pendingTimeoutDelays().length === 1,
      { timeoutMs: hangGuardMsFor(), label: 'idle close armed after the bridge release' });
    assert.equal(socket.closed, false, 'the reply crossed before any close');
    h.timers.fireNextTimeout();
    assert.equal(l.closed, true, 'the fake idle timer closes the link once every user is gone');
  } finally {
    hubBridge.registerOp('ping', { tier: 'none', run: async (args, callCtx) => ({ hubInstanceId: callCtx.hubInstanceId, at: callCtx.now }) });
    hubBridge._resetForTests();
    S.link._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The wire-traffic counter AT the REAL link boundary.
//
// lib/remote-machine-link.js has exactly ONE upstream send primitive (`_sendUpstream`) and ONE
// receive entry (`_onUpstreamFrame`), so counting in those two places sees every frame this lane
// carries — catalog, terminal, history and asset envelopes included — for every registered link
// (viewer and control alike). Both counts are the ACTUAL bytes on the wire: the send side measures
// the string it just handed the socket, the receive side the raw buffer the box delivered. The
// counter is the process-wide BOUNDED map, so a 65th peer folds into one overflow row rather than
// growing without bound.
// ---------------------------------------------------------------------------------------------
const peerWire = require('../../../lib/peer-wire-traffic');

S.test('the REAL viewer link counts the EXACT encoded bytes it submits AND receives, per registered link', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  peerWire.resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const viewer = S.fakeCtx('tab-1');
  assert.equal(S.link.interceptRelay(viewer.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  const socket = S.FakeBoxSocket.last();

  const helloFrame = { type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } };
  socket.frame(helloFrame);
  // The handshake's own upstream frames, recorded by the fake socket as the link sent them.
  assert.deepEqual(socket.sentTypes(), ['client-info', 'attach', 'keyframe-req', 'wake']);
  const handshakeSent = socket.sent.slice();

  const received = [
    { type: 'sessions', sessions: [{ id: 's1', status: 'running' }] },
    { type: 'sessions-delta', upserts: [{ id: 's1' }] },
    validV2.validV2Frame('s1'),
    { type: 'memda-history', id: 's1', rows: [1, 2] },
    { type: 'image-blob', id: 's1', bytes: 3 },
    { type: 'ping' },
  ];
  for (const frame of received) socket.frame(frame);

  const snapshot = peerWire.snapshot();
  assert.equal(snapshot.scope, 'this-process');
  assert.equal(snapshot.transportBytes, null, 'framed transport bytes are never invented here');
  const row = snapshot.peers.find((peer) => peer.peerId === S.BOX);
  assert.ok(row, `the real link registered ${S.BOX} as one counted peer`);
  assert.equal(snapshot.peers.length, 1, 'one link is one peer row, never one row per frame');

  const bytes = (frame) => Buffer.byteLength(JSON.stringify(frame), 'utf8');
  assert.equal(row.byDomain.health.received.jsonBytes, bytes(helloFrame) + bytes(received[5]),
    'the hello and the ping are each their exact raw buffer length');
  assert.equal(row.byDomain.health.received.kinds.checkpoint, 2);
  assert.equal(row.byDomain.catalog.received.jsonBytes, bytes(received[0]) + bytes(received[1]));
  assert.equal(row.byDomain.catalog.received.kinds.full, 1);
  assert.equal(row.byDomain.catalog.received.kinds.delta, 1);
  assert.equal(row.byDomain.terminal.received.jsonBytes, bytes(received[2]),
    'a frame-v2 is terminal content, not an unclassified control frame');
  assert.equal(row.byDomain.history.received.jsonBytes, bytes(received[3]));
  assert.equal(row.byDomain.assets.received.jsonBytes, bytes(received[4]));
  const receivedTotal = [helloFrame, ...received].reduce((sum, frame) => sum + bytes(frame), 0);
  assert.equal(
    Object.values(row.byDomain).reduce((sum, byDirection) => sum + byDirection.received.jsonBytes, 0),
    receivedTotal,
    'received bytes are the sum of the raw frames the box actually delivered',
  );

  // The send side, measured against the socket itself: the counter's sent total is the sum of the
  // exact encoded strings this link handed the socket — the handshake frames, plus any resync `list`
  // a delta gap legitimately asked for.
  const sentTotal = socket.sent.reduce((sum, frame) => sum + bytes(frame), 0);
  assert.equal(
    Object.values(row.byDomain).reduce((sum, byDirection) => sum + byDirection.sent.jsonBytes, 0),
    sentTotal,
    'every frame the socket was handed is counted exactly once, at its exact encoded length',
  );
  assert.equal(row.byDomain.control.sent.frames, socket.sent.length, 'this lane\'s upstream frames are control frames');
  assert.equal(row.jsonBytes, receivedTotal + sentTotal, 'the peer total is both directions');
  assert.ok(handshakeSent.length >= 3, 'the handshake itself crossed upstream');

  // Nothing but ids and numbers: no frame payload, no session id and no URL is retained.
  const rendered = JSON.stringify(snapshot);
  for (const secret of ['epoch-1', 'memda-history', 'image-blob', 'box-a', '127.0.0.1']) {
    assert.equal(rendered.includes(secret), false, `the counter never retains ${secret}`);
  }
  S.link._resetForTests();
});

S.test('the link counter is the REAL bounded map — a 65th peer folds into ONE overflow row instead of growing', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  peerWire.resetForTests();
  const machines = new Map();
  for (let index = 0; index < 65; index += 1) {
    machines.set(`box-${index}`, {
      instanceId: `box-${index}`, displayName: `Box ${index}`, url: S.BOX_URL, enabled: true, health: 'reachable',
    });
  }
  const h = S.makeDeps({ machineRow: (id) => machines.get(id) || null });

  for (let index = 0; index < 65; index += 1) {
    const link = S.link.openLink(`box-${index}`, h.deps);
    assert.ok(link, `box-${index} dials`);
    S.FakeBoxSocket.last().frame({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } });
  }

  const snapshot = peerWire.snapshot();
  assert.equal(snapshot.peers.length, 64, 'the map is bounded at 64 peers');
  assert.equal(snapshot.overflow.peers, 1, 'the 65th peer is folded into ONE overflow row, never dropped');
  assert.equal(snapshot.peers.length + snapshot.overflow.peers, 65, 'the totals are conserved');
  assert.ok(snapshot.overflow.jsonBytes > 0, 'and the evicted peer\'s bytes are conserved in that row');
  assert.equal(snapshot.peers.some((peer) => peer.peerId === 'box-0'), false, 'the OLDEST peer was the one evicted');
  assert.equal(snapshot.peers[0].peerId, 'box-1');
  S.link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// EVERY peer WebSocket dial is bounded. `preparePeerDial` sets `handshakeTimeout` (PEER_DIAL_HANDSHAKE_MS, 10 000) and
// `deps.peerDialHandshakeMs` (a positive number) overrides it for a test. BEFORE the change the same
// dial against a server that ACCEPTS and never answers the upgrade is still connecting at 3 s (the
// kernel's SYN retries had nothing to do with it — the box accepted the TCP connection and the HTTP
// upgrade simply never came back, so `ws` sat on an idle socket with no deadline). This case is a
// REAL `ws` dial to a REAL `net` server, so it uses real timers (the deadline lives inside `ws`).
// ---------------------------------------------------------------------------------------------

/** Poll `predicate` every 10 ms until it is true or `deadlineMs` elapses; returns whether it held. */
async function waitUntil(predicate, deadlineMs) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= end) return predicate();
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

S.test('peerDialHandshakeMs bounds a control link dialled at a server that never answers', async () => {
  const net = require('node:net');
  const { WebSocket: RealWebSocket } = require('ws');
  S.FakeBoxSocket.reset();
  S.link._resetForTests();

  // The accepted sockets are tracked so teardown can destroy them: `ws`'s own abort path does not
  // always reach the peer socket, and one lingering connection holds `server.close()` open forever.
  const accepted = new Set();
  const server = net.createServer((socket) => { /* accept, never write a byte of the upgrade */
    accepted.add(socket);
    socket.on('close', () => accepted.delete(socket));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  const seen = [];
  const armed = [];
  const h = S.makeDeps({
    WebSocket: RealWebSocket,
    // The link reports through `d.log.warn` AND the health module through `d.log.log` — both are captured.
    log: { log: (line) => seen.push(String(line)), warn: (line) => seen.push(String(line)) },
    // The link's OWN timers are recorded, never fired: a fired reconnect would dial a second socket and
    // keep the test spinning. The `ws` deadline under test is internal to `ws` and still runs for real.
    setTimeoutFn: (fn, ms) => { armed.push(ms); return 1; },
    clearTimeoutFn: () => {},
    machineRow: (id) => (id === S.BOX
      ? { instanceId: S.BOX, displayName: 'Black Hole', url, enabled: true, health: 'reachable' }
      : null),
    peerDialHandshakeMs: 300,
  });

  try {
    const t0 = Date.now();
    const link = S.link.openLink(S.BOX, h.deps);
    assert.ok(link, 'the link opens; the dial is bounded, not refused');

    const closed = await waitUntil(() => seen.some((line) => line.includes('[machine-link] close')), 1500);
    const elapsed = Date.now() - t0;
    assert.ok(closed, `the dial was abandoned and the link closed within 1500 ms (took ${elapsed} ms)`);
    assert.ok(elapsed >= 300, `the deadline was honoured, not short-circuited (${elapsed} ms)`);
    assert.ok(seen.some((line) => line.includes('code=1006')),
      `the close is an ordinary 1006 drop: ${JSON.stringify(seen)}`);
    assert.equal(armed.length, 1, 'exactly one reconnect is scheduled after the drop');
  } finally {
    S.link._resetForTests();
    for (const socket of accepted) { try { socket.destroy(); } catch { /* expected: already gone */ } }
    await new Promise((resolve) => { server.close(() => resolve()); });
  }
});
// ---------------------------------------------------------------------------------------------
// "after a restart, start from the route that last worked".
//
// The member in the observation is only reachable through its pool uplink; after a
// coordinator restart the hub has no live link yet, so its control link dialled the member's
// persisted DIRECT url — a route that never worked for that member — and burned the whole 10 s
// deadline. The store below remembers WHICH TRANSPORT the last ready link used
// (lib/machine-registry-reach.js `viewFields` sets it: 'reach' for a grant link, 'uplink' for a
// pool link, 'direct' with no live link), and the dial gate spends one bounded wait on the uplink
// instead. Every test owns a temp dir under os.tmpdir() and removes it; nothing here touches the
// wall clock, the network or the live data home.
// ---------------------------------------------------------------------------------------------

/** A store + a machine row whose `transport` is the overlay viewFields would have published. */
function transportHarness(dir, { at, now, transport = 'direct', url = 'https://100.64.0.1:3456', uplinkWaitMs = 200 } = {}) {
  const rowFor = (id) => (id === S.BOX || id === OTHER_BOX_ID || id === UNTRACKED_BOX_ID
    ? { instanceId: id, displayName: 'Box Alpha', url, transport, enabled: true, health: 'reachable' }
    : null);
  const h = S.makeDeps({ machineRow: rowFor, now: () => now, uplinkWaitMs });
  h.store = lastGood.createLastGoodStore({ dataDir: dir, now: () => now });
  h.deps.lastGoodStore = h.store;
  return h;
}

// The persisted bytes, read WITHOUT `fs.readFileSync` (this reader owns exactly two product-source
// read sites — see tests/remote-machine-link.test/init/03.js), so the store's on-disk shape can be
// pinned from the test as well as through a store instance.
const readStoreJson = async (file) => JSON.parse(await fs.promises.readFile(file, 'utf8'));

S.test('the last-good store round-trips across instances, survives a corrupt file, writes atomically and rate-limits itself', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-last-good-'));
  try {
    const file = lastGood.storeFile(dir);
    assert.equal(file, path.join(dir, 'machine-links', 'last-good.json'), 'the store lives under <dataDir>/machine-links');

    const warnings = [];
    let t = 1_000_000;
    const a = lastGood.createLastGoodStore({ dataDir: dir, now: () => t, log: { warn: (m) => warnings.push(String(m)) } });
    assert.equal(a.get('box-a'), null, 'no record yet');
    assert.equal(warnings.length, 1, 'the absent store is REPORTed once, never thrown');

    a.record('box-a', { transport: 'uplink', url: 'http://127.0.0.1:45555' });
    // tmp+rename: the directory holds the finished file and nothing else — no half-written remnant.
    assert.deepEqual(fs.readdirSync(path.join(dir, 'machine-links')), ['last-good.json'], 'the atomic write left no tmp file behind');
    assert.deepEqual(await readStoreJson(file), {
      v: 1, machines: { 'box-a': { transport: 'uplink', url: 'http://127.0.0.1:45555', at: 1_000_000 } },
    }, 'the persisted shape is the one the next process reads');

    // A NEW store instance on the SAME dir sees the same record (the restart case).
    const b = lastGood.createLastGoodStore({ dataDir: dir, now: () => t });
    assert.deepEqual(b.get('box-a'), { transport: 'uplink', url: 'http://127.0.0.1:45555', at: 1_000_000 }, 'record/get round-trips across instances');

    // Same transport + url inside 10 min: no write at all.
    t += 9 * 60 * 1000;
    a.record('box-a', { transport: 'uplink', url: 'http://127.0.0.1:45555' });
    assert.equal((await readStoreJson(file)).machines['box-a'].at, 1_000_000, 'an unchanged route is not re-stamped inside 10 min');
    // Past the window it is re-stamped.
    t += 2 * 60 * 1000;
    a.record('box-a', { transport: 'uplink', url: 'http://127.0.0.1:45555' });
    assert.equal((await readStoreJson(file)).machines['box-a'].at, 1_000_000 + 11 * 60 * 1000, 'an 11 min old stamp is refreshed');
    // A CHANGED transport writes at once, and an unknown one is refused outright.
    t += 1;
    a.record('box-a', { transport: 'direct', url: 'https://100.64.0.1:3456' });
    const moved = (await readStoreJson(file)).machines['box-a'];
    assert.equal(moved.transport, 'direct', 'a moved transport writes immediately');
    assert.equal(moved.at, t, 'stamped with this store clock');
    a.record('box-a', { transport: 'sideways', url: 'https://x' });
    assert.equal((await readStoreJson(file)).machines['box-a'].transport, 'direct', 'an unknown transport is refused');
    // `forget` drops the row and persists the drop — the NEXT instance is the proof.
    a.forget('box-a');
    assert.equal(lastGood.createLastGoodStore({ dataDir: dir }).get('box-a'), null, 'forget drops the record');
    assert.deepEqual((await readStoreJson(file)).machines, {}, 'and persists the drop');

    // A corrupt file reads as "no record" and never throws.
    fs.writeFileSync(file, '{ this is not json');
    const corrupt = [];
    const c = lastGood.createLastGoodStore({ dataDir: dir, log: { warn: (m) => corrupt.push(String(m)) } });
    assert.equal(c.get('box-a'), null, 'a corrupt store reads as no record');
    assert.equal(corrupt.length, 1, 'and is REPORTed once');
    c.record('box-a', { transport: 'uplink', url: 'http://127.0.0.1:45555' });
    assert.equal((await readStoreJson(file)).machines['box-a'].transport, 'uplink', 'a corrupt store recovers on the next write');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('a link that becomes ready while the view is overlaid records uplink; over a direct url it records direct', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-last-good-'));
  try {
    // (1) The machine's view row is overlaid by a live pool link: viewFields publishes the loopback
    // egress url and transport 'uplink'.
    S.FakeBoxSocket.reset();
    S.link._resetForTests();
    const h = transportHarness(dir, { now: 5_000, transport: 'uplink', url: 'http://127.0.0.1:45555' });
    h.store.forget(S.BOX); // start from an empty store, whatever the temp dir held
    const over = S.link.openLink(S.BOX, h.deps);
    assert.ok(over, 'the control link opens');
    assert.equal(S.FakeBoxSocket.last().url, 'ws://127.0.0.1:45555/ws', 'it dials the overlaid egress address');
    S.FakeBoxSocket.last().hello();
    assert.deepEqual(h.store.get(S.BOX), { transport: 'uplink', url: 'http://127.0.0.1:45555', at: 5_000 },
      'ready over the overlay records transport uplink + the url it reached');

    // A GRANT reach link ('reach') is the same overlay for this purpose: the route that worked was
    // the reach leg, not a direct dial.
    S.link._resetForTests();
    const grant = transportHarness(dir, { now: 6_000, transport: 'reach', url: 'http://127.0.0.1:45556' });
    grant.store.forget(S.BOX);
    S.link.openLink(S.BOX, grant.deps);
    S.FakeBoxSocket.last().hello();
    assert.deepEqual(grant.store.get(S.BOX), { transport: 'uplink', url: 'http://127.0.0.1:45556', at: 6_000 },
      "viewFields' 'reach' is an overlay too: the route that worked was the reach leg");

    // (2) No live link: the row's own url, transport 'direct'.
    S.link._resetForTests();
    const direct = transportHarness(dir, { now: 7_000, transport: 'direct', url: 'https://100.64.0.1:3456' });
    direct.store.forget(S.BOX);
    S.link.openLink(S.BOX, direct.deps);
    assert.equal(S.FakeBoxSocket.last().url, 'wss://100.64.0.1:3456/ws', 'no overlay: it dials the row url as before');
    S.FakeBoxSocket.last().hello();
    assert.deepEqual(direct.store.get(S.BOX), { transport: 'direct', url: 'https://100.64.0.1:3456', at: 7_000 },
      'ready over a direct url records transport direct');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('a 1 h old uplink record with no live link constructs NO socket and waits; a moved view url then dials the egress immediately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-last-good-'));
  try {
    // A previous process recorded the uplink as the route that worked, one hour ago.
    const seed = lastGood.createLastGoodStore({ dataDir: dir, now: () => 1_000_000 });
    seed.record(S.BOX, { transport: 'uplink', url: 'http://127.0.0.1:45555' });

    // "Fresh process": new module state + a NEW store instance on the SAME data dir.
    S.FakeBoxSocket.reset();
    S.link._resetForTests();
    const seen = [];
    const h = transportHarness(dir, { now: 1_000_000 + 60 * 60 * 1000, transport: 'direct', url: 'https://100.64.0.1:3456' });
    h.deps.log.warn = (line) => seen.push(String(line));

    const l = S.link.openLink(S.BOX, h.deps);
    assert.ok(l, 'the control link exists');
    assert.equal(S.FakeBoxSocket.instances.length, 0, 'NO socket is constructed for a known-dead direct route');
    assert.equal(l.state, 'awaiting_uplink', 'the link is waiting for its uplink');
    assert.equal(l.dialing, false, 'nothing is in flight');
    assert.equal(l.url, 'https://100.64.0.1:3456', 'the persisted direct url is still the address it would dial');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [200], 'exactly one unref-able wait timer, at the injected bound');
    assert.equal(seen.filter((line) => line.includes(`link ${S.BOX}: waiting up to 60 s for its uplink (last good route)`)).length, 1,
      'one line names the wait: ' + JSON.stringify(seen));

    // The member's uplink re-attaches: the loopback egress becomes the machine's view url.
    h.deps.machineRow = (id) => (id === S.BOX
      ? { instanceId: S.BOX, displayName: 'Box Alpha', url: 'http://127.0.0.1:45556', transport: 'uplink', enabled: true, health: 'reachable' }
      : null);
    assert.equal(S.link.retargetMachine(S.BOX, h.deps), 1, 'the waiting link stopped waiting and dialled');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'its wait timer was cleared');
    assert.equal(S.FakeBoxSocket.instances.length, 1, 'exactly one socket, constructed only now');
    assert.equal(S.FakeBoxSocket.last().url, 'ws://127.0.0.1:45556/ws', 'and it targets the live egress url');
    assert.equal(l.dialing, true, 'the dial is in flight');
    S.link._resetForTests();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('a route event that leaves the view url alone never re-aims a waiting link at the direct url', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-last-good-'));
  try {
    const seed = lastGood.createLastGoodStore({ dataDir: dir, now: () => 1_000_000 });
    seed.record(S.BOX, { transport: 'uplink', url: 'http://127.0.0.1:45555' });
    S.FakeBoxSocket.reset();
    S.link._resetForTests();
    const h = transportHarness(dir, { now: 1_000_000 + 60 * 60 * 1000, transport: 'direct', url: 'https://100.64.0.1:3456' });
    const l = S.link.openLink(S.BOX, h.deps);
    assert.equal(l.state, 'awaiting_uplink', 'the link waits');

    // `live:false` — the uplink went AWAY. The view url is still the direct one: nothing to re-aim.
    assert.equal(S.link.retargetMachine(S.BOX, h.deps), 0, 'a route event with an unchanged view url re-aims nothing');
    assert.equal(l.state, 'awaiting_uplink', 'the link keeps waiting');
    assert.equal(S.FakeBoxSocket.instances.length, 0, 'and no socket was constructed');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [200], 'its own timer is still armed');
    S.link._resetForTests();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('with no route change, the injected wait expiring dials the persisted direct url — exactly once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-last-good-'));
  try {
    const seed = lastGood.createLastGoodStore({ dataDir: dir, now: () => 1_000_000 });
    seed.record(S.BOX, { transport: 'uplink', url: 'http://127.0.0.1:45555' });
    S.FakeBoxSocket.reset();
    S.link._resetForTests();
    const h = transportHarness(dir, { now: 1_000_000 + 60 * 60 * 1000, transport: 'direct', url: 'https://100.64.0.1:3456' });
    const l = S.link.openLink(S.BOX, h.deps);
    assert.equal(S.FakeBoxSocket.instances.length, 0, 'still no socket');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [200], 'the wait is the only pending timer (no real sleep: it is the injected seam)');

    assert.equal(h.timers.fireNextTimeout(), true, 'the wait expires');
    assert.equal(S.FakeBoxSocket.instances.length, 1, 'exactly one dial, and only when the wait ended');
    assert.equal(S.FakeBoxSocket.last().url, 'wss://100.64.0.1:3456/ws', 'at the persisted direct url (bounded)');
    assert.equal(l.uplinkWaitDone, true, 'the wait latches: the dial does not re-arm');
    assert.equal(l.uplinkWaitTimer, null, 'and the handle is dropped');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'nothing is left pending');
    S.link._resetForTests();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

S.test('a record older than 24 h, a direct record, or no record at all dials immediately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-last-good-'));
  try {
    const seed = lastGood.createLastGoodStore({ dataDir: dir, now: () => 1_000_000 });
    seed.record(S.BOX, { transport: 'uplink', url: 'http://127.0.0.1:45555' }); // 24 h + 1 ms old below
    seed.record(OTHER_BOX_ID, { transport: 'direct', url: 'https://100.64.0.1:3456' });
    S.FakeBoxSocket.reset();
    S.link._resetForTests();
    const h = transportHarness(dir, { now: 1_000_000 + 24 * 60 * 60 * 1000 + 1, transport: 'direct', url: 'https://100.64.0.1:3456' });

    const stale = S.link.openLink(S.BOX, h.deps);
    assert.equal(S.FakeBoxSocket.instances.length, 1, 'an uplink record older than 24 h dials immediately (today\'s behaviour)');
    assert.equal(stale.state, 'idle', 'and the link is not left waiting');
    const direct = S.link.openLink(OTHER_BOX_ID, h.deps);
    assert.equal(S.FakeBoxSocket.instances.length, 2, "a 'direct' record dials immediately");
    assert.equal(direct.state, 'idle');
    const none = S.link.openLink(UNTRACKED_BOX_ID, h.deps);
    assert.equal(S.FakeBoxSocket.instances.length, 3, 'a machine with no record dials immediately');
    assert.equal(none.state, 'idle');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'no wait was armed for any of them');
    assert.deepEqual(S.FakeBoxSocket.instances.map((s) => s.url), [
      'wss://100.64.0.1:3456/ws', 'wss://100.64.0.1:3456/ws', 'wss://100.64.0.1:3456/ws',
    ], 'all three dialled the persisted direct url');
    S.link._resetForTests();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The chip's silent clock starts when the link LEFT open and later failed dials keep that start — every lost
// socket used to push `silentForMs: 0`, so the chip read "not responding · 0s" forever. The same
// `link.silentSince` is the "no dial success since silent" fact the fail-fast reads
// (lib/relay-link-state.js machineLinkDown).
// ---------------------------------------------------------------------------------------------
const relayLinkState = require('../../../lib/relay-link-state');

/** A viewer on a READY link with an injected clock; returns the link-state frames that viewer receives. */
function viewedLinkFixture(clock) {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  relayLinkState.resetForTests();
  const h = S.makeDeps({ now: () => clock.now });
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const viewer = S.fakeCtx('silent-viewer');
  assert.equal(S.link.interceptRelay(viewer.ctx, { type: 'attach', id: 's1' }, h.deps), true);
  S.FakeBoxSocket.last().hello();
  const link = S.link.linkFor(S.BOX, viewer.ctx);
  assert.ok(link && link.ready, 'fixture: the viewer link is open');
  const stateFrames = () => viewer.frames.filter((f) => f.type === 'relay-link-state');
  return { h, link, stateFrames };
}

S.test('three failed dials over 75 s push silentForMs 0, 25 000, 50 000 — never back to 0 until a hello', () => {
  const clock = { now: 100_000 };
  const { h, link, stateFrames } = viewedLinkFixture(clock);
  const silentMs = () => stateFrames().filter((f) => f.state === 'silent').map((f) => f.silentForMs);

  S.FakeBoxSocket.last().emit('close', 1006, ''); // the open link is lost: the clock starts here
  assert.equal(link.silentSince, 100_000, 'silentSince is stamped on the OPEN -> not-OPEN edge');
  for (const at of [125_000, 150_000]) {
    clock.now = at;
    assert.equal(h.timers.fireNextTimeout(), true, 'the reconnect timer dials again');
    S.FakeBoxSocket.last().emit('close', 1006, ''); // that dial failed too
  }
  assert.deepEqual(silentMs(), [0, 25_000, 50_000], 'each failed dial carries the time since the link LEFT open');
  assert.equal(link.silentSince, 100_000, 'a failed dial never moves the start');
  const down = relayLinkState.machineLinkDown(S.link.listLinks(), S.BOX, 150_000);
  assert.equal(down && down.silentForMs, 50_000, 'the link is KNOWN dead — silent with no dial success since');
  assert.ok(down.rtoMs >= 1, 'with the estimator RTO the caller turns into Retry-After');

  // A successful dial ends the run: the next loss restarts the clock at 0.
  clock.now = 160_000;
  h.timers.fireNextTimeout();
  S.FakeBoxSocket.last().hello();
  assert.equal(link.silentSince, 0, 'the hello clears silentSince');
  assert.equal(relayLinkState.machineLinkDown(S.link.listLinks(), S.BOX, 160_000), null, 'an open link is not known dead');
  clock.now = 170_000;
  S.FakeBoxSocket.last().emit('close', 1006, '');
  assert.equal(silentMs().at(-1), 0, 'a NEW silent run starts at 0');
  assert.equal(link.silentSince, 170_000);
  S.link._resetForTests();
});

S.test('a planned 1012 CTM-restart close is still not reported and does not start the silent clock', () => {
  const clock = { now: 200_000 };
  const { h, link, stateFrames } = viewedLinkFixture(clock);
  const before = stateFrames().length;
  S.FakeBoxSocket.last().emit('close', 1012, 'CTM restart');
  assert.equal(stateFrames().length, before, 'no relay-link-state frame for a planned restart');
  assert.equal(link.silentSince, 0, 'the planned restart is not the start of a silent run');
  assert.equal(relayLinkState.machineLinkDown(S.link.listLinks(), S.BOX, 200_000), null, 'nor is the link known dead');
  // The box is still restarting when the next dial fails: THAT is the first silence, at 0.
  clock.now = 205_000;
  h.timers.fireNextTimeout();
  S.FakeBoxSocket.last().emit('close', 1006, '');
  const silent = stateFrames().filter((f) => f.state === 'silent');
  assert.equal(silent.length, 1);
  assert.equal(silent[0].silentForMs, 0);
  assert.equal(link.silentSince, 205_000);
  S.link._resetForTests();
});

S.test('an abandoned socket (forced reconnect) starts the clock, so the failed redial reports the time since', () => {
  const clock = { now: 300_000 };
  const { h, link, stateFrames } = viewedLinkFixture(clock);
  for (let i = 0; i < 3; i += 1) h.timers.tickIntervals(); // two missed pings -> forced reconnect on the third tick
  assert.equal(link.ready, false, 'fixture: the heartbeat abandoned the socket');
  assert.equal(link.silentSince, 300_000, 'the link left open when its socket was abandoned');
  clock.now = 320_000;
  h.timers.fireNextTimeout();
  S.FakeBoxSocket.last().emit('close', 1006, '');
  assert.equal(stateFrames().filter((f) => f.state === 'silent').at(-1).silentForMs, 20_000);
  S.link._resetForTests();
});
