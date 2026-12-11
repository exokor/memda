'use strict';

// The ONE
// spawn-family matcher and work-item resolver, shared by the census (bin/oneoff-census.js) and
// the reaper's adoption step (lib/oneoff/adopt.js).
//
// WHY IT IS ITS OWN MODULE. The census's `--plan` prints what the reaper's first tick will do
// with a queue-spawned session; the reaper then does it. If the two ever spelled the family regexes
// separately they would drift, and a plan an operator approved would not be the plan that ran. Both
// modules therefore import THIS file — there is no second copy of the patterns, and the census's own
// test asserts the agreement on one fixture (tests-integration/oneoff-adopt-orphan.test.js).
//
// THE FAMILIES. A fixer session's branch is `fix/<16hex>` (the legacy per-request fixer) or
// `fix/red-<id>-a<n>` (the `attemptNameFor`); a resolver's is `sync/origin-<tip12>`
// (lib/fleet-resolver.js `branchFor`). The worktree directory is the SAME name with `/` folded to `-`
// — the twin an agent's rename leaves behind, and the second place the work item is read from.
//
// PURE: no fs, no git, no clock. `workItemFor` answers what a NAME says about a work item; whether
// that work item is open is the caller's own reader (the census reads fix-request files and
// resolver.json; the reaper asks its injected `workItems.isClosed`). Keeping the two apart is what
// lets the census stay read-only.
//
// SPAWNER-RECORDS. A session spawned before the origin row / ledger existed has no row to vouch
// for it, and its checkout may since have been re-pointed at the main checkout (branch `main`), so its
// NAME names nothing. The spawner's own durable record still does — so the two pure readers that turn
// one (a resolver record, a fix-request record) into the work item it names live HERE, beside the
// matcher, and `lib/api/fleet.js` (the adoption reader) is their only caller.

const path = require('node:path');

/**
 * The spawn families, both spellings each. Order matters only for readability — the patterns
 * are disjoint.
 * @type {ReadonlyArray<[RegExp, string, string]>} `[pattern, flavor, workKind]`
 */
const FAMILY_PATTERNS = Object.freeze([
  [/^fix\/([0-9a-f]{16})$/, 'per_request', 'fix_request'],
  [/^fix-([0-9a-f]{16})$/, 'per_request', 'fix_request'],
  // The optional trailing `-<digits>` is the SPAWN GUARD'S slot suffix. The guard appends it to
  // both spellings, but only the branch one is renamed into place, so the name that can be left on disk
  // after a rolled-back create (or a request that closes with its tree still there) is
  // `fix-red-<id>-a<n>-<slot>` — no `fix/` prefix. Without this group that spelling classifies
  // `spawnFamily:false` and is skipped by the reaper's orphan pass (`lib/oneoff/reaper.js`,
  // `if (!family.spawnFamily) continue`), the ONE automatic cleanup there is. Group 1 stays the
  // fix-request id — other code reads it.
  [/^fix\/red-([0-9a-f]{16})-a\d+(?:-\d+)?$/, 'red_fixer', 'fix_request'],
  [/^fix-red-([0-9a-f]{16})-a\d+(?:-\d+)?$/, 'red_fixer', 'fix_request'],
  [/^sync\/origin-([0-9a-f]{6,40})$/, 'fleet_resolver', 'sync_job'],
  [/^sync-origin-([0-9a-f]{6,40})$/, 'fleet_resolver', 'sync_job'],
  // The self-restart
  // DEBUGGER's own family. Its branch is `fix/self-restart-<hash16>-a<n>` and its worktree the same
  // with `/` folded to `-` (lib/self-restart-agent-effects.js `debuggerNames`). Without this pair the
  // debugger's leftovers classify `spawnFamily:false` and the reaper's orphan pass skips them — the
  // one automatic cleanup there is (the same failure mode the comment above records).
  [/^fix\/self-restart-([0-9a-f]{16})-a\d+$/, 'self_restart_debugger', 'self_restart_incident'],
  [/^fix-self-restart-([0-9a-f]{16})-a\d+$/, 'self_restart_debugger', 'self_restart_incident'],
]);

/**
 * The local-branch namespaces the orphan pass reads (`git for-each-ref`): `refs/heads/fix`
 * matches `fix` and `fix/*`, `refs/heads/sync` matches `sync` and `sync/*`. Nothing outside them is
 * ever a candidate, so the bulk of a busy checkout (the mostly human and lane branches) is
 * never even listed.
 */
const ORPHAN_BRANCH_GLOBS = Object.freeze(['refs/heads/fix', 'refs/heads/sync']);

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Classify a branch name OR a worktree directory name as one of the spawn families.
 *
 * @param {string} name a branch name (`fix/<16hex>`) or a worktree directory basename (`fix-<16hex>`)
 * @returns {{spawnFamily: boolean, flavor: string, workKind: string, workKey: string}}
 */
