#!/usr/bin/env node
'use strict';

// A shard commit moves top-level function declarations VERBATIM
// into a new module behind a `configure(deps)` seam. Nobody reviews a 900-line move by eye,
// so prove it mechanically: parse the OLD source (from a git ref) and the NEW file, normalise
// both ASTs (drop positions; in the NEW tree rewrite every `<deps>.<name>` member access back
// to the bare `<name>` the seam injected), and compare them as JSON.
//
// usage: node tools/move-only-check.js --from <git-ref>:<old-file> --to <new-file> --names a,b,c
//                                  [--deps-prefix _deps.]
//
// Output, one line per name in --names order:
//   move-only: <name> OK
//   move-only: <name> DIFF at <first differing JSON path>   (e.g. declaration.body.body[0].argument.right.name)
//   move-only: <name> missing-in-old | missing-in-new
// Exit 1 when any name is DIFF or missing, 2 on a tool/usage failure, 0 when every name is OK.
//
// A `.html` old file is read as its inline `<script>` blocks (a tag with `src=` is skipped), so a
// client shard can be proven the same way as a server shard.
//
// The normaliser is
// factored out as `normalizeAst(node, { prefixes, expandShorthand })` so tools/split-file/verify.js can
// prove a mechanical split the same way, with the prefix set `{ S., <alias>. }` and the
// `{ x }` ←→ `{ x: <ns>.x }` shorthand expansion. The CLI's own output contract is unchanged:
// `main` still runs the single `<deps>.<name>` strip of `--deps-prefix` (default `_deps.`) and no
// shorthand expansion, so every existing caller and test sees exactly what it saw before.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

let acorn = null;
try {
  acorn = require('../node_modules/acorn');
} catch (_ctm) { /* expected: a checkout without the workspace dependencies installed; try the root copy */
  try { acorn = require('acorn'); } catch (_root) { acorn = null; /* expected: reported below */ }
}
if (!acorn) {
  process.stderr.write('[move-only-check] FATAL: acorn is not installed in packages/ctm/node_modules\n');
  process.exit(2);
}

const PARSE_OPTIONS = { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true };
const DROPPED_KEYS = new Set(['start', 'end', 'loc', 'range']);
// A `123n` literal is an ordinary `Literal` node whose `value` is a NATIVE bigint. Both callers compare
// normalised trees as JSON, and `JSON.stringify` refuses a bigint outright ("Do not know how to serialize
// a BigInt") -- so the primitive is mapped to a typed, deterministic, JSON-safe stand-in instead of being
// returned as-is. `$bigint` is a synthetic marker no acorn node can carry (a parser node keys on `type`),
// and the base-10 string keeps the exact value: no `Number()` (which would lose precision above
// MAX_SAFE_INTEGER), no lossy replacer, and the source AST is never mutated.
const BIGINT_MARKER = '$bigint';
const DEFAULT_DEPS_PREFIX = '_deps.';
const USAGE = 'usage: move-only-check.js --from <git-ref>:<old-file> --to <new-file> --names a,b,c [--deps-prefix _deps.]';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// Inline `<script>` bodies only; a tag carrying `src=` is an external file, not source here.
function scriptsOfHtml(source) {
  const scripts = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match = pattern.exec(source);
  while (match !== null) {
    if (!/\bsrc\s*=/i.test(match[1] || '')) scripts.push(match[2]);
    match = pattern.exec(source);
  }
  return scripts;
}

function parseSources(file, source) {
  const texts = /\.html?$/i.test(file) ? scriptsOfHtml(source) : [source];
  return texts.map((text) => acorn.parse(text, PARSE_OPTIONS));
}

// `foo.` / `foo` both name the same namespace identifier; blanks are dropped.
function prefixIdentifiers(prefixes) {
  const out = new Set();
  for (const raw of prefixes || []) {
    if (typeof raw !== 'string') continue;
    const bare = raw.endsWith('.') ? raw.slice(0, -1) : raw;
    if (bare) out.add(bare);
  }
  return out;
}

