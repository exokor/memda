'use strict';

// Prepare NEW authored companion inputs from an immutable maintained delivery. This is
// deliberately separate from recoverBrowserCompanions: historical emission verification
// still requires the old complete input/output hashes. No exporter falls back to this API.
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { sha256, slugFor, safePath } = require('./browser-common');
const { splitRefusal } = require('./rewrite-ops');
const { ownerTags, shellRows, browserGroupReplacement, entryText, publicRoot } = require('./browser-delivery');
const { readBrowserLogicalSource } = require('../logical-browser-source');
const fail = message => { throw splitRefusal('BR-COMPANION', message); };

function checkedText(read, mode, file) {
  safePath(file);
  if (mode(file) !== 0o644) fail(`source preparation requires regular Git mode 100644: ${file}`);
  const bytes = read(file);
  if (!Buffer.isBuffer(bytes) || !isUtf8(bytes)) fail(`source preparation requires raw UTF-8 bytes: ${file}`);
  return bytes.toString('utf8');
}

function sourceOwner(entry, read, mode) {
  safePath(entry);
  const text = file => checkedText(read, mode, file);
  const manifestFile = `lint/split-manifests/${slugFor(entry)}.json`;
  const planFile = `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`;
  let manifest, plan;
  const planText = text(planFile);
  try { manifest = JSON.parse(text(manifestFile)); plan = JSON.parse(planText); }
  catch { fail(`invalid source preparation metadata: ${entry}`); }
  if (manifest.version !== 2 || manifest.kind !== 'browser-iife' || manifest.entry !== entry
    || plan.version !== 2 || plan.kind !== 'browser-iife' || plan.entry !== entry
    || sha256(planText) !== manifest.planSha256 || !Array.isArray(manifest.companions)
    || !Array.isArray(plan.companions) || !plan.companions.length
    || manifest.entryRole !== plan.entryRole || plan.sourceMode !== 0o644) fail(`unbound source owner: ${entry}`);
  const logical = readBrowserLogicalSource(entry, { plan, manifest, read: text });
  if (text(entry) !== entryText(plan, manifest.browserFiles)) fail(`noncanonical source entry: ${entry}`);
  if (manifest.companions.length !== plan.companions.length) fail(`source companion set differs: ${entry}`);
  for (const row of manifest.companions) {
    const matches = plan.companions.filter(item => item.file === row.file && item.role === row.role);
    if (matches.length !== 1 || ['mode', 'originalTagOrAsset', 'queryToken']
      .some(key => matches[0][key] !== row[key])) fail(`unbound source companion token: ${entry}`);
  }
  return { manifest, plan, logicalSha256: sha256(logical), text };
}

function localToken(manifest, row, output) {
  const scan = row.role === 'html' ? ownerTags : row.role === 'shell-assets' ? shellRows : null;
  if (!scan || row.mode !== 0o644 || typeof row.originalTagOrAsset !== 'string') fail(`invalid source companion: ${row.file}`);
  const original = scan(row.role === 'html' ? row.originalTagOrAsset
    : `const SHELL_ASSETS=[${row.originalTagOrAsset}];`, row.file, manifest.entry);
  if (original.length !== 1 || original[0].originalTagOrAsset !== row.originalTagOrAsset
    || original[0].queryToken !== row.queryToken) fail(`unproved source token: ${row.file}`);
  if (scan(output, row.file, manifest.entry).length) fail(`mixed original and generated owners: ${row.file}`);
  // Parse every expected member independently: a second copy elsewhere, changed attributes,
  // or a different query token cannot hide behind one well-formed contiguous group.
  for (const member of manifest.browserFiles) {
    const tokens = scan(output, row.file, member);
    if (tokens.length !== 1 || tokens[0].queryToken !== row.queryToken) fail(`missing/duplicate source member: ${member}`);
  }
  const tag = original[0];
  const first = browserGroupReplacement(manifest.browserFiles.slice(0, 1), row.file, manifest.entry, tag, row.role);
  const start = output.indexOf(first);
  if (start < 0 || output.indexOf(first, start + 1) !== -1) fail(`nonunique source group: ${row.file}`);
  if (row.role === 'html') {
    const indent = output.slice(output.lastIndexOf('\n', start - 1) + 1, start);
    tag.indent = /^[ \t]*$/.test(indent) ? indent : '';
  }
  const group = browserGroupReplacement(manifest.browserFiles, row.file, manifest.entry, tag, row.role);
  if (output.slice(start, start + group.length) !== group) fail(`noncanonical source group: ${row.file}`);
  return { start, end: start + group.length, group, token: row.originalTagOrAsset };
}

