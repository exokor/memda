// @test-inputs: ../lib/coordinator-switch.js ../lib/coordinator-switch-flag.js

'use strict';

// The pure coordinator-switch planning core,
// unit tier.
//
//   planNextStep over every (kind × phase × first-unmet-rule) row of the brief
//   assignmentFor / revisionsOf — exact lists, authorityId === switchId, invalid combos throw
//   progressOf / etaOf — missing origins, garbage sequences, degenerate samples
//   Seeded crash/resume property test (1000 switch seeds + 200 each takeover/initial/backup)
//   cancelCheck / canAdvance tables
//   The module requires nothing outside Node built-ins
//
// The module is clock-free and I/O-free by construction; this file is too (the property test uses a
// local mulberry32, never Math.random).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cs = require('../lib/coordinator-switch');

const T = 'T';
const O = 'O';
const B = 'B';
const C = 'C';
const POOL = 'pool-1';
const SW = 'sw-1';
const R = 5; // base revision for every kind except 'initial'
const COPY_REV = 6; // R + 1
const FINAL_REV = 7; // R + 2 (switch) / R + 1 (takeover)
const CANCEL_REV = 7; // R + 2

// --- fixtures -------------------------------------------------------------------

function baseOp(kind, phase, extra = {}) {
  const initial = kind === 'initial';
  return {
    switchId: SW,
    kind,
    phase,
    poolId: POOL,
    oldPrimaryId: initial ? null : O,
    targetId: T,
    priorIds: initial ? [] : [O, B],
    baseRevision: initial ? 0 : R,
    ...extra,
  };
}

function member(instanceId, extra = {}) {
  return {
    instanceId,
    reachable: true,
    heldRevision: R,
    appliedPrimary: O,
    responsibilities: { 'memory-home': O, 'fleet-updates': O },
    rehome: null,
    ...extra,
  };
}

/** Member that has applied the copy assignment [O, T]. */
function copied(instanceId, extra = {}) {
  return member(instanceId, { heldRevision: COPY_REV, appliedPrimary: O, ...extra });
}

function facts(members, extra = {}) {
  return {
    members,
    targetClaim: null,
    sourceFence: null,
    targetRole: null,
    progress: null,
    coverage: null,
    admittedOnTarget: null,
    // The OLD primary's own admission list (`admittedPeerIds`), which is the direction the push
    // feed reads. The default is the state `copying` starts in — the old primary already admits its
    // own target — so every row that is not ABOUT admission keeps the meaning it had; the rows
    // below name the empty case explicitly.
    admittedOnOld: [T],
    now: 1000,
    ...extra,
  };
}

const copyAssignment = (revision = COPY_REV) => ({
  poolId: POOL, authorityId: SW, revision, coordinatorIds: [O, T],
});
const finalAssignment = { poolId: POOL, authorityId: SW, revision: FINAL_REV, coordinatorIds: [T, O] };
const cancelAssignment = { poolId: POOL, authorityId: SW, revision: CANCEL_REV, coordinatorIds: [O, B] };
const soloFinalAssignment = (revision) => ({
  poolId: POOL, authorityId: SW, revision, coordinatorIds: [T],
});

const CLAIM_OK = { switchId: SW };
const ROLE_READY = { enabled: true, state: 'ready' };
const PROGRESS_DONE = {
  domains: { brain: { remaining: 0 }, conversation: { remaining: 0 }, history: { remaining: 500 } },
  at: 1000,
};
const PROGRESS_RUNNING = {
  domains: { brain: { remaining: 501 }, conversation: { remaining: 0 }, history: { remaining: 0 } },
  at: 1000,
};
const FENCE_OK = { switchId: SW };
const COVERED = { covered: true };
const REHOME_O_MEMBER_F = { role: 'member', homeInstanceId: T, homeRevision: FINAL_REV };
const REHOME_T_HOME_F = { role: 'home', homeInstanceId: T, homeRevision: FINAL_REV };

/** Member settled at the final revision: F applied, both responsibilities on T, marker set. */
function settledAt(instanceId, revision = FINAL_REV, home = T) {
  return member(instanceId, {
    heldRevision: revision,
    appliedPrimary: home,
    responsibilities: { 'memory-home': home, 'fleet-updates': home },
    rehome: instanceId === home && home === T
      ? { role: 'home', homeInstanceId: home, homeRevision: revision }
      : { role: 'member', homeInstanceId: home, homeRevision: revision },
  });
}

// --- The plan table ------------------------------------------------------

