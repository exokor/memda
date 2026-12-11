#!/usr/bin/env node
'use strict';

// WS type inventory generator for the _wsMessageHandler extraction. Mirrors
// tools/generate-route-golden.js -- but for `switch (msg.type)` case labels
// instead of URL routes.
// Produces packages/ctm/lint/ws-golden.json:
//   { switch: [...ordered case labels still in server.js's switch...],
//     registry: [...ordered types registered via lib/ws-router.js...],
//     union: [...sorted distinct types across switch + registry...] }
//
// "switch" is built by statically scanning server.js's `_wsMessageHandler`
// arrow function body (brace-matched, starting at `switch (msg.type) {`) for
// `case '...':` labels, IN THE ORDER THEY APPEAR. Stacked cases that share
// one handler (`case 'a':\ncase 'b': return handler(...)`) are each their
// own entry — they are distinct dispatchable types even though they share
// an implementation.
// "registry" is built by requiring lib/ws-router.js and every lib/ws/*.js
// module (each exposing a `register()` that calls registerWsHandlers()) and
// then reading listRegisteredWsTypes().
//
// Regenerating lint/ws-golden.json is ONLY done by explicitly running this
// script (`node tools/generate-ws-golden.js`) — nothing else writes it, and
// the parity test (tests/ws-router-parity.test.js) only READS it.

const fs = require('node:fs');
const path = require('node:path');

const CTM_ROOT = path.join(__dirname, '..', 'packages', 'ctm');
const SERVER_JS_PATH = path.join(CTM_ROOT, 'server.js');
const GOLDEN_PATH = path.join(CTM_ROOT, 'lint', 'ws-golden.json');
const WS_DIR = path.join(CTM_ROOT, 'lib', 'ws');

// --- Switch scan (static parse of server.js) --------------------------------

function extractSwitchBody(source) {
  const marker = 'switch (msg.type) {';
  const startIndex = source.indexOf(marker);
  // Terminal state: once every WS type has
  // moved to lib/ws/*.js, the legacy switch itself is deleted from
  // server.js and wsRouter.dispatchWs() is the only dispatch. An absent
  // switch is not an error -- it just means the switch inventory is empty.
  if (startIndex === -1) return null;
  const openBraceIndex = startIndex + marker.length - 1;
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
  }
  throw new Error('unbalanced braces scanning switch (msg.type) body');
}

const CASE_RE = /case\s+'([^']*)'\s*:/g;

function scanSwitch(body) {
  const found = [];
  CASE_RE.lastIndex = 0;
  let m;
  while ((m = CASE_RE.exec(body))) {
    found.push({ index: m.index, type: m[1] });
  }
  found.sort((a, b) => a.index - b.index);
  return found.map(({ type }) => type);
}

function buildSwitchList(serverJsSource) {
  const body = extractSwitchBody(serverJsSource);
  return body === null ? [] : scanSwitch(body);
}

// --- Registry scan (load lib/ws-router.js + every lib/ws/*.js module) ------

function buildRegistryList() {
  const wsRouter = require(path.join(CTM_ROOT, 'lib', 'ws-router.js'));
  const files = fs.existsSync(WS_DIR)
    ? fs.readdirSync(WS_DIR).filter((f) => f.endsWith('.js')).sort()
    : [];
  for (const file of files) {
    const mod = require(path.join(WS_DIR, file));
    if (typeof mod.register === 'function') mod.register();
  }
  return wsRouter.listRegisteredWsTypes().map((entry) => entry.type);
}

// --- Main --------------------------------------------------------------

function main() {
  const serverJsSource = fs.readFileSync(SERVER_JS_PATH, 'utf8');
  const switchTypes = buildSwitchList(serverJsSource);
  const registryTypes = buildRegistryList();
  const union = Array.from(new Set([...switchTypes, ...registryTypes])).sort();

  const golden = { switch: switchTypes, registry: registryTypes, union };
  fs.mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true });
  fs.writeFileSync(GOLDEN_PATH, JSON.stringify(golden, null, 2) + '\n');

  console.log(`switch: ${switchTypes.length} entries`);
  console.log(`registry: ${registryTypes.length} entries`);
  console.log(`union: ${union.length} distinct WS types`);
  console.log(`wrote ${path.relative(process.cwd(), GOLDEN_PATH)}`);
}

if (require.main === module) {
  main();
}

module.exports = { buildSwitchList, buildRegistryList, extractSwitchBody, scanSwitch };
