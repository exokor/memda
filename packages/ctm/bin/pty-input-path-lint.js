#!/usr/bin/env node
'use strict';

// Input ownership gate. Worker/approval literal writes remain forbidden; server
// observation calls and the observation leaf's concrete writes are parsed and
// scoped to their named owners. Parse literal 'pty-written' properties as code:
// masking their string values first would silently erase every real stamp.
// These are concrete source checks, not proof about arbitrary aliases or runtime
// authority. Unknown syntax/ownership fails closed; no baseline exemption.

const fs = require('node:fs');
const { readLintSource } = require('../../../tools/lib/a4-virtual');
const path = require('node:path');
const { parse } = require('acorn');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
// server.js is an 82-line split entry LOADER after the split, so reading it by path
// would see no owners at all. readSplitSource() returns the split source (server/state.js +
// server/parts/* + server/init/*, in load order) for a loader and the file's own text otherwise.
const { isSplitLoader, splitSourceFiles, readSplitSource } = require('../lib/split-logical-source');

const ROOT = path.resolve(__dirname, '..');
const WRITE_CALL_RE = /\.ptyProcess\.write\s*\(/g;

function lineNumber(source, index) {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < source.length; cursor += 1) {
    if (source.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function findAll(masked, re) {
  const out = [];
  let match;
  re.lastIndex = 0;
  while ((match = re.exec(masked))) out.push(match.index);
  return out;
}

function violation(file, source, index, message) {
  return { file: path.relative(ROOT, file), line: lineNumber(source, index), message };
}

function parseCode(file, source, violations) {
  try {
    // These inputs are CommonJS; top-level return is valid in Node's wrapper.
    return parse(source, { ecmaVersion: 'latest', sourceType: 'script',
      allowHashBang: true, allowReturnOutsideFunction: true });
  } catch (error) {
    violations.push({ file: path.relative(ROOT, file), line: error.loc?.line || 0,
      message: 'cannot parse JavaScript input; ownership is unverified' });
    return null;
  }
}

function walkAst(ast, visit) {
  const pending = [ast];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node.type !== 'string') continue;
    visit(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) pending.push(child);
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        pending.push(value);
      }
    }
  }
}

function ownerBody(ast, name, file, violations) {
  const owners = ast.body.filter(node => node.type === 'FunctionDeclaration' && node.id?.name === name);
  if (owners.length === 1) return owners[0].body;
  violations.push({ file: path.relative(ROOT, file), line: 0,
    message: 'expected exactly one top-level ' + name + ' owner; found ' + owners.length });
  return null;
}

// Static property names only; computed identifiers are not literal names.
function staticKey(node) {
  const key = node.key || node.property;
  if (!key) return null;
  if (!node.computed && key.type === 'Identifier') return key.name;
  return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
}

function inside(node, range) {
  return !!range && node.start >= range.start && node.end <= range.end;
}

