#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { NAME_TO_PROJECT } = require('./lib-repo-layout');
const flagLint = require('./flag-lint');
const accessorLint = require('./stabilization-flag-accessors');
const deadlineLint = require('../packages/ctm/bin/deadline-lint');
const dependencyLint = require('./dependency-lint');
const sessionAccessLint = require('../packages/ctm/bin/session-access-lint');
const ddlLint = require('./ddl-outside-runner-lint');
const { stripComments } = require('./lib/lint-mask');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.html']);

// ── the release data directory ────────────────────────────────────────────────────────────────────
//
// The registry, its capability list and its contract scenarios are the RELEASE's own data: `release/`
// at the repository root in tools, the destination layout (`tooling/release/`) in the personal export,
// which rewrites this one literal along with every production reader of it. A fixture that models a
// tree asks HERE rather than spelling the segment itself: the export's literal pass rewrites a literal
// under a base it can PLACE and deliberately leaves one under an opaque base (a temp dir from
// `fs.mkdtempSync`) alone, so a fixture that wrote `<tmp>/release/ownership-registry.json` fed a
// directory no reader looked at (census buckets B/C).
function releaseDataDir(repoRoot = REPO_ROOT) {
  return path.join(repoRoot, 'release');
}

const SOURCE_ROOTS = ['tools', 'packages/shared', 'packages/installer', 'packages/ctm', 'packages/agent'];
const SURFACE_KINDS = Object.freeze([
  'feature-flag',
  'recovery-timer',
  'process-role',
  'restart-path',
  'client-session-field',
  'persistence-format',
  'sqlite-writer',
]);
const TRANSITION_MODES = new Set(['migrate', 'consolidate', 'retire']);

