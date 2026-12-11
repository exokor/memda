'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readLogicalSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');

function extractCalls(source, marker) {
  const calls = [];
  let searchFrom = 0;
  while (true) {
    const markerAt = source.indexOf(marker, searchFrom);
    if (markerAt < 0) return calls;
    const openAt = markerAt + marker.length - 1;
    let depth = 0;
    let quote = '';
    let escaped = false;
    for (let index = openAt; index < source.length; index += 1) {
      const char = source[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === '\'' || char === '"' || char === '`') {
        quote = char;
        continue;
      }
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          calls.push(source.slice(markerAt, index + 1));
          searchFrom = index + 1;
          break;
        }
      }
    }
    if (searchFrom <= markerAt) {
      throw new Error(`Unterminated call after ${marker}`);
    }
  }
}

test('every governor-reachable runtime-worker dispatch declares criticality', () => {
  const inventory = [
    { file: 'agent.js', marker: 'runtimeWorkerPool.request(', count: 1 },
    { file: 'lib/scheduler.js', marker: 'this._workerPool.request(', count: 1 },
    // The MCP server was split: its three degraded-lookup dispatches now live in the
    // part that builds the degraded handlers, so the inventory reads that file, not the 23-line entry.
    { file: 'mcp-server/parts/02-build-degraded.js', marker: ".requestRuntimeWorker(", count: 3 },
    // `lib/task-run-now.js` was deleted with the legacy task engine. Its
    // one governor-reachable dispatch — the interactive run-now starter — moved
    // with the route to http/jobs-api.js's `startRunNow()`, which starts the
    // `jobs.runNow` op with `{ heavy: true, criticality: 'interactive' }`. The
    // inventory follows the dispatch, so the coverage stays on the live site.
    { file: 'http/jobs-api.js', marker: 'starter(', count: 1 },
  ];

  let covered = 0;
  for (const site of inventory) {
    // A split file (mcp-server.js → mcp-server/{init,parts}/) keeps its dispatch sites in
    // its parts, so the inventory reads the LOGICAL source: the entry plus its split parts.
    const source = readLogicalSource(path.join(ROOT, site.file));
    const calls = extractCalls(source, site.marker);
    assert.equal(
      calls.length,
      site.count,
      `${site.file}: dispatch inventory changed; classify each new site before updating the count`,
    );
    for (const call of calls) {
      assert.match(
        call,
        /\bcriticality\s*:/,
        `${site.file}: runtime-worker dispatch omitted its criticality class`,
      );
    }
    covered += calls.length;
  }

  assert.equal(covered, 6);
});
