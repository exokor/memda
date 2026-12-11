'use strict';

// The phone→box VERB COVERAGE meta-test.
//
// "Every phone verb on a session id is either in the owner route (relay set or forwarded HTTP),
// or refused for a mirror id with a stable code. Never silently hub-local." The refusal code
// for queue verbs = the existing queue_remote_session_unsupported (409). No new code."
//
// This test is the ratchet for that rule. It acorn-walks every `public/m/**/*.js` file (the parsing
// approach of bin/review-machine-route-lint.js) and collects:
//   * the TYPE argument of every `enqueueRemoteAction(...)` / `sendRemoteMessage(...)` call — the
//     phone's relay verbs. A thin pass-through wrapper (`function enqueueRemoteReply(type, body) {
//     return enqueueRemoteAction(type, body); }`) is followed, and a CONDITIONAL type contributes
//     BOTH literals (e.g. `isNativeMemdaSession(card) ? 'memda.send_message' : 'session.send_message'`
//     at public/m/app.js:12836), so a new verb hidden behind a ternary cannot slip through;
//   * every `/api/session…`, `/api/sessions/…` or `/api/queue…` literal handed to `api(...)` /
//     `fetch(...)` (a template literal contributes its path with each `${…}` as one `*` segment).
//
// Each collected item must appear in EXACTLY ONE of the hard-coded sets below. An item in none of
// them fails with its `file:line`, which is what a new phone verb that silently runs hub-local looks
// like: either add it to the owner route (lib/remote-relay-protocol.js's
// PHONE_OWNER_ROUTED_TYPES, or lib/remote-session-forward.js's FORWARDED_SESSION_ROUTES /
// lib/remote-machine-catalog-forward.js), give it a stable mirror refusal
// (lib/queue-remote-guard.js), or record it below with its reason.
//
// A note on the FOURTH set (`HUB_LOCAL`), which was not named up front: the phone has
// pre-existing calls that are hub-local ON PURPOSE (no session id at all) or are residuals the
// walk does not close. They are listed one by one with their reason rather than smuggled into one of
// the three disposition sets; the set is asserted to be exactly these entries, so a new hub-local
// call site still fails here and has to be argued for in review.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const protocol = require('../lib/remote-relay-protocol');

const PROJECT_ROOT = path.join(__dirname, '..');
const MOBILE_ROOT = path.join(PROJECT_ROOT, 'public/m');
const PATH_PREFIX = /^\/api\/session|^\/api\/queue/;
const TYPE_SINKS = new Set(['enqueueRemoteAction', 'sendRemoteMessage']);

// =============================================================================================
// The three disposition sets — hard-coded, never derived from the implementation.
// =============================================================================================

/**
 * The relay verbs the ONE owner route forwards (lib/phone-owner-route.js's routePhoneMessage, whose
 * routed set is lib/remote-relay-protocol.js's PHONE_OWNER_ROUTED_TYPES). Asserted EQUAL to that
 * constant below, so a verb added to the protocol without a line here — or a phone verb sent without
 * joining the set — turns this test red.
 */
const ROUTED = [
  'sessions.get', 'session.send_message', 'session.activate', 'session.submit_input', 'session.cancel_stream',
  'session.prompt_history', 'session.select_choice', 'approval.respond', 'memda.set_model',
  // The phone's Memda chat send; a hub-local `chat-*` thread is not a mirror, so
  // routePhoneMessage returns null and the anchor's own sendMemdaMessage runs as before.
  'memda.send_message',
  // The SCREEN input envelopes act on
  // ONE session, so they belong on the box that owns it, exactly like `session.submit_input` above —
  // lib/remote-relay-protocol.js's PHONE_OWNER_ROUTED_TYPES carries all three rows (the third is the
  // click envelope).
  'session.screen_keys', 'session.screen_text', 'session.screen_click',
  // The geometry-borrow envelope acts on ONE session, so it routes to that session's
  // owner exactly like its three screen siblings above.
  'session.screen_geometry',
];

