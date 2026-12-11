#!/usr/bin/env node
'use strict';

// `lint:style-literals`: a ratchet so no new hand-written style vocabulary enters the writing
// check's verdict, and so the configured hand-written lists can only shrink.
//
// The rule is that a hand-written list may not decide a verdict without a measurement; the burn-down
// records, per site, what was measured and what happened. This lint is the fence around the sites
// that are still there: the vocabulary marked hand-written is counted here, the count is
// recorded in packages/agent/lint/style-literals-baseline.json, and the count may fall and may not rise.
//
// WHAT IS COUNTED (one `{ file, name }` per configured site; `file` is relative to the config's
// `projectRoot`, `name` is the declared constant):
//   * an array (or a Set built from one) -- its string-literal elements, one each;
//   * a regex literal, or `new RegExp(<static string>)` -- `1 + (alternation separators) + (groups
//     that carry at least one separator)`: the pattern counts as one alternative, every `|` adds
//     one, and a group that spans alternatives adds one more. A `|` inside a character class or
//     escaped with `\` is not a separator, so `/a\|b/` and `/[|]/` count 1 and `/a|b/` counts 2;
//   * an object whose properties are all strings, regex literals or `new RegExp(...)` calls
//     (`GENRE_KEYWORDS`' shape) -- the sum over its members; an object carrying a `source` string
//     (`NOT_ONLY_PATTERN`' shape) counts that pattern alone.
// A pattern built by string concatenation is folded only through same-file string constants, so a
// computed pattern counts 0 rather than a guessed number. A configured constant that no longer
// exists counts 0 -- removal is a legitimate, downward move.
//
// WHAT FAILS, besides a count above its baseline: a NEW frozen string array / Set / alternation
// regex / regex-map inside a configured file whose name matches the config's `watch.pattern`
// (default: names ending `_WORDS`, `_ISMS`, `_KEYWORDS`, `_PHRASES`, `_EMOJI`, `_RE`) and which is
// not already a configured site and not listed in `watch.exempt`. The watch is deliberately narrow:
// it applies only inside the configured files, and a name that is NOT style vocabulary is exempted
// there with a reason, never renamed to dodge it.
//
// Usage:
//   node tools/style-literals-lint.js --config packages/agent/lint/style-literals.config.json
//                                 [--report|--init-baseline|--update-baseline]
// Exit 0 clean, 1 on a failure, 2 on a bad invocation or config. `--update-baseline` only LOWERS a
// count (in its own isolated commit); raising one is a deliberate edit to the baseline file.

const fs = require('node:fs');
const path = require('node:path');

let acorn = null;
try {
  acorn = require('../node_modules/acorn');
} catch (_ctm) { /* expected: a checkout without packages/ctm dependencies installed; try the root copy */
  try { acorn = require('acorn'); } catch (_root) { acorn = null; /* expected: reported below */ }
}

const TAG = '[style-literals]';
const MODES = ['--report', '--init-baseline', '--update-baseline'];
const DEFAULT_WATCH = '_(?:WORDS|ISMS|KEYWORDS|PHRASES|EMOJI|RE)$';
const USAGE = 'usage: node tools/style-literals-lint.js --config <configPath> [--report|--init-baseline|--update-baseline]';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function key(file, name) {
  return `${file}#${name}`;
}

/**
 * The alternatives in one regex source string: the pattern itself, plus one per alternation
 * separator, plus one per alternation level that carries a separator. `\x` and `[...]` are skipped,
 * so a literal `|` is never counted.
 */
