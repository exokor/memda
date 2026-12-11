'use strict';

// Exact owner companions for existing lint permissions. Every destination is an emitted file,
// never a directory glob; count budgets move through the shared downward-only arithmetic.
const path = require('node:path');
const { createHash } = require('node:crypto');
const acorn = require('acorn');
const { stripComments } = require('../lib/lint-mask');
const { scanFileForDdl } = require('../ddl-outside-runner-lint');
const { extractEdges } = require('../dependency-lint');
const { scanFile: scanRootJoins } = require('../repo-root-join-lint');
const { readLogicalSource } = require('../logical-source');
const { countCheck2 } = require('../../packages/ctm/bin/baseline-owner-lint');
const { readSplitSource } = require('../../packages/ctm/lib/split-logical-source');

const CTM = path.relative(path.resolve(__dirname, '..', '..'), path.resolve(__dirname, '..', '..', 'packages', 'ctm'));
const local = (file) => path.posix.relative(CTM, file);
const codeFiles = (context) => context.files.filter((file) => file !== context.entry && /\.[cm]?js$/.test(file));

function requireOriginal(context) {
  if (typeof context.originalSource !== 'string'
    || createHash('sha256').update(context.originalSource).digest('hex') !== context.plan.sourceSha256) {
    throw new Error('lint owner relocation requires plan-bound original source');
  }
  return context.originalSource;
}

function applyMemoryGuardConfig(context) {
  const rel = CTM + '/lint/memory-guard-default.config.json';
  const parsed = context.readJson(rel);
  if (!parsed || !parsed.value || !parsed.value.guards) return;
  const entry = local(context.entry);
  const layout = local(context.layoutDir);
  let changed = 0;
  if (Array.isArray(parsed.value.roots) && parsed.value.roots.includes(entry) && !parsed.value.roots.includes(layout)) {
    parsed.value.roots.splice(parsed.value.roots.indexOf(entry) + 1, 0, layout);
    changed += 1;
  }
  for (const [name, guard] of Object.entries(parsed.value.guards)) {
    if (!guard) continue;
    const files = Array.isArray(guard.file) ? guard.file : [guard.file];
    if (!files.includes(entry) && !files.some((file) => typeof file === 'string' && file.startsWith(layout + '/'))) continue;
    if (files.includes(entry)) {
      const owners = codeFiles(context).filter((file) => stripComments(context.emitted(file) || '').includes(name));
      if (!owners.length) throw new Error('no emitted read owner for memory guard ' + name);
      const next = files.flatMap((file) => file === entry ? owners.map(local) : [file]);
      guard.file = Array.isArray(guard.file) || next.length !== 1 ? next : next[0];
      changed += 1;
    }
    const state = context.plan.state || {};
    const names = new Set([...(state.mutable || []), ...(state.bound || [])]);
    for (const key of ['default', 'defaultText', 'defaultExpression']) {
      if (typeof guard[key] === 'string' && names.has(guard[key])) {
        guard[key] = 'S.' + guard[key];
        changed += 1;
      }
    }
  }
  if (changed) context.writeJson(rel, parsed.value, parsed.raw, 'L-17 relocate exact memory guard owners');
}

function applyDdlOwners(context) {
  const rel = CTM + '/lint/ddl-outside-runner.config.json';
  const parsed = context.readJson(rel);
  const entry = local(context.entry);
  if (!parsed || !Array.isArray(parsed.value.sanctioned) || !parsed.value.sanctioned.includes(entry)) return;
  const originalCount = scanFileForDdl(requireOriginal(context)).count;
  const owners = codeFiles(context).filter((file) => scanFileForDdl(context.emitted(file) || '').count > 0);
  const currentCount = owners.reduce((sum, file) => sum + scanFileForDdl(context.emitted(file) || '').count, 0);
  if (currentCount !== originalCount) throw new Error('sanctioned DDL relocation changed original statement count');
  if (!owners.length) return;
  const next = parsed.value.sanctioned.flatMap((file) => file === entry ? owners.map(local) : [file]);
  if (new Set(next).size !== next.length) throw new Error('sanctioned DDL relocation collides with another owner');
  parsed.value.sanctioned = next;
  if (parsed.value._sanctioned_notes && parsed.value._sanctioned_notes[entry]) {
    const note = parsed.value._sanctioned_notes[entry];
    delete parsed.value._sanctioned_notes[entry];
    for (const file of owners) parsed.value._sanctioned_notes[local(file)] = note;
  }
  context.writeJson(rel, parsed.value, parsed.raw, 'relocate exact sanctioned DDL owners, unchanged count');
}

