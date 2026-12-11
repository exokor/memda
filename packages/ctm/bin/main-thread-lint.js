#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { scanMainTranscriptBoundary } = require('./main-transcript-boundary');
// A4: split entries (server.js) are scanned as their link-virtual text so moved sections keep
// their server.js attribution and exemption keys (docs/contributing/split-files.md).
const { readLintSource, isLinkSectionFile } = require('../../../tools/lib/a4-virtual');
const acorn = require('acorn');
const walkAst = require('acorn-walk');

const ROOT = path.resolve(process.env.CTM_MAIN_THREAD_LINT_ROOT || path.join(__dirname, '..'));
const BASELINE_PATH = path.join(ROOT, 'docs', 'main-thread-sync-baseline.json');
const EXEMPTIONS_PATH = path.join(ROOT, 'lib', 'main-thread-lint-exemptions.json');

const SYNC_CALL_RE = /\b(?:fs\.)?(readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|lstatSync|realpathSync|realpathSync\.native|existsSync|openSync|copyFileSync|mkdirSync|rmSync|unlinkSync|renameSync)\s*\(|\b(?:execSync|execFileSync|spawnSync)\s*\(|\bzlib\.\w+Sync\s*\(/g;
const BARE_PROCESS_LAUNCH_RE = /(?<![\w$.])(?:exec|execFile|spawn|fork)\s*\(/g;
const QUALIFIED_PROCESS_LAUNCH_RE = /(?:\b(?:child_process|childProcess|cp|pty)|\brequire\(\s*\))\.(?:exec|execFile|spawn|fork)\s*\(/g;
const HEAVY_IMPORT_RE = /require\(['"]\.\/lib\/(?:jsonl-conversation-parser|cursor-conversation-store)['"]\)/g;
const MAIN_DB_STATEMENT_RE = /\bgetDb\s*\(\s*\)\s*\.\s*prepare\s*\(/g;
const JSON_PARSE_VARIABLE_RE = /\bJSON\s*\.\s*parse\s*\(\s*([A-Za-z_$][\w$]*)\b/g;
const HOT_JSON_VARIABLE_RE = /(?:content|blob|transcript)/i;

const posix = value => value.split(path.sep).join('/');
const digest = text => createHash('sha256').update(text).digest('hex');
const parse = source => acorn.parse(source, { ecmaVersion: 'latest', allowHashBang: true, locations: true });
const shape = value => JSON.stringify(value, (key, item) => ['start', 'end', 'loc', 'raw'].includes(key) ? undefined : item);
const safeRel = rel => typeof rel === 'string' && rel !== '' && !path.isAbsolute(rel)
  && !rel.includes('\\') && rel.split('/').every(part => part && part !== '.' && part !== '..');
const memberName = node => node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' ? node.property.name : null;
const requirePath = node => node?.type === 'CallExpression' && node.callee.type === 'Identifier'
  && node.callee.name === 'require' && node.arguments.length === 1 && typeof node.arguments[0].value === 'string' ? node.arguments[0].value : null;
const LAUNCHER_NAMES = ['exec', 'execFile', 'spawn', 'fork'];
const functions = new Set(LAUNCHER_NAMES);

function readMember(root, rel) {
  if (!safeRel(rel)) throw new Error('main-thread split: unsafe member path');
  const file = path.join(root, rel);
  if (!fs.lstatSync(file).isFile()
    || posix(path.relative(fs.realpathSync(root), fs.realpathSync(file))) !== rel) {
    throw new Error(`main-thread split: non-regular/outside member ${rel}`);
  }
  return fs.readFileSync(file, 'utf8');
}

function repositoryRoot(projectRoot) {
  // The project may be packages/ctm/ or the export's packages/ctm/.
  // Fixtures without manifests keep the legacy physical scanner unchanged.
  for (let root = path.dirname(projectRoot); root !== path.dirname(root); root = path.dirname(root)) {
    if (fs.existsSync(path.join(root, 'lint', 'split-manifests'))) return root;
  }
  return null;
}

function bindingNames(node, out = []) {
  if (!node) return out;
  if (node.type === 'Identifier') out.push(node.name);
  else if (node.type === 'Property') bindingNames(node.value, out);
  else if (node.type === 'RestElement') bindingNames(node.argument, out);
  else if (node.type === 'AssignmentPattern') bindingNames(node.left, out);
  else for (const child of node.properties || node.elements || []) bindingNames(child, out);
  return out;
}

function declared(node) {
  if (node.type === 'VariableDeclarator') return bindingNames(node.id);
  if (/Function/.test(node.type)) return [...bindingNames(node.id), ...node.params.flatMap(param => bindingNames(param))];
  if (node.type === 'CatchClause') return bindingNames(node.param);
  if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return bindingNames(node.id);
  return [];
}

function stateAlias(ast, rel, state) {
  const imports = ast.body.filter(node => node.type === 'VariableDeclaration' && node.kind === 'const')
    .flatMap(node => node.declarations).filter(node => node.id.type === 'Identifier' && requirePath(node.init)?.startsWith('.')
      && path.posix.normalize(path.posix.join(path.posix.dirname(rel), requirePath(node.init))).replace(/\.js$/, '') === state.replace(/\.js$/, ''));
  if (imports.length !== 1) return null;
  const alias = imports[0].id.name;
  let count = 0, unsafe = false;
  walkAst.fullAncestor(ast, (node, _state, ancestors) => {
    count += declared(node).filter(name => name === alias).length;
    const specifier = requirePath(node);
    if (specifier?.startsWith('.') && node !== imports[0].init
      && path.posix.normalize(path.posix.join(path.posix.dirname(rel), specifier)).replace(/\.js$/, '') === state.replace(/\.js$/, '')) unsafe = true;
    if (node.type === 'MemberExpression' && memberName(node) === 'cache' && node.object.name === 'require') unsafe = true;
    if (declared(node).includes('require')
      || (node.type === 'AssignmentExpression' && bindingNames(node.left).includes('require'))
      || (['ForOfStatement', 'ForInStatement'].includes(node.type) && bindingNames(node.left).includes('require'))
      || (node.type === 'UpdateExpression' && node.argument.name === 'require')
      || node.type === 'WithStatement'
      || (node.type === 'CallExpression' && node.callee.name === 'eval')) unsafe = true;
    if (node.type !== 'Identifier' || node.name !== alias || node === imports[0].id) return;
    const parent = ancestors[ancestors.length - 2];
    // State cannot escape, be rebound, or have an opaque computed access.
    if (parent?.type !== 'MemberExpression' || parent.object !== node || parent.computed) unsafe = true;
  });
  return count === 1 && !unsafe ? alias : null;
}

function importAssignment(node, ancestors) {
  const right = node.right;
  if (ancestors[ancestors.length - 3]?.type === 'Program' && functions.has(memberName(right))
    && ['child_process', 'node:child_process'].includes(requirePath(right.object))) return true;
  if (!functions.has(memberName(right)) || right.object.type !== 'Identifier') return false;
  // Canonical destructuring: one block-local constant followed only by assignments
  // from that same genuine import. The temporary never escapes or gets reassigned.
  const block = ancestors[ancestors.length - 3];
  if (block?.type !== 'BlockStatement' || ancestors[ancestors.length - 4]?.type !== 'Program') return false;
  const [first, ...rest] = block.body;
  if (first?.type !== 'VariableDeclaration' || first.kind !== 'const' || first.declarations.length !== 1) return false;
  const binding = first.declarations[0];
  if (binding.id.type !== 'Identifier' || binding.id.name !== right.object.name
    || !['child_process', 'node:child_process'].includes(requirePath(binding.init))) return false;
  return rest.length > 0 && rest.every(statement => statement.type === 'ExpressionStatement'
    && statement.expression.type === 'AssignmentExpression' && statement.expression.operator === '='
    && functions.has(memberName(statement.expression.right))
    && statement.expression.right.object.type === 'Identifier' && statement.expression.right.object.name === binding.id.name);
}

function stateWriteTargets(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'MemberExpression') out.push(pattern);
  else if (pattern.type === 'Property') stateWriteTargets(pattern.value, out);
  else if (pattern.type === 'RestElement') stateWriteTargets(pattern.argument, out);
  else if (pattern.type === 'AssignmentPattern') stateWriteTargets(pattern.left, out);
  else for (const child of pattern.properties || pattern.elements || []) stateWriteTargets(child, out);
  return out;
}

function nativeModuleUnsafe(ast) {
  const native = node => ['child_process', 'node:child_process'].includes(requirePath(node));
  const declarations = new Set(), names = new Set();
  walkAst.full(ast, node => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && native(node.init)) {
      declarations.add(node.id); names.add(node.id.name);
    }
  });
  let unsafe = false;
  walkAst.fullAncestor(ast, (node, _state, ancestors) => {
    const parent = ancestors[ancestors.length - 2];
    if (native(node) && !(parent?.type === 'VariableDeclarator' && parent.init === node)
      && !(parent?.type === 'MemberExpression' && parent.object === node && !parent.computed)) unsafe = true;
    if (node.type === 'Identifier' && names.has(node.name) && !declarations.has(node)
      && !(parent?.type === 'VariableDeclarator' && parent.id === node)
      && !(parent?.type === 'MemberExpression' && parent.object === node && !parent.computed)) unsafe = true;
    const target = node.type === 'AssignmentExpression' ? node.left
      : node.type === 'UpdateExpression' || (node.type === 'UnaryExpression' && node.operator === 'delete') ? node.argument
        : ['ForOfStatement', 'ForInStatement'].includes(node.type) ? node.left : null;
    for (const member of stateWriteTargets(target)) {
      if (native(member.object) || (member.object.type === 'Identifier' && names.has(member.object.name))) unsafe = true;
    }
  });
  return unsafe;
}

function qualifiedCalls(family) {
  const parsed = new Map();
  for (const [rel, source] of family.sources) {
    if (rel === family.entry || rel === family.state) continue;
    const ast = parse(source), alias = stateAlias(ast, rel, family.state);
    if (!alias || nativeModuleUnsafe(ast)) return new Map();
    parsed.set(rel, { ast, alias });
  }
  const writes = new Map(), candidates = new Set();
  for (const { ast, alias } of parsed.values()) {
    walkAst.fullAncestor(ast, (node, _state, ancestors) => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' ? node.argument
          : node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument
            : ['ForOfStatement', 'ForInStatement'].includes(node.type) ? node.left : null;
      for (const member of stateWriteTargets(target)) {
        if (member.object?.name !== alias || !memberName(member)) continue;
        const name = memberName(member);
        const rows = writes.get(name) || [];
        rows.push(node); writes.set(name, rows);
        if (target === member && node.type === 'AssignmentExpression' && node.operator === '=' && importAssignment(node, ancestors)) candidates.add(name);
      }
    });
  }
  const bound = new Set(family.plan.state?.bound || []);
  const result = new Map();
  for (const [rel, { ast, alias }] of parsed) {
    const calls = [];
    walkAst.simple(ast, { CallExpression(node) {
      const name = memberName(node.callee);
      if (node.callee.object?.type !== 'Identifier' || node.callee.object.name !== alias
        || !candidates.has(name) || !bound.has(name) || family.plan.state.kinds?.[name] !== 'const'
        || writes.get(name)?.length !== 1) return;
      calls.push({ line: node.loc.start.line, start: node.callee.start, end: node.callee.end, token: `${name}(` });
    } });
    result.set(rel, calls);
  }
  return result;
}

// Recognize the split-loader grammar; this reader never emits or repairs it.
function loaderMatches(ast, entry, state, members) {
  const specifier = file => {
    const relative = path.posix.relative(path.posix.dirname(entry), file).replace(/\.js$/, '');
    return relative.startsWith('.') ? relative : `./${relative}`;
  };
  const body = ast.body.filter(node => !node.directive);
  if (body[0]?.type === 'IfStatement') {
    const guard = JSON.parse(shape(body.shift()));
    const owned = guard.consequent?.body?.[0]?.declarations?.[0]?.init;
    if (owned?.type !== 'ArrayExpression' || owned.elements.length !== members.length + 1
      || owned.elements.some((node, index) => node.type !== 'CallExpression' || memberName(node.callee) !== 'resolve'
        || node.callee.object.name !== 'require' || node.arguments.length !== 1
        || node.arguments[0].value !== specifier([state, ...members][index]))) return false;
    owned.elements = [];
    const grammar = parse(`if (typeof require.resolve === 'function' && require.cache) {
      const __splitOwned = [];
      const __splitCached = require.cache[__splitOwned[0]];
      const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
      if (__splitOwner && __splitOwner !== module) {
        for (const file of __splitOwned) delete require.cache[file];
      }
    }`).body[0];
    if (shape(guard) !== shape(grammar)) return false;
  }
  const expected = parse(`const S = require(${JSON.stringify(specifier(state))});
    S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
    ${members.map(file => `require(${JSON.stringify(specifier(file))});`).join('\n')}`);
  return shape(body) === shape(expected.body);
}

function validateFamily(root, manifest, manifestOwners) {
  const planRel = `lint/split-plans/${manifest.entry.replace(/\//g, '-').replace(/\.js$/, '')}.json`;
  const raw = readMember(root, planRel), plan = JSON.parse(raw);
  if (manifest.version !== 1 || plan.version !== 1 || manifest.kind !== 'cjs' || plan.kind !== 'cjs'
    || manifest.entry !== plan.entry || digest(raw) !== manifest.planSha256 || !/^[a-f0-9]{64}$/.test(plan.sourceSha256)) {
    throw new Error(`main-thread split: stale or mismatched plan ${manifest.entry}`);
  }
  const layout = plan.layout;
  if (!layout || !safeRel(layout.dir) || layout.parts !== 'parts' || layout.init !== 'init' || layout.state !== 'state.js'
    || !Array.isArray(plan.parts) || !Array.isArray(plan.init)) throw new Error('main-thread split: unsupported layout');
  const parts = plan.parts.map(part => ({ id: part.id })), inits = plan.init.map(init => ({ id: init.id }));
  if (![...parts, ...inits].every(part => typeof part.id === 'string' && /^[A-Za-z0-9_-]+$/.test(part.id))) throw new Error('main-thread split: unsafe container');
  const state = `${layout.dir}/state.js`;
  const files = [plan.entry, state, ...parts.map(part => `${layout.dir}/parts/${part.id}.js`), ...inits.map(init => `${layout.dir}/init/${init.id}.js`)];
  if (new Set(files).size !== files.length || JSON.stringify(files) !== JSON.stringify(manifest.files) || manifest.state !== state
    || files.some(file => manifestOwners.get(file) !== 1)) throw new Error('main-thread split: ambiguous member ownership');
  const sources = new Map(files.map(file => [file, readMember(root, file)]));
  const actual = [];
  function collect(dir) {
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${item.name}`;
      if (item.isSymbolicLink()) throw new Error('main-thread split: symlink member');
      if (item.isDirectory()) collect(rel);
      else if (item.name.endsWith('.js')) actual.push(rel);
    }
  }
  collect(layout.dir);
  // Ordinary helpers may predate the split in the same directory. They gain no
  // ownership here. An extra state importer would escape the closed family.
  for (const extra of actual.filter(file => !files.includes(file))) {
    let importsState = false;
    walkAst.simple(parse(readMember(root, extra)), { CallExpression(node) {
      const specifier = requirePath(node);
      if (specifier?.startsWith('.') && path.posix.normalize(path.posix.join(path.posix.dirname(extra), specifier)).replace(/\.js$/, '') === state.replace(/\.js$/, '')) importsState = true;
    } });
    if (importsState) throw new Error(`main-thread split: unclaimed physical member imports state: ${extra}`);
  }
  if (shape(parse(sources.get(state))) !== shape(parse("'use strict'; module.exports = Object.create(null);"))) throw new Error('main-thread split: changed state object');
  const entryAst = parse(sources.get(plan.entry));
  if (!loaderMatches(entryAst, plan.entry, state, files.slice(2))) throw new Error(`main-thread split: changed loader ${plan.entry}`);
  return { entry: plan.entry, state, plan, sources };
}

function splitSites(projectRoot) {
  const root = repositoryRoot(projectRoot), calls = new Map(), files = [], heavyFiles = new Set();
  if (!root) return { calls, files, heavyFiles };
  const prefix = `${posix(path.relative(root, projectRoot))}/`;
  const manifests = fs.readdirSync(path.join(root, 'lint', 'split-manifests')).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readMember(root, `lint/split-manifests/${name}`)));
  const owners = new Map();
  for (const manifest of manifests) for (const file of manifest.files || []) owners.set(file, (owners.get(file) || 0) + 1);
  for (const manifest of manifests) {
    if (manifest.kind !== 'cjs' || !manifest.entry?.startsWith(prefix)) continue;
    const entry = manifest.entry.slice(prefix.length);
    if (!(entry === 'db.js' || entry === 'server.js' || entry.startsWith('lib/') || /^api-[^/]+\.js$/.test(entry))) continue;
    const api = /^api-[^/]+\.js$/.test(entry);
    const sources = new Map((manifest.files || []).map(file => [file, readMember(root, file)]));
    if (!api && ![...sources.values()].some(source => source.includes('child_process'))) continue;
    const plan = JSON.parse(readMember(root, `lint/split-plans/${manifest.entry.replace(/\//g, '-').replace(/\.js$/, '')}.json`));
    const moved = qualifiedCalls({ entry: manifest.entry, state: manifest.state, plan, sources });
    // Existing physical lib/server/db discovery needs no new binding authority.
    // Validate the closed ABI only when adding API members or qualifying a moved call.
    if (!api && ![...moved.values()].some(sites => sites.length)) continue;
    const family = validateFamily(root, manifest, owners);
    for (const file of family.sources.keys()) files.push(path.join(root, file));
    for (const [file, sites] of moved) {
      calls.set(path.join(root, file), sites);
      if (api) heavyFiles.add(path.join(root, file));
    }
  }
  return { calls, files, heavyFiles };
}


// The synchronous landing library
// (lib/landing/{git,config,sync}.js) is CLI-only. A scanned main-thread file may
// require one of those modules only with a reviewed `cliOnlyModules.requirers` row
// naming the same root-relative file + module and a non-periodic cadence; the row
// exists so a new server-side requirer cannot appear unreviewed (the program
// watchdog did exactly that and periodically froze the main thread).
const CLI_ONLY_CADENCES = new Set(['boot', 'request', 'memoised', 'pure']);
const REQUIRE_CALL_RE = /\brequire\s*\(/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function isDedicatedWorkerEntrypoint(file) {
  let source = '';
  try { source = readLintSource(file); } catch { return false; }
  const importsWorkerThreads = /require\(\s*['"](?:node:)?worker_threads['"]\s*\)/.test(source);
  const ownsParentPort = /\bparentPort\.(?:on|once|postMessage)\s*\(/.test(source);
  const exportsRuntimeApi = /\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(source);
  const workerOnlyBranch = /\bisMainThread\s*===\s*false\b|\b!isMainThread\b/.test(source);
  return (importsWorkerThreads && ownsParentPort && !exportsRuntimeApi) || (workerOnlyBranch && !exportsRuntimeApi);
}

// `lintRoot` is the PACKAGE root to scan (this file's own `ROOT` by default): the parameter is
// deliberately not named `root`, because the export transform reads that name as a
// tools-repo root it cannot resolve in this file and rewrites the sibling literal to `tools/lib`
// (path-literals-rules.js `JS_ROOT_VARS`), which points the exported lint at a directory the CTM
// package does not have.
function targetFiles(lintRoot = ROOT, owned = splitSites(lintRoot)) {
  const files = [path.join(lintRoot, 'server.js'), path.join(lintRoot, 'db.js')];
  for (const entry of fs.readdirSync(lintRoot, { withFileTypes: true })) {
    if (entry.isFile() && /^api-.*\.js$/.test(entry.name)) files.push(path.join(lintRoot, entry.name));
  }
  const libDir = path.join(lintRoot, 'lib');
  if (fs.existsSync(libDir)) files.push(...walk(libDir));
  // (server.js domain split): extracted domain modules live under server/,
  // sibling to lib/ — scanned the same way so a strangler-fig move can re-home its
  // main-thread exemption keys onto an active site instead of leaving them stale.
  const serverDir = path.join(lintRoot, 'server');
  if (fs.existsSync(serverDir)) files.push(...walk(serverDir));
  // The native DB loader has a physical family too; moving a checked access must retain coverage.
  const dbDir = path.join(lintRoot, 'db');
  if (fs.existsSync(dbDir)) files.push(...walk(dbDir));
  return [...new Set([...files, ...owned.files])].filter(file => fs.existsSync(file) && !isLinkSectionFile(file) && !isDedicatedWorkerEntrypoint(file));
}

function relativePath(value) {
  return String(value).split(path.sep).join('/');
}

// Relative require() specifiers in code. maskNonCode() blanks comment bodies and
// string contents, so a commented-out or quoted require is not a site; the specifier
// itself is a string, so it is read back from the raw source at the offsets
// maskNonCode() preserves.
function relativeRequires(source) {
  const code = maskNonCode(source);
  const specifiers = [];
  REQUIRE_CALL_RE.lastIndex = 0;
  let match;
  while ((match = REQUIRE_CALL_RE.exec(code))) {
    const specifier = source.slice(match.index + match[0].length).match(/^\s*(['"])(\.[^'"]*)\1/);
    if (specifier) specifiers.push(specifier[2]);
  }
  return specifiers;
}

// Node resolution for the specifier forms this repo uses: an explicit extension is
// taken as-is, otherwise `<base>.js` and then the directory's index.js.
function resolveRequirePath(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  if (path.extname(base)) return base;
  if (fs.existsSync(`${base}.js`)) return `${base}.js`;
  const indexFile = path.join(base, 'index.js');
  if (fs.existsSync(indexFile)) return indexFile;
  return `${base}.js`;
}

// `lintRoot` is optional so fixtures (CTM_MAIN_THREAD_LINT_ROOT) can read their own
// ledger; every existing caller passes no argument and keeps EXEMPTIONS_PATH/ROOT.
function readExemptions(lintRoot = ROOT) {
  const exemptions = new Map();
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(lintRoot, 'lib', 'main-thread-lint-exemptions.json'), 'utf8'));
  } catch (error) {
    return { exemptions, errors: [`cannot read exemption ledger: ${error.message}`] };
  }
  if (!Array.isArray(parsed.entries)) return { exemptions, errors: ['exemption ledger entries must be an array'] };
  for (const [index, entry] of parsed.entries.entries()) {
    const key = typeof entry?.key === 'string' ? entry.key : '';
    const justification = typeof entry?.justification === 'string' ? entry.justification.trim() : '';
    if (!key) {
      errors.push(`exemption ${index + 1} missing key`);
      continue;
    }
    if (exemptions.has(key)) {
      errors.push(`duplicate exemption key: ${key}`);
      continue;
    }
    exemptions.set(key, justification);
  }
  return { exemptions, errors };
}

// `cliOnlyModules` is optional: a fixture root (or a legacy ledger) without it
// makes the rule a no-op, so existing fixture roots keep passing.
function readCliOnlyModules(lintRoot = ROOT) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(lintRoot, 'lib', 'main-thread-lint-exemptions.json'), 'utf8'));
  } catch {
    // An unreadable ledger is already reported as a failure by readExemptions();
    // the rule has no allowlist to apply, so it adds nothing.
    return null;
  }
  const config = parsed?.cliOnlyModules;
  if (!config || typeof config !== 'object') return null;
  const modules = new Set(
    (Array.isArray(config.modules) ? config.modules : []).map(relativePath),
  );
  const requirers = (Array.isArray(config.requirers) ? config.requirers : []).map(row => ({
    file: typeof row?.file === 'string' ? relativePath(row.file) : '',
    module: typeof row?.module === 'string' ? relativePath(row.module) : '',
    cadence: typeof row?.cadence === 'string' ? row.cadence : '',
    justification: typeof row?.justification === 'string' ? row.justification.trim() : '',
  }));
  return { modules, requirers };
}

function lintCliOnlyRequires(lintRoot, { modules, requirers }) {
  const failures = [];
  const active = new Set();
  for (const file of targetFiles(lintRoot)) {
    const rel = relativePath(path.relative(lintRoot, file));
    // The library's own modules requiring each other is not a main-thread reach;
    // lib/landing is the CLI-only library itself.
    if (rel.startsWith('lib/landing/')) continue;
    for (const specifier of relativeRequires(fs.readFileSync(file, 'utf8'))) {
      const moduleRel = relativePath(path.relative(lintRoot, resolveRequirePath(file, specifier)));
      if (modules.has(moduleRel)) active.add(`${rel}\t${moduleRel}`);
    }
  }
  for (const key of active) {
    const [file, moduleRel] = key.split('\t');
    if (requirers.some(row => row.file === file && row.module === moduleRel)) continue;
    failures.push(`cli-only-require: ${file} requires ${moduleRel} — synchronous git on the server main thread; use lib/program/main-divergence.js or process-launch, or add a reviewed requirers row`);
  }
  for (const row of requirers) {
    if (!CLI_ONLY_CADENCES.has(row.cadence)) {
      failures.push(`cli-only-requirers row ${row.file} requires ${row.module}: cadence ${row.cadence} is not allowed (expected boot|request|memoised|pure)`);
    } else if (!row.justification) {
      failures.push(`cli-only-requirers row ${row.file} requires ${row.module}: missing justification for a reviewed cli-only requirer`);
    }
    if (!active.has(`${row.file}\t${row.module}`)) {
      failures.push(`stale cli-only-requirers row no longer names an active require: ${row.file} requires ${row.module}`);
    }
  }
  return failures;
}

// Preserve line/column positions while removing comments and string contents.
// Process-launch names such as `exec` are common RegExp methods and prose, so
// scanning raw source would create false positives that weaken the gate.
function maskNonCode(source) {
  const out = source.split('');
  let state = 'code';
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line-comment') {
      if (ch === '\n') state = 'code';
      else out[i] = ' ';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
        state = 'code';
      } else if (ch !== '\n') out[i] = ' ';
      continue;
    }
    if (state !== 'code') {
      if (ch === '\n') {
        escaped = false;
        if (state === 'single' || state === 'double') state = 'code';
        continue;
      }
      out[i] = ' ';
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if ((state === 'single' && ch === "'")
        || (state === 'double' && ch === '"')
        || (state === 'template' && ch === '`')) state = 'code';
      continue;
    }
    if (ch === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 1;
      state = 'line-comment';
    } else if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 1;
      state = 'block-comment';
    } else if (ch === "'") {
      out[i] = ' ';
      state = 'single';
    } else if (ch === '"') {
      out[i] = ' ';
      state = 'double';
    } else if (ch === '`') {
      out[i] = ' ';
      state = 'template';
    }
  }
  return out.join('');
}

function processLaunchAliases(source) {
  const marker = 'CP_MODULE';
  const marked = source.replace(/(['"])(?:node:)?child_process\1/g, (match) => (
    marker + ' '.repeat(Math.max(0, match.length - marker.length))
  ));
  const code = maskNonCode(marked);
  const functions = new Set();
  const objects = new Set();
  const addBindings = (bindings) => {
    for (const binding of String(bindings || '').split(',')) {
      const match = binding.trim().match(/^(exec|execFile|spawn|fork)(?:\s*(?::|as)\s*([A-Za-z_$][\w$]*))?$/);
      if (match) functions.add(match[2] || match[1]);
    }
  };
  for (const match of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s*\\{([^}]+)\\}\\s*=\\s*require\\(\\s*${marker}\\s*\\)`, 'g'))) {
    addBindings(match[1]);
  }
  for (const match of code.matchAll(new RegExp(`\\bimport\\s*\\{([^}]+)\\}\\s*from\\s*${marker}`, 'g'))) {
    addBindings(match[1]);
  }
  for (const match of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*${marker}\\s*\\)`, 'g'))) {
    objects.add(match[1]);
  }
  for (const match of code.matchAll(new RegExp(`\\bimport\\s*\\*\\s*as\\s*([A-Za-z_$][\\w$]*)\\s*from\\s*${marker}`, 'g'))) {
    objects.add(match[1]);
  }
  for (const match of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*${marker}\\s*\\)\\.(exec|execFile|spawn|fork)`, 'g'))) {
    functions.add(match[1]);
  }
  // `X = promisify(Y)` / `X = util.promisify(Y)` where Y is
  // a launcher binding of child_process is an ALIAS of Y, so `X(` is the same native fork. This is
  // the blind spot the ratchet shipped with (`BARE_PROCESS_LAUNCH_RE` cannot see `execFileAsync(`):
  // lib/fleet-resolver-tick.js's `execFileAsync = promisify(execFile)` and
  // lib/program/attention-sweeps.js's promisified launcher were invisible, so this class of site shipped
  // un-ledgered. Runs AFTER the binding reads above: only a name already known to be a launcher
  // (`functions`) or a child_process namespace (`objects`, via `alias.execFile`) is an alias.
  // Deliberately NOT covered (the count stays a floor): the fully inline
  // `require('util').promisify(require('child_process').execFile)` — the call site has no bound
  // name to count, and widening to inline expressions is a separate rule.
  const launcherMember = `(?:${LAUNCHER_NAMES.join('|')})`;
  for (const match of code.matchAll(new RegExp(
    `\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:[A-Za-z_$][\\w$]*\\s*\\.\\s*)?promisify\\s*\\(\\s*([A-Za-z_$][\\w$]*)(\\s*\\.\\s*${launcherMember})?\\s*\\)`, 'g'))) {
    const [, alias, target, member] = match;
    if (member) {
      if (objects.has(target)) functions.add(alias);
    } else if (functions.has(target)) {
      functions.add(alias);
    }
  }
  return { functions, objects };
}

// The native-launch ratchet.
// On Linux libuv forks the whole 3-4 GB CTM main process for any child_process
// launch from the server main thread, so "it is asynchronous" is not free. Every
// process-launch site is already ledgered (kind `process-launch`); this ratchet
// additionally counts the EXEMPTED sites whose launcher is bound to node's
// child_process and fails when that count exceeds the checked-in ceiling.
//
// Classification reuses processLaunchAliases() (the file's existing binding
// reader) instead of a second AST pass:
//   native   — a bare callee name bound from require('child_process'|'node:child_process')
//              (destructured or `x = require(...).execFile`), or `<obj>.<fn>(` whose
//              object is child_process/childProcess/cp or an alias of the module;
//   brokered — everything else, including `pty.*(` (node-pty) and lib/process-launch.
//
// KNOWN UNDER-COUNT: a bare `execFile(` that is really a
// function PARAMETER defaulting to the native launcher binds from nowhere the aliases
// reader sees, so it counts brokered — e.g. lib/fleet-update.js
// `_spawnFleetApplyDetached(..., execFileImpl: execFile = defaultExecFile)`. Parameter
// defaults are not resolved; the count is a floor, never inflated.
//
// On a reference tree, most exempted process-launch sites are natively launched; a few
// further sites are natively launched but written as an inline member
// access — `require('child_process').execFile(...)` / `.spawn(...)` in
// server/approvals.js:137, server/parts/12-golive-preflight.js:252 and
// db/parts/16-create-backup.js:258 — and count brokered, because the brief's rule
// reads the qualified object as `require(...)` rather than a child_process alias.
// Those are the only such sites today; widening the rule would put the first
// ceiling at 54.
const NATIVE_LAUNCH_OBJECTS = new Set(['child_process', 'childProcess', 'cp']);
const NATIVE_LAUNCH_CEILING_REL = 'lint/main-thread-native-launch-ceiling.json';

function classifyLaunchSite(source, token) {
  const callee = String(token || '').replace(/\s*\(\s*$/, '').trim();
  if (!callee) return 'brokered';
  const { functions, objects } = processLaunchAliases(source);
  const dot = callee.lastIndexOf('.');
  if (dot === -1) return functions.has(callee) ? 'native' : 'brokered';
  const object = callee.slice(0, dot);
  return NATIVE_LAUNCH_OBJECTS.has(object) || objects.has(object) ? 'native' : 'brokered';
}

function readNativeLaunchCeiling(lintRoot = ROOT) {
  const file = path.join(lintRoot, NATIVE_LAUNCH_CEILING_REL);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { ceiling: null, error: `${relativePath(path.relative(lintRoot, file))} is missing or unreadable (${error.message}): create it with { "ceiling": <measured native launch count> }` };
  }
  if (!Number.isInteger(parsed?.ceiling) || parsed.ceiling < 0) {
    return { ceiling: null, error: `${relativePath(path.relative(lintRoot, file))} must hold a non-negative integer "ceiling"` };
  }
  return { ceiling: parsed.ceiling, error: null };
}

// Count exempted process-launch sites launched natively, and compare the count with
// the ceiling. Pure apart from reading the site files and the ceiling; returns
// { count, ceiling, failures, notice } so callers (and fixtures) can assert without
// spawning this CLI.
function nativeLaunchCeiling(lintRoot = ROOT, sites = null, exemptions = null) {
  const resolvedSites = sites || scan(lintRoot);
  const resolvedExemptions = exemptions || readExemptions(lintRoot).exemptions;
  const sources = new Map();
  let count = 0;
  for (const site of resolvedSites) {
    if (site.kind !== 'process-launch' || !resolvedExemptions.has(site.key)) continue;
    if (!sources.has(site.rel)) sources.set(site.rel, fs.readFileSync(path.join(lintRoot, site.rel), 'utf8'));
    if (classifyLaunchSite(sources.get(site.rel), site.token) === 'native') count += 1;
  }
  const { ceiling, error } = readNativeLaunchCeiling(lintRoot);
  if (error) return { count, ceiling: null, failures: [error], notice: null };
  if (count > ceiling) {
    return {
      count,
      ceiling,
      failures: [`native process-launch exemptions ${count} exceed ceiling ${ceiling} (packages/ctm/lint/main-thread-native-launch-ceiling.json): launch through lib/process-launch instead, or lower another native site first`],
      notice: null,
    };
  }
  return { count, ceiling, failures: [], notice: count < ceiling ? `[main-thread-lint] native launch ceiling can drop to ${count}` : null };
}

function escapedAlternation(values) {
  return [...values].map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
}

function scanFile(file, movedCalls = [], qualifyHeavy = false, lintRoot = ROOT) {
  const rel = path.relative(lintRoot, file);
  const source = readLintSource(file);
  const lines = source.split(/\r?\n/);
  const codeLines = maskNonCode(source).split(/\r?\n/);
  const aliases = processLaunchAliases(source);
  const functionAliases = new Set([...aliases.functions].filter(name => !['exec', 'execFile', 'spawn', 'fork'].includes(name)));
  const objectAliases = new Set([...aliases.objects].filter(name => !['child_process', 'childProcess', 'cp', 'pty'].includes(name)));
  const aliasFunctionPattern = escapedAlternation(functionAliases);
  const aliasObjectPattern = escapedAlternation(objectAliases);
  const processPatterns = [BARE_PROCESS_LAUNCH_RE, QUALIFIED_PROCESS_LAUNCH_RE];
  if (aliasFunctionPattern) processPatterns.push(new RegExp(`(?<![\\w$.])(?:${aliasFunctionPattern})\\s*\\(`, 'g'));
  if (aliasObjectPattern) processPatterns.push(new RegExp(`\\b(?:${aliasObjectPattern})\\.(?:exec|execFile|spawn|fork)\\s*\\(`, 'g'));
  const sites = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const { re, kind, codeOnly } of [
      { re: SYNC_CALL_RE, kind: 'sync-api' },
      { re: HEAVY_IMPORT_RE, kind: 'heavy-import' },
      { re: MAIN_DB_STATEMENT_RE, kind: 'main-db-statement', codeOnly: true },
    ]) {
      re.lastIndex = 0;
      let match;
      const scanLine = codeOnly ? (codeLines[i] || '') : line;
      while ((match = re.exec(scanLine))) {
        const text = line.trim().replace(/\s+/g, ' ');
        sites.push({
          key: `${rel}\t${kind}\t${match[0]}\t${text}`,
          rel,
          line: i + 1,
          kind,
          token: match[0],
          text,
        });
      }
    }
    const codeLine = codeLines[i] || '';
    JSON_PARSE_VARIABLE_RE.lastIndex = 0;
    let jsonMatch;
    while ((jsonMatch = JSON_PARSE_VARIABLE_RE.exec(codeLine))) {
      if (!HOT_JSON_VARIABLE_RE.test(jsonMatch[1])) continue;
      const text = line.trim().replace(/\s+/g, ' ');
      sites.push({
        key: `${rel}\thot-json-parse\t${jsonMatch[0]}\t${text}`,
        rel,
        line: i + 1,
        kind: 'hot-json-parse',
        token: jsonMatch[0],
        text,
      });
    }
    for (const re of processPatterns) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(codeLine))) {
        const text = line.trim().replace(/\s+/g, ' ');
        sites.push({
          key: `${rel}\tprocess-launch\t${match[0]}\t${text}`,
          rel,
          line: i + 1,
          kind: 'process-launch',
          token: match[0],
          text,
        });
      }
    }
  }
  for (const call of movedCalls) {
    const text = lines[call.line - 1].trim().replace(/\s+/g, ' ');
    const key = `${rel}\tprocess-launch\t${call.token}\t${text}`;
    if (!sites.some(site => site.key === key && site.line === call.line)) sites.push({ key, rel, line: call.line, kind: 'process-launch', token: call.token, text, relocatedAlias: true });
  }
  // Rebases literal imports. Resolve the executable call's actual target;
  // raw legacy rows above keep their existing spelling and behavior.
  if (qualifyHeavy && (source.includes('cursor-conversation-store') || source.includes('jsonl-conversation-parser'))) {
    const ast = acorn.parse(source, { ecmaVersion: 'latest', allowHashBang: true, locations: true });
    let shadowed = false;
    walkAst.full(ast, node => {
      if (declared(node).includes('require')
        || (node.type === 'AssignmentExpression' && bindingNames(node.left).includes('require'))
        || (['ForOfStatement', 'ForInStatement'].includes(node.type) && bindingNames(node.left).includes('require'))
        || (node.type === 'UpdateExpression' && node.argument.name === 'require')) shadowed = true;
    });
    if (!shadowed) walkAst.simple(ast, { CallExpression(node) {
      if (node.callee.type !== 'Identifier' || node.callee.name !== 'require' || node.arguments.length !== 1) return;
      const specifier = node.arguments[0].value;
      if (typeof specifier !== 'string' || !specifier.startsWith('.')) return;
      const target = path.resolve(path.dirname(file), specifier).replace(/\.js$/, '');
      if (!['cursor-conversation-store', 'jsonl-conversation-parser'].some(name => target === path.join(ROOT, 'lib', name))) return;
      const token = source.slice(node.start, node.end), line = node.loc.start.line;
      const text = lines[line - 1].trim().replace(/\s+/g, ' ');
      const key = `${rel}\theavy-import\t${token}\t${text}`;
      if (!sites.some(site => site.key === key && site.line === line)) sites.push({ key, rel, line, kind: 'heavy-import', token, text });
    } });
  }
  return sites;
}

// `lintRoot` is optional: fixtures scan their own temp tree; the CLI and
// lib/main-thread-db-burndown.js call it with no argument (ROOT).
function scan(lintRoot = ROOT) {
  const owned = splitSites(lintRoot);
  return targetFiles(lintRoot, owned).flatMap(file => scanFile(file, owned.calls.get(file), owned.heavyFiles.has(file), lintRoot));
}

function readBaseline() {
  try {
    const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    return new Set(Array.isArray(parsed.entries) ? parsed.entries : []);
  } catch {
    return new Set();
  }
}

function writeBaseline() {
  const entries = Array.from(new Set(scan().map(site => site.key))).sort();
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify({
    version: 1,
    description: 'Baseline of pre-existing main-thread sync, heavy-import, and process-launch sites. New sites must be offloaded or ledger-suppressed.',
    entries,
  }, null, 2)}\n`);
  console.log(`[main-thread-lint] wrote ${entries.length} baseline entries to ${path.relative(ROOT, BASELINE_PATH)}`);
}

function lint() {
  const { exemptions, errors } = readExemptions();
  const baseline = readBaseline();
  const failures = [...errors];
  const sites = scan();
  const activeKeys = new Set(sites.map(site => site.key));
  for (const site of sites) {
    if (!exemptions.has(site.key)) failures.push(`${site.rel}:${site.line} new unledgered ${site.kind}: ${site.text}`);
    else if (!exemptions.get(site.key)) failures.push(`${site.rel}:${site.line} missing justification for exemption: ${site.key}`);
  }
  for (const key of exemptions.keys()) {
    if (!activeKeys.has(key)) failures.push(`stale exemption no longer names an active site: ${key}`);
  }
  // The require-level allowlist for the
  // CLI-only synchronous landing library, independent of the per-site sync keys.
  const cliOnly = readCliOnlyModules();
  if (cliOnly) failures.push(...lintCliOnlyRequires(ROOT, cliOnly));
  // Among the exempted process-launch sites, count those whose
  // launcher forks the main process (node child_process) and ratchet that count down.
  const ratchet = nativeLaunchCeiling(ROOT, sites, exemptions);
  failures.push(...ratchet.failures);
  // Independent, unsuppressible AST findings. Keep scan()/legacy keys and baseline consumers
  // unchanged; a ledger entry cannot authorize cold transcript preparation on these main paths.
  for (const relative of ['server.js', 'lib/main-transcript-reads.js', 'lib/session-create/response.js', 'lib/session-jobs.js']) {
    const file = path.join(ROOT, relative);
    if (!fs.existsSync(file)) continue;
    const source = readLintSource(file);
    for (const finding of scanMainTranscriptBoundary(source, relative)) {
      failures.push(`${relative}:${finding.line} main-transcript-boundary: ${finding.reason}`);
    }
  }
  if (failures.length) {
    console.error('[main-thread-lint] failed');
    for (const failure of failures.slice(0, 50)) console.error(`  - ${failure}`);
    if (failures.length > 50) console.error(`  ... ${failures.length - 50} more`);
    process.exit(1);
  }
  if (ratchet.notice) console.log(ratchet.notice);
  console.log(`[main-thread-lint] ok (${exemptions.size} exemptions; ${baseline.size} preserved baseline entries; nativeLaunchExemptions=${ratchet.count} ceiling=${ratchet.ceiling})`);
}

// A DB-lock change added a require()-safe export surface
// (ROOT/scan/readExemptions/EXEMPTIONS_PATH) so lib/main-thread-db-burndown.js
// can reuse this file's canonical scan instead of re-implementing the regexes
// and risking drift. Guarding the CLI invocation behind require.main===module
// is the only change to existing behavior: `node bin/main-thread-lint.js`
// (direct execution, including every existing spawnSync-based test and the
// `npm run lint` script) always has require.main===module, so this is a
// no-op for every current caller.
if (require.main === module) {
  if (process.argv.includes('--write-baseline')) writeBaseline();
  else if (process.argv.includes('--write-exemptions')) {
    console.error('[main-thread-lint] exemptions require explicit owner review; edit the ledger directly');
    process.exit(2);
  }
  else lint();
}

module.exports = {
  ROOT,
  EXEMPTIONS_PATH,
  scan,
  targetFiles,
  readExemptions,
  readBaseline,
  // Exported so tests/main-thread-lint-cli-only-require.test.js can run the
  // require-level allowlist against a fixture root in-process (a tests/ file that
  // spawned this CLI would classify as integration in tools/tier-placement-lint.js).
  readCliOnlyModules,
  lintCliOnlyRequires,
  // The native-launch ratchet, exported so
  // tests/main-thread-lint-native-launch.test.js can run it against a fixture root
  // in-process (a tests/ file that spawned this CLI would classify as integration
  // in tools/tier-placement-lint.js). classifyLaunchSite is the pure classifier.
  classifyLaunchSite,
  nativeLaunchCeiling,
  readNativeLaunchCeiling,
};
