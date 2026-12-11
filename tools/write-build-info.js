#!/usr/bin/env node
'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const { writeBuildInfo } = require('../packages/ctm/lib/build-info');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));

function gitSha() {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
    }).trim();
  } catch {
    return '';
  }
}

let version = '';
try { version = require(path.join(root, 'packages', 'ctm', 'package.json')).version || ''; } catch {}

const info = writeBuildInfo(path.join(root, 'build-info.json'), {
  version,
  sha: process.env.CTM_BUILD_SHA || process.env.GIT_SHA || gitSha(),
  builtAt: process.env.CTM_BUILD_AT || new Date().toISOString(),
  release: process.env.CTM_RELEASE_ID || process.env.CTM_RELEASE || path.basename(root),
});

process.stdout.write(`${JSON.stringify({ ok: true, ...info })}\n`);
