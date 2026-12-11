'use strict';

const fs = require('node:fs');
const path = require('node:path');

// A tree may carry extra Node projects beyond the ones below; a project whose directory the tree does
// not contain simply never emits a row here (the layout table resolves no directory for it).
const PROJECTS = new Set(['root', 'shared-storage', 'ctm', 'memda', 'create-memda', 'ctm-relay', 'installer', 'relay-plugin', 'browser']);
const NODE_PROJECTS = new Set(['root', 'shared-storage', 'ctm', 'memda', 'create-memda', 'ctm-relay', 'installer', 'relay-plugin']);
const DISPOSITIONS = new Set(['run', 'not-impacted', 'scheduled-broad-lane', 'deferred-full-release']);

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isCanonicalRepoPath(file) {
  if (typeof file !== 'string' || file.length === 0 || file.includes('\0') || file.includes('\\')) return false;
  if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) return false;
  return file.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

// Semantic input ownership: the canonical typed `ownsPhase` grammar and plan
// validation live here, beside the mirrored projectFor/componentFor helpers, so the planner and
// every plan reader share ONE grammar instead of copying it.
const LEGACY_PLAN_VERSION = 1;
const PHASE_AWARE_PLAN_VERSION = 2;
const PLAN_VERSIONS = new Set([LEGACY_PLAN_VERSION, PHASE_AWARE_PLAN_VERSION]);
const LINT_PHASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-lint$/;
const GLOB_CHARS_RE = /[*?[\]{}()!+@]/;
function isCanonicalRelativeInput(file) {
  return isCanonicalRepoPath(file) && !GLOB_CHARS_RE.test(file);
}
// A canonical declaration token: nonempty, no whitespace anywhere (a trailing newline counts), and
// no path separator or NUL identity delimiter -- an id is never a path expression.
function isCanonicalToken(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (/[\s\0]/.test(value)) return false;
  return !value.includes('/') && !value.includes('\\');
}
// Every rejection names `ownsPhase`: the declaration is what is validated, never a phase catalog.
// An unknown but syntactically valid `<name>-lint` is carried here; the gate fails it if absent.
function validateOwnsPhase(contract) {
  const id = contract && contract.id !== undefined ? contract.id : '<unknown>';
  const ownsPhase = contract ? contract.ownsPhase : undefined;
  if (!ownsPhase || typeof ownsPhase !== 'object' || Array.isArray(ownsPhase)) throw new Error(`invalid test contract ${id}: ownsPhase must be an object`);
  if (Object.keys(ownsPhase).sort().join(',') !== 'kind,phase') throw new Error(`invalid test contract ${id}: ownsPhase must carry exactly phase and kind`);
  if (ownsPhase.kind !== 'lint') throw new Error(`invalid test contract ${id}: ownsPhase.kind must be "lint" (got ${JSON.stringify(ownsPhase.kind)})`);
  if (!isCanonicalToken(ownsPhase.phase) || !LINT_PHASE_RE.test(ownsPhase.phase)) throw new Error(`invalid test contract ${id}: ownsPhase.phase must be a canonical <name>-lint token (got ${JSON.stringify(ownsPhase.phase)})`);
  if (!isCanonicalToken(id)) throw new Error(`invalid test contract ${JSON.stringify(id)}: ownsPhase requires a canonical nonempty contract id`);
  if (!Array.isArray(contract.tests) || contract.tests.length !== 0) throw new Error(`invalid test contract ${id}: ownsPhase requires an empty tests[] (a lint phase is not a Node test owner)`);
  if (!Array.isArray(contract.inputs) || contract.inputs.length === 0) throw new Error(`invalid test contract ${id}: ownsPhase requires at least one exact input path`);
  for (const input of contract.inputs) {
    if (!isCanonicalRelativeInput(input)) throw new Error(`invalid test contract ${id}: ownsPhase inputs must be exact canonical relative paths, never globs or traversal (got ${JSON.stringify(input)})`);
  }
  return { phase: ownsPhase.phase, kind: ownsPhase.kind };
}