function planRows() {
  const rows = [];
  const add = (name, op, f, expected) => rows.push({ name, op, facts: f, expected });

  // ---- preparing (switch) ------------------------------------------------------
  add('preparing/switch: target unreachable',
    baseOp('switch', 'preparing'),
    facts([member(T, { reachable: false }), member(O), member(B)]),
    { action: 'wait', reason: 'target_unreachable' });

  add('preparing/switch: no claim',
    baseOp('switch', 'preparing'),
    facts([member(T), member(O), member(B)]),
    { action: 'claimTarget', args: { targetId: T, switchId: SW } });

  add('preparing/switch: claim for another switch',
    baseOp('switch', 'preparing'),
    facts([member(T), member(O), member(B)], { targetClaim: { switchId: 'sw-other' } }),
    { action: 'claimTarget', args: { targetId: T, switchId: SW } });

  add('preparing/switch: claim ok, hub role missing',
    baseOp('switch', 'preparing'),
    facts([member(T), member(O), member(B)], { targetClaim: CLAIM_OK }),
    { action: 'enableTargetHub', args: { targetId: T } });

  add('preparing/switch: claim ok, hub role disabled',
    baseOp('switch', 'preparing'),
    facts([member(T), member(O), member(B)], { targetClaim: CLAIM_OK, targetRole: { enabled: false, state: 'idle' } }),
    { action: 'enableTargetHub', args: { targetId: T } });

  add('preparing/switch: claim and role ready → copying',
    baseOp('switch', 'preparing'),
    facts([member(T), member(O), member(B)], { targetClaim: CLAIM_OK, targetRole: ROLE_READY }),
    { action: 'advance', toPhase: 'copying' });

  // The preparing rule that stops a SWITCH from inheriting the target's FOREIGN
  // home. Three rows: no marker (nothing ever synced here — nothing to repair), a marker that already
  // names the outgoing primary, and a marker naming a THIRD machine — only the last one repairs, and
  // it repairs to the old primary at the copy revision R+1, before the copy starts.
  add('preparing/switch: no rehome marker → copying',
    baseOp('switch', 'preparing'),
    facts([member(T, { rehome: null }), member(O), member(B)], { targetClaim: CLAIM_OK, targetRole: ROLE_READY }),
    { action: 'advance', toPhase: 'copying' });

  add('preparing/switch: marker already naming the outgoing primary → copying',
    baseOp('switch', 'preparing'),
    facts(
      [member(T, { rehome: { role: 'member', homeInstanceId: O, homeRevision: R } }), member(O), member(B)],
      { targetClaim: CLAIM_OK, targetRole: ROLE_READY },
    ),
    { action: 'advance', toPhase: 'copying' });

  add('preparing/switch: marker naming a THIRD machine → rehome onto the old primary at R+1',
    baseOp('switch', 'preparing'),
    facts(
      [member(T, { rehome: { role: 'member', homeInstanceId: C, homeRevision: R } }), member(O), member(B)],
      { targetClaim: CLAIM_OK, targetRole: ROLE_READY },
    ),
    { action: 'rehome', args: { instanceId: T, homeInstanceId: O, revision: COPY_REV, role: 'member' } });

  add('preparing/takeover: a foreign marker is NOT repaired (the rule is switch-only)',
    baseOp('takeover', 'preparing'),
    facts(
      [member(T, { rehome: { role: 'member', homeInstanceId: C, homeRevision: R } }), member(O), member(B)],
      { targetClaim: CLAIM_OK, targetRole: ROLE_READY },
    ),
    { action: 'advance', toPhase: 'fenced' });

  add('preparing/takeover: claim and role ready → fenced',
    baseOp('takeover', 'preparing'),
    facts([member(T), member(O), member(B)], { targetClaim: CLAIM_OK, targetRole: ROLE_READY }),
    { action: 'advance', toPhase: 'fenced' });

  add('preparing/initial: claim and role ready → fenced',
    baseOp('initial', 'preparing'),
    facts([member(T), member(B), member(C)], { targetClaim: CLAIM_OK, targetRole: ROLE_READY }),
    { action: 'advance', toPhase: 'fenced' });

  add('preparing/takeover: target unreachable',
    baseOp('takeover', 'preparing'),
    facts([member(T, { reachable: false }), member(O), member(B)]),
    { action: 'wait', reason: 'target_unreachable' });

  add('preparing/initial: no claim wins over a missing role',
    baseOp('initial', 'preparing'),
    facts([member(T), member(B), member(C)], { targetRole: ROLE_READY }),
    { action: 'claimTarget', args: { targetId: T, switchId: SW } });

  // ---- copying (switch) --------------------------------------------------------
  add('copying/switch: target unreachable',
    baseOp('switch', 'copying'),
    facts([member(T, { reachable: false }), member(O), member(B)]),
    { action: 'wait', reason: 'target_unreachable' });

  add('copying/switch: old primary unreachable',
    baseOp('switch', 'copying'),
    facts([member(T), member(O, { reachable: false }), member(B)]),
    { action: 'wait', reason: 'old_unreachable' });

  // The copy list is still `[old, target]`, so the machine it NAMES AS PRIMARY — the old primary —
  // takes R+1 first; only then may the target hold it (a member must never be ahead of the primary it
  // names: the lead-review invariant checked after every applied action).
  add('copying/switch: the old primary (named primary of the copy list) receives R+1 first',
    baseOp('switch', 'copying'),
    facts([member(T), member(O), member(B)]),
    { action: 'applyAssignment', args: { instanceId: O, assignment: copyAssignment() } });

  add('copying/switch: then the target, once the old primary holds R+1',
    baseOp('switch', 'copying'),
    facts([copied(O), member(T), member(B)]),
    { action: 'applyAssignment', args: { instanceId: T, assignment: copyAssignment() } });

  add('copying/switch: target and old copied, the rest by instanceId',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), member(B), member(C)]),
    { action: 'applyAssignment', args: { instanceId: B, assignment: copyAssignment() } });

  add('copying/switch: last member by instanceId',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B), member(C)]),
    { action: 'applyAssignment', args: { instanceId: C, assignment: copyAssignment() } });

  add('copying/switch: no progress yet',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)]),
    { action: 'wait', reason: 'copying' });

  add('copying/switch: more than one page left',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)], { progress: PROGRESS_RUNNING }),
    { action: 'wait', reason: 'copying' });

  add('copying/switch: admittedOnTarget null counts as none',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)], { progress: PROGRESS_DONE }),
    { action: 'wait', reason: 'members_reaching_target' });

  add('copying/switch: a reachable member has not reached the target',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)], { progress: PROGRESS_DONE, admittedOnTarget: [O] }),
    { action: 'wait', reason: 'members_reaching_target' });

  add('copying/switch: all clear → ready',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)], { progress: PROGRESS_DONE, admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'ready' });

  // ---- copying (switch): the push feed's own preconditions ------------------
  //
  // The copy phase is ordinary replication — lib/population-data.js and
  // lib/population-history.js push from the old primary on the existing sweep — and the
  // rehearsal showed that a planned switch does not establish that replication's preconditions by
  // itself. These rows are those preconditions.

  // The receiver refuses every row unless ITS OWN `memory-home` names the old primary
  // (`memory_home_required`, lib/population-data-policy.js:250-255,457-460). The move is the
  // existing `moveResponsibility` action at the copy revision — and it is issued only once the target
  // already holds that revision, because the store authorises a move against the assignment the
  // machine actually holds (`responsibilityMove`: assignee === applied primary, heldRevision >=
  // assignmentRevision).
  add('copying/switch: the target has no memory-home row → move it to the old primary first',
    baseOp('switch', 'copying'),
    facts([copied(T, { responsibilities: { 'memory-home': null, 'fleet-updates': O } }), copied(O), copied(B)]),
    { action: 'moveResponsibility', args: { instanceId: T, name: 'memory-home', assigneeInstanceId: O, assignmentRevision: COPY_REV } });

  add("copying/switch: the target's memory-home names the target itself → the same move",
    baseOp('switch', 'copying'),
    facts([copied(T, { responsibilities: { 'memory-home': T, 'fleet-updates': O } }), copied(O), copied(B)]),
    { action: 'moveResponsibility', args: { instanceId: T, name: 'memory-home', assigneeInstanceId: O, assignmentRevision: COPY_REV } });

  add('copying/switch: memory-home already names the old primary → nothing is moved, the drain check decides',
    baseOp('switch', 'copying'),
    facts([copied(T, { responsibilities: { 'memory-home': O, 'fleet-updates': O } }), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'ready' });

  add('copying/switch: a foreign memory-home BEFORE the target holds R+1 → the copy assignment wins (the move would be unauthorised)',
    baseOp('switch', 'copying'),
    facts([member(T, { responsibilities: { 'memory-home': T, 'fleet-updates': O } }), member(O), member(B)]),
    { action: 'applyAssignment', args: { instanceId: O, assignment: copyAssignment() } });

  add('copying/switch: fleet-updates is NOT this rule — only memory-home is repaired during the copy',
    baseOp('switch', 'copying'),
    facts([copied(T, { responsibilities: { 'memory-home': O, 'fleet-updates': null } }), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'ready' });

  // The feed reads the OLD primary's own admission list (lib/population-data-native.js:115
  // `isPrimary && standby && admitted(standby)`), so this is the direction that gates `copying`. The
  // members-admitted-on-TARGET check keeps its own job at `ready → fenced`.
  add('copying/switch: the old primary does not admit the target → wait target_not_admitted_on_old',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B], admittedOnOld: [O, B] }),
    { action: 'wait', reason: 'target_not_admitted_on_old' });

  add('copying/switch: not yet admitted on the old primary BEFORE the fan-out → the copy assignment still goes out (no deadlock)',
    baseOp('switch', 'copying'),
    facts([member(T), member(O), member(B)], { admittedOnOld: [] }),
    { action: 'applyAssignment', args: { instanceId: O, assignment: copyAssignment() } });

  add('copying/switch: an unreadable admittedOnOld is NOT an admission (never read as admitted)',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B], admittedOnOld: null }),
    { action: 'wait', reason: 'target_not_admitted_on_old' });

  add('copying/switch: admitted on the old primary → the copy proceeds to the drain check',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B], admittedOnOld: [T] }),
    { action: 'advance', toPhase: 'ready' });

  // A domain the facts route could not read is UNKNOWN — never "still copying" (silent) and
  // never done. The reason names it, in the deterministic order brain, conversation, history.
  add('copying/switch: an unreadable conversation vector → vectors_unavailable:conversation',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B], vectorsUnavailable: ['conversation'] }),
    { action: 'wait', reason: 'vectors_unavailable:conversation' });

  add('copying/switch: the same fact on the OLD primary is the same wait',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B], vectorsUnavailable: ['vectors.conversation'] }),
    { action: 'wait', reason: 'vectors_unavailable:conversation' });

  add('copying/switch: the first unreadable domain in brain, conversation, history order wins',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B], vectorsUnavailable: ['history', 'brain'] }),
    { action: 'wait', reason: 'vectors_unavailable:brain' });

  add('copying/switch: an unreadable domain never advances, even with every readable domain drained',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), copied(B)], {
      admittedOnTarget: [O, B],
      progress: { domains: { brain: { remaining: 0 }, conversation: { remaining: null, unavailable: true }, history: { remaining: 0 } }, total: 0, unavailable: ['conversation'] },
    }),
    { action: 'wait', reason: 'vectors_unavailable:conversation' });

  add('copying/switch: an unreadable domain never masks the fan-out — the member that still owes R+1 is served',
    baseOp('switch', 'copying'),
    facts([copied(T), copied(O), member(B)], {
      admittedOnTarget: [O, B], vectorsUnavailable: ['conversation'],
    }),
    { action: 'applyAssignment', args: { instanceId: B, assignment: copyAssignment() } });

  // ---- copying (backup) --------------------------------------------------------
  add('copying/backup: target unreachable',
    baseOp('backup', 'copying'),
    facts([member(T, { reachable: false }), member(O), member(B)]),
    { action: 'wait', reason: 'target_unreachable' });

  // A backup op writes `[priorIds[0], target]` — the unchanged primary is the named primary, so it
  // receives the copy first there too.
  add('copying/backup: the unchanged primary (priorIds[0]) receives R+1 first',
    baseOp('backup', 'copying'),
    facts([member(T), member(O), member(B)]),
    { action: 'applyAssignment', args: { instanceId: O, assignment: copyAssignment() } });

  add('copying/backup: then the target',
    baseOp('backup', 'copying'),
    facts([member(T), copied(O), member(B)]),
    { action: 'applyAssignment', args: { instanceId: T, assignment: copyAssignment() } });

  add('copying/backup: an unreachable old primary is NOT old_unreachable',
    baseOp('backup', 'copying'),
    facts([copied(T), member(O, { reachable: false }), copied(B)]),
    { action: 'advance', toPhase: 'done' });

  add('copying/backup: all copied → done (no progress gate)',
    baseOp('backup', 'copying'),
    facts([copied(T), copied(O), copied(B)]),
    { action: 'advance', toPhase: 'done' });

  // ---- ready (switch) ----------------------------------------------------------
  add('ready/switch: still all clear → fenced',
    baseOp('switch', 'ready'),
    facts([copied(T), copied(O), copied(B)], { progress: PROGRESS_DONE, admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'fenced' });

  add('ready/switch: progress regressed → copying',
    baseOp('switch', 'ready'),
    facts([copied(T), copied(O), copied(B)], { progress: PROGRESS_RUNNING, admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'copying' });

  add('ready/switch: no progress → copying',
    baseOp('switch', 'ready'),
    facts([copied(T), copied(O), copied(B)], { admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'copying' });

  // `ready` is the phase in front of the PIVOT, so an unreadable vector must not be read as
  // "drained" here either — the op rolls back to copying, which then names the domain.
  add('ready/switch: an unreadable vector is never a drained copy → copying (never fenced)',
    baseOp('switch', 'ready'),
    facts([copied(T), copied(O), copied(B)],
      { progress: PROGRESS_DONE, admittedOnTarget: [O, B], vectorsUnavailable: ['conversation'] }),
    { action: 'advance', toPhase: 'copying' });

  add('ready/switch: a member still has not reached the target → copying',
    baseOp('switch', 'ready'),
    facts([copied(T), copied(O), copied(B)], { progress: PROGRESS_DONE, admittedOnTarget: [O] }),
    { action: 'advance', toPhase: 'copying' });

  // The brief's ready line is "if copying rules 1, 4 and 5 still pass → advance 'fenced';
  // otherwise advance 'copying'": ready never waits, it rolls back and copying re-derives the
  // precise wait reason.
  add('ready/switch: target unreachable → copying (rule 1 of the ready line)',
    baseOp('switch', 'ready'),
    facts([member(T, { reachable: false }), copied(O), copied(B)], { progress: PROGRESS_DONE, admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'copying' });

  add('ready/switch: old primary unreachable → copying',
    baseOp('switch', 'ready'),
    facts([copied(T), member(O, { reachable: false }), copied(B)], { progress: PROGRESS_DONE, admittedOnTarget: [O, B] }),
    { action: 'advance', toPhase: 'copying' });

  // ---- fenced (switch) ---------------------------------------------------------
  add('fenced/switch: target unreachable',
    baseOp('switch', 'fenced'),
    facts([member(T, { reachable: false }), member(O), member(B)], { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'wait', reason: 'target_unreachable' });

  add('fenced/switch: old primary unreachable',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O, { reachable: false }), member(B)], { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'wait', reason: 'old_unreachable' });

  add('fenced/switch: no fence row yet',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O), member(B)]),
    { action: 'fenceSource', args: { instanceId: O, switchId: SW, targetId: T, newRevision: FINAL_REV } });

  add('fenced/switch: fence row of another switch',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O), member(B)], { sourceFence: { switchId: 'sw-other' } }),
    { action: 'fenceSource', args: { instanceId: O, switchId: SW, targetId: T, newRevision: FINAL_REV } });

  add('fenced/switch: not covered yet → draining',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O), member(B)], { sourceFence: FENCE_OK }),
    { action: 'wait', reason: 'draining' });

  add('fenced/switch: coverage false → draining',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O), member(B)], { sourceFence: FENCE_OK, coverage: { covered: false } }),
    { action: 'wait', reason: 'draining' });

  // ---- fenced (switch): the source gate is behind us once the old primary holds F ----
  // The old primary's own `source` row is closed by `closeSwitchRows` the moment it applies the
  // assignment the switch was moving to, so its facts publish `sourceFence: null`
  // from then on. Re-issuing `fenceSource` there is refused for ever (`switch_not_primary`) and the
  // plan never reaches the rest of the fan-out — the fenced deadlock.
  add('fenced/switch: old primary holds F, fence row already closed → the fan-out continues',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), member(O, { heldRevision: FINAL_REV, appliedPrimary: T, rehome: REHOME_O_MEMBER_F }),
      member(B, { heldRevision: COPY_REV })],
    { sourceFence: null, coverage: null }),
    { action: 'applyAssignment', args: { instanceId: B, assignment: finalAssignment } });

  add('fenced/switch: old primary also holds F, coverage never evaluated → the fan-out continues',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), member(O, { heldRevision: FINAL_REV, appliedPrimary: T, rehome: REHOME_O_MEMBER_F }),
      member(B, { heldRevision: COPY_REV })],
    { sourceFence: null, coverage: { covered: false } }),
    { action: 'applyAssignment', args: { instanceId: B, assignment: finalAssignment } });

  add('fenced/switch: old primary below F with no fence row → fenceSource (unchanged)',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), member(O, { rehome: REHOME_O_MEMBER_F }), member(B, { heldRevision: COPY_REV })],
      { sourceFence: null, coverage: COVERED }),
    { action: 'fenceSource', args: { instanceId: O, switchId: SW, targetId: T, newRevision: FINAL_REV } });

  add('fenced/switch: old primary below F, fence matched, not covered → draining (unchanged)',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), member(O, { rehome: REHOME_O_MEMBER_F }), member(B, { heldRevision: COPY_REV })],
      { sourceFence: FENCE_OK, coverage: { covered: false } }),
    { action: 'wait', reason: 'draining' });

  add('fenced/switch: old primary holds F, gate skipped, not yet rehomed → the member rehome still wins',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), member(O, { heldRevision: FINAL_REV, appliedPrimary: T }), member(B, { heldRevision: COPY_REV })],
      { sourceFence: null, coverage: null }),
    { action: 'rehome', args: { instanceId: O, homeInstanceId: T, revision: FINAL_REV, role: 'member' } });

  add('fenced/switch: old must become a member of the target first',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O), member(B)], { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'rehome', args: { instanceId: O, homeInstanceId: T, revision: FINAL_REV, role: 'member' } });

  add('fenced/switch: old rehome at an older revision is redone',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O, { rehome: { role: 'member', homeInstanceId: T, homeRevision: COPY_REV } }), member(B)],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'rehome', args: { instanceId: O, homeInstanceId: T, revision: FINAL_REV, role: 'member' } });

  add('fenced/switch: then the target becomes home',
    baseOp('switch', 'fenced'),
    facts([member(T), member(O, { rehome: REHOME_O_MEMBER_F }), member(B)],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'rehome', args: { instanceId: T, homeInstanceId: T, revision: FINAL_REV, role: 'home' } });

  add('fenced/switch: target owes the final assignment',
    baseOp('switch', 'fenced'),
    facts([member(T, { rehome: REHOME_T_HOME_F }), member(O, { rehome: REHOME_O_MEMBER_F }), member(B)],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'applyAssignment', args: { instanceId: T, assignment: finalAssignment } });

  add('fenced/switch: old primary owes the final assignment',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), member(O, { rehome: REHOME_O_MEMBER_F }), member(B)],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'applyAssignment', args: { instanceId: O, assignment: finalAssignment } });

  add('fenced/switch: the rest by instanceId',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), settledAt(O), member(B), member(C)],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'applyAssignment', args: { instanceId: B, assignment: finalAssignment } });

  add('fenced/switch: memory-home move on the target first',
    baseOp('switch', 'fenced'),
    facts([member(T, { heldRevision: FINAL_REV, appliedPrimary: T, rehome: REHOME_T_HOME_F }),
      settledAt(O), settledAt(B)], { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'moveResponsibility', args: { instanceId: T, name: 'memory-home', assigneeInstanceId: T, assignmentRevision: FINAL_REV } });

  add('fenced/switch: fleet-updates after memory-home',
    baseOp('switch', 'fenced'),
    facts([member(T, {
      heldRevision: FINAL_REV,
      appliedPrimary: T,
      responsibilities: { 'memory-home': T, 'fleet-updates': O },
      rehome: REHOME_T_HOME_F,
    }), settledAt(O), settledAt(B)], { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'moveResponsibility', args: { instanceId: T, name: 'fleet-updates', assigneeInstanceId: T, assignmentRevision: FINAL_REV } });

  add('fenced/switch: then the old primary',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), member(O, {
      heldRevision: FINAL_REV,
      appliedPrimary: T,
      responsibilities: { 'memory-home': O, 'fleet-updates': O },
      rehome: REHOME_O_MEMBER_F,
    }), settledAt(B)], { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'moveResponsibility', args: { instanceId: O, name: 'memory-home', assigneeInstanceId: T, assignmentRevision: FINAL_REV } });

  add('fenced/switch: a member that never applied F waits for the assignment, not the home',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), settledAt(O), member(B, { rehome: REHOME_O_MEMBER_F })],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'applyAssignment', args: { instanceId: B, assignment: finalAssignment } });

  add('fenced/switch: remaining reachable members are rehomed as members of the target',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), settledAt(O), settledAt(B), member(C, {
      heldRevision: FINAL_REV,
      appliedPrimary: T,
      responsibilities: { 'memory-home': T, 'fleet-updates': T },
    })], { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'rehome', args: { instanceId: C, homeInstanceId: T, revision: FINAL_REV, role: 'member' } });

  add('fenced/switch: everything settled → done',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), settledAt(O), settledAt(B), settledAt(C)],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'advance', toPhase: 'done' });

  add('fenced/switch: an unreachable member does not hold up the pivot',
    baseOp('switch', 'fenced'),
    facts([settledAt(T), settledAt(O), member(B, { reachable: false })],
      { sourceFence: FENCE_OK, coverage: COVERED }),
    { action: 'advance', toPhase: 'done' });

  // ---- fenced (takeover) -------------------------------------------------------
  add('fenced/takeover: target unreachable',
    baseOp('takeover', 'fenced'),
    facts([member(T, { reachable: false }), member(O), member(B)]),
    { action: 'wait', reason: 'target_unreachable' });

  add('fenced/takeover: no fence and no coverage gate',
    baseOp('takeover', 'fenced'),
    facts([member(T), member(O), member(B)]),
    { action: 'rehome', args: { instanceId: T, homeInstanceId: T, revision: COPY_REV, role: 'home' } });

  add('fenced/takeover: then the final assignment [target]',
    baseOp('takeover', 'fenced'),
    facts([member(T, { rehome: { role: 'home', homeInstanceId: T, homeRevision: COPY_REV } }), member(O), member(B)]),
    { action: 'applyAssignment', args: { instanceId: T, assignment: soloFinalAssignment(COPY_REV) } });

  add('fenced/takeover: responsibilities follow',
    baseOp('takeover', 'fenced'),
    facts([member(T, {
      heldRevision: COPY_REV,
      appliedPrimary: T,
      rehome: { role: 'home', homeInstanceId: T, homeRevision: COPY_REV },
    }), settledAt(O, COPY_REV), settledAt(B, COPY_REV)]),
    { action: 'moveResponsibility', args: { instanceId: T, name: 'memory-home', assigneeInstanceId: T, assignmentRevision: COPY_REV } });

  add('fenced/takeover: done without waiting for the old primary',
    baseOp('takeover', 'fenced'),
    facts([
      settledAt(T, COPY_REV),
      member(O, { reachable: false }),
    ]),
    { action: 'advance', toPhase: 'done' });

  // ---- fenced (initial) --------------------------------------------------------
  add('fenced/initial: target unreachable',
    baseOp('initial', 'fenced'),
    facts([member(T, { reachable: false }), member(B), member(C)]),
    { action: 'wait', reason: 'target_unreachable' });

  add('fenced/initial: target becomes home at revision 1',
    baseOp('initial', 'fenced'),
    facts([member(T, { heldRevision: 0, appliedPrimary: null }), member(B), member(C)]),
    { action: 'rehome', args: { instanceId: T, homeInstanceId: T, revision: 1, role: 'home' } });

  add('fenced/initial: then [target] at revision 1',
    baseOp('initial', 'fenced'),
    facts([
      member(T, { heldRevision: 0, appliedPrimary: null, rehome: { role: 'home', homeInstanceId: T, homeRevision: 1 } }),
      member(B),
      member(C),
    ]),
    { action: 'applyAssignment', args: { instanceId: T, assignment: soloFinalAssignment(1) } });

  add('fenced/initial: done once the target is settled',
    baseOp('initial', 'fenced'),
    facts([settledAt(T, 1), settledAt(B, 1), settledAt(C, 1)]),
    { action: 'advance', toPhase: 'done' });

  // ---- done --------------------------------------------------------------------
  add('done: a member that was asleep gets the final assignment',
    baseOp('switch', 'done'),
    facts([settledAt(T), settledAt(O), member(B, { rehome: REHOME_O_MEMBER_F })]),
    { action: 'applyAssignment', args: { instanceId: B, assignment: finalAssignment } });

  add('done: then its responsibilities',
    baseOp('switch', 'done'),
    facts([settledAt(T), settledAt(O), member(B, { heldRevision: FINAL_REV, appliedPrimary: T })]),
    { action: 'moveResponsibility', args: { instanceId: B, name: 'memory-home', assigneeInstanceId: T, assignmentRevision: FINAL_REV } });

  add('done: then its home marker',
    baseOp('switch', 'done'),
    facts([settledAt(T), settledAt(O), member(B, { heldRevision: FINAL_REV, appliedPrimary: T, responsibilities: { 'memory-home': T, 'fleet-updates': T } })]),
    { action: 'rehome', args: { instanceId: B, homeInstanceId: T, revision: FINAL_REV, role: 'member' } });

  add('done: an unreachable member is pending, not an action',
    baseOp('switch', 'done'),
    facts([settledAt(T), settledAt(O), member(B, { reachable: false })]),
    { action: 'wait', reason: 'complete' });

  add('done: everything converged → complete',
    baseOp('switch', 'done'),
    facts([settledAt(T), settledAt(O), settledAt(B)]),
    { action: 'wait', reason: 'complete' });

  add('done/takeover: the old primary catches up as a member of the target',
    baseOp('takeover', 'done'),
    facts([settledAt(T, COPY_REV), member(O), member(B)]),
    { action: 'applyAssignment', args: { instanceId: O, assignment: soloFinalAssignment(COPY_REV) } });

  add('done/takeover: complete once everyone converged',
    baseOp('takeover', 'done'),
    facts([settledAt(T, COPY_REV), settledAt(O, COPY_REV), settledAt(B, COPY_REV)]),
    { action: 'wait', reason: 'complete' });

  add('done/initial: a machine that was asleep gets [target]',
    baseOp('initial', 'done'),
    facts([settledAt(T, 1), member(B, { heldRevision: 0, appliedPrimary: null })]),
    { action: 'applyAssignment', args: { instanceId: B, assignment: soloFinalAssignment(1) } });

  add('done/initial: complete once everyone converged',
    baseOp('initial', 'done'),
    facts([settledAt(T, 1), settledAt(B, 1), settledAt(C, 1)]),
    { action: 'wait', reason: 'complete' });

  add('done/backup: a member that was asleep still gets [priorIds[0], target] (primary first)',
    baseOp('backup', 'done'),
    facts([member(T, { heldRevision: COPY_REV, appliedPrimary: O }), member(O), member(B)]),
    { action: 'applyAssignment', args: { instanceId: O, assignment: copyAssignment() } });

  // A backup op changes only which machine is the backup slot: the primary keeps memory-home /
  // fleet-updates and nobody's Memda marker moves, so a converged world is complete even though the
  // responsibilities still name the primary and no member carries a marker.
  add('done/backup: responsibilities still naming the primary are NOT moved — wait complete',
    baseOp('backup', 'done'),
    facts([copied(T), copied(O), copied(B), copied(C)]),
    { action: 'wait', reason: 'complete' });

  add('done/backup: an unreachable member stays pending, and no move is issued for it',
    baseOp('backup', 'done'),
    facts([copied(T), copied(O), copied(B), member(C, { reachable: false })]),
    { action: 'wait', reason: 'complete' });

  add('done/backup: a world already carrying target markers is complete too (nothing is moved back)',
    baseOp('backup', 'done'),
    facts([settledAt(T, COPY_REV), settledAt(O, COPY_REV), settledAt(B, COPY_REV)]),
    { action: 'wait', reason: 'complete' });

  // ---- cancelled ---------------------------------------------------------------
  // The restored list `priorIds` names the old primary first, so the rollback is fanned out in that
  // same order: the old primary before the target before the rest by instanceId.
  add('cancelled: the old primary (named primary of the restored list) is rolled back first',
    baseOp('switch', 'cancelled'),
    facts([copied(T), copied(O), copied(B)], { targetClaim: CLAIM_OK }),
    { action: 'applyAssignment', args: { instanceId: O, assignment: cancelAssignment } });

  add('cancelled: the target, when only it took the copy (the old primary never did)',
    baseOp('switch', 'cancelled'),
    facts([copied(T), member(O), member(B)], { targetClaim: CLAIM_OK }),
    { action: 'applyAssignment', args: { instanceId: T, assignment: cancelAssignment } });

  add('cancelled: a member that never took the copy is left alone',
    baseOp('switch', 'cancelled'),
    facts([member(T, { heldRevision: CANCEL_REV, appliedPrimary: O }), member(O), member(B)], { targetClaim: CLAIM_OK }),
    { action: 'releaseClaim', args: { targetId: T, switchId: SW } });

  add('cancelled: then the remaining holders, old primary before the rest by instanceId',
    baseOp('switch', 'cancelled'),
    facts([member(T, { heldRevision: CANCEL_REV, appliedPrimary: O }), copied(O), copied(B)], { targetClaim: CLAIM_OK }),
    { action: 'applyAssignment', args: { instanceId: O, assignment: cancelAssignment } });

  add('cancelled: then the claim is released',
    baseOp('switch', 'cancelled'),
    facts([member(T, { heldRevision: CANCEL_REV, appliedPrimary: O }), member(O), member(B)], { targetClaim: CLAIM_OK }),
    { action: 'releaseClaim', args: { targetId: T, switchId: SW } });

  add('cancelled: an unreachable target keeps its claim',
    baseOp('switch', 'cancelled'),
    facts([member(T, { reachable: false, heldRevision: CANCEL_REV, appliedPrimary: O }), member(O)], { targetClaim: CLAIM_OK }),
    { action: 'wait', reason: 'complete' });

  add('cancelled: no claim → complete',
    baseOp('switch', 'cancelled'),
    facts([member(T, { heldRevision: CANCEL_REV, appliedPrimary: O }), member(O), member(B)]),
    { action: 'wait', reason: 'complete' });

  return rows;
}