function countAlternatives(pattern) {
  const text = String(pattern ?? '');
  const levels = [0];
  let separators = 0;
  let alternationLevels = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') { i += 1; continue; }
    if (char === '[') {
      i += 1;
      while (i < text.length && text[i] !== ']') {
        if (text[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (char === '(') { levels.push(0); continue; }
    if (char === ')') {
      if (levels.length > 1 && levels.pop() > 0) alternationLevels += 1;
      continue;
    }
    if (char === '|') {
      separators += 1;
      levels[levels.length - 1] += 1;
    }
  }
  return 1 + separators + alternationLevels;
}

function isStringLiteral(node) {
  return Boolean(node) && node.type === 'Literal' && typeof node.value === 'string';
}

/** Unwrap `Object.freeze(<expr>)`, the freeze the repo's list constants are written with. */
function unwrapFreeze(node) {
  if (node && node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
    && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Object'
    && node.callee.property.type === 'Identifier' && node.callee.property.name === 'freeze'
    && node.arguments.length === 1) {
    return unwrapFreeze(node.arguments[0]);
  }
  return node;
}

function isNewOf(node, name) {
  const bare = unwrapFreeze(node);
  return Boolean(bare) && bare.type === 'NewExpression'
    && bare.callee.type === 'Identifier' && bare.callee.name === name;
}

/** The static string a literal, a template or a `+` chain of same-file string constants folds to. */
function staticString(node, strings) {
  const bare = unwrapFreeze(node);
  if (!bare) return null;
  if (isStringLiteral(bare)) return bare.value;
  if (bare.type === 'TemplateLiteral') {
    let out = '';
    for (let index = 0; index < bare.quasis.length; index += 1) {
      out += bare.quasis[index].value.cooked;
      if (index < bare.expressions.length) {
        const value = staticString(bare.expressions[index], strings);
        if (value === null) return null;
        out += value;
      }
    }
    return out;
  }
  if (bare.type === 'BinaryExpression' && bare.operator === '+') {
    const left = staticString(bare.left, strings);
    const right = staticString(bare.right, strings);
    return left === null || right === null ? null : left + right;
  }
  if (bare.type === 'Identifier' && strings.has(bare.name)) return strings.get(bare.name);
  return null;
}

/** The pattern text of a regex literal or a `new RegExp(<static string>)` call, or null. */
function patternOf(node, strings) {
  const bare = unwrapFreeze(node);
  if (!bare) return null;
  if (bare.type === 'Literal' && bare.regex && typeof bare.regex.pattern === 'string') return bare.regex.pattern;
  if (isNewOf(bare, 'RegExp') && bare.arguments.length) return staticString(bare.arguments[0], strings);
  return null;
}

function stringElementCount(node) {
  if (!node || node.type !== 'ArrayExpression') return null;
  return node.elements.filter((element) => isStringLiteral(element)).length;
}

function propertyName(property) {
  if (!property || property.type !== 'Property') return null;
  if (property.key.type === 'Identifier') return property.key.name;
  return typeof property.key.value === 'string' ? property.key.value : null;
}

/** A `{ label, source }` pattern, or a map of regex members; null for any other object. */
function objectCount(node, strings) {
  const properties = node.properties.filter((property) => property.type === 'Property');
  if (!properties.length) return null;
  const values = properties.map((property) => patternOf(property.value, strings) ?? staticString(property.value, strings));
  if (values.some((value) => value === null)) return null;
  for (let index = 0; index < properties.length; index += 1) {
    if (propertyName(properties[index]) === 'source') return { count: countAlternatives(values[index]), shape: 'pattern' };
  }
  return { count: values.reduce((sum, value) => sum + countAlternatives(value), 0), shape: 'object' };
}

/**
 * Count one declared value, or null when it is not one of the shapes a style list is written in.
 * @returns {{count:number, shape:string}|null}
 */
function literalCount(init, strings = new Map()) {
  const node = unwrapFreeze(init);
  if (!node) return null;
  if (node.type === 'ArrayExpression') {
    const count = stringElementCount(node);
    return count === null ? null : { count, shape: 'array' };
  }
  if (isNewOf(node, 'Set')) {
    const count = stringElementCount(node.arguments[0]);
    return count === null ? null : { count, shape: 'set' };
  }
  const pattern = patternOf(node, strings);
  if (pattern !== null) return { count: countAlternatives(pattern), shape: 'regex' };
  if (node.type === 'ObjectExpression') return objectCount(node, strings);
  return null;
}

function parseFile(file) {
  if (!acorn) throw new Error('acorn is not installed (node_modules/acorn) -- nothing can be counted');
  const source = fs.readFileSync(file, 'utf8');
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true });
  } catch (error) {
    // REPORT: the caller sees which file could not be parsed; a syntax error is never a pass.
    throw new Error(`${file}: cannot parse (${error && error.message})`);
  }
}

