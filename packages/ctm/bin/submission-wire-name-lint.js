#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { applyRelocation } = require('../lib/baseline-relocation');

const CHANNELS = ['submit-prompt-status', 'memda-user', 'input-dropped'];
const LEGACY_ID_FIELD = /\b(messageUuid|message_uuid|messageId|message_id|uuid)\s*:/g;

function countLegacyIdentityFields(source) {
  const counts = Object.fromEntries(CHANNELS.map(channel => [channel, 0]));
  for (const channel of CHANNELS) {
    const channelPattern = new RegExp(`type\\s*:\\s*['"]${channel}['"]`, 'g');
    let match;
    while ((match = channelPattern.exec(source))) {
      const objectTail = source.slice(match.index, match.index + 1200);
      const end = objectTail.search(/\n\s*\}\s*[,);]/);
      const frame = end >= 0 ? objectTail.slice(0, end + 2) : objectTail;
      counts[channel] += Array.from(frame.matchAll(LEGACY_ID_FIELD)).length;
    }
  }
  return counts;
}

function scan(projectRoot) {
  // seam 1: the one remaining `memda-user` legacy identity field
  // moved out of server.js with _handleMemdaMessageWithTranscriptLease, so the
  // scan has to follow it into lib/memda/turn.js — otherwise the extraction
  // would read as a burn-down that never happened.
  const files = [
    'server.js', 'lib/memda/turn.js', 'lib/prompt-submission-contract.js',
    'public/js/prompt-submission-client.js',
  ];
  const result = {};
  for (const file of files) {
    result[file] = countLegacyIdentityFields(fs.readFileSync(path.join(projectRoot, file), 'utf8'));
  }
  return result;
}

function run(projectRoot, baselinePath) {
  const actual = scan(projectRoot);
  const expected = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const differences = [];
  // Ratchet semantics: a ceiling, like every other lint baseline in
  // this repo — a count BELOW the baseline is a burn-down or a relocation and passes; only
  // growth fails. Every SCANNED file is checked (a file missing from the baseline is held to
  // zero), so a legacy field cannot hide in a newly scanned module.
  const filesToCheck = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const file of [...filesToCheck].sort()) {
    for (const channel of CHANNELS) {
      const ceiling = Number(expected[file]?.[channel] || 0);
      const got = Number(actual[file]?.[channel] || 0);
      if (got > ceiling) differences.push(`${file} ${channel}: ${got} exceeds baseline ${ceiling} (delta +${got - ceiling})`);
    }
  }
  return { ok: differences.length === 0, output: differences.join('\n') || 'submission wire-name lint passed', actual };
}

// The `--relocate-baseline <source=destination,...>` flag goes through the shared module
// (packages/ctm/lib/baseline-relocation.js). This ledger's baseline IS the counts table (`{ rel: { channel: n } }`),
// so the adapter is the identity.
function runRelocation({ projectRoot, baselinePath, specification }) {
  const table = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const result = applyRelocation(table, specification, {
    files: (document) => document,
    setFiles: (_document, next) => next,
    scanTable: scan(projectRoot),
  });
  if (result.failures.length) throw new Error(result.failures.join('\n'));
  const next = result.baseline;
  fs.writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, output: `submission-wire-name: relocated ${result.relocation.source} into ${result.relocation.destinations.join(', ')}` };
}

if (require.main === module) {
  const projectRoot = process.cwd();
  const args = process.argv.slice(2);
  const baselinePath = path.join(projectRoot, 'lint', 'submission-wire-name-baseline.json');
  const relocationIndex = args.indexOf('--relocate-baseline');
  if (relocationIndex !== -1) {
    try {
      const result = runRelocation({ projectRoot, baselinePath, specification: args[relocationIndex + 1] });
      console.log(result.output);
    } catch (error) {
      console.error(`[submission-wire-name-lint] ${error.message}`);
      process.exitCode = 1;
    }
  } else {
    const result = run(projectRoot, baselinePath);
    (result.ok ? console.log : console.error)(result.output);
    if (!result.ok) process.exitCode = 1;
  }
}

module.exports = { CHANNELS, countLegacyIdentityFields, run, runRelocation, scan };
