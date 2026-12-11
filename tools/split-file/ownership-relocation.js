'use strict';

// Classifies complete modules only. Canonical emitter statement origins, not policy-key
// deduplication, prove every accepted raw occurrence and every physical occurrence.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { buildModelFor, emitCjs } = require('./emit-cjs');
const { renderRange, rebaseDeclaredInputAnnotations, normalizeEmittedWhitespace,
  lineStartsOf, lineOfOffset } = require('./rewrite-ops');
const ddl = require('../ddl-outside-runner-lint');
const deadline = require('../../packages/ctm/bin/deadline-lint');
const dependency = require('../dependency-lint');
let acorn;
try { acorn = require('../../node_modules/acorn'); }
catch (_ctm) { acorn = require('acorn'); }

function refuse(message) {
  throw new Error(`L-9 ownership relocation: ${message}`);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// Validate components inside the physical root, without rejecting OS ancestors such as /tmp.
function regularPhysicalPath(root, file, directory = false) {
  const relative = path.relative(root, path.resolve(root, file));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    refuse(`unsupported physical path ${file}`);
  }
  const components = relative.split(path.sep);
  let full = path.resolve(root);
  for (const [index, component] of components.entries()) {
    full = path.join(full, component);
    let stat;
    try { stat = fs.lstatSync(full); }
    catch (error) { if (error.code !== 'ENOENT') throw error; refuse(`missing emitted path ${file}`); }
    if (stat.isSymbolicLink()) refuse(`symlink in emitted path ${file}`);
    if (index < components.length - 1 || directory) {
      if (!stat.isDirectory()) refuse(`non-directory emitted path ${file}`);
    } else if (!stat.isFile()) refuse(`nonregular emitted file ${file}`);
  }
  return full;
}

function parsedModule(text) {
  const tokens = [];
  const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true,
    locations: true, onToken: tokens });
  return { ast, tokens };
}

// Eligibility and ordering come solely from the existing full-source scanners. AST import
// literals below locate an already eligible process dependency; they decide no eligibility.
function occurrences(text, file, repoRoot, surfaces, ast, stabilization, flagSites = null) {
  const rows = [], covered = new Set(), counts = new Map();
  const byLocator = new Map(surfaces.map(row => [`${row.kind}\0${row.locator}`, row]));
  const append = (kind, label, site, locator, fingerprint) => {
    const surface = byLocator.get(`${kind}\0${locator}`);
    if (!surface || (fingerprint && fingerprint !== surface.fingerprint)) refuse(`unlinked occurrence ${file}:${locator}`);
    if (!Number.isInteger(site.line) || site.line < 1) refuse(`invalid occurrence line in ${file}`);
    covered.add(surface.fingerprint);
    rows.push({ surface, label, line: site.line, endLine: site.endLine || site.line });
  };
  const numbered = (kind, label, site) => {
    const key = `${kind}\0${label}`, ordinal = (counts.get(key) || 0) + 1;
    counts.set(key, ordinal);
    append(kind, label, site, `${file}:${label}#${ordinal}`);
  };
  const starts = lineStartsOf(text);
  for (const site of flagSites || stabilization.scanFeatureFlagOccurrences(text, file, { repoRoot })) {
    if (!Number.isInteger(site.start) || !Number.isInteger(site.end)
      || site.start < 0 || site.start >= site.end || site.end > text.length) refuse(`invalid flag anchor in ${file}`);
    append(site.kind, site.locator, { line: lineOfOffset(starts, site.start, text.length),
      endLine: lineOfOffset(starts, site.end - 1, text.length) }, site.locator, site.fingerprint);
  }
  for (const site of deadline.countUnregisteredSites(text).sites) numbered('recovery-timer', site.kind, site);
  for (const line of ddl.scanFileForDdl(text).lines) numbered('persistence-format', 'ddl', { line });
  for (const site of ddl.scanSqliteWriterOpeners(text)) numbered('sqlite-writer', site.callee, site);
  const imports = [];
  // Locate imports in the already parsed module without adding a second parser/walker dependency.
  const visitImport = node => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
      && node.arguments[0]?.type === 'Literal' && typeof node.arguments[0].value === 'string') imports.push(node.arguments[0]);
    else if (node.type === 'ImportDeclaration') imports.push(node.source);
    else if (node.type === 'ImportExpression' && node.source.type === 'Literal') imports.push(node.source);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visitImport);
      else visitImport(value);
    }
  };
  visitImport(ast);
  imports.sort((a, b) => a.start - b.start);
  for (const spec of dependency.scanProcessRoleDependencies(text)) {
    const anchors = imports.filter(node => node.value === spec);
    if (!anchors.length) refuse(`unsupported process import anchor ${file}:${spec}`);
    for (const node of anchors) append('process-role', spec,
      { line: node.loc.start.line, endLine: node.loc.end.line }, `${file}:${spec}`);
  }
  for (const surface of surfaces) {
    if (!covered.has(surface.fingerprint)) refuse(`unsupported or missing occurrence anchor ${surface.kind} ${surface.locator}`);
  }
  return rows;
}

