'use strict';

// Every authored function has one actual physical location. No enclosing function is synthesized.
const { functionsIn, bodyHash, visitPaths } = require('./browser-provenance');
const { sha256 } = require('./browser-common');
const { splitRefusal } = require('./rewrite-ops');
const { DEFAULT_LIMIT } = require('../function-size-measure');
const { sameClassicValue } = require('./analyze-browser-classic');
const { inspectClassicCohort } = require('../logical-classic-source');
const { classicMemberHeader } = require('../../packages/ctm/lib/classic-script-asset');
const fail = detail => { throw splitRefusal('BC-FUNCTION', detail); };
const readOf = files => file => files instanceof Map ? files.get(file) : typeof files === 'function' ? files(file) : files?.[file];

function functionBytes(text, fn) {
  return text.slice(fn.node.start, fn.node.end);
}

function sameMetrics(original, destination) {
  return original.own === destination.own && original.total === destination.total
    && original.name === destination.name && original.wrapper === destination.wrapper;
}

function originRow({ source, original, destination, statement, functionAstPath, chunk, text }) {
  const raw = functionBytes(source, original);
  if (raw !== functionBytes(text, destination) || !sameMetrics(original, destination)
    || bodyHash(original.node) !== bodyHash(destination.node)) fail(`edited function ${original.keyName}`);
  const fromKey = `${statement.entry}::${original.keyName}`, toKey = `${chunk.file}::${destination.keyName}`;
  return { logicalName: original.name, originalName: original.name, originalLine: original.line,
    file: chunk.file, name: destination.name, line: destination.line, fromKey, toKey,
    originalOwn: original.own, originalTotal: original.total,
    sourceOrigin: { statementId: statement.id, functionAstPath, astPath: original.astPath,
      originalRange: [original.node.start, original.node.end],
      byteRange: [Buffer.byteLength(source.slice(0, original.node.start)), Buffer.byteLength(source.slice(0, original.node.end))],
      normalizedBodySha256: bodyHash(original.node), rawFunctionSha256: sha256(raw),
      rawBodySha256: sha256(source.slice(original.node.body.start, original.node.body.end)) },
    physical: { file: chunk.file, astPath: destination.astPath, name: destination.name, key: toKey,
      line: destination.line, range: [destination.node.start, destination.node.end],
      own: destination.own, total: destination.total, rawFunctionSha256: sha256(raw) } };
}

function deriveClassicFunctionOrigins({ source, model, plan, manifest, files }) {
  const read = readOf(files);
  const cohort = inspectClassicCohort(plan.entry, { plan, manifest, read, checkMetadata: false });
  if (cohort.source !== source) fail('source differs from actual member cohort');
  // Inspection already rederived the complete plan from the actual captured
  // source. Keep its fresh AST; caller ASTs and cross-invocation caches never win.
  const fresh = cohort.model;
  if (model && (model.source !== source || model.originalSource !== source || model.entry !== plan.entry
    || !sameClassicValue(model.statements, fresh.statements))) fail('source/model mismatch');
  const originals = functionsIn(source), originalByStart = new Map(originals.map(fn => [fn.node.start, fn]));
  const destinations = new Map([...cohort.texts].map(([file, text]) => [file, functionsIn(text)]));
  const origins = [], seenFrom = new Set(), seenTo = new Set();
  for (const [index, statement] of plan.statements.entries()) {
    const node = fresh.ast.body[index];
    const containing = plan.chunks.filter(chunk => chunk.statementIds.includes(statement.id));
    if (containing.length !== 1) fail(`ambiguous statement owner ${statement.id}`);
    const chunk = containing[0], text = cohort.texts.get(chunk.file);
    const headerLength = classicMemberHeader({ entry: plan.entry, sourceSha256: plan.sourceSha256,
      index: plan.chunks.indexOf(chunk) + 1 }).length;
    const localFunctions = [];
    visitPaths(node, (child, functionAstPath) => {
      if (/Function/.test(child.type)) localFunctions.push({ child, functionAstPath });
    });
    for (const { child, functionAstPath } of localFunctions) {
      const original = originalByStart.get(child.start);
      const physicalStart = headerLength + child.start - chunk.start;
      const matches = destinations.get(chunk.file).filter(fn => fn.node.start === physicalStart);
      if (!original || matches.length !== 1) fail(`unpaired authored function ${statement.id}:${functionAstPath}`);
      const destination = matches[0];
      const row = originRow({ source, original, destination, statement: { ...statement, entry: plan.entry },
        functionAstPath, chunk, text });
      if (seenFrom.has(row.fromKey) || seenTo.has(row.toKey)) fail('duplicate authored function mapping');
      seenFrom.add(row.fromKey); seenTo.add(row.toKey); origins.push(row);
    }
  }
  if (seenFrom.size !== originals.length) fail('missing original authored function');
  for (const [file, functions] of destinations) for (const fn of functions) {
    if (!seenTo.has(`${file}::${fn.keyName}`)) fail(`added or orphan physical function ${file}::${fn.keyName}`);
  }
  return origins;
}

function deriveClassicFunctionRelocations({ source, model, plan, manifest, files, baseline }) {
  const moves = [], refusals = [];
  const result = { moves, retiredKeys: [], generated: [], refusals };
  let expected;
  try { expected = deriveClassicFunctionOrigins({ source, model, plan, manifest, files }); }
  catch (error) { refusals.push({ code: 'BC-FUNCTION', detail: error.message }); return result; }
  const reject = detail => refusals.push({ code: 'BC-FUNCTION', detail });
  if (!sameClassicValue(expected, manifest.functionOrigins)) reject('forged, duplicate, missing or stale function origins');
  const ceilings = baseline?.functions || {}, seen = new Set();
  for (const origin of expected) {
    seen.add(origin.fromKey);
    const ceiling = ceilings[origin.fromKey];
    if (ceiling === undefined) {
      // WP-3r-3: for any revision AFTER the split commit (`--staged`, `--commit <later>`) the parent
      // baseline is already member-keyed, so this function's own already-baselined ceiling sits at its
      // destination and the entry key is legitimately absent. That cohort has not moved at all: record
      // no move and refuse nothing. The tolerance is exactly "the destination already holds THIS
      // function's own size"; a genuinely unbaselined function (no ceiling at either key) and a
      // destination holding a different function's ceiling still fall through to the refusal below.
      if (Object.hasOwn(ceilings, origin.toKey) && ceilings[origin.toKey] === origin.originalOwn) continue;
      if (origin.originalOwn > DEFAULT_LIMIT) reject(`unbaselined authored function ${origin.fromKey}`);
      continue;
    }
    if (!Number.isSafeInteger(ceiling) || ceiling < origin.originalOwn) {
      reject(`grown or invalid authored ceiling ${origin.fromKey}`); continue;
    }
    if (Object.hasOwn(ceilings, origin.toKey)) { reject(`occupied destination ceiling ${origin.toKey}`); continue; }
    moves.push({ fromKey: origin.fromKey, toKey: origin.toKey, sourceOrigin: origin.sourceOrigin,
      oldOwn: origin.originalOwn, newOwn: origin.physical.own, ceiling });
  }
  for (const key of Object.keys(ceilings)) {
    if (key.startsWith(`${plan.entry}::`) && !seen.has(key)) reject(`orphan original ceiling ${key}`);
  }
  return result;
}

module.exports = { deriveClassicFunctionOrigins, deriveClassicFunctionRelocations };
