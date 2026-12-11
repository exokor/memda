'use strict';

// Post-walk classification of `entity_graph`'s BFS result.
//
// `brain.getEntityGraph(entityId, depth)` (brain.js:3468, file-size frozen) stops at the depth
// cap: at `d === depth` it still pushes the edges to unvisited neighbours (`edges` keeps them) but
// never visits them, and it silently skips a neighbour whose `getEntity(id)` is null. So a node id
// that appears in `edges` but not in `nodes` is one of exactly two things, and only the entity row
// itself can tell them apart:
//   - the entity exists  -> the BFS was cut off at the depth cap  => `frontier_count`
//   - the entity is gone -> a dangling knowledge row (integrity)  => `dangling_count`
// This module reads `{ nodes, edges }` and classifies the absent endpoints with ONE indexed
// `getEntity` lookup each, so neither `brain.js` nor `context/context-builder.js` (the other
// `getEntityGraph` caller) is touched.
//
// The classification is bounded: at most MAX_LOOKUPS distinct endpoints are looked up. Beyond
// that the remaining endpoints cannot be classified cheaply, so they are conservatively counted as
// frontier (a possible continuation) and `frontier_capped: true` says the count is an upper bound.

/** Distinct absent endpoints classified with a real entity lookup before the cap. */
const MAX_LOOKUPS = 1000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A shallow copy of `graph` plus three additive fields. `graph` is never mutated.
 *
 * @param {{getEntity: (id: string) => (object|null)}} brain the brain module (only `getEntity` is used)
 * @param {{nodes?: Array<object>, edges?: Array<object>}} graph `brain.getEntityGraph`'s result
 * @param {number} depth the depth the walk was asked for (the clamped depth the handler applied)
 * @returns {object} `{ ...graph, depth, frontier_count, dangling_count, frontier_capped? }`
 */
function withFrontier(brain, graph, depth) {
  if (!isPlainObject(graph)) return graph;
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph.edges) ? graph.edges : [];
  const nodeIds = new Set();
  for (const node of nodes) {
    if (isPlainObject(node) && node.id !== undefined && node.id !== null) nodeIds.add(node.id);
  }

  // distinct edge endpoints that are not among the visited nodes, in first-seen order
  const endpoints = [];
  const absent = new Set();
  for (const edge of edges) {
    if (!isPlainObject(edge)) continue;
    for (const id of [edge.from, edge.to]) {
      if (id === undefined || id === null || nodeIds.has(id) || absent.has(id)) continue;
      absent.add(id);
      endpoints.push(id);
    }
  }

  let frontierCount = 0;
  let danglingCount = 0;
  let frontierCapped = false;
  const getEntity = brain && typeof brain.getEntity === 'function' ? brain.getEntity.bind(brain) : null;
  for (let i = 0; i < endpoints.length; i += 1) {
    if (i >= MAX_LOOKUPS) {
      // beyond the cap: unclassified, so counted as frontier (an unresolved continuation) and flagged
      frontierCount += endpoints.length - i;
      frontierCapped = true;
      break;
    }
    // a lookup that throws is treated as "no entity row" rather than failing the whole graph
    let entity = null;
    try {
      entity = getEntity ? getEntity(endpoints[i]) : null;
    } catch { /* expected: a missing/broken entity row for one endpoint — it is counted as dangling, never a thrown graph */ }
    if (entity) frontierCount += 1;
    else danglingCount += 1;
  }

  const out = { ...graph, depth, frontier_count: frontierCount, dangling_count: danglingCount };
  if (frontierCapped) out.frontier_capped = true;
  return out;
}

module.exports = { withFrontier, MAX_LOOKUPS };
