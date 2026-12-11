#!/usr/bin/env node
'use strict';

// The splitter dispatcher. `plan` is implemented here; `apply`/`verify`/`window`/`rebase`
// dispatch to the modules under tools/split-file/; everything else is owned by
// the modules under tools/split-file/; kinds other than cjs arrive with their own emitters.
//
// node tools/split-file.js <command> [options]     exit 0 ok · 2 tool/usage error · 3 refused

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { analyze } = require('./split-file/analyze.js');
const { plan, summarize } = require('./split-file/plan.js');

const FLAGS = new Set(['--target', '--cap', '--out', '--kind', '--layout', '--name', '--plan', '--dry-run', '--ledgers', '--retarget-tests', '--since', '--require-empty', '--staged', '--commit', '--tree', '--branch', '--onto', '--block']);
const KINDS = new Set(['cjs', 'html-inline', 'browser-iife', 'browser-classic', 'node-test', 'node-test-shared']);
const USAGE = 'usage: node tools/split-file.js plan <file> [--target N] [--cap N] [--out path] [--kind cjs|html-inline|browser-iife|browser-classic|node-test|node-test-shared] [--layout shared-entry] [--block largest|last|line:<N>]';

// The html-inline block selector. Default `largest` keeps every existing plan file
// byte-identical (the selector is recorded only when it is named); the value round-trips through
// plan.block into apply and verify, which re-derive the same block from it.
const BLOCK_SELECTOR = /^(?:largest|last|line:[1-9][0-9]*)$/;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// Kind auto-detection. `--kind` wins; otherwise an .html file is an inline
// block, a *.test.js / *.spec.js that loads node:test is the node-test kind, any other test/spec file is
// refused (its runner's fixtures are out of this kind's scope), a file under public/ whose whole body is
// one IIFE is browser-iife, other public scripts are refused, and everything else is cjs.
function detectKind(entry, source, requested) {
  if (requested) return requested;
  if (/\.html?$/i.test(entry)) return 'html-inline';
  if (/\.(test|spec)\.[cm]?js$/i.test(entry)) {
    // The signature: a node:test runner is required by the file itself.
    if (/require\(\s*['"]node:test['"]\s*\)/.test(source)) return 'node-test';
    throw Object.assign(new Error('kind node-test requires a node:test require'), { code: 'kind-not-implemented' });
  }
  if (/(^|\/)public\//.test(entry)) {
    try {
      analyze(source, { kind: 'browser-iife', entry });
      return 'browser-iife';
    } catch (_notAnIife) { /* expected: unsupported browser shapes are refused below */ }
    throw Object.assign(new Error('kind-not-implemented: public classic scripts require a supported browser kind'), { code: 'kind-not-implemented' });
  }
  return 'cjs';
}

// The plan carries the layout the kind needs. plan.js stays the cjs planner (its DP is shared
// unchanged); the dispatcher writes the kind-specific layout, name and container into its output.
function planForKind(planned, { kind, entry, name, block }) {
  const dir = path.posix.dirname(entry);
  const base = path.posix.basename(entry).replace(/\.[^.]*$/, '');
  if (kind === 'html-inline') {
    planned.kind = 'html-inline';
    planned.layout = { dir: path.posix.join(dir, 'js', 'index'), state: null, parts: '', init: '' };
    // Record the selector only when it is named, so a plan made without `--block` stays
    // byte-identical to the pre-selector plan file; absence means `largest` to every consumer.
    if (block) planned.block = block;
    return planned;
  }
  if (kind === 'browser-iife') {
    planned.kind = 'browser-iife';
    planned.layout = {
      dir: path.posix.join(dir, base),
      state: 'core.js',
      parts: 'parts',
      init: 'init',
      name: name || null,
    };
    planned.container = iifeContainer(dir, entry);
    if (planned.version === 2) {
      const { discoverBrowserCompanions, bindPlanCompanions } = require('./split-file/browser-delivery');
      bindPlanCompanions(planned, discoverBrowserCompanions({ root: process.cwd(), entries: [entry] }));
    }
    return planned;
  }
  planned.kind = kind === 'node-test-shared' ? kind : 'cjs';
  return planned;
}

// The page that loads the IIFE -- `<same dir>/index.html`, else `<parent>/index.html` -- plus the
// mobile shell's precache list when the page lives beside a service worker.
function iifeContainer(dir, entry) {
  const fs = require('node:fs');
  const candidates = [`${dir}/index.html`, `${path.posix.dirname(dir)}/index.html`];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) return null;
  const container = { file, src: path.posix.basename(entry) };
  const shell = `${path.posix.dirname(file)}/sw.js`;
  if (fs.existsSync(shell)) container.shellAssets = shell;
  return container;
}

// Determinism: identical input ⇒ byte-identical JSON, so object keys are sorted before writing.
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
    return sorted;
  }
  return value;
}

