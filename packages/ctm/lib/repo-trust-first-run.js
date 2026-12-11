'use strict';

// The FIRST-RUN repo-trust seed.
//
// WHY. A repo-local `.ctm.json` / `.ctm-hooks.json` / project plugin runs with no owner trust until
// `repo_trust_enforce` is `true` AND `trusted_repo_roots` is a list (lib/trusted-repos.js). A FRESH
// install therefore closes for the user ONCE, at CTM's first boot: CTM trusts its own
// checkout (lib/trusted-repos.js#proposedSeed) and turns enforcement on, so the one repository the
// user just installed is trusted and nothing else is.
//
// THIS IS THE ONLY THING THAT TURNS ENFORCEMENT ON BY ITSELF, and it is deliberately narrow:
//   * It runs only when the FRESH-INSTALL marker `<dataDir>.env` `CTM_REPO_TRUST_FIRST_RUN=1` is in
//     effect (tools/setup.js `runIfNeeded` and create-memda's `writeFreshSharedConfig` write it ONLY
//     when they CREATE the .env — an existing install never gets the line, so an upgrade is a no-op);
//   * AND only when NONE of the three settings it would touch already exist. An install whose owner
//     already answered the card (`ui_repo_trust_card_answered`), already set a list, or already
//     turned the flag on is left EXACTLY as it is (the contract's upgrade rule);
//   * AND only when this home has NEVER booted: `ctm_last_boot_at` (written by every boot's restore
// path, server/parts/57-pid-command.js, after this point) is absent. A MIGRATED or cut-over home
// carries its settings table, so it is an upgrade even if an installer wrote it a fresh `.env`
// with the marker (EM: a migrated home is never a fresh install).
//
// The five conditions, ALL of which must hold
//   1. `process.env.CTM_REPO_TRUST_FIRST_RUN === '1'` (a launcher's `0` in the PROCESS env wins over
//      the `.env` line — CTM's loader only fills UNSET variables; server/init/01.js);
//   2. `repo_trust_enforce` is ABSENT (`undefined`/`null`);
//   3. `trusted_repo_roots` is ABSENT;
//   4. `ui_repo_trust_card_answered` is ABSENT;
//   5. `ctm_last_boot_at` is ABSENT (no earlier boot of this home, so not migrated, not upgraded).
// Then it writes `trusted_repo_roots = proposedSeed()` (an array, possibly empty) and THEN
// `repo_trust_enforce = true`, through the SAME `setSetting` store the admin route writes
// (PUT /api/admin/settings:key). The flag is written LAST, so a write that fails leaves enforcement
// OFF — the safe direction. It logs exactly one `[repo-trust] first run: ...` line.
//
// It NEVER throws into boot: every dependency is injectable (so the focused unit test needs no DB),
// any state other than "all four hold" is a silent no-op, and a failure is REPORTED and swallowed.
//
// Precedent for the "read the persisted value, not a snapshot" boot read: the published control
// snapshot (server/init/09.js) is refreshed ASYNCHRONOUSLY after boot (server/init/05.js schedules the
// startup refresh; server/parts/06-run-ctm.js publishes it on `db-owner-ready`), so at the boot point
// this module runs it is still EMPTY. The snapshot cannot answer "does this key already exist" (the
// whole point of conditions 2-4), so the boot wiring reads the persisted setting synchronously before
// the listeners serve (server/init/13.js) — exactly the "after the settings DB is usable" point.

const ENV_FLAG = 'CTM_REPO_TRUST_FIRST_RUN';
const ENFORCE_KEY = 'repo_trust_enforce';
const LIST_KEY = 'trusted_repo_roots';
const ANSWERED_KEY = 'ui_repo_trust_card_answered';
const LAST_BOOT_KEY = 'ctm_last_boot_at';

// A key counts as PRESENT for any value other than `undefined`/`null` — a stored
// `false` or `[]` is the owner's own answer and is never overwritten.
function _isAbsent(value) {
  return value === undefined || value === null;
}

