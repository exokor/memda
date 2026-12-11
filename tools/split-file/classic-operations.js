'use strict';

// The classic kind moves physical source, while one real HTTP response remains its program.
// Keep native filesystem/Git operations separate from the pure canonical emitter.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isUtf8 } = require('node:buffer');
const { normalizeAst } = require('../move-only-check');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const option = (args, name) => args[args.indexOf(name) + 1];
function fail(detail) { throw Object.assign(new Error(`BC-SOURCE: ${detail}`), { code: 'BC-SOURCE' }); }
function text(bytes, label) {
  if (bytes === null || bytes === undefined) return null;
  const raw = Buffer.isBuffer(bytes) ? Buffer.from(bytes) : Buffer.from(bytes, 'utf8');
  if (!isUtf8(raw)) fail(`invalid UTF8 ${label}`);
  return raw.toString('utf8');
}
function safe(file) {
  if (typeof file !== 'string' || !/^[A-Za-z0-9_./-]+$/.test(file)
    || path.posix.isAbsolute(file) || file.split('/').some(part => !part || part === '.' || part === '..')) fail(`unsafe path ${file}`);
  return file;
}
function physicalPath(root, file) {
  let cursor = path.resolve(root);
  for (const part of safe(file).split('/')) {
    cursor = path.join(cursor, part);
    try { if (fs.lstatSync(cursor).isSymbolicLink()) fail(`symlink ${file}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return cursor;
}
function sourceAt(root, file) {
  const absolute = physicalPath(root, file), stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.mode & 0o111) fail(`source must be regular100644 ${file}`);
  return text(fs.readFileSync(absolute), file);
}
function planText(plan) {
  return JSON.stringify(require('../split-file').sortValue(plan), null, 2) + '\n';
}
function readClassicPlan(planPath, { cwd = process.cwd() } = {}) {
  const absolute = path.resolve(cwd, planPath);
  const relative = path.relative(cwd, absolute).split(path.sep).join('/');
  const raw = sourceAt(relative.startsWith('../') || path.isAbsolute(relative) ? path.dirname(absolute) : cwd,
    relative.startsWith('../') || path.isAbsolute(relative) ? path.basename(absolute) : relative);
  let plan;
  try { plan = JSON.parse(raw); }
  catch (error) { fail(`invalid plan ${planPath}: ${error.message}`); }
  return { planPath, plan, planBytes: Buffer.from(raw), planSha256: hash(raw) };
}
function sourceBytesAt(root, file) {
  const absolute = physicalPath(root, file), stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.mode & 0o111) fail(`source must be regular100644 ${file}`);
  return fs.readFileSync(absolute);
}

// The on-disk cohort reconstructs its one logical program. Each member is
// `classicMemberHeader(...) + payload`; stripping the header the CURRENT descriptor pinned
// re-joins the payloads the ordinary way, with no dependence on the (soon stale) digests.
// This is the read `apply` cannot do: it is the genuine source revision the pins no longer name.
function reconstructClassicSource(root, entry) {
  const { parseClassicEntry, classicMemberHeader } = require('../../packages/ctm/lib/classic-script-asset');
  const { classicEntryUrl } = require('./analyze-browser-classic');
  let descriptor;
  try {
    descriptor = parseClassicEntry(Buffer.from(sourceAt(root, entry)), { requestPath: classicEntryUrl(entry) });
  } catch (error) {
    if (/^BC-/.test(String(error.code || ''))) fail(error.message);
    fail(`cannot read descriptor ${entry}: ${error.message}`);
  }
  if (!descriptor) fail(`${entry} is not a classic descriptor`);
  const payloads = descriptor.members.map((member, index) => {
    const bytes = sourceBytesAt(root, member.file);
    const header = Buffer.from(classicMemberHeader({ entry, sourceSha256: descriptor.sourceSha256, index: index + 1 }));
    if (bytes.length < header.length || !bytes.subarray(0, header.length).equals(header)) fail(`stale generated header ${member.file}`);
    const payload = bytes.subarray(header.length);
    if (!isUtf8(payload)) fail(`invalid UTF8 member ${member.file}`);
    return payload;
  });
  const joined = Buffer.concat(payloads);
  if (!isUtf8(joined)) fail(`invalid UTF8 source ${entry}`);
  return { source: joined.toString('utf8'), descriptor };
}

const REPIN_USAGE = 'usage: node tools/split-file.js repin <entry> [--plan <path>]';
// Re-pin ONE v3 browser-classic cohort after a member edit. The plan of record is the
// starting point (entry, target, cap) and the descriptor+members on disk are the source of truth
// for the program: their payloads are re-joined, re-analysed and re-planned with the SAME
// canonical producer, then written back as descriptor + members + manifest + plan. It is a no-op
// when the cohort already matches its pin, so it can never rewrite an untouched cohort.
function runRepin(argv, { cwd = process.cwd() } = {}) {
  const positionals = [];
  let planArg = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--plan') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) { process.stderr.write(`split-file: missing value --plan\n${REPIN_USAGE}\n`); return 2; }
      index += 1;
      planArg = argv[index];
      continue;
    }
    if (argument.startsWith('--')) { process.stderr.write(`split-file: unknown repin option ${argument}\n${REPIN_USAGE}\n`); return 2; }
    positionals.push(argument);
  }
  if (positionals.length !== 1) { process.stderr.write(`${REPIN_USAGE}\n`); return 2; }
  const entry = safe(positionals[0]);
  const planPath = planArg || require('../logical-source').planPathFor(entry);
  let record;
  try { record = readClassicPlan(planPath, { cwd }); }
  catch (error) {
    if (/^BC-/.test(String(error.code || ''))) throw error;
    process.stderr.write(`split-file: cannot read plan ${planPath}: ${error.message}\n`); return 2;
  }
  const { plan } = record;
  if (plan.version !== 3 || plan.kind !== 'browser-classic') fail(`repin requires a classic v3 plan (${planPath})`);
  if (plan.entry !== entry) fail(`plan ${planPath} names ${plan.entry}, not ${entry}`);
  const { source, descriptor } = reconstructClassicSource(cwd, entry);
  const { analyzeClassic, planClassic } = require('./analyze-browser-classic');
  const model = analyzeClassic(source, { entry });
  const next = planClassic(model, { entry, target: plan.target, cap: plan.cap });
  const planBytes = planText(next);
  const result = require('./emit-browser-classic').emitClassicBatch({ families: [{ source, model, plan: next,
    planPath, planBytes: Buffer.from(planBytes), planSha256: hash(planBytes) }], root: cwd });
  if (result.refusals?.length) fail(result.refusals.map(row => row.detail || row.message).join('; '));
  const writes = new Map(result.files);
  writes.set(planPath, planBytes);
  const owned = new Set(writes.keys());
  // A shorter program needs fewer parts: the descriptor's members this emission no longer produces
  // are stale and must go, or the cohort would keep an orphan beside the canonical set.
  const stale = descriptor.members.map(member => member.file).filter(file => !owned.has(file));
  let changed = false;
  for (const [file, content] of writes) {
    let current = null;
    try { current = sourceAt(cwd, file); } catch (/* expected: a file the tree does not hold is simply changed */ error) { current = null; }
    if (current !== content) { changed = true; break; }
  }
  const previousSha = plan.sourceSha256, nextSha = next.sourceSha256;
  if (!changed && !stale.length) {
    process.stdout.write(`repin: ${entry} already canonical; ${next.chunks.length} member(s), sourceSha256 ${nextSha}\n`);
    return 0;
  }
  for (const [file, content] of writes) {
    const absolute = physicalPath(cwd, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content, { mode: 0o644 });
  }
  for (const file of stale) fs.rmSync(physicalPath(cwd, file), { force: true });
  process.stdout.write(`repin: ${entry} members=${next.chunks.length} sourceSha256 ${previousSha} -> ${nextSha}`
    + (stale.length ? `; removed ${stale.length} stale member(s)` : '') + '\n');
  return 0;
}

function familyOf(record, source) {
  const { analyzeClassic, planClassic } = require('./analyze-browser-classic');
  const { plan, planSha256 } = record;
  if (plan?.version !== 3 || plan.kind !== 'browser-classic') fail('classic batches cannot mix kinds or versions');
  safe(plan.entry);
  if (typeof source !== 'string' || hash(source) !== plan.sourceSha256) fail(`unbound original ${plan.entry}`);
  const model = analyzeClassic(source, { entry: plan.entry });
  const canonical = planClassic(model, { entry: plan.entry, target: plan.target, cap: plan.cap });
  if (planText(canonical) !== planText(plan) || hash(planText(plan)) !== planSha256) fail(`noncanonical plan ${plan.entry}`);
  if (record.planBytes !== undefined && text(record.planBytes, record.planPath) !== planText(plan)) {
    fail(`captured plan bytes differ ${plan.entry}`);
  }
  return { ...record, source, model };
}
function uniqueFamilies(families) {
  if (!families.length || new Set(families.map(row => row.plan.entry)).size !== families.length) fail('empty or duplicate classic cohort');
}
function canonicalFamilies(families) {
  uniqueFamilies(families);
  // Ledger serialization follows one order for apply and verification. This does
  // not change the HTML tags or the served programs' execution order.
  return [...families].sort((left, right) => left.plan.entry < right.plan.entry ? -1 : left.plan.entry > right.plan.entry ? 1 : 0);
}
function assertUnownedSources(root, entries) {
  const directory = physicalPath(root, 'lint/split-manifests');
  if (!fs.existsSync(directory)) return;
  if (!fs.lstatSync(directory).isDirectory()) fail('metadata namespace must be a directory');
  const inventory = fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name => {
    const file = `lint/split-manifests/${name}`;
    return { file, text: sourceAt(root, file) };
  });
  const catalog = require('./relocate-test-family').metadataCatalog(inventory, file => sourceAt(root, file));
  if (catalog.errors.length) fail(`invalid existing ownership: ${catalog.errors.join('; ')}`);
  for (const entry of entries) {
    const owner = catalog.owners.find(row => row.value.entry === entry
      || Array.isArray(row.value.files) && row.value.files.includes(entry));
    if (owner) fail(`original already belongs to ${owner.value.entry}: ${entry}`);
  }
}

function writePlan({ entry, source, sourceBytes, args, target, cap }) {
  if (!isUtf8(sourceBytes) || text(sourceBytes, entry) !== source) fail(`invalid captured source ${entry}`);
  if (sourceAt(process.cwd(), entry) !== source) fail(`source changed during planning ${entry}`);
  assertUnownedSources(process.cwd(), [entry]);
  const { analyzeClassic, planClassic } = require('./analyze-browser-classic');
  const model = analyzeClassic(source, { entry });
  const planned = planClassic(model, { entry, target, cap });
  const relative = args.includes('--out') ? option(args, '--out') : require('../logical-source').planPathFor(entry);
  const absolute = path.resolve(relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, planText(planned));
  process.stdout.write(`plan: ${entry} classicMembers=${planned.chunks.length} target=${target} cap=${cap}\n`);
  return 0;
}

function runApply(args, { cwd = process.cwd() } = {}) {
  const values = new Set(['--plan', '--dry-run']);
  const flags = new Set(['--ledgers']);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (values.has(argument)) {
      if (!args[index + 1] || args[index + 1].startsWith('--')) fail(`missing value ${argument}`);
      index += 1;
    } else if (!flags.has(argument)) {
      fail(argument === '--retarget-tests'
        ? 'classic consumers require explicit served-program/static-reader migration before retirement; automatic logical-text retargeting is unsupported'
        : `unknown classic apply argument ${argument}`);
    }
  }
  const records = args.flatMap((value, index) => value === '--plan' ? [args[index + 1]] : []);
  if (!records.length || records.some(file => !file || file.startsWith('--'))) fail('apply needs --plan');
  const families = canonicalFamilies(records.map(planPath => {
    const record = readClassicPlan(planPath, { cwd });
    return familyOf(record, sourceAt(cwd, record.plan.entry));
  }));
  assertUnownedSources(cwd, families.map(family => family.plan.entry));
  const result = require('./emit-browser-classic').emitClassicBatch({ families, root: cwd });
  if (result.refusals?.length) fail(result.refusals.map(row => row.detail || row.message).join('; '));
  const dry = args.includes('--dry-run') ? option(args, '--dry-run') : null;
  const destination = dry ? path.resolve(cwd, dry) : cwd;
  if (dry) {
    fs.mkdirSync(destination, { recursive: true });
    if (fs.readdirSync(destination).length) fail('dry-run destination must be empty');
  }
  const entries = new Set(families.map(row => row.plan.entry));
  // Validate every destination before the first source is retired.
  for (const [file] of result.files) {
    const absolute = physicalPath(destination, file);
    if (fs.existsSync(absolute) && (!entries.has(file) || dry)) fail(`existing unowned destination ${file}`);
    if (result.modes.get(file) !== 0o644) fail(`noncanonical output mode ${file}`);
  }
  for (const [file, content] of result.files) {
    const absolute = physicalPath(destination, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
    fs.chmodSync(absolute, result.modes.get(file));
  }
  process.stdout.write(`apply: ${families.length} classic owner(s), ${result.files.size} canonical files; HTML/mobile/SW unchanged\n`);
  return { ...result, families, code: 0, manifest: result.manifests.get(families[0].plan.entry) };
}

function gitRaw(cwd, spec) {
  try { return execFileSync('git', ['cat-file', 'blob', spec], { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 ** 2 }); }
  catch (error) {
    if (error.status === 128 && /does not exist|not in|invalid object|exists on disk|bad file/i.test(String(error.stderr))) return null;
    throw error;
  }
}
function rawTarget({ cwd, staged, commitSha, treeDir }) {
  return file => {
    safe(file);
    if (staged || commitSha) return gitRaw(cwd, `${staged ? '' : commitSha}:${file}`);
    const absolute = physicalPath(path.resolve(cwd, treeDir), file);
    try { return fs.readFileSync(absolute); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
}
function modeTarget({ cwd, staged, commitSha, treeDir }) {
  return file => {
    safe(file);
    if (!staged && !commitSha) {
      try { const stat = fs.lstatSync(physicalPath(path.resolve(cwd, treeDir), file)); return stat.isFile() ? stat.mode & 0o111 ? 0o755 : 0o644 : null; }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }
    const args = staged ? ['ls-files', '--stage', '-z', '--', file] : ['ls-tree', '-z', commitSha, '--', file];
    const value = execFileSync('git', args, { cwd, encoding: 'utf8' });
    const match = /^(100644|100755) /.exec(value);
    return match ? parseInt(match[1].slice(3), 8) : null;
  };
}

function verifyClassicBatch({ families, baseTree, tree, root = process.cwd(), treeMode, target, countBaselineLints }) {
  families = canonicalFamilies(families);
  // The family re-proof runs on the SOURCE the caller already resolved -- the program of the
  // TREE UNDER TEST, which is what the plan under test must reproduce. `baseTree` stays the ORIGINAL
  // revision and is read below only for the function-size baseline and the ledger parent diffs; reading
  // the entry through it here is the conflation that made `verify --staged` refuse a re-pinned cohort.
  const checked = families.map(record => familyOf(record, record.source));
  const batch = require('./emit-browser-classic').emitClassicBatch({ families: checked, root });
  const read = file => text(tree(file), file), lines = [], logicalChecks = [], functionChecks = [], bindingChecks = [];
  let ok = !batch.refusals?.length;
  if (target && typeof treeMode !== 'function') fail('actual target mode reader required');
  for (const [file, expected] of batch.files) {
    const matches = read(file) === expected && (!treeMode || treeMode(file) === batch.modes.get(file));
    lines.push(`verify: ${file} ${matches ? 'OK' : 'BYTE/MODE-DIFF'}`); ok = ok && matches;
  }
  const parse = source => require('acorn').parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  for (const family of checked) {
    const { plan, source } = family, manifest = batch.manifests.get(plan.entry);
    const planPath = require('../logical-source').planPathFor(plan.entry);
    const bound = read(planPath) === planText(plan) && (!treeMode || treeMode(planPath) === 0o644);
    lines.push(`plan: ${planPath} ${bound ? 'OK' : 'BYTE/MODE-DIFF'}`); ok = ok && bound;
    const logical = require('../logical-classic-source').readClassicLogicalSource(plan.entry, { plan, manifest, read });
    const same = logical === source && JSON.stringify(normalizeAst(parse(logical))) === JSON.stringify(normalizeAst(parse(source)));
    logicalChecks.push({ entry: plan.entry, ok: same }); lines.push(`logical: ${plan.entry} ${same ? 'OK' : 'DIFF'}`); ok = ok && same;
    const { analyzeClassic } = require('./analyze-browser-classic');
    const originalBindings = [...family.model.bindings].map(([name, row]) => [name, row.kind]);
    const actualBindings = [...analyzeClassic(logical, { entry: plan.entry }).bindings].map(([name, row]) => [name, row.kind]);
    const boundGlobals = JSON.stringify(originalBindings) === JSON.stringify(actualBindings);
    bindingChecks.push({ entry: plan.entry, count: originalBindings.length, ok: boundGlobals });
    lines.push(`bindings: ${plan.entry} ${originalBindings.length} ${boundGlobals ? 'OK' : 'DIFF'}`);
    ok = ok && boundGlobals;
    const baseline = JSON.parse(text(baseTree('lint/function-size-baseline.json'), 'function baseline') || '{"functions":{}}');
    const proof = require('./classic-function-origins').deriveClassicFunctionRelocations({ ...family, manifest, files: read, baseline });
    functionChecks.push({ entry: plan.entry, ...proof });
    lines.push(`functions: ${plan.entry} ${proof.refusals.length ? JSON.stringify(proof.refusals) : 'OK'}`);
    ok = ok && !proof.refusals.length;
  }
  const ledgers = require('./verify').verifyLedgers({ splits: checked.map(row => ({ ...row, originalSource: row.source,
    manifest: batch.manifests.get(row.plan.entry) })), tree: read, baseTree: file => text(baseTree(file), file), target, countBaselineLints });
  lines.push(...ledgers.lines); ok = ok && ledgers.ok;
  return { ...batch, code: ok ? 0 : 1, ok, lines, logicalChecks, bindingChecks, functionChecks,
    byteChecks: batch.files.size + checked.length, ledgerLines: ledgers.lines, sourceProofOnly: !target };
}

// The classic program a cohort serves is reconstructed from a caller-supplied READER. Which
// revision that reader names is the whole point of this pass, so the two reads are kept apart:
//   * the ORIGINAL REVISION reader (`rawBase`) is what the baseline and ledger proofs ask for -- the
//     revision the plan's ledger moves came from;
//   * the TREE UNDER TEST reader -- the index under `--staged`, the commit under `--commit`, the
//     directory under `--tree` -- names what the plan under test must REPRODUCE, so it is what
//     `familyOf` binds the pinned `sourceSha256` against.
// An earlier version read BOTH through `originalRev`; under `--staged` that is the PARENT (HEAD), so a
// re-pinned cohort reconstructed the pre-change program while its staged plan pinned the new one and
// every such commit failed `BC-SOURCE: unbound original` (the isolated-commit check's refusal).
//
// The reader returns the entry's bytes; a raw (pre-split) program is already the source, while a
// classic descriptor is re-joined through the same header contract the runtime uses -- never the
// descriptor text itself.
function classicProgramFrom(reader, { entry, label }) {
  const bytes = reader(entry);
  if (bytes === null || bytes === undefined) fail(`missing ${label} ${entry}`);
  const { hasClassicEntryMarker, parseClassicEntry, classicMemberHeader } = require('../../packages/ctm/lib/classic-script-asset');
  if (!hasClassicEntryMarker(bytes)) return text(bytes, entry);
  const descriptor = parseClassicEntry(Buffer.from(bytes), { requestPath: require('./analyze-browser-classic').classicEntryUrl(entry) });
  if (!descriptor) fail(`missing ${label} ${entry}`);
  const payloads = descriptor.members.map((member, index) => {
    const memberBytes = reader(member.file);
    if (memberBytes === null || memberBytes === undefined) fail(`missing ${label} member ${member.file}`);
    const header = Buffer.from(classicMemberHeader({ entry, sourceSha256: descriptor.sourceSha256, index: index + 1 }));
    if (memberBytes.length < header.length || !memberBytes.subarray(0, header.length).equals(header)) fail(`stale ${label} member header ${member.file}`);
    return memberBytes.subarray(header.length);
  });
  const joined = Buffer.concat(payloads);
  if (!isUtf8(joined)) fail(`invalid UTF8 ${label} ${entry}`);
  return joined.toString('utf8');
}

function verifyPlans({ records, cwd, originalRev, staged, commitSha, treeDir, merge, countBaselineLints }) {
  // The ORIGINAL revision, unchanged: the function-size baseline and the ledger parent diffs read it.
  const rawBase = file => gitRaw(cwd, `${originalRev}:${safe(file)}`);
  // The TREE UNDER TEST, in the same three shapes the emitter writes: the index under `--staged`, the
  // commit under `--commit`, the directory under `--tree`. This -- not `originalRev` -- is the program
  // the plan under test pins, so it is the source every family is bound to and re-proved from.
  const treeSource = rawTarget({ cwd, staged, commitSha, treeDir });
  const originalMode = modeTarget({ cwd, commitSha: originalRev });
  const families = records.map(record => {
    if (merge?.conflicts.has(record.plan.entry)) fail(`original entry conflict ${record.plan.entry}`);
    const captured = readClassicPlan(record.planPath, { cwd });
    if (captured.planSha256 !== record.planSha256 || originalMode(captured.plan.entry) !== 0o644) {
      fail(`changed plan or noncanonical original mode ${captured.plan.entry}`);
    }
    const source = classicProgramFrom(treeSource, { entry: captured.plan.entry, label: 'tree under test' });
    return familyOf(captured, source);
  });
  const result = verifyClassicBatch({ families, baseTree: rawBase, root: cwd, tree: treeSource,
    treeMode: modeTarget({ cwd, staged, commitSha, treeDir }), target: staged || commitSha ? { cwd, ...(staged ? { staged: true } : { commitSha }) } : null,
    countBaselineLints });
  for (const line of result.lines) process.stdout.write(line + '\n');
  return result;
}

module.exports = { writePlan, runApply, runRepin, verifyClassicBatch, verifyPlans, sourceAt, physicalPath, planText, readClassicPlan, reconstructClassicSource };
