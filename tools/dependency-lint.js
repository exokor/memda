#!/usr/bin/env node
'use strict';

// boundary/graph-hygiene lint. Companion to
// tools/file-size-lint.js / tools/silent-catch-lint.js — same config/baseline
// conventions, same CLI shape ("--config <path> [--update-baseline|--report]"),
// same only-down ratchet semantics.
//
// What it does, in one linear-time pass over the configured roots:
//   1. Extracts require()/import .. from/dynamic import()/`new URL(x, import.meta.url)`
//      edges from each file (comments masked via tools/lib/lint-mask's stripComments so a
//      commented-out require never counts; string CONTENTS are left intact — this is
//      deliberately NOT tools/lib/lint-mask's maskNonCode, which also blanks string bodies
//      and would erase every require() path).
//   2. Classifies each file into a layer (longest-prefix match against each configured
//      ladder) and flags edges that cross a ladder in the wrong direction.
//   3. Flags edges matching a declared `forbid` rule (glob from/to, with optional
//      fromExclude/toExclude — used for the "kernel primitives only through
//      lib/kernel/index.js" rule, which excludes lib/kernel/** as a `from` so the
//      barrel and its siblings can still reference each other).
//   4. Finds cycles (Tarjan SCC, any component with size > 1) and orphans (zero
//      incoming edges) within a configured scope, ignoring declared entrypoints.
// A baseline file (violations/cycles/orphans counts, only-down like file-size-lint's
// baseline) gates the commit; --update-baseline writes it, refusing any count that
// would have to grow.
//
// ReDoS guard: every extraction regex below is linear in input length (no nested
// quantifiers over unbounded alternation); the (?:\\.|[^"])* string-body pattern is
// the standard linear JS-string scanner, not backtracking-prone.

const fs = require('node:fs');
const path = require('node:path');
const { readLintSource, isLinkSectionFile } = require('./lib/a4-virtual');
const { stripComments } = require('./lib/lint-mask');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// --- glob matching (same conventions as tools/file-size-lint.js) ---------------

function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
      } else {
        pattern += '.*';
        index += 1;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

function matchesGlob(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (clean === '*') return true;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function matchesAny(rel, patterns) {
  return (patterns || []).some(pattern => matchesGlob(rel, pattern));
}

// --- filesystem walk -----------------------------------------------------------

const SCAN_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

function walk(root, current, exclude, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (matchesAny(rel, exclude)) continue;
    if (entry.isDirectory()) {
      walk(root, full, exclude, files);
    } else if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

function collectFiles(projectRoot, roots, exclude) {
  const set = new Set();
  for (const rootPattern of roots || ['.']) {
    const full = path.join(projectRoot, rootPattern);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      for (const file of walk(projectRoot, full, exclude)) set.add(file);
    } else if (stat.isFile() && SCAN_EXTENSIONS.has(path.extname(full))) {
      const rel = path.relative(projectRoot, full).replace(/\\/g, '/');
      if (!matchesAny(rel, exclude)) set.add(full);
    }
  }
  return [...set];
}

// --- unescape a captured string body (handles \uXXXX, \u{X}, \xXX, \\, \/, quotes) --

function unescapeSpecifier(raw) {
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (m, esc) => {
    if (esc[0] === 'u' && esc[1] === '{') {
      return String.fromCodePoint(parseInt(esc.slice(2, -1), 16));
    }
    if (esc[0] === 'u') return String.fromCharCode(parseInt(esc.slice(1), 16));
    if (esc[0] === 'x') return String.fromCharCode(parseInt(esc.slice(1), 16));
    if (esc === 'n') return '\n';
    if (esc === 't') return '\t';
    return esc;
  });
}

// --- edge extraction (linear scan; no backtracking-prone patterns) -------------

// Matches a quoted JS string body without nested-quantifier backtracking: each
// alternative advances by exactly one "unit" (an escape pair, or one non-quote char).
const STR_BODY = "((?:\\\\.|[^'\"])*?)";
const REQUIRE_RE = new RegExp(`\\brequire\\(\\s*(['"])${STR_BODY}\\1\\s*\\)`, 'g');
const IMPORT_FROM_RE = new RegExp(`\\bimport\\b[^;\`]*?\\bfrom\\s+(['"])${STR_BODY}\\1`, 'g');
const IMPORT_BARE_RE = new RegExp(`\\bimport\\s+(['"])${STR_BODY}\\1\\s*;`, 'g');
const DYNAMIC_IMPORT_RE = new RegExp(`\\bimport\\(\\s*(['"])${STR_BODY}\\1\\s*\\)`, 'g');
const IMPORT_META_URL_RE = new RegExp(`\\bnew\\s+URL\\(\\s*(['"])${STR_BODY}\\1\\s*,\\s*import\\.meta\\.url\\s*\\)`, 'g');

function extractEdges(source) {
  const masked = stripComments(source);
  const specs = [];
  for (const re of [REQUIRE_RE, IMPORT_FROM_RE, IMPORT_BARE_RE, DYNAMIC_IMPORT_RE, IMPORT_META_URL_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked))) {
      specs.push(unescapeSpecifier(m[2]));
      if (re.lastIndex === m.index) re.lastIndex += 1; // guard against zero-width matches
    }
  }
  return specs;
}

