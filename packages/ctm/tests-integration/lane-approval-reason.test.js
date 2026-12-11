'use strict';

// The lane-goal half of the launcher head rule is already true; only the
// launcher head rule remains, covered by
// the launcher-head block at the end of this file.
//
// Every runtime approval row (ctm_runtime_approvals) that ends as ask/park/escalate
// must carry `reason_code` and the deciding actor, taken from the verdict object
// decideApproval already returns. The actor's column is `decision_actor`: this
// table reserves `decided_by` as a legacy payload-v1 marker (the boot rebuild in
// db/parts/04-runtime-kernel.js and the conversation-storage v2 prohibited-column
// list), so the record-level `decidedBy`/`decided_by` aliases map onto it. Both
// writers are driven here against a REAL
// database (the shared temp-db fixture), never a stub store:
//   1. Claude  — server/parts/30-wait-state.js `_parkHookApproval`
//   2. Codex   — the shadow-approver scrape's own runtime-approval record, opened by
//                lib/runtime-approval-recorder.js `recordRuntimeApprovalRequested`
//                and stamped at escalation by `stampEscalationReason`.
// a row written BEFORE this change keeps NULLs, and the readers tolerate it.

const test = require('node:test');
const assert = require('node:assert/strict');

const { withClonedDb } = require('../tests/helpers/temp-db');
const S = require('../server/state');
const waitState = require('../server/parts/30-wait-state');
const runtimeApprovals = require('../lib/runtime-approval-recorder');
const storeV2 = require('../lib/runtime-approval-store-v2');
const wsOutbound = require('../server/parts/01-ws-outbound');
const terminalTail = require('../server/parts/28-terminal-tail');
const cachedSnapshot = require('../server/parts/35-cached-snapshot');

const CORE = 'core';

function selectRows(dbModule, where = '1 = 1', args = []) {
  return dbModule.getDomainDb(CORE)
    .prepare(`SELECT * FROM ctm_runtime_approvals WHERE ${where} ORDER BY requested_at_ms`)
    .all(...args);
}

// The verdict shape decideApproval() returns for a parked/escalated command
// (approval-agent.js ~:2521-2755 — five gates, field names `decidedBy`/`reasonCode`).
const PARKED_VERDICT = Object.freeze({
  decision: 'ask',
  terminal: true,
  decidedBy: 'verifier',
  reasonCode: 'verifier_offgoal_side_effect',
  riskLevel: 'high',
  reason: 'Off-goal side effect — escalated for review.',
  label: 'Review: Bash command',
});

function stakeoutServerState(dbModule) {
  const saved = {};
  const keys = [
    'dbModule', 'runtimeApprovals', 'approvalAgent', 'approvalHook', 'escalationGroupKeyForRow',
    '_hookApprovalPark', '_hookParkDecisionRow', '_getAutoApprovalBuffer', 'publishApprovalAttention',
    '_recordStatusEvidence', 'STATUS_EVIDENCE', 'HOOK_PARK_DEADLINE_MS', 'sessions', '_waitStateFp',
    'serverConfig',
  ];
  for (const key of keys) saved[key] = S[key];
  // server.js normally installs the wait-state fingerprint store at boot; the
  // park raises the card through it, so a standalone call needs the same shape.
  S._waitStateFp = { set: () => {}, get: () => null, deleteGeneration: () => {} };
  S.serverConfig = {};
  S.dbModule = dbModule;
  S.runtimeApprovals = runtimeApprovals;
  S.approvalAgent = { escalationCommandParts: () => ({ title: 'Review: Bash command', signature: 'bash' }) };
  S.approvalHook = { escalationRecordFromPark: () => ({ commandSummary: 'Review', toolName: 'Bash' }) };
  S.escalationGroupKeyForRow = () => '';
  S._hookApprovalPark = { park: () => Promise.resolve('ask') };
  S._hookParkDecisionRow = new Map();
  S._getAutoApprovalBuffer = () => ({});
  S.publishApprovalAttention = () => ({ seq: 0, state: null });
  S._recordStatusEvidence = () => {};
  S.STATUS_EVIDENCE = { AGENT_WAITING: 'agent_waiting' };
  S.HOOK_PARK_DEADLINE_MS = 1000;
  S.sessions = new Map();
  const savedWs = wsOutbound.recordSessionDiagnostic;
  const savedTerminal = terminalTail.broadcastToSession;
  const savedSnapshot = cachedSnapshot._markTerminalLifecycleChanged;
  wsOutbound.recordSessionDiagnostic = () => {};
  terminalTail.broadcastToSession = () => {};
  cachedSnapshot._markTerminalLifecycleChanged = () => {};
  return () => {
    for (const key of keys) S[key] = saved[key];
    wsOutbound.recordSessionDiagnostic = savedWs;
    terminalTail.broadcastToSession = savedTerminal;
    cachedSnapshot._markTerminalLifecycleChanged = savedSnapshot;
  };
}