// The observation call's name, in either spelling the tree can carry: the pre-split destructured
// local (`_observePtyWrite(...)`) or the state-object member the split rewrote it to
// (`S._observePtyWrite(...)`, wired in server/init/01.js). Any other call has no such name.
function observeCallName(callee) {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

function checkWorker(file) {
  const source = readLintSource(file);
  const masked = maskNonCode(source);
  return findAll(masked, WRITE_CALL_RE).map(index => violation(file, source, index,
    'ptyProcess.write( for input is forbidden here -- route through createPtyInputWriter (lib/pty-input-writer.js)'));
}

// The server entry as parseable units. An unsplit entry, or any other (a4-virtual) entry, is one
// unit read through readLintSource. A split entry (the loader) is one unit PER EMITTED FILE,
// because its split source is not one parseable program: every part redeclares its
// `const X = require('...')` prologue and the plan's pure consts, and a repeated `const` is a
// SyntaxError. "Top-level owner" therefore means top level of a PART file, which is exactly where
// the split put these declarations -- the owner bodies live whole and verbatim inside one part.
function serverUnits(file) {
  const source = fs.readFileSync(file, 'utf8');
  if (!isSplitLoader(source)) return [{ source: readLintSource(file), ast: null }];
  return splitSourceFiles(file).map((part) => ({ source: readSplitSource(part), ast: null }));
}

// Exactly one top-level declaration of `name` across the units. Returns its body node together with
// the unit it came from: node offsets are only comparable inside one unit's own text.
function collectOwner(units, name, file, violations) {
  const owners = [];
  for (const unit of units) {
    for (const node of unit.ast.body) {
      if (node.type === 'FunctionDeclaration' && node.id?.name === name) owners.push({ node: node.body, unit });
    }
  }
  if (owners.length !== 1) {
    violations.push({ file: path.relative(ROOT, file), line: 0,
      message: 'expected exactly one top-level ' + name + ' owner; found ' + owners.length });
    return null;
  }
  return owners[0];
}

// A node (from `unit`) lies inside an owner body only when they came from the same unit's text.
function insideOwner(node, unit, owner) {
  return !!owner && owner.unit === unit && inside(node, owner.node);
}

function checkServer(file) {
  const units = serverUnits(file);
  const violations = [];
  for (const unit of units) unit.ast = parseCode(file, unit.source, violations);
  const parsed = units.filter((unit) => unit.ast);
  const funnel = collectOwner(parsed, '_writeLifecyclePty', file, violations);
  const ack = collectOwner(parsed, '_onHostInputAck', file, violations);
  const observers = [];
  for (const unit of parsed) {
    walkAst(unit.ast, node => {
      if (node.type === 'CallExpression') {
        const callee = node.callee;
        if (observeCallName(callee) === '_observePtyWrite') observers.push({ node, unit });
        if (callee.type === 'MemberExpression'
            && ['write', 'writeObserved'].includes(staticKey(callee))
            && callee.object.type === 'MemberExpression' && staticKey(callee.object) === 'ptyProcess') {
          violations.push(violation(file, unit.source, node.start,
            'direct ptyProcess writes are forbidden in server.js -- use _observePtyWrite inside _writeLifecyclePty'));
        }
      }
      if (node.type === 'Property' && staticKey(node) === 'stage'
          && node.value.type === 'Literal' && node.value.value === 'pty-written'
          && !insideOwner(node, unit, ack)) {
        violations.push(violation(file, unit.source, node.start,
          "the 'pty-written' typing-interaction stage may only be stamped inside _onHostInputAck"));
      }
    });
  }
  if (observers.length !== 1) {
    violations.push({ file: path.relative(ROOT, file), line: 0,
      message: 'server.js must contain exactly one _observePtyWrite call; found ' + observers.length });
  }
  for (const { node, unit } of observers) {
    if (!insideOwner(node, unit, funnel)) violations.push(violation(file, unit.source, node.start,
      '_observePtyWrite must live inside _writeLifecyclePty'));
  }
  return violations;
}

function checkObservationLeaf(file) {
  const source = readLintSource(file);
  const violations = [];
  const ast = parseCode(file, source, violations);
  if (!ast) return violations;
  const owner = ownerBody(ast, 'observePtyWrite', file, violations);
  const calls = { write: [], writeObserved: [] };
  walkAst(ast, node => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression'
        || node.callee.object.type !== 'Identifier' || node.callee.object.name !== 'pty') return;
    const key = staticKey(node.callee);
    if (Object.hasOwn(calls, key)) calls[key].push(node);
  });
  for (const [name, nodes] of Object.entries(calls)) {
    if (nodes.length !== 1) violations.push({ file: path.relative(ROOT, file), line: 0,
      message: 'observation leaf must contain exactly one pty.' + name + ' call; found ' + nodes.length });
    for (const node of nodes) {
      if (!inside(node, owner)) violations.push(violation(file, source, node.start,
        'pty.' + name + ' must live inside observePtyWrite'));
    }
  }
  return violations;
}

function main() {
  const violations = [];
  violations.push(...checkWorker(path.join(ROOT, 'workers', 'session-host-pool-process.js')));
  violations.push(...checkWorker(path.join(ROOT, 'workers', 'session-host-process.js')));
  violations.push(...checkWorker(path.join(ROOT, 'approval-agent.js')));
  violations.push(...checkWorker(path.join(ROOT, 'lib', 'approval-write-executor.js')));
  violations.push(...checkServer(path.join(ROOT, 'server.js')));
  violations.push(...checkObservationLeaf(path.join(ROOT, 'lib', 'hosted-input-dispatch.js')));
  if (violations.length) {
    console.error('[pty-input-path-lint] violations found:');
    for (const item of violations) console.error('  ' + item.file + ':' + item.line + ' ' + item.message);
    process.exitCode = 1;
    return;
  }
  console.log('[pty-input-path-lint] ok');
}

main();
