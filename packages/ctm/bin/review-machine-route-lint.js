#!/usr/bin/env node
'use strict';

// review-machine-route-lint.js — cross-box document review.
//
// An open review holds exactly ONE machine ('' = this hub). Every review request must be
// built by the single chokepoint — the reviews `api()` wrapper, or `ReviewTarget.url()` /
// a `CTMFileResolutionClient.build*Url()` builder for the raw/`<iframe>`/new-tab cases.
// A raw `/api/reviews…` (or `/review…`) string literal anywhere else is a gate failure,
// because ids are per-machine: an un-routed request silently hits the wrong box.
//
// Rule per string/template literal that begins with `/api/review` or `/review`:
//   (a) under public/js/: it is the first argument of a call to `api` or `<x>.api`
//       (the reviews wrapper appends `machine=crState.machine` itself), OR
//   (b) it is an argument (at any depth) of `ReviewTarget.url(...)`, a
//       `build{ HtmlPreview,RawText,FileResolve,ServeHtml }Url(...)` method of
//       CTMFileResolutionClient, or file-resolution-client.js's own `referenceUrl(route, …)`, OR
//   (c) its file is in `localOnly` (a route that is hub-only by design), OR
//   (d) its file:line is in `pendingPhone` (a public/m site awaiting conversion — validated:
//       an entry whose line no longer holds a literal fails, so the list cannot rot).
// public/js/reviews.js needs no `api`-argument proof for the pure CTMSourceViewCore path
// builders (`buildSourceRequestPath` returns a `/reviews/…` literal that callers hand to
// `api()`): inside it, only a literal passed straight to `fetch(...)` is a violation.
//
// Usage: node bin/review-machine-route-lint.js [--config <path>] [--root <dir>]

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const PROJECT_ROOT = path.join(__dirname, '..');
const CONFIG_PATH = path.join(PROJECT_ROOT, 'lint/review-machine-route.config.json');
const REVIEWS_FILE = 'public/js/reviews.js';
const REVIEW_PREFIX = /^\/api\/review|^\/review/;
const BUILD_URL_METHODS = new Set([
  'buildHtmlPreviewUrl', 'buildRawTextUrl', 'buildFileResolveUrl', 'buildServeHtmlUrl',
]);

function parseArgs(argv) {
  const out = { config: CONFIG_PATH, root: PROJECT_ROOT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') out.config = path.resolve(process.cwd(), argv[++i]);
    else if (argv[i] === '--root') out.root = path.resolve(process.cwd(), argv[++i]);
  }
  return out;
}

function listJsFiles(root) {
  const files = [];
  const walkDir = (rel, recurse) => {
    const abs = path.join(root, rel);
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = path.join(rel, e.name);
      if (e.isDirectory()) {
        if (recurse && e.name !== 'node_modules' && e.name !== 'vendor') walkDir(child, true);
      } else if (e.isFile() && e.name.endsWith('.js')) {
        files.push(child.split(path.sep).join('/'));
      }
    }
  };
  walkDir('public/js', true);
  walkDir('public/m', false);
  return files;
}

function parse(source, file) {
  const opts = { ecmaVersion: 'latest', allowHashBang: true, locations: true };
  try {
    return acorn.parse(source, { ...opts, sourceType: 'script' });
  } catch (scriptError) {
    try {
      return acorn.parse(source, { ...opts, sourceType: 'module' });
    } catch (moduleError) {
      throw new Error(`review-machine-route-lint: cannot parse ${file}: ${moduleError.message}`);
    }
  }
}

function calleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return { name: callee.name, member: false };
  if ((callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')
    && !callee.computed && callee.property && callee.property.type === 'Identifier') {
    return { name: callee.property.name, member: true, object: callee.object };
  }
  return null;
}

function callMatchesApi(call) {
  const c = calleeName(call.callee);
  return !!c && c.name === 'api';
}

function callMatchesBuilder(call) {
  const c = calleeName(call.callee);
  if (!c) return false;
  if (c.name === 'referenceUrl') return true; // file-resolution-client.js internals
  if (c.member && BUILD_URL_METHODS.has(c.name)) return true; // CTMFileResolutionClient.build*Url
  return false;
}

function callMatchesReviewTargetUrl(call) {
  const c = calleeName(call.callee);
  return !!c && c.name === 'url' && c.object && c.object.type === 'Identifier'
    && c.object.name === 'ReviewTarget';
}

function callMatchesFetch(call) {
  const c = calleeName(call.callee);
  return !!c && c.name === 'fetch' && !c.member;
}

// A node X is "at or below" the literal iff X is in the literal's ancestor chain (inclusive).
function argContainsLiteral(call, literalNode, ancestorSet) {
  return call.arguments.some((arg) =>
    arg === literalNode || (ancestorSet.has(arg) && arg.type !== 'SpreadElement')
    || (arg.type === 'SpreadElement' && ancestorSet.has(arg)));
}

function valuesOf(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node.type === 'TemplateLiteral') {
    // Only a literal that STARTS with the route prefix matters; keep the first quasi plus
    // enough to test the prefix. A `${…}`-leading template is not a route literal.
    const first = node.quasis.length ? node.quasis[0].value.cooked || '' : '';
    return [first];
  }
  return [];
}