// The one traversal. Copies `value` dropping position keys, resolves `<prefix>.<prop>` to the bare
// `<prop>` Identifier (the namespace the seam/split injected), and -- with `expandShorthand` --
// rewrites the `{ x: <ns>.x }` expansion back to the shorthand `{ x }` it came from.
//
// `requireBase` (off by default) canonicalises a relative `require('./x')` specifier to the path it
// RESOLVES to, given the directory of the file being normalised. A split moves code one directory down,
// so a relative specifier inside a moved function is rebased and the two literals are deliberately
// unequal; resolving both sides makes the comparison "same module required", which is the property that
// matters and is strictly stronger than comparing the literal text.
//
// `unwrapSeam` (off by default) maps the entry-bound seam identifiers back to what they stand for
// -- `S.__require` -> `require`, `S.__module` -> `module` -- so a moved function that calls a dynamic
// `require(expr)` or assigns `module.exports` still proves as an unmodified move.
const SEAM_NAMES = new Map([
  ['__require', 'require'],
  ['__module', 'module'],
  ['__dirname', '__dirname'],
  ['__filename', '__filename'],
]);

function normalizeAst(value, options = {}) {
  return normalizeNode(value, {
    prefixes: prefixIdentifiers(options.prefixes),
    expandShorthand: options.expandShorthand === true,
    requireBase: typeof options.requireBase === 'string' ? options.requireBase : null,
    unwrapSeam: options.unwrapSeam === true,
  });
}

function resolvedSpecifier(base, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return specifier;
  return path.posix.normalize(path.posix.join(base || '.', specifier));
}

function normalizeNode(value, context) {
  if (typeof value === 'bigint') return { [BIGINT_MARKER]: value.toString(10) };
  if (Array.isArray(value)) return value.map((child) => normalizeNode(child, context));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value)) {
    if (DROPPED_KEYS.has(key)) continue;
    out[key] = normalizeNode(value[key], context);
  }
  if (out.type === 'MemberExpression' && out.computed !== true
      && out.object?.type === 'Identifier' && context.prefixes.has(out.object.name)
      && out.property?.type === 'Identifier') {
    const property = out.property;
    const seam = context.unwrapSeam ? SEAM_NAMES.get(property.name) : null;
    return seam && seam !== property.name ? { ...property, name: seam } : property;
  }
  if (context.expandShorthand && out.type === 'Property' && out.computed !== true && out.shorthand !== true
      && (out.kind === undefined || out.kind === 'init')
      && out.key?.type === 'Identifier' && out.value?.type === 'Identifier'
      && out.value.name === out.key.name) {
    out.shorthand = true;
  }
  // `callee` is already normalised above, so the emitted `S.__require(...)` reads as `require` here too.
  if (context.requireBase && out.type === 'CallExpression'
      && out.callee?.type === 'Identifier' && out.callee.name === 'require'
      && Array.isArray(out.arguments) && out.arguments.length === 1
      && out.arguments[0]?.type === 'Literal' && typeof out.arguments[0].value === 'string') {
    // `raw` is the literal's source echo; it is the one field that legitimately differs after a rebase,
    // so it is dropped rather than rewritten (the resolved `value` carries the whole comparison).
    const { raw: _raw, ...literal } = out.arguments[0];
    out.arguments[0] = { ...literal, value: resolvedSpecifier(context.requireBase, literal.value) };
  }
  return out;
}

// Position-free, plain-JSON copy -- the canonical shape both sides are compared in.
function normalise(value) {
  return normalizeNode(value, { prefixes: new Set(), expandShorthand: false, requireBase: null });
}

// Legacy single-identifier form, kept because it is this file's public surface (and its tests).
function stripDepsPrefix(node, identifier) {
  return normalizeNode(node, { prefixes: prefixIdentifiers([identifier]), expandShorthand: false, requireBase: null });
}

