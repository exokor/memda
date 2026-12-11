'use strict';

// Complete authentic-base delivery composition. This module's emitter is pure: discovery reads,
// emission returns Maps, and apply performs publication only after every family passed preflight.
const fs = require('node:fs');
const path = require('node:path');
const { sha256, slugFor, MANIFEST_DIR, safePath } = require('./browser-common');
const { splitRefusal, countLines, assertEmittedParses } = require('./rewrite-ops');
const { buildBrowserCode } = require('./browser-provenance');
const { DEFAULT_LIMIT, measureSource } = require('../function-size-measure');
const refuse = (code, message) => { throw splitRefusal(code, message); };
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function publicRoot(entry) {
  const match = /^(.*?(?:^|\/)public)\//.exec(entry);
  if (!match) refuse('BR-PATH', `no served public root for ${entry}`);
  return match[1];
}

function pathForUrl(src, page, entry) {
  if (/^[a-z]+:|^\/\//i.test(src)) return null;
  const clean = src.split(/[?#]/)[0];
  return path.posix.normalize(path.posix.join(clean.startsWith('/') ? publicRoot(entry) : path.posix.dirname(page), clean));
}

function ownerTags(text, page, entry) {
  const tags = [];
  const comments = [...text.matchAll(/<!--[\s\S]*?-->/g)].map(m => [m.index, m.index + m[0].length]);
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const match of text.matchAll(re)) {
    if (comments.some(([start, end]) => start <= match.index && match.index < end)) continue;
    const attrs = match[1];
    const srcs = [...attrs.matchAll(/\bsrc\s*=\s*(["'])(.*?)\1/gi)];
    const looseSrcs = [...attrs.matchAll(/\bsrc\s*=\s*([^\s"'>]+)/gi)];
    if (!srcs.some(m => pathForUrl(m[2], page, entry) === entry)
      && !looseSrcs.some(m => pathForUrl(m[1], page, entry) === entry)) continue;
    const attrRe = /\s+([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gy;
    const names = new Set();
    let cursor = 0, attr;
    while ((attr = attrRe.exec(attrs)) !== null) {
      cursor = attrRe.lastIndex;
      const key = attr[1].toLowerCase();
      if (names.has(key) || key !== 'src' || attr[4] !== undefined) refuse('BR-ORDER', `${page}: duplicate/unsupported ${key}`);
      names.add(key);
    }
    if (attrs.slice(cursor).trim() || names.size !== 1 || srcs.length !== 1 || match[2].trim()) {
      refuse('BR-ORDER', `${page}: unsupported owner script tag`);
    }
    const src = srcs[0][2];
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const indent = text.slice(lineStart, match.index);
    tags.push({ start: match.index, end: match.index + match[0].length, originalTagOrAsset: match[0],
      src, queryToken: src.includes('?') ? src.slice(src.indexOf('?') + 1) : '',
      absolute: src.startsWith('/'), indent: /^[ \t]*$/.test(indent) ? indent : '' });
  }
  if (tags.length > 1) refuse('BR-ORDER', `${page}: duplicate owner tags for ${entry}`);
  return tags;
}

function discoverBrowserCompanions({ root, entries }) {
  const result = new Map();
  const pages = [];
  const scan = dir => {
    if (!fs.existsSync(path.join(root, dir))) return;
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, item.name);
      if (item.isSymbolicLink()) refuse('BR-PATH', `symlink in served namespace: ${rel}`);
      if (item.isDirectory()) scan(rel);
      else if (/\.html?$/i.test(item.name)) pages.push(rel);
    }
  };
  for (const dir of [...new Set(entries.map(publicRoot))].sort()) scan(dir);
  const add = file => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const stat = fs.lstatSync(path.join(root, file));
    if (!stat.isFile() || stat.isSymbolicLink()) refuse('BR-PATH', file);
    result.set(file, { text, sha256: sha256(text), mode: stat.mode & 0o111 ? 0o755 : 0o644 });
  };
  for (const page of pages.sort()) {
    const text = fs.readFileSync(path.join(root, page), 'utf8');
    if (!entries.some(entry => ownerTags(text, page, entry).length)) continue;
    add(page);
    const sw = path.posix.join(path.posix.dirname(page), 'sw.js');
    if (fs.existsSync(path.join(root, sw))) add(sw);
  }
  return result;
}

// The plan's companion rows are derived from the authentic inputs. `recorded`, when given, is the
// plan of record's own row set: the derived token set must match it, and its historical digests are
// carried through verbatim so proving a delivered page never rewrites the plan (or the logical
// record that hashes it). Nothing reads those digests; the region digest lives in the manifest.
function bindPlanCompanions(plan, companions, recorded = null) {
  const rows = [];
  const historical = (file, role) => {
    const row = (recorded || []).find(item => item.file === file && item.role === role);
    return row && typeof row.inputSha256 === 'string' ? { inputSha256: row.inputSha256 } : {};
  };
  for (const [file, input] of companions) {
    if (/\.html?$/i.test(file)) {
      for (const tag of ownerTags(input.text, file, plan.entry)) rows.push({ file, role: 'html', ...historical(file, 'html'),
        mode: input.mode, originalTagOrAsset: tag.originalTagOrAsset, queryToken: tag.queryToken });
    } else if (/\/sw\.js$/.test(file)) {
      const assets = shellRows(input.text, file, plan.entry);
      for (const asset of assets) rows.push({ file, role: 'shell-assets', ...historical(file, 'shell-assets'),
        mode: input.mode, originalTagOrAsset: asset.originalTagOrAsset, queryToken: asset.queryToken });
    }
  }
  plan.companions = rows.sort((a, b) => a.file.localeCompare(b.file));
  plan.containers = plan.companions.filter(c => c.role === 'html').map(c => ({ ...c }));
  if (!plan.containers.length) refuse('BR-CONSUMER', `no owner script tags for ${plan.entry}`);
  return plan;
}

function shellRows(text, file, entry) {
  const { parse } = require('./browser-provenance');
  const { visitPaths } = require('./browser-provenance');
  const rows = [];
  visitPaths(parse(text), node => {
    if (node.type !== 'VariableDeclarator' || node.id.name !== 'SHELL_ASSETS') return;
    if (node.init?.type !== 'ArrayExpression') refuse('BR-COMPANION', `${file}: SHELL_ASSETS is not an array`);
    for (const item of node.init.elements) {
      if (!item || item.type !== 'Literal' || typeof item.value !== 'string') continue;
      if (pathForUrl(item.value, file, entry) !== entry) continue;
      rows.push({ start: item.start, end: item.end, src: item.value, absolute: item.value.startsWith('/'),
        originalTagOrAsset: text.slice(item.start, item.end), quote: text[item.start],
        queryToken: item.value.includes('?') ? item.value.slice(item.value.indexOf('?') + 1) : '' });
    }
  });
  if (rows.length > 1) refuse('BR-ORDER', `${file}: duplicate shell owner asset`);
  return rows;
}

function memberUrl(member, page, entry, tag) {
  const base = tag.absolute ? `/${path.posix.relative(publicRoot(entry), member)}`
    : path.posix.relative(path.posix.dirname(page), member);
  return base + (tag.queryToken ? `?${tag.queryToken}` : '');
}

// One construction for emission and its inverse. The inverse recovers only recorded owner
// tokens, then proves the entire authentic input and the forward composition, including trivia.
function browserGroupReplacement(browserFiles, file, entry, tag, role) {
  if (role === 'html') return browserFiles.map(member => `<script src="${memberUrl(member, file, entry, tag)}"></script>`).join(`\n${tag.indent}`);
  if (role === 'shell-assets') return browserFiles.map(member => `${tag.quote}${memberUrl(member, file, entry, tag)}${tag.quote}`).join(',\n  ');
  refuse('BR-COMPANION', `unknown companion role ${role}`);
}

// The companion proof binds ONLY the region the split owns: the delivery group emitted in place of
// the original owner tag. Proving the recorded token, its unique canonical group and their digest
// never reads the rest of the page, so an unrelated edit elsewhere in the companion neither stales
// the pin nor hides a change to the owned region.
function proveCompanionRegion({ manifest, row, output }) {
  const scan = row.role === 'html' ? ownerTags : row.role === 'shell-assets' ? shellRows : null;
  if (!scan || typeof row.originalTagOrAsset !== 'string') refuse('BR-COMPANION', `invalid inverse ${row.file}`);
  const tokens = scan(row.role === 'html' ? row.originalTagOrAsset : `const SHELL_ASSETS=[${row.originalTagOrAsset}];`, row.file, manifest.entry);
  if (tokens.length !== 1 || tokens[0].originalTagOrAsset !== row.originalTagOrAsset || tokens[0].queryToken !== row.queryToken) {
    refuse('BR-COMPANION', `unproved original token ${row.file}`);
  }
  // The original token does not retain indentation. Recover it from the first emitted tag;
  // every subsequent line must match the same canonical group exactly.
  const tag = tokens[0];
  const first = browserGroupReplacement(manifest.browserFiles.slice(0, 1), row.file, manifest.entry, tag, row.role);
  const starts = [...output.matchAll(new RegExp(escapeRegExp(first), 'g'))].map(match => match.index);
  if (starts.length !== 1) refuse('BR-COMPANION', `nonunique delivery group ${row.file}`);
  const start = starts[0];
  if (row.role === 'html') {
    const indent = output.slice(output.lastIndexOf('\n', start - 1) + 1, start);
    tag.indent = /^[ \t]*$/.test(indent) ? indent : '';
  }
  const group = browserGroupReplacement(manifest.browserFiles, row.file, manifest.entry, tag, row.role);
  if (output.slice(start, start + group.length) !== group || output.indexOf(group, start + 1) !== -1) {
    refuse('BR-COMPANION', `noncanonical delivery group ${row.file}`);
  }
  const regionSha256 = companionRegionSha256(row, group);
  return { start, end: start + group.length, group, token: row.originalTagOrAsset, regionSha256 };
}

function companionRegionSha256(row, group) {
  return sha256(JSON.stringify([row.mode, row.originalTagOrAsset, row.queryToken, group]));
}

function recoverBrowserCompanions({ manifests, read, mode }) {
  const claims = new Map(), result = new Map();
  for (const manifest of manifests) for (const row of manifest.companions) {
    safePath(row.file);
    if (!claims.has(row.file)) claims.set(row.file, []);
    claims.get(row.file).push({ manifest, row });
  }
  for (const [file, rows] of [...claims].sort(([a], [b]) => a.localeCompare(b))) {
    const output = read(file), edits = [];
    if (typeof output !== 'string' || mode(file) !== rows[0].row.mode) refuse('BR-COMPANION', `stale output/mode ${file}`);
    const expectedMode = rows[0].row.mode;
    for (const { manifest, row } of rows) {
      if (row.mode !== expectedMode) refuse('BR-COMPANION', `conflicting companion claims ${file}`);
      const proof = proveCompanionRegion({ manifest, row, output });
      // The recorded region digest is the pin: every row carries one and it must match this read
      // byte for byte. The canonical re-emission still byte-compares every published file.
      if (typeof row.regionSha256 !== 'string' || row.regionSha256 !== proof.regionSha256) {
        refuse('BR-COMPANION', `stale delivery region ${file}`);
      }
      edits.push(proof);
    }
    edits.sort((a, b) => a.start - b.start);
    for (let i = 1; i < edits.length; i += 1) if (edits[i].start < edits[i - 1].end) refuse('BR-COMPANION', `overlapping delivery groups ${file}`);
    let text = output;
    for (const edit of [...edits].reverse()) text = text.slice(0, edit.start) + edit.token + text.slice(edit.end);
    // The recovered input is spliced back from the proved regions only, so its digest is a fact
    // about this read, not a stored whole-page pin. Canonical batch emission re-discovers the owner
    // against it and byte-compares the result before any caller can publish it.
    result.set(file, { text, sha256: sha256(text), mode: expectedMode });
  }
  return result;
}

function entryText(plan, browserFiles) {
  const relative = browserFiles.map(file => path.posix.relative(path.posix.dirname(plan.entry), file));
  if (relative.some(file => file.startsWith('../') || file.startsWith('/'))) refuse('BR-PATH', 'member outside entry family');
  const comments = [`// @split-browser-entry v2 ${plan.entryRole}`,
    ...relative.map(file => `// @split-browser-member ${file}`)];
  if (plan.entryRole === 'browser-identity') return `${comments.join('\n')}\n`;
  if (plan.entryRole !== 'commonjs-loader') refuse('BR-SOURCE', 'unknown browser entry role');
  const children = relative.map(file => `./${file}`);
  return `${comments.join('\n')}\n'use strict';\n`
    + `const children = [${children.map(child => `require.resolve(${JSON.stringify(child)})`).join(', ')}];\n`
    + 'const cachedCore = require.cache[children[0]];\n'
    + 'if (cachedCore && cachedCore.exports.S.__module !== module) {\n'
    + '  for (const child of children) delete require.cache[child];\n}\n'
    + `const C = require(${JSON.stringify(children[0])});\n`
    + 'C.S.__module = module; C.S.__require = require;\n'
    + 'C.S.__dirname = __dirname; C.S.__filename = __filename;\n'
    + children.slice(1).map(child => `require(${JSON.stringify(child)});\n`).join('');
}

function emitBrowserBatch({ families = [], companions = new Map(), root } = {}) {
  const files = new Map(), manifests = new Map(), provenance = new Map(), modes = new Map();
  const pending = new Map();
  const add = (file, text, mode = 0o644) => {
    safePath(file);
    if (files.has(file)) refuse('BR-PATH', `output namespace collision ${file}`);
    if (mode !== 0o644 && mode !== 0o755) refuse('BR-PATH', `unsupported mode ${file}`);
    files.set(file, text); modes.set(file, mode);
  };
  const inputs = new Map([...companions].sort(([a], [b]) => a.localeCompare(b)));
  for (const [file, input] of inputs) {
    safePath(file);
    if (typeof input.text !== 'string' || sha256(input.text) !== input.sha256 || ![0o644, 0o755].includes(input.mode)) {
      refuse('BR-COMPANION', `invalid authentic companion ${file}`);
    }
  }
  const ordered = [...families].sort((a, b) => a.plan.entry.localeCompare(b.plan.entry));
  for (const family of ordered) {
    const { source, model, plan } = family;
    safePath(plan.entry); safePath(plan.layout.dir);
    if (plan.version !== 2 || plan.kind !== 'browser-iife' || typeof source !== 'string' || plan.sourceSha256 !== sha256(source)
      || model.originalSource !== source || model.body !== source.slice(model.block.contentStart, model.block.contentEnd)) refuse('BR-SOURCE', `stale source ${plan.entry}`);
    if (manifests.has(plan.entry)) refuse('BR-PATH', `duplicate family ${plan.entry}`);
    if (plan.refusals?.length) refuse('plan-refusals', `${plan.entry}: plan carries refusals`);
    if (!plan.layout.dir.startsWith(`${path.posix.dirname(plan.entry)}/`)) refuse('BR-PATH', 'layout outside entry directory');
    const planSha256 = family.planSha256 || sha256(JSON.stringify(plan));
    if (!Number.isInteger(plan.cap) || plan.cap <= 0 || plan.cap > 1200 || plan.functionOwnLimit !== DEFAULT_LIMIT) refuse('BR-FUNCTION', 'invalid browser physical/own budget');
    const built = buildBrowserCode({ ...family, planSha256 });
    const manifest = { version: 2, kind: 'browser-iife', entry: plan.entry, planSha256, entryRole: plan.entryRole,
      state: built.coreRel, name: built.name, ...(model.dualMode ? { dualMode: true } : {}),
      files: [plan.entry, ...built.browserFiles], browserFiles: built.browserFiles, companions: [],
      logical: { version: 1, recordPath: `${MANIFEST_DIR}/${slugFor(plan.entry)}.logical.json`, planSha256 },
      metadataFiles: [`${MANIFEST_DIR}/${slugFor(plan.entry)}.logical.json`],
      names: Object.fromEntries(built.rewrites.names), splices: built.rewrites.splices, functionOrigins: [], oversize: [] };
    if ((plan.entryRole === 'commonjs-loader') !== Boolean(model.dualMode)) refuse('BR-SOURCE', 'entry role does not match source');
    for (const [file, text] of built.files) {
      if (file !== built.coreRel && measureSource(text)[0]?.own > DEFAULT_LIMIT) refuse('BR-FUNCTION', `${file}: wrapper exceeds ${DEFAULT_LIMIT}`);
      if (countLines(text) > plan.cap) refuse('BR-FUNCTION', `${file}: physical cap ${plan.cap}`);
      add(file, text);
    }
    const entry = entryText(plan, built.browserFiles);
    if (countLines(entry) > plan.cap) refuse('BR-FUNCTION', 'entry exceeds physical cap');
    add(plan.entry, entry, plan.sourceMode || 0o644);
    const { deriveFunctionOrigins } = require('./function-origins');
    manifest.functionOrigins = deriveFunctionOrigins({ source, model, plan, manifest, files: built.files, record: built.logicalRecord });
    for (const [file, input] of inputs) {
      const role = /\.html?$/i.test(file) ? 'html' : /\/sw\.js$/.test(file) ? 'shell-assets' : null;
      const tags = role === 'html' ? ownerTags(input.text, file, plan.entry)
        : role === 'shell-assets' ? shellRows(input.text, file, plan.entry) : [];
      for (const tag of tags) {
        const replacement = browserGroupReplacement(built.browserFiles, file, plan.entry, tag, role);
        if (!pending.has(file)) pending.set(file, []);
        pending.get(file).push({ start: tag.start, end: tag.end, replacement });
        const row = { file, role, mode: input.mode, originalTagOrAsset: tag.originalTagOrAsset, queryToken: tag.queryToken };
        row.regionSha256 = companionRegionSha256(row, replacement);
        manifest.companions.push(row);
      }
    }
    if (!manifest.companions.some(row => row.role === 'html')) refuse('BR-CONSUMER', `missing owner page ${plan.entry}`);
    if (plan.companions?.length && plan.companions.length !== manifest.companions.length) refuse('BR-COMPANION', `owner companion set changed ${plan.entry}`);
    for (const expected of plan.companions || []) {
      if (!manifest.companions.some(row => row.file === expected.file
        && row.role === expected.role && row.mode === expected.mode && row.originalTagOrAsset === expected.originalTagOrAsset)) {
        refuse('BR-COMPANION', `stale plan companion ${expected.file}`);
      }
    }
    manifests.set(plan.entry, manifest); provenance.set(plan.entry, built.logicalRecord);
  }
  for (const [file, edits] of [...pending].sort(([a], [b]) => a.localeCompare(b))) {
    edits.sort((a, b) => a.start - b.start);
    for (let i = 1; i < edits.length; i += 1) if (edits[i].start < edits[i - 1].end) refuse('BR-ORDER', `overlap in ${file}`);
    let text = inputs.get(file).text;
    for (const edit of [...edits].reverse()) text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
    add(file, text, inputs.get(file).mode);
  }
  for (const [entry, manifest] of manifests) {
    add(manifest.logical.recordPath, json(provenance.get(entry)));
    add(`${MANIFEST_DIR}/${slugFor(entry)}.json`, json(manifest));
  }
  for (const family of ordered) {
    const manifest = manifests.get(family.plan.entry);
    const { readBrowserLogicalSource } = require('../logical-browser-source');
    const reconstructed = readBrowserLogicalSource(family.plan.entry, { plan: family.plan, manifest, read: file => files.get(file) });
    if (reconstructed !== family.source) refuse('BR-LOGICAL', `initial original-scope roundtrip differs: ${family.plan.entry}`);
  }
  assertEmittedParses(files);
  return { files: new Map([...files].sort(([a], [b]) => a.localeCompare(b))), manifests, provenance, modes, refusals: [] };
}

function preflightInputs({ root, entries, companions }) {
  for (const file of [...entries, ...companions.keys()]) {
    safePath(file);
    let target = path.resolve(root);
    for (const [index, part] of file.split('/').entries()) {
      target = path.join(target, part);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || (index < file.split('/').length - 1 && !stat.isDirectory())) refuse('BR-PATH', `unsafe input ${file}`);
      if (index === file.split('/').length - 1 && (!stat.isFile() || (stat.mode & 0o7000) !== 0)) refuse('BR-PATH', `input mode/type ${file}`);
    }
    if (companions.has(file)) {
      const expected = companions.get(file);
      if (sha256(fs.readFileSync(target, 'utf8')) !== expected.sha256 || (fs.statSync(target).mode & 0o111 ? 0o755 : 0o644) !== expected.mode) {
        refuse('BR-COMPANION', `input changed during preflight ${file}`);
      }
    }
  }
}

function preflightPublication({ root, files, replace = new Set() }) {
  if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) refuse('BR-PATH', `symlink publication root ${root}`);
  for (const file of files.keys()) {
    safePath(file);
    const components = file.split('/');
    let target = path.resolve(root);
    for (const [index, part] of components.entries()) {
      target = path.join(target, part);
      let stat;
      try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (stat.isSymbolicLink() || (index < components.length - 1 && !stat.isDirectory())) refuse('BR-PATH', `symlink/non-directory ${target}`);
      if (index === components.length - 1 && (!stat.isFile() || !replace.has(file))) refuse('BR-PATH', `output collision ${file}`);
    }
  }
}

module.exports = { emitBrowserBatch, discoverBrowserCompanions, bindPlanCompanions, preflightInputs, preflightPublication,
  safePath, ownerTags, shellRows, entryText, publicRoot, browserGroupReplacement, recoverBrowserCompanions,
  proveCompanionRegion, companionRegionSha256 };