/** HTTP paths whose hub handler forwards a MIRROR id to the box that owns the session. */
const FORWARDED = new Map([
  ['/api/session/messages', 'lib/remote-session-forward.js serveMirrorOrLocal (the canonical Conv read)'],
  ['/api/session/prompts', 'lib/remote-session-forward.js serveMirrorOrLocal (the phone History read)'],
  ['/api/sessions/*/attention-dismiss', 'lib/remote-machine-catalog-forward.js forwardLifecycleRequest (the lifecycle forward)'],
  ['/api/sessions/*/pin', 'lib/remote-machine-catalog-forward.js forwardLifecycleRequest (the pin write)'],
  ['/api/sessions/rename', 'lib/remote-machine-catalog-forward.js forwardSessionTitleWrite'],
  ['/api/sessions/resume', 'lib/remote-machine-catalog-forward.js forwardResumeOnMachine'],
  ['/api/sessions/workers/retire', 'lib/remote-machine-catalog-forward.js forwardWorkersRetireRequest'],
  ['/api/sessions/search', 'lib/remote-machine-proxy.js machineRouted + lib/fleet-session-list-routes.js (a box is named with ?machine=)'],
]);

/** HTTP paths that answer a stable refusal for a MIRROR id (the existing 409 code). */
const REFUSED_FOR_MIRROR = new Map([
  ['/api/queues', 'lib/queue-remote-guard.js queueRemoteRefusal — POST /api/queues (the POST route)'],
  ['/api/queues/*/*', 'lib/queue-remote-guard.js queueRemoteRefusal — dispatch verbs (start|resume|next) on a hub-held queue (the dispatch verbs)'],
]);

/**
 * Deliberately hub-local: either the call names no session at all, or it is VIEWER STATE the serving
 * CTM owns (no delivery happens on the route), or it is a recorded
 * residual the walk does not close (its own follow-up). Every entry carries its reason; nothing else
 * may be here.
 */
const HUB_LOCAL = new Map([
  ['/api/sessions/resume-deferred', 'host-scoped ("Resume N sessions" for a dead host, body { hostId }) — no session id, so the rule does not apply'],
  ['/api/queue-draft/*', 'viewer state the serving CTM owns; no delivery happens on this route'],
  ['/api/sessions/*/workflow-match', 'RESIDUAL: session-scoped and hub-local today (lib/api/sessions/parts/01-functions.js handleSessionWorkflow); the walk does not close it — needs its own route-or-refuse decision'],
  ['/api/sessions/*/workflow-route', 'RESIDUAL: same as workflow-match'],
  ['/api/sessions/*/workflow-outcome', 'RESIDUAL: same as workflow-match'],
]);

// =============================================================================================
// The walk
// =============================================================================================

function listJsFiles(root) {
  const files = [];
  const walkDir = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
    }
  };
  walkDir(root);
  return files;
}

function parse(source, file) {
  const opts = { ecmaVersion: 'latest', allowHashBang: true, locations: true };
  try { return acorn.parse(source, { ...opts, sourceType: 'script' }); }
  catch (scriptError) {
    try { return acorn.parse(source, { ...opts, sourceType: 'module' }); }
    catch (moduleError) {
      throw new Error(`phone-session-verb-coverage: cannot parse ${file}: ${moduleError.message}`);
    }
  }
}

function calleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if ((callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')
    && !callee.computed && callee.property && callee.property.type === 'Identifier') return callee.property.name;
  return null;
}

/** The `mode`/`why`-style glob the sets use: `*` is exactly one path segment. */
function globFor(pattern) {
  return new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}$`);
}

/**
 * A literal's path shape: `${…}` becomes one `*` segment and everything from `?` on is dropped, so a
 * call site reads as the route it names (`/api/queue-draft/${id}` → `/api/queue-draft/*`).
 */
function pathShape(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value.split('?')[0];
  if (node.type === 'TemplateLiteral') {
    let out = '';
    for (let i = 0; i < node.quasis.length; i += 1) {
      out += node.quasis[i].value.cooked || '';
      if (i < node.expressions.length) out += '*';
    }
    return out.split('?')[0];
  }
  return null;
}

