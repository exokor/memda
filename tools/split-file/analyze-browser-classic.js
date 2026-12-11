'use strict';

// Classic members are storage boundaries only. No declaration or initializer moves.
const acorn = require('acorn');
const { TextDecoder } = require('node:util');
const { sha256, safePath } = require('./browser-common');
const { splitRefusal } = require('./rewrite-ops');
const fail = (code, detail) => { throw splitRefusal(code, detail); };
const PARSE = { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: false };

function classicText(input, label = 'source') {
  if (typeof input !== 'string' && !Buffer.isBuffer(input)) fail('BC-SOURCE', `${label}: expected text or Buffer`);
  let text;
  try {
    text = Buffer.isBuffer(input) ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input) : input;
  } catch (error) { fail('BC-UTF8', `${label}: ${error.message}`); }
  if (Buffer.from(text, 'utf8').toString('utf8') !== text) fail('BC-UTF8', `${label}: unpaired surrogate`);
  return text;
}

function classicEntryUrl(entry) {
  safePath(entry);
  const match = /(?:^|\/)public(\/.*\.js)$/.exec(entry);
  if (!match || /[\s?#%]/.test(entry) || !/^[A-Za-z0-9_./-]+$/.test(entry)) fail('BC-PATH', `invalid public classic entry ${entry}`);
  return match[1];
}

function parseClassicScript(source) {
  try { return acorn.parse(source, PARSE); }
  catch (error) { fail('BC-SYNTAX', error.message); }
}

function bindingNames(pattern, names = []) {
  if (!pattern) return names;
  if (pattern.type === 'Identifier') names.push(pattern.name);
  else if (pattern.type === 'RestElement') bindingNames(pattern.argument, names);
  else if (pattern.type === 'AssignmentPattern') bindingNames(pattern.left, names);
  else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(item => bindingNames(item, names));
  else if (pattern.type === 'ObjectPattern') pattern.properties.forEach(item => bindingNames(item.value || item.argument, names));
  return names;
}

function classicBindings(ast) {
  const bindings = new Map();
  const add = (name, kind, node) => {
    if (!bindings.has(name)) bindings.set(name, { name, kind, start: node.start, end: node.end, line: node.loc.start.line });
  };
  const walk = (node, top = false) => {
    if (!node || typeof node.type !== 'string') return;
    if (/Function/.test(node.type)) {
      if (top && node.type === 'FunctionDeclaration') add(node.id.name, 'function', node);
      return;
    }
    if (/^Class/.test(node.type)) {
      if (top && node.type === 'ClassDeclaration') add(node.id.name, 'class', node);
      return;
    }
    if (node.type === 'VariableDeclaration' && (top || node.kind === 'var')) {
      for (const declaration of node.declarations) for (const name of bindingNames(declaration.id)) add(name, node.kind, declaration);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => walk(child));
      else if (value && typeof value.type === 'string') walk(value);
    }
  };
  ast.body.forEach(node => walk(node, true));
  return bindings;
}

function byteAt(source, offset) {
  return Buffer.byteLength(source.slice(0, offset), 'utf8');
}

function analyzeClassic(input, { entry } = {}) {
  classicEntryUrl(entry);
  const source = classicText(input);
  if (source.startsWith('// @split-classic-entry') || source.startsWith('// @split-classic-member')) {
    fail('BC-SOURCE', `${entry}: reserved leading classic metadata is not an authored source program`);
  }
  const comments = [];
  let ast;
  try { ast = acorn.parse(source, { ...PARSE, onComment: comments }); }
  catch (error) { fail('BC-SYNTAX', `${entry}: ${error.message}`); }
  const statements = ast.body.map((node, index) => ({
    id: `s${String(index + 1).padStart(4, '0')}`, type: node.type,
    start: node.start, end: node.end,
    byteRange: [byteAt(source, node.start), byteAt(source, node.end)],
    lines: [node.loc.start.line, node.loc.end.line],
  }));
  return { kind: 'browser-classic', entry, source, originalSource: source, ast,
    statements, bindings: classicBindings(ast), comments, sourceSha256: sha256(source) };
}

function safeCuts(model) {
  const { source, ast, comments } = model;
  const cuts = [0], directiveSafety = new Map();
  const breaks = /\r\n|[\n\r\u2028\u2029]/g;
  let match, statementIndex = 0, commentIndex = 0;
  while ((match = breaks.exec(source))) {
    const at = match.index + match[0].length;
    while (statementIndex < ast.body.length && ast.body[statementIndex].end <= at) statementIndex += 1;
    while (commentIndex < comments.length && comments[commentIndex].end <= at) commentIndex += 1;
    const right = ast.body[statementIndex], comment = comments[commentIndex];
    if (right && right.start < at && at < right.end) continue;
    if (comment && comment.start < at && at < comment.end) continue;
    // A formerly ordinary string expression can become a directive at a new
    // physical start. Reject that cut if its new strict context is invalid.
    if (right?.type === 'ExpressionStatement' && typeof right.expression.value === 'string') {
      if (!directiveSafety.has(right.start)) directiveSafety.set(right.start, parses(source.slice(at)));
      if (!directiveSafety.get(right.start)) continue;
    }
    cuts.push(at);
  }
  if (cuts.at(-1) !== source.length) cuts.push(source.length);
  return cuts;
}

function parses(source) {
  try { acorn.parse(source, PARSE); return true; }
  catch (/* expected: a boundary is admitted only when its payload is a complete Script */ error) { return false; }
}

function lineFeedsAtCuts(source, cuts) {
  let offset = 0, feeds = 0;
  return cuts.map(end => {
    for (; offset < end; offset += 1) if (source.charCodeAt(offset) === 10) feeds += 1;
    return feeds;
  });
}

function pickChunk(source, cuts, feeds, startIndex, target, cap) {
  const start = cuts[startIndex];
  let preferred = startIndex, last = startIndex;
  for (let endIndex = startIndex + 1; endIndex < cuts.length; endIndex += 1) {
    // Exact countLines(payload) + two generated header lines, indexed once.
    const finalLine = source.charCodeAt(cuts[endIndex] - 1) === 10 ? 0 : 1;
    const lines = feeds[endIndex] - feeds[startIndex] + finalLine + 2;
    if (lines > cap) break;
    last = endIndex;
    if (lines <= target) preferred = endIndex;
  }
  // This is the same maximum valid candidate as an ascending exhaustive scan.
  // Usually only the chosen member is parsed. Invalid candidates still fall
  // back in exact preference order; safe cuts alone never grant admission.
  for (let endIndex = preferred; endIndex > startIndex; endIndex -= 1) {
    if (parses(source.slice(start, cuts[endIndex]))) return endIndex;
  }
  for (let endIndex = preferred + 1; endIndex <= last; endIndex += 1) {
    if (parses(source.slice(start, cuts[endIndex]))) return endIndex;
  }
  fail('BC-CAP', `no complete contiguous Script fits cap ${cap} at offset ${start}`);
}

function classicBudget(target, cap) {
  if (!Number.isSafeInteger(target) || !Number.isSafeInteger(cap) || target < 3 || target > cap || cap > 1200) {
    fail('BC-CAP', 'target/cap must be integers with 3 <= target <= cap <= 1200');
  }
}

function planFreshClassic(fresh, { entry, target, cap }) {
  const cuts = safeCuts(fresh), feeds = lineFeedsAtCuts(fresh.source, cuts), chunks = [];
  for (let at = 0; at + 1 < cuts.length;) {
    const next = pickChunk(fresh.source, cuts, feeds, at, target, cap);
    const start = cuts[at], end = cuts[next], id = String(chunks.length + 1).padStart(2, '0');
    chunks.push({ id, file: `${entry.slice(0, -3)}/parts/${id}.js`, start, end,
      byteRange: [byteAt(fresh.source, start), byteAt(fresh.source, end)],
      statementIds: fresh.statements.filter(row => start <= row.start && row.end <= end).map(row => row.id) });
    at = next;
  }
  if (!chunks.length) {
    chunks.push({ id: '01', file: `${entry.slice(0, -3)}/parts/01.js`, start: 0, end: 0,
      byteRange: [0, 0], statementIds: [] });
  }
  return { version: 3, kind: 'browser-classic', entry, sourceSha256: fresh.sourceSha256, target, cap,
    layout: { dir: entry.slice(0, -3), parts: 'parts' }, statements: fresh.statements, chunks };
}

function planClassic(model, { entry = model?.entry, target = 1000, cap = 1200 } = {}) {
  classicEntryUrl(entry);
  classicBudget(target, cap);
  if (!model || typeof model.source !== 'string' || model.entry !== entry
    || model.source !== model.originalSource || model.sourceSha256 !== sha256(model.source)) {
    fail('BC-SOURCE', 'stale classic model');
  }
  // Re-analyze rather than trusting caller-mutated statement/AST coordinates.
  return planFreshClassic(analyzeClassic(model.source, { entry }), { entry, target, cap });
}

function sameClassicValue(left, right) {
  const stable = value => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
    return value;
  };
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

function assertClassicPlan(source, plan, model) {
  const text = classicText(source);
  if (!plan || plan.version !== 3 || plan.kind !== 'browser-classic' || sha256(text) !== plan.sourceSha256) fail('BC-SOURCE', 'source/plan digest mismatch');
  const fresh = analyzeClassic(text, { entry: plan.entry });
  if (model && (model.source !== text || model.originalSource !== text || model.entry !== plan.entry
    || !sameClassicValue(model.statements, fresh.statements))) fail('BC-SOURCE', 'source/model mismatch');
  classicBudget(plan.target, plan.cap);
  const expected = planFreshClassic(fresh, { entry: plan.entry, target: plan.target, cap: plan.cap });
  if (!sameClassicValue(plan, expected)) fail('BC-PLAN', 'noncanonical or stale classic plan');
  return fresh;
}

module.exports = { analyzeClassic, planClassic, classicText, classicEntryUrl, parseClassicScript,
  assertClassicPlan, sameClassicValue };