test('planNextStep returns the exact step for every table row', () => {
  const rows = planRows();
  assert.ok(rows.length >= 60, `expected a broad table, got ${rows.length} rows`);
  for (const row of rows) {
    assert.deepStrictEqual(cs.planNextStep(row.op, row.facts), row.expected, row.name);
  }
});

test('planNextStep rejects an unknown kind or a phase that kind never enters', () => {
  assert.throws(() => cs.planNextStep(baseOp('switch', 'preparing', { kind: 'nope' }), facts([])), TypeError);
  assert.throws(() => cs.planNextStep(baseOp('switch', 'nope'), facts([])), TypeError);
  assert.throws(() => cs.planNextStep(baseOp('backup', 'preparing'), facts([member(T)])), TypeError);
  assert.throws(() => cs.planNextStep(baseOp('takeover', 'copying'), facts([member(T)])), TypeError);
  assert.throws(() => cs.planNextStep(null, facts([])), TypeError);
});

test('every phase of every kind is covered by the table or by the invalid-combination guard', () => {
  const covered = new Set(planRows().map((row) => `${row.op.kind}:${row.op.phase}`));
  const expected = [
    'switch:preparing', 'switch:copying', 'switch:ready', 'switch:fenced', 'switch:done', 'switch:cancelled',
    'takeover:preparing', 'takeover:fenced', 'takeover:done',
    'initial:preparing', 'initial:fenced', 'initial:done',
    'backup:copying', 'backup:done',
  ];
  for (const key of expected) assert.ok(covered.has(key), `no planNextStep row for ${key}`);
});

