'use strict';

// Browser-v2's reversible, token-only provenance. Maintained statement text lives exactly once in
// physical JS. The record stores syntax lost by namespace rewriting, never initializer/body archives.
const acorn = require('acorn');
const { sha256 } = require('./browser-common');
const { buildRewrites, renderRange, splitRefusal } = require('./rewrite-ops');
const { measureSource } = require('../function-size-measure');
const { normalizeAst } = require('../move-only-check');
const PARSE = { ecmaVersion: 'latest', locations: true, allowReturnOutsideFunction: true };
const parse = text => acorn.parse(text, PARSE);
const fail = message => { throw splitRefusal('BR-LOGICAL', message); };

// `plan.js`'s `fits` calls `buildBrowserCode` once per statement candidate, and every one of those
// calls re-parsed the SAME entry body (`const ast = parse(model.body)` below), so acorn ran a full
// parse per candidate -- 710 parses for 4 distinct bodies in the export profile. Memoize the parse by
// body text. Sharing one tree is safe because nothing here writes to it: `buildBrowserCode` only reads
// (`ast.body.some/map/find/indexOf`) and hands out no AST node (`declarationRecord` writes to its own
// fresh record, and `normalizeAst` copies rather than mutates -- move-only-check.js:109 builds a new
// `out` object for every node). Bounded so a long-lived process cannot pin every body it has ever seen.
const BODY_AST_LIMIT = 8;
const BODY_AST = new Map();
function astOfBody(text) {
  const cached = BODY_AST.get(text);
  if (cached !== undefined) return cached;
  const ast = parse(text);
  BODY_AST.set(text, ast);
  if (BODY_AST.size > BODY_AST_LIMIT) BODY_AST.delete(BODY_AST.keys().next().value);
  return ast;
}
const statementId = index => `s${String(index).padStart(4, '0')}`;

function visitPaths(node, callback, at = '$') {
  if (!node || typeof node.type !== 'string') return;
  callback(node, at);
  for (const [key, value] of Object.entries(node)) {
    if (Array.isArray(value)) value.forEach((child, index) => visitPaths(child, callback, `${at}.${key}[${index}]`));
    else if (value && typeof value.type === 'string') visitPaths(value, callback, `${at}.${key}`);
  }
}

function functionsIn(text) {
  const ast = parse(text);
  const nodes = [];
  visitPaths(ast, (node, astPath) => { if (/Function/.test(node.type)) nodes.push({ node, astPath }); });
  const measured = measureSource(text);
  if (nodes.length !== measured.length) fail('function locator/measurement disagreement');
  const counts = new Map();
  for (const row of measured) counts.set(row.name, (counts.get(row.name) || 0) + 1);
  const seen = new Map();
  return nodes.map((row, index) => {
    const fn = measured[index];
    const ordinal = (seen.get(fn.name) || 0) + 1;
    seen.set(fn.name, ordinal);
    return { ...row, ...fn, keyName: `${fn.name}${counts.get(fn.name) > 1 ? `#${ordinal}` : ''}` };
  });
}

function bodyHash(node) {
  return sha256(JSON.stringify(normalizeAst(node, { expandShorthand: true })));
}

function applyOps(text, operations) {
  const sorted = [...operations].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i += 1) if (sorted[i].start < sorted[i - 1].end) fail('overlapping inverse tokens');
  return renderRange(text, 0, text.length, sorted);
}

function declarationRecord(node, body) {
  if (node.type === 'ClassDeclaration') return { kind: 'class', name: node.id.name };
  if (node.type !== 'VariableDeclaration') return null;
  if (node.declarations.some(d => d.id.type !== 'Identifier')) {
    throw splitRefusal('BR-LOGICAL', 'v2 cannot invert a destructuring declaration without a supported token locator');
  }
  return { kind: node.kind, declarations: node.declarations.map(d => ({
    name: d.id.name, uninitialized: !d.init,
  })) };
}

