#!/usr/bin/env node
'use strict';
// The closure policy (the installer package's `lib/runtime-closure-policy.json`) pins a SHA-256 digest of every
// bound source under `sourceBindings`, so two branches that both touch `packages/ctm/server.js`
// conflict on that file BY CONSTRUCTION — the ledger-union driver cannot compose a changed scalar
// (tools/ledger-merge.js mergeScalar) and the old merge silently reverted main's rebindings
// ("bound source SHA256 changed").
//
// A digest is TREE-DERIVED, so it is REGENERATED, never merged: this script recomputes every digest
// from the bytes of the tree it runs in. The landing queue runs it through `.ctm.json#landing.refresh`
// inside the materialized train worktree, before the gate, so the tree the gate approves and the CAS
// fast-forwards is the tree whose digests are correct.
//
//   node tools/closure-policy-rebind.js [--policy packages/installer/lib/runtime-closure-policy.json] [--root .] [--check]
//
//   default   recompute every `sourceBindings` digest and write the policy back (two-space JSON +
//             trailing newline, key order preserved); exit 0 written or unchanged. One
//             `rebind: <key> <old12> -> <new12>` line per CHANGED key is printed on stdout.
//   --check   write nothing; exit 1 when any digest is stale (same lines), 0 when all are current.
//   exit 2    usage error, an unreadable policy, or a bound source file that is MISSING (the key is
//             named) — a missing source is a broken tree, never a digest we invent.
//             Keys are never added or removed: only the value of an existing binding changes.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EXIT_STALE = 1;
const EXIT_ERROR = 2;
const DEFAULT_POLICY = 'packages/installer/lib/runtime-closure-policy.json';

function parseArgs(argv) {
  const opts = { policy: DEFAULT_POLICY, root: '.', check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') {
      opts.check = true;
      continue;
    }
    if (arg === '--policy' || arg === '--root') {
      const value = argv[index + 1];
      if (value === undefined) return { error: `${arg} requires a value` };
      if (arg === '--policy') opts.policy = value;
      else opts.root = value;
      index += 1;
      continue;
    }
    return { error: `unknown argument ${JSON.stringify(arg)}` };
  }
  return { opts };
}

// The policy is a normal two-space-JSON file with a trailing newline (verified by round-tripping the
// checked-in bytes); the indentation is detected anyway so a reformatted file is not silently
// rewritten. Mirrors tools/ledger-merge.js `serializeLike`.
function serializeLike(document, raw) {
  const indentMatch = typeof raw === 'string' ? raw.match(/^([ \t]+)\S/m) : null;
  const indent = indentMatch ? indentMatch[1] : '  ';
  const newline = typeof raw === 'string' && !raw.endsWith('\n') ? '' : '\n';
  return `${JSON.stringify(document, null, indent)}${newline}`;
}

function evaluatePolicy({ policy: policyRel = DEFAULT_POLICY, root = '.', check = false }, capability) {
  const rootDir = path.resolve(root);
  const policyPath = path.isAbsolute(policyRel) ? policyRel : path.join(rootDir, policyRel);
  // Standalone CLI copies need no splitter dependency. Only an authenticated owned target can use
  // source memoization; callers cannot supply a hash callback or a trusted digest map.
  const view = capability ? require('./split-file/ledger-source-view') : null;
  if (view) view.assertPolicyAccess(capability, rootDir, policyPath);
  const failure = stderr => ({ status: EXIT_ERROR, stdout: '', stderr });

  let raw;
  try {
    raw = fs.readFileSync(policyPath, 'utf8');
  } catch (error) {
    return failure(`[closure-policy-rebind] cannot read policy ${policyPath}: ${error.message}\n`);
  }
  let policy;
  try {
    policy = JSON.parse(raw);
  } catch (error) {
    return failure(`[closure-policy-rebind] policy ${policyPath} is not valid JSON: ${error.message}\n`);
  }
  const bindings = policy && typeof policy === 'object' ? policy.sourceBindings : undefined;
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
    return failure(`[closure-policy-rebind] policy ${policyPath} has no sourceBindings object\n`);
  }

  const stale = [];
  for (const [key, oldDigest] of Object.entries(bindings)) {
    const sourcePath = path.join(rootDir, key);
    let digest;
    try {
      digest = view ? view.boundSourceDigest(capability, rootDir, key)
        : crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
    } catch (error) {
      if (error.code === 'ERR_LEDGER_TARGET_UNUSABLE') throw error;
      return failure(`[closure-policy-rebind] ${key}: bound source file is missing at ${sourcePath}\n`);
    }
    if (digest === oldDigest) continue;
    bindings[key] = digest;
    stale.push([key, String(oldDigest).slice(0, 12), digest.slice(0, 12)]);
  }

  const stdout = stale.map(([key, oldShort, newShort]) => `rebind: ${key} ${oldShort} -> ${newShort}\n`).join('');
  if (check) return { status: stale.length ? EXIT_STALE : 0, stdout, stderr: '' };
  return { status: 0, stdout, stderr: '', update: stale.length ? { policyPath, text: serializeLike(policy, raw) } : null };
}

function rebindPolicy(options, capability) {
  const result = evaluatePolicy(options, capability);
  if (result.update) {
    if (capability) require('./split-file/ledger-source-view').writePolicy(capability, path.resolve(options.root || '.'), result.update.text);
    else fs.writeFileSync(result.update.policyPath, result.update.text);
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`usage: node tools/closure-policy-rebind.js [--policy <file>] [--root <dir>] [--check]\n${parsed.error}\n`);
    return EXIT_ERROR;
  }
  const result = evaluatePolicy(parsed.opts);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.update) fs.writeFileSync(result.update.policyPath, result.update.text);
  return result.status;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, rebindPolicy, EXIT_STALE, EXIT_ERROR };
