#!/usr/bin/env node
'use strict';

// Landing state transitions must record why they happened. Source-only lint command;
// never load or execute the inspected landing modules. Tests import this implementation.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const { manifestFor, readLogicalSource, repoRoot } = require('../../../tools/logical-source');

// The project root, derived from this production lint command.
const ROOT = path.join(__dirname, '..');
// The holder writes through `lib/landing/*` AND the CLI, so the guard reads both. `require.resolve`
// rather than a `path.join(..., 'bin', ...)`: the CLI's directory is derived from this file's own
// location, never spelled as a layout segment (`../../tools/layout-literal-lint.js` fails a test that
// spells it).
const LAND_JS = require.resolve('./land.js');

const WRITERS = new Set(['updateJob', 'writeJob']);
const RECORDERS = new Set([
  'appendTransition',
  'appendMetric',
  'holdJob',
  'holdJobLocked',
  'releaseHold',
  'releaseHoldLocked',
]);

const FUNCTION_TYPES = new Set([
  'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
]);

// Files the rule is about: the queue's landing writers, plus the CLI. Sorted for a stable report.
function sourceFiles() {
  const dir = path.join(ROOT, 'lib', 'landing');
  const landing = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).sort()
    .map((name) => path.join(dir, name));
  return [...landing, LAND_JS];
}

function calleeName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') return node.property.name;
  return null;
}

function propertyName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return String(node.value);
  return null;
}

// An object literal with a `state` property is a state write. `{...job, state: 'queued'}` and
// `{state: 'blocked', reason: 'conflict'}` both count; `{conflictPreview: next}` does not.
function hasStateProperty(objectExpr) {
  return objectExpr.properties.some((property) => {
    if (property.type !== 'Property' || property.computed) return false;
    return propertyName(property.key) === 'state';
  });
}

function frameName(node, parent) {
  if (node.id && node.id.name) return node.id.name;
  if (parent) {
    if (parent.type === 'VariableDeclarator' && parent.id && parent.id.name) return parent.id.name;
    if (parent.type === 'Property' && parent.key) return propertyName(parent.key) || '(anonymous)';
    if (parent.type === 'MethodDefinition' && parent.key) return propertyName(parent.key) || '(anonymous)';
    if (parent.type === 'AssignmentExpression' && parent.left) return propertyName(parent.left) || '(anonymous)';
    if (parent.type === 'CallExpression') return '(callback)';
    if (parent.type === 'ReturnStatement') return '(returned)';
  }
  return '(anonymous)';
}

// One pass over the AST, keeping a stack of enclosing functions. Each frame is a MUTABLE object, so a
// recorder call that appears AFTER the write it justifies (the common shape: write, then
// `appendTransition`) still marks the frame the site reads at the end. It also carries `stateKeys` —
// the local bindings and member targets this function built a `state`-carrying object into — so the
// two-step shape (`const next = {...job, state}; writeJob(root, next)`) is a site too, not just the
// inline one.
function analyseSource(file, source) {
  const textOf = (node) => source.slice(node.start, node.end).replace(/\s+/g, ' ');
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  const sites = [];
  const stack = [];

  function visit(node, parent) {
    if (!node || typeof node.type !== 'string') return;
    let pushed = false;
    if (FUNCTION_TYPES.has(node.type)) {
      stack.push({
        name: frameName(node, parent), line: node.loc.start.line, justified: false, stateKeys: new Set(),
      });
      pushed = true;
    }
    if (stack.length) {
      const frame = stack[stack.length - 1];
      if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier'
        && node.init && node.init.type === 'ObjectExpression' && hasStateProperty(node.init)) {
        frame.stateKeys.add(node.id.name);
      }
      // `jobsById[id] = { ...job, state: 'queued' }` — the shape `takeNextBatch` requeues with.
      if (node.type === 'AssignmentExpression' && node.right && node.right.type === 'ObjectExpression'
        && hasStateProperty(node.right)) {
        frame.stateKeys.add(textOf(node.left));
      }
    }
    if (node.type === 'CallExpression') {
      const name = calleeName(node.callee);
      if (name && RECORDERS.has(name) && stack.length) stack[stack.length - 1].justified = true;
      if (name && WRITERS.has(name)) {
        const carriesState = node.arguments.some((argument) => {
          if (!argument) return false;
          if (argument.type === 'ObjectExpression') return hasStateProperty(argument);
          if (argument.type === 'Identifier' || argument.type === 'MemberExpression') {
            const key = textOf(argument);
            return stack.some((frame) => frame.stateKeys.has(key));
          }
          return false;
        });
        if (carriesState) {
          sites.push({
            file,
            line: node.loc.start.line,
            writer: name,
            frame: stack.length ? stack[stack.length - 1] : null,
          });
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === 'string') visit(child, node);
      } else if (value && typeof value.type === 'string') visit(value, node);
    }
    if (pushed) stack.pop();
  }

  visit(ast, null);
  return sites.map((site) => ({
    key: `${path.relative(ROOT, site.file).split(path.sep).join('/')}#${site.frame ? site.frame.name : '(top level)'}`,
    file: path.relative(ROOT, site.file).split(path.sep).join('/'),
    line: site.line,
    writer: site.writer,
    // A write at module top level has no function to record in — it is a site with nothing to justify
    // it, so it is reported like any other unjustified one.
    justified: Boolean(site.frame && site.frame.justified),
  }));
}

// Every site, justified or not. The CLI and its unit tests execute this same scanner.
function collectSites() {
  const sites = [];
  const root = repoRoot();
  for (const file of sourceFiles()) {
    const entry = path.relative(root, file).split(path.sep).join('/');
    const source = manifestFor(entry, { root })
      ? readLogicalSource(entry, { root }) : fs.readFileSync(file, 'utf8');
    sites.push(...analyseSource(file, source));
  }
  return sites;
}

const ALLOWED_LEGACY = [];

function lintProject() {
  const sites = collectSites();
  const failures = [];
  if (sites.length < 8) failures.push(
    `expected the known writers to be visible, found ${sites.length}: ${JSON.stringify(sites)}`,
  );
  for (const file of ['lib/landing/queue-holds.js', 'lib/landing/queue-batches.js', 'lib/landing/queue.js', 'lib/landing/batch-runner.js']) {
    if (!sites.some(site => site.file === file)) failures.push(`no site found in ${file}: ${JSON.stringify(sites)}`);
  }
  const allowed = new Set(ALLOWED_LEGACY.map(entry => entry.key));
  for (const site of sites.filter(site => !site.justified && !allowed.has(site.key))) {
    failures.push(`${site.file}:${site.line} ${site.writer}(...) in ${site.key.split('#')[1]} — no appendTransition/holdJob/releaseHold/appendMetric`);
  }
  const live = new Set(sites.map(site => site.key));
  for (const entry of ALLOWED_LEGACY.filter(entry => !live.has(entry.key))) failures.push(`ALLOWED_LEGACY entry no longer matches a site: ${entry.key} (${entry.why})`);
  return { ok: failures.length === 0, sites, failures };
}

function main() {
  try {
    const result = lintProject();
    for (const failure of result.failures) console.error(`[landing-transition] ${failure}`);
    if (result.ok) console.log(`[landing-transition] ${result.sites.length} state-writing sites justified; no stale exceptions`);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`[landing-transition] ${error.message}`);
    return 1;
  }
}

module.exports = { sourceFiles, analyseSource, collectSites, ALLOWED_LEGACY, lintProject, main };
if (require.main === module) process.exitCode = main();