function inverseStatement(text, record, plan) {
  let ast;
  try { ast = parse(text); } catch (error) { fail(`unparseable maintained statement ${record.id}: ${error.message}`); }
  const operations = [];
  const aliases = new Set(plan.parts.map(part => part.alias));
  if (!ast.body.length) return text;
  const states = new Set([...plan.state.mutable, ...plan.state.bound, ...plan.state.pure]);
  // These names are reserved by producer admission. A new shadow makes the inverse ambiguous;
  // refuse rather than touching a local binding or namespace-lookalike literal/comment.
  const reservedPattern = pattern => {
    if (!pattern) return false;
    if (pattern.type === 'Identifier') return ['S', 'P', 'C'].includes(pattern.name);
    if (pattern.type === 'ObjectPattern') return pattern.properties.some(p => reservedPattern(p.value || p.argument));
    if (pattern.type === 'ArrayPattern') return pattern.elements.some(reservedPattern);
    if (pattern.type === 'AssignmentPattern') return reservedPattern(pattern.left);
    if (pattern.type === 'RestElement') return reservedPattern(pattern.argument);
    return false;
  };
  visitPaths(ast, node => {
    if ((node.type === 'VariableDeclarator' && reservedPattern(node.id))
      || (/Function/.test(node.type) && (reservedPattern(node.id) || node.params.some(reservedPattern)))
      || (node.type === 'CatchClause' && reservedPattern(node.param))
      || (/Class/.test(node.type) && reservedPattern(node.id))) fail(`reserved binding introduced in ${record.id}`);
  });
  const covered = new Set();
  const exportNodes = [];
  visitPaths(ast, node => {
    if (node.type === 'MemberExpression' && !node.computed && node.property.name === 'exports'
      && node.object.type === 'MemberExpression' && !node.object.computed && node.object.property.name === '__module'
      && node.object.object.type === 'Identifier' && node.object.object.name === 'S') exportNodes.push(node);
  });
  if (record.exportModuleCount !== undefined && exportNodes.length !== record.exportModuleCount) fail(`ambiguous module seam ${record.id}`);
  const bareExports = new Set((record.exportSeams || []).map(ordinal => exportNodes[ordinal]));
  const namespace = (node, at) => {
    if (bareExports.has(node)) return 'exports';
    if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return null;
    if (node.object.type === 'Identifier' && node.object.name === 'S') {
      const name = node.property.name;
      if (states.has(name)) return name;
      if (name === '__module') return 'module';
      if (name === '__require') return 'require';
      if (name === '__dirname') return '__dirname';
      if (name === '__filename') return '__filename';
      fail(`unknown state namespace ${record.id}:${name}`);
    }
    if (node.object.type === 'MemberExpression' && !node.object.computed
      && node.object.object.type === 'Identifier' && node.object.object.name === 'P'
      && aliases.has(node.object.property.name)) return node.property.name;
    if (node.object.type === 'Identifier' && node.object.name === 'P') fail(`unknown part namespace ${record.id}`);
    return null;
  };
  const propertyCounts = {}, candidates = [];
  visitPaths(ast, (node, astPath) => {
    if (node.type !== 'Property' || node.computed || node.method) return;
    const name = namespace(node.value, `${astPath}.value`);
    if (!name || node.key.name !== name) return;
    const ordinal = propertyCounts[name] || 0;
    propertyCounts[name] = ordinal + 1;
    candidates.push({ node, astPath, name, ordinal });
  });
  for (const [name, count] of Object.entries(record.propertyCounts || {})) {
    if (propertyCounts[name] !== count) fail(`ambiguous shorthand alignment ${record.id}:${name}`);
  }
  for (const { node, name, ordinal } of candidates) {
    if (!(record.shorthands || []).some(row => row.name === name && row.ordinal === ordinal)) continue;
    operations.push({ start: node.start, end: node.value.end, text: name });
    covered.add(node.value); covered.add(node.value.object);
    if (node.value.object?.object) covered.add(node.value.object.object);
  }
  visitPaths(ast, (node, astPath) => {
    if (covered.has(node)) return;
    const name = namespace(node, astPath);
    if (!name) return;
    operations.push({ start: node.start, end: node.end, text: name });
    covered.add(node.object);
    if (node.object?.object) covered.add(node.object.object);
  });
  let restored = applyOps(text, operations);
  if (record.declaration) restored = restoreDeclaration(restored, record.declaration, record.id);
  if (record.returnHead) {
    const parsed = parse(restored);
    const node = parsed.body.find(n => n.type === 'ExpressionStatement' && n.expression.type === 'AssignmentExpression'
      && n.expression.left.type === 'MemberExpression'
      && restored.slice(n.expression.left.start, n.expression.left.end) === record.returnTarget);
    if (!node) fail(`missing return assignment ${record.id}`);
    const equals = restored.indexOf('=', node.expression.left.end);
    if (equals < 0 || equals >= node.expression.right.start) fail(`return operator ${record.id}`);
    restored = applyOps(restored, [{ start: node.start, end: equals + 1, text: 'return' }]);
  }
  return restored;
}