function classifyName(name) {
  const raw = stringOf(name).trim();
  for (const [pattern, flavor, workKind] of FAMILY_PATTERNS) {
    const match = pattern.exec(raw);
    if (match) return { spawnFamily: true, flavor, workKind, workKey: match[1] };
  }
  return { spawnFamily: false, flavor: '', workKind: 'unknown', workKey: '' };
}

/**
 * The work-item lookup for one session or one leftover: read the BRANCH name, and when that names
 * nothing readable (an agent renamed the branch) the worktree DIRECTORY name — the twin the spawner
 * gave it. `name` is whichever of the two answered, so a caller can log what it read without
 * repeating the rule.
 *
 * @param {{branch?: string, cwd?: string}} input
 * @returns {{spawnFamily: boolean, flavor: string, workKind: string, workKey: string,
 *            source: ''|'branch'|'worktree', name: string}}
 */
function workItemFor({ branch = '', cwd = '' } = {}) {
  let classification = classifyName(branch);
  let source = classification.spawnFamily ? 'branch' : '';
  let name = stringOf(branch).trim();
  if (!classification.spawnFamily) {
    const dir = path.basename(stringOf(cwd).trim());
    classification = classifyName(dir);
    if (classification.spawnFamily) {
      source = 'worktree';
      name = dir;
    }
  }
  return { ...classification, source, name };
}

/**
 * The work KEY a fleet-sync RESOLVER RECORD carries — the 12-hex tip its branch
 * spells (`sync/origin-<tip12>`, read through `classifyName`, the ONE family matcher), else its own
 * `tip` truncated to 12. PURE; a record that names neither answers `''`.
 *
 * WHY THIS IS HERE. A session spawned before the ledger existed has no `oneoff_attempts` row, so its
 * work item can only be read off the spawner's own durable record — and the key it is filed under must
 * be the same spelling `lib/oneoff/payload.js#buildOneOffWorkItems` compares a live record against
 * (`current.key`, `current.tip`, `current.branch`).
 *
 * @param {{branch?: string, tip?: string}} record
 * @returns {string}
 */
function syncWorkKeyOf(record) {
  const row = record && typeof record === 'object' ? record : {};
  const classified = classifyName(row.branch);
  if (classified.workKind === 'sync_job' && classified.workKey) return classified.workKey;
  return stringOf(row.tip).slice(0, 12);
}

/**
 * The session ids a MERGE-QUEUE fix-request record PROVES the queue
 * spawned — its live `fixer` stamp, every `attempts[]` entry, and the legacy single `session` field
 * (a bare id, or an object carrying one) ONLY when that field says `op: 'spawn'`. PURE; a record that
 * names none answers `[]`, and duplicates are folded.
 *
 * WHY THE LEGACY FIELD IS CONDITIONAL. The three spellings are the record's own history
 * (`lib/landing/fix-request.js` wrote a bare `session`, then a `fixer` stamp, then `attempts[]`), so a
 * session from any era is found — but a legacy `session` is NOT by itself spawn evidence. The merger
 * writes `op: 'spawn'` when it CREATED the session and `op: 'wake'` when it only WOKE a lane that
 * already existed (the same `spawn` vs `wake` classification `bin/red-notice-census.js` makes), and a
 * woken session belongs to whoever already owns it — a program EM, a program lane, the owner. Reading
 * a `wake` (or an absent `op`) as ownership is exactly the mis-adoption this narrows: a one-off reaper
 * can adopt a live program EM session and then close it.
 *
 * @param {object} record one request from `readFixRequests`
 * @returns {string[]}
 */
function fixRequestSessionIds(record) {
  const row = record && typeof record === 'object' ? record : {};
  const ids = [];
  const add = (value) => {
    const id = value && typeof value === 'object' ? (value.sessionId || value.id) : value;
    const text = stringOf(id).trim();
    if (text && !ids.includes(text)) ids.push(text);
  };
  add(row.fixer && typeof row.fixer === 'object' ? row.fixer.sessionId : '');
  for (const attempt of Array.isArray(row.attempts) ? row.attempts : []) {
    add(attempt && typeof attempt === 'object' ? attempt.sessionId : '');
  }
  // The legacy field is spawn evidence only when the record itself says the queue spawned it.
  // A bare id (or one carrying any other `op`) names a session the queue only WOKE, so it contributes
  // nothing — see the JSDoc above.
  const legacy = row.session;
  if (legacy && typeof legacy === 'object' && legacy.op === 'spawn') add(legacy);
  return ids;
}

module.exports = { FAMILY_PATTERNS, ORPHAN_BRANCH_GLOBS, classifyName, workItemFor, syncWorkKeyOf, fixRequestSessionIds };