function findDeclaration(asts, name) {
  const sources = Array.isArray(asts) ? asts : [asts];
  for (const ast of sources) {
    if (!ast) continue;
    for (const statement of ast.body || []) {
      if (statement.type === 'FunctionDeclaration' && statement.id?.name === name) return statement;
      if (statement.type === 'VariableDeclaration') {
        for (const declarator of statement.declarations) {
          const init = declarator.init;
          if (declarator.id?.type === 'Identifier' && declarator.id.name === name
              && (init?.type === 'FunctionExpression' || init?.type === 'ArrowFunctionExpression')) {
            return statement;
          }
        }
      }
    }
  }
  return null;
}

// First JSON path where two normalised trees disagree (null when they are equal).
function firstDifference(left, right, trail) {
  if (left === right) return null;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return trail;
  const leftIsArray = Array.isArray(left);
  if (leftIsArray !== Array.isArray(right)) return trail;
  if (leftIsArray) {
    if (left.length !== right.length) return trail;
    for (let index = 0; index < left.length; index += 1) {
      const diff = firstDifference(left[index], right[index], `${trail}[${index}]`);
      if (diff) return diff;
    }
    return null;
  }
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(left, key) || !Object.prototype.hasOwnProperty.call(right, key)) {
      return `${trail}.${key}`;
    }
    const diff = firstDifference(left[key], right[key], `${trail}.${key}`);
    if (diff) return diff;
  }
  return null;
}

function readOldSource(ref, oldFile) {
  try {
    return execFileSync('git', ['show', `${ref}:${oldFile}`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(`git show ${ref}:${oldFile} failed: ${error.stderr?.trim() || error.message}`); // REPORT: a tool failure, not a move verdict
  }
}

function main(argv = process.argv.slice(2)) {
  const from = option(argv, '--from');
  const to = option(argv, '--to');
  const namesArg = option(argv, '--names');
  if (!from || !to || !namesArg) throw new Error(USAGE);

  const separator = from.indexOf(':');
  if (separator <= 0 || separator === from.length - 1) {
    throw new Error(`--from must be <git-ref>:<old-file>, got ${JSON.stringify(from)}\n${USAGE}`);
  }
  const ref = from.slice(0, separator);
  const oldFile = from.slice(separator + 1);

  const names = namesArg.split(',').map((name) => name.trim()).filter(Boolean);
  if (!names.length) throw new Error(`--names is empty\n${USAGE}`);

  const depsPrefix = option(argv, '--deps-prefix') ?? DEFAULT_DEPS_PREFIX;
  const depsIdentifier = depsPrefix.endsWith('.') ? depsPrefix.slice(0, -1) : depsPrefix;

  let newSource;
  try {
    newSource = fs.readFileSync(to, 'utf8');
  } catch (error) {
    throw new Error(`cannot read --to ${to}: ${error.message}`); // REPORT: a tool failure, not a move verdict
  }

  const oldAsts = parseSources(oldFile, readOldSource(ref, oldFile));
  const newAsts = parseSources(to, newSource);

  let failed = false;
  for (const name of names) {
    const oldNode = findDeclaration(oldAsts, name);
    if (!oldNode) {
      process.stdout.write(`move-only: ${name} missing-in-old\n`);
      failed = true;
      continue;
    }
    const newNode = depsIdentifier ? stripDepsPrefix(findDeclaration(newAsts, name), depsIdentifier) : findDeclaration(newAsts, name);
    if (!newNode) {
      process.stdout.write(`move-only: ${name} missing-in-new\n`);
      failed = true;
      continue;
    }
    const left = normalise(oldNode);
    const right = normalise(newNode);
    if (JSON.stringify(left) === JSON.stringify(right)) {
      process.stdout.write(`move-only: ${name} OK\n`);
      continue;
    }
    process.stdout.write(`move-only: ${name} DIFF at ${firstDifference(left, right, 'declaration') || 'declaration'}\n`);
    failed = true;
  }
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[move-only-check] ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  main,
  normalise,
  normalizeAst,
  stripDepsPrefix,
  findDeclaration,
  scriptsOfHtml,
  firstDifference,
  parseSources,
  PARSE_OPTIONS,
};
