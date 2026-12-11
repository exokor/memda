'use strict';

// L8's bounded browser-v2 companion. This describes an already-admitted literal source move;
// it never grants a new target or changes the runtime closure checker's admission rules.
const fs = require('node:fs');
const path = require('node:path');
const { sha256, safePath, slugFor } = require('./browser-common');
const { parse, visitPaths, inverseStatement, markedRegion, statementId } = require('./browser-provenance');
const { readBrowserLogicalSource } = require('../logical-browser-source');
const { entryText, publicRoot, proveCompanionRegion } = require('./browser-delivery');
const { deriveFunctionOrigins } = require('./function-origins');
const C = require('./runtime-closure-check').CLOSURE_INTERNALS;
const POLICY = 'packages/installer/lib/runtime-closure-policy.json';
const reject = message => { throw new Error(`BR-L8: ${message}`); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keyOf = site => JSON.stringify([site.file, site.kind, site.expressionAstSha256, site.occurrence]);

// Read the same overlay as context.emitted, refusing links (including dangling links) at every
// component. Rebinding uses actual bytes, never a digest supplied by a plan or provenance record.
function physical(context, file) {
  safePath(file);
  for (const root of [...new Set([context.writeRoot, context.root])]) {
    let current = path.resolve(root), missing = false;
    for (const [index, segment] of file.split('/').entries()) {
      current = path.join(current, segment);
      let stat;
      try { stat = fs.lstatSync(current); }
      catch (error) { if (error.code === 'ENOENT') { missing = true; break; } throw error; }
      if (stat.isSymbolicLink() || (index < file.split('/').length - 1 && !stat.isDirectory())) reject(`linked/non-directory source ${file}`);
      if (index === file.split('/').length - 1 && !stat.isFile()) reject(`non-file source ${file}`);
    }
    if (missing) continue;
    const bytes = fs.readFileSync(current), text = context.emitted(file);
    if (bytes.toString('utf8') !== text) reject(`source reader drift ${file}`);
    return { root, bytes, text };
  }
  reject(`missing source ${file}`);
}

function callsIn(ast) {
  const calls = [];
  visitPaths(ast, (node, astPath) => {
    if (['CallExpression', 'NewExpression', 'ImportExpression', 'ImportDeclaration',
      'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type)) calls.push({ node, astPath });
  });
  return calls;
}

// collectLoaderSites intentionally does not expose nodes. Join its unchanged census back to AST
// offsets using its digest/occurrence identity; an ambiguous shadow/lookalike is a hard refusal.
function locatedSites(text, file) {
  const ast = C.parseModuleSource(require('acorn'), text, file);
  const { sites } = C.collectLoaderSites(ast, file);
  const wanted = new Set(sites.map(site => site.expressionAstSha256)), nodes = new Map();
  for (const row of callsIn(ast)) {
    const digest = C.expressionDigest(row.node);
    if (!wanted.has(digest)) continue;
    if (!nodes.has(digest)) nodes.set(digest, []);
    nodes.get(digest).push(row);
  }
  const counts = new Map();
  for (const site of sites) counts.set(site.expressionAstSha256, (counts.get(site.expressionAstSha256) || 0) + 1);
  return sites.map(site => {
    const matches = nodes.get(site.expressionAstSha256) || [];
    if (matches.length !== counts.get(site.expressionAstSha256)) reject(`ambiguous loader locator ${file}:${site.line}`);
    const row = matches[site.occurrence - 1];
    if (!row || row.node.loc.start.line !== site.line) reject(`stale loader locator ${file}:${site.line}`);
    return { ...site, ...row };
  });
}

function originalModel(source) {
  const ast = parse(source);
  const statements = ast.body.filter(node => !node.directive);
  if (statements.length !== 1 || statements[0].type !== 'ExpressionStatement') reject('original is not one canonical IIFE');
  const outer = statements[0];
  let expression = outer.expression;
  if (expression.type === 'AssignmentExpression' && expression.operator === '=') {
    if (expression.left.type !== 'MemberExpression' || expression.left.computed
      || expression.left.property.type !== 'Identifier' || expression.right.type !== 'CallExpression') reject('unsupported original IIFE assignment');
    expression = expression.right;
  } else if (expression.type === 'UnaryExpression' && expression.operator === 'void') expression = expression.argument;
  if (expression.type !== 'CallExpression' || expression.arguments.length || expression.callee.type !== 'FunctionExpression'
    || expression.callee.params.length || expression.callee.async || expression.callee.generator) reject('unsupported original IIFE envelope');
  const fn = expression.callee, contentStart = fn.body.start + 1, contentEnd = fn.body.end - 1;
  const body = source.slice(contentStart, contentEnd);
  return { body, block: { contentStart, contentEnd },
    strict: ast.body.some(node => node.directive === 'use strict') || parse(body).body.some(node => node.directive === 'use strict'),
    envelope: { preamble: source.slice(0, outer.start), opening: source.slice(outer.start, contentStart),
      closing: source.slice(contentEnd, outer.end), trailer: source.slice(outer.end) } };
}

function canonicalCore(context, plan, manifest, model, record) {
  const core = physical(context, manifest.state).text;
  const marker = /^\/\/ Split browser core v2; plan (.+)$/m.exec(core);
  if (!marker) reject(`missing canonical core header ${manifest.state}`);
  const planPath = safePath(marker[1]);
  const planText = physical(context, planPath).text;
  if (sha256(planText) !== manifest.planSha256 || !equal(JSON.parse(planText), plan)) reject(`stale physical plan ${planPath}`);
  if (!equal(record.envelope, { opening: model.envelope.opening, closing: model.envelope.closing })
    || record.strict !== model.strict || record.coreFile !== manifest.state || manifest.name !== plan.layout.name) reject('core/original envelope identity');
  const ref = manifest.dualMode === true ? 'globalThis' : 'window';
  const expected = `/* @split-preamble-begin */${model.envelope.preamble}/* @split-preamble-end */\n`
    + `// Split browser core v2; plan ${planPath}\n`
    + `${ref}.__${manifest.name}Core = { S: Object.create(null), parts: Object.create(null) };\n`
    + (manifest.dualMode === true ? `if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.__${manifest.name}Core;\n` : '')
    + `/* @split-trailer-begin */${model.envelope.trailer}/* @split-trailer-end */\n`;
  // A degenerate family may own its body's trailing trivia in the core itself.
  const tail = record.tailFile === manifest.state
    ? `/* @split-body-tail-begin */${model.body.slice(parse(model.body).body.at(-1)?.end || 0)}/* @split-body-tail-end */\n` : '';
  if (core !== expected + tail) reject(`noncanonical alias-contributing core ${manifest.state}`);
}

function statementOwner(plan, row, node) {
  const owners = [];
  for (const [kind, groups] of [['parts', plan.parts], ['init', plan.init]]) {
    for (const group of groups) {
      const owns = Array.isArray(group.statementIds) ? group.statementIds.includes(row.index)
        : kind === 'parts' ? node.type === 'FunctionDeclaration' && group.names.includes(node.id?.name)
          : node.type !== 'FunctionDeclaration' && group.ranges.some(([a, b]) => a <= row.originalRange[0] && row.originalRange[1] <= b);
      if (owns) owners.push(`${plan.layout.dir}/${kind}/${group.id}.js`);
    }
  }
  if (owners.length !== 1 || owners[0] !== row.file) reject(`unproved statement owner ${row.id}`);
}

function admittedTarget(context, entry, site) {
  const spec = site.literal;
  if (site.kind !== 'require' || C.needsContractSite(site) || typeof spec !== 'string'
    || !/^\.\.?\//.test(spec) || spec.split('/').includes('node_modules') || site.node.type !== 'CallExpression'
    || site.node.arguments.length !== 1 || site.node.optional) reject(`original loader is not an ordinary relative literal ${entry}:${site.line}`);
  let resolved;
  for (const root of [...new Set([context.writeRoot, context.root])]) {
    resolved = C.resolveRelativePayloadPath(root, entry, spec);
    if (resolved.reason || resolved.escaped) reject(`unsafe original target ${entry}: ${resolved.reason || spec}`);
    if (!resolved.target) continue;
    const admission = C.literalSiteAdmission(root, entry, site, new Map());
    if (!admission.admitted || admission.target !== resolved.target) reject(`original literal was not ordinarily admitted ${entry}:${site.line}`);
    break;
  }
  const target = resolved?.target, served = publicRoot(entry);
  if (!target || !target.startsWith(`${served}/`) || target.split('/').includes('node_modules')
    || !/\.(?:js|cjs|mjs|json)$/.test(target)) reject(`missing/non-public bundled target ${entry}: ${spec}`);
  physical(context, target);
  return target;
}

function pairStatement(context, family, row, originalText, originalOffset, originalSites, physicalSites) {
  const { plan } = family, text = physical(context, row.file).text;
  const beginMarker = `/* @split-statement ${row.id} */`;
  const maintained = markedRegion(text, beginMarker, `/* @split-end ${row.id} */`, row.id);
  const begin = text.indexOf(beginMarker) + beginMarker.length;
  const restored = inverseStatement(maintained, row, plan);
  if (restored !== originalText) reject(`statement source move differs ${row.id}`);
  const from = callsIn(parse(originalText)), to = callsIn(parse(maintained)), inverted = callsIn(parse(restored));
  if (from.length !== to.length || !equal(from.map(n => n.astPath), inverted.map(n => n.astPath))) reject(`loader AST path bijection ${row.id}`);
  const records = [];
  for (const [index, original] of from.entries()) {
    const site = originalSites.get(originalOffset + original.node.start);
    if (!site) continue;
    const destination = to[index];
    const moved = physicalSites.get(`${row.file}:${begin + destination.node.start}`);
    const callee = destination.node.callee;
    if (!moved || moved.kind !== 'alias-require' || moved.literal !== site.literal || destination.node.type !== 'CallExpression'
      || callee.type !== 'MemberExpression' || callee.computed || callee.object.name !== 'S' || callee.property.name !== '__require'
      || C.expressionDigest({ ...destination.node, callee: { type: 'Identifier', name: 'require' } }) !== site.expressionAstSha256
      || text.slice(begin + destination.node.arguments[0].start, begin + destination.node.arguments[0].end)
        !== originalText.slice(original.node.arguments[0].start, original.node.arguments[0].end)) reject(`unproved alias/literal AST move ${row.id}:${original.astPath}`);
    const target = admittedTarget(context, plan.entry, site);
    if (family.seenOriginal.has(site.node.start) || family.seenPhysical.has(keyOf(moved))) reject(`duplicate source move ${row.id}`);
    family.seenOriginal.add(site.node.start); family.seenPhysical.add(keyOf(moved));
    records.push({ file: moved.file, kind: moved.kind, expressionAstSha256: moved.expressionAstSha256, occurrence: moved.occurrence,
      classification: 'bounded_bundled_targets', targets: [target], packages: null, packagesDeclaredAt: null,
      searchRoots: null, inputOrigin: null, authority: 'canonical browser-v2 L8 literal source move',
      rationale: `${plan.entry} ${row.id} ${original.astPath}: original ordinary literal require; canonical entry-bound alias preserves its target`,
      bindingPaths: [] });
  }
  return records;
}

function proveFamily(context, plan, manifest, source) {
  if (plan.version !== 2 || plan.kind !== 'browser-iife' || manifest.version !== 2 || manifest.kind !== 'browser-iife'
    || manifest.entry !== plan.entry || (manifest.dualMode === true) !== (plan.entryRole === 'commonjs-loader')
    || manifest.entryRole !== plan.entryRole || sha256(source) !== plan.sourceSha256) reject(`stale browser family ${plan.entry}`);
  const served = publicRoot(context.entry);
  if (publicRoot(plan.entry) !== served || manifest.files.some(file => !file.startsWith(`${served}/`))) reject(`non-public source-move cohort ${plan.entry}`);
  const read = file => physical(context, file).text;
  if (readBrowserLogicalSource(plan.entry, { plan, manifest, read: context.emitted }) !== source) reject(`original bytes not reconstructed ${plan.entry}`);
  if (!equal(JSON.parse(read(`lint/split-manifests/${slugFor(plan.entry)}.json`)), manifest)) reject(`physical manifest differs ${plan.entry}`);
  if (read(plan.entry) !== entryText(plan, manifest.browserFiles)) reject(`noncanonical owner loader ${plan.entry}`);
  const record = JSON.parse(read(manifest.logical.recordPath)), model = originalModel(source);
  canonicalCore(context, plan, manifest, model, record);
  if (!equal(deriveFunctionOrigins({ source, model, plan, manifest, files: read, record }), manifest.functionOrigins)) reject(`unproved function origins ${plan.entry}`);
  const originalList = locatedSites(source, plan.entry), originalSites = new Map(originalList.map(site => [site.node.start, site]));
  const movedList = manifest.browserFiles.flatMap(file => locatedSites(read(file), file));
  const movedSites = new Map(movedList.map(site => [`${site.file}:${site.node.start}`, site]));
  const family = { plan, seenOriginal: new Set(), seenPhysical: new Set() }, records = [];
  const statements = parse(model.body).body;
  if (record.statements.length !== statements.length) reject(`statement cardinality ${plan.entry}`);
  const lineOf = offset => source.slice(0, offset).split('\n').length;
  let cursor = 0;
  for (const [index, row] of record.statements.entries()) {
    const node = statements[index];
    if (row.index !== index || row.id !== statementId(index)
      || !equal(row.originalRange, [lineOf(model.block.contentStart + cursor), lineOf(model.block.contentStart + node.end)])) reject(`stale original statement locator ${row.id}`);
    statementOwner(plan, row, node);
    records.push(...pairStatement(context, family, row, model.body.slice(cursor, node.end),
      model.block.contentStart + cursor, originalSites, movedSites));
    cursor = node.end;
  }
  if (family.seenOriginal.size !== originalList.length || family.seenPhysical.size !== movedList.length) reject(`new/dynamic/unpaired loader site ${plan.entry}`);
  return records;
}

function derivePolicy(context, policy) {
  C.validatePolicy(policy, context.writeRoot);
  const plans = context.batchPlans || [context.plan];
  if (!Array.isArray(plans) || !plans.length || plans.filter(plan => equal(plan, context.plan)).length !== 1) reject('missing/ambiguous source-move cohort');
  const owners = new Set(), owned = new Set(), bindings = new Set(), records = [];
  for (const plan of [...plans].sort((a, b) => a.entry.localeCompare(b.entry))) {
    if (owners.has(plan.entry)) reject(`duplicate cohort owner ${plan.entry}`);
    owners.add(plan.entry);
    const manifest = plan.entry === context.entry ? context.manifest
      : JSON.parse(physical(context, `lint/split-manifests/${slugFor(plan.entry)}.json`).text);
    const source = plan.entry === context.entry ? context.originalSource
      : readBrowserLogicalSource(plan.entry, { plan, manifest, read: context.emitted });
    if (typeof source !== 'string') reject(`original source required ${plan.entry}`);
    records.push(...proveFamily(context, plan, manifest, source));
    for (const file of manifest.files) {
      if (owned.has(file)) reject(`overlapping cohort ownership ${file}`);
      owned.add(file); bindings.add(file);
    }
    for (const companion of manifest.companions) {
      const input = plan.companions?.find(row => row.file === companion.file && row.role === companion.role);
      if (!companion.file.startsWith(`${publicRoot(context.entry)}/`) || !input
        || ['file', 'role', 'mode', 'originalTagOrAsset', 'queryToken'].some(key => input[key] !== companion[key])) {
        reject(`unproved cohort companion ${companion.file}`);
      }
      const proof = proveCompanionRegion({ manifest, row: companion, output: physical(context, companion.file).text });
      if (proof.regionSha256 !== companion.regionSha256) reject(`unproved cohort companion region ${companion.file}`);
    }
  }
  const bindingPaths = [...bindings].sort();
  const result = structuredClone(policy);
  const existing = new Map([...result.dynamicSites, ...result.loaderContracts].map(row => [keyOf(row), row]));
  for (const row of records) {
    if (row.targets.some(target => policy.developerExclusions.includes(target)
      || policy.absentTargetDispositions.some(disposition => disposition.path === target
        && disposition.disposition !== 'explicit_public_runtime_file_added'))) reject(`target is excluded from the public payload ${row.targets[0]}`);
    row.bindingPaths = bindingPaths;
    const previous = existing.get(keyOf(row));
    if (previous && !equal(previous, row)) reject(`conflicting existing policy record ${row.file}:${row.occurrence}`);
    if (!previous) { result.dynamicSites.push(row); existing.set(keyOf(row), row); }
  }
  // Rebind existing rows too, with the same authentic capability as the legacy rebind path. All
  // reads and structural validation finish before the one canonical write, so refusal is atomic.
  for (const file of [...new Set([...Object.keys(result.sourceBindings), ...bindingPaths])].sort()) {
    const current = physical(context, file);
    result.sourceBindings[file] = context.ledgerTarget
      ? require('./ledger-source-view').boundSourceDigest(context.ledgerTarget, context.writeRoot, file) : sha256(current.bytes);
  }
  C.validatePolicy(result, context.writeRoot);
  return result;
}

function applyBrowserRequires(context) {
  const plan = context.plan, manifest = context.manifest;
  if (plan?.version !== 2 || plan.kind !== 'browser-iife') return false;
  if (plan.entryRole !== 'commonjs-loader' && manifest?.entryRole !== 'commonjs-loader' && manifest?.dualMode !== true) return false;
  if (![context.writeRoot, context.root].some(root => fs.existsSync(path.join(root, POLICY)))) return false;
  try {
    const parsed = context.readJson(POLICY);
    if (!parsed) reject('missing or invalid closure policy');
    const result = derivePolicy(context, parsed.value);
    if (!equal(result, parsed.value)) context.writeJson(POLICY, result, parsed.raw, 'BR-L8 canonical literal-to-alias source moves and contributing source bindings');
  } catch (error) {
    if (error.code === 'ERR_LEDGER_TARGET_UNUSABLE') throw error;
    context.failures.push({ path: POLICY, verdict: error.message.startsWith('BR-L8:') ? error.message : `BR-L8: ${error.message}` });
  }
  return true;
}

module.exports = { applyBrowserRequires };
