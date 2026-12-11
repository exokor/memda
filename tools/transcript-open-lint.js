#!/usr/bin/env node
'use strict';

// Transcript-open ratchet lint.
//
// Every read of a provider transcript goes through lib/transcript-source.js. This lint walks each
// scanned file with acorn and, per function scope, binds the names that hold a transcript path:
// the seed names of the config (`jsonl_path`, `rolloutPath`, ...), any name assigned or declared from an
// expression that mentions a bound name / a seed member / a resolver call / a transcript path literal
// (`'.jsonl'`). A filesystem call (fs.*, fs.promises.*, fsp.*, or a bare name destructured from `fs`)
// whose argument is such an expression is a site. Sites outside the allowed modules must be listed in
// the baseline; the baseline may only shrink (same ratchet as tools/flag-lint.js).
//
// Failure mode (documented on purpose): a reader whose path is held in a variable NOT reachable from a
// seed name, a resolver call or a transcript path literal passes unnoticed. Name the variable after a
// seed, or extend `seedNames` in the config, when a new transcript path carrier is introduced.
//
// Baseline rows are keyed by (file, scope, call, arg) WITHOUT line numbers; `keep` (must stay plain, with the reason) and `pending` (a later change owns the conversion) ride along so edits above a site
// do not churn the baseline; a baseline row whose site is gone is stale and tolerated (a NEW site, or
// more occurrences than the baseline lists, fails).

const fs = require('node:fs');
const { readLintSource } = require('./lib/a4-virtual');
const path = require('node:path');

let acorn = null;
try {
  acorn = require('acorn');
} catch (_ctm) { /* expected: a checkout without the CTM package's dependencies installed; try the root copy */
  try { acorn = require('acorn'); } catch (_root) { acorn = null; /* expected: reported below */ }
}
if (!acorn) {
  process.stderr.write('[transcript-open-lint] FATAL: acorn is not installed in packages/ctm/node_modules\n');
  process.exit(2);
}

