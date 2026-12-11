const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');
const { buildContradictionPrompt, parseContradictionResponse, detectContradictions } = require('../extraction/contradiction.js');

let testDir;
let testDbPath;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-contradiction-test-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

// ── buildContradictionPrompt ──────────────────────────────────────────────

describe('buildContradictionPrompt', () => {
  it('includes existing knowledge entries in XML blocks', () => {
    const existing = [
      { id: 'k1', status: 'active', subject: 'TestUser', predicate: 'prefers_editor', object: 'VSCode', confidence: 0.9 },
    ];
    const newEntries = [
      { subject: 'TestUser', predicate: 'prefers_editor', object: 'Cursor' },
    ];
    const prompt = buildContradictionPrompt(existing, newEntries, 'TestUser');

    assert.ok(prompt.includes('<existing_knowledge id="k1"'));
    assert.ok(prompt.includes('VSCode'));
    assert.ok(prompt.includes('<new_entry index="0"'));
    assert.ok(prompt.includes('Cursor'));
    assert.ok(prompt.includes('TestUser'));
  });

  it('includes owner name', () => {
    const prompt = buildContradictionPrompt([], [], 'TestOwner');
    assert.ok(prompt.includes('TestOwner'));
  });

  it('handles multiple existing and new entries', () => {
    const existing = [
      { id: 'k1', status: 'active', subject: 'A', predicate: 'p', object: 'o1', confidence: 0.5 },
      { id: 'k2', status: 'active', subject: 'A', predicate: 'q', object: 'o2', confidence: 0.7 },
    ];
    const newEntries = [
      { subject: 'A', predicate: 'p', object: 'o3' },
      { subject: 'A', predicate: 'q', object: 'o4' },
    ];
    const prompt = buildContradictionPrompt(existing, newEntries, 'Owner');
    assert.ok(prompt.includes('id="k1"'));
    assert.ok(prompt.includes('id="k2"'));
    assert.ok(prompt.includes('index="0"'));
    assert.ok(prompt.includes('index="1"'));
  });

  it('escapes backtick fences in content', () => {
    const existing = [
      { id: 'k1', status: 'active', subject: 'test```inject', predicate: 'p', object: 'o', confidence: 0.5 },
    ];
    const prompt = buildContradictionPrompt(existing, [], 'Owner');
    assert.ok(!prompt.includes('test```inject'));
    assert.ok(prompt.includes('test` ` `inject'));
  });
});

// ── parseContradictionResponse ────────────────────────────────────────────

describe('parseContradictionResponse', () => {
  it('parses valid JSON array', () => {
    const input = JSON.stringify([
      { old_id: 'k1', new_subject: 'A', new_predicate: 'p', new_object: 'o', explanation: 'contradicts' }
    ]);
    const result = parseContradictionResponse(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].old_id, 'k1');
    assert.equal(result[0].explanation, 'contradicts');
  });

  it('strips markdown fences', () => {
    const input = '```json\n[{"old_id":"k1","new_subject":"A","new_predicate":"p","new_object":"o","explanation":"x"}]\n```';
    const result = parseContradictionResponse(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].old_id, 'k1');
  });

  it('returns [] for empty array', () => {
    const result = parseContradictionResponse('[]');
    assert.deepEqual(result, []);
  });

  it('returns [] for invalid JSON', () => {
    const result = parseContradictionResponse('not json at all');
    assert.deepEqual(result, []);
  });

  it('returns [] for non-array JSON', () => {
    const result = parseContradictionResponse('{"key": "value"}');
    assert.deepEqual(result, []);
  });

  it('filters out entries missing required fields', () => {
    const input = JSON.stringify([
      { old_id: 'k1', new_subject: 'A', new_predicate: 'p', new_object: 'o', explanation: 'ok' },
      { old_id: 'k2', new_subject: 'B' }, // missing fields
    ]);
    const result = parseContradictionResponse(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].old_id, 'k1');
  });

  it('returns [] for empty string', () => {
    assert.deepEqual(parseContradictionResponse(''), []);
  });
});

// ── detectContradictions ──────────────────────────────────────────────────

