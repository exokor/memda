'use strict';

// Pure producer. Publishing, source-mode custody and symlink-safe writes belong to the caller.
const { sha256 } = require('./browser-common');
const { countLines, splitRefusal } = require('./rewrite-ops');
const { assertClassicPlan, classicEntryUrl, classicText, sameClassicValue } = require('./analyze-browser-classic');
const { encodeClassicEntry, classicMemberHeader } = require('../../packages/ctm/lib/classic-script-asset');
const { classicManifestPath } = require('../logical-classic-source');
const { deriveClassicFunctionOrigins } = require('./classic-function-origins');
const fail = (code, detail) => { throw splitRefusal(code, detail); };

function emitClassicFamily(family) {
  const { plan, model, planSha256 } = family;
  const source = classicText(family.source);
  const fresh = assertClassicPlan(source, plan, model);
  if (typeof planSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(planSha256)) fail('BC-PLAN', 'exact caller-supplied planSha256 is required');
  // When the caller also carries raw bytes, verify them; never replace their digest with a rebuilt one.
  if (family.planBytes !== undefined) {
    const bytes = Buffer.from(classicText(family.planBytes, 'plan'));
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); }
    catch (error) { fail('BC-PLAN', `invalid supplied plan bytes: ${error.message}`); }
    // The supplied plan was fully rederived above. Equality binds these exact
    // parsed bytes to that same plan without re-running its whole analysis.
    if (sha256(bytes) !== planSha256 || !sameClassicValue(parsed, plan)) fail('BC-PLAN', 'supplied plan bytes/digest mismatch');
  }
  const entryUrl = classicEntryUrl(plan.entry), files = new Map();
  const members = plan.chunks.map((chunk, index) => {
    const payload = source.slice(chunk.start, chunk.end);
    const header = classicMemberHeader({ entry: plan.entry, sourceSha256: plan.sourceSha256, index: index + 1 });
    const text = header + payload;
    if (countLines(text) > plan.cap) fail('BC-CAP', `${chunk.file}: generated header exceeds physical cap`);
    files.set(chunk.file, text);
    return { file: chunk.file, url: `${entryUrl.slice(0, -3)}/parts/${chunk.id}.js`, mode: '100644',
      sha256: sha256(payload), payloadBytes: Buffer.byteLength(payload), originalRange: chunk.byteRange, headerLines: 2 };
  });
  const descriptor = encodeClassicEntry({ version: 3, kind: 'browser-classic', entry: plan.entry,
    entryUrl, sourceSha256: plan.sourceSha256, members });
  const entryText = classicText(descriptor);
  if (countLines(entryText) > plan.cap) fail('BC-CAP', `${plan.entry}: descriptor exceeds physical cap`);
  files.set(plan.entry, entryText);
  const sourceMembers = members.map(member => member.file);
  const manifest = { version: 3, kind: 'browser-classic', entry: plan.entry, entryRole: 'served-classic-program',
    entryUrl, originalSha256: plan.sourceSha256, planSha256, files: [plan.entry, ...sourceMembers], sourceMembers,
    descriptorSha256: sha256(descriptor), logical: { mode: 'classic-contiguous', sourceSha256: plan.sourceSha256 },
    functionOrigins: [], layout: plan.layout };
  manifest.functionOrigins = deriveClassicFunctionOrigins({ source, model: fresh, plan, manifest, files });
  files.set(classicManifestPath(plan.entry), `${JSON.stringify(manifest, null, 2)}\n`);
  return { files, manifest };
}

function emitClassicBatch({ families = [], root } = {}) {
  // root is deliberately not read: the complete captured family is the producer's only input.
  const files = new Map(), manifests = new Map(), modes = new Map();
  const ordered = [...families].sort((left, right) => left.plan.entry < right.plan.entry ? -1 : left.plan.entry > right.plan.entry ? 1 : 0);
  for (const family of ordered) {
    if (manifests.has(family.plan.entry)) fail('BC-PATH', `duplicate classic family ${family.plan.entry}`);
    const built = emitClassicFamily(family);
    for (const [file, text] of built.files) {
      if (files.has(file)) fail('BC-PATH', `classic output collision ${file}`);
      files.set(file, text);
      modes.set(file, 0o644);
    }
    manifests.set(family.plan.entry, built.manifest);
  }
  return { files, manifests, modes, refusals: [] };
}

module.exports = { emitClassicBatch };