/** Every top-level `const`/`let`/`var` declarator with a plain identifier name. */
function declarationsOf(program) {
  const out = [];
  for (const statement of program.body) {
    const declaration = statement.type === 'VariableDeclaration'
      ? statement
      : (statement.type === 'ExportNamedDeclaration' ? statement.declaration : null);
    if (!declaration || declaration.type !== 'VariableDeclaration') continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id && declarator.id.type === 'Identifier') out.push({ name: declarator.id.name, init: declarator.init });
    }
  }
  return out;
}

/** One file's declarations plus the same-file string constants a pattern may be built from. */
function scanFile(file) {
  const declarations = declarationsOf(parseFile(file));
  const strings = new Map();
  for (const declaration of declarations) {
    const value = staticString(declaration.init, strings);
    if (typeof value === 'string') strings.set(declaration.name, value);
  }
  return { declarations, strings };
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error(USAGE);
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'style-literals-baseline.json');
  return { configPath, config, projectRoot, baselinePath };
}

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The configured files, each with the site names that live in it. */
function sitesByFile(config) {
  const byFile = new Map();
  for (const site of config.sites || []) {
    if (!site || typeof site.file !== 'string' || typeof site.name !== 'string') {
      throw new Error(`${TAG} every site needs a { file, name } pair (got ${JSON.stringify(site)})`);
    }
    if (!byFile.has(site.file)) byFile.set(site.file, new Set());
    byFile.get(site.file).add(site.name);
  }
  return byFile;
}

/** The current count of every configured site, plus a note for each one that counts 0. */
function countSites(projectRoot, config) {
  const counts = {};
  const notes = [];
  for (const [file, names] of sitesByFile(config)) {
    const full = path.join(projectRoot, file);
    const found = new Map();
    if (!fs.existsSync(full)) {
      notes.push(`${TAG} note: ${file} is gone -- every site in it counts 0`);
    } else {
      const { declarations, strings } = scanFile(full);
      for (const declaration of declarations) {
        if (names.has(declaration.name)) found.set(declaration.name, literalCount(declaration.init, strings));
      }
    }
    for (const name of names) {
      const value = found.get(name);
      counts[key(file, name)] = value ? value.count : 0;
      if (!value) notes.push(`${TAG} note: ${key(file, name)} is not a literal list any more -- counts 0`);
    }
  }
  return { counts, notes };
}

function isWatchedShape(value) {
  if (!value) return false;
  if (value.shape === 'array' || value.shape === 'set') return value.count > 0;
  return value.count > 1;
}

/**
 * A new hand-written list inside a configured file: the name matches `watch.pattern`, it is not a
 * configured site, and it is not exempted with a reason.
 */
function watchFindings(projectRoot, config) {
  const pattern = new RegExp(config.watch && config.watch.pattern ? config.watch.pattern : DEFAULT_WATCH);
  const exempt = new Set(((config.watch && config.watch.exempt) || []).map((entry) => key(entry.file, entry.name)));
  const findings = [];
  for (const [file, names] of sitesByFile(config)) {
    const full = path.join(projectRoot, file);
    if (!fs.existsSync(full)) continue;
    const { declarations, strings } = scanFile(full);
    for (const declaration of declarations) {
      if (!pattern.test(declaration.name) || names.has(declaration.name) || exempt.has(key(file, declaration.name))) continue;
      const value = literalCount(declaration.init, strings);
      if (!isWatchedShape(value)) continue;
      findings.push(`${TAG} ${key(file, declaration.name)}: a new hand-written list (${value.count} entries) in a file whose list was already burned down -- a style list may not decide a verdict without a measurement; count it as a site, or exempt it in lint/style-literals.config.json with a reason`);
    }
  }
  return findings;
}

