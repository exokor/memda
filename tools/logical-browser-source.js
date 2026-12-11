'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256, slugFor, safePath, readBrowserFile } = require('./split-file/browser-common');
const { splitRefusal } = require('./split-file/rewrite-ops');
const { reconstructBrowser, parse } = require('./split-file/browser-provenance');
const fail = message => { throw splitRefusal('BR-LOGICAL', message); };

function readBrowserLogicalSource(entry, { root, plan, manifest, normalized = true, read } = {}) {
  const reader = read || (file => readBrowserFile(root, file));
  if (!manifest || manifest.version !== 2 || manifest.kind !== 'browser-iife' || manifest.entry !== entry
    || !manifest.logical || manifest.logical.version !== 1 || !Array.isArray(manifest.browserFiles)
    || !manifest.metadataFiles?.includes(manifest.logical.recordPath)) fail(`missing v2 provenance for ${entry}`);
  if (root && !read && plan) {
    const file = `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`;
    const current = reader(file);
    if (!current || sha256(current) !== manifest.planSha256) fail(`stale plan bytes ${file}`);
    let parsed;
    try { parsed = JSON.parse(current); } catch { fail(`invalid plan ${file}`); }
    // Consumer-side plan caches cannot hide same-mtime edits. The file of record wins.
    plan = parsed;
  }
  if (!plan) {
    const file = `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`;
    const text = reader(file);
    if (!text || sha256(text) !== manifest.planSha256) fail(`missing/stale plan ${file}`);
    try { plan = JSON.parse(text); } catch (error) { fail(`invalid plan ${file}`); }
  }
  if (plan.version !== 2 || plan.entry !== entry || plan.kind !== 'browser-iife'
    || manifest.logical.planSha256 !== manifest.planSha256) fail(`stale plan identity for ${entry}`);
  const expectedMembers = [`${plan.layout.dir}/${plan.layout.state}`,
    ...plan.parts.map(part => `${plan.layout.dir}/parts/${part.id}.js`),
    ...plan.init.map(init => `${plan.layout.dir}/init/${init.id}.js`)];
  if (JSON.stringify(expectedMembers) !== JSON.stringify(manifest.browserFiles)
    || manifest.logical.recordPath !== `lint/split-manifests/${slugFor(entry)}.logical.json`) fail('stale member/record identity');
  for (const file of [...manifest.files, manifest.logical.recordPath]) safePath(file);
  if (!Array.isArray(manifest.functionOrigins)) fail('missing function origins');
  const fromKeys = new Set(), toKeys = new Set();
  for (const origin of manifest.functionOrigins) {
    if (!origin.sourceOrigin?.statementId || !origin.sourceOrigin?.functionAstPath
      || !origin.sourceOrigin?.normalizedBodySha256 || !manifest.browserFiles.includes(origin.file)
      || fromKeys.has(origin.fromKey) || toKeys.has(origin.toKey)) fail('ambiguous function origin claims');
    fromKeys.add(origin.fromKey); toKeys.add(origin.toKey);
  }
  const unique = new Set(manifest.browserFiles);
  if (manifest.files.length !== manifest.browserFiles.length + 1 || manifest.files[0] !== entry
    || manifest.browserFiles.some((file, index) => manifest.files[index + 1] !== file)) fail('stale owned JS list');
  if (unique.size !== manifest.browserFiles.length || !unique.has(manifest.state)
    || manifest.browserFiles.some(file => file === entry || !manifest.files.includes(file) || !file.startsWith(`${plan.layout.dir}/`))) {
    fail('ambiguous browser member ownership');
  }
  const recordText = reader(manifest.logical.recordPath);
  let record;
  try { record = JSON.parse(recordText); } catch (error) { fail('invalid logical record'); }
  // Deliberately no mtime cache: every relevant plan/manifest/record/member is read freshly. A cache
  // miss costs less than returning stale static source after a same-size, same-mtime maintained edit.
  const source = reconstructBrowser({ plan, manifest, record, read: reader });
  try { parse(source); } catch (error) { fail(`invalid reconstructed scope: ${error.message}`); }
  if (normalized) return source;
  return manifest.browserFiles.map(file => `// @@part ${file}\n${reader(file)}`).join('');
}

function browserPositions(entry, { root, plan, manifest }) {
  readBrowserLogicalSource(entry, { root, plan, manifest });
  const record = JSON.parse(fs.readFileSync(path.resolve(root, manifest.logical.recordPath), 'utf8'));
  const files = {};
  for (const statement of record.statements) {
    if (!files[statement.file]) files[statement.file] = [];
    files[statement.file].push({ key: statement.id, originalRange: statement.originalRange });
  }
  return { version: 2, entry, planSha256: manifest.planSha256, files };
}
module.exports = { readBrowserLogicalSource, browserPositions };
