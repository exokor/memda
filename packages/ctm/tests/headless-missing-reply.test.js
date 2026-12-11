'use strict';

// Guard for a live incident: a headless request that is ACCEPTED but never answered
// makes every bounded caller time out. `server.js _getHeadlessViewportRead` waits 900 ms; the pool
// process dropped `getViewportText` whenever it had no per-session state, so the resume ladder
// recorded `resume-viewport-unreadable {reason:"timeout"}` (97 times across 6 sessions live),
// re-armed forever, classified nothing, and every resume waited out the 600 s HARD_CEILING while
// the agent had already painted at 497 ms.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { headlessMissingReplies } = require('../lib/headless-missing-reply');
const { readCtmSource } = require('./helpers/ctm-server-source');

// Every product source below is read through the A4 readers (packages/ctm/bin/ctm-server-source.js):
// a file the codemod split into `// @a4-section` parts reads back as its joined logical text, an unsplit
// file reads as itself, so the assertions see the same code in either layout.
const CTM_DIR = path.join(__dirname, '..');
const { manifestFor, repoRoot } = require('../../../tools/logical-source');
const { readLogicalSource } = require('./helpers/source-slice');
const readSource = (rel) => {
  const file = path.join(CTM_DIR, rel);
  const root = repoRoot();
  const entry = path.relative(root, file).split(path.sep).join('/');
  return manifestFor(entry, { root }) ? readLogicalSource(file) : readCtmSource(file);
};

test('getViewportText is answered with a missing viewport-text carrying the requestId', () => {
  const out = headlessMissingReplies({ type: 'getViewportText', sessionId: 's1', requestId: 'r1' });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'viewport-text');
  assert.equal(out[0].requestId, 'r1', 'the caller matches replies by requestId — it must survive');
  assert.equal(out[0].missing, true);
  assert.equal(out[0].rows, 0);
  assert.equal(out[0].cols, 0);
});

test('getScreen is answered with a missing screen carrying the requestId', () => {
  const out = headlessMissingReplies({ type: 'getScreen', sessionId: 's1', requestId: 'r1' });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'screen', 'the reader matches on type === "screen"');
  assert.equal(out[0].requestId, 'r1', 'the caller matches replies by requestId — it must survive');
  assert.equal(out[0].screen, null, 'no mirror is a null screen, not a missing field');
  assert.equal(out[0].missing, true);
});

test('every request type carrying a requestId gets exactly one reply of a distinct type', () => {
  const types = ['serialize', 'getViewportText', 'getText', 'getRows', 'getScreen', 'fingerprint',
    'mirror-status', 'painted-read', 'composer-probe'];
  for (const type of types) {
    const out = headlessMissingReplies({ type, sessionId: 's', requestId: 'rid' });
    assert.equal(out.length, 1, `${type} must be answered`);
    assert.equal(out[0].requestId, 'rid', `${type} reply must keep the requestId`);
    assert.notEqual(out[0].type, type, `${type} must be answered with its RESULT type, not itself`);
  }
});

test('an unknown request with a requestId is still answered — silence is never reachable', () => {
  const out = headlessMissingReplies({ type: 'some-future-op', sessionId: 's', requestId: 'r' });
  assert.equal(out.length, 1);
  assert.equal(out[0].requestId, 'r');
  assert.equal(out[0].missing, true);
  assert.equal(out[0].unsupported, true);
});

test('a fire-and-forget message with no requestId is not answered', () => {
  assert.deepEqual(headlessMissingReplies({ type: 'feed', sessionId: 's', data: 'x' }), []);
});

test('keyframe-req always reports the hosted-missing route and explicit rejection', () => {
  const replies = headlessMissingReplies({
    type: 'keyframe-req', sessionId: 's', clientId: 'c', socketGeneration: 4, requestToken: 'tok',
  });
  assert.deepEqual(replies.map((m) => m.type), ['keyframe-route-status', 'keyframe-request-status']);
  assert.equal(replies[0].route, 'hosted-missing');
  assert.equal(replies[1].disposition, 'rejected');
  assert.equal(replies[1].reason, 'host-missing');
  assert.equal(replies[1].requestToken, 'tok');
});

