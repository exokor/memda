'use strict';

// A bounded baseline-key move. Git proves the original source and ceiling, the canonical metric
// identifies both functions, and only the JSON key token is replaced. This proves byte identity,
// not runtime equivalence of the surrounding factories. G-6 still requires an isolated commit.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const acorn = require('acorn');
const { sanitizedGitEnv } = require('./git-test-env');

function argumentsFor(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!['--relocate-function', '--base', '--baseline', '--dry-run'].includes(flag) || values.has(flag)) {
      throw new Error(`invalid or duplicate relocation argument: ${flag}`);
    }
    if (flag === '--dry-run') values.set(flag, true);
    else {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`missing relocation argument: ${flag}`);
      values.set(flag, value);
    }
  }
  for (const flag of ['--relocate-function', '--base', '--baseline']) {
    if (!values.has(flag)) throw new Error(`missing relocation argument: ${flag}`);
  }
  if (!/^[0-9a-f]{40}$/.test(values.get('--base'))) throw new Error('--base must be a full 40-character commit ID');
  const pair = values.get('--relocate-function').split('=');
  if (pair.length !== 2 || pair[0] === pair[1]) throw new Error('expected one distinct old-key=new-key relocation');
  return { oldKey: pair[0], newKey: pair[1], base: values.get('--base'), baseline: values.get('--baseline'), dryRun: values.has('--dry-run') };
}

function relativeFile(rel) {
  if (typeof rel !== 'string' || /[\\\x00-\x1f\x7f:]/.test(rel) || path.isAbsolute(rel) ||
      rel.split('/').some((part) => !part || part === '.' || part === '..' || part === '.git')) {
    throw new Error(`invalid repository-relative path: ${rel}`);
  }
  return rel;
}

function identity(key) {
  // Canonical names can contain <anon> and literal property hints; the metric, not a
  // delimiter grammar, resolves the exact unique target FQN. Preserve valid unrelated rows.
  const parts = key.split('::');
  if (parts.length !== 2 || !parts[1] || /[\x00-\x1f\x7f=]/.test(parts[1])) {
    throw new Error(`invalid function identity: ${key}`);
  }
  const file = relativeFile(parts[0]);
  if (!file.endsWith('.js')) throw new Error(`function source must be a .js file: ${file}`);
  return { file, name: parts[1] };
}

function gitReader(cwd) {
  // Do not inherit command-line config, replacement refs or a caller's object/index/worktree
  // routing. This operation needs the actual repository, not an environment-selected authority.
  const ambient = { ...process.env };
  for (const key of Object.keys(ambient)) if (key.startsWith('GIT_')) delete ambient[key];
  const env = { ...sanitizedGitEnv(ambient), GIT_CONFIG_GLOBAL: os.devNull, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' };
  return (args) => execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', '-C', cwd, ...args], {
    env, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function verifyObject(type, oid, bytes) {
  const actual = crypto.createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
  if (actual !== oid) throw new Error(`Git ${type} hash mismatch for ${oid}`);
}

function pinnedFile(git, base, rel) {
  const rows = git(['ls-tree', '-z', base, '--', rel]).toString('utf8').split('\0').filter(Boolean);
  if (rows.length !== 1) throw new Error(`missing or ambiguous pinned file: ${rel}`);
  const match = /^(100644|100755) blob ([0-9a-f]{40})\t([^\0]+)$/.exec(rows[0]);
  if (!match || match[3] !== rel) throw new Error(`pinned file must have a regular Git mode: ${rel}`);
  const bytes = git(['cat-file', 'blob', match[2]]);
  verifyObject('blob', match[2], bytes);
  return { bytes, mode: match[1] };
}

function sameStat(a, b) {
  return ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every((field) => a[field] === b[field]);
}

function components(root, rel) {
  const chain = [];
  let full = root;
  const parts = relativeFile(rel).split('/');
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) full = path.join(full, parts[i]);
    const stat = fs.lstatSync(full, { bigint: true });
    if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error(`symlink or nonregular repository path: ${full}`);
    }
    chain.push({ full, stat });
  }
  return chain;
}

function currentFile(root, rel) {
  const chain = components(root, rel);
  const leaf = chain[chain.length - 1];
  const fd = fs.openSync(leaf.full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!sameStat(leaf.stat, fs.fstatSync(fd, { bigint: true }))) throw new Error(`input changed while opening: ${rel}`);
    const bytes = fs.readFileSync(fd);
    if (!sameStat(leaf.stat, fs.fstatSync(fd, { bigint: true }))) throw new Error(`input changed while reading: ${rel}`);
    if ((leaf.stat.mode & 0o7000n) !== 0n || leaf.stat.nlink !== 1n) throw new Error(`unsafe file mode or hardlink: ${rel}`);
    const mode = (leaf.stat.mode & 0o111n) !== 0n ? '100755' : '100644';
    return { rel, chain, bytes, mode };
  } finally { fs.closeSync(fd); }
}

