'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { analyze } = require('../../tools/split-file/analyze');
const { plan } = require('../../tools/split-file/plan');
const { sha256 } = require('../../tools/split-file/browser-common');
const { bindPlanCompanions, emitBrowserBatch, publicRoot } = require('../../tools/split-file/browser-delivery');
const { planPathFor } = require('../../tools/logical-source');

function browserSplitFixture(root, { entry, source }) {
  const model = analyze(source, { entry, kind: 'browser-iife' });
  const planned = plan(model, { entry, target: 1000, sourceSha256: sha256(source) });
  const html = `<script src="js/${path.posix.basename(entry)}"></script>\n`;
  const companions = new Map([[`${publicRoot(entry)}/index.html`, { text: html, sha256: sha256(html), mode: 0o644 }]]);
  bindPlanCompanions(planned, companions);
  const planPath = planPathFor(entry);
  const batch = emitBrowserBatch({ families: [{ source, model, plan: planned, planPath }], companions, root });
  for (const [file, text] of [...batch.files, [planPath, JSON.stringify(planned)]]) {
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  }
  const manifest = batch.manifests.get(entry);
  return { root, entry, source, plan: planned, manifest,
    manifestPath: `lint/split-manifests/${entry.replaceAll('/', '-')}.json` };
}

module.exports = { browserSplitFixture };
