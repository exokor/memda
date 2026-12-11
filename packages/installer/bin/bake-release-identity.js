#!/usr/bin/env node
'use strict';

// Publish-time helper: writes the release identity into lib/release-identity.json so the
// published package carries the tag, the commit that tag must resolve to, the release tarball's
// sha256 and the repository URL. The memda-oss release workflow calls this right before `npm publish`
// (that workflow is not in this repository); a source checkout keeps the unbaked file.
//
//   node bin/bake-release-identity.js --tag v1.0.0 --commit <40-hex> --sha256 <64-hex> --repo <https url>
//
// Exit codes: 0 written, 1 the identity is invalid (the reason names the field), 2 usage.

const nodeFs = require('node:fs');
const path = require('node:path');
const { IDENTITY_FILE, validateIdentity } = require('../lib/release-identity');

const USAGE = 'usage: node bin/bake-release-identity.js --tag <tag> --commit <40-hex> --sha256 <64-hex> --repo <https://host/owner/repo> [--file <path>]';

const FLAGS = { '--tag': 'tag', '--commit': 'commit', '--sha256': 'tarballSha256', '--repo': 'repoUrl', '--file': 'file' };

class UsageError extends Error {}

function parseBakeArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--help' || arg === '-h') return { help: true };
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const key = FLAGS[name];
    if (!key) throw new UsageError(`unknown option: ${name}`);
    let value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (eq <= 0) i += 1;
    if (value === undefined || value === '') throw new UsageError(`${name} needs a value`);
    flags[key] = String(value);
  }
  return { flags };
}

// Validate, then write atomically (temp file + rename), so a failed run never leaves half an
// identity for a publish to pick up.
function bake({ argv = [], fs = nodeFs, file = IDENTITY_FILE, log = () => {} } = {}) {
  let parsed;
  try {
    parsed = parseBakeArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) return { code: 2, message: `${e.message}\n${USAGE}` };
    throw e;
  }
  if (parsed.help) return { code: 0, message: USAGE };
  const check = validateIdentity(parsed.flags);
  if (!check.ok) return { code: 1, message: check.reason };
  const text = `${JSON.stringify(check.identity, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  log(`release identity written to ${file}: ${check.identity.tag}@${check.identity.commit}`);
  return { code: 0, identity: check.identity, text };
}

module.exports = { bake, parseBakeArgs, USAGE };

if (require.main === module) {
  const result = bake({ argv: process.argv.slice(2), log: (s) => process.stdout.write(`${s}\n`) });
  if (result.message) (result.code === 0 ? process.stdout : process.stderr).write(`${result.message}\n`);
  process.exitCode = result.code;
}