test('a parked hook approval row carries reason_code and decided_by (Claude hook park)', async () => {
  await withClonedDb(async () => {
    const dbModule = require('../db');
    const restore = stakeoutServerState(dbModule);
    try {
      const session = { id: 'lane-appr-claude-park', clients: [] };
      await waitState._parkHookApproval(
        session,
        { toolName: 'Bash', command: 'node scripts/land.js submit --json', warning: '' },
        PARKED_VERDICT,
        'Review: Bash command',
      );
      const rows = selectRows(dbModule);
      assert.equal(rows.length, 1, 'exactly one runtime-approval row for the parked prompt');
      assert.equal(rows[0].status, 'pending');
      assert.equal(rows[0].reason_code, PARKED_VERDICT.reasonCode, 'reason_code comes from the verdict');
      // The actor's PHYSICAL column is `decision_actor`: ctm_runtime_approvals reserves
      // `decided_by` as a legacy payload-v1 marker (see COLUMN_MIGRATIONS in
      // lib/runtime-approval-store-v2.js). Readers still see `decidedBy`/`decided_by`
      // through storeV2.parseRow / listRuntimeApprovals.
      assert.equal(rows[0].decision_actor, PARKED_VERDICT.decidedBy, 'decision_actor comes from the verdict');
      assert.equal(storeV2.parseRow(rows[0]).decidedBy, PARKED_VERDICT.decidedBy);
    } finally {
      restore();
    }
  });
});

test('an escalated shadow approval row carries reason_code and decided_by (Codex shadow scrape)', async () => {
  await withClonedDb(async () => {
    const dbModule = require('../db');
    // The shadow scrape opens the episode row BEFORE the five-gate kernel answers
    // (lib/shadow-approval-episode-registry.js begin -> persistRequested), then
    // server/approvals.js's escalated branch stamps the verdict onto that same row.
    const approvalId = 'shadow-approval:codex:1';
    const ctmSessionId = 'lane-appr-codex-escalated';
    runtimeApprovals.recordRuntimeApprovalRequested(dbModule, {
      approvalId,
      ctmSessionId,
      adapter: 'codex',
      source: 'shadow-approver:recheck',
      fingerprint: 'fp-1',
      toolName: 'Bash command',
      prompt: 'bash scripts/reconcile.sh --apply',
      riskLevel: 'medium',
    });
    const opened = selectRows(dbModule, 'approval_id = ?', [approvalId]);
    assert.equal(opened.length, 1, 'the opening write is the row this verdict is attached to');
    assert.equal(opened[0].reason_code, null, 'still unset before the verdict exists');
    assert.equal(opened[0].decision_actor, null);

    runtimeApprovals.stampEscalationReason(
      dbModule,
      { decision: 'escalated', reasonCode: 'policy_ask', decidedBy: 'heuristic' },
      { approvalId, ctmSessionId },
    );

    const rows = selectRows(dbModule, 'approval_id = ?', [approvalId]);
    assert.equal(rows.length, 1, 'the escalation stamps the SAME row — never a second one');
    assert.equal(rows[0].reason_code, 'policy_ask');
    assert.equal(rows[0].decision_actor, 'heuristic');
    assert.equal(rows[0].status, 'pending', 'non-terminal: the human still owns an escalated decision');
    assert.equal(rows[0].phase, 'received');
    assert.equal(rows[0].resolved_at_ms, 0);
  });
});

test('a row written before this change keeps NULL reason_code/decision_actor and reads without error', async () => {
  await withClonedDb(async () => {
    const dbModule = require('../db');
    dbModule.getDomainDb(CORE).prepare(`
      INSERT INTO ctm_runtime_approvals (approval_id, ctm_session_id, status, requested_at_ms, updated_at_ms)
      VALUES ('legacy-pre-r0', 'legacy-session', 'pending', 1, 1)
    `).run();
    const raw = dbModule.getDomainDb(CORE)
      .prepare('SELECT * FROM ctm_runtime_approvals WHERE approval_id = ?').get('legacy-pre-r0');
    assert.equal(raw.reason_code, null);
    assert.equal(raw.decision_actor, null);
    assert.equal(raw.decided_by, undefined, 'the reserved legacy-payload name is not a column on this table');

    const parsed = storeV2.parseRow(raw);
    assert.equal(parsed.reasonCode, '');
    assert.equal(parsed.reason_code, '');
    assert.equal(parsed.decidedBy, '');
    assert.equal(parsed.decided_by, '');

    const listed = dbModule.listRuntimeApprovals('legacy-session', 'pending', 10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].reasonCode, '');
    assert.equal(listed[0].decidedBy, '');
  });
});

