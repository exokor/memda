'use strict';
// Review level by work type — the PURE level function.
//   Scenario table (S1–S12), the level computation (computed once, from declared inputs), the level map,
//   (observed level from changed paths), levels only rise, the API,
//   (the protected/tooling glob lists, passed IN by the caller).
//
// Pure: no I/O, no env reads, no clock, no DB. The protected and tooling glob lists are arguments —
// this module must NOT require lib/program/staffing.js. Glob matching
// reuses globToRegExp from lib/landing/train.js, the same matcher protectedPathHit uses (`**/` crosses
// zero or more directory levels).

const { globToRegExp } = require('../landing/train.js');

const LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3']);

const WORK_TYPES = Object.freeze([
  'facts', 'design_doc', 'docs', 'ops', 'transform',
  'burndown', 'test_fix', 'bugfix', 'feature', 'tooling', 'owner_text',
]);

// Base level per work type.
const BASE_LEVEL = Object.freeze({
  facts: 'L0', design_doc: 'L0', docs: 'L0', ops: 'L0', transform: 'L0',
  burndown: 'L1', test_fix: 'L1', bugfix: 'L1', feature: 'L1', owner_text: 'L1',
  tooling: 'L2',
});

// S1–S3 write nothing tracked/protected, so the S12 overlay never applies to them.
const WRITES_NOTHING_PROTECTED = new Set(['facts', 'design_doc', 'docs']);

// work_shape → work_type, only where the mapping is unambiguous.
const WORK_SHAPE_TO_TYPE = Object.freeze({
  split: 'transform', rename: 'transform', fixture: 'transform', resync: 'transform',
  'lint-burndown': 'burndown', 'test-fix': 'test_fix', docs: 'docs', verify: 'facts',
});

// (the allowed-writes column) for the types that write nothing protected.
const DEFAULT_ALLOWED_WRITES = Object.freeze({
  facts: Object.freeze(['.briefs/**']),
  design_doc: Object.freeze(['**/docs/**/*.html', '**/docs/**/*.md', '**/docs/INDEX.html', '**/docs/INDEX.md']),
  docs: Object.freeze(['**/*.md', '**/docs/**', '**/README*']),
});

// A doc path keeps the marker's own level.
const DOC_PATH_GLOBS = Object.freeze(['**/*.md', '**/docs/**', '**/README*']);

// Scenario labels (S12 is the protected overlay, appended by reviewLevelFor).
const SCENARIO = Object.freeze({
  facts: 'S1', design_doc: 'S2', docs: 'S3', ops: 'S4', transform: 'S5',
  burndown: 'S6', test_fix: 'S7', bugfix: 'S8', feature: 'S9', tooling: 'S10', owner_text: 'S11',
});
const PROTECTED_OVERLAY = 'S12';
const RAISED_BY_CAP = 20;

/** 0..3 for a known level, -1 otherwise. */
function levelRank(level) {
  return LEVELS.indexOf(level);
}

/** The higher of two levels (unknown ranks below L0). */
function maxLevel(a, b) {
  return levelRank(b) > levelRank(a) ? b : a;
}

/** Trimmed non-empty strings from an array, else []. */
function cleanStrings(value) {
  return (Array.isArray(value) ? value : [])
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim());
}

/** The first glob matching any of `paths` (both as written and `/`-normalized), or null. */
function firstGlobHit(paths, globs) {
  const list = cleanStrings(globs);
  if (!list.length) return null;
  for (const glob of list) {
    const re = globToRegExp(glob);
    for (const p of paths) {
      if (re.test(p) || re.test(p.replace(/\\/g, '/'))) return glob;
    }
  }
  return null;
}

/** Does `path` match any glob? */
function matchesAnyGlob(path, globs) {
  for (const glob of cleanStrings(globs)) {
    if (globToRegExp(glob).test(path)) return true;
  }
  return false;
}

/** A path under `.briefs/` (repo-relative or prefixed). */
function isUnderBriefs(path) {
  return path === '.briefs' || path.startsWith('.briefs/') || path.includes('/.briefs/');
}

/**
 * The effective work type from the declared fields. Declared wins, then the unambiguous
 * work_shape map, then lane_class 'owner_facing'. Returns {workType:string|null, source}.
 */
function resolveWorkType({ workType, workShape, laneClass } = {}) {
  const declared = typeof workType === 'string' ? workType.trim() : '';
  if (declared) return { workType: declared, source: 'declared' };
  const mapped = typeof workShape === 'string' ? WORK_SHAPE_TO_TYPE[workShape.trim()] : undefined;
  if (mapped) return { workType: mapped, source: 'work_shape' };
  if (laneClass === 'owner_facing') return { workType: 'owner_text', source: 'lane_class' };
  return { workType: null, source: null };
}

/**
 * The review level for a lane, from declared inputs only.
 * Throws a TypeError naming `work_type` when it is missing or unknown.
 * @param {{workType:string, laneClass?:string, scopePaths?:string[], protectedGlobs?:string[], toolingGlobs?:string[]}} a
 */
