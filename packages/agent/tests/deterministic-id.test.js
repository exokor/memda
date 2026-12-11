'use strict';

// The identity primitive itself. A unit test, no DB:
// the ids it mints are the only thing two machines have to agree on before any row moves,
// so the RFC vector, the two namespace literals and the case-folding rule are all pinned here.
//
// The namespace pins are deliberate: changing either literal forks every replica's id space
// (a machine that keeps the old constant mints ids the others can never dedupe against), and
// the only safe way to change one is to see this test fail and treat it as a migration.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  uuidv5,
  deterministicMemoryId,
  deterministicEntityId,
  MEMORY_NS,
  ENTITY_NS,
} = require('../brain/deterministic-id');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('brain/deterministic-id: RFC 9562 section 5.5 uuidv5', () => {
  it('matches the RFC 4122/9562 section 5.5 example vector', () => {
    // The example vector from RFC 4122 appendix B (namespace = the DNS namespace).
    assert.equal(
      uuidv5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com'),
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
  });

  it('sets the version (5) and RFC variant bits', () => {
    assert.match(uuidv5(MEMORY_NS, 'anything'), UUID_RE);
    assert.match(uuidv5(ENTITY_NS, 'anything'), UUID_RE);
  });

  it('is stable across calls and differs by namespace and by name', () => {
    assert.equal(deterministicMemoryId('imessage', 'g-1'), deterministicMemoryId('imessage', 'g-1'));
    assert.notEqual(deterministicMemoryId('imessage', 'g-1'), deterministicMemoryId('slack', 'g-1'));
    assert.notEqual(deterministicMemoryId('imessage', 'g-1'), deterministicMemoryId('imessage', 'g-2'));
    assert.notEqual(uuidv5(MEMORY_NS, 'x'), uuidv5(ENTITY_NS, 'x'));
  });
});

describe('brain/deterministic-id: namespace literals are frozen', () => {
  it('pins MEMORY_NS and ENTITY_NS', () => {
    assert.equal(MEMORY_NS, '6f1c2b7e-3d4a-5e8f-9a0b-1c2d3e4f5a6b');
    assert.equal(ENTITY_NS, '9b8a7c6d-5e4f-5a3b-8c2d-1e0f9a8b7c6d');
    // Independently derived so a silent edit of the uuidv5 helper cannot make the pins agree
    // with themselves: the memory id for ('imessage','X') over the pinned namespace.
    assert.equal(
      deterministicMemoryId('imessage', 'X'),
      uuidv5('6f1c2b7e-3d4a-5e8f-9a0b-1c2d3e4f5a6b', 'imessage\u0000X'),
    );
  });
});

describe('brain/deterministic-id: the two derivations say what they mean', () => {
  it('memory id is the NUL-joined (source, source_id) pair', () => {
    assert.equal(deterministicMemoryId('imessage', 'A'), uuidv5(MEMORY_NS, 'imessage\u0000A'));
    // The separator is what keeps the pair unambiguous: no plain concatenation can turn
    // ("a","bc") and ("ab","c") into two distinct ids, which is the collision the pair exists to avoid.
    assert.notEqual(deterministicMemoryId('a', 'bc'), deterministicMemoryId('ab', 'c'));
  });

  it('entity id folds the name to lower case and tolerates a missing type', () => {
    assert.equal(
      deterministicEntityId('Ada Example', 'person'),
      deterministicEntityId('ada example', 'person'),
    );
    assert.equal(
      deterministicEntityId('Ada Example', 'person'),
      uuidv5(ENTITY_NS, 'ada example\u0000person'),
    );
    // Different type = different entity (the type is part of the identity).
    assert.notEqual(deterministicEntityId('Ada', 'person'), deterministicEntityId('Ada', 'project'));
    // A missing type is '' — still deterministic, never a throw on the write path.
    assert.equal(deterministicEntityId('Ada'), uuidv5(ENTITY_NS, 'ada\u0000'));
    assert.equal(deterministicEntityId('Ada', undefined), deterministicEntityId('Ada', null));
  });
});