function exclusiveMember(file, owner) {
  const dir = owner.plan.layout.dir;
  return owner.manifest.entryRole === 'commonjs-loader' ? file.startsWith(`${dir}/`)
    : file.startsWith(`${dir}/parts/`) || file.startsWith(`${dir}/init/`) || file === owner.manifest.state;
}

function refuseUnknownReferences(output, file, owners) {
  // Enumerate candidate literal URLs, then use the canonical HTML/SW scanners to
  // establish that each is an actual live tag/asset (comments are not consumers).
  for (const match of output.matchAll(/(["'])([^"'\r\n]+)\1/g)) {
    const src = match[2];
    if (/^[a-z]+:|^\/\//i.test(src)) continue;
    for (const owner of owners) {
      const entry = owner.manifest.entry;
      const target = path.posix.normalize(path.posix.join(src.startsWith('/') ? publicRoot(entry)
        : path.posix.dirname(file), src.split(/[?#]/)[0]));
      if (!exclusiveMember(target, owner) || owner.manifest.browserFiles.includes(target)) continue;
      const scan = /\.html?$/i.test(file) ? ownerTags : shellRows;
      if (scan(output, file, target).length) fail(`unknown source group member: ${target}`);
    }
  }
}

function prepareBrowserCompanionSources({ entries, read, mode } = {}) {
  if (!Array.isArray(entries) || !entries.length || new Set(entries).size !== entries.length
    || typeof read !== 'function' || typeof mode !== 'function') fail('invalid source preparation inputs');
  const owners = entries.map(entry => sourceOwner(entry, read, mode));
  const claims = new Map(), companions = new Map(), proofs = [];
  for (const owner of owners) for (const row of owner.manifest.companions) {
    safePath(row.file);
    if (!claims.has(row.file)) claims.set(row.file, []);
    claims.get(row.file).push({ owner, row });
  }
  for (const [file, rows] of [...claims].sort(([a], [b]) => a.localeCompare(b))) {
    const output = checkedText(read, mode, file);
    const historical = rows[0].row;
    if (!/^[a-f0-9]{64}$/.test(historical.regionSha256)
      || rows.some(({ row }) => row.mode !== historical.mode)) fail(`conflicting source claims: ${file}`);
    refuseUnknownReferences(output, file, owners);
    const edits = rows.map(({ owner, row }) => localToken(owner.manifest, row, output))
      .sort((a, b) => a.start - b.start);
    for (let i = 1; i < edits.length; i += 1) if (edits[i].start < edits[i - 1].end) fail(`overlapping source groups: ${file}`);
    let text = output;
    for (const edit of [...edits].reverse()) text = text.slice(0, edit.start) + edit.token + text.slice(edit.end);
    // Forward-splice from the recovered input proves every outside byte retained.
    let rebuilt = text;
    for (const edit of edits) {
      const at = edit.start;
      if (rebuilt.slice(at, at + edit.token.length) !== edit.token) fail(`source inverse offset: ${file}`);
      rebuilt = rebuilt.slice(0, at) + edit.group + rebuilt.slice(at + edit.token.length);
    }
    if (rebuilt !== output) fail(`source inverse roundtrip differs: ${file}`);
    companions.set(file, { text, sha256: sha256(text), mode: 0o644 });
    proofs.push({ file, currentSha256: sha256(output), preparedSha256: sha256(text), groups: edits.length, outsideBytesExact: true });
  }
  return { companions, proofs, owners: owners.map(owner => ({ entry: owner.manifest.entry,
    planSha256: owner.manifest.planSha256, logicalSha256: owner.logicalSha256 })) };
}

module.exports = { prepareBrowserCompanionSources };