test('the pool process answers a stateless headless request instead of returning silently', () => {
  const src = readSource(path.join('workers', 'session-host-pool-process.js'));
  const fn = src.slice(src.indexOf('function handleHeadlessMessage'));
  const body = fn.slice(0, fn.indexOf('\nasync function '));
  assert.ok(
    body.includes('headlessMissingReplies'),
    'the no-state branch must answer via lib/headless-missing-reply.js — a dropped request is '
    + 'indistinguishable from a hung host and cost 600s per resume live',
  );
});

test('the router and the pool answer from the SAME table so they cannot drift', () => {
  const router = readSource(path.join('lib', 'session-host-manager.js'));
  assert.ok(
    router.includes('headlessMissingReplies'),
    '_emitHostedRouteMissing must delegate to the shared table, not keep a second copy',
  );
});

// ---- GET /api/session/:id/painted-rows: the host op is answered even with no mirror,
// and the route maps the host's answer to 200 / 400 / 404 / 503. The route runs against a stubbed host here (a real
// alternate-screen session in the server fixture is too heavy); 400 and 404 are ALSO proved against a real server in
// tests-integration/scrollback-archive-http.test.js.
const { EventEmitter } = require('node:events');
const { createPaintedRowsReader, servePaintedRows, PAINTED_ROWS_MAX } = require('../lib/api/painted-rows');

const SESSION = '0123abcd-0123-4abc-8abc-0123456789ab';
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

test('painted-read with no mirror is answered known:false with zero state, so the route can answer 404', () => {
  const [reply] = headlessMissingReplies({ type: 'painted-read', sessionId: 's', requestId: 'r', epoch: 1, from: 0, count: 5 });
  assert.deepEqual(reply, { type: 'painted-read-result', sessionId: 's', requestId: 'r', known: false, epoch: 0, top: 0, pinned: 0, floor: 0, revision: 0, revisedFrom: null, breaks: [], from: 0, rows: [], paintedAfter: null });
});

// A stand-in for the headless router: `answer(message)` returns the reply fields (or undefined for silence).
function fakeHost(answer) {
  const host = new EventEmitter();
  host.posted = [];
  host.postMessage = (message) => {
    host.posted.push(message);
    const fields = answer(message);
    if (fields) setImmediate(() => host.emit('message', { type: 'painted-read-result', sessionId: message.sessionId, requestId: message.requestId, ...fields }));
    return true;
  };
  return host;
}

async function callRoute(host, query, { id = SESSION, timeoutMs = 40 } = {}) {
  const seen = {};
  const res = { writeHead: (status, headers) => { seen.status = status; seen.headers = headers; }, end: (body) => { seen.body = JSON.parse(body); } };
  const url = new URL(`http://x/api/session/${id}/painted-rows?${query}`);
  await servePaintedRows(res, url, id, { read: createPaintedRowsReader({ headlessWorker: host, timeoutMs }), sessionIdRe: SESSION_ID_RE });
  return seen;
}

test('painted-rows route: 200 with the host state and rows, no-store, count clamped to 500 on the way to the host', async () => {
  const host = fakeHost(() => ({ known: true, epoch: 2, top: 90, pinned: 1, floor: 10, revision: 3, revisedFrom: 15, breaks: [{ at: 40, reason: 'cols' }], from: 20, rows: ['a', 'b'], paintedAfter: null }));
  const r = await callRoute(host, 'epoch=2&from=20&count=9999');
  assert.equal(r.status, 200);
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.deepEqual(r.body, { ok: true, epoch: 2, top: 90, pinned: 1, floor: 10, revision: 3, revisedFrom: 15, breaks: [{ at: 40, reason: 'cols' }], from: 20, rows: ['a', 'b'] });
  assert.equal(host.posted.length, 1);
  assert.deepEqual({ ...host.posted[0], requestId: '' }, { type: 'painted-read', sessionId: SESSION, requestId: '', epoch: 2, from: 20, count: PAINTED_ROWS_MAX });
  assert.equal(host.listenerCount('message'), 0, 'the reply listener is removed');
});

