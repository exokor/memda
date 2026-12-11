#!/usr/bin/env node
'use strict';

// Regenerate packages/ctm/lib/security/auth-matrix.json from the LIVE
// registries and the REAL rule tables.
//
//   node bin/gen-auth-matrix.js            # write the matrix
//   node bin/gen-auth-matrix.js --check    # exit 1 when the checked-in file is stale (no write)
//
// The JSON is checked in and reviewed; this script only ever writes it when it is run by hand, and
// tests/auth-matrix-complete.test.js is the thing that fails when a route/type/rule drifts. The
// derivation lives in lib/security/route-surface.js, so the generator and the test can never disagree
// about how an entry is classified.

const fs = require('node:fs');
const path = require('node:path');

const CTM_ROOT = path.resolve(__dirname, '..');
const OUT_PATH = path.join(CTM_ROOT, 'lib', 'security', 'auth-matrix.json');

// The POST-AUTH hand-written dispatchers are walked from their SOURCE TEXT: lib/security/*.js performs
// no filesystem I/O of its own (bin/main-thread-lint.js's ratchet — lib/** may not add a main-thread
// sync read), so the read happens HERE, in bin/, and the text is handed to the walk.
//
// The read goes through tools/lib/a4-virtual.js#readVirtualSource — the SAME function
// tools/lib/a4-test-fs.js preloads into every test child — so a hand-split dispatcher reads as its
// PRE-SPLIT text here exactly as it does in the test. api-prompts.js is such an entry today (A4
// link-block glue over server/api-prompts/part-*.js): a bare fs.readFileSync would walk the
// generated glue, which holds none of the branches, and would key the checked-in rows to part-file
// line numbers the census test can never re-read (the test sees the pre-split text). a4LinkedPartFiles()
// remains the fallback for text that is still a physical shim — an unrecognized link form, or any
// caller that hands the walk raw bytes.
function readManualDispatcherSources() {
  const { MANUAL_DISPATCHERS, a4LinkedPartFiles } = require('../lib/security/manual-dispatch-surface.js');
  const { readVirtualSource } = require('../../../tools/lib/a4-virtual.js');
  const sources = new Map();
  const read = (rel) => {
    const text = readVirtualSource(path.join(CTM_ROOT, rel));
    sources.set(rel, text);
    return text;
  };
  for (const dispatcher of MANUAL_DISPATCHERS) {
    const entry = read(dispatcher.file);
    for (const part of a4LinkedPartFiles(dispatcher.file, entry)) {
      if (!sources.has(part)) read(part);
    }
  }
  return sources;
}

function buildDocument() {
  const surface = require('../lib/security/route-surface.js');
  const entries = surface.buildMatrixEntries({ manualSources: readManualDispatcherSources() });
  const counts = (pick) => {
    const out = {};
    for (const entry of entries) {
      const key = pick(entry);
      out[key] = (out[key] || 0) + 1;
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };
  return {
    generatedBy: 'bin/gen-auth-matrix.js',
    source: [
      'lib/api/*.js registrations through lib/api-router.js (tools/generate-route-golden.js#buildTable)',
      'lib/ws/*.js registrations through lib/ws-router.js (tools/generate-ws-golden.js#buildRegistryList)',
      'lib/security/manual-dispatch-surface.js acorn walk of the POST-AUTH hand-written dispatchers (api-prompts.js#handlePromptApi, api-reviews.js#handleReviewApi and the lib/review-*.js entries it calls, lib/feedback-api.js#handleFeedbackApi, server/parts/15-runtime-dev.js#handleApi and the lib/browser-host-api.js / lib/runtime-goal-api.js / lib/external-connector-host-api.js / lib/ctm-session-context-api.js handlers it dispatches)',
      'lib/auth-rules.js getHttpAuthRule()/getWsAuthRule() rule tables',
      'server/parts/11-authorize-ws.js pre-auth dispatch phases and hand-written pre-wall handlers',
      'oauth-proxy.js handleRequest dispatch, lib/model-proxy/legacy-relay.js legacyAuthorityRefusal, lib/model-proxy/native-lead-listener.js',
    ],
    authClassRules: {
      'public': 'answered before any CTM credential (pre-auth phase / hand-written pre-wall handler / static asset)',
      pairing: 'pre-auth bootstrap surface whose own code/link is the credential (machine pairing, reach join, device claim)',
      session: 'needs a CTM user credential (device token / env token / loopback) carrying the rule row\'s scope',
      bearer: 'machine-to-machine credential: a `sync`-scoped row (pool peer / env sync bearer)',
      'admin': 'admin scope (the passkey step-up was retired)',
      'loopback-only': 'the rule row is loopbackOnly, or no rule exists at all (the wall refuses a non-loopback caller 403)',
      'loopback-or-peer-owner': 'loopback, or a pool peer presenting the peer-control credential from any socket',
      'proxy-client-secret': 'oauth-proxy legacy relay: Host + Origin + the per-spawn client secret (x-api-key / Bearer)',
      'proxy-admin-secret': 'oauth-proxy /_admin/…: the per-server x-ctm-proxy-admin secret',
      'ctmw-token': 'oauth-proxy /r/<alias>/…: a CTM-issued proxy token, bound to the alias',
      mtls: 'native lead listener: a client certificate bound to a live native owner (no bearer is accepted)',
    },
    counts: {
      bySurface: counts((entry) => entry.surface),
      byAuth: counts((entry) => entry.auth),
    },
    entries,
  };
}

function serialize(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

function main() {
  const check = process.argv.includes('--check');
  const next = serialize(buildDocument());
  const current = fs.existsSync(OUT_PATH) ? fs.readFileSync(OUT_PATH, 'utf8') : null;
  if (check) {
    if (current === next) {
      console.log('auth-matrix.json is up to date');
      return 0;
    }
    console.error('auth-matrix.json is STALE — re-run: node bin/gen-auth-matrix.js');
    return 1;
  }
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, next);
  const document = JSON.parse(next);
  console.log(`wrote ${path.relative(CTM_ROOT, OUT_PATH)}: ${document.entries.length} entries`);
  console.log(`  by surface: ${JSON.stringify(document.counts.bySurface)}`);
  console.log(`  by auth:    ${JSON.stringify(document.counts.byAuth)}`);
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { buildDocument, serialize, OUT_PATH };