// --- Revisions and assignments -------------------------------------------

test('revisionsOf returns the exact per-kind revisions', () => {
  assert.deepStrictEqual(cs.revisionsOf(baseOp('switch', 'copying')), { copy: 6, final: 7, cancel: 7 });
  assert.deepStrictEqual(cs.revisionsOf(baseOp('takeover', 'preparing')), { copy: null, final: 6, cancel: 6 });
  assert.deepStrictEqual(cs.revisionsOf(baseOp('initial', 'preparing')), { copy: null, final: 1, cancel: null });
  assert.deepStrictEqual(cs.revisionsOf(baseOp('backup', 'copying')), { copy: 6, final: 6, cancel: null });
  assert.deepStrictEqual(cs.revisionsOf(baseOp('initial', 'preparing', { baseRevision: 0 })), { copy: null, final: 1, cancel: null });
  assert.throws(() => cs.revisionsOf({ kind: 'nope', baseRevision: 1 }), TypeError);
});

test('assignmentFor yields the exact lists and revisions, authorityId === switchId', () => {
  const sw = baseOp('switch', 'copying');
  assert.deepStrictEqual(cs.assignmentFor(sw, 'copy'), { poolId: POOL, authorityId: SW, revision: 6, coordinatorIds: [O, T] });
  assert.deepStrictEqual(cs.assignmentFor(sw, 'final'), { poolId: POOL, authorityId: SW, revision: 7, coordinatorIds: [T, O] });
  assert.deepStrictEqual(cs.assignmentFor(sw, 'cancel'), { poolId: POOL, authorityId: SW, revision: 7, coordinatorIds: [O, B] });

  const takeover = baseOp('takeover', 'preparing');
  assert.deepStrictEqual(cs.assignmentFor(takeover, 'final'), { poolId: POOL, authorityId: SW, revision: 6, coordinatorIds: [T] });

  const initial = baseOp('initial', 'preparing');
  assert.deepStrictEqual(cs.assignmentFor(initial, 'final'), { poolId: POOL, authorityId: SW, revision: 1, coordinatorIds: [T] });

  const backup = baseOp('backup', 'copying');
  assert.deepStrictEqual(cs.assignmentFor(backup, 'copy'), { poolId: POOL, authorityId: SW, revision: 6, coordinatorIds: [O, T] });
  assert.deepStrictEqual(cs.assignmentFor(backup, 'final'), { poolId: POOL, authorityId: SW, revision: 6, coordinatorIds: [O, T] });

  // authorityId is the switch id for every kind and step: the digest is stable across retries.
  for (const op of [sw, takeover, initial, backup]) {
    for (const which of ['copy', 'final', 'cancel']) {
      let assignment = null;
      try {
        assignment = cs.assignmentFor(op, which);
      } catch (error) {
        assert.ok(error instanceof TypeError, `${op.kind}/${which} threw a non-TypeError`);
        continue;
      }
      assert.equal(assignment.authorityId, SW, `${op.kind}/${which}: authorityId must be the switch id`);
      assert.equal(assignment.poolId, POOL);
      assert.equal(assignment.coordinatorIds.includes(assignment.authorityId), false);
    }
  }
});

