'use strict';

// Perm/approval rule tables are read synchronously on the main thread on EVERY approval
// evaluation (listPermRules({}) + the listApprovalRules() Tier-2 fallback in approval-agent).
// Under host CPU oversubscription each such read stalls off-CPU for 200ms+ and wedges the
// event loop. These tables change rarely, so db.js caches the rows with a short TTL and
// invalidates on every write. This test pins the contract:
//   - within TTL, a repeated read is served from cache (a DB row inserted OUT-OF-BAND — i.e.
//     bypassing db.js — is NOT visible, proving no DB read happened on the hit);
//   - every set-changing write (add/remove/bulk/setAlwaysAsk, upsert/toggle/delete) busts the
//     cache so the change is visible on the very next read;
//   - incrementApprovalRuleMatch (order-only) does NOT bust the approval-rules cache;
//   - CTM_*_CACHE_MS=0 disables caching entirely (always fresh).

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

// These module-path variables were
// invisible to the static require graph -- literal specifiers below resolve
// to the exact same files, no behaviour change.

let cleanupFns = [];

function loadFreshDb(env = {}) {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  try { require('../lib/sqlite-driver.js').resetSqliteDriverForTests(); } catch {}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rule-cache-'));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.CTM_DATA_DIR = dir;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const db = require('../db.js');
  tempDb.cloneDb(dir, { name: "ctm.db", dbModule: db });
  return db;
}

afterEach(() => {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  try { require('../lib/sqlite-driver.js').resetSqliteDriverForTests(); } catch {}
  delete process.env.CTM_DATA_DIR;
  delete process.env.CTM_PERM_RULES_CACHE_MS;
  delete process.env.CTM_APPROVAL_RULES_CACHE_MS;
  while (cleanupFns.length) { try { cleanupFns.pop()(); } catch {} }
});

// Insert a perm_rule directly on the handle, bypassing db.js's invalidation. A cached read
// must NOT see it; a read after a real (invalidating) write must.
function rawInsertPermRule(db, rule) {
  db.dbFor('perm_rules').prepare(
    "INSERT OR IGNORE INTO perm_rules (rule, list_type, scope, project) VALUES (?, 'allow', 'global', '__global__')"
  ).run(rule);
}
function rawInsertApprovalRule(db, pattern) {
  db.dbFor('approval_rules').prepare(
    "INSERT INTO approval_rules (pattern, label, enabled) VALUES (?, 'x', 1)"
  ).run(pattern);
}

describe('perm_rules cache', () => {
  it('serves repeated reads from cache and invalidates on writes', () => {
    const db = loadFreshDb({ CTM_PERM_RULES_CACHE_MS: '5000' });
    db.addPermRule({ rule: 'Bash(ls)', listType: 'allow' });

    const first = db.listPermRules({});
    assert.ok(first.some((r) => r.rule === 'Bash(ls)'));

    // Out-of-band insert: a cache hit must not see it.
    rawInsertPermRule(db, 'Bash(cat)');
    const cached = db.listPermRules({});
    assert.equal(cached, first, 'same array reference → served from cache, no DB read');
    assert.ok(!cached.some((r) => r.rule === 'Bash(cat)'), 'out-of-band row invisible while cached');

    // A real write busts the cache; both the invalidating write AND the earlier
    // out-of-band row are now visible.
    db.addPermRule({ rule: 'Bash(rm)', listType: 'allow' });
    const afterWrite = db.listPermRules({});
    assert.notEqual(afterWrite, first, 'fresh array after invalidation');
    assert.ok(afterWrite.some((r) => r.rule === 'Bash(rm)'));
    assert.ok(afterWrite.some((r) => r.rule === 'Bash(cat)'), 'DB re-read picks up all rows');
  });

  it('setAlwaysAsk invalidates the cache', () => {
    const db = loadFreshDb({ CTM_PERM_RULES_CACHE_MS: '5000' });
    db.addPermRule({ rule: 'Bash(ls)', listType: 'allow' });
    db.listPermRules({}); // prime

    db.setAlwaysAsk('Bash(git)', true);
    const afterAlways = db.listPermRules({});
    assert.ok(afterAlways.some((r) => r.rule === 'Bash(git)' && r.always_ask === 1),
      'setAlwaysAsk change is visible immediately (cache busted)');
  });

  it('CTM_PERM_RULES_CACHE_MS=0 disables caching (always fresh)', () => {
    const db = loadFreshDb({ CTM_PERM_RULES_CACHE_MS: '0' });
    db.addPermRule({ rule: 'Bash(ls)', listType: 'allow' });
    db.listPermRules({});
    rawInsertPermRule(db, 'Bash(cat)');
    const fresh = db.listPermRules({});
    assert.ok(fresh.some((r) => r.rule === 'Bash(cat)'), 'no cache → out-of-band row visible');
  });
});

describe('approval_rules list cache', () => {
  it('caches listApprovalRules and invalidates on upsert/toggle/delete', () => {
    const db = loadFreshDb({ CTM_APPROVAL_RULES_CACHE_MS: '5000' });
    const id = db.upsertApprovalRule({ pattern: 'aaa', label: 'a', enabled: true });

    const first = db.listApprovalRules();
    assert.ok(first.some((r) => r.pattern === 'aaa'));

    rawInsertApprovalRule(db, 'bbb');
    const cached = db.listApprovalRules();
    assert.equal(cached, first, 'served from cache');
    assert.ok(!cached.some((r) => r.pattern === 'bbb'), 'out-of-band row invisible while cached');

    db.upsertApprovalRule({ pattern: 'ccc', label: 'c', enabled: true });
    const afterUpsert = db.listApprovalRules();
    assert.ok(afterUpsert.some((r) => r.pattern === 'ccc'));
    assert.ok(afterUpsert.some((r) => r.pattern === 'bbb'), 'DB re-read picks up all rows');

    db.listApprovalRules(); // prime
    db.toggleApprovalRule(id, false);
    const afterToggle = db.listApprovalRules();
    assert.ok(afterToggle.find((r) => r.id === id && r.enabled === 0), 'toggle visible (cache busted)');

    db.listApprovalRules(); // prime
    db.deleteApprovalRule(id);
    const afterDelete = db.listApprovalRules();
    assert.ok(!afterDelete.some((r) => r.id === id), 'delete visible (cache busted)');
  });

  it('incrementApprovalRuleMatch does NOT bust the cache (order-only change)', () => {
    const db = loadFreshDb({ CTM_APPROVAL_RULES_CACHE_MS: '5000' });
    const id = db.upsertApprovalRule({ pattern: 'aaa', label: 'a', enabled: true });
    const first = db.listApprovalRules(); // prime

    rawInsertApprovalRule(db, 'bbb');
    db.incrementApprovalRuleMatch(id); // order-only: must not invalidate
    const stillCached = db.listApprovalRules();
    assert.equal(stillCached, first, 'increment did not bust the cache');
    assert.ok(!stillCached.some((r) => r.pattern === 'bbb'), 'out-of-band row still invisible');
  });
});
