'use strict';

// The READ-ONLY data route behind the one-time
// repo-trust card (public/js/setup-repo-trust-card.js).
//
//   GET /api/admin/repo-trust/candidates
//     -> { ok, enforce, listed: [root…],
//          candidates: [{ root, sources: ['ctm'|'project'|'listed'], listed: bool }],
//          answered: bool, needsAnswer: bool }
//
// `needsAnswer` is the EXISTING
// Setup attention flag: true on a home that is NOT fresh (it has booted before — `ctm_last_boot_at` is
// present, so it was migrated or upgraded) where the owner has NEVER made a repo-trust choice (the
// `repo_trust_enforce` flag is ABSENT — a stored `false` is a choice — AND the card's own answered
// marker is absent). It is a READ-ONLY derivation: showing the flag writes nothing and never enables
// enforcement. A fresh install seeds `repo_trust_enforce` at boot (lib/repo-trust-first-run.js), so
// `needsAnswer` is false there; an explicit prior choice keeps it false forever. `migrated` reports the
// freshness fact alone (this home booted before), so the card can say why repo trust is not on yet.
//
// WHY A CANDIDATE LIST. The owner has to answer one question — "which of these repositories may run
// their own `.ctm.json` / `.ctm-hooks.json`?" — and to answer it the card needs the union of the
// repositories this machine already knows about: CTM's own checkout (`trustedRepos.proposedSeed()`),
// the registered projects (the same rows `GET /api/projects` returns), and whatever the trust list
// already holds. `trustedRepos.repoRootOf` maps every one of those to its repo ROOT, so a stored
// WORKTREE entry normalises to its main working tree and the card offers to replace it.
//
// IT CHANGES NOTHING. This route is a read: it writes no setting, it explores no directory the other
// rows do not already name, and it never turns enforcement on. `answered` is the card's own one-time
// marker (`ui_repo_trust_card_answered`, a `ui_`-family UI preference — see
// lib/settings-key-policy.js SETTING_KEY_PREFIX_FAMILIES); `enforce` is the tri-state conclusion
// lib/trusted-repos.js publishes (the literal `true` flag TOGETHER with a usable list), never the raw
// flag alone.
//
// Auth (lib/auth-rules/init/02.js): the admin settings row's scope, reading only (admin + read, no
// step-up, no ingress step-up) — the same admin scope as PUT /api/admin/settings/:key, and nothing
// here is a write.
//
// Wiring (server/init/13.js): `configure({ getSetting, listProjectRoots, sendJsonResponse })` then
// `register()` — the same idiom as lib/api/admin-settings.js. `getSetting` is the published control
// snapshot every other main-thread setting read uses (init/03.js forbids a direct `dbModule.getSetting`
// on the main thread, which is also why lib/trusted-repos.js is configured with it).

const { registerApiRoutes } = require('../api-router');
const trustedRepos = require('../trusted-repos');

// The one-time card's marker. A `ui_` preference: writable through PUT /api/settings
// (lib/settings-key-policy.js SETTING_KEY_PREFIX_FAMILIES) and it trusts nothing on its own.
const CARD_ANSWERED_KEY = 'ui_repo_trust_card_answered';
// The flag whose PRESENCE — any value, `true` OR `false` — is the owner's own repo-trust answer. Read
// here (raw, never through trustedRepos.readTrustState's `enforce` CONCLUSION) so a stored `false` is
// still "answered" and is never re-prompted.
const ENFORCE_KEY = 'repo_trust_enforce';
// The freshness marker every boot writes (server/parts/57-pid-command.js): present on any home that has
// booted before, i.e. any home that was MIGRATED or UPGRADED rather than freshly installed.
const LAST_BOOT_KEY = 'ctm_last_boot_at';

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

// One settings read that never throws: a reader that blows up is "the key was not set", exactly the
// degrade-open posture lib/trusted-repos.js takes on every failed read.
function _readSetting(key, fallback) {
  const read = _deps && typeof _deps.getSetting === 'function' ? _deps.getSetting : null;
  if (!read) return fallback;
  try {
    const value = read(key, fallback);
    return value === undefined ? fallback : value;
  } catch (error) {
    void error; /* REPORT: a failed settings read is "not set" — the card then shows every candidate un-answered */
    return fallback;
  }
}