function reviewLevelFor({ workType, laneClass, scopePaths, protectedGlobs, toolingGlobs } = {}) {
  const base = typeof workType === 'string' && Object.hasOwn(BASE_LEVEL, workType) ? BASE_LEVEL[workType] : null;
  if (!base) {
    throw new TypeError(`review-level: unknown or missing work_type: ${JSON.stringify(workType)}`);
  }
  const scopes = cleanStrings(scopePaths);
  const reasons = [];
  let level = base;
  const writes = !WRITES_NOTHING_PROTECTED.has(workType);

  // S10: a tooling-glob hit raises a WRITING type to at least L2. S1–S3 write no tooling (their
  // allowedWrites are fixed doc/.briefs globs), so a tooling path named in their scope only reports the
  // hit; an actual tooling write is raised at commit/land by levelOfPath.
  const toolingHit = firstGlobHit(scopes, toolingGlobs);
  if (toolingHit && writes) {
    level = maxLevel(level, 'L2');
    reasons.push(`tooling_path:${toolingHit}`);
  }

  // S12 overlay: a protected-glob hit or lane_class:'risky' raises to L3, except for the types
  // that write nothing protected (S1–S3). The hit is always reported.
  const protectedHit = firstGlobHit(scopes, protectedGlobs);
  const overlayApplies = writes && (Boolean(protectedHit) || laneClass === 'risky');
  if (overlayApplies) {
    level = 'L3';
    reasons.push(protectedHit ? `protected_path:${protectedHit}` : 'risky_class');
  }

  const scenario = overlayApplies ? `${SCENARIO[workType]}+${PROTECTED_OVERLAY}` : SCENARIO[workType];
  const allowedWrites = WRITES_NOTHING_PROTECTED.has(workType) ? [...DEFAULT_ALLOWED_WRITES[workType]] : scopes;

  return { level, scenario, reasons, allowedWrites, protectedHit, toolingHit };
}

/**
 * The level of ONE changed path for a lane marker. Pure.
 * protected → L3; tooling → max(marker, L2); allowedWrites/docs/.briefs → the marker's own level;
 * any other tracked code or test path → max(marker, L1). A marker level that is missing or unknown
 * reads as 'L0'.
 * @param {string} path
 * @param {{reviewLevel?:string, allowedWrites?:string[], workType?:string}} marker
 */
function levelOfPath(path, marker, { protectedGlobs, toolingGlobs } = {}) {
  const p = typeof path === 'string' ? path.replace(/\\/g, '/').trim() : '';
  const m = marker && typeof marker === 'object' ? marker : {};
  const markerLevel = LEVELS.includes(m.reviewLevel) ? m.reviewLevel : 'L0';
  if (!p) return markerLevel;

  if (matchesAnyGlob(p, protectedGlobs)) return 'L3';
  if (matchesAnyGlob(p, toolingGlobs)) return maxLevel(markerLevel, 'L2');
  if (matchesAnyGlob(p, m.allowedWrites)) return markerLevel;
  if (matchesAnyGlob(p, DOC_PATH_GLOBS)) return markerLevel;
  if (isUnderBriefs(p)) return markerLevel;
  return maxLevel(markerLevel, 'L1');
}

/**
 * The max level over `paths`, never below the marker's own level, with the paths that
 * raised it (input order, capped at 20).
 * @param {string[]} paths
 * @param {{reviewLevel?:string, allowedWrites?:string[], workType?:string}} marker
 * @returns {{level:string, raisedBy:string[]}}
 */
function observedLevel(paths, marker, { protectedGlobs, toolingGlobs } = {}) {
  const list = Array.isArray(paths) ? paths : [];
  const m = marker && typeof marker === 'object' ? marker : {};
  const markerLevel = LEVELS.includes(m.reviewLevel) ? m.reviewLevel : 'L0';
  let level = markerLevel;
  const raisedBy = [];
  for (const p of list) {
    const pathLevel = levelOfPath(p, m, { protectedGlobs, toolingGlobs });
    level = maxLevel(level, pathLevel);
    if (levelRank(pathLevel) > levelRank(markerLevel) && raisedBy.length < RAISED_BY_CAP) raisedBy.push(p);
  }
  return { level, raisedBy };
}

/** Level → the existing policy vocabulary (lib/lane-review/constants.js gains 'final2'). */
function levelToPolicy(level) {
  switch (level) {
    case 'L0': return { reviewPolicy: 'none', tier: null };
    case 'L1': return { reviewPolicy: 'final', tier: null };
    case 'L2': return { reviewPolicy: 'final2', tier: null };
    case 'L3': return { reviewPolicy: 'none', tier: 'default' };
    default: return null;
  }
}

module.exports = {
  LEVELS,
  WORK_TYPES,
  BASE_LEVEL,
  WRITES_NOTHING_PROTECTED,
  WORK_SHAPE_TO_TYPE,
  DEFAULT_ALLOWED_WRITES,
  DOC_PATH_GLOBS,
  levelRank,
  maxLevel,
  resolveWorkType,
  reviewLevelFor,
  levelOfPath,
  observedLevel,
  levelToPolicy,
};