function restoreDeclaration(text, declaration, id) {
  const ast = parse(text);
  if (!ast.body.length) return text;
  if (declaration.kind === 'class') {
    const matches = ast.body.filter(node => node.expression?.type === 'AssignmentExpression'
      && node.expression.right.type === 'ClassExpression' && node.expression.right.id?.name === declaration.name);
    if (matches.length !== 1) fail(`class locator ${id}`);
    const node = matches[0], expr = node.expression;
    return applyOps(text, [{ start: node.start, end: expr.right.start, text: '' },
      { start: expr.right.end, end: node.end, text: '' }]);
  }
  const marker = `/* @split-declaration ${id} */`;
  const keywordAt = text.indexOf(marker);
  if (keywordAt < 0 || text.indexOf(marker, keywordAt + marker.length) >= 0) fail(`missing declaration token ${id}`);
  const operations = [{ start: keywordAt, end: keywordAt + marker.length, text: declaration.kind }];
  for (const decl of declaration.declarations) {
    if (!decl.uninitialized) continue;
    const expressions = [];
    visitPaths(ast, node => {
      if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && node.left.name === decl.name) expressions.push(node);
    });
    if (expressions.length !== 1) fail(`declaration locator ${id}:${decl.name}`);
    const expr = expressions[0];
    if (expr.right.type === 'Identifier' && expr.right.name === 'undefined') {
      operations.push({ start: expr.left.end, end: expr.end, text: '' });
    }
  }
  return applyOps(text, operations);
}

function frame(name, body, strict, dual) {
  return `// @split-browser-generated v2 wrapper\n(function (C) {\n${strict ? "'use strict';\n" : ''}const S = C.S, P = C.parts;\n${body}\n})(${dual ? 'globalThis' : 'window'}.__${name}Core);\n`;
}