// The union of the three sources, mapped through `trustedRepos.repoRootOf` and de-duplicated by repo
// root, in a fixed order (seed, projects, stored list). `listed` is the stored list normalised the
// same way, so a stored worktree entry shows up as the root the card would write back.
//
// Pure apart from `repoRootOf`'s own ledgered/memoised canonicalisation: no DOM, no network, so the
// focused tests can pin the selection rules directly.
function candidateRows({ seeds = [], projects = [], listed = [] } = {}) {
  const rows = new Map();
  const add = (value, source) => {
    const root = trustedRepos.repoRootOf(value);
    if (!root) return;
    let row = rows.get(root);
    if (!row) {
      row = { root, sources: [] };
      rows.set(root, row);
    }
    if (!row.sources.includes(source)) row.sources.push(source);
  };
  for (const seed of Array.isArray(seeds) ? seeds : []) add(seed, 'ctm');
  for (const project of Array.isArray(projects) ? projects : []) add(project, 'project');
  const listedRoots = new Set();
  for (const entry of Array.isArray(listed) ? listed : []) {
    add(entry, 'listed');
    const root = trustedRepos.repoRootOf(entry);
    if (root) listedRoots.add(root);
  }
  const candidates = [...rows.values()].map((row) => ({
    root: row.root,
    sources: row.sources.slice(),
    listed: listedRoots.has(row.root),
  }));
  return { listed: [...listedRoots], candidates };
}

// A key counts as ABSENT for `undefined`/`null` — the same rule lib/repo-trust-first-run.js applies
// (a stored `false` or `[]` is the owner's own answer, never "not set").
function _isAbsent(value) {
  return value === undefined || value === null;
}

// Pure and total: the freshness + "needs an answer" derivation the card is flagged from.
//   * `migrated`  — this home has booted before (`ctm_last_boot_at` present), so it is a MIGRATED or
//     UPGRADED home, never a fresh install.
//   * `needsAnswer` — `migrated` AND the owner has made NO repo-trust choice: `repo_trust_enforce` is
//     ABSENT (a stored `true` OR `false` is a choice) AND the card's answered marker is absent. A
//     read that failed is "not set" (degrade-open), so an unreadable settings store never flags.
function trustChoiceState({ enforceFlag, answered, lastBoot } = {}) {
  const migrated = !_isAbsent(lastBoot);
  const chosen = !_isAbsent(enforceFlag) || answered === true;
  return { migrated, needsAnswer: migrated && !chosen };
}

async function handleGetRepoTrustCandidates(req, res) {
  const send = (status, payload) => _deps.sendJsonResponse(res, status, payload);
  // The tri-state read through THIS route's own reader: `enforce` is the conclusion (flag true AND a
  // usable list), `list` is already normalised and de-duplicated by lib/trusted-repos.js.
  const state = trustedRepos.readTrustState((key, fallback) => _readSetting(key, fallback));
  let projects = [];
  if (_deps && typeof _deps.listProjectRoots === 'function') {
    try {
      const rows = await _deps.listProjectRoots();
      projects = Array.isArray(rows) ? rows : [];
    } catch (error) {
      void error; /* REPORT: the registered projects are unavailable; the card still offers the seed and the stored list */
      projects = [];
    }
  }
  const { listed, candidates } = candidateRows({
    seeds: trustedRepos.proposedSeed(),
    projects,
    listed: state.list,
  });
  // The attention flag. A READ — every value below is read, never written, so showing the card on a
  // migrated home never turns enforcement on and never rewrites a prior answer.
  const answered = _readSetting(CARD_ANSWERED_KEY, false) === true;
  const { migrated, needsAnswer } = trustChoiceState({
    enforceFlag: _readSetting(ENFORCE_KEY, undefined),
    answered,
    lastBoot: _readSetting(LAST_BOOT_KEY, undefined),
  });
  send(200, {
    ok: true,
    enforce: state.enforce,
    listed,
    candidates,
    answered,
    migrated,
    needsAnswer,
  });
}

function register() {
  registerApiRoutes('repo-trust-card', [
    {
      method: 'GET',
      path: '/api/admin/repo-trust/candidates',
      handler: handleGetRepoTrustCandidates,
    },
  ]);
}

module.exports = {
  CARD_ANSWERED_KEY,
  ENFORCE_KEY,
  LAST_BOOT_KEY,
  configure,
  candidateRows,
  trustChoiceState,
  handleGetRepoTrustCandidates,
  register,
};
