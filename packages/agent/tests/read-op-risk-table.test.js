'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  BRAIN_READ_CALL_WHITELIST,
  BRAIN_READ_OP_RISK_CLASS,
  assertReadOpRiskTableComplete,
} = require('../lib/brain-read-op-risk-table');

test('every live brain-read whitelist operation has an explicit risk class', () => {
  assert.doesNotThrow(() => assertReadOpRiskTableComplete(
    BRAIN_READ_CALL_WHITELIST,
    BRAIN_READ_OP_RISK_CLASS,
  ));
});

test('the whitelist gate fails when a risk-table entry is removed', () => {
  const incomplete = { ...BRAIN_READ_OP_RISK_CLASS };
  delete incomplete[BRAIN_READ_CALL_WHITELIST[0]];
  assert.throws(
    () => assertReadOpRiskTableComplete(BRAIN_READ_CALL_WHITELIST, incomplete),
    /missing risk classification/i,
  );
});

test('risk classes are constrained to the reviewed vocabulary', () => {
  const allowed = new Set(['meta-projected', 'bounded', 'single-row', 'aggregate', 'accepted-risk']);
  for (const [op, classification] of Object.entries(BRAIN_READ_OP_RISK_CLASS)) {
    assert.ok(allowed.has(classification), `${op} has invalid class ${classification}`);
  }
});

// The /api/models GET route
// class table must name every GET route the model-admin handlers serve.
const fs = require('node:fs');
const path = require('node:path');
const { MODEL_ADMIN_GET_ROUTE_CLASSES } = require('../lib/model-admin-route-classes');

const MODEL_ADMIN_HANDLER_FILES = fs.readdirSync(path.join(__dirname, '..', 'http'))
  .filter((name) => /^model-.*\.js$/.test(name)).sort();

