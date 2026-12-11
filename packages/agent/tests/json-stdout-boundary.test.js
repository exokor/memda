'use strict';

/**
 * JSON stdout boundary tests.
 *
 * Mirrors OpenClaw's `test/cli-json-stdout.e2e.test.ts`. Asserts that
 * api-memda.js endpoints declared as JSON-content actually return
 * parseable JSON. Catches stray console.log() that would corrupt the
 * response stream.
 *
 * Strategy: introspect api-memda.js source for jsonResponse() call
 * sites + ensure none of them sit downstream of unconditional
 * console.log/console.warn in the same handler block.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const API_FILE = path.join(ROOT, 'api-memda.js');
const SCHEDULER_API_FILE = path.join(ROOT, 'http', 'scheduler-api.js');
const PLUGINS_API_FILE = path.join(ROOT, 'http', 'plugins-api.js');
const OBSERVABILITY_API_FILE = path.join(ROOT, 'http', 'observability-api.js');
const RUNTIME_API_FILE = path.join(ROOT, 'http', 'runtime-api.js');

function readSource(file) {
  return fs.readFileSync(file, 'utf8');
}

function readApi() {
  return readSource(API_FILE);
}

// ─── jsonResponse usage ─────────────────────────────────────────────

test('api-memda.js has 8+ jsonResponse call sites (sanity)', () => {
  // A refactor moved most route
  // families out of handleMemdaApi into http/*-api.js modules, so
  // api-memda.js itself now only has the internal/brain-op + health routes
  // left inline (plus a couple of writes). Threshold re-pinned down from
  // 30 to reflect that — the sanity check is "some jsonResponse calls
  // still exist here", not "most routes are still inline".
  const content = readApi();
  const jsonResponseCount = (content.match(/jsonResponse\s*\(/g) || []).length;
  assert.ok(jsonResponseCount > 8, `Expected >8 jsonResponse calls, got ${jsonResponseCount}`);
});

// NOTE: We deliberately do NOT assert "no console.log inside route
// handlers." For an HTTP daemon like Memda, console.log writes to the
// process's stdout (= daemon log file), while JSON responses flow
// through `res.end()` on the socket. They're different streams; one
// can't corrupt the other. This contrasts with OpenClaw's CLI which
// runs in --json mode where stdout IS the JSON channel.

test('JSON.stringify round-trips all common response shapes', () => {
  // Validate the contract: anything callers pass to jsonResponse must
  // round-trip through JSON.stringify+JSON.parse cleanly.
  const cases = [
    { input: { ok: true }, label: 'simple object' },
    { input: { data: [1, 2, 3] }, label: 'array' },
    { input: { error: 'msg', stack: null }, label: 'null field' },
    { input: { nested: { deep: { value: 'x' } } }, label: 'nested' },
    { input: [], label: 'empty array' },
    { input: { unicode: '日本語' }, label: 'unicode' },
  ];

  for (const c of cases) {
    const stringified = JSON.stringify(c.input);
    const parsed = JSON.parse(stringified);
    assert.deepStrictEqual(parsed, c.input, `${c.label} round-trip`);
  }
});

// ─── Stdout-cleanliness for CLI/JSON modes ─────────────────────────

test('api-memda.js does not write to stdout via process.stdout.write', () => {
  const content = readApi();
  const matches = content.match(/process\.stdout\.write\s*\(/g) || [];
  assert.deepStrictEqual(
    matches, [],
    `api-memda.js must not use process.stdout.write — JSON responses go through jsonResponse():\n${matches}`
  );
});

test('jsonResponse calls always pass an object, never pre-stringified JSON', () => {
  const content = readApi();
  // Catch jsonResponse(res, JSON.stringify(...)) — produces double-encoded JSON
  const re = /jsonResponse\s*\(\s*res\s*,\s*JSON\.stringify/g;
  const match = content.match(re);
  assert.deepStrictEqual(
    match, null,
    `jsonResponse must receive an object, not a pre-stringified JSON string. Found ${match?.length || 0} matches.`
  );
});

// ─── Endpoint-shape sanity (route exists + terminates with jsonResponse) ──

const ENDPOINTS_TO_CHECK = [
  { endpoint: '/api/memda/recovery-log/recent', file: OBSERVABILITY_API_FILE, label: 'http/observability-api.js' },
  { endpoint: '/api/memda/plugins/diagnostics', file: PLUGINS_API_FILE, label: 'http/plugins-api.js' },
  { endpoint: '/api/memda/plugins/plan', file: PLUGINS_API_FILE, label: 'http/plugins-api.js' },
  { endpoint: '/api/memda/scheduler/jobs', file: SCHEDULER_API_FILE, label: 'http/scheduler-api.js' },
  { endpoint: '/api/memda/workspace/init', file: RUNTIME_API_FILE, label: 'http/runtime-api.js' },
  { endpoint: '/api/memda/workspace/status', file: RUNTIME_API_FILE, label: 'http/runtime-api.js' },
  { endpoint: '/api/memda/boot/run', file: RUNTIME_API_FILE, label: 'http/runtime-api.js' },
];

for (const { endpoint, file, label } of ENDPOINTS_TO_CHECK) {
  test(`endpoint ${endpoint} terminates with jsonResponse`, () => {
    const content = readSource(file);
    const idx = content.indexOf(`'${endpoint}'`);
    assert.ok(idx >= 0, `${endpoint} must exist in ${label}`);
    // Look forward up to ~1500 chars for jsonResponse(res, ...
    const slice = content.slice(idx, idx + 1500);
    assert.match(
      slice,
      /jsonResponse\s*\(\s*res/,
      `${endpoint} should terminate with jsonResponse(res, ...)`
    );
  });
}