const FAMILY_DEFINITIONS = Object.freeze({
  'ctm-feature-flags': {
    kind: 'feature-flag', capabilityId: 'operations.diagnostics', refactorRequirement: 'RR-0',
    authority: 'shared feature registry', contractScenarios: ['diagnostics-contract'],
    transition: { mode: 'consolidate', target: 'tools/lib-feature-registry-core.js', evidence: 'All CTM flag declarations converge on the shared typed registry.' },
  },
  'memda-feature-flags': {
    kind: 'feature-flag', capabilityId: 'memda.operations', refactorRequirement: 'RR-0',
    authority: 'shared feature registry', contractScenarios: ['memda-operations-contract'],
    transition: { mode: 'consolidate', target: 'tools/lib-feature-registry-core.js', evidence: 'All Memda flag declarations converge on the shared typed registry.' },
  },
  'ctm-recovery-timers': {
    kind: 'recovery-timer', capabilityId: 'sessions.lifecycle', refactorRequirement: 'RR-4',
    authority: 'CTM deadline registry', contractScenarios: ['session-lifecycle-contract'],
    transition: { mode: 'migrate', target: 'packages/ctm/lib/kernel/deadline-registry.js', evidence: 'Session recovery waits move to one clock and one cancellation authority.' },
  },
  'memda-recovery-timers': {
    kind: 'recovery-timer', capabilityId: 'memda.operations', refactorRequirement: 'RR-6',
    authority: 'Memda retry/deadline kernel', contractScenarios: ['memda-operations-contract'],
    transition: { mode: 'migrate', target: 'packages/agent/lib/kernel/retry-policy.js', evidence: 'Memda recovery waits move to the shared retry and deadline kernel.' },
  },
  'ctm-process-roles': {
    kind: 'process-role', capabilityId: 'services.lifecycle', refactorRequirement: 'RR-3',
    authority: 'CTM supervisor', contractScenarios: ['services-contract'],
    transition: { mode: 'consolidate', target: 'packages/ctm/lib/memda-supervisor.js', evidence: 'CTM owns and observes the Memda child through its production supervisor.' },
  },
  'memda-process-roles': {
    kind: 'process-role', capabilityId: 'memda.operations', refactorRequirement: 'RR-6',
    authority: 'Memda AgentRun process services', contractScenarios: ['memda-operations-contract'],
    transition: { mode: 'consolidate', target: 'packages/agent/runtime/run-services.js', evidence: 'Memda child roles become explicit immutable run services.' },
  },
  'ctm-restart-paths': {
    kind: 'restart-path', capabilityId: 'services.lifecycle', refactorRequirement: 'RR-3',
    authority: 'CTM restart API and receipt ledger', contractScenarios: ['services-contract'],
    transition: { mode: 'consolidate', target: 'packages/ctm/lib/restart-ledger.js', evidence: 'The API owns graceful restart; the append-only receipt spans the exiting and ready processes.' },
  },
  'memda-restart-paths': {
    kind: 'restart-path', capabilityId: 'memda.operations', refactorRequirement: 'RR-3',
    authority: 'CTM restart API and receipt ledger', contractScenarios: ['memda-operations-contract'],
    transition: { mode: 'consolidate', target: 'packages/ctm/lib/restart-ledger.js', evidence: 'Memda lifecycle during CTM restart is quiesced by CTM and recorded in the same cross-process receipt.' },
  },
  'ctm-client-session-fields': {
    kind: 'client-session-field', capabilityId: 'terminal.realtime', refactorRequirement: 'RR-4',
    authority: 'SessionRuntime projection', contractScenarios: ['terminal-contract'],
    transition: { mode: 'migrate', target: 'packages/ctm/lib/session-runtime/', evidence: 'Private mutable client fields move behind projections, selectors, and commands.' },
  },
  'ctm-persistence-formats': {
    kind: 'persistence-format', capabilityId: 'sessions.persistence', refactorRequirement: 'RR-5',
    authority: 'CTM migration runner', contractScenarios: ['session-store-contract'],
    transition: { mode: 'consolidate', target: 'packages/ctm/lib/migrations/', evidence: 'CTM schema formats are versioned and applied by migration owners.' },
  },
  'memda-persistence-formats': {
    kind: 'persistence-format', capabilityId: 'memda.memory', refactorRequirement: 'RR-6',
    authority: 'Memda migration runner', contractScenarios: ['memory-contract'],
    transition: { mode: 'consolidate', target: 'packages/agent/migrations/', evidence: 'Memda schema formats are versioned and applied by migration owners.' },
  },
  'ctm-sqlite-writers': {
    kind: 'sqlite-writer', capabilityId: 'sessions.persistence', refactorRequirement: 'RR-5',
    authority: 'CTM SQLite writer owner', contractScenarios: ['session-store-contract'],
    transition: { mode: 'migrate', target: 'packages/shared/sqlite-owner-token.js', evidence: 'Every write-capable CTM connection must present the sole owner token.' },
  },
  'memda-sqlite-writers': {
    kind: 'sqlite-writer', capabilityId: 'memda.memory', refactorRequirement: 'RR-6',
    authority: 'Memda SQLite writer owner', contractScenarios: ['memory-contract'],
    transition: { mode: 'migrate', target: 'packages/shared/sqlite-owner-token.js', evidence: 'Every write-capable Memda connection must present the sole owner token.' },
  },
});

function stableHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

// The fingerprint of a surface whose source file the caller does not hold: `kind + ':' +
// sha256(kind + '\0' + locator)`, exactly what every scanner site writes. Exported so a caller that
// HAS a (kind, locator) pair -- the export transform recomputing a brand-renamed registry row, whose
// locator is renamed with the rest of the file while the digest cannot be -- derives the digest from
// THIS one implementation instead of a second copy of the hash that could drift from the scanner.
function fingerprintFor(kind, locator) {
  return kind + ':' + stableHash(kind + '\0' + locator);
}

function makeSurface(kind, locator, source) {
  return { kind, locator, source, fingerprint: fingerprintFor(kind, locator) };
}

function numberedSurfaces(kind, source, labels) {
  const seen = new Map();
  return labels.map((label) => {
    const count = (seen.get(label) || 0) + 1;
    seen.set(label, count);
    return makeSurface(kind, `${source}:${label}#${count}`, source);
  });
}

