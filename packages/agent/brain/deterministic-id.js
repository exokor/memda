'use strict';

// Source-derived
// identity. Two machines that ingest the SAME source item must mint the SAME row id —
// dedupe on (source, source_id) is a unique index (brain.js:917-924), so with random
// uuids the second machine's copy is silently dropped on apply while every knowledge row
// naming the first machine's id points at nothing (measured: one iMessage under two ids).
// A memory therefore derives its id from (source, source_id) and a
// newly created entity from (lower(canonical_name), entity_type).
//
// RFC 9562 UUIDv5 over node:crypto's sha1 — no `uuid` package is installed in this
// repo and this is the whole of what is needed from one.
//
// The two namespace constants are FIXED FOREVER. Changing one forks the identity space of
// every replica: a machine still running the old constant keeps minting ids the others can
// never dedupe against, which is exactly the divergence this file exists to end.
// tests/deterministic-id.test.js pins the literals.

const crypto = require('node:crypto');

const MEMORY_NS = '6f1c2b7e-3d4a-5e8f-9a0b-1c2d3e4f5a6b';
const ENTITY_NS = '9b8a7c6d-5e4f-5a3b-8c2d-1e0f9a8b7c6d';

// namespace: a UUID string (its 16 bytes are the hash prefix). name: any value — it is
// UTF-8 encoded, so callers can pass a NUL-joined composite without escaping.
function uuidv5(namespace, name) {
  const ns = Buffer.from(String(namespace).replace(/-/g, ''), 'hex');
  const hash = crypto.createHash('sha1')
    .update(ns)
    .update(Buffer.from(String(name), 'utf8'))
    .digest();
  // Set the version nibble (5) and the RFC 4122 variant (10xx), then format 8-4-4-4-12.
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// The NUL separator makes the composite unambiguous: ("a", "b\0c") and ("a\0b", "c") hash
// differently, so two different (source, source_id) pairs can never collide by concatenation.
function deterministicMemoryId(source, sourceId) {
  return uuidv5(MEMORY_NS, `${source}\u0000${sourceId}`);
}

// The name is lower-cased and the type is optional so that the two producers that spell the
// same entity differently ("Ada Example"/"ada example", missing entity_type) converge on one row.
function deterministicEntityId(canonicalName, entityType) {
  return uuidv5(ENTITY_NS, `${String(canonicalName).toLowerCase()}\u0000${entityType || ''}`);
}

module.exports = { uuidv5, deterministicMemoryId, deterministicEntityId, MEMORY_NS, ENTITY_NS };