function resolvedImport(file, spec) {
  if (!spec.startsWith('.')) return null;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
  return /\.[cm]?js$/.test(target) ? target : target + '.js';
}

function originalImportCount(source, entry, target) {
  const nodes = [acorn.parse(source, { ecmaVersion: 'latest', allowHashBang: true,
    allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true })];
  let count = 0;
  while (nodes.length) {
    const node = nodes.pop();
    const callee = node.callee;
    const requireCall = node.type === 'CallExpression' && (callee.type === 'Identifier' && callee.name === 'require'
      || callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'require');
    const literal = requireCall ? node.arguments[0] : null;
    if (literal && literal.type === 'Literal' && typeof literal.value === 'string'
      && resolvedImport(entry, literal.value) === target) count += 1;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) nodes.push(...value.filter((child) => child && typeof child.type === 'string'));
      else if (value && typeof value.type === 'string') nodes.push(value);
    }
  }
  return count;
}

function applyDependencyOwners(context) {
  const rel = CTM + '/lint/dependency-rules.json';
  const parsed = context.readJson(rel);
  const entry = local(context.entry);
  if (!parsed || !Array.isArray(parsed.value.allowEdges) || !parsed.value.allowEdges.some((edge) => edge.from === entry)) return;
  const originalEdges = extractEdges(requireOriginal(context)).map((spec) => resolvedImport(context.entry, spec));
  parsed.value.allowEdges = parsed.value.allowEdges.flatMap((edge) => {
    if (edge.from !== entry) return [edge];
    const target = path.posix.join(CTM, edge.to);
    if (!originalEdges.includes(target)) throw new Error('dependency exception has no bound original import');
    const owners = codeFiles(context).filter((file) => extractEdges(context.emitted(file) || '')
      .some((spec) => resolvedImport(file, spec) === target));
    if (!owners.length) throw new Error('dependency exception has no emitted import owner');
    if (owners.length > 1 && owners.length > originalImportCount(context.originalSource, context.entry, target)) {
      throw new Error('dependency exception has unsupported same-target importer expansion');
    }
    return owners.map((file) => ({ ...edge, from: local(file) }));
  });
  context.writeJson(rel, parsed.value, parsed.raw, 'retarget exact dependency exception edges');
}

function applyBaselineOwner(context) {
  const rel = CTM + '/lint/baseline-owner.config.json';
  const parsed = context.readJson(rel);
  const entry = local(context.entry);
  if (!parsed || !Object.hasOwn(parsed.value.check2Ceilings || {}, entry)) return;
  const before = countCheck2(requireOriginal(context));
  const current = countCheck2(readSplitSource(path.join(context.writeRoot, context.entry)));
  if (current !== before || current > parsed.value.check2Ceilings[entry]) {
    throw new Error('baseline-owner logical count changed original cohort');
  }
  context.edits.push({ path: rel, action: 'proved original/current logical check2 count ' + current + ', no baseline write' });
}

function applyRepoRootJoin(context) {
  const rel = 'lint/repo-root-join-baseline.json';
  const parsed = context.readJson(rel);
  if (!parsed || !Array.isArray(parsed.value.sites) || !parsed.value.sites.some((row) => row.file === context.entry)) return;
  const original = scanRootJoins(context.entry, requireOriginal(context), context.writeRoot);
  const source = readLogicalSource(context.entry, { root: context.writeRoot });
  const current = scanRootJoins(context.entry, source, context.writeRoot);
  let proven = 0;
  for (const row of parsed.value.sites) {
    if (row.file !== context.entry) continue;
    const before = original.filter((site) => site.base === row.base && site.segment === row.segment);
    const sites = current.filter((site) => site.base === row.base && site.segment === row.segment);
    if (sites.length !== before.length || sites.length > row.count) throw new Error('repo-root join relocation changed original cohort count');
    proven += sites.length;
  }
  // This consumer keeps its logical identity. Its baseline bytes, keys, reasons and ceilings stay.
  context.edits.push({ path: rel, action: 'proved ' + proven + ' original/current logical joins, no baseline write' });
}

function applyLintOwnerCompanions(context) {
  applyDdlOwners(context);
  applyDependencyOwners(context);
  applyBaselineOwner(context);
  applyRepoRootJoin(context);
}

module.exports = { applyMemoryGuardConfig, applyLintOwnerCompanions };