function validatePhaseObligations(plan) {
  const rows = plan.phaseObligations;
  if (rows === undefined) {
    if (plan.version === PHASE_AWARE_PLAN_VERSION) throw new Error('execution plan version 2 is phase-aware: phaseObligations must be present');
    return [];
  }
  if (!Array.isArray(rows)) throw new Error('execution plan phaseObligations must be an array');
  if (plan.version === PHASE_AWARE_PLAN_VERSION && rows.length === 0) throw new Error('execution plan version 2 is phase-aware: phaseObligations must be nonempty');
  const seen = new Set();
  for (const row of rows) {
    if (!isRecord(row)) throw new Error('execution plan contains an invalid phase obligation');
    if (Object.keys(row).sort().join(',') !== 'contractId,file,kind,phase') throw new Error('execution plan phase obligation has unexpected fields');
    if (!isCanonicalToken(row.contractId)) throw new Error('execution plan phase obligation has an invalid contractId');
    if (!isCanonicalToken(row.phase) || !LINT_PHASE_RE.test(row.phase)) throw new Error('execution plan phase obligation has an invalid phase');
    if (row.kind !== 'lint') throw new Error('execution plan phase obligation has an invalid kind');
    if (!isCanonicalRelativeInput(row.file)) throw new Error('execution plan phase obligation has an invalid file');
    const key = row.file + '\0' + row.contractId + '\0' + row.phase + '\0' + row.kind;
    if (seen.has(key)) throw new Error('execution plan contains a duplicate phase obligation');
    seen.add(key);
  }
  return rows;
}

// ── the repository layout ───────────────────────────────────────────────────
// The ONE layout table (tools/lib-repo-layout.js) is required here rather than copied:
// the planner (tools/test-plan.js) reads the same module, so the two can never disagree
// about which directory is a project. A literal directory name lives in that module's
// NAME_TO_PROJECT table and nowhere else.
const {
  REPO_ROOT, NAME_TO_PROJECT, resolveLayout, layoutFor, projectFor, componentFor,
} = require('./lib-repo-layout');

function validatePlan(plan, table = layoutFor()) {
  if (!isRecord(plan) || !PLAN_VERSIONS.has(plan.version)
      || !Array.isArray(plan.changes)
      || !Array.isArray(plan.dispositions)
      || !Array.isArray(plan.uncertainty)) {
    throw new Error('execution plan must contain version 1 (or the phase-aware version 2) and changes/dispositions/uncertainty arrays');
  }
  if (plan.version === 1 && plan.phaseObligations !== undefined) {
    throw new Error('execution plan version 1 must not carry phaseObligations: the field is reserved for the phase-aware version 2');
  }

  const seenFiles = new Set();
  for (const row of plan.dispositions) {
    if (!isRecord(row) || !PROJECTS.has(row.project) || !isCanonicalRepoPath(row.file)
        || projectFor(row.file, table) !== row.project || !DISPOSITIONS.has(row.disposition)) {
      throw new Error('execution plan contains an invalid disposition owner');
    }
    if (row.disposition === 'deferred-full-release'
        && (row.project !== 'browser' || row.obligation !== 'complete-non-soak-browser-release')) {
      throw new Error('execution plan contains an invalid full-release deferral obligation');
    }
    if (seenFiles.has(row.file)) throw new Error('execution plan contains a duplicate disposition file');
    seenFiles.add(row.file);
  }

  for (const row of plan.uncertainty) {
    if (!isRecord(row)) throw new Error('execution plan contains an invalid uncertainty row');
    if (row.fallback !== undefined && row.fallback !== 'broad' && row.fallback !== 'component') {
      throw new Error('execution plan contains an invalid uncertainty fallback');
    }
    if (row.fallback === 'component'
        && (!PROJECTS.has(row.component) || !isCanonicalRepoPath(row.file) || componentFor(row.file, table) !== row.component)) {
      throw new Error('execution plan contains an invalid component fallback');
    }
  }
  validatePhaseObligations(plan);
  return plan;
}

function loadExecutionPlan(planPath, table = layoutFor()) {
  if (planPath === undefined || planPath === null) return null;
  if (typeof planPath !== 'string' || planPath.trim().length === 0) {
    throw new Error('execution plan path must be a nonempty string');
  }
  return validatePlan(JSON.parse(fs.readFileSync(planPath, 'utf8')), table);
}