function scanDirectRestartExecutions(source) {
  const stripped = stripComments(source);
  const labels = [];
  const patterns = [
    ['launchctl-kickstart', /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync)\s*\([\s\S]{0,180}?['"]launchctl['"][\s\S]{0,240}?['"]kickstart['"]/g],
    ['restart-ctm-script', /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync)\s*\([\s\S]{0,240}?restart-ctm\.sh/g],
  ];
  for (const [label, pattern] of patterns) {
    let match;
    while ((match = pattern.exec(stripped))) labels.push({ index: match.index, label });
  }
  return labels.sort((a, b) => a.index - b.index).map((row) => row.label);
}

// `options.repoRoot` is the physical root the discovery walk is reading. It is used ONLY to prove
// the identity of the canonical env-flags accessor module (see tools/stabilization-flag-accessors.js);
// every scanner below answers from the source text alone, so the legacy two-argument call keeps
// working -- and defaults to THIS repository root rather than silently dropping to lexical-only
// authority (a root the caller meant to name is never inferred from the relative path).
// A full-source projection for ownership relocation. This is the same classification as the
// set-valued feature inventory, preserving each occurrence of a global policy key. No isolated
// statement/prefix parsing: callers supply the complete lexical module and its actual root.
// Offsets are UTF-16 source indices, suitable for source.slice(start, end) and Acorn ranges.
function scanFeatureFlagOccurrences(source, relativePath, options = {}) {
  const rel = String(relativePath || '').replace(/\\/g, '/');
  const repoRoot = options.repoRoot === undefined ? REPO_ROOT : options.repoRoot;
  const raw = flagLint.scanFlagReadOccurrences(source).map(site => ({ ...site, channel: 'raw-env' }));
  const typed = accessorLint.scanAccessorFlagOccurrences(source, { relativePath: rel, repoRoot })
    .map(site => ({ ...site, channel: 'typed-accessor' }));
  return [...raw, ...typed].sort((a, b) => a.start - b.start).map(site => ({
    ...makeSurface('feature-flag', site.name, rel), name: site.name, start: site.start, end: site.end,
    line: source.slice(0, site.start).split('\n').length, channel: site.channel,
    ...(site.module ? { canonicalModule: site.module, method: site.method } : {}),
  }));
}

function scanSourceFile(source, relativePath, options = {}) {
  const rel = String(relativePath || '').replace(/\\/g, '/');
  const repoRoot = options.repoRoot === undefined ? REPO_ROOT : options.repoRoot;
  const surfaces = [];

  for (const name of flagLint.scanFlagReads(source)) {
    surfaces.push(makeSurface('feature-flag', name, rel));
  }

  // flag-lint's raw scan is deliberately limited to `process.env.NAME` spellings, so a flag
  // read through the canonical typed accessor (`require('.../lib/env-flags').strFlag('CTM_X')`)
  // was invisible here. Both channels feed the SAME feature-flag surface identity, so a name read
  // either way keeps one fingerprint and one registry row.
  for (const name of accessorLint.scanAccessorFlagReads(source, { relativePath: rel, repoRoot })) {
    surfaces.push(makeSurface('feature-flag', name, rel));
  }

  const timers = deadlineLint.countUnregisteredSites(source).sites.map((site) => site.kind);
  surfaces.push(...numberedSurfaces('recovery-timer', rel, timers));

  for (const spec of dependencyLint.scanProcessRoleDependencies(source)) {
    surfaces.push(makeSurface('process-role', `${rel}:${spec}`, rel));
  }

  surfaces.push(...numberedSurfaces('restart-path', rel, scanDirectRestartExecutions(source)));

  if (/(^|\/)packages\/ctm\/public\//.test(rel)) {
    for (const name of sessionAccessLint.scanClientSessionFields(source)) {
      surfaces.push(makeSurface('client-session-field', name, rel));
    }
  }

  const ddl = ddlLint.scanFileForDdl(source);
  surfaces.push(...numberedSurfaces('persistence-format', rel, Array.from({ length: ddl.count }, () => 'ddl')));

  const writers = ddlLint.scanSqliteWriterOpeners(source).map((site) => site.callee);
  surfaces.push(...numberedSurfaces('sqlite-writer', rel, writers));

  const byFingerprint = new Map();
  for (const surface of surfaces) byFingerprint.set(surface.fingerprint, surface);
  return [...byFingerprint.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
}

// The generated-output and per-file-test skips below name a PROJECT directory
// (`<ctm>/test-local.js`, `<agent>/test-results/**`). The export renames those directories
// (a project directory differs between the tools tree and the export) and a fixture may model
// either layout, so the project directories are read from the TREE BEING WALKED through the layout
// table -- which deliberately carries every spelling of every workspace directory in both trees --
// instead of being spelled here. A literal named the tools tree only, so in the exported public core
// the walk treated its own generated CTM/agent test output as production source.
// `tools/` itself is never a project directory here: the tools' own `bin/test-*.js` modules are real
// sources with registry rows.
const PROJECT_DIR_SPELLINGS = new Map();

function projectDirectorySpellings(repoRoot) {
  const key = path.resolve(String(repoRoot));
  const cached = PROJECT_DIR_SPELLINGS.get(key);
  if (cached) return cached;
  const names = new Set();
  for (const name of NAME_TO_PROJECT.keys()) {
    if (name.startsWith('@')) continue; // a package name, never a first-level directory
    if (name.includes('.') && !name.includes('/')) continue; // a bare file spelling
    if (fs.existsSync(path.join(key, name))) names.add(name);
  }
  const list = [...names].sort();
  PROJECT_DIR_SPELLINGS.set(key, list);
  return list;
}

function skipAlternation(names) {
  return names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
}

function shouldSkip(relativePath, projectDirs = []) {
  const rel = relativePath.replace(/\\/g, '/');
  const dirs = skipAlternation(projectDirs);
  return /(^|\/)(?:\.git|node_modules|docs|tests(?:-integration|-e2e|-slow)?|coverage|dist|vendor)(\/|$)/.test(rel)
    || /(^|\/)create-memda\/template(\/|$)/.test(rel)
    || (dirs !== '' && new RegExp(`(^|/)(?:${dirs})/(?:test-results|playwright-report)(/|$)`).test(rel))
    || (dirs !== '' && new RegExp(`(^|/)(?:${dirs})/test-[^/]+\\.js$`).test(rel))
    || /(^|\/)release\/ownership-registry\.json$/.test(rel);
}

function walkSourceFiles(repoRoot, current, projectDirs = [], files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
    if (shouldSkip(rel, projectDirs)) continue;
    if (entry.isDirectory()) walkSourceFiles(repoRoot, full, projectDirs, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function discoverRepositorySurfaces(repoRoot = REPO_ROOT) {
  const surfaces = [];
  const projectDirs = projectDirectorySpellings(repoRoot);
  for (const root of SOURCE_ROOTS) {
    const full = path.join(repoRoot, root);
    if (!fs.existsSync(full)) continue;
    for (const file of walkSourceFiles(repoRoot, full, projectDirs)) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
      surfaces.push(...scanSourceFile(fs.readFileSync(file, 'utf8'), rel, { repoRoot }));
    }
  }
  // Only global flag identities receive authenticated maintained-CJS state forwarding.
  // Numbered physical SQL/timer/process surfaces above retain their existing coordinates.
  surfaces.push(...scanOwnedFeatureFlagOccurrences(repoRoot));
  const byFingerprint = new Map();
  for (const surface of surfaces) {
    const prior = byFingerprint.get(surface.fingerprint);
    if (!prior || surface.source.localeCompare(prior.source) < 0) byFingerprint.set(surface.fingerprint, surface);
  }
  return [...byFingerprint.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
}

function scanOwnedFeatureFlagOccurrences(repoRoot = REPO_ROOT) {
  return accessorLint.scanOwnedAccessorFlagOccurrences(repoRoot).map(site => ({
    ...makeSurface('feature-flag', site.name, site.source), name: site.name,
    start: site.start, end: site.end, line: site.line, channel: 'owned-typed-accessor',
    canonicalModule: site.module, method: site.method, owner: site.owner,
  }));
}

function isRepositorySourcePath(relativePath) {
  const rel = relativePath.replace(/\\/g, '/');
  return SOURCE_ROOTS.some(root => rel.startsWith(root + '/'))
    && !shouldSkip(rel, projectDirectorySpellings(REPO_ROOT)) && SOURCE_EXTENSIONS.has(path.posix.extname(rel));
}

// The project of a surface comes from its source's directory through the layout table, never a
// literal prefix: `surface.source.startsWith('packages/agent/')` answered `ctm` for every agent surface once
// the export spelled the directory `packages/agent`, so an agent surface would be filed under a CTM
// ownership family in the public core. The family prefix stays `memda` (the registry's family ids
// are release data, not directory names); only the detection is layout-aware.
const AGENT_PROJECT_ID = NAME_TO_PROJECT.get('packages/agent');

function surfaceProject(source) {
  const segments = String(source || '').split('/');
  const project = NAME_TO_PROJECT.get(segments.slice(0, 2).join('/')) || NAME_TO_PROJECT.get(segments[0]);
  return project === AGENT_PROJECT_ID ? 'memda' : 'ctm';
}

function projectOf(surface) {
  if (surface.kind === 'feature-flag') return surface.locator.startsWith('MEMDA') ? 'memda' : 'ctm';
  return surfaceProject(surface.source);
}

function familyIdFor(surface) {
  const project = projectOf(surface);
  if (surface.kind === 'feature-flag') return `${project}-feature-flags`;
  if (surface.kind === 'recovery-timer') return `${project}-recovery-timers`;
  if (surface.kind === 'process-role') return `${project}-process-roles`;
  if (surface.kind === 'restart-path') return `${project}-restart-paths`;
  if (surface.kind === 'client-session-field') return 'ctm-client-session-fields';
  if (surface.kind === 'persistence-format') return `${project}-persistence-formats`;
  if (surface.kind === 'sqlite-writer') return `${project}-sqlite-writers`;
  throw new Error(`unknown stabilization surface kind: ${surface.kind}`);
}

function buildInitialRegistry({ surfaces, sourceAnchor }) {
  const grouped = new Map();
  for (const surface of surfaces) {
    const id = familyIdFor(surface);
    const list = grouped.get(id) || [];
    list.push(surface.fingerprint);
    grouped.set(id, list);
  }
  const families = [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([id, fingerprints]) => ({
    id,
    ...FAMILY_DEFINITIONS[id],
    fingerprints: [...new Set(fingerprints)].sort(),
  }));
  return {
    schemaVersion: 1,
    sourceAnchor,
    policy: 'Surfaces present at sourceAnchor are grandfathered under a named family. Every later surface requires an exact registration with capability, RR, sole authority, executable contracts, and a migration/consolidation/retirement target.',
    kinds: SURFACE_KINDS,
    families,
    registrations: [],
  };
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' && !/^(?:TBD|unknown|none)$/i.test(value.trim());
}

function validateOwnerRecord(row, label, capabilityById, scenarioById, errors) {
  if (!nonEmpty(row.capabilityId) || !capabilityById.has(row.capabilityId)) errors.push(`${label}.capabilityId must name a real release capability`);
  if (!/^RR-\d+$/.test(String(row.refactorRequirement || ''))) errors.push(`${label}.refactorRequirement must be an RR-N identifier`);
  if (!nonEmpty(row.authority)) errors.push(`${label}.authority must name one sole authority`);
  if (!Array.isArray(row.contractScenarios) || row.contractScenarios.length === 0 || !row.contractScenarios.every(nonEmpty)) {
    errors.push(`${label}.contractScenarios must be a non-empty string array`);
  } else {
    for (const id of row.contractScenarios) {
      const scenario = scenarioById.get(id);
      if (!scenario) errors.push(`${label}.contractScenarios references unknown scenario ${id}`);
      else if (row.capabilityId && !(scenario.capabilityIds || []).includes(row.capabilityId)) {
        errors.push(`${label} scenario ${id} does not exercise capability ${row.capabilityId}`);
      }
    }
  }
  if (!TRANSITION_MODES.has(row.transition?.mode)) errors.push(`${label}.transition.mode must be migrate, consolidate, or retire`);
  if (!nonEmpty(row.transition?.target)) errors.push(`${label}.transition.target is required`);
  if (!nonEmpty(row.transition?.evidence)) errors.push(`${label}.transition.evidence is required`);
}

function validateOwnershipRegistry({ registry, surfaces, capabilities, contracts }) {
  const errors = [];
  if (registry?.schemaVersion !== 1) errors.push('registry.schemaVersion must be 1');
  if (!/^[a-f0-9]{40}$/.test(String(registry?.sourceAnchor || ''))) errors.push('registry.sourceAnchor must be an immutable 40-character commit SHA');
  if (!Array.isArray(registry?.families)) errors.push('registry.families must be an array');
  if (!Array.isArray(registry?.registrations)) errors.push('registry.registrations must be an array');
  if (errors.length) throw new Error('[stabilization-lint] ' + errors.join('; '));

  const capabilityById = new Map((capabilities?.capabilities || []).map((row) => [row.id, row]));
  const scenarioById = new Map((contracts?.scenarios || []).map((row) => [row.id, row]));
  const grandfathered = new Map();
  for (const [index, family] of registry.families.entries()) {
    const label = `families[${index}]`;
    if (!nonEmpty(family.id)) errors.push(`${label}.id is required`);
    if (!SURFACE_KINDS.includes(family.kind)) errors.push(`${label}.kind is invalid`);
    validateOwnerRecord(family, label, capabilityById, scenarioById, errors);
    if (!Array.isArray(family.fingerprints) || !family.fingerprints.every(nonEmpty)) errors.push(`${label}.fingerprints must be a string array`);
    for (const fingerprint of family.fingerprints || []) {
      if (grandfathered.has(fingerprint)) errors.push(`duplicate grandfathered fingerprint ${fingerprint}`);
      grandfathered.set(fingerprint, family);
    }
  }

  const registered = new Map();
  for (const [index, row] of registry.registrations.entries()) {
    const label = `registrations[${index}]`;
    if (!nonEmpty(row.fingerprint)) errors.push(`${label}.fingerprint is required`);
    if (!SURFACE_KINDS.includes(row.kind)) errors.push(`${label}.kind is invalid`);
    if (!nonEmpty(row.locator)) errors.push(`${label}.locator is required`);
    validateOwnerRecord(row, label, capabilityById, scenarioById, errors);
    if (registered.has(row.fingerprint) || grandfathered.has(row.fingerprint)) errors.push(`duplicate ownership fingerprint ${row.fingerprint}`);
    registered.set(row.fingerprint, row);
  }

  let grandfatheredCount = 0;
  let registeredCount = 0;
  for (const surface of surfaces || []) {
    const family = grandfathered.get(surface.fingerprint);
    const registration = registered.get(surface.fingerprint);
    if (family) {
      grandfatheredCount += 1;
      if (family.kind !== surface.kind) errors.push(`${surface.fingerprint} kind drifted from ${family.kind} to ${surface.kind}`);
    } else if (registration) {
      registeredCount += 1;
      if (registration.kind !== surface.kind) errors.push(`${surface.fingerprint} registration kind ${registration.kind} does not match ${surface.kind}`);
    } else {
      errors.push(`unregistered ${surface.kind} surface ${surface.locator}; update release/ownership-registry.json with fingerprint, kind, locator, capabilityId, refactorRequirement, authority, contractScenarios, and transition { mode, target, evidence }`);
    }
  }

  if (errors.length) throw new Error('[stabilization-lint] ' + errors.join('; '));
  return { ok: true, discovered: (surfaces || []).length, grandfathered: grandfatheredCount, registered: registeredCount };
}

// A registry row whose fingerprint names no discovered surface is dead state: the
// subject was moved or deleted and nothing removed the row. This is deliberately
// NOT part of validateOwnershipRegistry, whose callers pass a subset of surfaces
// (see tests-integration/stabilization-lint.test.js) and must keep validating the
// rows they were handed; the repository lint and the registry tool use this check.
function findStaleOwnershipRows({ registry, surfaces }) {
  const live = new Set((surfaces || []).map((surface) => surface.fingerprint));
  const registrations = (registry?.registrations || []).filter((row) => !live.has(row.fingerprint));
  const grandfathered = [];
  for (const family of registry?.families || []) {
    for (const fingerprint of family?.fingerprints || []) {
      if (!live.has(fingerprint)) grandfathered.push({ familyId: family.id, fingerprint });
    }
  }
  return { registrations, grandfathered };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function repositoryHead(repoRoot) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function writeInitialRegistry(repoRoot = REPO_ROOT) {
  const target = path.join(releaseDataDir(repoRoot), 'ownership-registry.json');
  if (fs.existsSync(target)) throw new Error(`refusing to overwrite existing ${path.relative(repoRoot, target)}`);
  const surfaces = discoverRepositorySurfaces(repoRoot);
  const registry = buildInitialRegistry({ surfaces, sourceAnchor: repositoryHead(repoRoot) });
  fs.writeFileSync(target, JSON.stringify(registry, null, 2) + '\n');
  return { target, registry, surfaces };
}

// Presence gate: the `release-contracts` gate phase runs this lint, and the
// phase ships to the open-source export -- where the repository-wide inputs below are not carried.
// `release/**` routes personal (rule removed-1: the release-qualification machinery, and
// release/baselines/** carries destination-forbidden company terms). A tree without the registry
// declares no stabilization surface and has no registration to be stale about, so the verdict is a
// skip, not a failure -- a PASS line over a registry the tree does not carry would be the lie. The
// per-surface checks (`validateOwnershipRegistry`, `findStaleOwnershipRows`, `scanSourceFile`) stay
// callable with explicit fixtures, which is what tests-integration/stabilization-lint.test.js does.
const REPOSITORY_INPUTS = [
  'ownership-registry.json',
  'capabilities.json',
  'capability-contracts.json',
];

function missingRepositoryInputs(repoRoot = REPO_ROOT) {
  return REPOSITORY_INPUTS
    .filter((name) => !fs.existsSync(path.join(releaseDataDir(repoRoot), name)))
    .map((name) => `release/${name}`);
}

function validateRepository(repoRoot = REPO_ROOT) {
  const registry = readJson(path.join(releaseDataDir(repoRoot), 'ownership-registry.json'));
  const surfaces = discoverRepositorySurfaces(repoRoot);
  const result = validateOwnershipRegistry({
    registry,
    surfaces,
    capabilities: readJson(path.join(releaseDataDir(repoRoot), 'capabilities.json')),
    contracts: readJson(path.join(releaseDataDir(repoRoot), 'capability-contracts.json')),
  });
  const stale = findStaleOwnershipRows({ registry, surfaces });
  const staleCount = stale.registrations.length + stale.grandfathered.length;
  if (staleCount) {
    const sample = [
      ...stale.registrations.map((row) => row.locator),
      ...stale.grandfathered.map((entry) => entry.fingerprint),
    ].slice(0, 10).join(', ');
    throw new Error(`[stabilization-lint] ${staleCount} stale ownership row(s) name no source surface: ${sample} — run: node tools/register-stabilization-surfaces.js --prune-stale`);
  }
  process.stdout.write(`[stabilization-lint] PASS ${result.discovered} surfaces (${result.grandfathered} grandfathered, ${result.registered} registered)\n`);
  return result;
}

module.exports = {
  FAMILY_DEFINITIONS,
  SURFACE_KINDS,
  buildInitialRegistry,
  discoverRepositorySurfaces,
  familyIdFor,
  findStaleOwnershipRows,
  fingerprintFor,
  isRepositorySourcePath,
  makeSurface,
  missingRepositoryInputs,
  releaseDataDir,
  scanDirectRestartExecutions,
  scanSourceFile,
  scanFeatureFlagOccurrences,
  scanOwnedFeatureFlagOccurrences,
  validateOwnershipRegistry,
  validateRepository,
  writeInitialRegistry,
};

if (require.main === module) {
  try {
    const missing = missingRepositoryInputs();
    if (missing.length && !process.argv.includes('--write-initial')) {
      process.stdout.write(`[stabilization-lint] SKIP (release data not in this tree: ${missing.join(', ')})\n`);
    } else if (process.argv.includes('--write-initial')) {
      const result = writeInitialRegistry();
      process.stdout.write(`[stabilization-lint] wrote ${result.surfaces.length} surfaces to ${path.relative(REPO_ROOT, result.target)}\n`);
    } else {
      validateRepository();
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
