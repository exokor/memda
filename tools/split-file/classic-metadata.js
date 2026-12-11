'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
function need(condition, message) { if (!condition) throw new Error(`BC-METADATA: ${message}`); }
function equal(a, b) { return JSON.stringify(require('../split-file').sortValue(a)) === JSON.stringify(require('../split-file').sortValue(b)); }

// The caller supplies authoritative raw-blob/mode checked text, never a permissive JSON cache.
function validateClassicOwner(owner, owners, readText) {
  const manifest = owner.value, entry = manifest.entry;
  const { slugFor } = require('./emit-cjs');
  const planPath = require('../logical-source').planPathFor(entry);
  need(owner.file === `lint/split-manifests/${slugFor(entry)}.json`, 'noncanonical owner path');
  need(owners.filter(row => row.value.entry === entry).length === 1, 'duplicate owner');
  need(manifest.version === 3 && manifest.kind === 'browser-classic'
    && manifest.entryRole === 'served-classic-program', 'unsupported classic role/version');
  need(Array.isArray(manifest.sourceMembers) && manifest.sourceMembers.length > 0
    && equal(manifest.files, [entry, ...manifest.sourceMembers]), 'invalid source membership');
  const planBytes = readText(planPath), plan = JSON.parse(planBytes);
  need(plan.version === 3 && plan.kind === manifest.kind && plan.entry === entry
    && manifest.planSha256 === hash(planBytes), 'stale plan binding');
  const read = file => readText(file);
  const source = require('../logical-classic-source').readClassicLogicalSource(entry, { plan, manifest, read });
  need(hash(source) === plan.sourceSha256 && manifest.originalSha256 === plan.sourceSha256, 'stale original binding');
  const model = require('./analyze-browser-classic').analyzeClassic(source, { entry });
  const canonicalPlan = require('./analyze-browser-classic').planClassic(model, { entry, target: plan.target, cap: plan.cap });
  need(equal(plan, canonicalPlan), 'noncanonical source plan');
  const result = require('./emit-browser-classic').emitClassicBatch({ families: [{ source, model, plan,
    planPath, planBytes: Buffer.from(planBytes), planSha256: hash(planBytes) }] });
  need(!result.refusals?.length && equal(result.manifests.get(entry), manifest), 'noncanonical owner or function origins');
  for (const file of manifest.files) need(result.files.get(file) === readText(file), `noncanonical source member ${file}`);
  need(manifest.layout?.dir === entry.replace(/\.js$/, '')
    && path.posix.dirname(manifest.sourceMembers[0]) === `${manifest.layout.dir}/parts`, 'invalid layout ownership');
  const descriptor = require('../../packages/ctm/lib/classic-script-asset').parseClassicEntry(
    Buffer.from(readText(entry)), { requestPath: manifest.entryUrl });
  return { entry, planPath, manifest, source, descriptor };
}

function readClassicOwner(entry, { root }) {
  const fs = require('node:fs');
  const { physicalPath } = require('./classic-operations');
  const captured = new Map();
  const readText = file => {
    if (captured.has(file)) return captured.get(file);
    const absolute = physicalPath(root, file), stat = fs.lstatSync(absolute);
    need(stat.isFile() && !(stat.mode & 0o111), `non-regular100644 ${file}`);
    const bytes = fs.readFileSync(absolute);
    need(require('node:buffer').isUtf8(bytes), `invalid UTF8 ${file}`);
    const value = bytes.toString('utf8');
    captured.set(file, value);
    return value;
  };
  const file = `lint/split-manifests/${require('./emit-cjs').slugFor(entry)}.json`;
  const owner = { file, value: JSON.parse(readText(file)) };
  const verified = validateClassicOwner(owner, [owner], readText);
  return { root, ...verified, captured };
}

function checkClassicHeader(root, row, cache = new Map()) {
  try {
    const manifest = row.classicV3;
    if (!cache.has(manifest.entry)) cache.set(manifest.entry, readClassicOwner(manifest.entry, { root }));
    const owner = cache.get(manifest.entry);
    need(equal(owner.manifest, manifest), 'changed header owner');
    const absolute = require('./classic-operations').physicalPath(root, row.relPath);
    const fs = require('node:fs'), stat = fs.lstatSync(absolute), bytes = fs.readFileSync(absolute);
    need(stat.isFile() && !(stat.mode & 0o111) && owner.captured.has(row.relPath)
      && bytes.equals(Buffer.from(owner.captured.get(row.relPath))), `changed header bytes/mode ${row.relPath}`);
    return { relPath: row.relPath, verdict: 'OK' };
  } catch (error) { return { relPath: row.relPath, verdict: 'INVALID-V3', detail: error.message }; }
}

module.exports = { validateClassicOwner, readClassicOwner, checkClassicHeader };
