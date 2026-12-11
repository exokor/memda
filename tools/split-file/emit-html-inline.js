#!/usr/bin/env node
'use strict';

// HTML inline-script splitting. The inline <script> block of an HTML page is replaced IN PLACE by one classic-script tag per
// emitted file: `<script src="js/index/fn-NN-<slug>.js?v=__CTM_ASSET_EPOCH__"></script>` for every
// function part in plan order, then `<script src="js/index/init-NN.js?v=…"></script>` for every init
// file in order. Nothing else in the document moves, and no identifier is rewritten: function
// declarations are instantiated before any init file runs (two-phase order), and the init files'
// top-level let/const/class land in the same global declarative record the single block populated.
//
// emitHtmlInline({ source, model, plan, planPath }) ->
//   { files: Map<relPath, string>, entry, manifest, budgets }
// runApply(argv, options) implements `apply --plan P [--dry-run DIR]` for kind html-inline.

const fs = require('node:fs');
const path = require('node:path');
const { buildRewrites, countLines, splitRefusal, oversizeRow, DESIGN_TITLE, assertEmittedParses } = require('./rewrite-ops');
const { sha256, writeTree, ensureEmptyDir, optionValue, MANIFEST_DIR, slugFor } = require('./emit-cjs');

const ASSET_EPOCH = '__CTM_ASSET_EPOCH__';

// The tags that stand in for the block, indented like the tag they replace.
function blockTags(plan, rewrites, indent) {
  const relativeDir = path.posix.relative(path.posix.dirname(plan.entry), plan.layout.dir) || '.';
  const rows = [];
  for (const part of rewrites.parts) rows.push(`<script src="${relativeDir}/fn-${part.id}.js?v=${ASSET_EPOCH}"></script>`);
  for (const init of rewrites.inits) rows.push(`<script src="${relativeDir}/init-${init.id}.js?v=${ASSET_EPOCH}"></script>`);
  return rows.join(`\n${indent}`);
}

function emitHtmlInline(options = {}) {
  const { source, model, plan } = options;
  const block = model.block;
  if (!block) throw splitRefusal('bad-model', 'html-inline emit needs a Model carrying the inline <script> block');
  if (block.contentEnd > source.length) throw splitRefusal('bad-model', 'the block runs past the end of the document');
  const rewrites = buildRewrites({
    source: model.body, model, plan, planPath: options.planPath || '<plan>',
  });

  const files = new Map();
  for (const part of rewrites.parts) files.set(part.relPath, part.text);
  for (const init of rewrites.inits) files.set(init.relPath, init.text);

  // The whole document with exactly one splice: [tagStart, tagEnd) -> the tag list. Every other byte is
  // the original, which is what makes "byte-identical outside the block" checkable without diffing.
  const tags = blockTags(plan, rewrites, block.indent || '');
  const entry = `${source.slice(0, block.tagStart)}${tags}${source.slice(block.tagEnd)}`;
  files.set(plan.entry, entry);

  // The cap bounds the files this split CREATES -- the fn/init files. The page itself is an existing
  // document the split edits in place (one splice); its remaining length is markup, not code the
  // planner could cut, which is the same exemption tools/split-file/emit-browser-iife.js makes for the
  // container page and the precache list.
  const cap = Number.isFinite(Number(plan.cap)) ? Number(plan.cap) : Infinity;
  const oversize = [];
  for (const [relPath, text] of files) {
    if (relPath === plan.entry) continue;
    const lines = countLines(text);
    if (lines <= cap) continue;
    // A part holding exactly one function longer than the cap has no mechanical cut left; it is
    // carried as a frozen oversize file and recorded in the manifest instead of refusing the split.
    const row = oversizeRow(rewrites, relPath, lines, cap);
    if (row) oversize.push(row);
    else throw splitRefusal('emitted-over-cap', `${relPath} is ${lines} lines (plan.cap ${cap})`, { path: relPath, lines });
  }

  assertEmittedParses(files);
  const manifest = {
    version: 1,
    entry: plan.entry,
    kind: 'html-inline',
    planSha256: options.planSha256 || sha256(JSON.stringify(plan)),
    state: null,
    files: [...files.keys()],
    names: Object.fromEntries(rewrites.names),
    splices: rewrites.splices,
    oversize,
  };
  return { files, entry, manifest, rewrites };
}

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

  const { analyze } = require('./analyze.js');
  const model = options.model ?? analyze(source, { kind: 'html-inline', entry: plan.entry, block: plan.block });
  const { files, manifest } = emitHtmlInline({ source, model, plan, planPath, planSha256 });

  const root = dryRun ? path.resolve(cwd, dryRun) : cwd;
  if (dryRun) ensureEmptyDir(root);
  const written = writeTree(root, files, manifest, plan.entry);
  const lines = [`apply: ${plan.entry} -> ${files.size} file(s) [html-inline]${dryRun ? ` under ${dryRun}` : ''}`]
    .concat(written.map((item) => `  ${item}`));
  for (const line of lines) process.stdout.write(`${line}\n`);
  return { code: 0, lines, files, manifest, root };
}

if (require.main === module) {
  try {
    runApply(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[split-file/emit-html-inline] ${error.message}\n`);
    process.exitCode = error.code === 'plan-refusals' ? 3 : 2;
  }
}

module.exports = { emitHtmlInline, runApply, blockTags, ASSET_EPOCH, MANIFEST_DIR, slugFor, DESIGN_TITLE };