function buildBrowserCode({ source, model, plan, planPath = '<plan>', planSha256 = sha256(JSON.stringify(plan)) }) {
  const name = plan.layout.name || model.name;
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw splitRefusal('BR-PATH', 'invalid browser core namespace');
  const allNames = [...model.bindings.keys(), ...model.statements.flatMap(s => s.localNames || [])];
  if (allNames.some(n => ['S', 'P', 'C'].includes(n))) throw splitRefusal('BR-LOGICAL', 'source occupies reserved S/P/C namespace');
  // Keep pure declarations in their original ordered statement, with no duplicate executable copy.
  // This removes pure-copy selection ambiguity entirely for new plans; historical v1 stays unchanged.
  const state = { ...plan.state, bound: [...plan.state.bound, ...plan.state.pure], pure: [] };
  const ast = astOfBody(model.body);
  if (ast.body.some(node => node.type === 'ReturnStatement' && (!node.argument || !model.returnTarget))) {
    fail('unsupported top-level return envelope');
  }
  const legacy = buildRewrites({ source: model.body, model, plan: { ...plan, version: 1, state }, planPath });
  const nodes = new Map(ast.body.map(node => [node.end, node]));
  const tokenOps = [];
  for (const op of legacy.ops) {
    const node = ast.body.find(n => n.type === 'VariableDeclaration' && n.declarations.some(d => d.id.end === op.end
      && (d.id.start === op.start || n.start === op.start)));
    if (!node) {
      const returned = ast.body.find(n => n.type === 'ReturnStatement' && n.argument && n.start === op.start && n.argument.start === op.end);
      tokenOps.push(returned ? { ...op, end: returned.start + 6, text: `${model.returnTarget} =` } : op);
      continue;
    }
    const declarator = node.declarations.find(d => d.id.end === op.end);
    if (op.start === node.start) tokenOps.push({ start: node.start, end: node.start + node.kind.length,
      text: `/* @split-declaration ${statementId(ast.body.indexOf(node))} */` });
    tokenOps.push({ ...op, start: declarator.id.start });
  }
  legacy.ops = tokenOps.sort((a, b) => a.start - b.start || a.end - b.end);
  const records = [];
  const files = new Map();
  const coreRel = `${plan.layout.dir}/${plan.layout.state}`;
  const envelope = model.envelope;
  if (!envelope) fail('model has no original IIFE envelope');
  const globalRef = model.dualMode ? 'globalThis' : 'window';
  const core = `/* @split-preamble-begin */${envelope.preamble}/* @split-preamble-end */\n`
    + `// Split browser core v2; plan ${planPath}\n`
    + `${globalRef}.__${name}Core = { S: Object.create(null), parts: Object.create(null) };\n`
    + (model.dualMode ? `if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.__${name}Core;\n` : '')
    + `/* @split-trailer-begin */${envelope.trailer}/* @split-trailer-end */\n`;
  files.set(coreRel, core);
  for (const container of legacy.containers) {
    // Directives are normally header-only in v1. V2 retains their canonical original statement too.
    const explicit = (container.kind === 'part' ? plan.parts : plan.init).find(row => row.id === container.id)?.statementIds;
    const statements = model.statements.filter(s => explicit ? explicit.includes(s.index) : container.kind === 'part'
      ? s.kind === 'fn' && container.declaredNames.includes(s.name)
      : s.kind !== 'fn' && container.ranges.some(([a, b]) => a <= s.line && s.endLine <= b));
    let body = '';
    for (const statement of statements) {
      const node = nodes.get(statement.end);
      const id = statementId(statement.index);
      const statementOps = legacy.ops.filter(op => {
        if (op.start < statement.start || op.end > statement.end) return false;
        if (op.start !== op.end) return true;
        const owner = ast.body.find(n => n.type === 'ClassDeclaration'
          && (op.text === ';' ? n.end === op.start : n.start === op.start));
        return !owner || owner === node;
      });
      const text = renderRange(model.body, statement.start, statement.end, statementOps);
      const declaration = declarationRecord(node, model.body);
      const record = { id, file: container.relPath, index: statement.index,
        originalRange: [statement.line, statement.endLine], declaration, shorthands: [], propertyCounts: {}, exportSeams: [], exportModuleCount: 0 };
      // Locate expanded shorthand properties by their generated token span, never body snapshots.
      const generatedAst = parse(text);
      const shorthandOps = statementOps.filter(op => statement.start <= op.start && op.end <= statement.end
        && /^[A-Za-z_$][\w$]*: (?:S\.|P\.)/.test(op.text));
      let delta = 0;
      const positions = new Set(), seamPositions = new Map();
      for (const op of statementOps) {
        if (shorthandOps.includes(op)) positions.add(op.start - statement.start + delta);
        const before = model.body.slice(op.start, op.end);
        if (before === 'exports' && /(?:^|: )S\.__module\.exports$/.test(op.text)) {
          seamPositions.set(op.start - statement.start + delta + op.text.indexOf('S.__module'), before);
        }
        delta += op.text.length - (op.end - op.start);
      }
      visitPaths(generatedAst, (child, at) => {
        if (child.type === 'MemberExpression' && !child.computed && child.property.name === 'exports'
          && child.object.type === 'MemberExpression' && !child.object.computed && child.object.property.name === '__module'
          && child.object.object.type === 'Identifier' && child.object.object.name === 'S') {
          const ordinal = record.exportModuleCount++;
          if (seamPositions.has(child.start)) record.exportSeams.push(ordinal);
        }
        if (child.type !== 'Property' || child.computed || child.method || child.key.type !== 'Identifier') return;
        const name = child.key.name;
        const valueText = text.slice(child.value.start, child.value.end);
        if (!(valueText === `S.${name}` || (name === 'exports' && valueText === 'S.__module.exports' && seamPositions.has(child.value.start)) || new RegExp(`^P\\.[A-Za-z_$][\\w$]*\\.${name}$`).test(valueText))) return;
        const ordinal = record.propertyCounts[name] || 0;
        record.propertyCounts[name] = ordinal + 1;
        if (positions.has(child.start)) record.shorthands.push({ name, ordinal });
      });
      if (node.type === 'ReturnStatement' && node.argument) {
        record.returnHead = true; record.returnTarget = model.returnTarget;
      }
      records.push(record);
      body += `/* @split-statement ${id} */${text}/* @split-end ${id} */\n`;
    }
    if (container.kind === 'part') body += `C.parts.${container.alias} = { ${container.declaredNames.join(', ')} };\n`;
    files.set(container.relPath, frame(name, body, model.strict, model.dualMode));
  }
  const last = model.statements.at(-1);
  const tail = model.body.slice(last?.end || 0);
  // Trailing body trivia is maintained physically, including comments, once in the final init.
  const tailFile = legacy.inits.at(-1)?.relPath || legacy.parts.at(-1)?.relPath || coreRel;
  files.set(tailFile, `${files.get(tailFile)}/* @split-body-tail-begin */${tail}/* @split-body-tail-end */\n`);
  const browserFiles = [...files.keys()];
  const logicalRecord = { version: 1, owner: plan.entry, planSha256, sourceSha256: sha256(source), planContentSha256: sha256(JSON.stringify(plan)),
    envelope: { opening: envelope.opening, closing: envelope.closing }, coreFile: coreRel, tailFile,
    statements: records.sort((a, b) => a.index - b.index),
    strict: model.strict, coreSkeletonSha256: sha256(core.slice(0, core.indexOf('/* @split-preamble-begin */') + '/* @split-preamble-begin */'.length)
      + core.slice(core.indexOf('/* @split-preamble-end */'), core.indexOf('/* @split-trailer-begin */') + '/* @split-trailer-begin */'.length)
      + core.slice(core.indexOf('/* @split-trailer-end */'))) };
  return { files, browserFiles, logicalRecord, rewrites: legacy, coreRel, name };
}