// Extracts GET route keys from a handler source using the patterns those handlers use:
//   p === '/api/models/x' && m === 'GET'                  -> '/api/models/x'
//   p.startsWith('/api/models/x/') ... m === 'GET'         -> '/api/models/x/*'
//   const v = p.match(/^\/api\/models\/x\/([^/]+)$/); if (v && ... 'GET' ...)
//                                                          -> '/api/models/x/:param'
// and, for the ordered route table in http/model-admin/1-handle-model-admin-api.js, the same three
// shapes written as table entries:
//   { method: 'GET' | [..'GET'..], match: '/api/models/x', ... }                    -> '/api/models/x'
//   { method: 'GET', match: (p) => p.startsWith('/api/models/x/') && ..., ... }     -> '/api/models/x/*'
//   { method: 'GET', match: /^\/api\/models\/x\/([^/]+)$/, ... }                    -> '/api/models/x/:param'
function regexRouteKey(regexSource) {
  return regexSource.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(/\((?:[^()\\]|\\.)*\)/g, ':param');
}
function extractModelGetRoutes(source) {
  const routes = new Set();
  for (const hit of source.matchAll(/\{ method: (\[[^\]]*\]|'[A-Z]+'), match: ([^\n]*?), handler: /g)) {
    if (!/'GET'/.test(hit[1])) continue;
    let sub;
    if ((sub = /^'(\/api\/models[^']*)'$/.exec(hit[2]))) routes.add(sub[1]);
    else if ((sub = /^\(p\) => p\.startsWith\('(\/api\/models[^']*)'\)/.exec(hit[2]))) routes.add(`${sub[1]}*`);
    else if ((sub = /^\/(\^\\\/api\\\/models.*)\/$/.exec(hit[2]))) routes.add(regexRouteKey(sub[1]));
  }
  for (const hit of source.matchAll(/p === '(\/api\/models[^']*)'\s*&&\s*m === 'GET'/g)) routes.add(hit[1]);
  for (const hit of source.matchAll(/p\.startsWith\('(\/api\/models[^']*)'\)[^\n]*m === 'GET'/g)) routes.add(`${hit[1]}*`);
  for (const hit of source.matchAll(/m === 'GET' && p\.startsWith\('(\/api\/models[^']*)'\)/g)) routes.add(`${hit[1]}*`);
  const regexByVar = new Map();
  for (const hit of source.matchAll(/const (\w+) = p\.match\(\/(\^\\\/api\\\/models[^\n]*?)\/\);/g)) regexByVar.set(hit[1], hit[2]);
  for (const hit of source.matchAll(/if \((\w+) &&[^\n]*'GET'/g)) {
    if (!regexByVar.has(hit[1])) continue;
    routes.add(regexRouteKey(regexByVar.get(hit[1])));
  }
  return routes;
}

function extractAllModelGetRoutes() {
  const routes = new Set();
  for (const file of MODEL_ADMIN_HANDLER_FILES) {
    for (const route of extractModelGetRoutes(fs.readFileSync(path.join(__dirname, '..', 'http', file), 'utf8'))) routes.add(route);
  }
  return routes;
}

test('every GET route served by http/model-*.js has a route class entry and every entry matches a route', () => {
  const extracted = extractAllModelGetRoutes();
  const unclassified = [...extracted].filter((route) => !(route in MODEL_ADMIN_GET_ROUTE_CLASSES)).sort();
  const stale = Object.keys(MODEL_ADMIN_GET_ROUTE_CLASSES).filter((route) => !extracted.has(route)).sort();
  assert.deepEqual(unclassified, [], `GET routes without a class in lib/model-admin-route-classes.js: ${unclassified.join(', ')}`);
  assert.deepEqual(stale, [], `route class entries matching no GET route: ${stale.join(', ')}`);
});

test('the extractor still sees at least as many routes as the table held when it was written', () => {
  assert.ok(extractAllModelGetRoutes().size >= 45, 'a refactor that hides routes from the extractor must fail here');
  assert.ok(MODEL_ADMIN_HANDLER_FILES.includes('model-admin.js') && MODEL_ADMIN_HANDLER_FILES.includes('model-gateways.js') && MODEL_ADMIN_HANDLER_FILES.includes('model-identity-routes.js'));
});

test('the extractor also reads route-table entries', () => {
  const synthetic = [
    "    { method: 'GET', match: '/api/models/table-list', handler: routeGetTableList },",
    "    { method: ['GET', 'POST'], match: /^\\/api\\/models\\/tables\\/([^/]+)\\/detail$/, handler: routeTableDetail },",
    "    { method: 'GET', match: (p) => p.startsWith('/api/models/table-blobs/') && !p.endsWith('/x'), handler: routeGetTableBlobs },",
    "    { method: 'POST', match: '/api/models/table-post-only', handler: routePostTableOnly },",
  ].join('\n');
  assert.deepEqual([...extractModelGetRoutes(synthetic)].sort(), ['/api/models/table-blobs/*', '/api/models/table-list', '/api/models/tables/:param/detail']);
});

test('route classes use the reviewed vocabulary and carry a reason', () => {
  const allowed = new Set(['paged', 'scoped', 'aggregated', 'exempt']);
  for (const [route, entry] of Object.entries(MODEL_ADMIN_GET_ROUTE_CLASSES)) {
    assert.ok(allowed.has(entry.class), `${route} has invalid class ${entry.class}`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0, `${route} needs a reason`);
  }
});

test('the extractor reports an unclassified route found in a synthetic source', () => {
  const synthetic = [
    "if (p === '/api/models/brand-new-list' && m === 'GET') { return 1; }",
    "const itemPath = p.match(/^\\/api\\/models\\/items\\/([^/]+)\\/detail$/);",
    "if (itemPath && m === 'GET') { return 2; }",
    "if (p.startsWith('/api/models/blobs/') && m === 'GET') { return 3; }",
  ].join('\n');
  const extracted = [...extractModelGetRoutes(synthetic)].sort();
  assert.deepEqual(extracted, ['/api/models/blobs/*', '/api/models/brand-new-list', '/api/models/items/:param/detail']);
  assert.ok(extracted.every((route) => !(route in MODEL_ADMIN_GET_ROUTE_CLASSES)), 'the synthetic routes are unclassified, so the gate would report them');
});

// The Slack inbound page-walk read
// (brain/slack-cursor-store.js) returns ONE row, keyed by the
// (team_id, channel_id, lane) primary key — a single-row read.
test('getSlackCursor is a single-row read op', () => {
  assert.ok(BRAIN_READ_CALL_WHITELIST.includes('getSlackCursor'));
  assert.equal(BRAIN_READ_OP_RISK_CLASS.getSlackCursor, 'single-row');
});

// The draft drain's two new reads.
//   - getInboxItemByDedupeKey: one inbox row back by its dedupe key (LIMIT 1).
//   - listChannelMessageEventsByStatus: a LIMIT-ed page of ledger rows, clamped
//     by the op to 50 (CHANNEL_EVENTS_READ_LIMIT_MAX) and asked for 3 by the drain.
test('getInboxItemByDedupeKey is a single-row read op', () => {
  assert.ok(BRAIN_READ_CALL_WHITELIST.includes('getInboxItemByDedupeKey'));
  assert.equal(BRAIN_READ_OP_RISK_CLASS.getInboxItemByDedupeKey, 'single-row');
});

test('listChannelMessageEventsByStatus is a bounded read op', () => {
  assert.ok(BRAIN_READ_CALL_WHITELIST.includes('listChannelMessageEventsByStatus'));
  assert.equal(BRAIN_READ_OP_RISK_CLASS.listChannelMessageEventsByStatus, 'bounded');
});

// Every usage-accounting read the HTTP layer can issue must be callable through the brain read worker.
test('every USAGE_ACCOUNTING_READS name is on the brain read whitelist', () => {
  const { USAGE_ACCOUNTING_READS } = require('../brain/usage-accounting');
  const missing = [...USAGE_ACCOUNTING_READS].filter((name) => !BRAIN_READ_CALL_WHITELIST.includes(name));
  assert.deepEqual(missing, [], `usage reads missing from BRAIN_READ_CALL_WHITELIST: ${missing.join(', ')}`);
  assert.doesNotThrow(() => assertReadOpRiskTableComplete(BRAIN_READ_CALL_WHITELIST, BRAIN_READ_OP_RISK_CLASS));
});