function unchanged(root, snapshot) {
  const next = currentFile(root, snapshot.rel);
  if (!snapshot.bytes.equals(next.bytes) || !sameStat(snapshot.chain.at(-1).stat, next.chain.at(-1).stat) ||
      snapshot.chain.some((entry, i) => ['dev', 'ino', 'mode'].some((field) => entry.stat[field] !== next.chain[i].stat[field]))) {
    throw new Error(`input changed before publication: ${snapshot.rel}`);
  }
}

function text(bytes) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function baselineDocument(bytes, limit) {
  const source = text(bytes);
  const value = JSON.parse(source);
  if (value?.version !== 1 || !value.functions || typeof value.functions !== 'object' || Array.isArray(value.functions)) {
    throw new Error('invalid function-size baseline');
  }
  // JSON.parse accepts duplicate members. Inspect JSON's already-validated syntax to reject
  // duplicates (including escaped spellings), and retain exact offsets for a single-token edit.
  const ast = acorn.parseExpressionAt(source, source.search(/\S/), { ecmaVersion: 'latest' });
  const visit = (node) => {
    if (node.type === 'ObjectExpression') {
      const seen = new Set();
      for (const property of node.properties) {
        if (seen.has(property.key.value)) throw new Error(`duplicate baseline key: ${property.key.value}`);
        seen.add(property.key.value);
        visit(property.value);
      }
    } else if (node.type === 'ArrayExpression') for (const item of node.elements) visit(item);
  };
  visit(ast);
  for (const [key, ceiling] of Object.entries(value.functions)) {
    identity(key);
    if (!Number.isSafeInteger(ceiling) || ceiling <= limit) throw new Error(`invalid baseline ceiling: ${key}`);
  }
  const rows = ast.properties.find((property) => property.key.value === 'functions').value.properties;
  return { source, value, rows };
}