test('assignmentFor throws TypeError for a combination that kind never writes', () => {
  assert.throws(() => cs.assignmentFor(baseOp('takeover', 'preparing'), 'copy'), TypeError);
  assert.throws(() => cs.assignmentFor(baseOp('initial', 'preparing'), 'copy'), TypeError);
  assert.throws(() => cs.assignmentFor(baseOp('takeover', 'preparing'), 'cancel'), TypeError);
  assert.throws(() => cs.assignmentFor(baseOp('initial', 'preparing'), 'cancel'), TypeError);
  assert.throws(() => cs.assignmentFor(baseOp('backup', 'copying'), 'cancel'), TypeError);
  assert.throws(() => cs.assignmentFor(baseOp('switch', 'copying'), 'nope'), TypeError);
});

// --- Progress and ETA ----------------------------------------------------

test('progressOf sums max(0, primary − target) per domain and never returns NaN', () => {
  const primary = { brain: { a: 10, b: 3 }, conversation: { c: 4 } };
  const target = { brain: { b: 1 }, conversation: {} };
  const got = cs.progressOf(primary, target, { journalLast: null, replicaThrough: null });
  assert.deepStrictEqual(got, {
    domains: { brain: { remaining: 12 }, conversation: { remaining: 4 }, history: { remaining: null } },
    total: 16,
  });

  // The target ahead of the primary never goes negative.
  assert.deepStrictEqual(
    cs.progressOf({ brain: { a: 1 } }, { brain: { a: 9 } }, null).domains.brain,
    { remaining: 0 },
  );

  // Garbage sequences (non-integer, negative, NaN, string, null) count as 0 — never NaN.
  const garbage = cs.progressOf(
    { brain: { a: -5, b: 2.5, c: NaN, d: '4', e: 7 }, conversation: { x: 3 } },
    { brain: { e: 1 } },
    { journalLast: -2, replicaThrough: 3.5 },
  );
  assert.deepStrictEqual(garbage, {
    domains: { brain: { remaining: 6 }, conversation: { remaining: 3 }, history: { remaining: 0 } },
    total: 9,
  });
  assert.equal(Number.isNaN(garbage.total), false);

  // History: journal last minus the replica watermark, null when the journal is unknown.
  assert.equal(cs.progressOf({}, {}, { journalLast: 10, replicaThrough: 4 }).domains.history.remaining, 6);
  assert.equal(cs.progressOf({}, {}, { journalLast: 5, replicaThrough: null }).domains.history.remaining, 5);
  assert.equal(cs.progressOf({}, {}, { journalLast: 10, replicaThrough: 12 }).domains.history.remaining, 0);
  assert.equal(cs.progressOf({}, {}, { journalLast: null, replicaThrough: 12 }).domains.history.remaining, null);
  assert.equal(cs.progressOf({}, {}, null).domains.history.remaining, null);

  // Missing vectors are simply empty.
  assert.deepStrictEqual(cs.progressOf(null, null, null), {
    domains: { brain: { remaining: 0 }, conversation: { remaining: 0 }, history: { remaining: null } },
    total: 0,
  });
});

test('etaOf uses the last two samples and refuses a degenerate rate', () => {
  assert.equal(cs.etaOf([]), null);
  assert.equal(cs.etaOf([{ at: 0, total: 100 }]), null);
  assert.equal(cs.etaOf(null), null);
  assert.equal(cs.etaOf([{ at: 0, total: 100 }, { at: 1000, total: 100 }]), null, 'zero rate');
  assert.equal(cs.etaOf([{ at: 0, total: 100 }, { at: 1000, total: 200 }]), null, 'negative rate (growing backlog)');
  assert.equal(cs.etaOf([{ at: 1000, total: 500 }, { at: 1000, total: 100 }]), null, 'zero time delta');
  assert.equal(cs.etaOf([{ at: 2000, total: 500 }, { at: 1000, total: 100 }]), null, 'negative time delta');
  assert.equal(cs.etaOf([{ at: 0, total: NaN }, { at: 1000, total: 100 }]), null, 'NaN sample');

  // rate = (1000 − 400) / 60000 = 0.01 per ms → 400 / 0.01 = 40 000 ms.
  assert.deepStrictEqual(cs.etaOf([{ at: 0, total: 1000 }, { at: 60000, total: 400 }]), { msRemaining: 40000 });

  // A third sample is ignored: only the last two count.
  assert.deepStrictEqual(
    cs.etaOf([{ at: 0, total: 999999 }, { at: 0, total: 1000 }, { at: 60000, total: 400 }]),
    { msRemaining: 40000 },
  );
});

