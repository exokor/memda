'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { binScript } = require('../../packages/shared/repo-root');

// The authoritative materializer, admission, and ephemeral source/write lifetime.
const viewOs = require('node:os');
const viewChild = require('node:child_process');
const viewModules = require('node:module');
const viewAcorn = require('acorn');
const viewChannel = require('node:diagnostics_channel').channel('ctm.split-ledgers');
const VIEW_ROOT = path.resolve(__dirname, '..', '..');
const VIEW_POLICY = 'packages/installer/lib/runtime-closure-policy.json';
const VIEW_CTM = require('../lib-repo-layout').projectDirs(VIEW_ROOT).ctm;
const VIEW_CONSTRUCTOR = Object.freeze({});
// Node 25's test runner serializes default integer/string options into child execArgv.
// These exact inert defaults do not enable profiling, tracing, inspectors, or code loading.
const VIEW_NODE_DEFAULTS = new Set([
  '--heap-prof-interval=524288', '--cpu-prof-interval=1000',
  '--test-coverage-functions=0', '--test-coverage-lines=0', '--test-coverage-branches=0',
  '--inspect-publish-uid=stderr,http', '--inspect-port=127.0.0.1:9229', '--test-isolation=process',
  '--v8-pool-size=4', '--trace-event-file-pattern=node_trace.${rotation}.log',
  '--secure-heap-min=2', '--watch-kill-signal=SIGTERM', '--node-snapshot', '--use-largepages=off',
  '--secure-heap=0', '--max-http-header-size=16384', '--network-family-autoselection-attempt-timeout=500',
  '--stack-trace-limit=10', '--heapsnapshot-near-heap-limit=0', '--report-signal=SIGUSR2',
  `--tls-cipher-list=${crypto.constants.defaultCoreCipherList}`,
]);
const VIEW_OUTPUTS = [
  VIEW_CTM + '/lint/silent-catch-baseline.json', VIEW_CTM + '/lint/toast-key-baseline.json',
  VIEW_CTM + '/lint/session-access-baseline.json', VIEW_CTM + '/lint/flag-read-baseline.json',
  VIEW_CTM + '/lint/status-verdict-baseline.json', VIEW_CTM + '/lint/submission-wire-name-baseline.json',
  VIEW_CTM + '/lint/deadline-baseline.json', VIEW_CTM + '/lint/off-protocol-send-baseline.json',
  VIEW_CTM + '/lint/ddl-outside-runner-baseline.json', VIEW_CTM + '/lint/occluding-dom-writer-baseline.json',
  'packages/agent/lint/silent-catch-baseline.json', 'packages/agent/lint/flag-read-baseline.json',
  'packages/agent/lint/ddl-outside-runner-baseline.json', 'lint/layout-literal-baseline.json',
];
const VIEW_COUNT_SHAPES = [
  ['tools/silent-catch-lint.js', VIEW_CTM + '/lint/silent-catch.config.json', VIEW_CTM, true],
  [VIEW_CTM + '/bin/toast-key-lint.js', VIEW_CTM + '/lint/toast-key.config.json', VIEW_CTM, false],
  [VIEW_CTM + '/bin/session-access-lint.js', VIEW_CTM + '/lint/session-access.config.json', VIEW_CTM, false],
  ['tools/flag-lint.js', VIEW_CTM + '/lint/flag-read.config.json', VIEW_CTM, false],
  [VIEW_CTM + '/bin/status-verdict-lint.js', VIEW_CTM + '/lint/status-verdict.config.json', VIEW_CTM, false],
  [VIEW_CTM + '/bin/submission-wire-name-lint.js', null, VIEW_CTM, false],
  [VIEW_CTM + '/bin/deadline-lint.js', VIEW_CTM + '/lint/deadline-lint.config.json', VIEW_CTM, false],
  [VIEW_CTM + '/bin/off-protocol-send-lint.js', null, VIEW_CTM, false],
  ['tools/ddl-outside-runner-lint.js', VIEW_CTM + '/lint/ddl-outside-runner.config.json', VIEW_CTM, false],
  [VIEW_CTM + '/bin/occluding-dom-writer-lint.js', VIEW_CTM + '/lint/occluding-dom-writer.config.json', VIEW_CTM, false],
  ['tools/silent-catch-lint.js', 'packages/agent/lint/silent-catch.config.json', '', true],
  ['tools/flag-lint.js', 'packages/agent/lint/flag-read.config.json', '', false],
  ['tools/ddl-outside-runner-lint.js', 'packages/agent/lint/ddl-outside-runner.config.json', '', false],
  ['tools/layout-literal-lint.js', null, '', false],
];

function viewRelative(rel) {
  return typeof rel === 'string' && rel !== '' && !rel.includes('\\') && !path.posix.isAbsolute(rel)
    && path.posix.normalize(rel) === rel && rel !== '..' && !rel.startsWith('../') && !rel.includes('\0');
}

