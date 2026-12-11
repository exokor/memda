'use strict';

// The declared-path
// ownership resolver.
//
// The planner has two opposite failure modes for a changed file it cannot place, and this module
// exists to make the second one impossible to reach silently:
//
//   * LOUD. A `.js/.cjs/.mjs` with no graph node (the file is outside every graph root) used to
//     reach the repo-wide `fallback: 'broad'` branch in tools/test-plan.js. It routes the file here
//     instead, so it resolves to a real owner (`project:<id>`) rather than the whole repository.
//   * SILENT. A file the graph PARSED but which has no inbound require/read/exec edge produced no
//     `uncertainty[]` row at all (tools/test-impact-graph.js#assembleGraphFromRecords seeds every
//     parsed file into `edges`/`reverse`, so `!graph.edges.has(file)` is false for it and neither
//     predicate fired). The call site names that state explicitly; this module supplies the
//     owner it names.
//
// Source of truth: `<root>/.ctm.json` `.planning.ownership[]`
//   [ { "glob": "lib/**", "owns": "project:root",
//       "reason": "the shared lint mask helper: required by tools/ lints, run by the root lane" } ]
//
// `owns` is one of, and nothing else:
//   "project:<id>"   a project id from the layout table (tools/lib-repo-layout.js); the plan records
//                    it as the component fallback's `component`
//   "phase:<name>"   a named gate phase; the planner records an ownsPhase-shaped obligation
//                    (tools/test-plan.js's `phaseObligations`), so no test row is manufactured
//   "ignore"         declared nil impact: the plan prints the row and selects nothing for the file
//
// `null` is never returned: rule 3 always yields `project:<componentFor(file)>`, which is what makes
// ("every changed file has exactly one row") checkable.
//
// Precedence, first match wins:
//   1. GATE_INFRASTRUCTURE_PATHS (tools/test-plan.js:34-57) -> broad, UNCHANGED. Evaluated by the
//      CALLER, which pushes the broad row and `continue`s before consulting this resolver: 'broad' is
//      not part of the `owns` vocabulary, and answering 'project:root' here for gate infrastructure
//      would be a silent narrowing of the one class that must never narrow.
//   2. `.planning.ownership[]` globs, in file order (the file IS the order; nothing is sorted).
//   3. componentFor(file) -> the layout's own component for the path, 'root' for an unowned path.
//
// Pure: reads `<root>/.ctm.json`, never writes, never caches across calls (a tree can change between
// two plans, exactly like inventory()).
//
// Flag: PLAN_OWNERSHIP_DECLARED, default ON in source, read as `!== '0'` -- the same shape as
// CTM_GATE_PLANNER_AUTHORITY (tools/test-gate.sh:3092), and read at CALL time (never captured at
// module load) so a caller -- or a test -- that sets it in its own environment is honoured.
// '0' restores the pre-flag plan bytes exactly: no ownership consult, no declaredIgnored[], no
// ownership[], no zeroInbound row.

const fs = require('node:fs');
const path = require('node:path');
const { globRe } = require('./test-impact-graph');
const { layoutFor, componentFor } = require('./lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
const OWNERSHIP_FILE = '.ctm.json';
const OWNERSHIP_SECTION = 'planning';
const OWNERSHIP_KEY = 'ownership';
const ROW_KEYS = Object.freeze(['glob', 'owns', 'reason']);
const OWNER_RE = /^(?:project|phase):[a-z0-9][a-z0-9-]*$/;
const IGNORE = 'ignore';

const PLAN_OWNERSHIP_DECLARED_DEFAULT = true;
const PLAN_OWNERSHIP_DECLARED_VAR = 'PLAN_OWNERSHIP_DECLARED';
function planOwnershipDeclared(env = process.env) {
  const raw = (env || {})[PLAN_OWNERSHIP_DECLARED_VAR];
  if (raw === undefined) return PLAN_OWNERSHIP_DECLARED_DEFAULT;
  return raw !== '0';
}

// A glob is a repo-relative pattern (it may carry glob characters -- that is the point); a row must
// never name an absolute path, a traversal, or a Windows separator.
function isDeclaredGlob(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || value.includes('\0')) return false;
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  return !value.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function invalidRow(index, detail) {
  return new Error(`${OWNERSHIP_FILE} ${OWNERSHIP_SECTION}.${OWNERSHIP_KEY}[${index}] ${detail}`);
}

// readOwnershipDeclarations(root) -> the validated rows, in file order.
// Absent file, or a file with no `.planning.ownership` key, declares nothing. A present but
// malformed declaration is LOUD (never a silent skip): a bad row would otherwise quietly downgrade a
// declared owner back to the component fallback, which is the failure mode this file exists to make
// visible.
function readOwnershipDeclarations(root = REPO_ROOT) {
  const absolute = path.join(root, OWNERSHIP_FILE);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`${OWNERSHIP_FILE} is not readable JSON: ${error.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${OWNERSHIP_FILE} must be a JSON object`);
  const section = raw[OWNERSHIP_SECTION];
  if (section === undefined) return [];
  if (!section || typeof section !== 'object' || Array.isArray(section)) throw new Error(`${OWNERSHIP_FILE} ${OWNERSHIP_SECTION} must be an object`);
  const rows = section[OWNERSHIP_KEY];
  if (rows === undefined) return [];
  if (!Array.isArray(rows)) throw new Error(`${OWNERSHIP_FILE} ${OWNERSHIP_SECTION}.${OWNERSHIP_KEY} must be an array`);
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw invalidRow(index, 'must be an object');
    const keys = Object.keys(row).sort().join(',');
    if (keys !== [...ROW_KEYS].sort().join(',')) throw invalidRow(index, `must carry exactly ${ROW_KEYS.join(', ')} (got ${keys})`);
    if (!isDeclaredGlob(row.glob)) throw invalidRow(index, `glob must be a repo-relative pattern (got ${JSON.stringify(row.glob)})`);
    if (row.owns !== IGNORE && !OWNER_RE.test(row.owns)) {
      throw invalidRow(index, `owns must be "project:<id>", "phase:<name>" or "ignore" (got ${JSON.stringify(row.owns)})`);
    }
    if (typeof row.reason !== 'string' || row.reason.trim().length === 0) {
      throw invalidRow(index, `reason must be a non-empty string (got ${JSON.stringify(row.reason)})`);
    }
  });
  return rows;
}

// resolveOwnership(file, root) -> { owns, source, rule }
//   source 'declared'  -- row 1 of the declaration table matched; `rule` is its glob
//   source 'component' -- no declaration matched; `rule` is null and `owns` is the layout's own
//                         component for the path, so it is always a real project id
function resolveOwnership(file, root = REPO_ROOT) {
  for (const row of readOwnershipDeclarations(root)) {
    if (globRe(row.glob).test(file)) return { owns: row.owns, source: 'declared', rule: row.glob };
  }
  return { owns: `project:${componentFor(file, layoutFor(root))}`, source: 'component', rule: null };
}

module.exports = {
  REPO_ROOT,
  OWNERSHIP_FILE,
  OWNERSHIP_SECTION,
  OWNERSHIP_KEY,
  PLAN_OWNERSHIP_DECLARED_DEFAULT,
  planOwnershipDeclared,
  readOwnershipDeclarations,
  resolveOwnership,
};