// One settings read that never throws: a reader that blows up is "the key was not set" — the same
// degrade-open posture lib/trusted-repos.js takes. Returns `{ ok, value }`.
function _read(read, key) {
  try {
    return { ok: true, value: read(key, undefined) };
  } catch (error) {
    void error; /* REPORT: a failed settings read is reported by the caller as an unseeded boot */
    return { ok: false, value: undefined };
  }
}

// One settings write. The production writer is synchronous at boot (the DB-owner worker is not armed
// yet, server/parts/06-run-ctm.js#_prepareDbOwnerAndArm), and the injected test writer is a plain
// function; a thenable result (a future async writer) has its rejection attached so it can never
// become an unhandled rejection. Returns true when the write did not throw synchronously.
function _write(write, key, value) {
  let result;
  try {
    result = write(key, value);
  } catch (error) {
    console.error(`[repo-trust] first-run seed could not write "${key}": ${(error && error.message) || error}`);
    return false;
  }
  if (result && typeof result.catch === 'function') {
    result.catch((error) => {
      console.error(`[repo-trust] first-run seed could not write "${key}": ${(error && error.message) || error}`);
    });
  }
  return true;
}

/**
 * Seed repo trust on a fresh install's first boot. Injectable, so the focused unit test needs no DB.
 *
 * @param {object} deps
 * @param {(key: string, defaultValue?: unknown) => unknown} deps.getSetting  persisted-setting reader
 * @param {(key: string, value: unknown) => unknown} deps.setSetting             the admin-route store
 * @param {NodeJS.ProcessEnv|object} deps.env                                   the resolved process env
 * @param {() => string[]} deps.proposedSeed                                    lib/trusted-repos.js#proposedSeed
 * @param {(line: string) => void} [deps.log]                                   one-line logger (default console.log)
 * @returns {{ seeded: boolean, reason: string }}
 */
function seedOnFirstRun({ getSetting, setSetting, env, proposedSeed, log } = {}) {
  const read = typeof getSetting === 'function' ? getSetting : null;
  const write = typeof setSetting === 'function' ? setSetting : null;
  const seedFn = typeof proposedSeed === 'function' ? proposedSeed : null;
  const e = env && typeof env === 'object' ? env : {};
  const say = typeof log === 'function' ? log : (line) => console.log(line);

  if (!read || !write || !seedFn) return { seeded: false, reason: 'missing-dependencies' };

  // (1) the fresh-install marker, as resolved AFTER .env is applied. A process-env `0` (a launcher)
  // wins over the file, because CTM's loader only fills unset variables (server/init/01.js).
  if (String(e[ENV_FLAG] || '') !== '1') return { seeded: false, reason: 'flag-not-set' };

  // (2)-(4) the three settings it would touch must ALL be absent, and (5) this home never booted.
  const enforce = _read(read, ENFORCE_KEY);
  const list = _read(read, LIST_KEY);
  const answered = _read(read, ANSWERED_KEY);
  const lastBoot = _read(read, LAST_BOOT_KEY);
  if (!enforce.ok || !list.ok || !answered.ok || !lastBoot.ok) return { seeded: false, reason: 'read-failed' };
  if (!_isAbsent(enforce.value)) return { seeded: false, reason: 'enforce-present' };
  if (!_isAbsent(list.value)) return { seeded: false, reason: 'list-present' };
  if (!_isAbsent(answered.value)) return { seeded: false, reason: 'answered-present' };
  if (!_isAbsent(lastBoot.value)) return { seeded: false, reason: 'booted-before' };

  const proposed = seedFn();
  const seed = Array.isArray(proposed) ? proposed : [];

  // The LIST first, then the FLAG — so a failure between the two leaves enforcement OFF.
  if (!_write(write, LIST_KEY, seed)) return { seeded: false, reason: 'write-failed' };
  if (!_write(write, ENFORCE_KEY, true)) return { seeded: false, reason: 'write-failed' };

  say(`[repo-trust] first run: enforcement ON, trusted: ${JSON.stringify(seed)}`);
  return { seeded: true, reason: 'seeded' };
}

module.exports = {
  seedOnFirstRun,
  ENV_FLAG,
  ENFORCE_KEY,
  LIST_KEY,
  ANSWERED_KEY,
  LAST_BOOT_KEY,
};