// Process-role discovery is deliberately built on the dependency lint's import
// extraction. A source file only becomes a process-role surface when it imports a
// Node process primitive and also uses one of that primitive's role-making APIs.
// This is ownership inventory, not a ban on child processes.
function scanProcessRoleDependencies(source) {
  const specs = new Set(extractEdges(source));
  const roleSpecs = [...specs].filter(spec => (
    spec === 'child_process'
    || spec === 'node:child_process'
    || spec === 'worker_threads'
    || spec === 'node:worker_threads'
    || spec === 'cluster'
    || spec === 'node:cluster'
  ));
  if (!roleSpecs.length) return [];
  const masked = stripComments(source);
  if (!/\b(?:fork|spawn|spawnSync|Worker|isMainThread|parentPort|cluster\.fork)\b/.test(masked)) return [];
  return roleSpecs.sort();
}

// --- resolve a relative specifier to a project-relative path -------------------

// `@memda/<pkg>/<sub>` -> <repo>/packages/<pkg>/<sub>: the workspace root is the nearest ancestor of
// the project root (inclusive) that holds packages/<pkg>/package.json.
function workspaceSpecifierPath(projectRoot, specifier) {
  const [, pkg, ...sub] = specifier.split('/');
  if (!pkg) return null;
  for (let dir = path.resolve(projectRoot); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'packages', pkg, 'package.json'))) return path.join(dir, 'packages', pkg, ...sub);
    if (path.dirname(dir) === dir) return null;
  }
}

function tryResolve(projectRoot, fromDir, specifier) {
  let base;
  if (specifier.startsWith('.')) base = path.resolve(fromDir, specifier);
  else if (specifier.startsWith('@memda/')) base = workspaceSpecifierPath(projectRoot, specifier); // workspace package name
  else return null; // bare specifier (node_modules / node:*) — external
  if (!base) return null;
  const candidates = [
    base,
    `${base}.js`,
    `${base}.json`,
    path.join(base, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const rel = path.relative(projectRoot, candidate).replace(/\\/g, '/');
      if (rel.startsWith('..')) return null; // resolves outside the project root
      return rel;
    }
  }
  return null;
}

// --- layer classification -------------------------------------------------------

function classify(rel, layers) {
  let best = null;
  for (const layer of layers) {
    if (rel === layer || rel.startsWith(`${layer}/`)) {
      if (!best || layer.length > best.length) best = layer;
    }
  }
  return best;
}

function layerRank(layers, layer) {
  return layers.indexOf(layer);
}

function ladderAllowed(ladder, fromLayer, toLayer) {
  if (fromLayer === toLayer) return true;
  const allow = ladder.allow || {};
  if (Object.prototype.hasOwnProperty.call(allow, fromLayer)) {
    const list = allow[fromLayer];
    if (list.includes('*')) return true;
    return list.includes(toLayer);
  }
  // Default: a layer may import itself and any more-foundational (lower-rank) layer.
  const fromRank = layerRank(ladder.layers, fromLayer);
  const toRank = layerRank(ladder.layers, toLayer);
  return toRank <= fromRank;
}

// --- forbid rule matching --------------------------------------------------------

function forbidMatches(rule, fromRel, toRel) {
  if (!matchesGlob(fromRel, rule.from)) return false;
  if (!matchesGlob(toRel, rule.to)) return false;
  if (rule.fromExclude && matchesAny(fromRel, [].concat(rule.fromExclude))) return false;
  if (rule.toExclude && matchesAny(toRel, [].concat(rule.toExclude))) return false;
  return true;
}

// --- Tarjan SCC -------------------------------------------------------------------