function lintSource(file, source, config) {
  const violations = [];
  const literals = []; // { line, value }
  const ast = parse(source, file);
  const localOnly = new Set((config.localOnly || []).map((e) => e.file));
  if (localOnly.has(file)) return { violations, literals };

  const pathBuilders = new Set(config.pathBuilders || []);
  walk.fullAncestor(ast, (node, _state, ancestors) => {
    // A declared path builder's RESULT must go straight into api() (which appends the machine) —
    // checked at every call site in every file, so the builder's own literal stays safe.
    if (node.type === 'CallExpression') {
      const c = calleeName(node.callee);
      if (c && pathBuilders.has(c.name)) {
        const parent = ancestors[ancestors.length - 2];
        const ok = parent && parent.type === 'CallExpression' && callMatchesApi(parent) && parent.arguments[0] === node;
        if (!ok) violations.push({ file, line: node.loc.start.line, value: c.name + '(...)', reason: 'path builder result must be the first argument of api() so the machine is appended' });
      }
    }
    const values = valuesOf(node);
    if (!values.length) return;
    for (const value of values) {
      if (!REVIEW_PREFIX.test(value)) continue;
      const line = node.loc.start.line;
      literals.push({ line, value });

      const chain = ancestors.slice(0, -1).reverse(); // closest-first, excludes the node
      const ancestorSet = new Set(ancestors);
      let isFetchArg = false;
      let isApiFirstArg = false;
      let isBuilderArg = false;
      for (const a of chain) {
        if (a.type !== 'CallExpression' && a.type !== 'NewExpression') continue;
        if (!argContainsLiteral(a, node, ancestorSet)) continue;
        if (callMatchesFetch(a)) isFetchArg = true;
        if (a.type === 'CallExpression' && callMatchesApi(a)
          && (a.arguments[0] === node || ancestorSet.has(a.arguments[0]))) isApiFirstArg = true;
        if (a.type === 'CallExpression' && (callMatchesBuilder(a) || callMatchesReviewTargetUrl(a))) isBuilderArg = true;
      }

      const inBuilder = ancestors.some((anc) => (anc.type === 'FunctionDeclaration' || anc.type === 'FunctionExpression')
        && anc.id && pathBuilders.has(anc.id.name));
      if (inBuilder && !isFetchArg) continue;
      if (file === REVIEWS_FILE) {
        // reviews.js: every review literal is the first argument of api() or sits inside a builder /
        // ReviewTarget.url() — a literal used any other way (an href, window.open, a raw fetch)
        // would leave the machine off the request.
        if (isApiFirstArg && !isFetchArg) continue;
        if (isBuilderArg) continue;
        violations.push({ file, line, value, reason: isFetchArg
          ? 'raw fetch() in reviews.js — use api() or ReviewTarget.url()'
          : 'review URL in reviews.js outside api()/ReviewTarget.url() — the machine would be dropped' });
        continue;
      }
      const underClientJs = file.startsWith('public/js/');
      if (underClientJs && isApiFirstArg) continue;
      if (isBuilderArg) continue;
      violations.push({ file, line, value, reason: 'raw review URL outside the ReviewTarget/api() chokepoint' });
    }
  });
  return { violations, literals };
}

// Walk `root` (a project dir holding public/js + public/m) with `cfg`, returning every
// violation (raw review literals plus stale pendingPhone entries). Shared by main() and tests.
function runLint(root, cfg) {
  const files = listJsFiles(root);
  const violations = [];
  const seenLines = new Map(); // file -> Set(line)
  const pendingKey = new Set((cfg.pendingPhone || []).map((e) => `${e.file}:${e.line}`));

  for (const file of files) {
    const abs = path.join(root, file);
    const { violations: v, literals } = lintSource(file, fs.readFileSync(abs, 'utf8'), cfg);
    // A pendingPhone site is a deliberate deferral — allowed now, and validated below.
    violations.push(...v.filter((x) => !pendingKey.has(`${x.file}:${x.line}`)));
    seenLines.set(file, new Set(literals.map((l) => l.line)));
  }

  // pendingPhone entries must still name a live review literal — a vanished site is a stale
  // exemption and fails the lint so the list cannot rot.
  for (const entry of cfg.pendingPhone || []) {
    const lines = seenLines.get(entry.file);
    if (!lines || !lines.has(entry.line)) {
      violations.push({
        file: entry.file,
        line: entry.line,
        value: '',
        reason: 'stale pendingPhone entry — no review URL literal at this file:line (the phone conversion may have landed; drop the entry)',
      });
    }
  }
  return { violations, files };
}

function main() {
  const { config, root } = parseArgs(process.argv.slice(2));
  const cfg = JSON.parse(fs.readFileSync(config, 'utf8'));
  const { violations, files } = runLint(root, cfg);
  if (violations.length) {
    for (const v of violations) {
      console.error(`[review-machine-route-lint] ${v.file}:${v.line}: ${v.reason}` + (v.value ? ` — ${v.value}` : ''));
    }
    console.error(`[review-machine-route-lint] failed: ${violations.length} violation(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(`[review-machine-route-lint] ok (${files.length} files, ${(cfg.pendingPhone || []).length} pendingPhone)`);
}

if (require.main === module) main();
module.exports = { lintSource, listJsFiles, runLint, REVIEW_PREFIX, PROJECT_ROOT };