test('painted-rows route: another epoch is answered by the host with the current state and no rows, still 200', async () => {
  const host = fakeHost(() => ({ known: true, epoch: 3, top: 50, pinned: 0, floor: 0, revision: 0, revisedFrom: null, breaks: [], from: 50, rows: [], paintedAfter: null }));
  const r = await callRoute(host, 'epoch=2&from=0&count=10');
  assert.deepEqual([r.status, r.body.epoch, r.body.from, r.body.rows], [200, 3, 50, []]);
});

test('painted-rows route: 400 for a bad session id or an epoch / from / count that is not a plain integer (from may be negative), without asking the host', async () => {
  const host = fakeHost(() => ({ known: true, epoch: 1, top: 0, pinned: 0, floor: 0, revision: 0, breaks: [], from: 0, rows: [] }));
  for (const query of ['from=0&count=5', 'epoch=1&count=5', 'epoch=1&from=0', 'epoch=x&from=0&count=5', 'epoch=-1&from=0&count=5', 'epoch=1&from=1.5&count=5', 'epoch=1&from=--1&count=5', 'epoch=1&from=0&count=', 'epoch=1&from=0&count=0x10', 'epoch=1&from=0&count=0']) {
    const r = await callRoute(host, query);
    assert.deepEqual([query, r.status, r.body], [query, 400, { ok: false, reason: 'bad-request' }]);
  }
  const badId = await callRoute(host, 'epoch=1&from=0&count=5', { id: 'not-a-session' });
  assert.deepEqual([badId.status, badId.body], [400, { ok: false, reason: 'bad-request' }]);
  const badEscape = await callRoute(host, 'epoch=1&from=0&count=5', { id: '%E0%A4%A' });
  assert.equal(badEscape.status, 400);
  assert.equal(host.posted.length, 0);
});

test('painted-rows route: 404 no-session when the host reports known:false (the missing-reply shape included)', async () => {
  const host = fakeHost((message) => headlessMissingReplies(message)[0]);
  const r = await callRoute(host, 'epoch=1&from=0&count=5');
  assert.deepEqual([r.status, r.body, r.headers['Cache-Control']], [404, { ok: false, reason: 'no-session' }, 'no-store']);
});

test('painted-rows route: 503 host-unavailable when the host does not answer in time or cannot be reached', async () => {
  const silent = fakeHost(() => undefined);
  const timedOut = await callRoute(silent, 'epoch=1&from=0&count=5');
  assert.deepEqual([timedOut.status, timedOut.body, timedOut.headers['Cache-Control']], [503, { ok: false, reason: 'host-unavailable' }, 'no-store']);
  assert.equal(silent.listenerCount('message'), 0, 'the listener is removed on timeout');
  const broken = fakeHost(() => undefined);
  broken.postMessage = () => { throw new Error('channel closed'); };
  const unreachable = await callRoute(broken, 'epoch=1&from=0&count=5');
  assert.deepEqual([unreachable.status, unreachable.body], [503, { ok: false, reason: 'host-unavailable' }]);
  assert.equal(broken.listenerCount('message'), 0);
});

test('painted-rows route: a reply for another request or session is ignored, and the route is registered next to history-window', () => {
  const host = fakeHost((message) => { setImmediate(() => host.emit('message', { type: 'painted-read-result', sessionId: message.sessionId, requestId: 'someone-else', known: true, epoch: 9, top: 9, pinned: 0, floor: 0, from: 0, rows: [] })); return { known: true, epoch: 1, top: 2, pinned: 0, floor: 0, revision: 0, breaks: [], from: 0, rows: ['x', 'y'] }; });
  return callRoute(host, 'epoch=1&from=0&count=2').then((r) => {
    assert.deepEqual([r.status, r.body.epoch, r.body.rows], [200, 1, ['x', 'y']]);
    const routes = readSource(path.join('lib', 'api', 'sessions.js'));
    assert.ok(routes.indexOf('painted-rows$/') > routes.indexOf('history-window$/'), 'registered after history-window');
    // A mirror id forwards to the box first.
    assert.match(routes, /remoteSessionForward\.serveMirrorOrLocal\(req, res, url, params\['1'\], _deps\.apiSessionPaintedRows\)/);
  });
});