// The regression this file's column name must never re-introduce: two boot authorities
// read any of these names on ctm_runtime_approvals as proof the table is still the legacy
// payload-v1 shape. tools/conversation-storage-v2-migration.js `_prohibitedColumns('ctm')`
// then reports `prohibited_columns`, which is RERUN_CLASS for the conversation-storage
// service entry (a second boot re-runs the whole v2 migration instead of
// `skipped: 'already_complete'`), and db/parts/04-runtime-kernel.js
// `_rebuildRuntimeKernelPayloadTablesV2` rebuilds the table, copying only the eight
// identity/timestamp columns — silently dropping the value on every boot.
test('the new ctm_runtime_approvals columns never reuse a reserved legacy-payload name', () => {
  const store = require('../lib/runtime-approval-store-v2');
  const reserved = ['source_event_id', 'prompt', 'tool_name', 'decision', 'decided_by', 'metadata_json'];
  const declared = `${store.SCHEMA_COLUMNS_SQL}\n${store.COLUMN_MIGRATIONS.join('\n')}`;
  for (const name of reserved) {
    assert.doesNotMatch(declared, new RegExp(`(^|[^a-z_])${name}\\s+(TEXT|INTEGER)`, 'm'),
      `ctm_runtime_approvals must not declare the reserved column ${name}`);
    assert.doesNotMatch(String(store.UPSERT_SQL), new RegExp(`[^a-z_]${name}\\s*=`),
      `the upsert must not write the reserved column ${name}`);
  }
  assert.match(declared, /reason_code TEXT/);
  assert.match(declared, /decision_actor TEXT/);
});

test('a later write without a reason keeps the stamped reason_code/decision_actor', () => {
  const store = require('../lib/runtime-approval-store-v2');
  const sql = String(store.UPSERT_SQL);
  // A NULL excluded value (a later episode write that carries no verdict) must never erase the stamp.
  assert.match(sql, /reason_code = COALESCE\(excluded\.reason_code, ctm_runtime_approvals\.reason_code\)/);
  assert.match(sql, /decision_actor = COALESCE\(excluded\.decision_actor, ctm_runtime_approvals\.decision_actor\)/);
  assert.match(sql, /excluded\.reason_code IS NOT NULL AND ctm_runtime_approvals\.reason_code IS NOT excluded\.reason_code/);
  assert.match(sql, /excluded\.decision_actor IS NOT NULL AND ctm_runtime_approvals\.decision_actor IS NOT excluded\.decision_actor/);
});