function ownerOf(site, intervals, file) {
  const owners = intervals.filter(row => row.from <= site.line && site.endLine <= row.to);
  if (owners.length !== 1) refuse(`ambiguous or missing statement line anchor ${file}:${site.line} (${site.surface.locator})`);
  return owners[0].index;
}

// Locate the entire canonical body once, then walk its statement tiles cumulatively. Complete
// container token positions identify code lines, excluding trivia shared with a previous tile.
// Annotation rebasing keeps line counts; final normalization removes only blank-line/EOF trivia.
function projectedIntervals(container, part, source, rewrites, actual, entry) {
  const chunks = container.statements.map(statement => renderRange(source, statement.start, statement.end, rewrites.ops));
  const body = chunks.join('');
  if (!body.trim()) return [];
  const start = part.text.indexOf(body);
  if (start < 0 || part.text.indexOf(body, start + 1) >= 0) refuse(`ambiguous canonical body ${container.relPath}`);
  const bare = normalizeEmittedWhitespace(rebaseDeclaredInputAnnotations(part.text, container.relPath, entry), container.relPath);
  if (!actual.endsWith(bare)) refuse(`unsupported final body framing ${container.relPath}`);
  const shift = actual.slice(0, actual.length - bare.length).split('\n').length - 1;
  const { tokens } = parsedModule(part.text), starts = lineStartsOf(part.text);
  const intervals = [];
  let cursor = start;
  for (const [index, chunk] of chunks.entries()) {
    const end = cursor + chunk.length;
    const members = tokens.filter(token => token.type.label !== 'eof' && token.start >= cursor && token.end <= end);
    if (tokens.some(token => token.start < end && token.end > cursor && (token.start < cursor || token.end > end))) {
      refuse(`token crosses canonical statement tile ${container.relPath}`);
    }
    if (members.length) intervals.push({ index: container.statements[index].index,
      from: lineOfOffset(starts, members[0].start, part.text.length) + shift,
      to: lineOfOffset(starts, members[members.length - 1].end - 1, part.text.length) + shift });
    cursor = end;
  }
  return intervals;
}

// The html-inline kind. Its emitted files are the block's statement tiles copied
// VERBATIM (no identifier rewrite, no require, no state object), so provenance is a byte partition rather
// than a re-print: the same bytes at a new path. Two surface kinds key on their NAME instead of their file
// (`feature-flag`, `client-session-field`), so a pure move keeps their fingerprint and they never need a
// pair; the file-and-ordinal kinds below are the ones this branch re-keys. (`restart-path` is deliberately
// absent: `occurrences()` classifies no site for it, so a document carrying one is refused by the shared
// coverage check rather than silently left unpaired.)
const MOVED_SURFACE_KINDS = new Set(['recovery-timer', 'persistence-format', 'sqlite-writer', 'process-role']);

