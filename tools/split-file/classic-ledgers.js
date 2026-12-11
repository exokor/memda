'use strict';

const crypto = require('node:crypto');

function applyFunctionLedger(context) {
  const file = 'lint/function-size-baseline.json';
  const parsed = context.readJson(file);
  if (!parsed) throw new Error('BC-FUNCTION: missing actual parent function ledger');
  if (typeof context.originalSource !== 'string'
    || crypto.createHash('sha256').update(context.originalSource).digest('hex') !== context.plan.sourceSha256) {
    throw new Error('BC-FUNCTION: original source is not bound to the plan');
  }
  const proof = require('./classic-function-origins').deriveClassicFunctionRelocations({ source: context.originalSource,
    model: require('./analyze-browser-classic').analyzeClassic(context.originalSource, { entry: context.entry }),
    plan: context.plan, manifest: context.manifest, files: context.emitted, baseline: parsed.value });
  if (proof.refusals.length || proof.retiredKeys.length || proof.generated.length) {
    const failures = proof.refusals.length ? proof.refusals : [{ detail: 'classic source cannot retire authored functions or create wrappers' }];
    context.failures.push(...failures.map(row => ({ path: file, verdict: row.detail })));
    return;
  }
  const functions = { ...parsed.value.functions };
  for (const move of proof.moves) {
    if (functions[move.fromKey] !== move.ceiling || Object.hasOwn(functions, move.toKey)) {
      context.failures.push({ path: file, verdict: `BC-FUNCTION: conflicting or orphan allowance ${move.toKey}` });
      return;
    }
    delete functions[move.fromKey];
    functions[move.toKey] = move.ceiling;
  }
  if (proof.moves.length) context.writeJson(file, { ...parsed.value, functions }, parsed.raw,
    'relocate byte-proved classic authored function ceilings, unchanged values and no wrapper allowance');
}