const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const FS_OBJECTS = new Set(['fs', 'fsp', 'fsPromises']);
const CLASS_BY_METHOD = {
  stat: 'stat', lstat: 'stat', statSync: 'stat', lstatSync: 'stat', exists: 'stat', existsSync: 'stat', access: 'stat', accessSync: 'stat',
  readdir: 'dir', readdirSync: 'dir', opendir: 'dir', opendirSync: 'dir', scandir: 'dir',
  readFile: 'read', readFileSync: 'read', createReadStream: 'read', open: 'read', openSync: 'read',
  writeFile: 'write', writeFileSync: 'write', appendFile: 'write', appendFileSync: 'write', copyFile: 'write', copyFileSync: 'write',
  cp: 'write', cpSync: 'write', rename: 'write', renameSync: 'write', unlink: 'write', unlinkSync: 'write', rm: 'write', rmSync: 'write',
  truncate: 'write', truncateSync: 'write', link: 'write', linkSync: 'write', symlink: 'write', createWriteStream: 'write',
  watch: 'watch', watchFile: 'watch',
};

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let i = 0; i < clean.length; i += 1) {
    const c = clean[i];
    if (c === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') { pattern += '(?:.*/)?'; i += 2; } else { pattern += '.*'; i += 1; }
    } else if (c === '*') pattern += '[^/]*';
    else if (c === '?') pattern += '[^/]';
    else pattern += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${pattern}$`);
}

function matchesPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function walk(current, files = [], skip = () => false) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return files; // expected: raced with a concurrent test teardown
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) { if (!skip(full)) walk(full, files, skip); }
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: transcript-open-lint.js --config <path> [--write-baseline|--update-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.TRANSCRIPT_OPEN_LINT_ROOT;
  const projectRoot = rootOverride ? path.resolve(rootOverride) : path.resolve(configDir, config.projectRoot || '../..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'transcript-open-baseline.json');
  return { config, projectRoot, baselinePath };
}

// ---------------------------------------------------------------------------------------------
// AST helpers.

function parse(code) {
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true };
  try {
    return acorn.parse(code, { ...opts, sourceType: 'script' });
  } catch (_scriptError) {
    return acorn.parse(code, { ...opts, sourceType: 'module' }); // expected: a file that only parses as a module
  }
}

function isFunction(node) {
  return node && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression');
}

function childNodes(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'type' || key === 'start' || key === 'end') continue;
    const v = node[key];
    if (Array.isArray(v)) { for (const item of v) if (item && typeof item.type === 'string') out.push(item); }
    else if (v && typeof v.type === 'string') out.push(v);
  }
  return out;
}

function patternNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break;
    case 'ObjectPattern':
      for (const p of pattern.properties) patternNames(p.type === 'RestElement' ? p.argument : p.value, out);
      break;
    case 'ArrayPattern': for (const e of pattern.elements) patternNames(e, out); break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    default: break;
  }
  return out;
}

function memberPropName(node) {
  if (node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') return node.property.value;
  return null;
}

function calleeName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return memberPropName(node);
  return null;
}

function compile(config) {
  return {
    seeds: new Set(config.seedNames || []),
    resolvers: new Set(config.resolverCalls || []),
    literals: (config.pathLiterals || []).map((p) => new RegExp(p)),
    passThrough: new Set(config.pathCalls || []),
    dirNames: new Set(config.dirNames || []),
    extraSeeds: new Set(config.contextSeedNames || []),
    contextMarker: config.contextMarker ? new RegExp(config.contextMarker) : null,
    contextFile: config.contextFilePattern ? new RegExp(config.contextFilePattern) : null,
  };
}

// Does `expr` carry a transcript path? Function bodies are not followed (a callback is its own scope).
function carries(expr, bound, ctx) {
  if (!expr) return false;
  if (isFunction(expr)) return false;
  switch (expr.type) {
    case 'Identifier': return bound.has(expr.name) || ctx.seeds.has(expr.name);
    case 'Literal': return typeof expr.value === 'string' && ctx.literals.some((re) => re.test(expr.value));
    case 'TemplateLiteral':
      return expr.quasis.some((q) => ctx.literals.some((re) => re.test(q.value.cooked || q.value.raw))) || expr.expressions.some((e) => carries(e, bound, ctx));
    case 'MemberExpression': {
      const prop = memberPropName(expr);
      if (prop && ctx.seeds.has(prop)) return true;
      return carries(expr.object, bound, ctx);
    }
    case 'CallExpression': {
      const name = calleeName(expr.callee);
      if (name && ctx.resolvers.has(name)) return true;
      // path.join / path.resolve and the configured pass-through helpers: a path built FROM a carrier is a carrier.
      if (expr.callee.type === 'MemberExpression' && expr.callee.object.type === 'Identifier' && expr.callee.object.name === 'path') {
        return expr.arguments.some((a) => carries(a, bound, ctx));
      }
      if (name && ctx.passThrough.has(name)) return expr.arguments.some((a) => carries(a, bound, ctx));
      if (expr.callee.type === 'Identifier' && (expr.callee.name === 'String')) return expr.arguments.some((a) => carries(a, bound, ctx));
      if (expr.callee.type === 'MemberExpression') {
        const method = memberPropName(expr.callee);
        if (['trim', 'toString', 'normalize', 'replace', 'slice', 'substring'].includes(method)) return carries(expr.callee.object, bound, ctx);
      }
      return false;
    }
    case 'AwaitExpression': return carries(expr.argument, bound, ctx);
    case 'LogicalExpression': return carries(expr.left, bound, ctx) || carries(expr.right, bound, ctx);
    case 'ConditionalExpression': return carries(expr.consequent, bound, ctx) || carries(expr.alternate, bound, ctx);
    case 'BinaryExpression': return expr.operator === '+' && (carries(expr.left, bound, ctx) || carries(expr.right, bound, ctx));
    case 'AssignmentExpression': return carries(expr.right, bound, ctx);
    case 'SequenceExpression': return carries(expr.expressions[expr.expressions.length - 1], bound, ctx);
    case 'ChainExpression': return carries(expr.expression, bound, ctx);
    default: return false;
  }
}

function directoryArg(expr, ctx) {
  if (!expr) return false;
  if (expr.type === 'Identifier') return ctx.dirNames.has(expr.name);
  if (expr.type === 'MemberExpression') {
    const prop = memberPropName(expr);
    return Boolean(prop && ctx.dirNames.has(prop));
  }
  return false;
}

function argText(node, code) {
  const text = code.slice(node.start, node.end).replace(/\s+/g, ' ');
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function fsCallMethod(callee, bareFs) {
  if (callee.type === 'Identifier') return bareFs.has(callee.name) ? bareFs.get(callee.name) : null;
  if (callee.type !== 'MemberExpression') return null;
  const method = memberPropName(callee);
  if (!method || !CLASS_BY_METHOD[method]) return null;
  const obj = callee.object;
  if (obj.type === 'Identifier' && FS_OBJECTS.has(obj.name)) return method;
  if (obj.type === 'MemberExpression' && memberPropName(obj) === 'promises' && obj.object.type === 'Identifier' && FS_OBJECTS.has(obj.object.name)) return method;
  if (obj.type === 'MemberExpression' && memberPropName(obj) === 'promises' && obj.object.type === 'CallExpression') return null;
  return null;
}

// Collect `const { readFile, stat: fsStat } = require('fs'|'node:fs'|'fs/promises')` bare names.
function bareFsNames(ast) {
  const bare = new Map();
  (function visit(node) {
    if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' && node.init) {
      let init = node.init;
      if (init.type === 'AwaitExpression') init = init.argument;
      if (init.type === 'CallExpression' && init.callee.type === 'Identifier' && init.callee.name === 'require' && init.arguments[0]
        && /^(node:)?fs(\/promises)?$/.test(String(init.arguments[0].value))) {
        for (const p of node.id.properties) {
          if (p.type !== 'Property' || p.key.type !== 'Identifier' || p.value.type !== 'Identifier') continue;
          if (CLASS_BY_METHOD[p.key.name]) bare.set(p.value.name, p.key.name);
        }
      }
    }
    for (const child of childNodes(node)) visit(child);
  })(ast);
  return bare;
}

function scanSource(code, baseCtx, rel = '') {
  // A module that mentions a transcript seed name (or whose path matches `contextFilePattern`) also treats the
  // generic carriers (filePath, readPath, ...) of the config as seeds: its helpers take the transcript path under those names.
  const ctx = (baseCtx.contextMarker && baseCtx.contextMarker.test(code)) || (baseCtx.contextFile && baseCtx.contextFile.test(rel))
    ? { ...baseCtx, seeds: new Set([...baseCtx.seeds, ...baseCtx.extraSeeds]) }
    : baseCtx;
  const ast = parse(code);
  const bareFs = bareFsNames(ast);
  const sites = [];

  function scanScope(fnNode, scopeName, outerBound) {
    const bound = new Set(outerBound);
    if (fnNode && fnNode.params) for (const p of fnNode.params) for (const n of patternNames(p)) if (ctx.seeds.has(n)) bound.add(n);
    const body = fnNode ? fnNode.body : null;
    const nested = [];
    const calls = [];

    function visit(node, nameHint) {
      if (isFunction(node) && node !== fnNode) { nested.push({ node, hint: nameHint }); return; }
      if (node.type === 'VariableDeclarator' && node.init) {
        for (const n of patternNames(node.id)) if (ctx.seeds.has(n)) bound.add(n);
        if (carries(node.init, bound, ctx)) for (const n of patternNames(node.id)) bound.add(n);
        visit(node.init, node.id.type === 'Identifier' ? node.id.name : nameHint);
        return;
      }
      if (node.type === 'AssignmentExpression') {
        if (carries(node.right, bound, ctx)) for (const n of patternNames(node.left.type === 'Identifier' ? node.left : { type: 'none' })) bound.add(n);
        visit(node.right, node.left.type === 'Identifier' ? node.left.name : memberPropName(node.left) || nameHint);
        return;
      }
      if (node.type === 'Property' && !node.computed && node.key.type === 'Identifier') { visit(node.value, node.key.name); return; }
      if (node.type === 'MethodDefinition' && node.key.type === 'Identifier') { visit(node.value, node.key.name); return; }
      if (node.type === 'CallExpression') calls.push(node);
      for (const child of childNodes(node)) visit(child, nameHint);
    }

    if (fnNode) visit(body, scopeName);
    else visit(ast, scopeName);

    // Second pass so a name assigned after its first textual use still binds (loops, hoisted helpers).
    const before = bound.size;
    const again = (node) => {
      if (isFunction(node) && node !== fnNode) return;
      if (node.type === 'VariableDeclarator' && node.init && carries(node.init, bound, ctx)) for (const n of patternNames(node.id)) bound.add(n);
      if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && carries(node.right, bound, ctx)) bound.add(node.left.name);
      for (const child of childNodes(node)) again(child);
    };
    if (fnNode) again(body); else again(ast);
    void before;

    // A directory scan is compliant when the same scope also lists the manifest's members of that directory.
    const unioned = new Set();
    for (const call of calls) {
      const name = calleeName(call.callee);
      if ((name === 'listTranscriptMembersInDir' || name === 'listTranscriptMembers') && call.arguments[0]) unioned.add(argText(call.arguments[0], code));
    }
    for (const call of calls) {
      const method = fsCallMethod(call.callee, bareFs);
      if (!method) continue;
      const slots = ['rename', 'renameSync', 'copyFile', 'copyFileSync', 'link', 'linkSync', 'symlink', 'cp', 'cpSync'].includes(method) ? 2 : 1;
      let hit = null;
      for (const arg of call.arguments.slice(0, slots)) {
        if (carries(arg, bound, ctx) || (CLASS_BY_METHOD[method] === 'dir' && directoryArg(arg, ctx))) { hit = arg; break; }
      }
      if (!hit) continue;
      if (CLASS_BY_METHOD[method] === 'dir' && unioned.has(argText(hit, code))) continue;
      sites.push({ line: call.loc.start.line, scope: scopeName, call: method, klass: CLASS_BY_METHOD[method], arg: argText(hit, code) });
    }
    for (const n of nested) scanScope(n.node, n.node.id && n.node.id.name ? n.node.id.name : (n.hint || `${scopeName}>`), bound);
  }

  scanScope(null, '<module>', new Set());
  return sites;
}

// ---------------------------------------------------------------------------------------------

function collectFiles(projectRoot, config) {
  const excludes = config.exclude || [];
  const files = [];
  for (const root of config.roots || []) {
    const clean = String(root).replace(/^\.\//, '');
    const full = path.join(projectRoot, clean);
    let st;
    try { st = fs.statSync(full); } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue; // expected: a configured root that does not exist in this checkout
      throw e;
    }
    const skip = (dir) => excludes.some((x) => matchesPath(path.relative(projectRoot, dir).replace(/\\/g, '/'), x));
    const found = st.isDirectory() ? walk(full, [], skip) : [full];
    for (const file of found) {
      if (!SOURCE_EXTENSIONS.has(path.extname(file))) continue;
      files.push(file);
    }
  }
  const apiGlobs = config.globs || [];
  for (const glob of apiGlobs) {
    const baseDir = path.join(projectRoot, path.dirname(glob));
    let names = [];
    try { names = fs.readdirSync(baseDir); } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue; // expected: glob base missing in this checkout
      throw e;
    }
    const re = globRegex(path.basename(glob));
    for (const n of names) if (re.test(n) && SOURCE_EXTENSIONS.has(path.extname(n))) files.push(path.join(baseDir, n));
  }
  const seen = new Set();
  return files.filter((f) => {
    const rel = path.relative(projectRoot, f).replace(/\\/g, '/');
    if (seen.has(rel)) return false;
    seen.add(rel);
    return !excludes.some((x) => matchesPath(rel, x));
  });
}

function scanProject({ config, projectRoot }) {
  const ctx = compile(config);
  const allowed = new Set(config.allowedModules || []);
  // Scopes the name-binding pass flags although they never touch a transcript (each entry states why).
  const notTranscript = (config.notTranscript || []).map((n) => {
    if (!n.file || !n.scope || !n.reason) throw new Error('notTranscript entries need file, scope and reason');
    return n;
  });
  const sites = [];
  for (const file of collectFiles(projectRoot, config)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (allowed.has(rel)) continue;
    let found;
    try {
      found = scanSource(readLintSource(file), ctx, rel);
    } catch (error) {
      throw new Error(`${rel}: ${error.message}`);
    }
    for (const s of found) {
      if (notTranscript.some((n) => n.file === rel && n.scope === s.scope && (!n.call || n.call === s.call) && (!n.arg || n.arg === s.arg))) continue;
      sites.push({ file: rel, ...s });
    }
  }
  return sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

function rowKey(r) {
  // A directory rename preserves the same site and count; it never creates an allowance.
  const file = r.file.replace(/^legacy-ctm\//, 'packages/ctm/');
  return `${file}|${r.scope}|${r.call}|${r.arg}`;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !Array.isArray(parsed.sites)) throw new Error(`invalid transcript-open baseline: ${file}`);
  return parsed;
}

function baselineFrom(sites, previous) {
  const keep = new Map();
  const pending = new Map();
  for (const r of (previous && previous.sites) || []) {
    if (r.keep) keep.set(rowKey(r), r.keep);
    if (r.pending) pending.set(rowKey(r), r.pending);
  }
  const rows = sites.map((s) => {
    const row = { file: s.file, scope: s.scope, call: s.call, arg: s.arg, class: s.klass };
    if (keep.has(rowKey(s))) row.keep = keep.get(rowKey(s));
    if (pending.has(rowKey(s))) row.pending = pending.get(rowKey(s));
    return row;
  });
  rows.sort((a, b) => rowKey(a).localeCompare(rowKey(b)));
  return { version: 1, sites: rows };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function violations(sites, baseline) {
  const allowance = new Map();
  for (const r of baseline.sites) allowance.set(rowKey(r), (allowance.get(rowKey(r)) || 0) + 1);
  const failures = [];
  for (const s of sites) {
    const k = rowKey(s);
    const left = allowance.get(k) || 0;
    if (left > 0) { allowance.set(k, left - 1); continue; }
    failures.push(`${s.file}:${s.line}: ${s.call}(${s.arg}) in ${s.scope} opens a transcript path outside lib/transcript-source.js (route through statTranscript / readTranscriptRange / createTranscriptReadStream / listTranscriptMembers)`);
  }
  return failures;
}

function report(sites) {
  const byClass = {};
  for (const s of sites) byClass[s.klass] = (byClass[s.klass] || 0) + 1;
  process.stdout.write('[transcript-open-lint] inventory\n');
  for (const s of sites) process.stdout.write(`  ${s.file}:${s.line} ${s.klass} ${s.call}(${s.arg}) in ${s.scope}\n`);
  process.stdout.write(`  total: ${sites.length} ${JSON.stringify(byClass)}\n`);
}

function main() {
  const args = process.argv.slice(2);
  const context = loadConfig(args);
  const { projectRoot, baselinePath } = context;
  const sites = scanProject(context);

  if (args.includes('--report')) { report(sites); return; }

  if (args.includes('--write-baseline')) {
    const exists = fs.existsSync(baselinePath);
    // --force re-stamps the whole inventory (only for when the LINT itself learned to see more); keep/pending notes survive.
    if (exists && !args.includes('--force')) throw new Error('--write-baseline refuses to overwrite an existing baseline (use --update-baseline to shrink it)');
    writeJson(baselinePath, baselineFrom(sites, exists ? readBaseline(baselinePath) : null));
    process.stdout.write(`[transcript-open-lint] wrote baseline ${path.relative(projectRoot, baselinePath)} (${sites.length} sites)\n`);
    return;
  }

  const baseline = readBaseline(baselinePath);
  if (!baseline) throw new Error(`no baseline at ${path.relative(projectRoot, baselinePath)}; run --write-baseline once`);

  if (args.includes('--update-baseline')) {
    const failures = violations(sites, baseline);
    if (failures.length) throw new Error(`baseline update aborted; would grow:\n  - ${failures.join('\n  - ')}`);
    writeJson(baselinePath, baselineFrom(sites, baseline));
    process.stdout.write(`[transcript-open-lint] shrank baseline to ${sites.length} sites\n`);
    return;
  }

  const failures = violations(sites, baseline);
  if (failures.length) {
    process.stderr.write(`[transcript-open-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[transcript-open-lint] ok (${sites.length} baselined sites, ${baseline.sites.filter((r) => r.keep).length} keep, ${baseline.sites.filter((r) => r.pending).length} pending)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[transcript-open-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { scanSource, compile, scanProject, loadConfig, violations };