/** Compare the counts with the baseline and collect failures and lowering notes. */
function evaluate({ counts, findings = [], baseline }) {
  const failures = [...findings];
  const notes = [];
  const recorded = (baseline && baseline.counts) || {};
  for (const [site, count] of Object.entries(counts)) {
    const ceiling = recorded[site];
    if (ceiling === undefined) {
      failures.push(`${TAG} ${site}: ${count} entries and no baseline row -- a new site is recorded with --init-baseline (its own isolated commit)`);
    } else if (count > ceiling) {
      failures.push(`${TAG} ${site}: ${count} entries > baseline ${ceiling} -- remove the entry, or raise the baseline deliberately in its own isolated commit`);
    } else if (count < ceiling) {
      notes.push(`${TAG} note: ${site} counts ${count}, below baseline ${ceiling} -- --update-baseline lowers it (own isolated commit)`);
    }
  }
  for (const site of Object.keys(recorded)) {
    if (!(site in counts)) notes.push(`${TAG} note: baseline row ${site} is no longer a configured site -- drop it with --update-baseline`);
  }
  return { failures, notes };
}

/**
 * The CLI. `io` defaults to the process streams; the return value is the exit code the caller sets,
 * so a test can drive the whole lint in-process (packages/agent/tests/style-literals-lint.test.js).
 */
function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const { config, projectRoot, baselinePath } = loadConfig(argv);
  const modes = MODES.filter((mode) => argv.includes(mode));
  if (modes.length > 1) {
    stderr.write(`${TAG} only one mode may be used at a time: ${modes.join(', ')}\n`);
    return 2;
  }
  const { counts, notes: countNotes } = countSites(projectRoot, config);
  const existing = readJson(baselinePath);

  if (argv.includes('--report')) {
    stdout.write(`${TAG} current counts:\n`);
    for (const [site, count] of Object.entries(counts)) stdout.write(`  ${site}: ${count}\n`);
    for (const note of countNotes) stdout.write(`${note}\n`);
    return 0;
  }

  if (argv.includes('--init-baseline')) {
    if (existing) {
      stderr.write(`${TAG} --init-baseline refuses to overwrite ${path.relative(projectRoot, baselinePath)}\n`);
      return 2;
    }
    writeJson(baselinePath, { version: 1, reason: config.reason || '', counts });
    stdout.write(`${TAG} wrote ${path.relative(projectRoot, baselinePath)}: ${Object.keys(counts).length} sites\n`);
    return 0;
  }

  if (argv.includes('--update-baseline')) {
    if (!existing) {
      stderr.write(`${TAG} no baseline to update: ${path.relative(projectRoot, baselinePath)} (run --init-baseline)\n`);
      return 2;
    }
    const raised = Object.entries(counts).filter(([site, count]) => count > (existing.counts[site] ?? count));
    if (raised.length) {
      stderr.write(`${TAG} --update-baseline only lowers a count; refused:\n`);
      for (const [site, count] of raised) {
        stderr.write(`  ${site}: ${count} exceeds baseline ${existing.counts[site]} -- a raise is a deliberate edit to the baseline in its own isolated commit\n`);
      }
      return 2;
    }
    writeJson(baselinePath, { ...existing, counts });
    stdout.write(`${TAG} baseline updated ${path.relative(projectRoot, baselinePath)}: ${Object.keys(counts).length} sites\n`);
    return 0;
  }

  const { failures, notes } = evaluate({ counts, findings: watchFindings(projectRoot, config), baseline: existing });
  if (!existing) failures.unshift(`${TAG} no baseline found: ${path.relative(projectRoot, baselinePath)} (run --init-baseline)`);
  if (failures.length) {
    for (const line of failures) stderr.write(`${line}\n`);
    return 1;
  }
  for (const line of [...countNotes, ...notes]) stdout.write(`${line}\n`);
  stdout.write(`${TAG} ok (${Object.keys(counts).length} sites, ${Object.values(counts).reduce((sum, count) => sum + count, 0)} entries)\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    // REPORT: an unreadable config, a parse error or a bad invocation is never a pass.
    console.error(`${TAG} ${error && error.message}`);
    process.exitCode = 2;
  }
}

module.exports = {
  main,
  loadConfig,
  countAlternatives,
  literalCount,
  countSites,
  watchFindings,
  evaluate,
  DEFAULT_WATCH,
  USAGE,
};
