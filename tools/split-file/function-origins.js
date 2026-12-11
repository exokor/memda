'use strict';

// A function earns a relocated ceiling only through its original statement, AST path and normalized
// body. Generated containers cannot consume an orphan allowance or another function's ceiling.
const { functionsIn, bodyHash, parse, inverseStatement, markedRegion } = require('./browser-provenance');
const { splitRefusal } = require('./rewrite-ops');
const { DEFAULT_LIMIT } = require('../function-size-measure');
const readOf = files => file => files instanceof Map ? files.get(file) : typeof files === 'function' ? files(file) : files[file];

function deriveFunctionOrigins({ source, model, plan, manifest, files, record }) {
  const read = readOf(files);
  const originals = functionsIn(source);
  const originalNodes = new Map(originals.map(fn => [fn.node.start, fn]));
  const destinations = new Map(manifest.browserFiles.map(file => [file, functionsIn(read(file))]));
  const body = parse(model.body);
  const origins = [];
  for (const statement of record.statements) {
    const originalNode = body.body[statement.index];
    const text = read(statement.file);
    const marker = `/* @split-statement ${statement.id} */`;
    const begin = text.indexOf(marker) + marker.length;
    const current = markedRegion(text, marker, `/* @split-end ${statement.id} */`, statement.id);
    const emittedFunctions = functionsIn(current);
    const sourceText = model.body.slice(originalNode.start, originalNode.end);
    const sourceFunctions = functionsIn(sourceText);
    if (emittedFunctions.length !== sourceFunctions.length) throw splitRefusal('BR-FUNCTION', `function cardinality ${statement.id}`);
    for (const [index, sourceFn] of sourceFunctions.entries()) {
      const original = originalNodes.get(model.block.contentStart + originalNode.start + sourceFn.node.start);
      const emittedFn = emittedFunctions[index];
      const destination = destinations.get(statement.file).find(fn => fn.node.start === begin + emittedFn.node.start);
      if (!original || !destination) throw splitRefusal('BR-FUNCTION', `unpaired function ${statement.id}`);
      origins.push({ logicalName: original.name, originalName: original.name, originalLine: original.line,
        file: statement.file, name: destination.name, line: destination.line,
        fromKey: `${plan.entry}::${original.keyName}`, toKey: `${statement.file}::${destination.keyName}`,
        sourceOrigin: { statementId: statement.id, functionAstPath: sourceFn.astPath,
          normalizedBodySha256: bodyHash(sourceFn.node) },
        physical: { file: statement.file, astPath: destination.astPath, name: destination.name,
          key: `${statement.file}::${destination.keyName}`, line: destination.line } });
    }
  }
  return origins;
}