function planCommand(args) {
  const entry = args[0];
  if (!entry || entry.startsWith('--')) { process.stderr.write(`${USAGE}\n`); return 2; }
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith('--') && !FLAGS.has(args[i])) { process.stderr.write(`split-file: unknown option ${args[i]}\n${USAGE}\n`); return 2; }
  }
  const target = Number(option(args, '--target') === null ? 1000 : option(args, '--target'));
  let cap = Number(option(args, '--cap') === null ? 1500 : option(args, '--cap'));
  const requested = option(args, '--kind');
  if (!Number.isInteger(target) || target <= 0 || !Number.isInteger(cap) || cap <= 0) { process.stderr.write(`split-file: --target and --cap must be positive integers\n${USAGE}\n`); return 2; }

  let source, sourceBytes;
  try {
    sourceBytes = fs.readFileSync(entry);
    source = sourceBytes.toString('utf8');
  } catch (error) { /* expected: a bad path argument is a usage error, reported and exited below */
    process.stderr.write(`split-file: cannot read ${entry}: ${error.message}\n`);
    return 2;
  }

  let kind = requested || 'cjs';
  try {
    kind = detectKind(entry, source, requested);
  } catch (error) { /* expected: an unsupported kind is a usage error, reported and exited below */
    process.stderr.write(`split-file: kind ${error.message}\n`);
    return 2;
  }
  if (['browser-iife', 'browser-classic'].includes(kind) && option(args, '--cap') === null) cap = 1200;
  const requestedLayout = option(args, '--layout');
  if (requestedLayout !== null) {
    if (requestedLayout !== 'shared-entry' || kind !== 'node-test') {
      process.stderr.write('split-file: --layout shared-entry requires a node:test entry\n');
      return 2;
    }
    // Shared fixtures keep one discoverable entry. The reviewed CJS state/ordered-init layout
    // preserves hook registration and load effects once; it never duplicates a fixture closure.
    kind = 'node-test-shared';
  }
  if (!KINDS.has(kind)) { process.stderr.write(`split-file: unknown kind ${kind} (${[...KINDS].join('|')})\n`); return 2; }
  // --block is the html-inline block selector. A malformed value is refused (exit 3)
  // through the same BR- code path analyze uses when the selector names no inline block.
  const block = option(args, '--block');
  if (block !== null) {
    if (kind !== 'html-inline') { process.stderr.write('split-file: --block requires the html-inline kind (an .html entry)\n'); return 2; }
    if (!BLOCK_SELECTOR.test(block)) {
      process.stderr.write(`split-file: unknown --block selector "${block}" (expected largest|last|line:<N>)\n`);
      return 3;
    }
  }
  if (kind === 'browser-classic') return require('./split-file/classic-operations').writePlan({ entry, source, sourceBytes, args, target, cap });

  let model;
  try {
    model = analyze(source, { kind, entry, ...(block === null ? {} : { block }) });
  } catch (error) {
    // REFUSAL (exit 3): a selector that names no inline block (BR-BLOCK) is a refusal, not a usage
    // error -- the tool read the file and declined it. Anything else is an unparseable entry: usage error.
    if (/^(?:BR|BC)-/.test(String(error.code || ''))) throw error;
    process.stderr.write(`split-file: ${entry}: ${error.message}\n`);
    return 2;
  }

  const sourceSha256 = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
  const base = path.basename(entry).replace(/\.[^.]*$/, '');

  // node-test has its own planner (R-5 packing, nested cut) and its own plan shape.
  if (kind === 'node-test') {
    const { planNodeTest } = require('./split-file/plan-node-test.js');
    const { plan: nodePlan, stats } = planNodeTest(model, { entry, target, cap, sourceSha256 });
    const out = option(args, '--out') || path.join('lint', 'split-plans', `${entry.replace(/\//g, '-').replace(/\.[^.]*$/, '')}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(sortValue(nodePlan), null, 2)}\n`);
    process.stdout.write(`plan: ${entry} fragments=${stats.fragments} maxFragmentLines=${stats.maxFragmentLines} titles=${stats.titles}\n`);
    for (const refusal of nodePlan.refusals) {
      process.stdout.write(`refuse: ${refusal.code} ${entry}:${refusal.line} ${refusal.detail}\n`);
    }
    if (nodePlan.refusals.some((refusal) => refusal.code === 'R-2')) {
      const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
      process.stdout.write(
        'hint: shared fixture is refused as a separate file (R-2); an explicit --layout shared-entry keeps shared hooks and state in ONE runner file. Review the resulting plan and apply only when it reports zero refusals.\n',
      );
      const replan = ['node', 'tools/split-file.js', 'plan', ...args, '--layout', 'shared-entry'];
      process.stdout.write(`replan: ${replan.map(shellQuote).join(' ')}\n`);
    }
    return nodePlan.refusals.length > 0 ? 3 : 0;
  }

  const planned = planForKind(plan(model, {
    entry,
    target,
    cap,
    layoutDir: path.join(path.dirname(entry), base),
    sourceSha256,
    sourceMode: fs.statSync(entry).mode & 0o111 ? 0o755 : 0o644,
  }), { kind, entry, name: option(args, '--name'), block });
  const out = option(args, '--out') || path.join('lint', 'split-plans', `${entry.replace(/\//g, '-').replace(/\.[^.]*$/, '')}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(sortValue(planned), null, 2)}\n`);

  const stats = summarize(model, planned);
  process.stdout.write(`plan: ${entry} parts=${stats.parts} init=${stats.init} crossRefs=${stats.crossRefs} maxPartLines=${stats.maxPartLines} maxInitLines=${stats.maxInitLines}\n`);
  for (const refusal of model.refusals) {
    process.stdout.write(`refuse: ${refusal.code} ${entry}:${refusal.line} ${refusal.detail}\n`);
  }
  return model.refusals.length > 0 ? 3 : 0;
}

