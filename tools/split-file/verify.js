#!/usr/bin/env node
'use strict';

// verifyTree + runVerify.
//
// verifyTree({ plan, originalSource, model, tree, planPath, planSha256 }) -> { ok, lines }
//   1. re-run emitCjs on (originalSource, model, plan) and compare every expected file byte-for-byte with
//      tree(relPath): `verify: <relPath> OK | DIFF <first differing byte offset> | MISSING`.
//   2. for every moved declaration (manifest.splices) parse the original declaration and the emitted one and
//      compare them through the move-only normaliser with the prefix set { S., <alias>. } plus
//      shorthand expansion: `move-only: <name> OK | DIFF at <first differing JSON path>`.
//   ok is true only when every line is OK. The split is admitted, never eyeballed.
//
// runVerify(argv, options) implements `verify --plan P (--staged | --commit <sha> | --tree <dir>)`.
// The original bytes come from `git show <parent>:<entry>` (parent = HEAD for --staged, <sha>^ for
// --commit, HEAD for --tree) and the target bytes from the index, the commit or the directory.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { emitCjs, readPlan, buildModelFor, buildModelForKind, MANIFEST_DIR, slugFor } = require('./emit-cjs');
const { camelAlias } = require('./rewrite-ops');
const { normalizeAst, findDeclaration, firstDifference, parseSources } = require('../move-only-check');
const { applyLedgers, candidateLedgers } = require('./ledgers.js');

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// Verify re-runs THE SAME emitter the kind uses, which is what makes it a proof
// rather than a second guess. The two browser emitters are required lazily so a cjs-only checkout is
// unaffected, and every kind returns the same { files, manifest } shape.
function emitForKind(kind, options) {
  if (kind === 'html-inline') return require('./emit-html-inline.js').emitHtmlInline(options);
  if (kind === 'browser-iife') return require('./emit-browser-iife.js').emitBrowserIife(options);
  if (kind === 'node-test') return require('./emit-node-test.js').emitNodeTest(options);
  return emitCjs({
    source: options.source,
    model: options.model,
    plan: options.plan,
    planPath: options.planPath,
    planSha256: options.planSha256,
  });
}

// The plan is the authority for WHICH html-inline block was split (plan.block), so the model
// verify re-derives must come from that selector -- rebuild via the kind's default and a tampered or
// wrong block field would prove a different region than the one the commit emitted.
function modelForPlan(source, plan) {
  return buildModelForKind(source, plan.entry, plan.kind || 'cjs', plan.block ? { block: plan.block } : {});
}

function acornParse(source) {
  let acorn = null;
  try {
    acorn = require('../../node_modules/acorn');
  } catch (_ctm) { /* expected: a checkout without packages/ctm dependencies; try the root copy */
    try { acorn = require('acorn'); } catch (_root) { acorn = null; }
  }
  if (!acorn) throw new Error('verify: acorn is not installed');
  // An IIFE body's own `return {…}` is one of the top-level statements compared here.
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true });
}

// An emitted browser-iife file is `(function (C) { … })(window.__XCore);`, so its declarations are
// nested one level down. Unwrapping the wrapper gives the same view of the file the cjs path has, which
// is what lets findDeclaration/normalizeAst compare the two sides unchanged.
function unwrapIifePrograms(asts) {
  return asts.map((ast) => {
    if (!ast || !Array.isArray(ast.body)) return ast;
    const body = [];
    for (const statement of ast.body) {
      const expression = statement.type === 'ExpressionStatement' ? statement.expression : null;
      const call = expression && expression.type === 'CallExpression' ? expression : null;
      const callee = call && call.callee.type === 'FunctionExpression' ? call.callee : null;
      if (callee && callee.body) body.push(...callee.body.body);
      else body.push(statement);
    }
    return { ...ast, body };
  });
}

// The part namespace `P.<alias>.<name>` is the browser-iife spelling of the cjs `<alias>.<name>`,
// and move-only-check's prefix set is single-level, so the two-level chain is unwrapped HERE -- on the
// emitted side only -- before the same normaliser runs. The comparison that remains is exactly "the
// declaration body is unchanged apart from the `S.` state object".
function unwrapPartNamespace(node, aliases) {
  if (Array.isArray(node)) return node.map((child) => unwrapPartNamespace(child, aliases));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const key of Object.keys(node)) out[key] = unwrapPartNamespace(node[key], aliases);
  if (out.type === 'MemberExpression' && out.computed === false && out.property?.type === 'Identifier'
      && out.object?.type === 'MemberExpression' && out.object.computed === false
      && out.object.object?.type === 'Identifier' && out.object.object.name === 'P'
      && aliases.has(out.object.property?.name)) {
    return out.property;
  }
  return out;
}

function kindAsts(kind, file, source) {
  const asts = parseSources(file, source);
  return kind === 'browser-iife' ? unwrapIifePrograms(asts) : asts;
}

