'use strict';

//
// `brain.getEntityGraph` is a real BFS over a temp brain DB (the fixture shape follows
// tests-integration/mempalace-gaps.test.js: a mkdtemp brain, `insertEntity` + `insertKnowledge` +
// `updateKnowledgeEntityLinks`). lib/entity-graph-frontier.js classifies the edge endpoints that the
// depth cut left out of `nodes`, and lib/linked-coverage-derive.js turns a non-zero frontier into the
// `more_results` gap. Here we exercise both against real rows, plus the mcp-server.js wiring (the
// handler now returns depth/frontier_count/dangling_count) through `executeTool`.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');
const { withFrontier } = require('../lib/entity-graph-frontier');
const { attachDerivedCoverage } = require('../lib/linked-coverage-derive');
const { executeTool } = require('../mcp-server');

let testDir;
let testDbPath;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-entity-graph-frontier-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
}

function teardownTestDb() {
  try { brain.closeDb(); } catch { /* expected: closeDb in teardown — a brain already closed (or never opened) must not fail the suite */ }
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

/** One entity row and one ACTIVE knowledge row linking `subject` to `object`. */
function link(subject, predicate, object, subjectId, objectId) {
  const k = brain.insertKnowledge({ category: 'work', subject, predicate, object });
  brain.updateKnowledgeEntityLinks(k.id, subjectId, objectId);
  return k;
}

/** A chain e1 -> e2 -> ... -> eN, returns the entity rows in order. */
function chain(prefix, names) {
  const entities = names.map((name) => brain.insertEntity({ canonical_name: `${prefix}${name}`, entity_type: 'concept' }));
  for (let i = 0; i < entities.length - 1; i += 1) {
    link(`${prefix}${names[i]}`, 'links_to', `${prefix}${names[i + 1]}`, entities[i].id, entities[i + 1].id);
  }
  return entities;
}

function graphFor(entityId, depth) {
  return withFrontier(brain, brain.getEntityGraph(entityId, depth), depth);
}

describe('entity_graph frontier classification', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  it('a depth-2 walk of A->B->C->D reports frontier_count 1 and a more_results gap to depth 3; depth 3 is complete', () => {
    const [a, b, c, d] = chain('Ac6a', ['A', 'B', 'C', 'D']);

    const depth2 = graphFor(a.id, 2);
    assert.equal(depth2.depth, 2, 'the depth actually walked is reported');
    assert.equal(depth2.frontier_count, 1, 'D is one edge beyond the depth-2 nodes');
    assert.equal(depth2.dangling_count, 0, 'D exists: nothing is dangling');
    assert.deepEqual(depth2.nodes.map((n) => n.id).sort(), [a.id, b.id, c.id].sort(), 'the depth-2 walk visited A, B and C only');
    assert.ok(depth2.edges.some((e) => e.to === d.id), 'the C->D edge is present but D is not a node');

    const derived = attachDerivedCoverage('entity_graph', { entity_name: 'Ac6aA', depth: 2 }, depth2);
    assert.deepEqual(derived.coverage.gaps.map((g) => g.code), ['more_results']);
    assert.equal(derived.coverage.gaps[0].detail, '1 entities lie beyond depth 2');
    assert.deepEqual(derived.coverage.gaps[0].next, { tool: 'entity_graph', args: { entity_name: 'Ac6aA', depth: 3 } });
    assert.equal(derived.coverage.complete, false);

    // following the gap: the depth-3 walk reaches D, so nothing is left beyond the cap
    const depth3 = graphFor(a.id, 3);
    assert.equal(depth3.frontier_count, 0, 'A, B, C and D all fit in depth 3');
    assert.equal(depth3.dangling_count, 0);
    const derived3 = attachDerivedCoverage('entity_graph', { entity_name: 'Ac6aA', depth: 3 }, depth3);
    assert.deepEqual(derived3.coverage.gaps, [], 'the continuation is complete');
    assert.equal(derived3.coverage.complete, true);
  });

  it('a knowledge row whose object entity row is missing is dangling_count, never a gap', () => {
    const dangler = brain.insertEntity({ canonical_name: 'Ac6bDangler', entity_type: 'concept' });
    link('Ac6bDangler', 'links_to', 'Ac6bGhost', dangler.id, 'no-such-entity-row-ac6b');
    assert.equal(brain.getEntity('no-such-entity-row-ac6b'), null, 'the fixture really has no entity row for the object');

    const graph = graphFor(dangler.id, 2);
    assert.equal(graph.frontier_count, 0, 'a missing entity row is not a depth cut');
    assert.equal(graph.dangling_count, 1, 'the absent endpoint is classified as dangling');

    const derived = attachDerivedCoverage('entity_graph', { entity_name: 'Ac6bDangler', depth: 2 }, graph);
    assert.deepEqual(derived.coverage.gaps, [], 'dangling_count is integrity data, not unread data');
    assert.equal(derived.coverage.complete, true);
  });

  it('a frontier at the maximum depth 4 is a gap with next: null', () => {
    const [a] = chain('Ac6c', ['A', 'B', 'C', 'D', 'E', 'F']);

    const graph = graphFor(a.id, 4);
    assert.equal(graph.depth, 4);
    assert.equal(graph.frontier_count, 1, 'F sits one edge beyond the depth-4 nodes');
    assert.equal(graph.dangling_count, 0);

    const derived = attachDerivedCoverage('entity_graph', { entity_name: 'Ac6cA', depth: 4 }, graph);
    assert.deepEqual(derived.coverage.gaps.map((g) => g.code), ['more_results']);
    assert.equal(derived.coverage.gaps[0].detail, '1 entities lie beyond the maximum depth 4');
    assert.equal(derived.coverage.gaps[0].next, null, 'no walk goes past depth 4');
    assert.equal(derived.coverage.complete, false);
  });

  it('withFrontier never mutates the graph it is given', () => {
    const [a] = chain('Ac6d', ['A', 'B', 'C', 'D']);
    const graph = brain.getEntityGraph(a.id, 2);
    const snapshot = JSON.stringify(graph);
    const walked = graphFor(a.id, 2);
    assert.equal(JSON.stringify(graph), snapshot, 'the input object is untouched');
    assert.notEqual(walked, graph, 'the result is a copy');
    assert.equal(walked.depth, 2);
    assert.equal(walked.frontier_count, 1);
  });

  it('the mcp-server entity_graph handler returns the fields (net-zero wiring)', async () => {
    const [a] = chain('Ac6e', ['A', 'B', 'C', 'D']);
    const result = await executeTool('entity_graph', { entity_name: 'Ac6eA', depth: 2 });
    assert.equal(result.entity, 'Ac6eA');
    assert.equal(result.depth, 2);
    assert.equal(result.frontier_count, 1);
    assert.equal(result.dangling_count, 0);

    const derived = attachDerivedCoverage('entity_graph', { entity_name: 'Ac6eA', depth: 2 }, result);
    assert.deepEqual(derived.coverage.gaps.map((g) => g.code), ['more_results']);
    assert.deepEqual(derived.coverage.gaps[0].next, { tool: 'entity_graph', args: { entity_name: 'Ac6eA', depth: 3 } });
  });

  it('the handler clamps depth to 4 and defaults to 2', async () => {
    const [a] = chain('Ac6f', ['A', 'B', 'C', 'D', 'E', 'F']);
    const clamped = await executeTool('entity_graph', { entity_name: 'Ac6fA', depth: 9 });
    assert.equal(clamped.depth, 4, 'depth is clamped to 4, so the frontier gap is terminal');
    const defaulted = await executeTool('entity_graph', { entity_name: 'Ac6fA' });
    assert.equal(defaulted.depth, 2, 'depth defaults to 2');
    assert.equal(defaulted.frontier_count, 1, 'at depth 2 the chain A->B->C->D is cut at D');
  });

  it('caps the entity lookups at 1000 and flags the unclassified remainder as frontier', () => {
    const edges = [];
    for (let i = 0; i < 1200; i += 1) edges.push({ from: 'root', to: `e${i}`, predicate: 'links_to' });
    const graph = { nodes: [{ id: 'root' }], edges };
    let calls = 0;
    // every looked-up endpoint is dangling; the point is how many are looked up at all
    const walked = withFrontier({ getEntity: () => { calls += 1; return null; } }, graph, 2);
    assert.equal(calls, 1000, 'at most 1000 entity lookups');
    assert.equal(walked.frontier_capped, true, 'the count is an upper bound once the cap is hit');
    assert.equal(walked.dangling_count, 1000, 'the 1000 endpoints that were looked up are all dangling');
    assert.equal(walked.frontier_count, 200, 'the 200 unclassified endpoints are conservatively counted as frontier');

    // under the cap nothing is flagged, and a null graph is returned untouched
    const small = withFrontier({ getEntity: () => ({ id: 'x' }) }, { nodes: [{ id: 'root' }], edges: [{ from: 'root', to: 'e0' }] }, 2);
    assert.equal(small.frontier_capped, undefined);
    assert.equal(small.frontier_count, 1);
    assert.equal(withFrontier({ getEntity: () => null }, null, 2), null);
  });

  it('a missing entity is still the error shape, undecorated', async () => {
    const miss = await executeTool('entity_graph', { entity_name: 'Ac6NoSuchEntity' });
    assert.deepEqual(miss, { error: 'Entity "Ac6NoSuchEntity" not found' });
    assert.equal(attachDerivedCoverage('entity_graph', { entity_name: 'Ac6NoSuchEntity' }, miss), miss);
  });
});