function componentFallbackProjects(plan) {
  return new Set(plan.uncertainty
    .filter((row) => row.fallback === 'component')
    .map((row) => row.component));
}

function isRequiredDisposition(row, fallbackProjects) {
  if (row.project === 'browser') return false;
  return row.disposition === 'run'
    || row.disposition === 'scheduled-broad-lane'
    || (row.disposition === 'not-impacted' && fallbackProjects.has(row.project));
}

function requiredPlanFiles(plan, table = layoutFor()) {
  if (plan === undefined || plan === null) return [];
  validatePlan(plan, table);
  const fallbackProjects = componentFallbackProjects(plan);
  const files = new Set();
  for (const row of plan.dispositions) {
    if (NODE_PROJECTS.has(row.project) && isRequiredDisposition(row, fallbackProjects)) files.add(row.file);
  }
  return [...files];
}

// The canonical phase projection, alongside requiredPlanFiles: the phases a run must
// prove. A phase obligation grants NO Node credit -- a phase name never appears in
// requiredPlanFiles and is never treated as a file.
function requiredPhases(plan, table = layoutFor()) {
  if (plan === undefined || plan === null) return [];
  validatePlan(plan, table);
  const phases = new Set();
  for (const row of plan.phaseObligations || []) phases.add(row.phase);
  return [...phases].sort();
}

// The full typed obligation identity of a plan: canonical, order-normalized, and [] for a
// legacy plan (a missing field is the empty set, never "unknown"). Readers compare this
// alongside the snapshot and change identities so an obligation cannot drift unnoticed.
function phaseObligationIdentity(plan, table = layoutFor()) {
  if (plan === undefined || plan === null) return [];
  validatePlan(plan, table);
  return (plan.phaseObligations || []).map((row) => [row.file, row.contractId, row.phase, row.kind].join('\0')).sort();
}

function plannedTestsForProject(plan, { project, projectDir, allTests, root } = {}) {
  // The pair is checked against the SAME layout table projectFor consults, so the two
  // can never disagree: a directory that resolves to `project` in this tree is the
  // only one accepted (this checkout's own ctm directory in tools, packages/ctm in
  // the export).
  const table = layoutFor(root === undefined ? REPO_ROOT : root);
  if (typeof projectDir !== 'string' || projectDir.length === 0 || projectFor(`${projectDir}/`, table) !== project) {
    throw new Error('planned project and directory do not form a supported pair');
  }
  if (plan === undefined || plan === null) return [];
  if (!Array.isArray(allTests)) throw new Error('discovered project tests must be an array');

  const discovered = new Set();
  for (const file of allTests) {
    if (typeof file !== 'string') throw new Error('discovered project tests must be path strings');
    discovered.add(file);
  }

  const prefix = `${projectDir}/`;
  const selected = new Set();
  for (const file of requiredPlanFiles(plan, table)) {
    if (!file.startsWith(prefix)) continue;
    const relative = file.slice(prefix.length);
    if (!discovered.has(relative)) throw new Error(`required planned test is not discovered: ${file}`);
    selected.add(relative);
  }
  return [...selected];
}

function mergePlannedTests({ legacyFiles, plannedFiles, commitMode = false } = {}) {
  if (!Array.isArray(legacyFiles) || !Array.isArray(plannedFiles)
      || [...legacyFiles, ...plannedFiles].some((file) => typeof file !== 'string')) {
    throw new Error('legacy and planned test selections must be string arrays');
  }
  const combined = [...new Set([...legacyFiles, ...plannedFiles])];
  if (!commitMode) return { selected: combined, unitCovered: [] };
  const unitCovered = combined.filter((file) => file.startsWith('tests/'));
  return { selected: combined.filter((file) => !file.startsWith('tests/')), unitCovered };
}

module.exports = { loadExecutionPlan, plannedTestsForProject, mergePlannedTests, requiredPlanFiles, requiredPhases, validatePlan, validateOwnsPhase, phaseObligationIdentity, resolveLayout, NAME_TO_PROJECT, LEGACY_PLAN_VERSION, PHASE_AWARE_PLAN_VERSION };
