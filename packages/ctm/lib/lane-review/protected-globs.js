'use strict';

// The repo-root script directory, resolved rather than spelled: the oss export renames root `bin/` to
// `tools/` and rewrites exact path literals but never a glob, so a literal `bin/relay-*` protected nothing.
// packages/shared/repo-root is itself import-light, so this module stays a leaf for test-reach purposes.
const ROOT_BIN = require('@memda/shared/repo-root').binDirName(__dirname);

// The built-in
// PROTECTED (`DENY_PATHS`) and TOOLING (`TOOLING_GLOBS`) glob lists, as an IMPORT-FREE LEAF.
//
// WHY A LEAF. Until this extraction the lists lived in lib/program/staffing.js, a
// module whose own requires (`../launch-model-override`, `../env-flags`, `../native-lead-model`) reach
// the whole model-selection cluster. Every caller that only wanted the globs — the `land submit` gate
// (lib/landing/final-review-gate.js) and the pre-commit check (tools/review-level-check.js) — therefore
// dragged that cluster into its test-reach closure: ~325 landing tests began reaching the model rules,
// and `tools/test-reach-lint.js` reported `hubFilesOver25Pct 143 > ceiling 140`. The lists depend on
// nothing, so moving them here (and re-exporting them from lib/program/staffing.js, which keeps their
// meanings owned there) removes that import edge without changing a single value.
//
// The deny list is REPO-RELATIVE — every glob is matched against paths written from the
// repository ROOT (`packages/ctm/lib/landing/x.js`), the way a lane brief writes `scope_paths`.
// `globToRegExp` (lib/landing/train.js) anchors every pattern at `^`, so the previous bare
// `lib/landing/**` / `bin/land*` matched NONE of them and the protected-path gate never fired. The
// `**/` prefix compiles to `(?:[^/]*/)*` (zero or more leading directories), so a `**/`-prefixed entry
// matches a repo-root path AND the project-relative spelling (`lib/landing/x.js`); an entry WITHOUT the
// prefix (`bin/relay-*`, `tools/privacy/**`) is rooted at the repository root only.
//
// Every glob here is pinned by tests/program-lane-tier-policy.test.js against a real
// `git ls-files` path (two are documented there as untrackable by design), so a renamed tree turns the
// test red instead of silently protecting nothing.
const DENY_PATHS = Object.freeze([
  '**/bin/land*', '**/lib/landing/**', '**/migrations/**',
  '**/auth*/**', '**/secrets/**', '**/*.pem', '**/.github/workflows/**',
  '**/lib/relay-*.js', `${ROOT_BIN}/relay-*`, '**/lib/*pairing*', '**/lib/*grant*',
  `${ROOT_BIN}/pre-commit-*.sh`, `${ROOT_BIN}/check-isolated-commit*`, '**/installer/lib/migrate/**',
  `${ROOT_BIN}/privacy/**`, `${ROOT_BIN}/privacy-*`,
  // The schema-ensure DDL, named from `git grep -l REQUIRED_INDEXES`
  // in this tree (`packages/agent/brain/schema-ensure-*.js`, `packages/ctm/lib/schema-indexes.js`).
  '**/brain/schema-ensure*.js', '**/lib/schema-indexes.js',
]);

// Scripts whose edits are tooling/infrastructure rather than lane work. Exported for a
// future caller — nothing consumes it yet — and pinned by the same test as DENY_PATHS.
const TOOLING_GLOBS = Object.freeze([
  `${ROOT_BIN}/*-lint.js`, `${ROOT_BIN}/**/generate-*.js`, `${ROOT_BIN}/docs-index.js`, `${ROOT_BIN}/generate-doc-index.js`,
]);

/**
 * The effective
 * PROTECTED glob list a COMMIT- or LAND-time re-classification matches on.
 *
 * The create-time rule (`lib/program/lane-review-level.js#protectedGlobs`) matches on the charter's
 * `protected_paths` PLUS the lane tier policy's `deny_paths`. The two later boundaries
 * (`tools/review-level-check.js` at commit, `lib/landing/final-review-gate.js#applyLevelRaise` at land
 * submit) read ONLY the lane marker — no database — so a path that only the charter (or a policy
 * `deny_paths` override) protects used to be invisible to them: a lane that DRIFTED onto it was never
 * raised. The effective list therefore travels ON the marker as `marker.protectedGlobs` (written at
 * create), and this function unions it with the built-in `DENY_PATHS`.
 *
 * FAIL-SAFE DIRECTION. `DENY_PATHS` always comes first and is never dropped, so a marker whose list
 * OMITS a `DENY_PATHS` entry cannot weaken protection (that entry is still matched). Anything that is
 * not an array of strings — a missing key, a non-array, or non-string/blank entries inside an array —
 * contributes nothing rather than throwing, so an OLD marker (no `protectedGlobs` key) reads exactly as
 * it did before this change.
 *
 * @param {object|null|undefined} marker the parsed lane marker
 * @returns {string[]} `DENY_PATHS` first, then each new non-empty trimmed string, de-duplicated,
 *   first-seen order
 */
function effectiveProtectedGlobs(marker) {
  const out = [...DENY_PATHS];
  const extra = marker && typeof marker === 'object' && !Array.isArray(marker) && Array.isArray(marker.protectedGlobs)
    ? marker.protectedGlobs
    : [];
  for (const glob of extra) {
    if (typeof glob !== 'string') continue;
    const trimmed = glob.trim();
    if (!trimmed || out.includes(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

module.exports = { DENY_PATHS, TOOLING_GLOBS, effectiveProtectedGlobs };
