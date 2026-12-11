#!/usr/bin/env node
'use strict';

// One resolver for "which production data dirs does a dev instance refresh FROM".
//
// Why it exists: tools/dev.sh used to pick its refresh SOURCE with a two-line rule that
// only ever looked at `$ROOT/.env` and otherwise fell back to `$HOME/.memda/data`. A lane
// or worker always runs dev.sh from a git WORKTREE, which has no `.env`, so the hard-coded
// `~/.memda/data` default won — but a real primary install can keep its Memda brain under the MAIN
// checkout's configured `MEMDA_DATA_DIR` instead, while `~/.memda/data` is only a stale stub. A
// refreshed dev instance therefore came up with an empty model catalog / no proxied routes unless
// someone passed `DEV_SOURCE_MEMDA_DATA_DIR` by hand.
//
// Resolution order, first match wins, per dir (matches tools/dev.sh's documented contract):
//   1. DEV_SOURCE_CTM_DATA_DIR / DEV_SOURCE_MEMDA_DATA_DIR (explicit override, highest);
//   2. the `.env` of the checkout dev.sh runs from (unchanged), else — when that checkout has
//      NO `.env` — the `.env` of the repository's MAIN checkout (the primary install: the git
//      common dir's parent, named by packages/ctm/lib/worktree-cwd.js's
//      resolveWorktreeRepoRoot, which is the one shipped helper that already resolves it);
//   3. Memda only, when no `.env` names MEMDA_DATA_DIR: the served-brain rule Memda's own
//      host openers use, reused verbatim from packages/agent/lib/live-data-role-guard.js
//      (resolveServedBrainDbPath → the live-data dir holding `instance-id.json`);
//   4. `~/.memda/data` — the un-overridable default (packages/ctm/lib/data-dir.js).
//
// READ-ONLY by construction: this file only stats and reads `.env` files (and, for rule 3,
// the live-data dir's `instance-id.json`). It never opens a SQLite database for write; the
// refresh itself stays tools/dev.sh's existing read-only snapshot/copy mechanism.
//
// CLI:
//   node tools/dev-source-data-dirs.js [--cwd DIR] [--json]
//     Prints shell-safe assignments on stdout, ready for `eval` in tools/dev.sh:
//       PROD_CTM_DIR='...'
//       PROD_MEMDA_DIR='...'
//       DEV_REFRESH_SOURCE_LINE='ctm=<dir> (<rule>) memda=<dir> (<rule>)'
//   node tools/dev-source-data-dirs.js [--cwd DIR] --field PROD_CTM_DIR | PROD_MEMDA_DIR | DEV_REFRESH_SOURCE_LINE
//     Prints exactly one value (no quoting) — one field per call.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Rule-3 seam: the served-brain rule is MEMDA's own, shared, not copied (see file header).
const { resolveServedBrainDbPath } = require('../packages/agent/lib/live-data-role-guard');
// Rule-4 seam: the un-overridable primary data default, so `~/.memda/data` is never re-spelled.
const { getDefaultDataDir } = require('../packages/ctm/lib/data-dir');
// Rule-2 seam: the one shipped helper that names "the repository's main checkout" (the git
// common dir's parent) from any linked worktree — reused, never re-implemented here.
const { resolveWorktreeRepoRoot } = require('../packages/ctm/lib/worktree-cwd');

const DEFAULT_RULE = 'default ~/.memda/data';

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