// --- crash/resume property test ------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SIM_MEMBERS = [T, O, B, C];
const SIM_CAP = 500;
const CHURN_UNTIL = 250; // reachability churn stops here so the run is guaranteed to converge

function stepKey(step) {
  if (step.action === 'wait') return `wait:${step.reason}`;
  if (step.action === 'advance') return `advance:${step.toPhase}`;
  if (step.action === 'applyAssignment') return `applyAssignment:${step.args.assignment.revision}`;
  return step.action;
}

// Non-vacuity: the property test must actually walk these steps, not shortcut to 'complete'.
const REQUIRED_STEPS = Object.freeze({
  switch: [
    'claimTarget', 'enableTargetHub', 'advance:copying', 'applyAssignment:6', 'wait:copying',
    'wait:members_reaching_target', 'advance:ready', 'advance:fenced', 'fenceSource', 'wait:draining',
    'rehome', 'applyAssignment:7', 'moveResponsibility', 'advance:done', 'wait:complete',
  ],
  takeover: [
    'claimTarget', 'enableTargetHub', 'advance:fenced', 'rehome', 'applyAssignment:6',
    'moveResponsibility', 'advance:done', 'wait:complete',
  ],
  initial: [
    'claimTarget', 'enableTargetHub', 'advance:fenced', 'rehome', 'applyAssignment:1',
    'moveResponsibility', 'advance:done', 'wait:complete',
  ],
  backup: ['applyAssignment:6', 'advance:done', 'wait:complete'],
});

// Non-vacuity in the other direction: a backup op changes only which machine is
// the backup slot, so its whole run must never emit a responsibility move or a rehome.
const FORBIDDEN_STEPS = Object.freeze({
  backup: ['rehome', 'moveResponsibility'],
});

function factsOfWorld(world) {
  return {
    members: [...world.members.values()].map((m) => ({
      instanceId: m.instanceId,
      reachable: m.reachable,
      heldRevision: m.heldRevision,
      appliedPrimary: m.appliedPrimary,
      responsibilities: { ...m.responsibilities },
      rehome: m.rehome ? { ...m.rehome } : null,
    })),
    targetClaim: world.claim ? { ...world.claim } : null,
    sourceFence: world.fence ? { ...world.fence } : null,
    targetRole: world.role ? { ...world.role } : null,
    progress: world.progress
      ? { domains: { ...world.progress.domains }, at: world.progress.at }
      : null,
    coverage: world.coverage ? { ...world.coverage } : null,
    admittedOnTarget: [...world.admitted],
    // The old primary's own admission list. This world does not model the feed's admission
    // handshake at all (that is the participant/facts half, and the table rows above pin its two
    // directions); what it must prove is that the rule does not STALL an otherwise healthy copy, so
    // the old primary is modelled as admitting every member.
    admittedOnOld: [...SIM_MEMBERS],
    now: world.now,
  };
}

function snapshotWorld(world) {
  return JSON.stringify({
    phase: world.op.phase,
    claim: world.claim,
    fence: world.fence,
    role: world.role,
    coverage: world.coverage,
    progress: world.progress,
    admitted: [...world.admitted].sort(),
    members: [...world.members.values()],
  });
}

function applyStepOnce(world, step, history) {
  const { op, members } = world;
  switch (step.action) {
    case 'claimTarget':
      world.claim = { switchId: step.args.switchId };
      return;
    case 'enableTargetHub':
      world.role = { enabled: true, state: 'ready' };
      return;
    case 'applyAssignment': {
      const { instanceId, assignment } = step.args;
      const digest = assignment.coordinatorIds.join('|');
      const known = history.get(assignment.revision);
      if (known !== undefined && known !== digest) {
        throw new Error(`two different coordinatorIds at revision ${assignment.revision}: ${known} vs ${digest}`);
      }
      history.set(assignment.revision, digest);
      const m = members.get(instanceId);
      m.heldRevision = assignment.revision;
      m.appliedIds = digest;
      m.appliedPrimary = assignment.coordinatorIds[0];
      return;
    }
    case 'fenceSource':
      if (op.phase !== 'fenced') throw new Error(`fenceSource emitted in phase '${op.phase}'`);
      world.fence = { switchId: step.args.switchId, targetId: step.args.targetId, newRevision: step.args.newRevision };
      return;
    case 'rehome': {
      const m = members.get(step.args.instanceId);
      m.rehome = {
        role: step.args.role,
        homeInstanceId: step.args.homeInstanceId,
        homeRevision: step.args.revision,
      };
      return;
    }
    case 'moveResponsibility': {
      const m = members.get(step.args.instanceId);
      m.responsibilities[step.args.name] = step.args.assigneeInstanceId;
      return;
    }
    case 'releaseClaim':
      world.claim = null;
      return;
    case 'advance': {
      if (op.phase === step.toPhase) return; // a re-applied step is a no-op, never a transition
      if (!cs.canAdvance(op, step.toPhase)) {
        throw new Error(`advance ${op.phase} → ${step.toPhase} is not in the kind's transition table`);
      }
      if (op.phase === 'fenced' && step.toPhase === 'cancelled') {
        throw new Error('a fenced op must never move to cancelled');
      }
      op.phase = step.toPhase;
      return;
    }
    default:
      return; // wait — nothing to do
  }
}

function converged(world, kind, finalRevision) {
  for (const m of world.members.values()) {
    if (m.heldRevision !== finalRevision) return false;
    if (kind === 'backup') {
      // A backup op only changes the backup slot: the primary (`priorIds[0]`) keeps both
      // responsibilities and nobody's marker moves, so convergence is the assignment alone.
      if (m.appliedPrimary !== O) return false;
      if (m.responsibilities['memory-home'] !== O || m.responsibilities['fleet-updates'] !== O) return false;
      if (m.rehome !== null) return false;
      continue;
    }
    if (m.responsibilities['memory-home'] !== T || m.responsibilities['fleet-updates'] !== T) return false;
    const expectedRole = m.instanceId === T ? 'home' : 'member';
    if (!m.rehome || m.rehome.role !== expectedRole || m.rehome.homeInstanceId !== T
      || m.rehome.homeRevision < finalRevision) return false;
  }
  return true;
}

/**
 * Lead-review invariant, checked after every applied action of every run: for every
 * reachable member `m` whose `appliedPrimary` `p` is itself a reachable member,
 * `heldRevision(p) >= heldRevision(m)`.
 *
 * This is the property the fan-out order exists to protect: a member that applies `[p, …]@r` while
 * `p` still holds an older revision is speaking to `p` at a revision `p` does not have, which is
 * exactly the evidence `p` uses to step down. The plan may never produce that state.
 */
function checkPrimaryAhead(world, label) {
  for (const m of world.members.values()) {
    if (m.reachable !== true) continue;
    const p = m.appliedPrimary;
    if (typeof p !== 'string' || !p) continue;
    const primary = world.members.get(p);
    if (!primary || primary.reachable !== true) continue;
    if (primary.heldRevision < m.heldRevision) {
      throw new Error(
        `[${label}] ${m.instanceId}@${m.heldRevision} is ahead of the primary it names, ${p}@${primary.heldRevision}`,
      );
    }
  }
}