// ---- Parity meta-test ----
//
// Every accepted requestId op is answered with its OWN reply type. This test reads the one
// authority for "which reply type does op X post?" and then asserts that the shared missing-reply
// table would answer each of those ops with one of the types that op actually posts. That is the
// drift guard: a new requestId op (or a renamed reply type) without a matching entry in
// lib/headless-missing-reply.js fails here, and a posted reply type that is hidden in a variable
// fails loudly ("unresolved reply type for case X") instead of being skipped.
//
// The authority has TWO spellings, and both are read (the test fails only when neither is present):
//   * `switch (msg.type)` inside `async function handleMessage`, whose `case 'op':` bodies post the
//     replies; and
//   * `const HANDLERS = new Map([['op', handlerFn], ...])` beside it, where the function each entry
//     names posts that op's replies (the table-dispatch refactor the open-source tree landed).
//
// ALLOW-LIST -- cases PROVED (by reading the code) to never reach the missing-reply path. Extending
// this list requires that same proof; it is not an exemption for a mismatch that is inconvenient.
//   * getTextFull -- its normal case (lib/headless-term-service.js) answers 'textFull',
//     but nothing in this repo ever POSTS a 'getTextFull' request: `grep -rn getTextFull` finds only
//     that case, the op's doc comment (lib/headless-term-service.js:26) and the op-name table
//     (lib/host-self-truth-watchdog.js:33). A request that is never sent can never be dropped, so no
//     missing reply is reachable for it.
const ALLOWED_UNREACHABLE_CASES = new Map([
  ['getTextFull', 'no producer posts a getTextFull request anywhere in the repo -- see the comment above'],
]);

const TERM_SERVICE_SOURCE = readSource(path.join('lib', 'headless-term-service.js'));

function walkAst(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) { for (const child of value) walkAst(child, visit); }
    else if (value && typeof value.type === 'string') walkAst(value, visit);
  }
}

function parseTermServiceSource(source = TERM_SERVICE_SOURCE) {
  let acorn;
  try { acorn = require('acorn'); } catch (error) {
    throw new Error(`the parity meta-test needs acorn (a CTM dependency): ${error && error.message}`);
  }
  return acorn.parse(source, { ecmaVersion: 2022, sourceType: 'script', locations: true });
}

// The ONE `switch (msg.type)` inside `async function handleMessage` (the switch spelling).
function findHandleMessageSwitch(ast) {
  let found = null;
  walkAst(ast, (node) => {
    if (found || node.type !== 'FunctionDeclaration' || node.async !== true
        || !node.id || node.id.name !== 'handleMessage' || !node.body) return;
    walkAst(node.body, (inner) => {
      if (found || inner.type !== 'SwitchStatement') return;
      const discriminant = inner.discriminant;
      if (discriminant && discriminant.type === 'MemberExpression' && discriminant.computed !== true
          && discriminant.object && discriminant.object.type === 'Identifier' && discriminant.object.name === 'msg'
          && discriminant.property && discriminant.property.name === 'type') found = inner;
    });
  });
  return found;
}

// `const HANDLERS = new Map([ ['op', handlerFn], ... ])` -- the table spelling of the same authority.
function findHandlersTable(ast) {
  let found = null;
  walkAst(ast, (node) => {
    if (found || node.type !== 'VariableDeclarator' || !node.id || node.id.type !== 'Identifier'
        || node.id.name !== 'HANDLERS') return;
    const init = node.init;
    if (!init || init.type !== 'NewExpression' || !init.callee
        || init.callee.type !== 'Identifier' || init.callee.name !== 'Map') return;
    found = node;
  });
  return found;
}

function findFunctionDeclaration(ast, name) {
  let found = null;
  walkAst(ast, (node) => {
    if (found || node.type !== 'FunctionDeclaration' || !node.id || node.id.name !== name) return;
    found = node;
  });
  return found;
}

