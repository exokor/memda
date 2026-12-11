#!/usr/bin/env node
'use strict';

// Emit a
// node-test plan as `<dir>/<base>.NN.test.js` siblings. Like emit-html-inline, this is a purely textual
// cut: every emitted chunk is `source.slice(start, end)` of the entry's own bytes -- nothing is reprinted
// from the AST, no identifier is rewritten. Both sides of the proof share ONE renderer, `renderFragment`,
// so `verify` re-derives exactly what `apply` wrote.
//
// Fragment text = header + directives ('use strict' prologue, if the entry had one) + the fragment's
// preamble closure + its units, joined by '\n', with a trailing newline. A nested fragment is
// wrapped in `describe(<same literal source text>, () => {` … `});` and carries the body's own preamble.
//
// emitNodeTest({ source, model, plan }) -> { files: Map<relPath, string>, manifest }
// runApply(argv, options) implements `apply --plan P [--dry-run DIR]` for kind node-test: it writes the
// fragments and the manifest and DELETES the entry (the dry-run tree simply never holds it).

const fs = require('node:fs');
const path = require('node:path');
const { countLines, splitRefusal } = require('./rewrite-ops');
const { sha256, writeTree, ensureEmptyDir, optionValue } = require('./emit-cjs');
const { analyzeNodeTest, classifyDescribeBody, describeCandidate, chunkText } = require('./analyze-node-test.js');

function rangeKey(range) {
  return `${range[0]}:${range[1]}`;
}

// The single renderer: fragment descriptor -> the exact bytes apply writes and verify re-derives.
function renderFragment(source, model, fragment) {
  const chunks = [];
  const header = chunkText(model.header.text);
  if (header.length > 0) chunks.push(header);
  for (const directive of model.directives || []) chunks.push(chunkText(directive.text));

  const preambleById = new Map((model.preamble || []).map((entry) => [entry.id, entry]));
  for (const id of fragment.preamble || []) {
    const entry = preambleById.get(id);
    if (!entry) throw splitRefusal('bad-plan', `fragment preamble id ${id} is not a preamble statement of ${model.entry || 'the entry'}`);
    chunks.push(chunkText(source.slice(entry.start, entry.end)));
  }

  if (fragment.nested) {
    const wrapper = (model.units || []).find((unit) => rangeKey(unit.range) === rangeKey(fragment.nested.wrapper));
    if (!wrapper) throw splitRefusal('bad-plan', `nested wrapper ${fragment.nested.wrapper} is not a unit of ${model.entry || 'the entry'}`);
    const candidate = describeCandidate(wrapper.node);
    if (!candidate) throw splitRefusal('bad-plan', `nested wrapper ${fragment.nested.wrapper} is not a describe(<literal>, () => {}) call`);
    const body = classifyDescribeBody(candidate, source, model.fns);
    const byRange = new Map([...body.preamble, ...body.units].map((entry) => [rangeKey(entry.range), entry]));
    chunks.push(`describe(${fragment.nested.titleLiteral}, () => {`);
    for (const range of fragment.nested.bodyPreamble || []) {
      const entry = byRange.get(rangeKey(range));
      if (!entry) throw splitRefusal('bad-plan', `nested body preamble ${range} is not a describe-body statement`);
      chunks.push(chunkText(source.slice(entry.start, entry.end)));
    }
    for (const unit of fragment.nested.units || []) {
      const entry = byRange.get(rangeKey(unit.range));
      if (!entry) throw splitRefusal('bad-plan', `nested body unit ${unit.range} is not a describe-body statement`);
      chunks.push(chunkText(source.slice(entry.start, entry.end)));
    }
    chunks.push('});');
  } else {
    const byRange = new Map((model.units || []).map((unit) => [rangeKey(unit.range), unit]));
    for (const unit of fragment.units || []) {
      const entry = byRange.get(rangeKey(unit.range));
      if (!entry) throw splitRefusal('bad-plan', `fragment unit ${unit.range} is not a top-level unit of ${model.entry || 'the entry'}`);
      chunks.push(chunkText(source.slice(entry.start, entry.end)));
    }
  }

  return `${chunks.filter((chunk) => chunk.length > 0).join('\n')}\n`;
}

function emitNodeTest(options = {}) {
  const { source, plan } = options;
  const model = options.model
    || analyzeNodeTest(source, { entry: plan.entry, kind: 'node-test' });
  const cap = Number.isFinite(Number(plan.cap)) ? Number(plan.cap) : Infinity;
  const files = new Map();
  for (const fragment of plan.fragments || []) {
    const text = renderFragment(source, model, fragment);
    const lines = countLines(text);
    // R-5's cap is enforced at plan time; the emitter re-checks it so a hand-edited plan cannot slip past.
    if (lines > cap) throw splitRefusal('emitted-over-cap', `${fragment.path} is ${lines} lines (plan.cap ${cap})`, { path: fragment.path, lines });
    files.set(fragment.path, text);
  }
  const fragmentPaths = (plan.fragments || []).map((fragment) => fragment.path);
  const manifest = {
    version: 1,
    entry: plan.entry,
    kind: 'node-test',
    planSha256: options.planSha256 || sha256(JSON.stringify(plan)),
    files: fragmentPaths,
    fragments: fragmentPaths,
    splices: [],
    deleted: [plan.entry],
  };
  return { files, entry: null, manifest };
}

// apply --plan P [--dry-run DIR]
function runApply(argv = [], options = {}) {
  const planPath = optionValue(argv, '--plan');
  if (!planPath) throw splitRefusal('usage', 'apply needs --plan <plan>');
  const dryRun = optionValue(argv, '--dry-run');
  const cwd = options.cwd || process.cwd();
  const { readPlan } = require('./emit-cjs');
  const { plan, planSha256 } = readPlan(planPath);

  const entryAbs = path.resolve(cwd, plan.entry);
  const source = options.source ?? fs.readFileSync(entryAbs, 'utf8');
  if (plan.sourceSha256 && sha256(source) !== plan.sourceSha256) {
    throw splitRefusal('source-sha-mismatch', `${plan.entry} does not match plan.sourceSha256`, { entry: plan.entry });
  }
  if (Array.isArray(plan.refusals) && plan.refusals.length) {
    throw splitRefusal('plan-refusals', `plan carries ${plan.refusals.length} refusal(s)`);
  }

  const model = options.model ?? analyzeNodeTest(source, { entry: plan.entry, kind: 'node-test' });
  const { files, manifest } = emitNodeTest({ source, model, plan, planPath, planSha256 });

  const root = dryRun ? path.resolve(cwd, dryRun) : cwd;
  if (dryRun) ensureEmptyDir(root);
  const written = writeTree(root, files, manifest, plan.entry);
  // The entry is deleted by apply -- the sibling fragments replace it. A dry-run tree never held it.
  if (!dryRun) fs.rmSync(entryAbs, { force: true });

  const lines = [`apply: ${plan.entry} -> ${files.size} file(s) [node-test]${dryRun ? ` under ${dryRun}` : ''}`]
    .concat(written.map((item) => `  ${item}`));
  for (const line of lines) process.stdout.write(`${line}\n`);
  return { code: 0, lines, files, manifest, root };
}

if (require.main === module) {
  try {
    runApply(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[split-file/emit-node-test] ${error.message}\n`);
    process.exitCode = error.code === 'plan-refusals' ? 3 : 2;
  }
}

module.exports = { emitNodeTest, runApply, renderFragment, rangeKey };