/** The literal type names an expression may evaluate to: a literal, both ternary arms, or a binding. */
function typeNamesOf(node, bindings, depth = 0) {
  if (!node || depth > 4) return [];
  if (node.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return [node.quasis[0].value.cooked || ''];
  if (node.type === 'ConditionalExpression') {
    return [...typeNamesOf(node.consequent, bindings, depth + 1), ...typeNamesOf(node.alternate, bindings, depth + 1)];
  }
  if (node.type === 'Identifier') {
    const inits = bindings.get(node.name) || [];
    return inits.flatMap((init) => typeNamesOf(init, bindings, depth + 1));
  }
  return [];
}

/** Walk one file: the sink call sites and the `api(...)`/`fetch(...)` session/queue path literals. */
function collectFrom(source, file) {
  const ast = parse(source, file);
  const rel = path.relative(PROJECT_ROOT, file).split(path.sep).join('/');
  const types = [];
  const paths = [];
  const bindings = new Map();

  walk.full(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      const list = bindings.get(node.id.name) || [];
      list.push(node.init);
      bindings.set(node.id.name, list);
    }
  });

  // A pass-through wrapper — `function enqueueRemoteReply(type, body) { return
  // enqueueRemoteAction(type, body); }` — is a type sink too, so the ternary at its call site is
  // resolved to both of its literals.
  const wrappers = new Set();
  walk.simple(ast, {
    FunctionDeclaration(node) {
      if (!node.id || !node.body || node.body.body.length !== 1) return;
      const [statement] = node.body.body;
      if (statement.type !== 'ReturnStatement' || !statement.argument || statement.argument.type !== 'CallExpression') return;
      if (!TYPE_SINKS.has(calleeName(statement.argument.callee))) return;
      const callee = statement.argument.callee;
      const param = node.params[0];
      const arg = statement.argument.arguments[0];
      if (param && param.type === 'Identifier' && arg && arg.type === 'Identifier' && arg.name === param.name) {
        wrappers.add(node.id.name);
      }
      void callee;
    },
  });
  const sinks = new Set([...TYPE_SINKS, ...wrappers]);

  walk.simple(ast, {
    CallExpression(node) {
      const name = calleeName(node.callee);
      if (sinks.has(name)) {
        for (const type of typeNamesOf(node.arguments[0], bindings)) {
          types.push({ file: rel, line: node.loc.start.line, value: type });
        }
        return;
      }
      if (name !== 'api' && name !== 'fetch') return;
      for (const arg of node.arguments) {
        const shape = pathShape(arg);
        if (!shape || !PATH_PREFIX.test(shape)) continue;
        paths.push({ file: rel, line: node.loc.start.line, value: shape });
      }
    },
  });

  return { types, paths };
}

/** Every collected item, given a directory to walk (the real one, or a fixture in a proof run). */
function collectAll(root = MOBILE_ROOT) {
  const types = [];
  const paths = [];
  for (const file of listJsFiles(root)) {
    const found = collectFrom(fs.readFileSync(file, 'utf8'), file);
    types.push(...found.types);
    paths.push(...found.paths);
  }
  return { types, paths };
}

// =============================================================================================
// The assertions
// =============================================================================================

const COLLECTED = collectAll();
const ROUTED_SET = new Set(ROUTED);
const PATH_SETS = [FORWARDED, REFUSED_FOR_MIRROR, HUB_LOCAL];

function bucketFor(shape) {
  const hits = PATH_SETS.filter((set) => [...set.keys()].some((pattern) => globFor(pattern).test(shape)));
  return hits;
}

/** THE rule under test, as a pure function so the failure path itself is covered. */
function unclassifiedOf({ types, paths }) {
  const unclassified = [];
  for (const item of types) {
    if (!ROUTED_SET.has(item.value)) unclassified.push({ ...item, kind: 'type', why: 'not in PHONE_OWNER_ROUTED_TYPES' });
  }
  for (const item of paths) {
    if (bucketFor(item.value).length !== 1) unclassified.push({ ...item, kind: 'path', why: 'not forwarded, not refused for a mirror, not recorded hub-local' });
  }
  return unclassified.map((item) => `${item.file}:${item.line} ${item.value} (${item.why})`);
}

test('ROUTED is exactly the owner route\'s relay set', () => {
  assert.deepEqual([...ROUTED_SET].sort(), [...protocol.PHONE_OWNER_ROUTED_TYPES].sort(),
    'a relay verb was added to / removed from lib/remote-relay-protocol.js without a line here');
});