function markedRegion(text, begin, end, label) {
  const a = text.indexOf(begin), b = text.indexOf(end);
  if (a < 0 || b < a || text.indexOf(begin, a + begin.length) >= 0 || text.indexOf(end, b + end.length) >= 0) fail(`missing/ambiguous ${label}`);
  return text.slice(a + begin.length, b);
}

function reconstructBrowser({ plan, manifest, record, read }) {
  if (record.version !== 1 || record.owner !== plan.entry || record.planSha256 !== manifest.planSha256
    || record.sourceSha256 !== plan.sourceSha256 || record.planContentSha256 !== sha256(JSON.stringify(plan))) fail('stale logical record identity');
  const files = new Map(manifest.browserFiles.map(file => {
    const text = read(file); if (typeof text !== 'string') fail(`missing member ${file}`); return [file, text];
  }));
  const ids = new Set(), chunks = new Map();
  for (const statement of record.statements) {
    if (ids.has(statement.id) || !files.has(statement.file)) fail('duplicate/unowned statement provenance');
    ids.add(statement.id);
    const current = markedRegion(files.get(statement.file), `/* @split-statement ${statement.id} */`, `/* @split-end ${statement.id} */`, statement.id);
    chunks.set(statement.id, inverseStatement(current, statement, plan));
  }
  for (const [file, text] of files) {
    if (file === record.coreFile) continue;
    const expected = record.statements.filter(s => s.file === file);
    const part = plan.parts.find(row => file === `${plan.layout.dir}/parts/${row.id}.js`);
    const footer = part ? `C.parts.${part.alias} = { ${part.names.join(', ')} };\n` : '';
    const marker = '__SPLIT_BODY__';
    const template = frame(manifest.name, marker, record.strict, manifest.dualMode === true);
    const prefix = template.slice(0, template.indexOf(marker));
    const suffix = template.slice(template.indexOf(marker) + marker.length);
    let wrapper = text;
    if (file === record.tailFile) {
      const tailStart = wrapper.indexOf('/* @split-body-tail-begin */');
      if (tailStart < 0) fail(`missing body tail ${file}`);
      wrapper = wrapper.slice(0, tailStart);
    }
    if (!wrapper.startsWith(prefix) || !wrapper.endsWith(suffix)) fail(`stale generated framing ${file}`);
    let body = wrapper.slice(prefix.length, wrapper.length - suffix.length);
    if (footer) {
      if (!body.endsWith(footer)) fail(`stale part exports ${file}`);
      body = body.slice(0, -footer.length);
    }
    const marked = [...body.matchAll(/\/\* @split-statement (s\d+) \*\//g)];
    if (marked.length !== expected.length || marked.some((match, i) => match[1] !== expected[i].id)) fail(`ambiguous statement alignment ${file}`);
    let cursor = 0;
    const extraRecord = { id: `${file}:inserted`, shorthands: [], propertyCounts: {}, exportSeams: [], exportModuleCount: 0 };
    for (const [i, match] of marked.entries()) {
      const gap = body.slice(cursor, match.index).replace(/^\n/, '');
      if (gap) chunks.set(match[1], inverseStatement(gap, extraRecord, plan) + chunks.get(match[1]));
      const endMarker = `/* @split-end ${match[1]} */`;
      const end = body.indexOf(endMarker, match.index + match[0].length);
      if (end < 0) fail(`missing statement end ${match[1]}`);
      cursor = end + endMarker.length;
    }
    const extra = body.slice(cursor).replace(/^\n/, '');
    if (extra) {
      if (!expected.length) fail(`unanchored maintained insertion ${file}`);
      const last = expected.at(-1).id;
      chunks.set(last, chunks.get(last) + inverseStatement(extra, extraRecord, plan));
    }
  }
  const core = files.get(record.coreFile), tail = files.get(record.tailFile);
  if (!core || !tail) fail('missing envelope owner');
  const preamble = markedRegion(core, '/* @split-preamble-begin */', '/* @split-preamble-end */', 'preamble');
  const trailer = markedRegion(core, '/* @split-trailer-begin */', '/* @split-trailer-end */', 'trailer');
  const skeleton = core.slice(0, core.indexOf('/* @split-preamble-begin */') + '/* @split-preamble-begin */'.length)
    + core.slice(core.indexOf('/* @split-preamble-end */'), core.indexOf('/* @split-trailer-begin */') + '/* @split-trailer-begin */'.length)
    + core.slice(core.indexOf('/* @split-trailer-end */'));
  if (sha256(skeleton) !== record.coreSkeletonSha256) fail('stale generated core framing');
  return markedRegion(core, '/* @split-preamble-begin */', '/* @split-preamble-end */', 'preamble')
    + record.envelope.opening + record.statements.map(row => chunks.get(row.id)).join('')
    + markedRegion(tail, '/* @split-body-tail-begin */', '/* @split-body-tail-end */', 'body tail')
    + record.envelope.closing
    + markedRegion(core, '/* @split-trailer-begin */', '/* @split-trailer-end */', 'trailer');
}

module.exports = { buildBrowserCode, reconstructBrowser, inverseStatement, visitPaths, functionsIn,
  bodyHash, parse, statementId, markedRegion, frame };