// Reply types a case body posts: an object literal handed to postMessage()/postTransport() that
// carries BOTH a string-literal `type` and a `requestId` (i.e. a real request/response reply).
function postedReplyTypes(statements, caseLabel) {
  const posts = [];
  for (const statement of statements) {
    walkAst(statement, (node) => {
      if (node.type !== 'CallExpression' || !node.callee || node.callee.type !== 'Identifier') return;
      if (node.callee.name !== 'postMessage' && node.callee.name !== 'postTransport') return;
      const argument = node.arguments[0];
      if (!argument || argument.type !== 'ObjectExpression') return;
      let typeNode = null;
      let carriesRequestId = false;
      for (const property of argument.properties) {
        if (property.type !== 'Property' || property.computed === true || property.kind === 'get' || property.kind === 'set') continue;
        const key = property.key.type === 'Identifier' ? property.key.name
          : (property.key.type === 'Literal' ? String(property.key.value) : null);
        if (key === 'type') typeNode = property.value;
        if (key === 'requestId') carriesRequestId = true;
      }
      if (!carriesRequestId) return; // a fire-and-forget post (no requestId) promises no reply
      if (!typeNode || typeNode.type !== 'Literal' || typeof typeNode.value !== 'string') {
        throw new Error(`unresolved reply type for case ${caseLabel}: the ${node.callee.name}() at lib/headless-term-service.js:${node.loc.start.line} carries a requestId but its \`type\` is ${typeNode ? typeNode.type : 'missing'} -- make it a string literal so the parity table can be checked`);
      }
      posts.push({ type: typeNode.value, line: node.loc.start.line });
    });
  }
  return posts;
}

// One { label, posts } row per requestId op in the switch. `case 'serialize': case 'serialize-bootstrap': { ... }`
// -- an empty consequent is a label that shares the NEXT case's body, so its reply types are that body's.
function switchRows(switchStatement) {
  const rows = [];
  let fallThrough = [];
  for (const switchCase of switchStatement.cases) {
    if (!switchCase.test) { fallThrough = []; continue; } // the default clause posts no reply
    assert.equal(switchCase.test.type, 'Literal', `case label at lib/headless-term-service.js:${switchCase.loc.start.line} must be a string literal`);
    const label = String(switchCase.test.value);
    if (!switchCase.consequent.length) { fallThrough.push(label); continue; }
    const labels = [...fallThrough, label];
    fallThrough = [];
    const posts = postedReplyTypes(switchCase.consequent, labels.join(`'/'`));
    if (!posts.length) continue; // no requestId-carrying reply in this body at all
    for (const caseLabel of labels) rows.push({ label: caseLabel, posts });
  }
  return rows;
}

// One { label, posts } row per table entry: the op and what the handler function it names posts. An
// entry the parser cannot read exactly is an error, never a silently skipped op.
function handlerTableRows(ast, declaration) {
  const entries = declaration.init.arguments[0];
  if (!entries || entries.type !== 'ArrayExpression') {
    throw new Error('HANDLERS must be initialised with a `new Map([ ... ])` array literal so the parity table can be read');
  }
  const rows = [];
  for (const element of entries.elements) {
    const line = element && element.loc ? element.loc.start.line : declaration.loc.start.line;
    if (!element || element.type !== 'ArrayExpression' || element.elements.length !== 2) {
      throw new Error(`the HANDLERS entry at lib/headless-term-service.js:${line} is not an ['op', handler] pair -- the parity table cannot read it`);
    }
    const [key, value] = element.elements;
    if (key.type !== 'Literal' || typeof key.value !== 'string') {
      throw new Error(`the HANDLERS op key at lib/headless-term-service.js:${line} must be a string literal`);
    }
    if (value.type !== 'Identifier') {
      throw new Error(`the HANDLERS value for '${key.value}' (lib/headless-term-service.js:${line}) must name the handler function, not ${value.type}`);
    }
    const handler = findFunctionDeclaration(ast, value.name);
    if (!handler) {
      throw new Error(`HANDLERS names ${value.name} for op '${key.value}' but lib/headless-term-service.js declares no such function`);
    }
    const posts = postedReplyTypes(handler.body.body, key.value);
    if (!posts.length) continue; // accepted, but promises no reply: not a requestId op (same skip as switchRows)
    // One row PER ENTRY, so two ops naming one handler (the switch's `case 'a': case 'b':` fall-through)
    // both appear, exactly as they did as case labels.
    rows.push({ label: key.value, posts });
  }
  return rows;
}

