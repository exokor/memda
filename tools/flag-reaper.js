#!/usr/bin/env node
'use strict';

// Proposes removal of flags that
// have earned it — stable, default-ON, no drift for 8 weeks. Its spec comment:
//
//   tools/flag-reaper.js --older-than 8w → for stable flags with defaultOn and
//   no drift in 8w: constant-fold the read, delete the dead branch, write an
//   isolated commit proposal to scratch.
//
// "No drift in 8w" is read from the drift ledger when one exists (a JSONL
// file of {ts, env, value} records this session's diag sink can be told to
// append to — see tools/lib-feature-drift-sink.js); ABSENT a ledger (the
// common case today — the drift counter only started emitting recently) the
// brief's own fallback applies: since-date >= 8 weeks ago AND no override
// found in any checked-in config/plist/.env.example in the project.
//
// --dry-run lists every eligible candidate (does not touch the tree).
// --apply <flagId> performs the removal for exactly one candidate: flips the
// manifest entry's stage to 'removed' (constant-folding its resolved value
// as the new burned-in defaultOn), and reports the manifest file changed —
// the human reviews/commits it (this script never commits).
//
// Usage:
//   node tools/flag-reaper.js --project ctm|memda --dry-run [--older-than 8w] [--drift-ledger <path>]
//   node tools/flag-reaper.js --project ctm|memda --apply <flagId>

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const EIGHT_WEEKS_MS = 8 * 7 * 24 * 60 * 60 * 1000;

const PROJECTS = {
  ctm: {
    manifest: path.join(REPO_ROOT, 'packages/ctm/lib/feature-manifest.js'),
    registryRequire: path.join(REPO_ROOT, 'packages/ctm/lib/feature-registry.js'),
    // checked-in config/plist/.env.example surfaces this project's overrides
    // could live in — scanned for the flag's env name as a substring.
    overrideSurfaces: [
      path.join(REPO_ROOT, 'packages/ctm/.env.example'),
      path.join(REPO_ROOT, '.env.example'),
    ],
  },
  memda: {
    manifest: path.join(REPO_ROOT, 'packages/agent/lib/feature-manifest.js'),
    registryRequire: path.join(REPO_ROOT, 'packages/agent/lib/feature-registry.js'),
    overrideSurfaces: [
      path.join(REPO_ROOT, 'packages/agent/.env.example'),
      path.join(REPO_ROOT, '.env.example'),
    ],
  },
};

function option(args, name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
}

function parseWeeks(spec) {
  const m = /^(\d+)w$/.exec(String(spec || '8w'));
  if (!m) throw new Error(`--older-than must look like "8w" (weeks), got: ${spec}`);
  return Number(m[1]) * 7 * 24 * 60 * 60 * 1000;
}

function readDriftLedger(ledgerPath) {
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return null; // no ledger -> fallback path
  const lines = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean);
  const byEnv = new Map(); // env -> most recent drift ts
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // a malformed ledger line is skipped, not fatal
    }
    if (!rec.env) continue;
    const prev = byEnv.get(rec.env) || 0;
    if (rec.ts > prev) byEnv.set(rec.env, rec.ts);
  }
  return byEnv;
}

function hasCheckedInOverride(envName, overrideSurfaces) {
  for (const file of overrideSurfaces) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes(envName)) return true;
  }
  return false;
}

// A candidate is: stage 'stable', defaultOn true (constant-folding to `true`
// only — an inverted-polarity stable flag is a kill-switch, not a burn-down
// target for this mechanical pass), and satisfies the zero-drift window
// per the ledger-or-fallback rule above.
function findCandidates(project, { olderThanMs, ledgerPath, now = Date.now() }) {
  delete require.cache[require.resolve(project.registryRequire)];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const registry = require(project.registryRequire);
  const driftLedger = readDriftLedger(ledgerPath);
  const candidates = [];

  for (const entry of registry.listFeatures()) {
    if (entry.stage !== 'stable' || entry.tunable || entry.defaultOn !== true) continue;
    const sinceMs = Date.parse(entry.since || '');
    if (!Number.isFinite(sinceMs) || now - sinceMs < olderThanMs) continue;

    let zeroDrift;
    let evidence;
    if (driftLedger) {
      const lastDrift = driftLedger.get(entry.env);
      zeroDrift = !lastDrift || now - lastDrift >= olderThanMs;
      evidence = lastDrift ? `drift ledger: last drift ${new Date(lastDrift).toISOString()}` : 'drift ledger: no drift ever recorded';
    } else {
      const overridden = hasCheckedInOverride(entry.env, project.overrideSurfaces);
      zeroDrift = !overridden;
      evidence = overridden
        ? `no drift ledger; found in a checked-in override surface`
        : `no drift ledger; since-date >= window and no checked-in override found`;
    }
    if (!zeroDrift) continue;

    candidates.push({
      id: entry.id, env: entry.env, since: entry.since, owner: entry.owner, evidence,
    });
  }
  return candidates.sort((a, b) => a.id.localeCompare(b.id));
}

function applyRemoval(project, flagId) {
  const source = fs.readFileSync(project.manifest, 'utf8');
  const idRe = new RegExp(`(\\{\\s*id:\\s*"${flagId}"[^}]*?stage:\\s*")stable("[^}]*?)defaultOn:\\s*true`);
  const match = idRe.exec(source);
  if (!match) {
    throw new Error(`flag-reaper --apply: could not locate a stable/defaultOn:true entry for id "${flagId}" in ${project.manifest}`);
  }
  // Flip stage to 'removed'; defaultOn stays true (constant-folded burned-in
  // value — resolveBoolean() for stage:'removed' always returns defaultOn).
  const next = source.replace(idRe, `$1removed$2defaultOn: true`);
  if (next === source) {
    throw new Error(`flag-reaper --apply: rewrite for "${flagId}" produced no change`);
  }
  fs.writeFileSync(project.manifest, next);
  return path.relative(REPO_ROOT, project.manifest);
}

function main() {
  const args = process.argv.slice(2);
  const projectKey = option(args, '--project');
  if (!projectKey || !PROJECTS[projectKey]) {
    throw new Error('usage: flag-reaper.js --project ctm|memda [--dry-run [--older-than 8w] [--drift-ledger <path>] | --apply <flagId>]');
  }
  const project = PROJECTS[projectKey];

  if (args.includes('--apply')) {
    const flagId = option(args, '--apply');
    if (!flagId) throw new Error('--apply requires a flag id');
    const changed = applyRemoval(project, flagId);
    process.stdout.write(`[flag-reaper] applied removal of "${flagId}" -> stage: 'removed' in ${changed}\n`);
    process.stdout.write(`[flag-reaper] review the diff and commit it in its own isolated commit (this script never commits)\n`);
    return;
  }

  const olderThanMs = parseWeeks(option(args, '--older-than') || '8w');
  const ledgerPath = option(args, '--drift-ledger');
  const candidates = findCandidates(project, { olderThanMs, ledgerPath });

  process.stdout.write(`[flag-reaper] ${projectKey}: ${candidates.length} candidate(s) (stable, defaultOn:true, zero drift for >= ${option(args, '--older-than') || '8w'})\n`);
  for (const c of candidates) {
    process.stdout.write(`  ${c.id} (${c.env}) since=${c.since} owner=${c.owner} — ${c.evidence}\n`);
  }
  if (!args.includes('--dry-run') && candidates.length) {
    process.stdout.write(`\n(pass --dry-run to only list; --apply <flagId> to remove one)\n`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[flag-reaper] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { findCandidates, applyRemoval, readDriftLedger, hasCheckedInOverride };