function runSimulation(kind, seed) {
  const rng = mulberry32(seed);
  const initial = kind === 'initial';
  const baseRevision = initial ? 0 : R;
  const priorIds = initial ? [] : [O, B];
  const op = {
    switchId: `${SW}-${seed}`,
    kind,
    phase: kind === 'backup' ? 'copying' : 'preparing',
    poolId: POOL,
    oldPrimaryId: initial ? null : O,
    targetId: T,
    priorIds,
    baseRevision,
  };
  const home = priorIds.length ? priorIds[0] : null;
  const members = new Map();
  for (const id of SIM_MEMBERS) {
    members.set(id, {
      instanceId: id,
      reachable: true,
      heldRevision: baseRevision,
      appliedIds: priorIds.join('|'),
      appliedPrimary: home,
      responsibilities: { 'memory-home': home, 'fleet-updates': home },
      rehome: null,
    });
  }
  // Every third switch seed starts with the target already carrying a marker that
  // names a THIRD machine (C) as its home — the state a node is left in when it synced to a home that
  // has since been replaced. The run must repair it in `preparing` (rehome T onto the outgoing primary
  // at the copy revision) and still converge with T as the only home. `foreignStart` is returned so
  // the caller can prove the seeding was not vacuous.
  const foreignStart = kind === 'switch' && seed % 3 === 0;
  if (foreignStart) {
    members.get(T).rehome = { role: 'member', homeInstanceId: C, homeRevision: baseRevision };
  }
  const finalRevision = cs.revisionsOf(op).final;
  const world = {
    op,
    members,
    claim: null,
    fence: null,
    role: null,
    coverage: null,
    admitted: new Set(),
    progress: kind === 'switch'
      ? { domains: { brain: { remaining: 5000 }, conversation: { remaining: 1200 }, history: { remaining: 700 } }, at: 0 }
      : null,
    now: 0,
  };
  const history = new Map([[baseRevision, priorIds.join('|')]]);
  // The world as it starts, kept verbatim: a `backup` op must leave responsibilities, markers and
  // applied primary EXACTLY as they were.
  const initialMembers = new Map([...members].map(([id, m]) => [id, JSON.parse(JSON.stringify(m))]));
  const seen = new Set();
  let iterations = 0;
  let complete = false;

  for (; iterations < SIM_CAP; iterations += 1) {
    world.now += 15000;
    // Random membership churn, non-target and non-old only; it stops well before the end so the
    // run is guaranteed to reach the terminal state.
    if (iterations < CHURN_UNTIL) {
      for (const id of [B, C]) {
        if (rng() < 0.1) members.get(id).reachable = !members.get(id).reachable;
      }
    } else if (iterations === CHURN_UNTIL) {
      for (const m of members.values()) m.reachable = true;
    }

    const step = cs.planNextStep(op, factsOfWorld(world));
    seen.add(stepKey(step));

    // World evolution the real reconciler observes: the target admits its peers one round trip at a
    // time once it holds the copy assignment, and progress drops by a fixed amount per
    // 'wait copying' tick.
    if (members.get(T).heldRevision > op.baseRevision) {
      for (const m of members.values()) {
        if (m.instanceId === T || !m.reachable) continue;
        if (rng() < 0.5) world.admitted.add(m.instanceId);
      }
    }
    if (step.action === 'wait' && step.reason === 'copying' && world.progress) {
      for (const name of ['brain', 'conversation', 'history']) {
        const domain = world.progress.domains[name];
        domain.remaining = Math.max(0, domain.remaining - 700);
      }
    }
    if (world.fence) world.coverage = { covered: true };

    applyStepOnce(world, step, history);
    // Crash simulation: a step whose effect landed but whose bookkeeping was lost re-runs. It must
    // be a no-op, and the next plan must be derived from the row plus the facts, never memory.
    if (step.action !== 'wait' && rng() < 0.25) {
      const before = snapshotWorld(world);
      applyStepOnce(world, step, history);
      if (snapshotWorld(world) !== before) {
        throw new Error(`[${kind} seed ${seed}] re-applying ${step.action} was not idempotent`);
      }
    }

    // A member is never ahead of the primary it names — after every applied action, including a
    // re-applied (crash) one.
    checkPrimaryAhead(world, `${kind} seed ${seed} after ${stepKey(step)}`);

    // Invariants, checked after every single step.
    if (kind === 'switch') {
      const targetMarker = members.get(T).rehome;
      if (targetMarker && targetMarker.role === 'home') {
        const oldMarker = members.get(O).rehome;
        if (!oldMarker || oldMarker.role !== 'member') {
          throw new Error(`[switch seed ${seed}] the target became home while the old primary was not a member`);
        }
      }
    }
    if (step.action === 'wait' && step.reason === 'complete' && converged(world, kind, finalRevision)) {
      complete = true;
      break;
    }
  }

  return { op, world, finalRevision, iterations, complete, seen, initialMembers, foreignStart };
}

function runSeeds(kind, seeds, seedBase) {
  const seen = new Set();
  let foreignStarts = 0;
  for (let i = 0; i < seeds; i += 1) {
    const seed = seedBase + i;
    const { op, world, finalRevision, complete, seen: runSeen, initialMembers, foreignStart } = runSimulation(kind, seed);
    if (foreignStart) foreignStarts += 1;
    for (const key of runSeen) seen.add(key);
    assert.ok(complete, `[${kind} seed ${seed}] did not reach wait 'complete' within ${SIM_CAP} iterations`);
    assert.equal(op.phase, 'done', `[${kind} seed ${seed}] terminal phase`);
    assert.ok(converged(world, kind, finalRevision), `[${kind} seed ${seed}] did not converge`);
    if (kind === 'backup') {
      // A backup op changes only the backup slot. Every member ends at R+1 on
      // `[priorIds[0], target]`, and responsibilities, markers and the applied primary are EXACTLY
      // what they were before the op ran — the primary keeps both responsibilities, no marker is
      // written, and no member was ever moved or rehomed.
      for (const m of world.members.values()) {
        const before = initialMembers.get(m.instanceId);
        assert.equal(m.heldRevision, finalRevision, `[backup seed ${seed}] ${m.instanceId} applied revision`);
        assert.equal(m.appliedIds, [O, T].join('|'), `[backup seed ${seed}] ${m.instanceId} applied list`);
        assert.equal(m.appliedPrimary, O, `[backup seed ${seed}] ${m.instanceId} applied primary`);
        assert.deepStrictEqual(m.responsibilities, before.responsibilities,
          `[backup seed ${seed}] ${m.instanceId} responsibilities changed`);
        assert.equal(m.responsibilities['memory-home'], O, `[backup seed ${seed}] ${m.instanceId} memory-home`);
        assert.equal(m.responsibilities['fleet-updates'], O, `[backup seed ${seed}] ${m.instanceId} fleet-updates`);
        assert.deepStrictEqual(m.rehome, before.rehome, `[backup seed ${seed}] ${m.instanceId} marker changed`);
        assert.equal(m.rehome, null, `[backup seed ${seed}] ${m.instanceId} marker is untouched`);
      }
      assert.deepStrictEqual(cs.pendingMembersOf(op, factsOfWorld(world)), [],
        `[backup seed ${seed}] pendingMembers`);
      continue;
    }
    for (const m of world.members.values()) {
      assert.equal(m.heldRevision, finalRevision, `[${kind} seed ${seed}] ${m.instanceId} applied revision`);
      assert.equal(m.responsibilities['memory-home'], T, `[${kind} seed ${seed}] ${m.instanceId} memory-home`);
      assert.equal(m.responsibilities['fleet-updates'], T, `[${kind} seed ${seed}] ${m.instanceId} fleet-updates`);
      if (m.instanceId === T) {
        assert.equal(m.rehome.role, 'home', `[${kind} seed ${seed}] target marker role`);
        assert.equal(m.rehome.homeInstanceId, T);
        assert.ok(m.rehome.homeRevision >= finalRevision);
      } else {
        assert.equal(m.rehome.role, 'member', `[${kind} seed ${seed}] ${m.instanceId} marker role`);
        assert.equal(m.rehome.homeInstanceId, T);
        assert.ok(m.rehome.homeRevision >= finalRevision);
      }
    }
    // Every member converged, so nothing is left owing the fan-out.
    assert.deepStrictEqual(cs.pendingMembersOf(op, factsOfWorld(world)), [],
      `[${kind} seed ${seed}] pendingMembers`);
  }
  for (const key of REQUIRED_STEPS[kind]) {
    assert.ok(seen.has(key), `[${kind}] the ${seeds} seeds never emitted ${key}`);
  }
  for (const key of FORBIDDEN_STEPS[kind] || []) {
    assert.equal(seen.has(key), false, `[${kind}] the ${seeds} seeds emitted ${key}, which a ${kind} op must never do`);
  }
  // Non-vacuity: the switch seeds that start with a FOREIGN target marker must be a
  // real part of the run, not an untaken branch — and every one of them still converged above.
  if (kind === 'switch') {
    assert.ok(foreignStarts > 0, `[switch] no seed started with a foreign target marker (${foreignStarts})`);
  }
}

// Non-vacuity of the invariant itself: a world in which the target took the copy before the old
// primary — the exact arrangement the target-first fan-out produced — must be rejected. This is the
// regression the lead review found, pinned as a test rather than left to the property run.
test('the primary-ahead invariant fires on a member ahead of the primary it names', () => {
  const world = (order) => {
    const m = (id, revision) => ({ instanceId: id, reachable: true, heldRevision: revision, appliedPrimary: O });
    const members = new Map([[T, m(T, R)], [O, m(O, R)], [B, m(B, R)]]);
    for (const id of order) members.get(id).heldRevision = COPY_REV;
    return { members };
  };

  // Primary-first (the fix): old primary then target — every member at or behind the primary it names.
  assert.doesNotThrow(() => checkPrimaryAhead(world([O, T]), 'fixed order'));

  // Target-first (the pre-fix order): T names O at R+1 while O still holds R.
  assert.throws(() => checkPrimaryAhead(world([T]), 'pre-fix order'),
    /T@6 is ahead of the primary it names, O@5/);

  // An unreachable or non-member primary is out of scope (nothing can be spoken to there).
  const unreachable = world([T]);
  unreachable.members.get(O).reachable = false;
  assert.doesNotThrow(() => checkPrimaryAhead(unreachable, 'unreachable primary'));
  assert.doesNotThrow(() => checkPrimaryAhead({ members: new Map([[T, { instanceId: T, reachable: true, heldRevision: COPY_REV, appliedPrimary: null }]]) }, 'no primary'));
});

test('1000 seeded crash/resume runs of a planned switch', () => {
  runSeeds('switch', 1000, 1);
});

test('200 seeded crash/resume runs of a takeover', () => {
  runSeeds('takeover', 200, 100001);
});