// The op -> reply-type rows of whichever authority spelling this tree has, plus which one it was.
// `{ shape: null }` means NEITHER is present -- the only case the caller reports as a failure.
function authorityRows(ast) {
  const switchStatement = findHandleMessageSwitch(ast);
  if (switchStatement) return { shape: 'switch', rows: switchRows(switchStatement) };
  const table = findHandlersTable(ast);
  if (table) return { shape: 'table', rows: handlerTableRows(ast, table) };
  return { shape: null, rows: [] };
}

test('parity: every requestId op handleMessage answers is answered by the missing-reply table with one of that op\'s own reply types', () => {
  const ast = parseTermServiceSource();
  const { shape, rows } = authorityRows(ast);
  assert.ok(shape,
    'lib/headless-term-service.js must keep ONE op -> reply-type authority: `switch (msg.type)` inside `async function handleMessage`, or a `const HANDLERS = new Map([[\'op\', handler], ...])` table whose handler functions post the replies -- this test reads either as the authority for op -> reply type');

  const checked = [];
  for (const { label, posts } of rows) {
    const postedTypes = new Set(posts.map((post) => post.type));
    checked.push(label);
    if (ALLOWED_UNREACHABLE_CASES.has(label)) continue;
    const replies = headlessMissingReplies({ type: label, sessionId: 's', requestId: 'r' });
    assert.ok(replies.length > 0,
      `op '${label}' (${shape} authority) answers with ${[...postedTypes].join('/')} (lib/headless-term-service.js:${posts[0].line}) but the missing-reply table answers NOTHING -- silence is the one outcome a bounded caller cannot tell from a hung host`);
    assert.ok(replies.some((reply) => postedTypes.has(reply.type)),
      `op '${label}' (${shape} authority) answers with ${[...postedTypes].join('/')} (lib/headless-term-service.js:${posts[0].line}) but the missing-reply table answers ${replies.map((reply) => reply.type).join('/')} -- the caller matches on the reply type and would wait out its deadline`);
  }
  // A parser/walker regression that stops finding ops must fail, not pass an empty set.
  assert.ok(checked.length >= 12, `expected the op -> reply-type authority to hold at least 12 requestId ops, found ${checked.length}: ${checked.join(', ')}`);
  for (const [caseLabel, proof] of ALLOWED_UNREACHABLE_CASES) {
    assert.ok(checked.includes(caseLabel), `allow-listed op '${caseLabel}' is no longer a requestId op in the authority -- drop it from ALLOWED_UNREACHABLE_CASES (${proof})`);
  }
});

// The table spelling is the destination's, so a switch-only finder cannot see it at all: this pins
// the second arm on a synthetic source (nothing here is written to disk or shaped by a product file).
test('parity: the same op -> reply-type authority is read from the HANDLERS table form', () => {
  const tableForm = [
    'const HANDLERS = new Map([',
    "  ['probe-op', handleProbe],",
    "  ['probe-op-alias', handleProbe],",
    "  ['silent-op', handleSilent],",
    ']);',
    '',
    'async function handleProbe(msg) {',
    "  postMessage({ type: 'probe-result', sessionId: msg.sessionId, requestId: msg.requestId });",
    '}',
    '',
    'async function handleSilent(msg) {',
    "  postMessage({ type: 'probe-progress', sessionId: msg.sessionId });",
    '}',
    '',
  ].join('\n');
  const ast = parseTermServiceSource(tableForm);
  assert.equal(findHandleMessageSwitch(ast), null,
    'the table form has no `switch (msg.type)`, so the switch-only finder this test used to rely on sees nothing here');
  const { shape, rows } = authorityRows(ast);
  assert.equal(shape, 'table');
  assert.deepEqual(
    rows.map((row) => [row.label, row.posts.map((post) => post.type)]),
    [['probe-op', ['probe-result']], ['probe-op-alias', ['probe-result']]],
    'one row per table entry, carrying the reply types its named handler posts: two ops naming one '
    + 'handler both appear (the switch spelling\'s `case \'a\': case \'b\':` fall-through), and '
    + "silent-op is dropped because its handler posts no requestId reply -- it is not a requestId op",
  );
});