// ---- folded from tests-integration/approval-launcher-head.test.js ----
// Kept in its own block so its module-scope names stay private to these cases.
{

// The
// repo launcher `"$(bash tools/node-bin.sh)"` prints the PINNED node, so as a clause's
// LEADING command head it means `node …` and must classify exactly like it. The rule
// fires only when the clause's directory (session cwd / worktreeRoot / projectRoot,
// or a preceding literal `cd` target) is a directory that really contains
// tools/node-bin.sh. It is TEXT ONLY: nothing is executed, no other substitution is
// evaluated. See normalizeLauncherHead in approval-agent.js.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { normalizeLauncherHead, reviewWithHeuristics, LAUNCHER_REL: REL } = require('../approval-agent');
// Every launcher string is built from the module's ONE path constant, so the OSS export's path map
// (which rewrites that literal) keeps the source, the fixture and these cases consistent.
const { createClauseScopeWalker } = require('../lib/approval-scope');

// Scratch roots — never in-tree. REPO is a "repo" (holds tools/node-bin.sh),
// PLAIN is an ordinary directory.
const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launcher-repo-'));
const PLAIN = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launcher-plain-'));
fs.mkdirSync(path.dirname(path.join(REPO, REL)), { recursive: true });
fs.writeFileSync(path.join(REPO, REL), '#!/bin/sh\nexit 0\n');
after(() => {
  fs.rmSync(REPO, { recursive: true, force: true });
  fs.rmSync(PLAIN, { recursive: true, force: true });
});

const LAUNCHER = `"$(bash ${REL})" x.cjs`;
const LAUNCHER_FORMS = [
  LAUNCHER,                                          // double-quoted head
  `'$(bash ${REL})' x.cjs`,                          // single-quoted head
  `$(bash ${REL}) x.cjs`,                            // bare head
  `$(dirname "$(bash ${REL})")/node x.cjs`,          // dirname form
  `$(dirname '$(bash ${REL})')/node x.cjs`,
];
const review = (command, cwd) => reviewWithHeuristics({ toolName: 'Bash', command, warning: '', cwd });

describe('normalizeLauncherHead rewrites the pinned-node launcher head to `node`', () => {
  it('rewrites every quoting of a leading launcher head when the dir holds tools/node-bin.sh', () => {
    for (const form of LAUNCHER_FORMS) {
      assert.equal(normalizeLauncherHead(form, { cwd: REPO }), 'node x.cjs', form);
    }
    assert.equal(normalizeLauncherHead(`"$(bash ${REL})"`, { cwd: REPO }), 'node');
  });

  it('is a no-op when no gate dir holds tools/node-bin.sh', () => {
    for (const form of LAUNCHER_FORMS) {
      assert.equal(normalizeLauncherHead(form, { cwd: PLAIN }), form);
      assert.equal(normalizeLauncherHead(form, {}), form);
      assert.equal(normalizeLauncherHead(form, { cwd: '', worktreeRoot: '', projectRoot: '', literalCdTarget: '' }), form);
    }
  });

  it('accepts worktreeRoot / projectRoot / a literal `cd` target as the gate dir', () => {
    assert.equal(normalizeLauncherHead(LAUNCHER, { cwd: PLAIN, worktreeRoot: REPO }), 'node x.cjs');
    assert.equal(normalizeLauncherHead(LAUNCHER, { cwd: PLAIN, projectRoot: REPO }), 'node x.cjs');
    assert.equal(normalizeLauncherHead(LAUNCHER, { cwd: PLAIN, literalCdTarget: REPO }), 'node x.cjs');
  });

  it('never rewrites another substitution, a non-leading one, or a near-miss literal', () => {
    const untouched = [
      '"$(bash other.sh)" x.cjs',              // a different substitution
      `echo "$(bash ${REL})"`,                 // not the clause head
      `"$(bash ${REL})"x.cjs`,                 // no separator — not a command head
      `"$(bash ${REL}x)" x.cjs`,               // not the launcher literal
      `"$(bash ${REL.replace('/', '/./')})" x.cjs`, // not the launcher literal
      'node x.cjs',                            // already `node`
      '"$(bash bin/other.sh)" x.cjs',
    ];
    for (const cmd of untouched) {
      assert.equal(normalizeLauncherHead(cmd, { cwd: REPO }), cmd, cmd);
    }
  });

  it('never spawns a process — child_process is stubbed to throw', () => {
    const cp = require('node:child_process');
    const keys = ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'];
    const saved = {};
    for (const k of keys) {
      saved[k] = cp[k];
      cp[k] = () => { throw new Error(`child_process.${k}() was called`); };
    }
    try {
      for (const form of LAUNCHER_FORMS) {
        assert.equal(normalizeLauncherHead(form, { cwd: REPO }), 'node x.cjs', form);
      }
      assert.equal(normalizeLauncherHead(LAUNCHER, { cwd: PLAIN }), LAUNCHER);
      assert.equal(normalizeLauncherHead(LAUNCHER, { cwd: REPO }), 'node x.cjs');
    } finally {
      for (const k of keys) cp[k] = saved[k];
    }
  });
});

describe('the launcher clause classifies exactly like `node x.cjs`', () => {
  it('reviewWithHeuristics returns the same verdict as `node x.cjs` in a repo with tools/node-bin.sh', () => {
    assert.deepEqual(review(LAUNCHER, REPO), review('node x.cjs', REPO));
    assert.deepEqual(review(LAUNCHER, PLAIN), review('node x.cjs', PLAIN));
  });

  it('the clause head the scope walker sees becomes `node` only where the launcher exists', () => {
    // The rewrite feeds the walker exactly like reviewWithHeuristics' loop does.
    const normalized = normalizeLauncherHead(LAUNCHER, { cwd: REPO });
    assert.equal(createClauseScopeWalker({ cwd: REPO }).next(normalized).head, 'node');
    // Un-rewritten (the old classification): the raw launcher text is not a `node` head.
    assert.equal(createClauseScopeWalker({ cwd: REPO }).next(LAUNCHER).head, '"$(bash');
    // No tools/node-bin.sh → no rewrite → head unchanged (the OLD classification stands).
    assert.equal(createClauseScopeWalker({ cwd: PLAIN }).next(normalizeLauncherHead(LAUNCHER, { cwd: PLAIN })).head, '"$(bash');
  });

  it('clause-level routing is identical to `node x.cjs` once the launcher head is normalized', () => {
    const scopeOf = (cmd, cwd) => {
      const w = createClauseScopeWalker({ cwd });
      const { head, worstWriteScope } = w.next(normalizeLauncherHead(cmd, { cwd }));
      return { head, worstWriteScope };
    };
    assert.deepEqual(scopeOf(LAUNCHER, REPO), scopeOf('node x.cjs', REPO));
  });
});
}