test('the three disposition sets are disjoint', () => {
  const seen = new Map();
  const collisions = [];
  for (const [index, set] of PATH_SETS.entries()) {
    for (const pattern of set.keys()) {
      if (seen.has(pattern) && seen.get(pattern) !== index) collisions.push(pattern);
      seen.set(pattern, index);
    }
  }
  assert.deepEqual(collisions, [], 'a path may be forwarded, refused, or hub-local — never two of them');
  for (const type of ROUTED_SET) {
    assert.equal(PATH_PREFIX.test(type), false, `${type} is a relay type, not a path`);
  }
});

test('the walk actually sees the phone\'s verbs (a sampler that stopped working fails here)', () => {
  assert.ok(COLLECTED.types.length >= 7, `expected the relay verbs (saw ${COLLECTED.types.length})`);
  assert.ok(COLLECTED.paths.length >= 10, `expected the session/queue paths (saw ${COLLECTED.paths.length})`);
  // The ternary at public/m/app.js:12836 contributes BOTH of its literals.
  const appTypes = COLLECTED.types.filter((t) => t.file === 'public/m/app.js').map((t) => t.value);
  assert.ok(appTypes.includes('memda.send_message') && appTypes.includes('session.send_message'),
    'a conditional type must contribute both of its literals');
});

test('every relay verb the phone sends is in the owner route', () => {
  const unknown = COLLECTED.types.filter((t) => !ROUTED_SET.has(t.value));
  assert.deepEqual(unknown.map((t) => `${t.file}:${t.line} ${t.value}`), [],
    'a phone verb that is not in PHONE_OWNER_ROUTED_TYPES would silently run hub-local for a box session');
});

test('every session/queue path the phone calls is forwarded, refused for a mirror, or recorded hub-local', () => {
  assert.deepEqual(unclassifiedOf(COLLECTED), [],
    'an unknown verb must join PHONE_OWNER_ROUTED_TYPES / FORWARDED_SESSION_ROUTES (routed), get a stable mirror refusal (queueRemoteRefusal), or be recorded in HUB_LOCAL with its reason');
});

test('a new phone verb hidden behind a ternary fails the SAME rule, with its file:line', () => {
  // A fixture INPUT — never real code: the rule under test is the classifier above, so the failure
  // path is covered by construction rather than by a one-off manual edit of public/m.
  // The routed half is read from the LIVE set (never a product-named literal), so the export
  // layout's renamed vocabulary classifies it the same way.
  const known = ROUTED_SET.has('session.send_message') ? 'session.send_message' : [...ROUTED_SET][0];
  const fixture = "function enqueueReply(card) {\n"
    + `  const type = card.native ? '${known}' : 'session.bogus';\n`
    + "  return enqueueRemoteAction(type, { session_id: card.id });\n"
    + "}\n"
    + "const r = await api(`/api/sessions/${card.id}/bogus-verb`);\n";
  const found = collectFrom(fixture, path.join(MOBILE_ROOT, 'fixture-verb.js'));
  assert.deepEqual(found.types.map((t) => t.value).sort(), ['session.bogus', known].sort(),
    'the conditional type contributes both literals');
  const failures = unclassifiedOf(found);
  assert.equal(failures.length, 2, `expected both the unknown type and the unknown path to fail: ${failures.join(' | ')}`);
  assert.match(failures[0], /^public\/m\/fixture-verb\.js:\d+ /, 'the failure names its file:line');
  assert.ok(failures.some((line) => line.includes('session.bogus')), 'the unknown relay verb is named');
  assert.ok(failures.some((line) => line.includes('/api/sessions/*/bogus-verb')), 'the unknown path is named');
});

test('no set entry is stale — every hard-coded pattern is still exercised by a call site', () => {
  const stale = [];
  for (const set of PATH_SETS) {
    for (const pattern of set.keys()) {
      if (!COLLECTED.paths.some((item) => globFor(pattern).test(item.value))) stale.push(pattern);
    }
  }
  assert.deepEqual(stale, [], 'a stale entry hides a removed call site; delete it from the set');
});