function deriveFunctionRelocations({ source, model, plan, manifest, files, baseline }) {
  const read = readOf(files);
  // Keep every source read fresh. Only parsing of byte-identical text is shared inside
  // this invocation; changed text and later invocations always get their own AST.
  const parsed = new Map();
  const parsedFunctions = text => {
    if (!parsed.has(text)) parsed.set(text, functionsIn(text));
    return parsed.get(text);
  };
  const refusals = [], moves = [], generated = [], retiredKeys = [];
  const reject = detail => refusals.push({ code: 'BR-FUNCTION', detail });
  let record;
  try { record = JSON.parse(read(manifest.logical.recordPath)); }
  catch (error) { reject(`missing logical record: ${error.message}`); return { moves, retiredKeys, generated, refusals }; }
  const expected = deriveFunctionOrigins({ source, model, plan, manifest, files, record });
  if (JSON.stringify(expected) !== JSON.stringify(manifest.functionOrigins)) reject('forged or stale function origins');
  const oldFunctions = new Map(parsedFunctions(source).map(fn => [`${plan.entry}::${fn.keyName}`, fn]));
  const seenFrom = new Set(), seenTo = new Set();
  const ceilings = baseline?.functions || {};
  for (const origin of expected) {
    if (seenFrom.has(origin.fromKey) || seenTo.has(origin.toKey)) { reject('duplicate function claim'); continue; }
    seenFrom.add(origin.fromKey); seenTo.add(origin.toKey);
    const statement = record.statements.find(row => row.id === origin.sourceOrigin.statementId);
    const maintained = markedRegion(read(origin.file), `/* @split-statement ${statement.id} */`, `/* @split-end ${statement.id} */`, statement.id);
    let restored;
    try { restored = inverseStatement(maintained, statement, plan); }
    catch (error) { reject(error.message); continue; }
    // Relative AST paths are independent of line shifts and the original statement's leading trivia.
    const currentFn = parsedFunctions(restored).find(fn => fn.astPath === origin.sourceOrigin.functionAstPath);
    const newFn = parsedFunctions(read(origin.file)).find(fn => `${origin.file}::${fn.keyName}` === origin.toKey);
    const oldFn = oldFunctions.get(origin.fromKey);
    if (!currentFn || !newFn || !oldFn || bodyHash(currentFn.node) !== origin.sourceOrigin.normalizedBodySha256) {
      reject(`body-origin mismatch ${origin.fromKey}`); continue;
    }
    if (newFn.own > oldFn.own || (ceilings[origin.fromKey] !== undefined && newFn.own > ceilings[origin.fromKey])) {
      reject(`grown function ${origin.fromKey}`); continue;
    }
    if (ceilings[origin.fromKey] !== undefined) moves.push({ fromKey: origin.fromKey, toKey: origin.toKey,
      sourceOrigin: origin.sourceOrigin, oldOwn: oldFn.own, newOwn: newFn.own, ceiling: ceilings[origin.fromKey] });
  }
  for (const file of manifest.browserFiles) {
    const fn = parsedFunctions(read(file))[0];
    if (!fn || file === manifest.state) continue;
    const row = { file, key: `${file}::${fn.keyName}`, own: fn.own };
    generated.push(row);
    if (fn.own > DEFAULT_LIMIT) reject(`generated wrapper ${row.key} exceeds ${DEFAULT_LIMIT}`);
  }
  // Only the original enclosing IIFE retires. Every authored function must have a unique destination.
  for (const [key, fn] of oldFunctions) {
    if (seenFrom.has(key)) continue;
    const outer = fn.node.body?.start === model.block.contentStart - 1;
    if (!outer) { reject(`unmatched authored function ${key}`); continue; }
    if (ceilings[key] !== undefined) retiredKeys.push(key);
  }
  return { moves, retiredKeys, generated, refusals };
}

function applyFunctionLedger(context) {
  if (context.manifest?.version !== 2 || context.kind !== 'browser-iife') return;
  const rel = 'lint/function-size-baseline.json';
  const baseline = context.readJson(rel);
  if (!baseline) return;
  if (typeof context.originalSource !== 'string') throw splitRefusal('BR-FUNCTION', 'original source required for root function ledger');
  // Ledger reuse traverses every static tool dependency. Derive only the original lexical
  // bounds needed here, without importing the unrelated Node-test analyzer/planner graph.
  const outer = functionsIn(context.originalSource)[0]?.node;
  if (outer?.body?.type !== 'BlockStatement') throw splitRefusal('BR-FUNCTION', 'missing original IIFE body');
  const contentStart = outer.body.start + 1, contentEnd = outer.body.end - 1;
  const model = { body: context.originalSource.slice(contentStart, contentEnd), block: { contentStart, contentEnd } };
  const result = deriveFunctionRelocations({ source: context.originalSource, model, plan: context.plan,
    manifest: context.manifest, files: context.emitted, baseline: baseline.value });
  if (result.refusals.length) {
    for (const refusal of result.refusals) context.failures.push({ path: rel, verdict: refusal.detail });
    return;
  }
  const functions = { ...baseline.value.functions };
  for (const key of result.retiredKeys) delete functions[key];
  for (const move of result.moves) {
    if (functions[move.toKey] !== undefined && functions[move.toKey] !== move.ceiling) {
      context.failures.push({ path: rel, verdict: `conflicting destination ${move.toKey}` }); return;
    }
    delete functions[move.fromKey]; functions[move.toKey] = move.ceiling;
  }
  if (JSON.stringify(functions) !== JSON.stringify(baseline.value.functions)) {
    context.writeJson(rel, { ...baseline.value, functions }, baseline.raw, 'relocate authored browser function ceilings; retire original IIFE');
  }
}

module.exports = { deriveFunctionOrigins, deriveFunctionRelocations, applyFunctionLedger };
