'use strict';

// Integration acceptance contracts. Registered ONCE from
// tests-integration/mcp-session-memory.test/parts/02-register-scoped.js — no new `.test.js` entry and
// no second runner wiring, exactly like the recall-integrity contracts beside it.
//
// Everything here drives the REAL tool path (`executeTool` → lib/agent-memory-tools.js → the real
// owner write/read door → the real recall SQL). The CTM scope client is the part's own MOCK, so the
// ONLY thing under test is what the tool layer and the store do with a trusted portable identity.
//
// The two repository axes this file exercises are DIFFERENT strings on purpose:
//   REPO     — the caller's LOCAL Git identity (this machine's checkout);
//   PORTABLE — the portable identity derived from an explicit host registration + the actual remote.
// They must never be aliases of one another, and neither may be reachable through the other's proof.

const fs = require('node:fs');
const path = require('node:path');

function registerAgentMemoryPortableContracts({
  test, assert, S, scopeRow, setScope, record, read, recall,
  ownerMemory, evidenceFor, note, SESSION, REPO, getTestDir,
}) {
  const PORTABLE = 'memory-repository:v1:portable-aaaa';
  const OTHER_PORTABLE = 'memory-repository:v1:portable-bbbb';
  const OTHER_REPO = '/repo/other-checkout';
  // A dual-axis trusted answer: the local identity AND the portable identity, both proved.
  const dualAxis = (over = {}) => scopeRow({ repository_id: REPO, memory_repository_id: PORTABLE, ...over });

  S.describe('portable repository identity', () => {
    test('MCP: a trusted portable scope is forwarded; a malformed one refuses the whole scope', async () => {
      const memoryId = ownerMemory();
      setScope(() => dualAxis());
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok', JSON.stringify(stored));
      // The NEW note defaults to the PORTABLE identity, not to the local one.
      const row = S.brain.getKnowledge(stored.id);
      assert.equal(JSON.parse(row.metadata_json).agent_memory.scope.id, PORTABLE);

      // Strict validation: a non-string, a blank, a padded and an over-long portable value are ALL
      // refused outright (no coercion, no trimming into a valid prefix) — the caller never reaches a
      // private read.
      for (const bad of [7, {}, [], '', '   ', ` ${PORTABLE}`, 'x'.repeat(1025)]) {
        setScope(() => dualAxis({ memory_repository_id: bad }));
        const refused = await recall({ query: 'indentation preference' });
        assert.equal(refused.status, 'degraded', JSON.stringify(bad));
        assert.equal(refused.reason, 'scope_unavailable', JSON.stringify(bad));
        assert.equal(refused.prompt_context, '', JSON.stringify(bad));
      }
      // `null` and an absent axis are both legitimate: the local identity alone still serves the LOCAL
      // note, and the portable-scoped note is simply not this caller's.
      setScope(() => scopeRow({ memory_repository_id: null }));
      const local = await recall({ query: 'indentation preference' });
      assert.equal(local.included_ids.includes(stored.id), false, 'a null portable axis never inherits the portable note');
      setScope(() => dualAxis());
    });

    test('MCP: a rebind across the await refuses, and the portable axis is never taken from an argument', async () => {
      const memoryId = ownerMemory();
      // The FIRST resolution answers PORTABLE, the SECOND answers another portable identity: the
      // caller must not receive context it was only eligible for before the state changed.
      const answers = [dualAxis(), dualAxis({ memory_repository_id: OTHER_PORTABLE })];
      setScope(() => answers.shift() || dualAxis());
      const changed = await recall({ query: 'indentation preference' });
      assert.equal(changed.status, 'refused');
      assert.equal(changed.reason, 'scope_changed');
      assert.equal(changed.prompt_context, '');

      // A model-supplied repository argument is inert: the write is scoped by the TRUSTED answer only.
      setScope(() => dualAxis());
      const forged = await record({
        action: 'remember', note: note(), evidence: evidenceFor(memoryId),
        repository_id: OTHER_REPO, memory_repository_id: OTHER_PORTABLE,
      });
      assert.equal(forged.status, 'ok', JSON.stringify(forged));
      assert.equal(JSON.parse(S.brain.getKnowledge(forged.id).metadata_json).agent_memory.scope.id, PORTABLE);
    });

    test('MCP: the portable note is visible through its own binding and invisible to an unrelated one', async () => {
      const memoryId = ownerMemory();
      setScope(() => dualAxis());
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok', JSON.stringify(stored));
      const full = await read({ id: stored.id });
      assert.equal(full.status, 'ok');
      assert.equal(full.note.scope.id, PORTABLE);
      const recalled = await recall({ query: 'indentation preference' });
      assert.equal(recalled.included_ids.includes(stored.id), true);

      // A DIFFERENT registered repository on this same machine (another portable identity, another
      // local common dir) sees neither the note nor a citation of it.
      setScope(() => scopeRow({ repository_id: OTHER_REPO, memory_repository_id: OTHER_PORTABLE }));
      const foreign = await read({ id: stored.id });
      assert.equal(foreign.found, false, JSON.stringify(foreign));
      assert.equal((await recall({ query: 'indentation preference' })).included_ids.includes(stored.id), false);
      setScope(() => dualAxis());
    });

    test('a correction with an OMITTED scope resolves to the ACTUAL canonical target', async () => {
      const memoryId = ownerMemory();
      setScope(() => dualAxis());
      const stored = await record({ action: 'remember', note: note(), evidence: evidenceFor(memoryId) });
      assert.equal(stored.status, 'ok', JSON.stringify(stored));

      // The corrected assertion is a DIFFERENT complete paragraph of a second owner source, so the
      // correction is a real revision rather than an identical replay.
      const second = 'I prefer two-space indents in this repository.';
      const secondSource = ownerMemory(second);
      // No `scope` in the payload at all: the owner reads the row it just proved eligible and uses that
      // row's OWN scope (the portable identity), instead of the tool layer guessing an axis.
      const corrected = await record({
        action: 'correct', id: stored.id, expected_revision: 1,
        note: { key: 'tabs-vs-spaces', type: 'preference', summary: second, body: second, why: null, how_to_apply: null },
        evidence: evidenceFor(secondSource),
      });
      assert.equal(corrected.status, 'ok', JSON.stringify(corrected));
      assert.equal(corrected.changed, true);
      assert.equal(JSON.parse(S.brain.getKnowledge(corrected.id).metadata_json).agent_memory.scope.id, PORTABLE);

      // A SUPPLIED foreign scope is still explicitly checked and refused.
      const foreignScope = await record({
        action: 'correct', id: corrected.id, expected_revision: 2,
        note: { key: 'tabs-vs-spaces', type: 'preference', summary: second, body: second, why: null, how_to_apply: null, scope: { kind: 'repository', id: OTHER_PORTABLE } },
        evidence: evidenceFor(secondSource),
      });
      assert.equal(foreignScope.status, 'refused');
      assert.equal(foreignScope.reason, 'scope_not_permitted');
      // A stale revision is unchanged: the gate runs before any scope default can hide it.
      const stale = await record({
        action: 'correct', id: corrected.id, expected_revision: 99,
        note: { key: 'tabs-vs-spaces', type: 'preference', summary: second, body: second, why: null, how_to_apply: null },
        evidence: evidenceFor(secondSource),
      });
      assert.equal(stale.status, 'refused');
      assert.equal(stale.reason, 'stale_revision');
    });

    test('native proof stays LOCAL — a native document is never reachable through the portable id', async () => {
      const ingest = require('../../loops/ingest');
      const ClaudeMemoryAdapter = require('../../adapters/claude-memory');
      const claudeRoot = path.join(getTestDir(), 'claude-portable');
      const ns = 'native-portable';
      const memDir = path.join(claudeRoot, 'projects', ns, 'memory');
      fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(path.join(memDir, 'wp4-native.md'),
        '---\nname: wp4-native\ndescription: Portable facts\nmetadata:\n  type: feedback\n---\n\nRule.\n\n**Why:** reviews stall.\n\n**How to apply:** split commits.\n');
      await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] })]);
      const nativeId = S.brain.getDb()
        .prepare("SELECT id FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = 'wp4-native' AND status = 'active'").get().id;

      // The binding names the caller's LOCAL repository — the only spelling the native proof accepts —
      // even though the identity as a whole is dual-axis.
      const bindingFor = (repository) => ({ version: 1, bindings: [{ source: 'claude-memory', project: ns, namespaces: [ns], repository_id: repository, project_paths: [claudeRoot], roots: [claudeRoot] }] });
      setScope(() => dualAxis({ native_memory: bindingFor(REPO) }));
      const admitted = await read({ id: nativeId });
      assert.equal(admitted.status, 'ok', JSON.stringify(admitted));
      assert.equal(admitted.note.provenance, 'derived-document');

      // The very same identity, with the binding claiming the PORTABLE id instead: the binding is not
      // this caller's native storage, so the document is not reachable at all.
      setScope(() => dualAxis({ native_memory: bindingFor(PORTABLE) }));
      const throughPortable = await read({ id: nativeId });
      assert.equal(throughPortable.found, false, 'a portable id can never prove a raw local file');
      assert.notEqual(throughPortable.status, 'ok');
    });

    test('a native correction with an OMITTED scope resolves to its LOCAL native scope', async () => {
      const ingest = require('../../loops/ingest');
      const ClaudeMemoryAdapter = require('../../adapters/claude-memory');
      const claudeRoot = path.join(getTestDir(), 'claude-portable-fix');
      const ns = 'native-portable-fix';
      const memDir = path.join(claudeRoot, 'projects', ns, 'memory');
      fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(path.join(memDir, 'wp4-fix.md'),
        '---\nname: wp4-fix\ndescription: Correction facts\nmetadata:\n  type: feedback\n---\n\nRule.\n\n**Why:** reviews stall.\n\n**How to apply:** split commits.\n');
      await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] })]);
      const nativeId = S.brain.getDb()
        .prepare("SELECT id FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = 'wp4-fix' AND status = 'active'").get().id;
      setScope(() => dualAxis({
        native_memory: { version: 1, bindings: [{ source: 'claude-memory', project: ns, namespaces: [ns], repository_id: REPO, project_paths: [claudeRoot], roots: [claudeRoot] }] },
      }));

      // The correction cites its own new owner evidence (the native document is never user evidence),
      // and OMITS the scope: the owner resolves it from the native row's actual LOCAL eligibility.
      const memoryId = ownerMemory('I prefer squash merges in this repository.');
      const fixed = await record({
        action: 'correct', id: nativeId, expected_revision: 1,
        note: { key: 'portable-native-fix', type: 'preference', summary: 'I prefer squash merges in this repository.', body: 'I prefer squash merges in this repository.', why: null, how_to_apply: null },
        evidence: evidenceFor(memoryId),
      });
      assert.equal(fixed.status, 'ok', JSON.stringify(fixed));
      assert.equal(fixed.provenance, 'derived-document');
      const storedScope = JSON.parse(S.brain.getKnowledge(fixed.id).metadata_json).agent_memory.scope;
      assert.deepEqual(storedScope, { kind: 'repository', id: REPO }, 'a native correction resolves to the LOCAL identity');
    });
  });
}

module.exports = { registerAgentMemoryPortableContracts };
