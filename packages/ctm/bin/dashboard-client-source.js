'use strict';
// @test-inputs: ../public/index.html ../public/js/dashboard-client-function-order.json ../public/js/core/session-commands.js ../public/js/core/session-selectors.js ../public/js/core/mobile-home-screen-root.js ../public/js/terminal/runtime-*.js ../public/js/dashboard/ ../../../tools/lib/a4-virtual.js

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
const { maskStringsAndComments } = require('../../../tools/source-slice');

// `terminal/runtime-NN.js` and its hand-split siblings `terminal/runtime-NN-<suffix>.js` (the tag
// immediately after the original's, so the composed source keeps the same declaration order).
const EXTRACTED_SOURCE_RE = /^js\/(?:core\/(?:session-(?:commands|selectors)|mobile-home-screen-root)|terminal\/runtime-\d+(?:-[a-z0-9]+)*)\.js$/;

// Once index.html is split, the document no longer holds the block's code -- it holds one
// `<script src="js/index/<file>?v=...">` tag per emitted file, in load order. Those tags ARE the
// manifest, and the files they name are read straight out of `public/`, so this composition needs
// nothing outside `packages/ctm/`: it is the same read the shipped
// `packages/ctm/bin/generate-ws-client-live-golden.js` performs, and the tag regex below is
// deliberately identical to its `INDEX_PART_TAG_RE`.
//
// The composed source stays a SUPERSET of today's: the six extracted sibling modules inline exactly as
// before (their files still exist and still carry the code they always did), and the run of emitted-file
// tags stands in for the block as `// @@part <src>` + that file's bytes, in tag order -- every
// declaration the split moved, in load order, which is the logical source. Returns null while the
// entry carries no such tag, so the pre-split composition is unchanged byte for byte.
const INDEX_PART_TAG_RE = /<script\s+src="(js\/index\/[^"?]+)(?:\?[^"]*)?"[^>]*><\/script>/g;

function _splitInlineSource(root, html) {
  const files = new Set();
  const chunks = [];
  for (const match of String(html || '').matchAll(INDEX_PART_TAG_RE)) {
    const src = match[1];
    if (files.has(src)) continue;
    files.add(src);
    chunks.push(`// @@part ${src}\n${fs.readFileSync(path.join(root, 'public', src), 'utf8')}`);
  }
  return files.size ? { files, source: chunks.join('\n') } : null;
}

// The src of a `<script>` tag's attribute text, `null` when the tag carries none. `data-test-inlined-src`
// (the module replacement below) is not a src: only whitespace or the attribute string's start precedes it.
function _scriptSrc(attrs) {
  const match = /(?:^|\s)src\s*=\s*["']([^"']+)["']/i.exec(String(attrs || ''));
  return match ? String(match[1]).split('?', 1)[0].replace(/^\//, '') : null;
}

function commentMarkup(source) {
  return String(source || '').split(/\r?\n/).map(line => `// ${line}`).join('\n');
}

function functionSpans(source) {
  const masked = maskNonCode(source);
  const spans = [];
  const pattern = /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm;
  let match;
  let coveredUntil = -1;
  while ((match = pattern.exec(masked))) {
    if (match.index < coveredUntil) continue;
    let parenDepth = 0;
    let bodyStart = -1;
    for (let cursor = masked.indexOf('(', match.index); cursor < masked.length; cursor += 1) {
      if (masked[cursor] === '(') parenDepth += 1;
      else if (masked[cursor] === ')' && --parenDepth === 0) {
        bodyStart = masked.indexOf('{', cursor + 1);
        break;
      }
    }
    if (bodyStart < 0) continue;
    let braceDepth = 0;
    let end = -1;
    for (let cursor = bodyStart; cursor < masked.length; cursor += 1) {
      if (masked[cursor] === '{') braceDepth += 1;
      else if (masked[cursor] === '}' && --braceDepth === 0) {
        end = cursor + 1;
        break;
      }
    }
    if (end < 0) continue;
    spans.push({ name: match[1], start: match.index, end, text: source.slice(match.index, end) });
    coveredUntil = end;
  }
  return spans;
}

function logicalFunctionTape(source, order) {
  if (!Array.isArray(order) || !order.length) return source;
  const spans = functionSpans(source);
  const ordinal = new Map(order.map((name, index) => [name, index]));
  const functions = [...spans].sort((a, b) => (
    (ordinal.get(a.name) ?? Number.MAX_SAFE_INTEGER) - (ordinal.get(b.name) ?? Number.MAX_SAFE_INTEGER)
      || a.start - b.start
  ));
  const body = [];
  let cursor = 0;
  for (const span of spans) {
    body.push(source.slice(cursor, span.start));
    body.push(`\n// logical-function:${span.name}\n`);
    cursor = span.end;
  }
  body.push(source.slice(cursor));
  body.push('\n// --- logical dashboard function tape (physical modules may move) ---\n');
  body.push(functions.map(span => span.text).join('\n\n'));
  return body.join('');
}

// Memoize composition/masking by captured input bytes, not file stat hints.
// Each call captures every declared input once; key and composition use that
// same snapshot, so a concurrent rewrite cannot bind old metadata to new text.
const _dashboardSourceCache = new Map(); // root -> { key, source }
const _dashboardSourceMaskedCache = new Map(); // root -> { key, source, masked }

function _captureDashboardInputs(root) {
  const htmlPath = path.join(root, 'public', 'index.html');
  const orderPath = path.join(root, 'public', 'js', 'dashboard-client-function-order.json');
  const htmlBytes = fs.readFileSync(htmlPath);
  let html = htmlBytes.toString('utf8');
  const a4Inputs = [];
  if (html.includes('@a4-')) {
    // A4 (docs/contributing/split-files.md): index.html split by tools/split-section.js --mode script
    // (or carrying generated <script> lines of other split entries) reads as its virtual text --
    // the pre-split page -- so pins and function extraction see the original inline script.
    // eslint-disable-next-line global-require -- only split pages pay for the A4 reader
    const { composeVirtual } = require('../../../tools/lib/a4-virtual');
    html = composeVirtual({
      entryText: html,
      entryAbs: htmlPath,
      readSection: (file) => {
        const bytes = fs.readFileSync(file);
        a4Inputs.push([path.relative(path.join(root, 'public'), file).split(path.sep).join('/'), bytes]);
        return bytes.toString('utf8');
      },
    }).text;
  }
  let orderBytes = null;
  try { orderBytes = fs.readFileSync(orderPath); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const inputs = [['index.html', htmlBytes], ['js/dashboard-client-function-order.json', orderBytes], ...a4Inputs];
  const modules = new Map();
  const scriptSrcRe = /<script\b([^>]*?)\bsrc=["']([^"']+)["']([^>]*)><\/script>/gi;
  let match;
  while ((match = scriptSrcRe.exec(html))) {
    const src = String(match[2]).split('?', 1)[0].replace(/^\//, '');
    if (EXTRACTED_SOURCE_RE.test(src) && !modules.has(src)) {
      const bytes = fs.readFileSync(path.join(root, 'public', src));
      modules.set(src, bytes.toString('utf8'));
      inputs.push([src, bytes]);
    }
  }
  // The split's substitute for the block is an input like any other: the composed part bytes are hashed
  // into the cache key so a rewritten part invalidates the composition instead of binding new files to a
  // stale source.
  const logical = _splitInlineSource(root, html);
  inputs.push(['logical-source', logical ? Buffer.from(logical.source, 'utf8') : null]);
  const hash = crypto.createHash('sha256');
  for (const [name, bytes] of inputs) {
    hash.update(JSON.stringify([name, bytes === null ? null : bytes.length]) + '\n');
    if (bytes !== null) hash.update(bytes);
  }
  let order = [];
  try { order = JSON.parse(orderBytes?.toString('utf8') || '').functions || []; }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { root, key: hash.digest('hex'), html, modules, order, logical };
}

function _sourceFromCaptured(snapshot) {
  const { root, key } = snapshot;
  const cached = _dashboardSourceCache.get(root);
  if (cached && cached.key === key) return cached.source;
  const source = _readDashboardClientSourceUncached(snapshot);
  _dashboardSourceCache.set(root, { key, source });
  return source;
}

function readDashboardClientSource(root) {
  return _sourceFromCaptured(_captureDashboardInputs(root));
}

// Both variants consume one captured snapshot per call; warm content reuses
// the same composition and the same length-preserving mask.
function readDashboardClientSourceMasked(root) {
  const snapshot = _captureDashboardInputs(root);
  const { key } = snapshot;
  const cached = _dashboardSourceMaskedCache.get(root);
  if (cached && cached.key === key) return { source: cached.source, masked: cached.masked };
  const source = _sourceFromCaptured(snapshot);
  const masked = maskStringsAndComments(source);
  _dashboardSourceMaskedCache.set(root, { key, source, masked });
  return { source, masked };
}

function _readDashboardClientSourceUncached({ html, modules, order, logical }) {
  const inlined = html.replace(
    /<script\b([^>]*?)\bsrc=["']([^"']+)["']([^>]*)><\/script>/gi,
    (tag, before, rawSrc) => {
      const src = String(rawSrc).split('?', 1)[0].replace(/^\//, '');
      if (!EXTRACTED_SOURCE_RE.test(src)) return tag;
      return `<script data-test-inlined-src="${src}">\n${modules.get(src)}\n</script>`;
    },
  );
  const output = [];
  const script = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let cursor = 0;
  let match;
  let emittedLogical = false;
  while ((match = script.exec(inlined))) {
    output.push(commentMarkup(inlined.slice(cursor, match.index)));
    const attrs = match[1] || '';
    const src = _scriptSrc(attrs);
    if (logical && src && logical.files.has(src)) {
      // The run of tags the emit wrote in place of the block becomes the block's own text, once.
      if (!emittedLogical) {
        output.push(logical.source);
        emittedLogical = true;
      }
    } else if (src) {
      output.push(commentMarkup(match[0]));
    } else {
      output.push(commentMarkup(`<script${attrs}>`));
      output.push(match[2]);
      output.push(commentMarkup('</script>'));
    }
    cursor = script.lastIndex;
  }
  output.push(commentMarkup(inlined.slice(cursor)));
  const flattened = output.join('\n');
  return logicalFunctionTape(flattened, order);
}

module.exports = {
  EXTRACTED_SOURCE_RE,
  commentMarkup,
  functionSpans,
  logicalFunctionTape,
  readDashboardClientSource,
  readDashboardClientSourceMasked,
};
