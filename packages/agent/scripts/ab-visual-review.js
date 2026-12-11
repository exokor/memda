#!/usr/bin/env node
'use strict';

// Drives reviewVisual end-to-end against an existing site. Captures
// fresh screenshots, runs the vision-enabled review with the audience
// brief from the gitignored A/B config, and prints the verdict.
//
// CONFIG (gitignored): ~/.memda/data/ab-rebuild-config.json
//   reads `review_prompt_context` (falls back to `rebuild_prompt`).
// Override path via --config=<path> or env MEMDA_AB_CONFIG.
//
// USAGE:
//   node packages/agent/scripts/ab-visual-review.js \
//     --url=file:///path/to/site/index.html \
//     [--shots-dir=packages/agent/docs/ab-screenshots] \
//     [--label=ab-run] [--model=claude-sonnet-4-6] [--config=<json>]
//
// Cost: ~$0.05-0.10 — one vision-model call with 2 PNG attachments.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? true] : [a, true];
  }),
);

const CONFIG_PATH = args.config
  || process.env.MEMDA_AB_CONFIG
  || path.join(os.homedir(), '.memda', 'data', 'ab-rebuild-config.json');
let CONFIG;
try {
  CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (e) {
  console.error(`ERROR: cannot read A/B config at ${CONFIG_PATH}: ${e.message}`);
  console.error('Create one with shape: { label_default, review_prompt_context (or rebuild_prompt) }');
  process.exit(1);
}

if (!args.url) {
  console.error('ERROR: --url=<file://...|http(s)://...> is required.');
  process.exit(1);
}
const URL = args.url;
const LABEL = args.label || CONFIG.label_default || 'ab-review';
// Default screenshots dir lives OUTSIDE the repo (under ~/.memda/data) so
// captures of private subject sites never enter git history. Override
// with --shots-dir=<path> for ephemeral / public test runs.
const SHOTS_DIR = args['shots-dir']
  || CONFIG.shots_dir
  || path.join(os.homedir(), '.memda', 'data', 'ab-screenshots');
const MODEL = args.model || 'claude-sonnet-4-6';
const PROVIDER = args.provider || 'claude-cli';

const { browserScreenshot } = require('../tools/local-tools');
const { reviewVisual } = require('../coding-review');
const { createClient } = require('../llm/client');

const PROMPT_CONTEXT = String(CONFIG.review_prompt_context || CONFIG.rebuild_prompt || '');
if (!PROMPT_CONTEXT) {
  console.error(`ERROR: config at ${CONFIG_PATH} is missing review_prompt_context (or rebuild_prompt).`);
  process.exit(1);
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  console.log(`═══ Visual review — ${LABEL} ═══`);
  console.log('URL  :', URL);
  console.log('Shots:', SHOTS_DIR);
  console.log('Model:', MODEL);
  console.log();

  const shots = [];
  for (const viewport of ['desktop', 'mobile']) {
    const out = path.join(SHOTS_DIR, `${LABEL}-${viewport}.png`);
    console.log(`[screenshot] ${viewport} -> ${out}`);
    const result = await browserScreenshot({ url: URL, viewport, output_path: out });
    if (!result.ok) {
      console.error(`  FAIL: ${result.error}`);
      process.exit(1);
    }
    console.log(`  OK (${result.size} bytes, ${result.width}x${result.height})`);
    shots.push({ path: out, viewport, url: URL, width: result.width, height: result.height });
  }

  console.log();
  console.log(`[reviewVisual] running vision pass via ${PROVIDER}...`);
  const provider = createClient(PROVIDER, {});
  const t0 = Date.now();
  const verdict = await reviewVisual(PROMPT_CONTEXT, shots, '', {
    model: MODEL,
    reviewer: { kind: 'model', provider, providerType: PROVIDER, model: MODEL },
  });
  const dt = ((Date.now() - t0) / 1000).toFixed(1);

  console.log();
  console.log(`═══ Verdict (${dt}s) ═══`);
  console.log('pass    :', verdict.pass);
  console.log('severity:', verdict.severity);
  console.log('summary :', verdict.summary);
  console.log('issues  :');
  for (const issue of verdict.issues || []) {
    console.log('  -', issue);
  }
  console.log('reviewer:', verdict.reviewer);
  console.log('screenshotsReviewed:', verdict.screenshotsReviewed);

  fs.writeFileSync(
    path.join(SHOTS_DIR, `${LABEL}-verdict.json`),
    JSON.stringify({ url: URL, model: MODEL, shots, verdict, capturedAt: new Date().toISOString() }, null, 2),
  );
  console.log();
  console.log('Verdict JSON saved to', path.join(SHOTS_DIR, `${LABEL}-verdict.json`));
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(2);
});