function viewRecord(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return { mode: stat.mode & 0o7777, link: fs.readlinkSync(file) };
    if (!stat.isFile()) throw new Error('unsupported target entry: ' + file);
    return { mode: stat.mode & 0o7777, bytes: fs.readFileSync(file) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function viewEqual(left, right) {
  return left === right || Boolean(left && right && left.mode === right.mode && left.link === right.link
    && (left.bytes ? right.bytes && left.bytes.equals(right.bytes) : !right.bytes));
}

function viewEnvironment() {
  return JSON.stringify(Object.keys(process.env).sort().map(key => [key, process.env[key]]));
}

function viewInventory(root, current = root, records = new Map(), dependencies = null) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const file = path.join(current, entry.name);
    // Dependencies are linked separately by the existing verifier, never source authority. Keep
    // their namespace entries separately so adding a nearer dependency shadow cannot go unseen.
    if (entry.name === 'node_modules') {
      if (dependencies) dependencies.set(path.relative(root, file), JSON.stringify({
        mode: fs.lstatSync(file).mode, link: entry.isSymbolicLink() ? fs.readlinkSync(file) : null,
        real: fs.realpathSync(file),
      }));
      continue;
    }
    if (entry.isDirectory()) viewInventory(root, file, records, dependencies);
    else records.set(path.relative(root, file).split(path.sep).join('/'), viewRecord(file));
  }
  return records;
}

function viewGitInventory(target) {
  const args = target.staged ? ['ls-files', '--stage', '-z'] : ['ls-tree', '-r', '-z', target.commitSha];
  const raw = viewChild.execFileSync('git', args, { cwd: target.cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return raw.split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    const fields = row.slice(0, tab).split(' ');
    if (target.staged && fields[2] !== '0') throw new Error('unmerged target index');
    return { mode: fields[0], oid: fields[target.staged ? 1 : 2], rel: row.slice(tab + 1) };
  });
}

function viewGitMatches(inventory, records) {
  if (inventory.length !== records.size) return false;
  for (const { mode, oid, rel } of inventory) {
    const record = records.get(rel);
    if (!viewRelative(rel) || !record || !record.bytes || !['100644', '100755'].includes(mode)) return false;
    const blob = crypto.createHash('sha1').update('blob ' + record.bytes.length + '\0').update(record.bytes).digest('hex');
    if (blob !== oid || Boolean(record.mode & 0o111) !== (mode === '100755')) return false;
  }
  return true;
}

// Parse import edges without evaluating target modules. Dynamic loads are refused except the one
// reviewed projection registry site, whose fixed target is separately pinned by config admission.
function viewRequireEdges(text, file) {
  const tree = viewAcorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true,
    allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
  const nodes = [tree], edges = [];
  // The canonical analyzers try the two CTM parser packages together before
  // their root fallback. Both primary imports are independently pinned below;
  // do not require an unused root acorn-walk installation as well.
  const parserFile = ['analyze.js', 'analyze-node-test.js'].some(name => file === path.join(__dirname, name));
  const parserTry = parserFile ? tree.body.find(node => node.type === 'TryStatement') : null;
  const assignments = block => block?.body?.map(node => node.type === 'ExpressionStatement' ? node.expression : null);
  const primary = assignments(parserTry?.block), fallback = assignments(parserTry?.handler?.body?.body?.[0]?.block);
  const parserPair = (values, project) => values?.length === 2 && ['acorn', 'acorn-walk'].every((name, index) => {
    const node = values[index];
    const spec = project ? path.relative(path.dirname(file), path.join(VIEW_ROOT, VIEW_CTM, 'node_modules', name)).split(path.sep).join('/') : name;
    return node?.type === 'AssignmentExpression' && node.operator === '=' && node.left.name === (index ? 'walk' : 'acorn')
      && node.right.type === 'CallExpression' && node.right.callee.name === 'require'
      && node.right.arguments.length === 1 && node.right.arguments[0].value === spec;
  });
  const guardedParser = parserPair(primary, true) && parserPair(fallback, false);
  while (nodes.length) {
    const node = nodes.pop();
    if (node.type === 'ImportExpression') throw new Error('dynamic import: ' + file);
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      const arg = node.arguments[0];
      const staticSpec = require('../test-impact-graph').resolveSpecNode(arg, null);
      if (typeof staticSpec === 'string') {
        const unusedFallback = guardedParser && staticSpec === 'acorn-walk'
          && fallback.some(assignment => assignment.right === node);
        edges.push(unusedFallback ? { spec: staticSpec, project: true } : staticSpec);
      }
      else if (arg?.type === 'CallExpression' && arg.callee.type === 'MemberExpression' && !arg.callee.computed
          && arg.callee.object.name === 'require' && arg.callee.property.name === 'resolve'
          && arg.arguments[0]?.value === 'acorn' && arg.arguments.length === 2) {
        // Canonical tooling resolves acorn through the CTM dependency tree. Both host and target
        // resolutions below must identify that same real module; arbitrary computed loads stay legacy.
        edges.push({ spec: 'acorn', project: true });
      }
      else if (!(file.endsWith('/bin/occluding-dom-writer-lint.js') && arg?.name === 'registryPath')) {
        throw new Error('unknown dynamic load: ' + file);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) nodes.push(...value.filter(child => child && typeof child.type === 'string'));
      else if (value && typeof value.type === 'string') nodes.push(value);
    }
  }
  return edges;
}

