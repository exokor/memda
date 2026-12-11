'use strict';

// Canonical browser-v2 owner construction. The export writer and the maintained-edit
// recorder (tools/split-file/browser-record.js) must build, serialize and emit a browser family
// exactly the same way, so this module owns that construction and both callers require it.
//
// The splitter's dependency boundary: this file must never require anything outside
// tools/split-file. Every dependency below is a plain splitter module.
const path = require('node:path');

const json = value => `${JSON.stringify(value, null, 2)}\n`;
const planPath = entry => `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`;
const fail = message => {
  throw Object.assign(new Error(`browser-v2 canonical plan: ${message}`), { code: 'BR-CANONICAL' });
};

// Lazy so a caller that only needs the string helpers (or an old fixture tree without browser
// tooling) does not drag the analyzer/emitter closure in.
function producer() {
  return {
    ...require('./browser-delivery'),
    ...require('./browser-common'),
    ...require('./browser-provenance'),
    analyze: require('./analyze').analyze,
    plan: require('./plan').plan,
    sortValue: require('../split-file.js').sortValue,
    readLogical: require('../logical-browser-source').readBrowserLogicalSource,
    fail,
  };
}

function canonicalFamily(owner, source, companions, transform, api = producer()) {
  const old = owner.plan;
  const mapped = Boolean(transform);
  const map = mapped ? transform.mapPath : file => file;
  const entry = map(old.entry);
  const model = mapped ? api.analyze(source, { entry, kind: 'browser-iife' }) : owner.model;
  if (model.refusals.length) api.fail(`destination analyzer refusal ${entry}`);
  const name = mapped && typeof old.layout.name === 'string' ? transform.renameText(old.layout.name) : old.layout.name;
  const planned = api.plan(model, { entry, target: old.target, cap: old.cap, layoutDir: map(old.layout.dir),
    sourceSha256: api.sha256(source), sourceMode: old.sourceMode, name });
  // The CLI sets these layout fields after planning. Reproduce that construction without
  // calling its filesystem-based companion discovery and without copying a source plan.
  planned.layout = { dir: map(old.layout.dir), state: 'core.js', parts: 'parts', init: 'init', name };
  if (Object.hasOwn(old, 'container')) {
    if (old.container === null) planned.container = null;
    else {
      const candidates = [`${path.posix.dirname(old.entry)}/index.html`, `${path.posix.dirname(path.posix.dirname(old.entry))}/index.html`];
      if (!candidates.includes(old.container.file) || old.container.src !== path.posix.basename(old.entry)
        || !companions.has(map(old.container.file))) api.fail(`unsupported container ${old.entry}`);
      planned.container = { file: map(old.container.file), src: path.posix.basename(entry) };
      if (old.container.shellAssets) {
        if (old.container.shellAssets !== `${path.posix.dirname(old.container.file)}/sw.js`
          || !companions.has(map(old.container.shellAssets))) api.fail(`unsupported shell container ${old.entry}`);
        planned.container.shellAssets = map(old.container.shellAssets);
      }
    }
  }
  // The plan of record is never rewritten by this construction: its companion rows predate the
  // region pin and are carried through verbatim (bindPlanCompanions' third argument), so an
  // unrelated page edit stales neither the plan nor the logical record that hashes it. The derived
  // token set is still required to match byte for byte.
  api.bindPlanCompanions(planned, companions, mapped ? null : old.companions);
  const bytes = json(api.sortValue(planned));
  // The parsed canonical serialization is what the emitter/reader bind in planContentSha256.
  // Object insertion order is part of that digest in the existing producer.
  return { source, model, plan: JSON.parse(bytes), planSha256: api.sha256(bytes), planPath: planPath(entry), planBytes: bytes };
}

function emitWithPlans(families, companions, api = producer()) {
  const emitted = api.emitBrowserBatch({ families, companions });
  for (const family of families) {
    if (emitted.files.has(family.planPath)) api.fail(`plan output collision ${family.planPath}`);
    emitted.files.set(family.planPath, family.planBytes);
    emitted.modes.set(family.planPath, 0o644);
  }
  return emitted;
}

module.exports = { canonicalFamily, emitWithPlans, producer, planPath, json, fail };