function groupSites(rows) {
  const result = new Map();
  for (const site of rows || []) {
    const key = `${site.surface.kind}\0${site.label}`, list = result.get(key) || [];
    list.push(site);
    result.set(key, list);
  }
  return result;
}

// The html-inline site bijection: the page's inline block re-derived from the plan (so a tampered
// `plan.block` proves a different region than the commit emitted) and every emitted file re-authenticated
// against the canonical emission. A surface that is still in the page but outside the block is left alone;
// a surface in the block's byte region no emitted file claims is a refusal, never a silent drop.
function htmlInlineOwnershipOrigins(context, stabilization, originals, discovered) {
  const { plan, manifest, originalSource: source, entry } = context;
  if (!plan || plan.kind !== 'html-inline' || plan.entry !== entry) refuse('html-inline plan identity differs');
  if (!manifest || manifest.kind !== 'html-inline' || manifest.entry !== entry) refuse('html-inline manifest identity differs');
  if (typeof source !== 'string' || sha256(source) !== plan.sourceSha256) refuse('original source is not bound to the plan');
  if (typeof context.root !== 'string' || typeof context.writeRoot !== 'string'
    || !path.isAbsolute(context.root) || !path.isAbsolute(context.writeRoot)) refuse('missing actual source/physical roots');
  if (context.layoutDir !== plan.layout.dir) refuse('source/layout roots differ');
  const files = new Set(context.files);
  if (files.size !== context.files.length) refuse('duplicated manifest file');
  if (!files.has(entry)) refuse('missing manifest entry');
  for (const file of files) regularPhysicalPath(context.writeRoot, file);
  // The plan file itself is re-read from the physical tree, exactly as the browser branch re-reads it, so
  // the block this run proves is the block the commit's plan names.
  const planPath = `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`;
  let rawPlan = null;
  try { rawPlan = fs.readFileSync(path.join(context.writeRoot, planPath), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; refuse(`missing actual plan ${planPath}`); }
  if (sha256(rawPlan) !== manifest.planSha256 || !isDeepStrictEqual(JSON.parse(rawPlan), plan)) refuse('stale actual plan');
  // Re-emit from the plan-bound original with the plan's own selector and require every emitted byte.
  /* eslint-disable global-require */
  const { analyze } = require('./analyze');
  const { emitHtmlInline } = require('./emit-html-inline');
  /* eslint-enable global-require */
  const model = analyze(source, { kind: 'html-inline', entry, block: plan.block });
  const built = emitHtmlInline({ source, model, plan, planPath, planSha256: manifest.planSha256 });
  if (files.size !== built.files.size) refuse('incomplete manifest file set');
  const actual = new Map();
  for (const file of files) {
    if (!built.files.has(file)) refuse(`unexpected manifest file ${file}`);
    let text = null;
    try { text = fs.readFileSync(path.join(context.writeRoot, file), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; refuse(`missing emitted file ${file}`); }
    if (text !== built.files.get(file)) refuse(`tampered or stale emitted bytes in ${file}`);
    actual.set(file, text);
  }
  // The block's byte span in the page, so a surface the page still holds elsewhere is not claimed.
  const starts = lineStartsOf(source);
  const firstLine = lineOfOffset(starts, model.block.contentStart, source.length);
  const lastLine = lineOfOffset(starts, Math.max(0, model.block.contentEnd - 1), source.length);
  const movedOriginals = (originals || []).filter((row) => MOVED_SURFACE_KINDS.has(row.kind));
  const rawSites = occurrences(source, entry, context.root, movedOriginals, {}, stabilization, [])
    .filter((site) => site.line >= firstLine && site.line <= lastLine);
  // Canonical AST statement lines for the block, offset onto their real file lines: the page's tiles
  // overlap by one line (a tile starts at the previous statement's terminator), so the node spans, not the
  // tile spans, are what a site can be attributed to unambiguously.
  const offset = firstLine - 1;
  const nodes = new Map(parsedModule(model.body).ast.body.map((node) => [node.end, node]));
  const rawIntervals = model.statements.map((statement) => {
    const node = nodes.get(statement.end);
    if (!node) refuse(`missing canonical AST statement at ${statement.end}`);
    return { index: statement.index, from: node.loc.start.line + offset, to: node.loc.end.line + offset };
  });
  const parts = new Map([...built.rewrites.parts, ...built.rewrites.inits].map((part) => [part.relPath, part]));
  const containers = new Map(built.rewrites.containers.map((container) => [container.relPath, container]));
  const byOrigin = new Map(), physical = new Map(), targets = new Map();
  const append = (map, index, site) => { const rows = map.get(index) || []; rows.push(site); map.set(index, rows); };
  for (const site of rawSites) append(byOrigin, ownerOf(site, rawIntervals, entry), site);
  let physicalCount = 0;
  for (const [file, text] of actual) {
    if (file === entry) continue; // the page keeps its own markup and other blocks; only the flat parts moved
    const surfaces = stabilization.scanSourceFile(text, file, { repoRoot: context.writeRoot })
      .filter((row) => MOVED_SURFACE_KINDS.has(row.kind));
    for (const row of surfaces) targets.set(`${file}\0${row.fingerprint}`, row);
    const container = containers.get(file), part = parts.get(file);
    if (!container || !part) refuse(`unclaimed emitted file ${file}`);
    const intervals = projectedIntervals(container, part, model.body, built.rewrites, text, entry);
    for (const site of occurrences(text, file, context.writeRoot, surfaces, {}, stabilization, [])) {
      append(physical, ownerOf(site, intervals, file), site);
      physicalCount += 1;
    }
  }
  const pairs = new Map();
  let matched = 0;
  for (const index of new Set([...byOrigin.keys(), ...physical.keys()])) {
    const before = groupSites(byOrigin.get(index)), after = groupSites(physical.get(index));
    if (before.size !== after.size) refuse(`occurrence kinds changed in original statement ${index}`);
    for (const [key, rows] of before) {
      const moved = after.get(key);
      if (!moved || moved.length !== rows.length) refuse(`occurrence multiplicity changed in original statement ${index}`);
      rows.forEach((row, order) => {
        const target = moved[order].surface, prior = pairs.get(target.fingerprint);
        if (prior && prior.fingerprint !== row.surface.fingerprint) refuse(`ambiguous distinct policies for ${target.locator}`);
        pairs.set(target.fingerprint, row.surface);
        matched += 1;
      });
    }
  }
  if (matched !== rawSites.length || matched !== physicalCount) refuse('nonbijective html-inline occurrence coverage');
  for (const surface of discovered || []) {
    if (surface.source === entry || !actual.has(surface.source)) continue;
    if (!MOVED_SURFACE_KINDS.has(surface.kind)) continue;
    const proven = targets.get(`${surface.source}\0${surface.fingerprint}`);
    if (!proven || proven.kind !== surface.kind || proven.locator !== surface.locator) refuse(`unproved actual surface ${surface.locator}`);
  }
  return pairs;
}

function ownershipRelocation(context, stabilization, originals, discovered) {
  if (typeof context.originalSource !== 'string') refuse('missing plan-bound original source');
  if (typeof context.root !== 'string' || typeof context.writeRoot !== 'string') refuse('missing actual source/physical roots');
  const kind = context.kind || context.plan.kind || 'cjs';
  if (kind === 'html-inline') return htmlInlineOwnershipOrigins(context, stabilization, originals, discovered);
  if (kind === 'browser-classic') return require('./classic-ledgers').classicOwnershipOrigins(context);
  if (kind === 'browser-iife') {
    return require('./browser-ledgers').browserOwnershipOrigins(context, stabilization, originals, discovered);
  }
  if (kind !== 'cjs') refuse('unsupported source kind');
  const { originalSource: source, plan } = context;
  const files = new Set(context.files);
  if (files.size !== context.files.length) refuse('duplicated manifest file');
  if (!files.has(context.entry)) refuse('missing manifest entry');
  for (const file of files) regularPhysicalPath(context.writeRoot, file);
  const model = buildModelFor(source, context.entry);
  const planPath = context.emitted(context.entry).match(/^\/\/ Plan: (.+)$/m)?.[1] || '<plan>';
  const emitted = emitCjs({ source, model, plan, planPath });
  if (files.size !== emitted.files.size) refuse('incomplete manifest file set');
  for (const file of files) if (!emitted.files.has(file)) refuse(`unexpected manifest file ${file}`);
  const actual = new Map();
  // No policy interpretation or mutation precedes full canonical file/byte authentication.
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(path.join(context.writeRoot, file), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; refuse(`missing emitted file ${file}`); }
    if (text !== emitted.files.get(file)) refuse(`tampered or stale emitted bytes in ${file}`);
    actual.set(file, text);
  }
  if (typeof stabilization.scanOwnedFeatureFlagOccurrences !== 'function') {
    refuse('missing authenticated owned flag occurrence API');
  }
  // One whole-world query supplies only authenticated flag sites; other kinds stay physical.
  const ownedFlags = new Map();
  for (const site of stabilization.scanOwnedFeatureFlagOccurrences(context.writeRoot)) {
    if (!files.has(site.source)) continue;
    if (site.kind !== 'feature-flag' || site.locator !== site.name) refuse('invalid owned flag descriptor');
    const rows = ownedFlags.get(site.source) || [];
    rows.push(site);
    ownedFlags.set(site.source, rows);
  }
  const checkExtras = dir => {
    for (const item of fs.readdirSync(regularPhysicalPath(context.writeRoot, dir, true), { withFileTypes: true })) {
      const file = `${dir}/${item.name}`;
      if (item.isSymbolicLink()) refuse(`symlink in emitted layout ${file}`);
      if (item.isDirectory()) checkExtras(file);
      else if (item.isFile() && !files.has(file) && stabilization.isRepositorySourcePath(file)
        && stabilization.scanSourceFile(fs.readFileSync(path.join(context.writeRoot, file), 'utf8'), file,
          { repoRoot: context.writeRoot }).length) refuse(`extra actual surface in ${file}`);
    }
  };
  checkExtras(context.layoutDir);
  const rawAst = parsedModule(source).ast;
  const nodes = new Map(rawAst.body.map(node => [node.end, node]));
  const rawIntervals = model.statements.map(statement => {
    const node = nodes.get(statement.end);
    if (!node) refuse(`missing canonical AST statement at ${statement.end}`);
    return { index: statement.index, from: node.loc.start.line, to: node.loc.end.line };
  });
  const raw = occurrences(source, context.entry, context.root, originals, rawAst, stabilization);
  const byOrigin = new Map();
  for (const site of raw) {
    const owner = ownerOf(site, rawIntervals, context.entry), rows = byOrigin.get(owner) || [];
    rows.push(site);
    byOrigin.set(owner, rows);
  }
  const physical = new Map(), targets = new Map();
  const parts = new Map([...emitted.rewrites.parts, ...emitted.rewrites.inits].map(part => [part.relPath, part]));
  const containers = new Map(emitted.rewrites.containers.map(container => [container.relPath, container]));
  let physicalCount = 0;
  for (const [file, text] of actual) {
    const scanned = stabilization.scanSourceFile(text, file, { repoRoot: context.writeRoot });
    const flags = new Map();
    for (const site of [...stabilization.scanFeatureFlagOccurrences(text, file, { repoRoot: context.writeRoot }),
      ...(ownedFlags.get(file) || [])]) {
      if (site.source !== file || site.kind !== 'feature-flag' || site.locator !== site.name) {
        refuse(`invalid physical flag descriptor in ${file}`);
      }
      const key = `${site.source}\0${site.start}\0${site.end}\0${site.name}`;
      const prior = flags.get(key);
      if (prior && prior.fingerprint !== site.fingerprint) refuse(`conflicting flag occurrence in ${file}`);
      if (!prior) flags.set(key, site);
    }
    const byFingerprint = new Map(scanned.map(surface => [surface.fingerprint, surface]));
    for (const site of flags.values()) {
      const descriptor = { kind: site.kind, locator: site.locator, source: site.source, fingerprint: site.fingerprint };
      const prior = byFingerprint.get(site.fingerprint);
      if (prior && (prior.kind !== site.kind || prior.locator !== site.locator || prior.source !== site.source)) {
        refuse(`conflicting physical flag identity in ${file}`);
      }
      byFingerprint.set(site.fingerprint, descriptor);
    }
    const surfaces = [...byFingerprint.values()];
    targets.set(file, byFingerprint);
    const sites = occurrences(text, file, context.writeRoot, surfaces, parsedModule(text).ast, stabilization,
      [...flags.values()].sort((a, b) => a.start - b.start || a.end - b.end));
    const container = containers.get(file);
    const intervals = container ? projectedIntervals(container, parts.get(file), source, emitted.rewrites, text, context.entry) : [];
    for (const site of sites) {
      const owner = ownerOf(site, intervals, file), rows = physical.get(owner) || [];
      rows.push(site);
      physical.set(owner, rows);
      physicalCount += 1;
    }
  }
  const pairs = new Map();
  let matched = 0;
  for (const index of new Set([...byOrigin.keys(), ...physical.keys()])) {
    const group = rows => {
      const result = new Map();
      for (const site of rows || []) {
        const key = `${site.surface.kind}\0${site.label}`, list = result.get(key) || [];
        list.push(site);
        result.set(key, list);
      }
      return result;
    };
    const before = group(byOrigin.get(index)), after = group(physical.get(index));
    if (before.size !== after.size) refuse(`occurrence kinds changed in original statement ${index}`);
    for (const [key, rows] of before) {
      const moved = after.get(key);
      if (!moved || moved.length !== rows.length) refuse(`occurrence multiplicity changed in original statement ${index}`);
      rows.forEach((row, order) => {
        const target = moved[order].surface, prior = pairs.get(target.fingerprint);
        if (prior && prior.fingerprint !== row.surface.fingerprint) refuse(`ambiguous distinct policies for ${target.locator}`);
        pairs.set(target.fingerprint, row.surface);
        matched += 1;
      });
    }
  }
  if (matched !== raw.length || matched !== physicalCount) refuse('nonbijective raw/physical occurrence coverage');
  for (const surface of discovered) {
    if (surface.source !== context.entry && !surface.source.startsWith(`${context.layoutDir}/`)) continue;
    const proven = targets.get(surface.source)?.get(surface.fingerprint);
    if (!proven || proven.kind !== surface.kind || proven.locator !== surface.locator) refuse(`unproved actual surface ${surface.locator}`);
  }
  return pairs;
}

// A family is authority only for an exact original key it actually grandfathered.
// A generic same-kind definition cannot stand in for a missing or conflicting policy.
function originalPolicy(document, surface) {
  const rows = document.registrations.filter(row => row && row.fingerprint === surface.fingerprint);
  const families = (document.families || []).filter(row => (row.fingerprints || []).includes(surface.fingerprint));
  if (rows.length + families.length !== 1) refuse(`missing or ambiguous prior policy for ${surface.locator}`);
  if (rows.length && (rows[0].kind !== surface.kind || rows[0].locator !== surface.locator)) refuse(`stale prior policy for ${surface.locator}`);
  return rows[0] || families[0];
}

module.exports = { ownershipRelocation, htmlInlineOwnershipOrigins, originalPolicy, occurrences, regularPhysicalPath };
