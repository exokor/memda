'use strict';

/**
 * The member-outcome ledger under sustained concurrent recording and a FAILING writer.
 *
 * 1,000 bursts of 16 member outcomes each (16,000 outcomes total; half the members refused
 * with a random code, half of those codes deliberately OUTSIDE the closed list), flushed
 * repeatedly by a writer that rejects every 3rd flush. After a final successful flush:
 *   * sum(calls) == 16,000 EXACTLY (a lost delta or a double-written retry both show up here);
 *   * every distinct `code` value is in the closed list ∪ {'other'} (bounded key space).
 *
 * The writer is the REAL brain store over a `:memory:` handle, so "written exactly once" is the
 * store's own additive ON CONFLICT upsert, not a test-local counter. No server, no port, no sleep,
 * no live data dir; the pseudo-random codes come from a seeded generator, so a failure is
 * reproducible.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const usage = require('../lib/mcp-usage');
const createMcpUsageStore = require('../brain/mcp-usage-store');
const { ensureMcpToolOutcomesSchema, ensureMemoryReadMemberOutcomesSchema } = require('../brain/mcp-usage-schema');

const BURSTS = 1000;
const MEMBERS = 16;
const REFUSED_MEMBERS = 8;
const FLUSH_EVERY = 20;
const OPERATION = 'memory.search';

const LEGACY_DDL = `
  CREATE TABLE IF NOT EXISTS mcp_tool_usage (
    day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool, client));
`;

// The closed code vocabulary — everything else must arrive as `other`.
const CLOSED_CODES = [
  '', 'internal_caller_proof_required', 'loopback_required', 'memda_token_unconfigured',
  'memda_token_invalid', 'memda_token_required', 'population_read_failed', 'population_read_timeout',
  'population_read_source_unknown', 'population_read_unavailable', 'member_deadline', 'member_unavailable',
  'machine_unreachable', 'hub_unreachable', 'hub_grant_required', 'relay_unsupported', 'op_unknown',
].filter(Boolean);

/** A seeded LCG: reproducible "random" codes without depending on Math.random's sequence. */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe('member-outcome ledger under stress', () => {
  it('16,000 interleaved outcomes survive a writer that rejects every 3rd flush', async () => {
    const db = new Database(':memory:');
    db.exec(LEGACY_DDL);
    ensureMcpToolOutcomesSchema(db);
    ensureMemoryReadMemberOutcomesSchema(db);
    const store = createMcpUsageStore({ getDb: () => db });

    let attempts = 0;
    let rejections = 0;
    usage.setUsageWriter(async (legacy, outcomes, members) => {
      attempts += 1;
      if (attempts % 3 === 0) {
        rejections += 1;
        // Rejected BEFORE any write: the merge-back path is what must conserve these deltas.
        throw new Error('writer rejected');
      }
      return store.upsertMcpToolUsage(legacy, outcomes, members);
    });

    const random = makeRandom(0x2f17);
    const members = Array.from({ length: MEMBERS }, (_unused, index) => `peer-${index}`);
    // Which members are refused and with WHICH code is fixed per member, so the expected key space
    // is knowable; the refusals are what the ledger must collapse into bounded keys.
    const codes = members.map((_member, index) => {
      if (index >= REFUSED_MEMBERS) return '';
      // Half the refused members get a real code, half an invented one that is NOT in the list.
      return index % 2 === 0
        ? CLOSED_CODES[Math.floor(random() * CLOSED_CODES.length)]
        : `zz_${Math.floor(random() * 1e9).toString(36)}`;
    });

    for (let burst = 0; burst < BURSTS; burst += 1) {
      for (let index = 0; index < MEMBERS; index += 1) {
        const refused = index < REFUSED_MEMBERS;
        usage.recordMemberOutcome({
          operation: OPERATION,
          member: members[index],
          role: index === MEMBERS - 1 ? 'home' : 'peer',
          outcome: refused ? (random() < 0.5 ? 'refused' : 'timeout') : (random() < 0.5 ? 'ok' : 'empty'),
          code: refused ? codes[index] : '',
          ms: Math.floor(random() * 500),
        });
      }
      if (burst % FLUSH_EVERY === 0) {
        try {
          await usage.flushNow();
        } catch {
          /* expected: this flush was the writer's own rejection — the deltas are merged back and the next flush carries them */
        }
      }
    }

    // The FINAL flush must succeed: retry until one does and nothing is left pending.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await usage.flushNow();
      } catch {
        /* expected: still a rejected attempt — retried below */
      }
      if (usage.peekMemberOutcomeDeltas().length === 0) break;
    }
    assert.deepEqual(usage.peekMemberOutcomeDeltas(), [], 'nothing is left unwritten after the final successful flush');
    assert.ok(rejections > 0, `the writer really did reject (${rejections} of ${attempts} attempts)`);
    assert.ok(attempts >= FLUSH_EVERY, `the run really did flush repeatedly (${attempts} attempts)`);

    const total = db.prepare('SELECT COALESCE(SUM(calls), 0) AS calls FROM memory_read_member_outcomes').get().calls;
    assert.equal(total, BURSTS * MEMBERS, 'every one of the 16,000 outcomes was written exactly once');

    const distinctCodes = db.prepare('SELECT DISTINCT code FROM memory_read_member_outcomes ORDER BY code').all().map((row) => row.code);
    const allowed = new Set([...CLOSED_CODES, '', 'other']);
    assert.deepEqual(distinctCodes.filter((code) => !allowed.has(code)), [], 'no code outside the closed set ∪ {other}');
    assert.ok(distinctCodes.includes('other'), 'the invented out-of-list codes were stored as `other`, not verbatim');
    assert.ok(distinctCodes.length < MEMBERS + 1, `the key space stayed bounded (${distinctCodes.length} distinct codes)`);

    // Per-member conservation: each member contributed exactly one burst per iteration.
    const perMember = db.prepare('SELECT member, SUM(calls) AS calls FROM memory_read_member_outcomes GROUP BY member ORDER BY member').all();
    assert.deepEqual(perMember.map((row) => row.calls), members.map(() => BURSTS));
    assert.deepEqual(perMember.map((row) => row.member), [...members].sort());
    db.close();
  });
});
