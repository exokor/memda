'use strict';

// Deny-rule hygiene. Brain 'rule' rows that prohibit access to a host must not
// re-advertise that host to every future model turn that loads knowledge into
// context. This suite drives the REAL write path (brain.insertKnowledge, the
// same function the `remember` MCP tool calls — packages/agent/mcp-server.js:342-349)
// and the REAL render path (context-builder's buildEssentialStory, which
// dumps active high-confidence knowledge into "## What I Know About You" for
// every background turn — packages/agent/context/context-builder.js:806-830).
//
// CTM-launched shells inherit CTM_PROCESS_ROLE, which trips brain.js's
// sqlite-owner-guard against a brand-new temp DB. Clear it before requiring
// brain.js (see packages/agent/tests/brain-write-lock-probes.test.js).
delete process.env.CTM_PROCESS_ROLE;

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');
const contextBuilder = require('../context/context-builder.js');

let testDir;
let testDbPath;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rule-hygiene-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

describe('rule-host hygiene', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());
  beforeEach(() => {
    // Each test's rows are scoped by unique hostnames, but keep the table
    // clean between tests for the confidence-ordered render assertions.
    brain.getDb().exec("DELETE FROM knowledge");
  });

  it('prohibition rule naming a host — write path redacts, metadata carries the host, render seam is host-free', () => {
    const HOST = 'blocked-egress.example.invalid';
    const result = brain.insertKnowledge({
      category: 'preference',
      subject: 'user',
      predicate: 'does-not-authorize-network-access-to',
      object: `${HOST} for CTM/Memda local coding sessions or dev instances`,
      confidence: 0.95,
    });
    const row = brain.getKnowledge(result.id);

    assert.equal(row.object.includes(HOST), false, 'stored object must not contain the literal host');
    assert.match(row.object, /\[restricted host\]/);
    assert.ok(row.metadata_json, 'metadata_json must be populated');
    const metadata = JSON.parse(row.metadata_json);
    assert.deepEqual(metadata.restricted_hosts, [HOST]);

    // Drive the REAL context-render seam for rule-class knowledge.
    const rendered = contextBuilder.buildEssentialStory();
    assert.ok(rendered, 'essential-story render must include the stored rule');
    assert.equal(rendered.includes(HOST), false, 'rendered context must contain zero occurrences of the literal denied host');
    assert.match(rendered, /\[restricted host\]/);
  });

  it('the tool-layer refusal still names the host at call time', () => {
    // packages/shared/network/external-network-guard.js's blockedConnectionError is the
    // typed refusal thrown when a tool tries to reach a denied host.
    // This only changes what brain rule rows advertise into context ahead of
    // time; the concrete host must still surface in the refusal the model
    // sees when it actually attempts the call.
    const guardPath = path.join(__dirname, '..', '..', 'shared', 'network', 'external-network-guard.js');
    const guard = require(guardPath);
    assert.equal(typeof guard.createExternalNetworkPolicy, 'function');

    const policy = guard.createExternalNetworkPolicy({ CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: '' });
    assert.equal(policy.allows('blocked-egress.example.invalid'), false, 'a denied host must still be rejected by the tool-layer policy');

    // blockedConnectionError() (the refusal thrown at call time) is not
    // exported — it's a module-private helper. Assert
    // against its source directly: it must interpolate the concrete
    // normalized host into both the message and error.host, so the model
    // still sees the real hostname in the tool-call failure even though the
    // brain rule that warned it about the host ahead of time
    // no longer names it.
    const guardSource = fs.readFileSync(guardPath, 'utf8');
    const blockedFnMatch = guardSource.match(/function blockedConnectionError\([\s\S]*?\n}/);
    assert.ok(blockedFnMatch, 'blockedConnectionError() must still exist in the merged code');
    const blockedFnSource = blockedFnMatch[0];
    assert.match(blockedFnSource, /\$\{target\}/, 'refusal message must interpolate the concrete host');
    assert.match(blockedFnSource, /error\.host\s*=\s*target/, 'refusal error must carry the concrete host on .host');
  });

  it('classification boundary: non-prohibition "reference" knowledge with a URL is left unchanged', () => {
    const HOST = 'docs.example.invalid';
    const result = brain.insertKnowledge({
      category: 'technical',
      subject: 'memda-architecture',
      predicate: 'documented-at',
      object: `https://${HOST}/architecture`,
      confidence: 0.9,
    });
    const row = brain.getKnowledge(result.id);
    assert.ok(row.object.includes(HOST), 'reference rows must keep their URL prose as-is');
    assert.equal(row.metadata_json, null);
  });

  it('classification boundary: a rule row with a host but no prohibition-intent wording is left unchanged', () => {
    const HOST = 'status.example.invalid';
    const result = brain.insertKnowledge({
      category: 'preference',
      subject: 'user',
      predicate: 'checks-uptime-at',
      object: `${HOST} every morning`,
      confidence: 0.9,
    });
    const row = brain.getKnowledge(result.id);
    assert.ok(row.object.includes(HOST), 'no prohibition-intent wording => no redaction');
    assert.equal(row.metadata_json, null);
  });

  it('flag off (MEMDA_RULE_HOST_HYGIENE=0): write path is byte-identical to the pre-change behavior', () => {
    const prev = process.env.MEMDA_RULE_HOST_HYGIENE;
    process.env.MEMDA_RULE_HOST_HYGIENE = '0';
    try {
      const HOST = 'blocked-egress.example.invalid';
      const result = brain.insertKnowledge({
        category: 'preference',
        subject: 'user',
        predicate: 'does-not-authorize-network-access-to',
        object: `${HOST} for CTM/Memda local coding sessions or dev instances`,
        confidence: 0.95,
      });
      const row = brain.getKnowledge(result.id);
      assert.ok(row.object.includes(HOST), 'flag off must store prose as-is (this reproduces the pre-change defect)');
      assert.equal(row.metadata_json, null);
    } finally {
      if (prev === undefined) delete process.env.MEMDA_RULE_HOST_HYGIENE;
      else process.env.MEMDA_RULE_HOST_HYGIENE = prev;
    }
  });

  it('migration 54: rewrites the 6 rule-row shapes, is idempotent, and leaves unrelated rows untouched', () => {
    // Fixtures mirror the predicates/objects this migration targets,
    // with hosts swapped to .example.invalid.
    const HOST = 'blocked-egress.example.invalid';
    const ruleRowShapes = [
      { predicate: 'does-not-authorize-network-access-to', object: `${HOST} for CTM/Memda local coding sessions or dev instances` },
      { predicate: 'must-not-fetch', object: `never access ${HOST} from a background turn` },
      { predicate: 'denies-access-to', object: `the host ${HOST} is not authorized for tool use` },
      { predicate: 'prohibits-connections-to', object: `${HOST} — codex approval spam originates here` },
      { predicate: 'not-authorized-for', object: `network egress to ${HOST}` },
      { predicate: 'avoids-fetching-from', object: `https://${HOST}/api in any dev/test stack` },
      // Edge shape: the HOST is the SUBJECT, and the
      // intent word is "denylisted" (neither predicate nor object holds a
      // hostname). Edge case the first detector missed.
      { subject: HOST, predicate: 'is denylisted for', object: 'CTM development, testing, browser automation, and research' },
    ];
    const ids = ruleRowShapes.map((shape) => brain.insertKnowledge({
      category: 'preference',
      subject: shape.subject || 'user',
      predicate: shape.predicate,
      object: shape.object,
      confidence: 0.9,
    }).id);
    // These rows were inserted with the write-path guard live, so they're
    // already redacted; force them back to raw prose the way a pre-change DB
    // would hold them, to exercise the one-shot migration itself.
    const db = brain.getDb();
    const raw = db.prepare("UPDATE knowledge SET category = 'rule', subject = ?, object = ?, metadata_json = NULL WHERE id = ?");
    ruleRowShapes.forEach((shape, i) => raw.run(shape.subject || 'user', shape.object, ids[i]));

    const unrelated = brain.insertKnowledge({
      category: 'work',
      subject: 'user',
      predicate: 'prefers',
      object: `dark mode, and also mentions ${HOST} in passing without prohibition wording`,
      confidence: 0.9,
    });

    // Run the migration directly against the raw better-sqlite3 handle,
    // exactly as runMigrations would during ensureSchema().
    const migrate = brain.__testing.__wp7RunMigration54ForTest;
    assert.equal(typeof migrate, 'function', 'brain.js must export a test hook for migration 54');
    migrate(db);

    for (const id of ids) {
      const row = brain.getKnowledge(id);
      assert.equal(row.object.includes(HOST), false, `row ${id} object must be migrated`);
      assert.equal(String(row.subject || '').includes(HOST), false, `row ${id} subject must be migrated`);
      assert.ok(row.metadata_json, `row ${id} must carry metadata after migration`);
      assert.deepEqual(JSON.parse(row.metadata_json).restricted_hosts, [HOST]);
    }

    const unrelatedRow = brain.getKnowledge(unrelated.id);
    assert.ok(unrelatedRow.object.includes(HOST), 'non-rule row is untouched by the migration');
    assert.equal(unrelatedRow.metadata_json, null);

    // Second run: no-op.
    const before = ids.map((id) => brain.getKnowledge(id));
    migrate(db);
    const afterRows = ids.map((id) => brain.getKnowledge(id));
    assert.deepEqual(afterRows, before, 'second migration run must be a no-op');
  });
});