// A split part binds `require` to the seam (`const require = srv.$require`, whose
// `$require: Module.createRequire(entryFilename)` in packages/shared/module-link.js resolves
// relative specifiers from the split ENTRY's directory, not the part's own). A tool copy that
// resolved them from the part's directory dropped the entry-dir siblings the part really loads --
// `require('./forwarded-require-sites')` in tools/test-impact-graph/part-01.js missed
// tools/forwarded-require-sites.js, and the copied runtime then failed `Cannot find module
// './forwarded-require-sites'`. `seamBaseFor` names that entry (the nearest `<dir>.js` above the
// part); `resolveWithSeam` falls back to it only when the part's own base misses, so a file that
// does not bind the seam keeps node's ordinary resolution.
function seamBaseFor(file) {
  let dir = path.dirname(file);
  while (dir.startsWith(VIEW_ROOT + path.sep)) {
    if (fs.existsSync(dir + '.js')) return dir + '.js';
    dir = path.dirname(dir);
  }
  return null;
}

function resolveWithSeam(base, seamBase, spec, options) {
  try {
    return viewModules.createRequire(base).resolve(spec, options);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !seamBase || !spec.startsWith('.')) throw error;
    return viewModules.createRequire(seamBase).resolve(spec, options);
  }
}

class LedgerTarget {
  #records; #tools = new Map(); #journal = []; #surfaces = null; #scanner;
  #items = []; #next = 0; #active = null; #closed = false; #broken = false;
  #outputs = new Set(); #children = []; #identity; #dependencies = [];
  #authoritative; #disposition;
  #digests = new Map(); #versions = new Map(); #gitInventory; #prepared = false;
  #toolVisits = new Set();
  #dependencyEntries = new Map();
  #parentLedgers; #seeded = new Set();
  constructor(root, target, inventory, authority) {
    if (authority !== VIEW_CONSTRUCTOR) {
      const error = new Error('ledger target unusable: capability must be minted by the materializer');
      error.code = 'ERR_LEDGER_TARGET_UNUSABLE';
      throw error;
    }
    Object.defineProperty(this, 'root', { value: root, enumerable: true });
    Object.defineProperty(this, 'target', { value: Object.freeze({ ...target, cwd: path.resolve(target.cwd) }) });
    this.#gitInventory = JSON.stringify(inventory);
    this.#records = viewInventory(root);
    this.#parentLedgers = new Set(require('./ledgers').candidateLedgers(VIEW_ROOT));
    this.#authoritative = viewGitMatches(inventory, this.#records);
    this.#disposition = { mode: 'legacy', reason: 'not prepared' };
    this.#identity = { execPath: process.execPath, version: process.version, platform: process.platform, arch: process.arch,
      env: viewEnvironment(), argv: JSON.stringify(process.execArgv), cwd: fs.realpathSync(process.cwd()), root: fs.realpathSync(root) };
  }
  static authentic(value) { return value !== null && typeof value === 'object' && #records in value; }
  get disposition() { return this.#disposition; }
  #check(root = this.root) {
    if (!(this instanceof LedgerTarget) || this.#closed || this.#broken || root !== this.root) {
      throw this.fail('closed, foreign, or unusable capability');
    }
    if (process.execPath !== this.#identity.execPath || process.version !== this.#identity.version
        || process.platform !== this.#identity.platform || process.arch !== this.#identity.arch) throw this.fail('Node identity drift');
    if (viewEnvironment() !== this.#identity.env || JSON.stringify(process.execArgv) !== this.#identity.argv) throw this.fail('environment/Node options drift');
    try {
      if (fs.realpathSync(process.cwd()) !== this.#identity.cwd || fs.realpathSync(this.root) !== this.#identity.root) throw this.fail('root/cwd shadow drift');
    } catch (error) {
      if (error.code === 'ERR_LEDGER_TARGET_UNUSABLE') throw error;
      throw this.fail(error.message);
    }
  }
  fail(reason) {
    this.#broken = true;
    const error = new Error('ledger target unusable: ' + reason);
    error.code = 'ERR_LEDGER_TARGET_UNUSABLE';
    return error;
  }
  seed(rel, bytes) {
    this.#check();
    if (this.#prepared) throw this.fail('parent reset after preparation');
    if (!viewRelative(rel) || !this.#parentLedgers.has(rel)) throw this.fail('not a canonical parent ledger: ' + rel);
    if (this.#seeded.has(rel)) throw this.fail('duplicate parent ledger reset: ' + rel);
    const destination = path.join(this.root, rel);
    for (let dir = path.dirname(destination); dir !== this.root; dir = path.dirname(dir)) {
      if (!fs.existsSync(dir)) continue;
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw this.fail('escaped parent ledger directory');
    }
    const before = viewRecord(destination);
    if (before?.link || !viewEqual(before, this.#records.get(rel) || null)) throw this.fail('parent ledger drift: ' + rel);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes);
    this.#records.set(rel, viewRecord(destination));
    this.#seeded.add(rel);
  }
  #pin(file, targetFile = null) {
    const record = viewRecord(file);
    if (!record?.bytes) throw new Error('missing or linked tool: ' + file);
    if (targetFile && !viewEqual(record, viewRecord(targetFile))) {
      // Known JS/JSON tools are read by Node, not executed as native programs. Bind each
      // target/host mode independently; identical source need not share executable bits.
      const actual = viewRecord(targetFile);
      if (!actual?.bytes || !record.bytes.equals(actual.bytes)) {
        throw new Error('changed tool/config: ' + targetFile);
      }
    }
    this.#tools.set(file, record);
    if (targetFile) this.#tools.set(targetFile, viewRecord(targetFile));
    return record;
  }
  #toolClosure(file, target = null) {
    const real = fs.realpathSync(file);
    this.#dependencies.push([file, real]);
    const key = JSON.stringify([real, target]);
    if (this.#toolVisits.has(key)) return;
    this.#toolVisits.add(key);
    const record = this.#pin(real, target);
    if (path.extname(real) === '.json') return;
    if (!/\.[cm]?js$/.test(real)) throw new Error('unknown native tool: ' + real);
    const seamBase = /\$require\b/.test(record.bytes.toString('utf8')) ? seamBaseFor(real) : null;
    const targetSeamBase = seamBase && target ? path.join(this.root, path.relative(VIEW_ROOT, seamBase)) : null;
    for (const edge of viewRequireEdges(record.bytes.toString('utf8'), real)) {
      const spec = typeof edge === 'string' ? edge : edge.spec;
      if (viewModules.isBuiltin(spec)) continue;
      const options = edge.project ? { paths: [path.join(VIEW_ROOT, VIEW_CTM)] } : undefined;
      const resolved = resolveWithSeam(real, seamBase, spec, options);
      const relative = path.relative(VIEW_ROOT, resolved);
      const inRepo = !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      const targetDependency = target && inRepo ? path.join(this.root, relative) : null;
      if (target) {
        const targetOptions = edge.project ? { paths: [path.join(this.root, VIEW_CTM)] } : undefined;
        const actual = resolveWithSeam(target, targetSeamBase, spec, targetOptions);
        const expected = targetDependency || resolved;
        // A workspace specifier (`@memda/ctm/...`) resolves through the borrowed `node_modules`
        // link, which points at the host install rather than the mirrored copy, so `actual` names
        // the HOST file. Both spellings name the same module; the recursion's #pin still proves
        // the mirror carries it byte-for-byte, and a genuinely foreign resolution is neither.
        const mirror = fs.existsSync(expected) ? fs.realpathSync(expected) : null;
        const actualReal = fs.realpathSync(actual);
        if (actualReal !== mirror && actualReal !== fs.realpathSync(resolved)) throw new Error('foreign dependency resolution: ' + actual);
        this.#dependencies.push([actual, fs.realpathSync(actual)]);
      }
      this.#toolClosure(resolved, targetDependency);
    }
  }
  #json(rel) {
    const record = this.#records.get(rel);
    return record?.bytes ? JSON.parse(record.bytes.toString('utf8')) : null;
  }
  #nativeOptions() {
    if (process.env.NODE_PATH || process.env.LD_PRELOAD || process.env.DYLD_INSERT_LIBRARIES) throw new Error('unknown native/plugin load environment');
    const preloads = ['packages/shared/network/external-network-guard.js', 'tools/test-exit-tripwire.js',
      'packages/shared/live-data-shield.cjs',
      VIEW_CTM + '/lib/hermetic-agent-child-process-preload.js', VIEW_CTM + '/tests/env-guard.js']
      .map(rel => path.join(VIEW_ROOT, rel));
    // Only the existing runner's fixed preloads and observation flags are admitted. Quoted or
    // otherwise unfamiliar option forms conservatively select whole-invocation legacy.
    const unknown = [];
    for (const option of [...(process.env.NODE_OPTIONS || '').split(/\s+/).filter(Boolean), ...process.execArgv]) {
      if (option.startsWith('--require=') && preloads.includes(option.slice('--require='.length))) {
        this.#toolClosure(option.slice('--require='.length));
      } else if (!VIEW_NODE_DEFAULTS.has(option) && option !== '--report-on-signal' && !/^--report-(?:directory|dir)=\S+$/.test(option)
          && option !== '--test' && !/^--test-(?:concurrency|timeout)=\d+$/.test(option) && option !== '--test-reporter=tap') {
        unknown.push(option);
      }
    }
    if (unknown.length) throw new Error('unknown native/plugin option: ' + unknown.join(', '));
  }
  #countConfig(rel, config) {
    const host = this.#pin(path.join(VIEW_ROOT, rel));
    const canonical = JSON.parse(host.bytes.toString('utf8'));
    const authority = document => {
      const copy = { ...document };
      if (rel === VIEW_CTM + '/lint/ddl-outside-runner.config.json') {
        // Parent-ledger reset and the sanctioned-owner companion move these ordered data fields. They neither
        // load code nor choose a scan/output root. Every other configuration field stays pinned.
        if (!Array.isArray(copy.sanctioned) || copy.sanctioned.some(pattern => !viewRelative(pattern))
            || !copy._sanctioned_notes || Array.isArray(copy._sanctioned_notes)
            || typeof copy._sanctioned_notes !== 'object'
            || Object.entries(copy._sanctioned_notes).some(([key, note]) => !viewRelative(key) || typeof note !== 'string')) {
          throw new Error('unsupported DDL configuration data');
        }
        delete copy.sanctioned;
        delete copy._sanctioned_notes;
      }
      return JSON.stringify(copy);
    };
    if (authority(config) !== authority(canonical)) throw new Error('changed count configuration authority: ' + rel);
    // The actual seeded target bytes, not host data, are the initial ordered version. Later
    // journaled JSON writes update that record; unexplained changes still fail final readback.
    this.#tools.set(path.join(this.root, rel), this.#records.get(rel));
  }
  #countChildren(items, adapters) {
    const counts = require('./ledgers-count');
    const defaults = counts.COUNT_BASELINE_LINTS;
    const empty = Array.isArray(adapters) && Object.getPrototypeOf(adapters) === Array.prototype
      && adapters.length === 0 && Object.keys(adapters).length === 0 && adapters[Symbol.iterator] === Array.prototype[Symbol.iterator];
    if (adapters && adapters !== defaults && !empty) throw new Error('custom count adapters');
    if (empty) return;
    if (defaults.length !== VIEW_OUTPUTS.length) throw new Error('changed count adapter inventory');
    for (const [index, adapter] of defaults.entries()) {
      if (JSON.stringify([adapter.script, adapter.config || null, adapter.project === undefined ? VIEW_CTM : adapter.project,
        Boolean(adapter.batchRelocation)]) !== JSON.stringify(VIEW_COUNT_SHAPES[index])) throw new Error('changed count adapter identity');
      const output = VIEW_OUTPUTS[index];
      const config = adapter.config && this.#json(adapter.config);
      const actualOutput = adapter.baseline || config?.baselinePath
        && path.posix.join(path.posix.dirname(adapter.config), config.baselinePath);
      if (actualOutput && actualOutput !== output) throw new Error('foreign count output: ' + actualOutput);
      if (config) this.#countConfig(adapter.config, config);
      const script = path.join(this.root, adapter.script);
      if (!fs.existsSync(script)) continue; // unchanged scalar MISSING-LINT path remains available
      this.#toolClosure(path.join(VIEW_ROOT, adapter.script), script);
      this.#outputs.add(output);
      const project = adapter.project === undefined ? VIEW_CTM : adapter.project;
      for (const item of items) {
        // The plan travels whole: relocationSpecFor reads the node-test kind's emitted fragment list to
        // spell the cohort destinations (`<base>.NN.test.js` siblings), and a hand-copied field list here
        // would silently drift from what `apply --ledgers` wrote.
        const spec = plan => counts.relocationSpecFor({ entry: plan.entry, layoutDir: plan.layout?.dir || path.posix.dirname(plan.entry), plan }, project);
        const atomic = adapter.batchRelocation && items.length > 1;
        const args = [script, ...(adapter.config ? ['--config', path.join(this.root, adapter.config)] : []),
          ...(project === '' && !adapter.config ? ['--root', this.root, '--baseline', path.join(this.root, output)] : []),
          atomic ? '--relocate-baselines' : '--relocate-baseline', atomic ? JSON.stringify(items.map(row => spec(row.plan))) : spec(item.plan)];
        this.#children.push({ entry: item.plan.entry, args, cwd: path.join(this.root, project), outputs: [output] });
      }
    }
  }
  #otherChildren(items) {
    for (const item of items) {
      const oss = this.#json('lint/oss-isolation-baseline.json');
      for (const [key, flag] of [['crossRequire', '--split-counts'], ['term', '--split-term-counts']]) {
        if (!oss?.[key]?.[item.plan.entry]) continue;
        const script = binScript('export/lib/isolation.js', VIEW_ROOT, { root: VIEW_ROOT });
        this.#toolClosure(script);
        const routing = 'tools/export/routing.json';
        if (this.#records.has(routing)) this.#pin(path.join(VIEW_ROOT, routing), path.join(this.root, routing));
        this.#children.push({ entry: item.plan.entry,
          args: [script, flag, this.root, JSON.stringify(item.manifest.files)], cwd: this.root, outputs: [] });
      }
      for (const [name, rootEnv] of [['main-thread', 'CTM_MAIN_THREAD_LINT_ROOT'], ['client-write-path', 'CTM_CLIENT_WRITE_PATH_LINT_ROOT']]) {
        const ledger = VIEW_CTM + '/lib/' + name + '-lint-exemptions.json';
        if (!this.#records.has(ledger)) continue;
        const rel = VIEW_CTM + '/bin/' + name + '-lint.js';
        const local = this.#records.has(rel);
        const modulePath = path.join(local ? this.root : VIEW_ROOT, rel);
        this.#toolClosure(path.join(VIEW_ROOT, rel), local ? modulePath : null);
        const program = 'const scanner = require(process.env.CTM_SPLIT_EXEMPTION_SCANNER);\nprocess.stdout.write(JSON.stringify(scanner.scan()));';
        const projectRoot = path.join(this.root, VIEW_CTM);
        this.#children.push({ entry: item.plan.entry, args: ['-e', program], cwd: projectRoot, outputs: [],
          env: { ...process.env, CTM_SPLIT_EXEMPTION_SCANNER: modulePath, [rootEnv]: projectRoot } });
      }
    }
  }
  prepare(items, adapters) {
    this.#check();
    if (this.#prepared) throw this.fail('reused target preparation');
    this.#prepared = true;
    const current = viewInventory(this.root, this.root, new Map(), this.#dependencyEntries);
    if (current.size !== this.#records.size || [...this.#records].some(([rel, record]) => !viewEqual(record, current.get(rel)))) {
      throw this.fail('materialized target drift before admission');
    }
    try {
      if (!this.#authoritative || !items.length) throw new Error('incomplete or unsupported target inventory');
      for (const item of items) {
        const kind = item.manifest?.kind || item.plan?.kind || 'cjs';
        if (!['cjs', 'node-test-shared'].includes(kind)) throw new Error('unsupported plan kind: ' + kind);
        if (!viewRelative(item.plan.entry) || !viewRelative(item.plan.layout?.dir)
            || !Array.isArray(item.manifest?.files) || item.manifest.files.some(rel => !viewRelative(rel))) throw new Error('escaped plan/manifest');
        if (/(?:^|\/)server\.js$|(?:^|\/)public\/index\.html$/.test(item.plan.entry)) throw new Error('opaque golden writer');
        if (typeof item.originalSource !== 'string' || crypto.createHash('sha256').update(item.originalSource).digest('hex') !== item.plan.sourceSha256) {
          throw new Error('missing or unbound original source');
        }
      }
      for (const record of this.#records.values()) if (!record?.bytes) throw new Error('linked or unsupported target entry');
      const policy = this.#json(VIEW_POLICY);
      if (policy?.sourceBindings && Object.keys(policy.sourceBindings).some(key => !viewRelative(key))) throw new Error('escaped source binding');
      this.#nativeOptions();
      this.#scanner = require('../stabilization-lint');
      for (const rel of ['tools/split-file/ledgers.js', 'tools/stabilization-lint.js', 'tools/closure-policy-rebind.js']) {
        this.#toolClosure(path.join(VIEW_ROOT, rel));
      }
      if (this.#records.has('tools/closure-policy-rebind.js')) {
        this.#pin(binScript('closure-policy-rebind.js', VIEW_ROOT, { root: VIEW_ROOT }), path.join(this.root, 'tools/closure-policy-rebind.js'));
      } else if (this.#records.has(VIEW_POLICY)) throw new Error('missing closure CLI');
      this.#pin(process.execPath);
      const projection = VIEW_CTM + '/public/js/presentation-projection-registry.js';
      const projectionConfig = this.#json(VIEW_CTM + '/lint/occluding-dom-writer.config.json');
      if (projectionConfig?.projectionRegistry) {
        if (path.posix.join(VIEW_CTM, projectionConfig.projectionRegistry) !== projection) throw new Error('foreign projection registry');
        this.#toolClosure(path.join(VIEW_ROOT, projection), path.join(this.root, projection));
      }
      this.#countChildren(items, adapters);
      this.#otherChildren(items);
      for (const rel of require('./ledgers').candidateLedgers()) {
        if (!viewRelative(rel)) throw new Error('escaped ledger output');
        this.#outputs.add(rel);
      }
      if (this.#records.has(VIEW_POLICY)) this.#outputs.add(VIEW_POLICY);
      this.#items = items.map(item => ({ entry: item.plan.entry, identity: JSON.stringify(item) }));
      this.#dependencies.push(...['', VIEW_CTM, 'memda', 'create-memda', 'ctm-relay'].flatMap(sub => {
        const file = path.join(this.root, sub, 'node_modules');
        return fs.existsSync(file) ? [[file, fs.realpathSync(file)]] : [];
      }));
      this.#disposition = Object.freeze({ mode: 'reuse', reason: 'authoritative full target; admitted fixed writers' });
    } catch (error) {
      this.#tools.clear(); this.#toolVisits.clear(); this.#children.length = 0; this.#outputs.clear(); this.#dependencies.length = 0;
      this.#disposition = Object.freeze({ mode: 'legacy', reason: error.message });
    }
    viewChannel.publish({ event: 'disposition', ...this.disposition, root: this.root });
    return this.disposition.mode === 'reuse';
  }
  enter(context, item) {
    this.#check(context.writeRoot);
    if (this.disposition.mode !== 'reuse' || this.#active || this.#items[this.#next]?.identity !== JSON.stringify(item)) {
      throw this.fail('forged, out-of-order, or changed source item');
    }
    this.#active = context;
  }
  #context(context) {
    this.#check(context.writeRoot);
    if (this.#active !== context) throw this.fail('foreign context');
  }
  surfaces(context) {
    this.#context(context);
    if (!this.#surfaces) {
      this.#surfaces = structuredClone(this.#scanner.discoverRepositorySurfaces(this.root)).map(row => Object.freeze(row));
      Object.freeze(this.#surfaces);
    }
    return structuredClone(this.#surfaces);
  }
  #observe(rel, before, after, action) {
    this.#journal.push({ path: rel, before, after, action });
    if (viewEqual(before, after)) return;
    this.#records.set(rel, after);
    if (!after) this.#records.delete(rel);
    this.#digests.delete(rel);
    this.#versions.set(rel, (this.#versions.get(rel) || 0) + 1);
    if (this.#scanner.isRepositorySourcePath(rel)) this.#surfaces = null;
  }
  write(context, rel, text, action) {
    this.#context(context);
    if (!viewRelative(rel)) throw this.fail('escaped write: ' + rel);
    const header = action.startsWith('L-13b @test-inputs:') && require('./ledgers').isTestInputHeaderPath(rel);
    if (!this.#outputs.has(rel) && !header) throw this.fail('undeclared direct write: ' + rel);
    const file = path.join(this.root, rel), before = viewRecord(file);
    if (this.#tools.has(file) && path.extname(file) !== '.json') throw this.fail('attempt to change admitted tool identity: ' + rel);
    if (!viewEqual(before, this.#records.get(rel) || null)) throw this.fail('drift before direct write: ' + rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, text); }
    finally {
      const after = viewRecord(file);
      this.#observe(rel, before, after, action);
      if (this.#tools.has(file)) this.#tools.set(file, after);
    }
  }
  run(context, command, args, options) {
    this.#context(context);
    const spec = this.#children.find(row => row.entry === context.entry && row.cwd === options.cwd
      && JSON.stringify(row.args) === JSON.stringify(args) && JSON.stringify(row.env) === JSON.stringify(options.env));
    if (command !== process.execPath || !spec) throw this.fail('unadmitted child invocation');
    const before = spec.outputs.map(rel => [rel, viewRecord(path.join(this.root, rel))]);
    for (const [rel, record] of before) if (!viewEqual(record, this.#records.get(rel) || null)) throw this.fail('child output drift: ' + rel);
    try { return viewChild.spawnSync(command, args, options); }
    finally {
      for (const [rel, record] of before) this.#observe(rel, record, viewRecord(path.join(this.root, rel)), 'child output');
    }
  }
  leave(context) {
    this.#context(context);
    this.#active = null;
    this.#next += 1;
  }
  policyAccess(root, policyPath) {
    this.#check(root);
    if (!this.#active || policyPath !== path.join(root, VIEW_POLICY)) throw this.fail('foreign policy evaluation');
    const actual = viewRecord(policyPath);
    if (!viewEqual(actual, this.#records.get(VIEW_POLICY) || null)) throw this.fail('unexplained policy drift');
    viewChannel.publish({ event: 'policy', root, entry: this.#active.entry });
  }
  digest(root, rel) {
    this.#check(root);
    if (!this.#active || !viewRelative(rel)) throw this.fail('foreign or escaped bound source');
    const expected = this.#records.get(rel);
    if (!expected) {
      const error = new Error('missing bound source');
      error.code = 'ENOENT';
      throw error;
    }
    if (this.#digests.has(rel)) return this.#digests.get(rel);
    const current = viewRecord(path.join(root, rel));
    if (!viewEqual(current, expected)) throw this.fail('unexplained bound source drift: ' + rel);
    const digest = crypto.createHash('sha256').update(expected.bytes).digest('hex');
    this.#digests.set(rel, digest);
    viewChannel.publish({ event: 'digest', root, path: rel, version: this.#versions.get(rel) || 0 });
    return digest;
  }
  writePolicy(root, text) {
    this.#check(root);
    this.write(this.#active, VIEW_POLICY, text, 'L-8 canonical policy rebind');
  }
  finish() {
    this.#check();
    if (this.disposition.mode !== 'reuse') return;
    try {
      if (this.#active || this.#next !== this.#items.length) throw this.fail('incomplete reduction');
      if (JSON.stringify(viewGitInventory(this.target)) !== this.#gitInventory) throw this.fail('authoritative target descriptor drift');
      const dependencies = new Map();
      const current = viewInventory(this.root, this.root, new Map(), dependencies);
      if (dependencies.size !== this.#dependencyEntries.size
          || [...dependencies].some(([rel, value]) => value !== this.#dependencyEntries.get(rel))) throw this.fail('dependency namespace shadow drift');
      if (current.size !== this.#records.size) throw this.fail('unexplained inventory addition/deletion');
      for (const [rel, record] of this.#records) if (!viewEqual(record, current.get(rel))) throw this.fail('unexplained content/mode drift: ' + rel);
      for (const [file, record] of this.#tools) if (!viewEqual(record, viewRecord(file))) throw this.fail('tool/config/transitive identity drift: ' + file);
      for (const [file, real] of this.#dependencies) if (fs.realpathSync(file) !== real) throw this.fail('dependency shadow drift');
      viewChannel.publish({ event: 'finished', root: this.root, journalEntries: this.#journal.length });
    } catch (error) {
      if (error.code === 'ERR_LEDGER_TARGET_UNUSABLE') throw error;
      throw this.fail(error.message);
    }
  }
  close() {
    this.#closed = true; this.#active = null; this.#records.clear(); this.#tools.clear();
    this.#surfaces = null; this.#items.length = 0; this.#children.length = 0; this.#journal.length = 0;
    this.#outputs.clear(); this.#dependencies.length = 0;
    this.#digests.clear(); this.#versions.clear(); this.#toolVisits.clear(); this.#dependencyEntries.clear();
    this.#parentLedgers.clear(); this.#seeded.clear();
  }
}

function materializeLedgerTarget(target) {
  const root = fs.mkdtempSync(path.join(viewOs.tmpdir(), 'split-file-ledger-verify-'));
  const tarPath = root + '.tar';
  try {
    const before = viewGitInventory(target);
    if (target.staged) viewChild.execFileSync('git', ['checkout-index', '-a', '--prefix=' + root + '/'], {
      cwd: target.cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024,
    });
    else {
      viewChild.execFileSync('git', ['archive', '--format=tar', '--output=' + tarPath, target.commitSha], { cwd: target.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      viewChild.execFileSync('tar', ['-xf', tarPath, '-C', root], { stdio: ['ignore', 'pipe', 'pipe'] });
    }
    if (JSON.stringify(before) !== JSON.stringify(viewGitInventory(target))) throw new Error('target inventory changed during materialization');
    return new LedgerTarget(root, target, before, VIEW_CONSTRUCTOR);
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  } finally { fs.rmSync(tarPath, { force: true }); }
}

function bindLedgerTarget(value, context, item) {
  if (!LedgerTarget.authentic(value)) {
    const error = new Error('ledger target unusable: forged capability');
    error.code = 'ERR_LEDGER_TARGET_UNUSABLE';
    throw error;
  }
  value.enter(context, item);
  return value;
}

module.exports.materializeLedgerTarget = materializeLedgerTarget;
module.exports.bindLedgerTarget = bindLedgerTarget;

function policyTarget(value) {
  if (!LedgerTarget.authentic(value)) {
    const error = new Error('ledger target unusable: forged policy capability');
    error.code = 'ERR_LEDGER_TARGET_UNUSABLE';
    throw error;
  }
  return value;
}

module.exports.assertPolicyAccess = (value, root, policyPath) => policyTarget(value).policyAccess(root, policyPath);
module.exports.boundSourceDigest = (value, root, rel) => policyTarget(value).digest(root, rel);
module.exports.writePolicy = (value, root, text) => policyTarget(value).writePolicy(root, text);