// apply [--dry-run DIR] [--ledgers] [--retarget-tests]: the emit, then the two passes
// over the same tree. `--ledgers` regenerates every path-keyed ledger the move implies (in
// a dry run the mirror only holds the emitted files and the mirrored ledgers, so lint-driven
// ledgers are partial there and the real pass is the in-tree one). `--retarget-tests` rewrites the
// tests that read the entry as text; in a dry run it lists them (`--list`) and writes nothing.
function applyCommand(args) {
  const { readPlan } = require('./split-file/emit-cjs.js');
  const planPath = option(args, '--plan');
  if (!planPath) { process.stderr.write(`split-file: apply needs --plan <plan>\n${USAGE}\n`); return 2; }
  let declaredKind = 'cjs';
  try {
    declaredKind = readPlan(planPath).plan.kind || 'cjs';
  } catch (error) { /* expected: an unreadable plan is reported by the emitter's own readPlan below */
    process.stderr.write(`split-file: ${error.message}\n`);
    return 2;
  }
  // The plan names the kind, so apply picks the emitter from the plan alone.
  const emitter = declaredKind === 'html-inline' ? require('./split-file/emit-html-inline.js')
    : declaredKind === 'browser-classic' ? require('./split-file/classic-operations.js')
    : declaredKind === 'browser-iife' ? require('./split-file/emit-browser-iife.js')
      : declaredKind === 'node-test' ? require('./split-file/emit-node-test.js')
        : require('./split-file/emit-cjs.js');
  let result;
  let originalSource;
  try {
    if (args.includes('--ledgers')) originalSource = fs.readFileSync(readPlan(planPath).plan.entry, 'utf8');
    result = emitter.runApply(args, { cwd: process.cwd() });
  } catch (error) {
    // HANDLE: a plan that carries refusals is the documented exit 3, not a crash; anything else
    // is a real failure and is rethrown.
    if (!error || error.code !== 'plan-refusals') throw error;
    process.stderr.write(`split-file: ${error.message}\n`);
    return 3;
  }
  if (result.code !== 0) return result.code;
  const dryRun = option(args, '--dry-run');
  const { plan } = readPlan(planPath);
  if (declaredKind !== 'cjs' && declaredKind !== 'node-test' && declaredKind !== 'node-test-shared' && (args.includes('--ledgers') || args.includes('--retarget-tests'))) {
    process.stderr.write(`split-file: kind ${declaredKind}: the emitter already wrote the container edits (tags, SHELL_ASSETS); --ledgers/--retarget-tests now cover the shared L-table for ${plan.entry}\n`);
  }
  // Order: the retarget pass first, so the ledger pass (L-14b test-hygiene rows, L-13b headers) sees the
  // tests in their final text; both are re-derived by verify in the same order.
  if (args.includes('--retarget-tests')) {
    const { runRetargetTests } = require('./split-file/retarget-tests.js');
    const outcome = runRetargetTests(['--entry', plan.entry, ...(dryRun ? ['--list'] : [])], { root: process.cwd() });
    for (const line of outcome.lines) process.stdout.write(`${line}\n`);
    if (outcome.code !== 0) return outcome.code;
  }
  if (args.includes('--ledgers')) {
    const { applyLedgers } = require('./split-file/ledgers.js');
    const families = result.families || [{ plan, source: originalSource }];
    for (const family of families) {
      const outcome = applyLedgers({ plan: family.plan, manifest: result.manifests?.get(family.plan.entry) || result.manifest,
        originalSource: family.source, repoRoot: process.cwd(), dryRunDir: dryRun || undefined,
        batchPlans: families.map(item => item.plan) });
      for (const edit of outcome.edits) process.stdout.write(`ledger: ${edit.path} :: ${edit.action}\n`);
      for (const item of outcome.manual) process.stdout.write(`manual: ${item}\n`);
      for (const failure of outcome.failures) process.stderr.write(`ledger: ${typeof failure === 'string' ? failure
        : [failure?.path, failure?.verdict].filter(value => value !== undefined && value !== null).join(' ')}\n`);
      process.stdout.write(`ledgers: ${outcome.edits.length} edit(s), ${outcome.manual.length} manual step(s)\n`);
      if ((declaredKind === 'browser-iife' && plan.version === 2 || declaredKind === 'browser-classic')
        && (outcome.failures.length || declaredKind === 'browser-classic' && outcome.manual.length)) return 3;
    }
  }
  // Record the statement positions of the tree that was just emitted, so a later
  // hand edit to the emitted files (the post-split way to change the entry) keeps the logical view.
  // A dry run writes nothing, and the sidecar is deliberately outside the manifest: it is not part
  // of what `verify` proves.
  // Only for the tree's plan of record (lint/split-plans/<slug>.json): the sidecar pins that plan's sha256,
  // so a throwaway apply of another plan file -- `rebase` normalizes both sides from a temp plan -- has
  // nothing to record, and its tree carries no plan of record for logical-source to read.
  if (!dryRun && declaredKind === 'cjs') {
    const { writePositions, planPathFor } = require('./logical-source.js');
    if (path.resolve(planPath) === path.resolve(process.cwd(), planPathFor(plan.entry))) {
      process.stdout.write(`positions: ${writePositions(plan.entry, { root: process.cwd() }).path}\n`);
    } else {
      process.stdout.write(`positions: skipped (${planPath} is not the plan of record ${planPathFor(plan.entry)})\n`);
    }
  }
  return 0;
}