// Provenance only: the shared ownership writer retains all policy decisions.
// Existing scanners define site classification and occurrence order; contiguous
// byte ownership maps their existing timer identities to their actual new file.
function classicOwnershipMoves(context) {
  const source = context.originalSource;
  const { plan, manifest } = context;
  const need = (condition, detail) => {
    if (!condition) throw new Error(`BC-OWNERSHIP: ${detail}`);
  };
  need(plan?.version === 3 && plan.kind === 'browser-classic'
    && typeof source === 'string', 'authentic classic source is required');
  need(typeof context.root === 'string' && require('node:path').isAbsolute(context.root)
    && typeof context.writeRoot === 'string' && require('node:path').isAbsolute(context.writeRoot),
  'explicit original and physical repository roots are required');
  const origins = require('./classic-function-origins').deriveClassicFunctionOrigins({ source,
    plan, manifest, files: context.emitted });
  need(JSON.stringify(origins) === JSON.stringify(manifest.functionOrigins), 'unbound function origins');
  const scanner = require('../stabilization-lint');
  const deadline = require('../../packages/ctm/bin/deadline-lint');
  const original = scanner.scanSourceFile(source, plan.entry, { repoRoot: context.root });
  need(original.every(row => ['recovery-timer', 'client-session-field'].includes(row.kind)),
    'unsupported surface in this six-owner classic contract');
  const offsets = [0];
  for (let i = 0; i < source.length; i += 1) if (source[i] === '\n') offsets.push(i + 1);
  const physical = new Map();
  const seenPhysical = new Map();
  const allSurfaces = [];
  let nextStart = 0;
  for (const [index, chunk] of plan.chunks.entries()) {
    const text = context.emitted(chunk.file);
    const header = require('../../packages/ctm/lib/classic-script-asset').classicMemberHeader({
      entry: plan.entry, sourceSha256: plan.sourceSha256, index: index + 1,
    });
    // Every byte, including repeated global field occurrences, has exactly one
    // proved member owner. Equal fingerprint Sets alone are not source proof.
    need(chunk.start === nextStart && text === header + source.slice(chunk.start, chunk.end),
      'incomplete or edited physical source partition');
    nextStart = chunk.end;
    const counts = new Map();
    const sites = deadline.countUnregisteredSites(text).sites.map(site => {
      const ordinal = (counts.get(site.kind) || 0) + 1;
      counts.set(site.kind, ordinal);
      return { ...site, locator: `${chunk.file}:${site.kind}#${ordinal}` };
    });
    physical.set(chunk.file, { sites, startLine: source.slice(0, chunk.start).split('\n').length });
    allSurfaces.push(...scanner.scanSourceFile(text, chunk.file, { repoRoot: context.writeRoot }));
  }
  need(nextStart === source.length, 'original source has unclaimed bytes');
  need(scanner.scanSourceFile(context.emitted(plan.entry), plan.entry, { repoRoot: context.writeRoot }).length === 0,
    'descriptor cannot add a stabilization surface');
  const moves = new Map();
  const ordinals = new Map();
  for (const site of deadline.countUnregisteredSites(source).sites) {
    const ordinal = (ordinals.get(site.kind) || 0) + 1;
    ordinals.set(site.kind, ordinal);
    const chunks = plan.chunks.filter(chunk => chunk.start <= offsets[site.line - 1]
      && offsets[site.line - 1] < chunk.end);
    need(chunks.length === 1, 'timer has no unique physical byte owner');
    const chunk = chunks[0], record = physical.get(chunk.file);
    const index = seenPhysical.get(chunk.file) || 0;
    const actual = record.sites[index];
    need(actual && actual.kind === site.kind && actual.line === site.line - record.startLine + 3,
      'timer occurrence or classification changed');
    seenPhysical.set(chunk.file, index + 1);
    const before = original.filter(row => row.kind === 'recovery-timer'
      && row.locator === `${plan.entry}:${site.kind}#${ordinal}`);
    const after = allSurfaces.filter(row => row.kind === 'recovery-timer' && row.locator === actual.locator);
    need(before.length === 1 && after.length === 1 && !moves.has(before[0].fingerprint), 'ambiguous timer identity');
    moves.set(before[0].fingerprint, after[0].fingerprint);
  }
  for (const [file, record] of physical) need((seenPhysical.get(file) || 0) === record.sites.length,
    'unclaimed physical timer');
  const stable = new Set(original.filter(row => row.kind !== 'recovery-timer').map(row => row.fingerprint));
  const claimed = new Set([...moves.values(), ...stable]);
  need(new Set(moves.values()).size === moves.size, 'nonbijective timer relocation');
  need(allSurfaces.every(row => claimed.has(row.fingerprint))
    && [...stable].every(fingerprint => allSurfaces.some(row => row.fingerprint === fingerprint)),
  'added or missing stabilization surface');
  return moves;
}

// The shared writer consumes the original canonical surface row, not a policy
// borrowed from another occurrence or an independently classified default.
function classicOwnershipOrigins(context) {
  const originalSource = context.originalSource, entry = context.entry;
  const bound = { ...context, originalSource, entry };
  if (entry !== bound.plan?.entry) throw new Error('BC-OWNERSHIP: original entry differs from proved plan');
  const moves = classicOwnershipMoves(bound);
  const original = require('../stabilization-lint').scanSourceFile(originalSource, entry, { repoRoot: bound.root });
  const byFingerprint = new Map(original.map(row => [row.fingerprint, row]));
  const origins = new Map([...moves].map(([before, after]) => {
    const row = byFingerprint.get(before);
    if (!row) throw new Error('BC-OWNERSHIP: missing original canonical surface');
    return [after, Object.freeze({ ...row })];
  }));
  for (const row of original) if (row.kind !== 'recovery-timer') origins.set(row.fingerprint, Object.freeze({ ...row }));
  return origins;
}

module.exports = { applyFunctionLedger, classicOwnershipMoves, classicOwnershipOrigins };