// Parse a KEY=VALUE `.env` file the way tools/dev.sh's own `grep -E '^(CTM_DATA_DIR|...)'` read
// did: one assignment per line, surrounding single/double quotes stripped. Returns {} when the
// file is absent or unreadable — a missing `.env` is the normal worktree case, not an error.
function readEnvValues(envPath) {
  let text;
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch {
    /* expected: no `.env` here (the normal linked-worktree case) — caller falls through */
    return {};
  }
  const out = {};
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    out[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

// The repository's main checkout root (the primary install) for `cwd`, or null when `cwd` is not
// inside a git work tree. Delegates the git-common-dir walk to the shipped helper so the
// "main checkout == dirname(git common dir)" rule has exactly one home.
async function mainCheckoutRoot(cwd) {
  try {
    const resolved = await resolveWorktreeRepoRoot(cwd);
    return resolved && resolved.ok ? resolved.cwd : null;
  } catch {
    /* expected: a non-git directory is a normal dev.sh target — fall through to later rules */
    return null;
  }
}

// Pick the first `.env` that exists between the checkout dev.sh runs from and the repository's
// main checkout, and read its CTM_DATA_DIR / MEMDA_DATA_DIR. `rule` names which file chose it.
async function readConfiguredDirs({ cwd }) {
  const checkoutEnv = path.join(cwd, '.env');
  if (fs.existsSync(checkoutEnv)) {
    return { values: readEnvValues(checkoutEnv), rule: 'checkout .env' };
  }
  const mainRoot = await mainCheckoutRoot(cwd);
  if (mainRoot) {
    const mainEnv = path.join(mainRoot, '.env');
    if (fs.existsSync(mainEnv)) {
      return { values: readEnvValues(mainEnv), rule: 'main-checkout .env' };
    }
  }
  // No `.env` anywhere: nothing was read, and the rule label is only ever a diagnostic.
  return { values: {}, rule: 'no .env' };
}

// Rule 3: Memda's served-brain rule, reused verbatim. Returns the DATA DIR (dirname of the
// resolved db path) plus the source label the guard reports, or null when nothing is served.
// The CALLER's own MEMDA_DATA_DIR is blanked first: dev.sh's shell is not the primary (a lane or
// nested dev shell may carry another instance's dir), so only the served live-data marker decides.
function servedBrainDir(env) {
  const served = resolveServedBrainDbPath({ env: { ...env, MEMDA_DATA_DIR: '' } });
  if (!served || !served.dbPath) return null;
  return { dir: path.dirname(served.dbPath), source: served.source };
}

async function resolveSourceDataDirs({ env = process.env, cwd = process.cwd(), home = os.homedir() } = {}) {
  const resolvedCwd = path.resolve(cwd);
  const defaultDir = getDefaultDataDir(home);

  // Rule 1: explicit overrides win outright and are never overridden by a later rule.
  const explicitCtm = nonEmpty(env.DEV_SOURCE_CTM_DATA_DIR);
  const explicitMemda = nonEmpty(env.DEV_SOURCE_MEMDA_DATA_DIR);

  // Rule 2: the checkout's `.env`, else the main checkout's.
  const configured = await readConfiguredDirs({ cwd: resolvedCwd });
  const configuredCtm = nonEmpty(configured.values.CTM_DATA_DIR);
  const configuredMemda = nonEmpty(configured.values.MEMDA_DATA_DIR);

  let ctmDir;
  let ctmRule;
  if (explicitCtm) {
    ctmDir = explicitCtm;
    ctmRule = 'DEV_SOURCE_CTM_DATA_DIR';
  } else if (configuredCtm) {
    ctmDir = configuredCtm;
    ctmRule = configured.rule;
  } else {
    ctmDir = defaultDir;
    ctmRule = DEFAULT_RULE;
  }

  let memdaDir;
  let memdaRule;
  if (explicitMemda) {
    memdaDir = explicitMemda;
    memdaRule = 'DEV_SOURCE_MEMDA_DATA_DIR';
  } else if (configuredMemda) {
    memdaDir = configuredMemda;
    memdaRule = configured.rule;
  } else {
    const served = servedBrainDir(env);
    if (served) {
      memdaDir = served.dir;
      memdaRule = `served-brain ${served.source}`;
    } else {
      memdaDir = defaultDir;
      memdaRule = DEFAULT_RULE;
    }
  }

  return {
    ctmDir,
    ctmRule,
    memdaDir,
    memdaRule,
    line: `ctm=${ctmDir} (${ctmRule}) memda=${memdaDir} (${memdaRule})`,
  };
}

// POSIX single-quote a value for `eval` — safe for spaces and embedded single quotes.
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function assignments(result) {
  return [
    `PROD_CTM_DIR=${shellQuote(result.ctmDir)}`,
    `PROD_MEMDA_DIR=${shellQuote(result.memdaDir)}`,
    `DEV_REFRESH_SOURCE_LINE=${shellQuote(result.line)}`,
  ].join('\n');
}

async function main(argv = process.argv.slice(2)) {
  let cwd = process.cwd();
  let field = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cwd') cwd = argv[++i];
    else if (arg === '--field') field = argv[++i];
    else if (arg === '--json') json = true;
  }
  const result = await resolveSourceDataDirs({ cwd });
  if (field) {
    const map = {
      PROD_CTM_DIR: result.ctmDir,
      PROD_MEMDA_DIR: result.memdaDir,
      DEV_REFRESH_SOURCE_LINE: result.line,
    };
    if (!(field in map)) {
      process.stderr.write(`[dev-source-data-dirs] unknown field: ${field}\n`);
      return 2;
    }
    process.stdout.write(`${map[field]}\n`);
    return 0;
  }
  process.stdout.write(`${json ? JSON.stringify(result) : assignments(result)}\n`);
  return 0;
}

module.exports = { resolveSourceDataDirs, mainCheckoutRoot, readEnvValues, shellQuote };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`[dev-source-data-dirs] ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