test('200 seeded crash/resume runs of an initial assignment', () => {
  runSeeds('initial', 200, 200001);
});

test('200 seeded crash/resume runs of a backup-only change', () => {
  runSeeds('backup', 200, 300001);
});

// --- Cancel and transitions ----------------------------------------------

test('cancelCheck allows a switch only before the pivot', () => {
  for (const phase of ['preparing', 'copying', 'ready']) {
    assert.deepStrictEqual(cs.cancelCheck(baseOp('switch', phase)), { allowed: true }, phase);
  }
  assert.deepStrictEqual(cs.cancelCheck(baseOp('switch', 'fenced')), { allowed: false, code: 'switch_past_pivot' });
  assert.deepStrictEqual(cs.cancelCheck(baseOp('switch', 'done')), { allowed: false, code: 'switch_past_pivot' });
  assert.deepStrictEqual(cs.cancelCheck(baseOp('switch', 'cancelled')), { allowed: false, code: 'switch_terminal' });
  assert.deepStrictEqual(cs.cancelCheck(baseOp('takeover', 'preparing')), { allowed: false, code: 'switch_not_cancellable' });
  assert.deepStrictEqual(cs.cancelCheck(baseOp('initial', 'preparing')), { allowed: false, code: 'switch_not_cancellable' });
  assert.deepStrictEqual(cs.cancelCheck(baseOp('backup', 'copying')), { allowed: false, code: 'switch_not_cancellable' });
  // The phase decides first for the non-switch kinds too.
  assert.deepStrictEqual(cs.cancelCheck(baseOp('backup', 'done')), { allowed: false, code: 'switch_past_pivot' });
});

test('canAdvance follows the kind’s own path', () => {
  const cases = [
    ['switch', 'preparing', 'copying', true],
    ['switch', 'preparing', 'fenced', false],
    ['switch', 'preparing', 'cancelled', true],
    ['switch', 'copying', 'ready', true],
    ['switch', 'copying', 'done', false],
    ['switch', 'copying', 'cancelled', true],
    ['switch', 'ready', 'fenced', true],
    ['switch', 'ready', 'copying', true],
    ['switch', 'ready', 'cancelled', true],
    ['switch', 'fenced', 'done', true],
    ['switch', 'fenced', 'copying', false],
    ['switch', 'done', 'cancelled', false],
    ['switch', 'cancelled', 'done', false],
    ['takeover', 'preparing', 'fenced', true],
    ['takeover', 'preparing', 'copying', false],
    ['takeover', 'fenced', 'done', true],
    ['takeover', 'copying', 'ready', false],
    ['initial', 'preparing', 'fenced', true],
    ['initial', 'preparing', 'copying', false],
    ['initial', 'fenced', 'done', true],
    ['backup', 'copying', 'done', true],
    ['backup', 'copying', 'ready', false],
    ['backup', 'copying', 'cancelled', false],
    ['backup', 'preparing', 'copying', false],
  ];
  for (const [kind, from, to, expected] of cases) {
    assert.equal(cs.canAdvance(baseOp(kind, from), to), expected, `${kind} ${from} → ${to}`);
  }
  assert.equal(cs.canAdvance(baseOp('nope', 'preparing'), 'copying'), false);
  assert.equal(cs.canAdvance(baseOp('switch', 'nope'), 'copying'), false);
  assert.equal(cs.canAdvance(null, 'copying'), false);
});

test('SWITCH_TRANSITIONS and the constants are exported, frozen and exact', () => {
  assert.deepStrictEqual(cs.SWITCH_TRANSITIONS, {
    preparing: ['copying', 'fenced', 'cancelled'],
    copying: ['ready', 'cancelled', 'done'],
    ready: ['fenced', 'copying', 'cancelled'],
    fenced: ['done'],
    done: [],
    cancelled: [],
  });
  assert.ok(Object.isFrozen(cs.SWITCH_TRANSITIONS));
  assert.ok(Object.isFrozen(cs.SWITCH_TRANSITIONS.preparing));
  assert.ok(Object.isFrozen(cs.KINDS));
  assert.ok(Object.isFrozen(cs.PHASES));
  assert.deepStrictEqual([...cs.KINDS], ['switch', 'takeover', 'initial', 'backup']);
  assert.deepStrictEqual([...cs.PHASES], ['preparing', 'copying', 'ready', 'fenced', 'done', 'cancelled']);
  assert.equal(cs.COPY_DONE_THRESHOLD, 500); // = MAX_PAGE_ENTRIES, lib/population-data-native.js
  assert.equal(cs.TAKEOVER_PROBE_GAP_MS, 30000);
  assert.equal(cs.TAKEOVER_HINT_AFTER_MS, 600000);
});

// --- pendingMembersOf -----------------------------------------------------------

test('pendingMembersOf lists what still owes the fan-out, sorted by instanceId', () => {
  const op = baseOp('switch', 'done');
  const all = facts([settledAt(T), settledAt(O), settledAt(B), settledAt(C)]);
  assert.deepStrictEqual(cs.pendingMembersOf(op, all), []);

  const behind = facts([
    settledAt(T),
    settledAt(O),
    member(B, { reachable: false }), // applied R, no responsibilities, no marker, unreachable
    member(C, {
      heldRevision: FINAL_REV,
      appliedPrimary: T,
      responsibilities: { 'memory-home': T, 'fleet-updates': O },
    }),
  ]);
  assert.deepStrictEqual(cs.pendingMembersOf(op, behind), [B, C]);

  const unrehomed = facts([
    settledAt(T),
    settledAt(O),
    member(B, {
      heldRevision: FINAL_REV,
      appliedPrimary: T,
      responsibilities: { 'memory-home': T, 'fleet-updates': T },
    }),
  ]);
  assert.deepStrictEqual(cs.pendingMembersOf(op, unrehomed), [B]);

  // The brief scopes the responsibilities/rehome clauses to done|fenced; before the pivot only the
  // applied revision counts, so everyone below the final revision is listed.
  const copying = facts([copied(T), copied(O), member(B)]);
  assert.deepStrictEqual(cs.pendingMembersOf(baseOp('switch', 'copying'), copying), ['B', 'O', 'T']);
  assert.deepStrictEqual(cs.pendingMembersOf(baseOp('switch', 'preparing'), facts([member(T), member(O)])), ['O', 'T']);

  // A backup op moves neither a responsibility nor a marker, so its `done` phase has only the
  // applied-revision clause: converged at R+1 with the primary still holding both responsibilities
  // and no marker anywhere is pending-free.
  const backupOp = baseOp('backup', 'done');
  const backedUp = facts([copied(T), copied(O), copied(B), copied(C)]);
  assert.deepStrictEqual(cs.pendingMembersOf(backupOp, backedUp), []);
  assert.deepStrictEqual(
    cs.pendingMembersOf(backupOp, facts([copied(T), copied(O), member(B)])),
    ['B'],
    'only the applied revision counts for a backup op',
  );
  // …and the switch reading of the same world (responsibilities on the primary, no markers) would
  // list everyone, which is the difference the backup exception exists for.
  assert.deepStrictEqual(
    cs.pendingMembersOf(baseOp('switch', 'done'), facts([copied(T), copied(O), copied(B), copied(C)])),
    ['B', 'C', 'O', 'T'],
  );
});

// --- Purity --------------------------------------------------------------

function requiresOf(source) {
  return [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]);
}

test('lib/coordinator-switch.js requires nothing outside Node built-ins', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'coordinator-switch.js'), 'utf8');
  const externals = requiresOf(source).filter((name) => !name.startsWith('node:'));
  assert.deepStrictEqual(externals, [], 'the planning core must stay dependency-free');
  // No I/O, no clock, no timers, no env reads: it decides, the reconciler acts.
  for (const banned of ['process.env', 'setTimeout', 'setInterval', 'Date.now', 'new Date', 'fs.', 'http']) {
    assert.equal(source.includes(banned), false, `lib/coordinator-switch.js must not mention ${banned}`);
  }
});

test('the flag module reaches only lib/env-flags.js and the flag is ON by default', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'coordinator-switch-flag.js'), 'utf8');
  const externals = requiresOf(source).filter((name) => !name.startsWith('node:'));
  assert.deepStrictEqual(externals, ['./env-flags']);

  const flag = require('../lib/coordinator-switch-flag');
  assert.equal(typeof flag.coordinatorSwitchEnabled, 'function');
  const saved = process.env.CTM_COORDINATOR_SWITCH;
  try {
    delete process.env.CTM_COORDINATOR_SWITCH;
    assert.equal(flag.coordinatorSwitchEnabled(), true, 'default is ON in source');
    process.env.CTM_COORDINATOR_SWITCH = '0';
    assert.equal(flag.coordinatorSwitchEnabled(), false);
    process.env.CTM_COORDINATOR_SWITCH = '1';
    assert.equal(flag.coordinatorSwitchEnabled(), true);
  } finally {
    if (saved === undefined) delete process.env.CTM_COORDINATOR_SWITCH;
    else process.env.CTM_COORDINATOR_SWITCH = saved;
  }
});