function sourceOffsets(source) {
  // Parse for offsets only, with the canonical parser's exact options and shebang treatment.
  // No names, wrapper classification, own-line arithmetic or baseline identities are derived here.
  const offset = source.startsWith('#!') ? 2 : 0;
  const input = offset ? `//${source}` : source;
  const base = { ecmaVersion: 'latest', locations: true };
  let ast;
  try {
    ast = acorn.parse(input, { ...base, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
  } catch (scriptError) {
    try {
      ast = acorn.parse(input, { ...base, sourceType: 'module' });
    } catch (/* expected: preserve the canonical parser's script error on dual failure */ moduleError) {
      throw scriptError;
    }
  }
  const found = [];
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (/Function/.test(node.type)) found.push({
      start: node.start - offset, end: node.end - offset,
      line: node.loc.start.line, total: node.loc.end.line - node.loc.start.line + 1,
    });
    // This is exactly the canonical preorder: all Function nodes (including wrappers), then
    // Object.keys children in their existing order, skipping loc, arrays in their existing order.
    for (const key of Object.keys(node)) {
      if (key === 'loc') continue;
      const value = node[key];
      if (Array.isArray(value)) for (const item of value) visit(item);
      else if (value && typeof value === 'object') visit(value);
    }
  };
  visit(ast);
  return found;
}

function functionsIn(bytes, measureSource) {
  const source = text(bytes);
  const measured = measureSource(source);
  const offsets = sourceOffsets(source);
  if (!Array.isArray(measured) || measured.length !== offsets.length) throw new Error('canonical function association count mismatch');
  return measured.map((fn, index) => {
    const range = offsets[index];
    if (!fn || fn.line !== range.line || fn.total !== range.total || typeof fn.name !== 'string' ||
        typeof fn.wrapper !== 'boolean' || !Number.isSafeInteger(fn.own) || fn.own < 1 || fn.own > fn.total ||
        range.start < 0 || range.end > source.length || range.start >= range.end) {
      throw new Error(`canonical function association mismatch at index ${index}`);
    }
    // Index, count and exact line/span guards bind canonical records to source nodes without
    // inventing a second name/metric compiler. Same-line siblings retain their preorder indices.
    return { ...fn, bytes: Buffer.from(source.slice(range.start, range.end), 'utf8') };
  }).filter((fn) => !fn.wrapper);
}

function uniqueFunction(functions, name, label) {
  const matches = functions.filter((fn) => fn.name === name);
  if (matches.length !== 1) throw new Error(`missing or ambiguous ${label} function: ${name}`);
  const found = matches[0];
  if (functions.filter((fn) => fn.bytes.equals(found.bytes)).length !== 1) throw new Error(`duplicated ${label} function bytes`);
  return found;
}

function publish(root, baseline, inputs, output) {
  // Same-directory exclusive temp + rename leaves the original intact on every validation or
  // prepublication I/O failure. Re-read source, destination, baseline and path identities after
  // writing the temp, immediately before rename. Concurrent non-cooperating writers must still
  // be excluded by the caller; Node offers no compare-and-swap rename for the remaining gap.
  let temporary;
  let fd;
  try {
    for (const input of inputs) unchanged(root, input);
    temporary = path.join(path.dirname(baseline.chain.at(-1).full), `.function-size-relocation-${crypto.randomUUID()}.tmp`);
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, output);
    fs.fchmodSync(fd, Number(baseline.chain.at(-1).stat.mode & 0o777n));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    for (const input of inputs) unchanged(root, input);
    fs.renameSync(temporary, baseline.chain.at(-1).full);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (temporary && fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function relocateFunction(args, { measureSource, limit }) {
  const options = argumentsFor(args);
  const oldId = identity(options.oldKey);
  const newId = identity(options.newKey);
  if (oldId.file === newId.file) throw new Error('relocation requires distinct source and destination files');
  const discover = gitReader(process.cwd());
  const root = fs.realpathSync(discover(['rev-parse', '--show-toplevel']).toString('utf8').trim());
  const cwdRel = path.relative(root, fs.realpathSync(process.cwd()));
  if (cwdRel === '..' || cwdRel.startsWith(`..${path.sep}`) || path.isAbsolute(cwdRel)) throw new Error('Git root does not contain the current directory');
  const git = gitReader(root);
  if (git(['cat-file', '-t', options.base]).toString('utf8').trim() !== 'commit') throw new Error('--base must identify a Git commit');
  verifyObject('commit', options.base, git(['cat-file', 'commit', options.base]));
  if (options.baseline.split(/[\\/]/).includes('..')) throw new Error('baseline path must not contain parent traversal');
  const baselineRel = relativeFile(path.relative(root, path.resolve(options.baseline)).split(path.sep).join('/'));
  if ([oldId.file, newId.file].includes(baselineRel)) throw new Error('baseline must be distinct from function sources');
  const pinnedSource = pinnedFile(git, options.base, oldId.file);
  const pinnedBaseline = pinnedFile(git, options.base, baselineRel);
  const baseline = currentFile(root, baselineRel);
  const oldSource = currentFile(root, oldId.file);
  const destination = currentFile(root, newId.file);
  if (pinnedBaseline.mode !== '100644' || baseline.mode !== pinnedBaseline.mode ||
      oldSource.mode !== pinnedSource.mode || destination.mode !== pinnedSource.mode) throw new Error('baseline/source/destination mode mismatch');
  const pinned = baselineDocument(pinnedBaseline.bytes, limit);
  const current = baselineDocument(baseline.bytes, limit);
  const original = uniqueFunction(functionsIn(pinnedSource.bytes, measureSource), oldId.name, 'pinned source');
  const moved = uniqueFunction(functionsIn(destination.bytes, measureSource), newId.name, 'destination');
  if (!Object.hasOwn(pinned.value.functions, options.oldKey) || !Object.hasOwn(current.value.functions, options.oldKey) ||
      pinned.value.functions[options.oldKey] !== original.own || current.value.functions[options.oldKey] !== original.own ||
      original.own <= limit || moved.own !== original.own) throw new Error('stale or changed source/destination ceiling; relocation cannot grow allowances');
  if (Object.hasOwn(pinned.value.functions, options.newKey) || Object.hasOwn(current.value.functions, options.newKey)) {
    throw new Error('destination allowance already exists');
  }
  if (!original.bytes.equals(moved.bytes)) throw new Error('destination function bytes differ from pinned source');
  if (functionsIn(oldSource.bytes, measureSource).some((fn) => fn.name === oldId.name || fn.bytes.equals(original.bytes))) {
    throw new Error('current old owner still retains the relocated function');
  }
  const row = current.rows.find((property) => property.key.value === options.oldKey);
  const output = current.source.slice(0, row.key.start) + JSON.stringify(options.newKey) + current.source.slice(row.key.end);
  const inputs = [baseline, oldSource, destination];
  if (options.dryRun) for (const input of inputs) unchanged(root, input);
  else publish(root, baseline, inputs, output);
  return { ...options, own: original.own };
}

module.exports = { relocateFunction };
