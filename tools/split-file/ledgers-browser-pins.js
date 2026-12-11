'use strict';

const path = require('node:path');
const { maskNonCode } = require('../lib/lint-mask');
const acorn = require('acorn');
const { isLogicalReadCallee } = require('../test-impact-graph-logical');
const { readBrowserFile } = require('./browser-common');
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Page order pins still name the logical owner's old URL. Bind that exact URL token to
// the first physical script, then require every original positive/negative assertion to
// hold against the actual composed page before publishing the rewritten pin.
function relocateBrowserCompanionPins(context, document, projectDir) {
  const { manifest, entry } = context;
  if (manifest?.version !== 2 || manifest.kind !== 'browser-iife') return 0;
  const first = manifest.browserFiles?.[0];
  if (!first || !Array.isArray(document?.pins)) return 0;
  const oldToken = escape(path.posix.basename(entry));
  const newToken = escape(path.posix.relative(path.posix.dirname(entry), first));
  let changed = 0;
  for (const row of manifest.companions || []) {
    if (row.role !== 'html') continue;
    const target = path.posix.relative(projectDir, row.file);
    for (const pin of document.pins) {
      if (pin.target !== target) continue;
      const must = (pin.must || []).map(pattern => pattern.replaceAll(oldToken, newToken));
      const mustNot = (pin.mustNot || []).map(pattern => pattern.replaceAll(oldToken, newToken));
      if (JSON.stringify(must) === JSON.stringify(pin.must || [])
        && JSON.stringify(mustNot) === JSON.stringify(pin.mustNot || [])) continue;
      const text = context.emitted(row.file);
      const haystack = pin.raw ? text : maskNonCode(text);
      const flags = pin.flags === undefined ? 'm' : pin.flags;
      if (!must.every(pattern => new RegExp(pattern, flags).test(haystack))
        || mustNot.some(pattern => new RegExp(pattern, flags).test(haystack))) {
        context.failures.push({ path: row.file, verdict: `L-1 browser order pin ${pin.id} does not hold after canonical tag replacement` });
        continue;
      }
      if (pin.must) pin.must = must;
      if (pin.mustNot) pin.mustNot = mustNot;
      changed += 1;
    }
  }
  return changed;
}

function hasBoundLogicalRead(text, entry, rel) {
  let ast;
  try { ast = acorn.parse(text, { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true }); }
  catch { return false; /* opaque readers keep the explicit directory declaration */ }
  const calls = [], bindings = { path: 0, __dirname: 0, require: 0 };
  const globals = new Set(ast.body.filter(node => node.type === 'VariableDeclaration')
    .flatMap(node => node.declarations));
  let validPath = 0;
  const bind = pattern => {
    if (!pattern || typeof pattern !== 'object') return;
    if (pattern.type === 'Identifier' && Object.hasOwn(bindings, pattern.name)) bindings[pattern.name] += 1;
    else for (const value of Object.values(pattern)) {
      if (Array.isArray(value)) value.forEach(bind);
      else if (value && typeof value === 'object') bind(value);
    }
  };
  const visit = node => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'VariableDeclarator') {
      bind(node.id);
      if (globals.has(node) && node.id.type === 'Identifier' && node.id.name === 'path'
        && node.init?.type === 'CallExpression' && !node.init.optional && node.init.arguments.length === 1
        && node.init.callee.type === 'Identifier' && node.init.callee.name === 'require'
        && ['node:path', 'path'].includes(node.init.arguments[0]?.value)) validPath += 1;
    }
    if (/Function/.test(node.type)) { bind(node.id); node.params.forEach(bind); }
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') bind(node.id);
    if (node.type === 'CatchClause') bind(node.param);
    if (node.type === 'AssignmentExpression') bind(node.left);
    if (node.type === 'UpdateExpression') bind(node.argument);
    if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') bind(node.left);
    if (node.type === 'CallExpression' && isLogicalReadCallee(node.callee)) calls.push(node.arguments[0]);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  };
  visit(ast);
  return calls.some(argument => {
    if (argument?.type === 'Literal') return argument.value === entry;
    if (!rel || bindings.path !== 1 || validPath !== 1 || bindings.__dirname !== 0 || bindings.require !== 0
      || argument?.type !== 'CallExpression' || argument.callee.type !== 'MemberExpression'
      || argument.callee.computed || argument.callee.object.name !== 'path'
      || !['join', 'resolve'].includes(argument.callee.property.name)
      || argument.arguments[0]?.type !== 'Identifier' || argument.arguments[0].name !== '__dirname') return false;
    const segments = argument.arguments.slice(1);
    if (!segments.every(node => node.type === 'Literal' && typeof node.value === 'string' && !path.posix.isAbsolute(node.value))) return false;
    return path.posix.normalize(path.posix.join(path.posix.dirname(rel), ...segments.map(node => node.value))) === entry;
  });
}

function browserHeaderHasLogicalCoverage(context, rel, text) {
  // The graph expands EVERY declared classic entry into its checked member+plan+manifest
  // cohort, including forwarded readers. A second directory token adds no coverage and
  // incorrectly makes physical storage layout part of the reader's authored declaration.
  if (context.manifest?.version === 3 && context.manifest.kind === 'browser-classic') return true;
  if (!(context.manifest?.version === 2 && context.manifest.kind === 'browser-iife')) return false;
  if (hasBoundLogicalRead(text, context.entry, rel)) return true;
  const logical = require('../logical-source');
  const owner = logical.manifestFor(rel, { root: context.writeRoot });
  if (!owner || owner.entry !== rel || !Array.isArray(owner.files)) return false;
  // A shared test entry reaches its physical readers through its owned fragment set.
  // A recognized logical read already supplies exact member+metadata edges for that entry.
  return owner.files.filter(file => file !== rel && file.endsWith('.js')).some(file =>
    hasBoundLogicalRead(readBrowserFile(context.writeRoot, file), context.entry, file));
}

module.exports = { relocateBrowserCompanionPins, browserHeaderHasLogicalCoverage };