// The ASTs the moved declarations are looked up in. cjs reads the entry bytes; the two browser kinds read
// the Model's BODY, because that is the text the moved declarations were copied from: for html-inline the
// page's other inline scripts are unrelated (and not all of them are JavaScript), and for browser-iife the
// declarations sit inside a function body no top-level scan would reach.
function originalAstsFor(kind, plan, originalSource, model) {
  if (kind === 'html-inline' || kind === 'browser-iife') {
    if (!model || typeof model.body !== 'string') throw new Error(`verify: ${kind} needs the Model body`);
    return [acornParse(model.body)];
  }
  return parseSources(plan.entry, originalSource);
}

// git's stderr is captured rather than inherited: `git show :<path>` is the normal way this stage asks
// "does the revision hold this path?", so a missing path (a candidate ledger another project owns, a
// file the split did not emit) must not spray `fatal:` lines into a report whose every line is a
// verdict. A genuine failure still throws, with git's own message appended.
function gitShow(ref, cwd) {
  try {
    return execFileSync('git', ['show', ref], {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = String((error.stderr || '')).trim().split('\n').filter(Boolean).join('; ');
    throw new Error(detail || error.message);
  }
}

// The multiset of static test titles (first-argument string literals of every test/it/describe
// call, nested included) over all fragments equals the original's. A template literal or any other
// expression is compared as its raw source text.
//
// A nested cut re-wraps each group in `describe(<same literal>, () => {`, so THAT title legitimately
// appears once per fragment of its group while the original counted it once: the copies are added to the
// expected side, keyed by the wrapper range the plan recorded.
function compareNodeTestTitles(plan, originalSource, tree) {
  const { collectTitles, titleKeyFromRaw } = require('./analyze-node-test.js');
  const original = collectTitles(originalSource);
  const actual = [];
  for (const fragment of plan.fragments || []) {
    const text = tree(fragment.path);
    if (text === null || text === undefined) continue;
    for (const title of collectTitles(text)) actual.push(title);
  }

  const expected = original.slice();
  const groups = new Map();
  for (const fragment of plan.fragments || []) {
    if (!fragment.nested) continue;
    const key = JSON.stringify(fragment.nested.wrapper);
    if (!groups.has(key)) groups.set(key, { count: 0, title: titleKeyFromRaw(fragment.nested.titleLiteral) });
    groups.get(key).count += 1;
  }
  let rewrapped = 0;
  for (const group of groups.values()) {
    for (let index = 1; index < group.count; index += 1) { expected.push(group.title); rewrapped += 1; }
  }

  const counts = new Map();
  for (const title of expected) counts.set(title, (counts.get(title) || 0) + 1);
  for (const title of actual) counts.set(title, (counts.get(title) || 0) - 1);
  const missing = [];
  const surplus = [];
  for (const [title, delta] of counts) {
    for (let index = 0; index < delta; index += 1) missing.push(title);
    for (let index = 0; index < -delta; index += 1) surplus.push(title);
  }
  missing.sort();
  surplus.sort();
  const ok = missing.length === 0 && surplus.length === 0;
  const verdict = ok
    ? `multiset OK${rewrapped > 0 ? ` (+${rewrapped} re-wrapped describe title(s))` : ''}`
    : `multiset DIFF ${[missing.length ? `-missing ${missing.join(', ')}` : '', surplus.length ? `+extra ${surplus.join(', ')}` : ''].filter(Boolean).join(' ')}`;
  return { ok, missing, surplus, line: `titles: ${original.length} original, ${actual.length} fragments, ${verdict}` };
}

function compareBytes(expected, actual) {
  if (actual === null || actual === undefined) return 'MISSING';
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  if (left.equals(right)) return 'OK';
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return `DIFF ${index}`;
}

// Materialise the FULL target revision into `tmp` so applyLedgers has the whole tree it needs
// (tools/, the lint scripts, the emitted files) rather than a handful of ledgers. `--staged` reads the
// index with `git checkout-index -a`; `--commit` untars `git archive`. No git plumbing reaches the
// copy, which is why the golden generator runs directly there (see ledgers.js applyGoldens).
// The cohesive lifetime module now owns this same single materialization and validates its complete
// Git inventory before it can mint a reusable capability. Ordinary legacy derivation shares that copy.
const { materializeLedgerTarget } = require('./ledger-source-view');

// The dependency trees the lints and generators resolve through, linked in from the real checkout
// (they are not tracked, so the materialised copy has none).
function linkNodeModules(realRoot, tmp) {
  const ctmDirs = (() => {
    try { return require('@memda/shared/repo-root').CTM_DIR_CANDIDATES; }
    catch { return ['packages/ctm']; /* expected: a copied checkout carries no shared package */ }
  })();
  for (const sub of ['', ...ctmDirs, 'memda', 'create-memda', 'ctm-relay']) {
    const source = path.join(realRoot, sub, 'node_modules');
    if (!fs.existsSync(source)) continue;
    const destination = path.join(tmp, sub, 'node_modules');
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    try {
      fs.symlinkSync(source, destination, 'dir');
    } catch {
      /* expected: an existing entry at that path is already adequate */
    }
  }
}

function readIfExists(absolute) {
  try {
    return fs.readFileSync(absolute, 'utf8');
  } catch {
    return null; /* expected: an edit that produced no file is a DIFF, reported by the caller */
  }
}

// Third stage: the ledger edits of part A are
// re-derived inside a materialised copy of the TARGET revision whose every candidate ledger has been
// reset to its PARENT content, then byte-compared with what the commit staged. `baseTree(relPath)`
// reads the parent revision (HEAD for --staged); when the caller supplies none, the stage is skipped
// (a tree-only verify has no parent to diff against).
//
// Two rules make the stage a real proof rather than a spot check:
//   * a count lint the copy cannot run is `MISSING-LINT`, a failure line -- never a skip;
//   * EVERY candidate ledger the commit stages is compared, so a ledger the derivation did not
//     produce is `UNEXPLAINED` and fails, instead of riding along unexamined.
// The runtime-closure policy's `dynamicSites` records for the split entry are the one HAND
// step (the reviewer re-keys the record to the emitted part; tools/check-public-runtime-closure.js
// then validates it against the payload in the gate). Everything else in that file -- sourceBindings,
// every other record -- is re-derived and must match byte for byte after JSON normalisation.
function compareClosurePolicy(expectedText, actualText, { entry, layoutDir, entries } = {}) {
  if (expectedText === null || actualText === null) return `DIFF 0 (${expectedText === null ? 're-derivation produced no policy' : 'policy missing from the target'})`;
  let expected;
  let actual;
  try {
    expected = JSON.parse(expectedText);
    actual = JSON.parse(actualText);
  } catch (_unparsable) { /* expected: a policy that is not JSON compares as bytes and reports the offset */
    return compareBytes(expectedText, actualText);
  }
  const scope = Array.isArray(entries) ? entries : [{ entry, layoutDir }];
  const handEdited = (site) => site && typeof site.file === 'string'
    && scope.some((split) => site.file === split.entry || site.file.startsWith(`${split.layoutDir}/`));
  const strip = (document) => ({
    ...document,
    dynamicSites: Array.isArray(document.dynamicSites) ? document.dynamicSites.filter((site) => !handEdited(site)) : document.dynamicSites,
  });
  const left = JSON.stringify(strip(expected));
  const right = JSON.stringify(strip(actual));
  if (left === right) return 'OK';
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return `DIFF ${index} (json, dynamicSites of the split entries excluded)`;
}

const LEDGER_COMPARATORS = {
  'packages/installer/lib/runtime-closure-policy.json': compareClosurePolicy,
};

function verifyLedgers({ plan, manifest, originalSource, splits, tree, baseTree, target, countBaselineLints }) {
  if (typeof baseTree !== 'function' || !target) return { ok: true, lines: [] };
  const lines = [];
  let ok = true;
  let ledgerTarget;
  let tmp;
  try {
    try {
      ledgerTarget = materializeLedgerTarget(target);
      tmp = ledgerTarget.root;
    } catch (error) {
      return { ok: false, lines: [`ledger: <target-tree> cannot materialize the revision: ${error.message}`] };
    }
    linkNodeModules(target.cwd, tmp);
    for (const rel of candidateLedgers()) {
      const parent = baseTree(rel);
      if (parent === null || parent === undefined) continue;
      ledgerTarget.seed(rel, parent);
    }
    const derived = { edits: [], failures: [] };
    // Reset to the original ledgers once, then compose all independently proven moves.
    // Verifying each plan against the final batch would misattribute its peers' edits.
    const items = (splits || [{ plan, manifest, originalSource }]).map(item => ({ ...item,
      originalSource: item.originalSource ?? (item.plan.sourceSha256 ? baseTree(item.plan.entry) : undefined),
    }));
    const reuse = ledgerTarget.prepare(items, countBaselineLints);
    // Every split's own ledger pass is re-derived against the SAME independently proven batch, so a
    // count adapter that supports atomic batch relocation moves exactly the cohorts the commit did.
    const batchPlans = items.map((item) => item.plan);
    for (const item of items) {
      const originalSource = item.originalSource
        ?? (item.plan.sourceSha256 ? baseTree(item.plan.entry) : undefined);
      const next = applyLedgers({ ...item, originalSource, repoRoot: tmp, verifyMode: true, countBaselineLints, batchPlans,
        ...(reuse ? { ledgerTarget, ledgerItem: item } : {}),
      });
      derived.edits.push(...next.edits);
      derived.failures.push(...next.failures);
      if (item.plan.kind === 'browser-classic') derived.failures.push(...next.manual.map(verdict => ({ path: item.plan.entry, verdict })));
    }
    ledgerTarget.finish();
    const touched = new Set(derived.edits.map((edit) => edit.path));
    const entries = items.map((item) => ({ entry: item.plan.entry, layoutDir: item.plan.layout && item.plan.layout.dir ? item.plan.layout.dir : path.posix.dirname(item.plan.entry) }));
    for (const edit of new Map(derived.edits.map(edit => [edit.path, edit])).values()) {
      const comparator = LEDGER_COMPARATORS[edit.path];
      const verdict = comparator
        ? comparator(readIfExists(path.join(tmp, edit.path)), tree(edit.path), { entries })
        : compareBytes(readIfExists(path.join(tmp, edit.path)), tree(edit.path));
      if (verdict !== 'OK') ok = false;
      lines.push(`ledger: ${edit.path} ${verdict}`);
    }
    for (const failure of derived.failures) {
      ok = false;
      lines.push(`ledger: ${failure.path} ${failure.verdict}`);
    }
    for (const rel of candidateLedgers()) {
      const staged = tree(rel);
      if (staged === null || staged === undefined) continue;
      const parent = baseTree(rel);
      if (parent !== null && parent !== undefined && parent === staged) continue; // staged unchanged
      if (touched.has(rel)) continue;
      ok = false;
      lines.push(`ledger: ${rel} UNEXPLAINED`);
    }
  } catch (error) {
    if (error.code !== 'ERR_LEDGER_TARGET_UNUSABLE') throw error;
    return { ok: false, lines: [`ledger: <target-tree> ${error.message}`] };
  } finally {
    if (ledgerTarget) ledgerTarget.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { ok, lines };
}

function verifyTree(options = {}) {
  if (options.plan?.kind === 'browser-classic') return require('./classic-operations').verifyClassicBatch({
    families: [{ plan: options.plan, source: options.originalSource, model: options.model,
      planPath: options.planPath, planSha256: options.planSha256 }], baseTree: file => file === options.plan.entry ? options.originalSource : null,
    tree: options.tree, root: options.cwd, treeMode: options.treeMode });
  const { plan, originalSource, model, tree } = options;
  if (typeof tree !== 'function') throw new Error('verifyTree needs tree: (relPath) => string|null');
  const lines = [];
  let ok = true;
  const kind = plan.kind || 'cjs';

  const emitted = options.emitted || emitForKind(kind, {
    source: originalSource,
    model,
    plan,
    planPath: options.planPath || '<plan>',
    planSha256: options.planSha256,
    cwd: options.cwd,
    containerSource: options.containerSource,
    shellSource: options.shellSource,
  });
  const { files, manifest } = emitted;

  for (const [relPath, expected] of files) {
    const verdict = compareBytes(expected, tree(relPath));
    if (verdict !== 'OK') ok = false;
    lines.push(`verify: ${relPath} ${verdict}`);
  }

  // Two extra proofs the cjs path does not need -- the entry really is gone, and the static
  // test-title multiset over the fragments equals the original's. Both read the TARGET tree, so a tampered
  // fragment fails the multiset as well as the byte compare above.
  if (kind === 'node-test') {
    const entryPresent = tree(plan.entry);
    const deleted = entryPresent === null || entryPresent === undefined;
    if (!deleted) ok = false;
    lines.push(`verify: ${plan.entry} ${deleted ? 'DELETED OK' : 'STILL-PRESENT'}`);
    const titles = compareNodeTestTitles(plan, originalSource, tree);
    if (!titles.ok) ok = false;
    lines.push(titles.line);
  }

  // Nothing is rewritten, so the prefix set is empty and a moved function's body must be
  // byte-identical. The `S.` state object and the `P.<alias>.` part namespace replace the cjs
  // `S.`/`<alias>.` pair.
  const partAliases = new Set((plan.parts || []).map((part) => part.alias || camelAlias(part.id)));
  const prefixes = kind === 'html-inline' ? []
    : kind === 'browser-iife' ? ['S.']
      : ['S.', ...[...partAliases].map((alias) => `${alias}.`)];
  // The node-test kind proves itself with byte identity + the title multiset, never by resolving
  // named declarations (its splices list is empty).
  const originalAsts = kind === 'node-test' ? [] : originalAstsFor(kind, plan, originalSource, model);
  // The rebase moves a relative require specifier from the entry's directory to the emitting file's directory, so
  // a moved function that requires its own neighbour is deliberately not byte-identical. Both sides are
  // normalised to the path each specifier RESOLVES to, which proves the move kept module resolution intact.
  //
  // Dual mode is the one exception: nothing is rebased (the moved `require` is `S.__require`, the
  // ENTRY's require), so both sides resolve from the entry's directory.
  const entryDir = path.posix.dirname(plan.entry);
  const emittedRequireBase = kind === 'browser-iife' && manifest.dualMode === true
    ? entryDir
    : null;
  const parsedCache = new Map();
  for (const splice of manifest.splices || []) {
    const originalNode = findDeclaration(originalAsts, splice.name);
    if (!originalNode) {
      ok = false;
      lines.push(`move-only: ${splice.name} missing-in-old`);
      continue;
    }
    if (!parsedCache.has(splice.file)) {
      const emittedSource = tree(splice.file) ?? files.get(splice.file) ?? '';
      try {
        parsedCache.set(splice.file, { asts: kindAsts(kind, splice.file, emittedSource), error: null });
      } catch (error) {
        // A generated file that does not parse is a failed move, not a tool crash: report it as DIFF.
        parsedCache.set(splice.file, { asts: null, error });
      }
    }
    const emitted = parsedCache.get(splice.file);
    if (emitted.error) {
      ok = false;
      lines.push(`move-only: ${splice.name} DIFF at unparseable:${splice.file} (${emitted.error.message})`);
      continue;
    }
    const emittedNode = findDeclaration(emitted.asts, splice.name);
    if (!emittedNode) {
      ok = false;
      lines.push(`move-only: ${splice.name} missing-in-new`);
      continue;
    }
    // Both sides get the same canonicalisation, so the comparison is the strongest one that still ignores
    // what the split is allowed to change: positions, namespaces, specifier spelling, and the
    // semantically-empty `{ x }` / `{ x: x }` distinction.
    const left = normalizeAst(originalNode, {
      prefixes, expandShorthand: true, requireBase: entryDir, unwrapSeam: true,
    });
    const right = normalizeAst(kind === 'browser-iife' ? unwrapPartNamespace(emittedNode, partAliases) : emittedNode, {
      prefixes, expandShorthand: true, requireBase: emittedRequireBase || path.posix.dirname(splice.file), unwrapSeam: true,
    });
    if (JSON.stringify(left) === JSON.stringify(right)) {
      lines.push(`move-only: ${splice.name} OK`);
      continue;
    }
    ok = false;
    const difference = firstDifference(left, right, 'declaration') || 'declaration';
    lines.push(`move-only: ${splice.name} DIFF at ${difference}`);
  }

  // Third stage: the ledger edits, re-derived from the PARENT revision
  // of every candidate ledger plus the emitted files, then byte-compared with what the commit staged.
  // A caller that supplies no `baseTree` (a plain tree check, or `--tree` with no parent revision)
  // skips the stage rather than reporting a false DIFF.
  const ledgerStage = verifyLedgers({
    plan,
    manifest,
    originalSource: plan.sourceSha256 ? originalSource : undefined,
    tree,
    baseTree: options.baseTree,
    target: options.target,
    countBaselineLints: options.countBaselineLints,
  });
  for (const line of ledgerStage.lines) lines.push(line);
  if (!ledgerStage.ok) ok = false;

  return { ok, lines, files, manifest, ledgerLines: ledgerStage.lines };
}

// verify --plan P (--staged | --commit <sha> | --tree <dir>)
// The revision the ledger stage materialises; `--tree` has none (its third stage is skipped).
function browserTreeMode({ cwd, treeDir, staged, commitSha, file }) {
  try {
    if (treeDir) {
      const stat = fs.lstatSync(path.resolve(cwd, treeDir, file));
      return stat.isFile() && !stat.isSymbolicLink() && !(stat.mode & 0o7000) ? (stat.mode & 0o111 ? 0o755 : 0o644) : null;
    }
    const args = staged ? ['ls-files', '--stage', '--', file] : ['ls-tree', commitSha, '--', file];
    const text = execFileSync('git', args, { cwd, encoding: 'utf8' });
    const mode = /^100(644|755)\b/.exec(text);
    return mode ? parseInt(mode[1], 8) : null;
  } catch { return null; /* a missing/malformed mode is a failed proof */ }
}

// The first line `entryText` (browser-delivery.js) writes for a browser-v2 entry. A revision whose
// entry already starts with it holds the SPLIT, not the original IIFE, so there is no unsplit pre-image
// left to analyse there.
const SPLIT_ENTRY_STUB = '// @split-browser-entry v2 ';

function isBrowserSplitStub(text) {
  return typeof text === 'string' && text.startsWith(SPLIT_ENTRY_STUB);
}

// The original source of a family the revision already holds split. It is
// read back out of the family's own provenance -- the plan of record, the manifest, the logical record
// and the members -- the way the export proof reads its input side (readBrowserLogicalSource), because
// that provenance IS the source of record once the entry is a stub. `planSha256` is the plan FILE's
// digest (`readPlan`): a manifest that pins another plan is not this family's provenance, so the plan
// the emit will embed and the family being re-proven cannot drift apart.
//
// This is not a weaker proof than the first-time split: the plan pins sourceSha256, and emitBrowserBatch
// re-checks `sha256(source) === plan.sourceSha256`, so a tampered member reconstructs to something other
// than the pinned original bytes and is refused rather than emitted; the canonical emission is then
// byte-compared with every owned output below, manifest and logical record included.
function readSplitFamily({ entry, plan, planSha256, read }) {
  const manifestRel = `${MANIFEST_DIR}/${slugFor(entry)}.json`;
  const manifestText = read(manifestRel);
  if (typeof manifestText !== 'string') throw new Error(`BR-SPLIT: ${entry} is already split but ${manifestRel} is missing`);
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`BR-SPLIT: unreadable ${manifestRel}: ${error.message}`);
  }
  if (planSha256 && manifest.planSha256 !== planSha256) throw new Error(`BR-SPLIT: ${entry} is verified against a plan ${manifestRel} does not pin`);
  const recordRel = manifest.logical && manifest.logical.recordPath;
  if (recordRel && typeof read(recordRel) !== 'string') throw new Error(`BR-LOGICAL: ${entry} is already split but its logical record ${recordRel} is missing`);
  const { readBrowserLogicalSource } = require('../logical-browser-source');
  return { manifest, source: readBrowserLogicalSource(entry, { plan, manifest, read }) };
}

// `companions` is the one way a caller supplies the authentic pre-split companions itself: a family the
// ORIGINAL revision already split recovers them from the DELIVERED pages (recoverBrowserCompanions), the
// way the export proof's canonicalFamily does, because the base revision holds no pre-split page. Without
// it the base revision is the pre-image for both the entry bytes and every companion, exactly as before.
function verifyBrowserBatch({ families, baseTree, tree, root, target, countBaselineLints, treeMode, companions: recovered }) {
  const { emitBrowserBatch } = require('./browser-delivery');
  const { sha256 } = require('./emit-cjs');
  const { readBrowserLogicalSource } = require('../logical-browser-source');
  const { deriveFunctionRelocations } = require('./function-origins');
  const companions = recovered ? new Map(recovered) : new Map();
  if (!recovered) {
    for (const family of families) {
      const original = baseTree(family.plan.entry);
      if (original !== family.source || sha256(original) !== family.plan.sourceSha256) throw new Error(`BR-SOURCE: unauthentic base ${family.plan.entry}`);
      for (const row of family.plan.companions || []) {
        const text = baseTree(row.file);
        if (typeof text !== 'string') throw new Error(`BR-COMPANION: missing original ${row.file}`);
        const previous = companions.get(row.file);
        if (previous && previous.text !== text) throw new Error(`BR-COMPANION: inconsistent originals ${row.file}`);
        // The base revision is immutable, so the authentic original is hashed here rather than pinned
        // by a stored whole-page digest: emission still byte-compares every composed output below.
        companions.set(row.file, { text, sha256: sha256(text), mode: row.mode });
      }
    }
  }
  const batch = emitBrowserBatch({ families, companions, root });
  const lines = [], logicalChecks = [], functionChecks = [], results = [];
  let ok = true;
  // Every expected byte, including both manifests and all logical records, is in the complete Map.
  for (const [file, expected] of batch.files) {
    const verdict = compareBytes(expected, tree(file));
    lines.push(`verify: ${file} ${verdict}`);
    if (verdict !== 'OK') ok = false;
    if (treeMode && treeMode(file) !== batch.modes.get(file)) { ok = false; lines.push(`verify: ${file} MODE-DIFF`); }
  }
  for (const family of families) {
    const { plan, source, model } = family;
    const manifest = batch.manifests.get(plan.entry);
    // Reuse the existing named-declaration proof with this batch's authentic composed outputs.
    const move = verifyTree({ ...family, originalSource: source, model, tree,
      emitted: { files: new Map(), manifest } });
    lines.push(...move.lines);
    if (!move.ok) ok = false;
    try {
      const logical = readBrowserLogicalSource(plan.entry, { plan, manifest, read: tree });
      const same = logical === source && JSON.stringify(normalizeAst(acornParse(logical))) === JSON.stringify(normalizeAst(acornParse(source)));
      logicalChecks.push({ entry: plan.entry, ok: same });
      lines.push(`logical: ${plan.entry} ${same ? 'OK' : 'DIFF'}`);
      if (!same) ok = false;
      const result = deriveFunctionRelocations({ source, model, plan, manifest, files: tree,
        baseline: JSON.parse(baseTree('lint/function-size-baseline.json') || '{"functions":{}}') });
      functionChecks.push({ entry: plan.entry, ...result });
      if (result.refusals.length) ok = false;
      lines.push(`functions: ${plan.entry} ${result.refusals.length ? result.refusals.map(r => r.detail).join('; ') : 'OK'}`);
    } catch (error) { ok = false; lines.push(`logical: ${plan.entry} ${error.message}`); }
    results.push({ ...family, originalSource: source, manifest, ok: move.ok });
  }
  const ledgers = verifyLedgers({ splits: results, tree, baseTree, target, countBaselineLints });
  lines.push(...ledgers.lines); ok = ok && ledgers.ok;
  return { ...batch, ok, code: ok ? 0 : 1, lines, results, byteChecks: batch.files.size, logicalChecks,
    functionChecks, companionChecks: [...companions.keys()], ledgerLines: ledgers.lines,
    manifest: batch.manifests.get(families[0]?.plan.entry) };
}

function ledgerTarget(staged, commitSha, cwd) {
  if (staged) return { cwd: path.resolve(cwd), staged: true };
  if (commitSha) return { cwd: path.resolve(cwd), commitSha };
  return null;
}

// Derive the source revision from the real merge parents. A conflict in an entry being
// split is refused, even if somebody supplied a plan for the conflict-marker bytes.
// The original of a split made inside a merge is the merge of its two parents -- a tree no single
// revision holds. `ours`/`theirs` are HEAD/MERGE_HEAD while the merge is staged, and <sha>^1/<sha>^2
// once it is committed (`verify --commit <merge> --merge-original`).
function mergeOriginal(cwd, ours = 'HEAD', theirs = 'MERGE_HEAD') {
  let output;
  try {
    output = execFileSync('git', ['merge-tree', '--write-tree', '--name-only', ours, theirs], {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (error.status !== 1 || !error.stdout) throw error;
    output = String(error.stdout); // git still emits the tree and conflicting paths at exit 1.
  }
  const lines = output.split('\n');
  const tree = lines.shift();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) throw new Error('merge-tree returned no tree');
  const separator = lines.indexOf('');
  if (separator < 0) throw new Error('merge-tree returned no conflict-list terminator');
  return { tree, conflicts: new Set(lines.slice(0, separator)) };
}

function mergeParentsFor(commitSha, cwd) {
  if (!commitSha) return { ours: 'HEAD', theirs: 'MERGE_HEAD' };
  const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', commitSha], { cwd, encoding: 'utf8' })
    .trim().split(/\s+/).slice(1);
  if (parents.length !== 2) throw new Error(`--merge-original --commit needs a two-parent merge; ${commitSha} has ${parents.length} parent(s)`);
  return { ours: parents[0], theirs: parents[1] };
}

function runVerify(argv = [], options = {}) {
  const planPaths = argv.flatMap((value, index) => value === '--plan' ? [argv[index + 1]] : []);
  if (!planPaths.length || planPaths.some(value => !value || value.startsWith('--'))) throw new Error('verify needs --plan <plan>');
  const commitSha = optionValue(argv, '--commit');
  const treeDir = optionValue(argv, '--tree');
  const staged = argv.includes('--staged');
  if (!staged && !commitSha && !treeDir) throw new Error('verify needs one of --staged | --commit <sha> | --tree <dir>');
  const cwd = options.cwd || process.cwd();
  const parent = commitSha ? `${commitSha}^` : 'HEAD';
  const explicitOriginal = optionValue(argv, '--original-rev');
  if (argv.includes('--merge-original') && (!(staged || commitSha) || explicitOriginal)) {
    throw new Error('--merge-original requires --staged or --commit <merge> and cannot be combined with --original-rev');
  }
  const mergeParents = argv.includes('--merge-original') ? mergeParentsFor(commitSha, cwd) : null;
  const merge = mergeParents ? mergeOriginal(cwd, mergeParents.ours, mergeParents.theirs) : null;
  const originalRev = merge?.tree || explicitOriginal || parent;
  const tree = relPath => {
    try {
      if (staged) return gitShow(`:${relPath}`, cwd);
      if (commitSha) return gitShow(`${commitSha}:${relPath}`, cwd);
      const target = path.join(path.resolve(cwd, treeDir), relPath);
      return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    } catch (_missing) { /* expected: a path the target revision does not hold */ return null; }
  };
  const parentTree = options.baseTree || (relPath => {
    try { return gitShow(`${originalRev}:${relPath}`, cwd); }
    catch (_missing) { /* expected: a ledger the original revision does not hold */ return null; }
  });
  const browserPlans = planPaths.map(planPath => ({ planPath, ...readPlan(path.resolve(cwd, planPath)) }));
  if (browserPlans.some(item => item.plan.kind === 'browser-classic')) return require('./classic-operations').verifyPlans({
    records: browserPlans, cwd, originalRev, staged, commitSha, treeDir, merge, countBaselineLints: options.countBaselineLints });
  if (browserPlans.some(item => item.plan.version === 2 && item.plan.kind === 'browser-iife')) {
    if (browserPlans.some(item => item.plan.version !== 2 || item.plan.kind !== 'browser-iife')) throw new Error('v2 browser batches cannot mix legacy plans');
    const treeMode = file => browserTreeMode({ cwd, treeDir, staged, commitSha, file });
    // The ORIGINAL revision may already hold the split -- its entry file IS the v2 stub the
    // emitter writes -- and then there is no unsplit pre-image to analyse. The family's own provenance is
    // the source of record: exactly as the export proof does, the source is read back out of the plan of
    // record, the manifest, the logical record and the members (readSplitFamily), the companions are
    // recovered from the DELIVERED pages (recoverBrowserCompanions), and the canonical emission is
    // byte-compared with every owned output of the target revision. The plan pins sourceSha256, so a
    // tampered member cannot reconstruct to the pinned original bytes.
    const preImages = browserPlans.map(item => parentTree(item.plan.entry));
    const alreadySplit = preImages.map(isBrowserSplitStub);
    if (alreadySplit.some(Boolean) && !alreadySplit.every(Boolean)) {
      throw new Error('v2 browser batches cannot mix a family the original revision already split with a first-time split');
    }
    const resumable = alreadySplit.length > 0 && alreadySplit.every(Boolean);
    const resolved = browserPlans.map((item, at) => {
      if (merge?.conflicts.has(item.plan.entry)) throw new Error(`split entry conflicts in original merge: ${item.plan.entry}`);
      return resumable
        ? readSplitFamily({ entry: item.plan.entry, plan: item.plan, planSha256: item.planSha256, read: tree })
        : { source: preImages[at] };
    });
    const families = browserPlans.map((item, at) => ({ ...item, source: resolved[at].source,
      model: modelForPlan(resolved[at].source, item.plan) }));
    const companions = resumable
      ? require('./browser-delivery').recoverBrowserCompanions({ manifests: resolved.map(row => row.manifest), read: tree, mode: treeMode })
      : undefined;
    const result = verifyBrowserBatch({ families, baseTree: parentTree, tree, root: cwd, companions,
      target: staged || commitSha ? ledgerTarget(staged, commitSha, cwd) : null,
      countBaselineLints: options.countBaselineLints, treeMode });
    for (const line of result.lines) process.stdout.write(`${line}\n`);
    return result;
  }
  const seen = new Set();
  const results = planPaths.map(planPath => {
    const { plan, planSha256 } = readPlan(path.resolve(cwd, planPath));
    if (seen.has(plan.entry)) throw new Error(`duplicate split entry: ${plan.entry}`);
    seen.add(plan.entry);
    if (merge?.conflicts.has(plan.entry)) {
      // A conflict on the entry itself has two shapes. When ONE parent carries the split (its
      // manifest is in that parent's tree) and the other carries the unsplit entry, no proof can be
      // produced inside this merge -- the emitted files of the split side are not the bytes a plan
      // describes here -- so the refusal names the way forward. Any other conflict keeps the plain
      // refusal, which is what a re-split of conflicted bytes is.
      const manifestRel = `${MANIFEST_DIR}/${slugFor(plan.entry)}.json`;
      const holdsSplit = (ref) => {
        try {
          gitShow(`${ref}:${manifestRel}`, cwd);
          return true;
        } catch (_missing) {
          /* expected: the other parent of the merge is the unsplit side */
          return false;
        }
      };
      const inHead = holdsSplit(mergeParents.ours);
      if (inHead !== holdsSplit(mergeParents.theirs)) {
        const ref = inHead ? mergeParents.ours : mergeParents.theirs;
        throw new Error(`split entry conflicts in the original merge: ${plan.entry} — ${ref} holds the split, the other parent the unsplit file; a re-split cannot be proved inside this merge. Keep the split side's loader and emitted files, port the other side's change into the emitted files without a new manifest (tools/logical-source.js pairs it), and commit the merge.`);
      }
      throw new Error(`split entry conflicts in the original merge: ${plan.entry}`);
    }
    const originalSource = gitShow(`${originalRev}:${plan.entry}`, cwd);
    if (plan.sourceSha256 && require('node:crypto').createHash('sha256').update(originalSource).digest('hex') !== plan.sourceSha256) {
      // A plan proves the commit that made its split. When the original revision already holds the
      // split (its manifest is there), the target is a later revision: its emitted files may have been
      // edited since, so no proof exists here. Name the way forward instead of a bare mismatch.
      const manifestRel = `${MANIFEST_DIR}/${slugFor(plan.entry)}.json`;
      let alreadySplit = true;
      try { gitShow(`${originalRev}:${manifestRel}`, cwd); }
      catch (_missing) { /* expected: the original revision is the unsplit side */ alreadySplit = false; }
      if (alreadySplit) {
        throw new Error(`split source digest differs from its original revision: ${plan.entry} -- ${originalRev} already holds this split (${manifestRel}), so the plan cannot be proved against a later revision. Verify the commit that made the split: --commit <split> (add --merge-original when the split was made inside a merge), with that commit's tools/split-file.js`);
      }
      throw new Error(`split source digest differs from its original revision: ${plan.entry}`);
    }
    const model = options.model ?? modelForPlan(originalSource, plan);
    const result = verifyTree({ plan, originalSource, model, tree, planPath, planSha256, cwd,
      containerSource: plan.container?.file ? gitShow(`${originalRev}:${plan.container.file}`, cwd) : undefined,
      shellSource: plan.container?.shellAssets ? gitShow(`${originalRev}:${plan.container.shellAssets}`, cwd) : undefined,
    });
    return { ...result, plan, originalSource };
  });
  const ledgerStage = verifyLedgers({ splits: results.map(({ plan, manifest, originalSource }) => ({ plan, manifest, originalSource })), tree,
    baseTree: staged || commitSha ? parentTree : null, target: ledgerTarget(staged, commitSha, cwd),
    countBaselineLints: options.countBaselineLints });
  const lines = [...results.flatMap(result => result.lines), ...ledgerStage.lines];
  const ok = results.every(result => result.ok) && ledgerStage.ok;
  for (const line of lines) process.stdout.write(`${line}\n`);
  return { ...results[0], code: ok ? 0 : 1, ok, lines, results, ledgerLines: ledgerStage.lines };
}

if (require.main === module) {
  try {
    const result = runVerify(process.argv.slice(2));
    if (result.code !== 0) process.exitCode = result.code;
  } catch (error) {
    process.stderr.write(`[split-file/verify] ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { verifyBrowserBatch, verifyTree, runVerify, verifyLedgers, compareBytes, compareNodeTestTitles, compareClosurePolicy, mergeOriginal };