function main(argv) {
  const command = argv[0];
  if (!command) { process.stderr.write(`${USAGE}\n`); return 2; }
  if (command === 'apply') {
    try { return applyCommand(argv.slice(1)); }
    catch (error) {
      if (!/^(?:BR|BC)-/.test(String(error.code || ''))) throw error;
      process.stderr.write(`split-file: ${error.message}\n`); return 3;
    }
  }
  // Re-pin ONE v3 browser-classic cohort after a member edit, generating the descriptor and
  // both root mirrors (manifest + plan). A refusal (BC-*) is the documented exit 3.
  if (command === 'repin') {
    try { return require('./split-file/classic-operations.js').runRepin(argv.slice(1), { cwd: process.cwd() }); }
    catch (error) {
      if (!/^(?:BR|BC)-/.test(String(error.code || ''))) throw error;
      process.stderr.write(`split-file: ${error.message}\n`); return 3;
    }
  }
  // A refusal `verify`/`window`/`rebase` raise (e.g. a split entry caught in a merge with the
  // unsplit file) is a reported exit 2, the way apply reports its own -- never a stack trace.
  try {
    if (command === 'verify') return require('./split-file/verify.js').runVerify(argv.slice(1), { cwd: process.cwd() }).code;
    if (command === 'window') return require('./split-file/window.js').runWindow(argv.slice(1), { cwd: process.cwd() }).code;
    if (command === 'rebase') return require('./split-file/rebase.js').runRebase(argv.slice(1), { cwd: process.cwd() }).code;
    // The maintained-edit recorder for the v2 browser cohort. It reports its own refusals
    // (exit 3, nothing written), so `lines` are the refusal text on a failure and progress on success.
    if (command === 'record') {
      const outcome = require('./split-file/browser-record.js').runRecord(argv.slice(1), { cwd: process.cwd() });
      for (const line of outcome.lines) (outcome.code === 0 ? process.stdout : process.stderr).write(`${line}\n`);
      return outcome.code;
    }
  } catch (error) {
    process.stderr.write(`split-file: ${error.message}\n`);
    return 2;
  }
  if (command !== 'plan') { process.stderr.write(`split-file: unknown command ${command}\n${USAGE}\n`); return 2; }
  try { return planCommand(argv.slice(1)); }
  catch (error) {
    if (!/^(?:BR|BC)-/.test(String(error.code || ''))) throw error;
    process.stderr.write(`split-file: ${error.message}\n`); return 3;
  }
}

module.exports = { main, sortValue, planForKind };

if (require.main === module) process.exit(main(process.argv.slice(2)));
