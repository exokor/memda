'use strict';

// Static inspection only: this text is never evaluated under the physical descriptor filename.
const { sha256, slugFor, MANIFEST_DIR } = require('./split-file/browser-common');
const { countLines, splitRefusal } = require('./split-file/rewrite-ops');
const { classicText, classicEntryUrl, assertClassicPlan, sameClassicValue, parseClassicScript } = require('./split-file/analyze-browser-classic');
const { parseClassicEntry, classicMemberHeader } = require('../packages/ctm/lib/classic-script-asset');
const fail = detail => { throw splitRefusal('BC-LOGICAL', detail); };
const HASH = /^[a-f0-9]{64}$/;

function classicPlanPath(entry) {
  return `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.js$/, '')}.json`;
}

function classicManifestPath(entry) {
  return `${MANIFEST_DIR}/${slugFor(entry)}.json`;
}

function readClassicBytes(read, file) {
  if (typeof read !== 'function') fail('a checked physical read callback is required');
  let value;
  try { value = read(file); }
  catch (error) { fail(`cannot read ${file}: ${error.message}`); }
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    if (value.mode !== 0o644 && value.mode !== '100644') fail(`noncanonical member mode ${file}`);
    if (value.symlink || (value.type && value.type !== 'file')) fail(`nonregular member ${file}`);
    value = value.data ?? value.text;
  }
  if (typeof value !== 'string' && !Buffer.isBuffer(value)) fail(`missing member ${file}`);
  // Copy immediately; callers may use mutable buffers backed by a live capture.
  const owned = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(classicText(value, file));
  classicText(owned, file);
  return owned;
}

function readClassicJson(read, file) {
  const bytes = readClassicBytes(read, file);
  try { return { bytes, value: JSON.parse(classicText(bytes, file)) }; }
  catch (error) { fail(`invalid metadata ${file}: ${error.message}`); }
}

function checkClassicManifest(entry, plan, manifest, descriptorBytes, descriptor) {
  const keys = ['version', 'kind', 'entry', 'entryRole', 'entryUrl', 'originalSha256', 'planSha256',
    'files', 'sourceMembers', 'descriptorSha256', 'logical', 'functionOrigins', 'layout'];
  if (!manifest || manifest.version !== 3 || manifest.kind !== 'browser-classic' || manifest.entry !== entry
    || !sameClassicValue(Object.keys(manifest).sort(), keys.sort())
    || manifest.entryRole !== 'served-classic-program' || manifest.entryUrl !== classicEntryUrl(entry)
    || manifest.originalSha256 !== plan.sourceSha256 || typeof manifest.planSha256 !== 'string' || !HASH.test(manifest.planSha256)
    || manifest.descriptorSha256 !== sha256(descriptorBytes)
    || !sameClassicValue(manifest.logical, { mode: 'classic-contiguous', sourceSha256: plan.sourceSha256 })
    || !sameClassicValue(manifest.layout, plan.layout) || !Array.isArray(manifest.functionOrigins)) fail('stale classic manifest identity');
  const sourceMembers = plan.chunks.map(row => row.file);
  if (!sameClassicValue(manifest.sourceMembers, sourceMembers)
    || !sameClassicValue(manifest.files, [entry, ...sourceMembers])
    || descriptor.entry !== entry || descriptor.entryUrl !== manifest.entryUrl || descriptor.sourceSha256 !== plan.sourceSha256
    || descriptor.members.length !== sourceMembers.length) fail('stale classic member ownership');
}

function inspectClassicCohort(entry, { plan, manifest, read, checkMetadata = true } = {}) {
  classicEntryUrl(entry);
  if (!plan || plan.entry !== entry || !Array.isArray(plan.chunks)) fail('missing/stale classic plan');
  if (checkMetadata) {
    const physicalManifest = readClassicJson(read, classicManifestPath(entry));
    if (!sameClassicValue(physicalManifest.value, manifest)
      || physicalManifest.bytes.toString('utf8') !== `${JSON.stringify(physicalManifest.value, null, 2)}\n`) {
      fail('physical manifest differs from supplied manifest or canonical metadata bytes');
    }
    const physicalPlan = readClassicJson(read, classicPlanPath(entry));
    if (sha256(physicalPlan.bytes) !== manifest?.planSha256 || !sameClassicValue(physicalPlan.value, plan)) fail('stale exact plan bytes');
  }
  const descriptorBytes = readClassicBytes(read, entry);
  const descriptor = parseClassicEntry(descriptorBytes, { requestPath: classicEntryUrl(entry) });
  if (!descriptor) fail('entry is not a classic descriptor');
  checkClassicManifest(entry, plan, manifest, descriptorBytes, descriptor);
  const texts = new Map(), payloads = [];
  for (const [index, member] of descriptor.members.entries()) {
    const chunk = plan.chunks[index];
    const id = String(index + 1).padStart(2, '0');
    const canonicalFile = `${entry.slice(0, -3)}/parts/${id}.js`;
    const canonicalUrl = `${descriptor.entryUrl.slice(0, -3)}/parts/${id}.js`;
    if (chunk.id !== id || chunk.file !== canonicalFile || member.file !== canonicalFile || member.url !== canonicalUrl) {
      fail(`noncanonical member numbering ${member.file}`);
    }
    if (member.file !== chunk.file || !sameClassicValue(member.originalRange, chunk.byteRange)
      || member.mode !== '100644' || member.headerLines !== 2) fail(`stale member metadata ${member.file}`);
    const bytes = readClassicBytes(read, member.file);
    const header = Buffer.from(classicMemberHeader({ entry, sourceSha256: plan.sourceSha256, index: index + 1 }));
    if (!bytes.subarray(0, header.length).equals(header)) fail(`stale generated header ${member.file}`);
    const payload = bytes.subarray(header.length);
    if (payload.length !== member.payloadBytes || sha256(payload) !== member.sha256) fail(`changed member payload ${member.file}`);
    const text = classicText(bytes, member.file);
    if (countLines(text) > plan.cap) fail(`over-cap member ${member.file}`);
    parseClassicScript(text);
    texts.set(member.file, text);
    payloads.push(payload);
  }
  if (countLines(classicText(descriptorBytes)) > plan.cap) fail('over-cap descriptor');
  const source = classicText(Buffer.concat(payloads));
  if (sha256(source) !== plan.sourceSha256) fail('whole classic source hash mismatch');
  const model = assertClassicPlan(source, plan);
  return { source, model, descriptor, texts };
}

function readClassicLogicalSource(entry, { plan, manifest, read } = {}) {
  const cohort = inspectClassicCohort(entry, { plan, manifest, read });
  const { deriveClassicFunctionOrigins } = require('./split-file/classic-function-origins');
  const origins = deriveClassicFunctionOrigins({ source: cohort.source, model: cohort.model, plan, manifest,
    files: file => cohort.texts.has(file) ? cohort.texts.get(file) : read(file) });
  if (!sameClassicValue(origins, manifest.functionOrigins)) fail('forged or stale authored function origins');
  return cohort.source;
}

module.exports = { readClassicLogicalSource, inspectClassicCohort, readClassicBytes, classicPlanPath, classicManifestPath };
