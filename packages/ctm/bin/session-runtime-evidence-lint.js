#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  validateAuthorityEpisodeManifest,
} = require('../lib/session-runtime/authority-episode-manifest');

function run(filePath) {
  if (!filePath) throw new TypeError('usage: session-runtime-evidence-lint.js <manifest.json>');
  const resolved = path.resolve(filePath);
  const manifest = validateAuthorityEpisodeManifest(JSON.parse(fs.readFileSync(resolved, 'utf8')));
  return {
    authorities: Object.keys(manifest.authorities).length,
    candidateBuildSha: manifest.candidateBuildSha,
  };
}

if (require.main === module) {
  try {
    const result = run(process.argv[2]);
    process.stdout.write(
      '[session-runtime-evidence-lint] PASS ' + result.authorities +
      ' authority build=' + result.candidateBuildSha + '\n',
    );
  } catch (error) {
    process.stderr.write('[session-runtime-evidence-lint] FAIL ' + error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = { run };
