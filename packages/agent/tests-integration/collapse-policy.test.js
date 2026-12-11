'use strict';
/**
 * Item F (multi-agent deep-dive) — conversation collapse policy.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-collapse-'));
process.env.MEMDA_DATA_DIR = TMP_DIR;

let brain;
let policy;

describe('collapse policy (Item F)', () => {
  before(() => {
    brain = require('../brain');
    brain.initDb();
    policy = require('../dispatch/collapse-policy');
  });

  after(() => {
    try { brain.closeDb(); } catch {}
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
    delete process.env.MEMDA_DATA_DIR;
    delete process.env.MEMDA_CONVERSATION_COLLAPSE;
  });

  beforeEach(() => {
    delete process.env.MEMDA_CONVERSATION_COLLAPSE;
    try { brain.setKv(policy.COLLAPSE_KV_KEY, 'main'); } catch {}
  });

  it('defaults to main when no kv or env set', () => {
    try { brain.setKv(policy.COLLAPSE_KV_KEY, ''); } catch {}
    assert.strictEqual(policy.getPolicy(brain), 'main');
  });

  it('main policy returns fallback when no hint', () => {
    const sid = policy.resolveSessionId({ source: 'telegram', fallback: 'main-default', brain });
    assert.strictEqual(sid, 'main-default');
  });

  it('main policy returns sessionIdHint when provided', () => {
    const sid = policy.resolveSessionId({
      source: 'telegram',
      sessionIdHint: 'explicit-session-123',
      fallback: 'fallback',
      brain,
    });
    assert.strictEqual(sid, 'explicit-session-123');
  });

  it('per-source policy returns source-namespaced key', () => {
    policy.setPolicy('per-source', brain);
    const sid = policy.resolveSessionId({ source: 'telegram', fallback: 'fallback', brain });
    assert.strictEqual(sid, 'source:telegram');
  });

  it('per-source policy still honors sessionIdHint', () => {
    policy.setPolicy('per-source', brain);
    const sid = policy.resolveSessionId({
      source: 'telegram',
      sessionIdHint: 'thread-abc',
      brain,
    });
    assert.strictEqual(sid, 'thread-abc');
  });

  it('per-source falls back to default if no source given', () => {
    policy.setPolicy('per-source', brain);
    const sid = policy.resolveSessionId({ fallback: 'no-source-fallback', brain });
    assert.strictEqual(sid, 'no-source-fallback');
  });

  it('env override wins over kv', () => {
    policy.setPolicy('main', brain);
    process.env.MEMDA_CONVERSATION_COLLAPSE = 'per-source';
    const sid = policy.resolveSessionId({ source: 'imessage', fallback: 'fallback', brain });
    assert.strictEqual(sid, 'source:imessage');
  });

  it('setPolicy rejects invalid values', () => {
    assert.throws(() => policy.setPolicy('bogus', brain), /Invalid policy/);
  });

  it('sanitizes source ids defensively', () => {
    policy.setPolicy('per-source', brain);
    const sid = policy.resolveSessionId({ source: '../etc/passwd', brain });
    // Slashes replaced; quote characters stripped
    assert.strictEqual(sid, 'source:.._etc_passwd');
  });

  it('sanitizes quote-shaped source ids', () => {
    policy.setPolicy('per-source', brain);
    const sid = policy.resolveSessionId({ source: `slack"; DROP TABLE--`, brain });
    assert.match(sid, /^source:slack/);
    assert.ok(!sid.includes('"'));
    assert.ok(!sid.includes(';'));
  });

  it('truncates very long source ids', () => {
    policy.setPolicy('per-source', brain);
    const longSource = 'a'.repeat(200);
    const sid = policy.resolveSessionId({ source: longSource, brain });
    // 'source:' (7 chars) + 64 max = 71
    assert.ok(sid.length <= 71, `expected <=71 chars, got ${sid.length}`);
  });
});