describe('detectContradictions', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  it('returns empty array when no new entries', async () => {
    const result = await detectContradictions([], 'Owner');
    assert.deepEqual(result, []);
  });

  it('returns empty array when no existing knowledge matches', async () => {
    const mockDetectFn = () => {
      throw new Error('Should not be called');
    };
    const result = await detectContradictions(
      [{ subject: 'NonexistentSubject', predicate: 'p', object: 'o' }],
      'Owner',
      { detectFn: mockDetectFn }
    );
    assert.deepEqual(result, []);
  });

  it('detects contradictions using mockDetectFn', async () => {
    // Insert existing knowledge
    const existing = brain.insertKnowledge({
      category: 'preference',
      subject: 'TestUser',
      predicate: 'prefers_language',
      object: 'Python',
    });

    const mockDetectFn = (existingKnowledge, newEntries, ownerName) => {
      assert.ok(existingKnowledge.length >= 1);
      assert.equal(ownerName, 'TestUser');
      return [{
        old_id: existing.id,
        new_subject: 'TestUser',
        new_predicate: 'prefers_language',
        new_object: 'Rust',
        explanation: 'Changed preference from Python to Rust',
      }];
    };

    const result = await detectContradictions(
      [{ subject: 'TestUser', predicate: 'prefers_language', object: 'Rust' }],
      'TestUser',
      { detectFn: mockDetectFn }
    );

    assert.equal(result.length, 1);
    assert.equal(result[0].old_id, existing.id);
    assert.equal(result[0].new_entry.subject, 'TestUser');
    assert.equal(result[0].new_entry.object, 'Rust');
    // Offline pre-check now catches this before mockDetectFn runs
    assert.ok(result[0].explanation.includes('prefers_language'));
  });

  it('handles multiple subjects with mockDetectFn', async () => {
    brain.insertKnowledge({ category: 'preference', subject: 'SubA', predicate: 'likes', object: 'X' });
    brain.insertKnowledge({ category: 'preference', subject: 'SubB', predicate: 'likes', object: 'Y' });

    const mockDetectFn = (existingKnowledge, newEntries, ownerName) => {
      // Return contradiction for SubA only
      if (existingKnowledge.some(k => k.subject === 'SubA')) {
        return [{ old_id: existingKnowledge[0].id, new_subject: 'SubA', new_predicate: 'likes', new_object: 'Z', explanation: 'changed' }];
      }
      return [];
    };

    const result = await detectContradictions(
      [
        { subject: 'SubA', predicate: 'likes', object: 'Z' },
        { subject: 'SubB', predicate: 'likes', object: 'Y' }, // same, no contradiction
      ],
      'Owner',
      { detectFn: mockDetectFn }
    );

    assert.equal(result.length, 1);
    assert.equal(result[0].new_entry.subject, 'SubA');
  });

  it('the LLM call goes through completeForRole with the background role model', async () => {
    brain.insertKnowledge({ category: 'work', subject: 'RoleSubject', predicate: 'works_at', object: 'A' });
    // The model sent is the `background` role's stored `model_defaults` row — with no row the
    // role is refused (RoleModelError) before any call, so seed the row this test resolves.
    const roleModel = 'claude-haiku-4-5-20251001';
    brain.upsertModelProvider({ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-anthropic-key' });
    brain.upsertModelRegistryEntry({
      id: `anthropic-default:${roleModel}`, providerId: 'anthropic-default', modelId: roleModel, displayName: 'Claude Haiku 4.5',
    });
    brain.setModelDefault('background', `anthropic-default:${roleModel}`);
    const calls = [];
    const client = { type: 'anthropic', chat: async (req) => { calls.push(req); return { content: '[]' }; } };
    await detectContradictions(
      [{ category: 'work', subject: 'RoleSubject', predicate: 'lives_in', object: 'Paris' }],
      'Owner',
      { client }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, roleModel);
  });

  it('skips entries with no subject', async () => {
    const mockDetectFn = () => { throw new Error('Should not be called'); };
    const result = await detectContradictions(
      [{ predicate: 'p', object: 'o' }], // no subject
      'Owner',
      { detectFn: mockDetectFn }
    );
    assert.deepEqual(result, []);
  });
});