function tarjanSCC(nodes, edgesByNode) {
  let indexCounter = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const sccs = [];

  function strongconnect(v) {
    indices.set(v, indexCounter);
    lowlink.set(v, indexCounter);
    indexCounter += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of edgesByNode.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      sccs.push(component);
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) strongconnect(node);
  }
  return sccs;
}

// --- graph build -------------------------------------------------------------------

function buildGraph({ projectRoot, config }) {
  const roots = config.roots && config.roots.length ? config.roots : ['.'];
  const exclude = config.exclude || [];
  // A4: link sections are scanned through their entry's link-virtual text (the module graph of the
  // pre-split file); their section-relative require strings are entry-relative and would not resolve.
  const files = collectFiles(projectRoot, roots, exclude).filter(f => !isLinkSectionFile(f));
  const relFiles = files.map(f => path.relative(projectRoot, f).replace(/\\/g, '/')).sort();

  const edgeList = []; // { from, to }
  const incoming = new Map(relFiles.map(r => [r, new Set()]));
  const outgoing = new Map(relFiles.map(r => [r, new Set()]));

  for (const full of files) {
    const rel = path.relative(projectRoot, full).replace(/\\/g, '/');
    const source = readLintSource(full);
    const specs = extractEdges(source);
    // A4 link sections load through srv.$require (the entry's own require), so their relative
    // specifiers resolve from the entry's directory, not the section's.
    const sectionOrigin = source.startsWith('// @a4-section ') && source.includes('const require = srv.$require;')
      ? /moved verbatim from (\S+) \(V lines/.exec(source.slice(0, 400)) : null;
    const specDir = sectionOrigin ? path.dirname(path.resolve(path.dirname(full), sectionOrigin[1])) : path.dirname(full);
    for (const spec of specs) {
      const target = tryResolve(projectRoot, specDir, spec);
      if (!target || target === rel) continue;
      edgeList.push({ from: rel, to: target });
      if (!outgoing.has(rel)) outgoing.set(rel, new Set());
      outgoing.get(rel).add(target);
      if (!incoming.has(target)) incoming.set(target, new Set());
      incoming.get(target).add(rel);
    }
  }

  return { relFiles, edgeList, incoming, outgoing };
}

// --- violation computation -----------------------------------------------------

function isAllowlistedEdge(edge, config) {
  return (config.allowEdges || []).some(e => e.from === edge.from && e.to === edge.to);
}

function computeLayerViolations({ edgeList, config }) {
  const violations = [];
  for (const ladder of config.ladders || []) {
    for (const edge of edgeList) {
      if (isAllowlistedEdge(edge, config)) continue;
      const fromLayer = classify(edge.from, ladder.layers);
      const toLayer = classify(edge.to, ladder.layers);
      if (!fromLayer || !toLayer) continue;
      if (!ladderAllowed(ladder, fromLayer, toLayer)) {
        violations.push({
          type: 'layer', ladder: ladder.name || '(unnamed)',
          from: edge.from, to: edge.to,
          reason: `${fromLayer} may not import ${toLayer}`,
        });
      }
    }
  }
  return violations;
}

function computeForbidViolations({ edgeList, config }) {
  const violations = [];
  for (const rule of config.forbid || []) {
    for (const edge of edgeList) {
      if (isAllowlistedEdge(edge, config)) continue;
      if (forbidMatches(rule, edge.from, edge.to)) {
        violations.push({ type: 'forbid', from: edge.from, to: edge.to, reason: rule.reason || '(forbidden edge)' });
      }
    }
  }
  return violations;
}

function computeCycles({ relFiles, outgoing, config }) {
  const scope = config.cycleScope || config.roots || ['.'];
  const scopedNodes = relFiles.filter(r => matchesAny(r, scope));
  const scopedSet = new Set(scopedNodes);
  const edgesByNode = new Map();
  for (const node of scopedNodes) {
    const targets = [...(outgoing.get(node) || [])].filter(t => scopedSet.has(t));
    edgesByNode.set(node, targets);
  }
  const sccs = tarjanSCC(scopedNodes, edgesByNode);
  return sccs.filter(c => c.length > 1 || (edgesByNode.get(c[0]) || []).includes(c[0]));
}

function computeOrphans({ relFiles, incoming, config }) {
  const scope = config.orphanScope || config.roots || ['.'];
  const entrypoints = config.entrypoints || [];
  const scopedNodes = relFiles.filter(r => matchesAny(r, scope));
  return scopedNodes.filter((node) => {
    if (matchesAny(node, entrypoints)) return false;
    const requirers = incoming.get(node);
    return !requirers || requirers.size === 0;
  });
}

// --- config / baseline I/O ------------------------------------------------------

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: dependency-lint.js --config <path> [--update-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'dependency-baseline.json');
  return { config, configPath, projectRoot, baselinePath };
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !Number.isFinite(parsed.violations) || !Number.isFinite(parsed.cycles) || !Number.isFinite(parsed.orphans)) {
    throw new Error(`invalid dependency baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// --- run ---------------------------------------------------------------------

function run({ config, projectRoot }) {
  const { relFiles, edgeList, incoming, outgoing } = buildGraph({ projectRoot, config });
  const layerViolations = computeLayerViolations({ edgeList, config });
  const forbidViolations = computeForbidViolations({ edgeList, config });
  const violations = [...layerViolations, ...forbidViolations];
  const cycles = computeCycles({ relFiles, outgoing, config });
  const orphans = computeOrphans({ relFiles, incoming, config });
  return { relFiles, edgeList, violations, cycles, orphans };
}

function formatViolation(v) {
  return `[${v.type}${v.ladder ? `:${v.ladder}` : ''}] ${v.from} -> ${v.to} :: ${v.reason}`;
}

function main() {
  const args = process.argv.slice(2);
  const { config, projectRoot, baselinePath } = loadConfig(args);
  const result = run({ config, projectRoot });
  const baseline = readBaseline(baselinePath);

  if (args.includes('--report')) {
    process.stdout.write('[dependency-lint] inventory\n');
    process.stdout.write(`  files scanned: ${result.relFiles.length}\n`);
    process.stdout.write(`  edges: ${result.edgeList.length}\n`);
    process.stdout.write(`  violations: ${result.violations.length}\n`);
    for (const v of result.violations) process.stdout.write(`    ${formatViolation(v)}\n`);
    process.stdout.write(`  cycles (SCC size>1): ${result.cycles.length}\n`);
    for (const c of result.cycles) process.stdout.write(`    [${c.length}] ${c.join(' -> ')}\n`);
    process.stdout.write(`  orphans: ${result.orphans.length}\n`);
    for (const o of result.orphans) process.stdout.write(`    ${o}\n`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = { version: 1, violations: result.violations.length, cycles: result.cycles.length, orphans: result.orphans.length };
    if (baseline) {
      const growth = [];
      if (next.violations > baseline.violations) growth.push(`violations ${baseline.violations} -> ${next.violations}`);
      if (next.cycles > baseline.cycles) growth.push(`cycles ${baseline.cycles} -> ${next.cycles}`);
      if (next.orphans > baseline.orphans) growth.push(`orphans ${baseline.orphans} -> ${next.orphans}`);
      if (growth.length) {
        throw new Error(`--update-baseline only lowers entries; would grow: ${growth.join(', ')}`);
      }
    }
    writeJson(baselinePath, next);
    process.stdout.write(`[dependency-lint] baseline written: ${JSON.stringify(next)}\n`);
    return;
  }

  const ceilings = baseline || { violations: 0, cycles: 0, orphans: 0 };
  const failures = [];
  if (result.violations.length > ceilings.violations) {
    failures.push(`violations: ${result.violations.length} exceeds baseline ceiling ${ceilings.violations}`);
    for (const v of result.violations) failures.push(`  - ${formatViolation(v)}`);
  }
  if (result.cycles.length > ceilings.cycles) {
    failures.push(`cycles: ${result.cycles.length} exceeds baseline ceiling ${ceilings.cycles}`);
    for (const c of result.cycles) failures.push(`  - [${c.length}] ${c.join(' -> ')}`);
  }
  if (result.orphans.length > ceilings.orphans) {
    failures.push(`orphans: ${result.orphans.length} exceeds baseline ceiling ${ceilings.orphans}`);
    for (const o of result.orphans) failures.push(`  - ${o}`);
  }

  if (failures.length) {
    process.stderr.write(`[dependency-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[dependency-lint] ok (violations=${result.violations.length}, cycles=${result.cycles.length}, orphans=${result.orphans.length})\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[dependency-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  run,
  extractEdges,
  scanProcessRoleDependencies,
  unescapeSpecifier,
  tryResolve,
  classify,
  ladderAllowed,
  forbidMatches,
  matchesGlob,
  tarjanSCC,
};
