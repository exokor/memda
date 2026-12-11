#!/usr/bin/env node
'use strict';

// The pilot
// driver for the compaction-threshold A/B. Part A (the knobs) is
// lib/worker-context-policy.js; this file is Part B: it turns a briefs file plus an arm
// list into runs, launches ONE (brief, arm) pair at a time through a DEV CTM instance, and
// appends one aggregate JSON line per run.
//
//   node bin/worker-context-ab.js --plan  --briefs <file.json> [--arms C0,C1,X0,X1] [--model <id>]
//   node bin/worker-context-ab.js --run   --briefs <file.json> --arms C0,C1,X0,X1 --out <results.jsonl>
//        --model <id> [--cap-context-tokens 600000000] [--dev-port <n>] [--route <alias>]
//        [--seed-route <providerId>]
//   node bin/worker-context-ab.js --probe --dev-port <n> --model <id> [--agent claude|codex] [--route <alias>]
//        [--seed-route <providerId>]
//
// Safety (load-bearing, see the pilot brief):
//   * NEVER ports 3456/3457 and never the primary proxy. Every HTTP call here goes to a
//     dev CTM port the caller (or this file) picked from the dev range below.
//   * `--plan` and `--probe` start no model call. `--probe` launches no worker at all.
//   * Results are AGGREGATES ONLY: counts, tokens, wall time, pass/fail. Brief text,
//     prompts and file contents never reach the output file.
//   * `--seed-route <providerId>` copies exactly ONE provider row (plus its registry rows)
//     out of the PRIMARY brain, READ-ONLY, into the dev instance's own Memda so a
//     `--fresh` dev route feed has a routable alias. The provider's API key travels only in
//     that POST body: it is never printed, logged or written to the results JSONL, and the
//     results carry the provider id alone.
//
// The model id is NEVER a decision constant here: it comes
// from `--model`, which is required for --run and --probe.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
// The repo's own bin directory is renamed to `tools/` by the tools -> memda-oss export, so the dev
// launcher and the dev cleanup are named through the resolver rather than as literal `bin/` joins.
const { binScript } = require('@memda/shared/repo-root');
const { materializeWorktreeDeps } = require('../../../tools/deps-doctor');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');
const { strFlag } = require('../lib/env-flags');

// ---------------------------------------------------------------------------------------
// Arms. The values come from the Part-A report: C1 = 67 % (=> ~120k on a 200k window),
// X1 = 160000 tokens. C0/X0 carry no override.
// ---------------------------------------------------------------------------------------
const ARMS = Object.freeze({
  C0: Object.freeze({ agent: 'claude', env: Object.freeze({}) }),
  C1: Object.freeze({ agent: 'claude', env: Object.freeze({ CTM_WORKER_CLAUDE_AUTOCOMPACT_PCT: '67' }) }),
  X0: Object.freeze({ agent: 'codex', env: Object.freeze({}) }),
  X1: Object.freeze({ agent: 'codex', env: Object.freeze({ CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS: '160000' }) }),
});
const DEFAULT_ARMS = Object.freeze(['C0', 'C1', 'X0', 'X1']);
// Pre-registered criterion: an arm passes iff its acceptance pass count
// is >= its control's - 1 AND its median total context tokens <= 0.85 x the control median.
const VERDICT_PAIRS = Object.freeze([Object.freeze(['C1', 'C0']), Object.freeze(['X1', 'X0'])]);
const VERDICT_TOKEN_RATIO = 0.85;
const VERDICT_ACCEPTANCE_SLACK = 1;
const DEFAULT_CAP_CONTEXT_TOKENS = 600000000;
const ACCEPTANCE_TIMEOUT_MS = 15 * 60 * 1000;
const PROGRESS_POLL_MS = 15_000;
const READY_TIMEOUT_MS = 5 * 60 * 1000;
const WORKER_TERMINAL_STATUSES = new Set(['report_ready', 'exited', 'failed']);
const WORKER_TIMEOUT_MS = 4 * 60 * 60 * 1000;
// Dev port seeds avoid the primary range (3456-3459) entirely; assertSafePort rejects it again
// at spawn time so a `--dev-port` typo can never reach the primary workbench.
// The caller door. `checkCallerAuthority` (delegate-worker.js ~296) runs BEFORE brief
// rendering, route lookup and admission, and demands a live, NON-worker CTM session as
// `parent_agent_session_id`. The driver supplies a plain terminal (shell) session it opens on
// the dev instance itself -- no model spend, and every refusal that follows a passing door
// (brief_*, model_unknown, route_*) is proof the door itself is satisfied.
const CALLER_MODES = Object.freeze(new Set(['shell', 'none']));
const DEFAULT_CALLER = 'shell';
// The dev instance's network gate (`bash tools/dev.sh`). A `--fresh` local-only dev instance
// answers every delegate with 503 upstream_unready (CTM_EXTERNAL_NETWORK_DISABLED), so a
// `--run` needs `--live-network` -- dev.sh's BOUNDED allowlist (provider hosts plus the
// plugin-host's dev-allowlist gateway entries), never unrestricted egress. `--probe` keeps
// local-only: the readiness refusal is exactly the post-door evidence it wants, with no
// provider request.
const NETWORK_MODES = Object.freeze(new Set(['local-only', 'live']));
const DEV_NETWORK_LIVE = 'live';
const DEV_NETWORK_LOCAL = 'local-only';
const SHELL_SESSION_LABEL = 'wp3-ab-caller';
const SHELL_CREATE_TIMEOUT_MS = 30_000;
// The brief is copied INSIDE the run's worktree: a source brief under ~/.memda/... resolves
// outside cwd (`400 brief_path_outside_cwd`). See renderPilotBrief for the report-path rewrite.
const IN_WORKTREE_BRIEF_NAME = '.ab-brief.md';
// Refusal codes that mean the CALLER DOOR itself rejected the shell session (or the cwd it
// was paired with) -- i.e. the probe's premise failed. Anything else came after the door.
const PROBE_CALLER_DOOR_CODES = Object.freeze(new Set([
  'caller_unauthenticated',
  'caller_unresolved', 'no_caller', 'unknown', 'lead_not_live', 'row_unreadable',
  'worker_nesting_refused', 'worker_cwd_outside_lead', 'worker_exceeds_lead_sandbox',
]));
const REPORT_PLACEHOLDER = '{{report_path}}';
const REPORT_SECTION_HEADING = /^##[ \t]+Report path[ \t]*#*[ \t]*$/i;
const ANY_HEADING = /^#{1,6}[ \t]+/;
const LABELED_REPORT_PATH = /^(?:[-*][ \t]+)?Report path:[ \t]*(.+?)[ \t]*$/;

const PRIMARY_PORTS = new Set([3456, 3457, 3458, 3459]);
const DEV_PORT_MIN = 4200;
const DEV_PORT_MAX = 9900;
// The primary brain, read READ-ONLY by `--seed-route`. `live-data` wins when present (the
// running primary's real store); the older `data` path is the documented fallback.
const PRIMARY_BRAIN_RELS = Object.freeze(['.memda/live-data/memda-brain.db', '.memda/data/memda-brain.db']);
const SEED_TIMEOUT_MS = 20_000;
// The dev admin route's own camelCase spellings (packages/agent/http/model-admin.js POST
// /api/models/providers spreads its body straight into brain/models.js upsertModelProvider,
// where the snake_case aliases are silently dropped).
const PROVIDER_PAYLOAD_FIELDS = Object.freeze([
  'id', 'name', 'type', 'baseUrl', 'apiKeyEncrypted', 'customHeaders', 'enabled', 'caCertPem',
  'maxOutputTokens', 'reasoningField', 'reasoningEffortDefault',
]);
const REGISTRY_PAYLOAD_FIELDS = Object.freeze([
  'id', 'providerId', 'modelId', 'displayName', 'capabilities', 'enabled', 'maxContextTokens',
  'maxOutputTokens', 'speedTier', 'source', 'verificationStatus',
]);

class UsageError extends Error {}

// ---------------------------------------------------------------------------------------
// Pure planning / summarising functions (unit-tested in process; no I/O here).
// ---------------------------------------------------------------------------------------

/** Parse `--arms` (`C0,C1,X0,X1`) into a validated, de-duplicated arm list. */
function parseArmsList(value) {
  const raw = String(value == null || value === '' ? DEFAULT_ARMS.join(',') : value);
  const arms = raw.split(',').map((item) => item.trim().toUpperCase()).filter(Boolean);
  if (!arms.length) throw new UsageError('--arms named no arms');
  const out = [];
  for (const arm of arms) {
    if (!Object.hasOwn(ARMS, arm)) throw new UsageError(`unknown arm "${arm}" (known: ${Object.keys(ARMS).join(',')})`);
    if (!out.includes(arm)) out.push(arm);
  }
  return out;
}

/** Validate the briefs file document: [{ id, briefPath, baseCommit, acceptance: [...] }]. */
function validateBriefs(value) {
  if (!Array.isArray(value)) throw new UsageError('briefs file must be a JSON array');
  if (!value.length) throw new UsageError('briefs file is empty');
  const seen = new Set();
  return value.map((entry, index) => {
    const where = `briefs[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new UsageError(`${where} must be an object`);
    const id = String(entry.id == null ? '' : entry.id).trim();
    if (!id) throw new UsageError(`${where}.id is required`);
    if (seen.has(id)) throw new UsageError(`${where}.id "${id}" is duplicated`);
    seen.add(id);
    const briefPath = String(entry.briefPath == null ? '' : entry.briefPath).trim();
    if (!briefPath) throw new UsageError(`${where}.briefPath is required`);
    const baseCommit = String(entry.baseCommit == null ? '' : entry.baseCommit).trim();
    if (!baseCommit) throw new UsageError(`${where}.baseCommit is required`);
    const acceptance = entry.acceptance == null ? [] : entry.acceptance;
    if (!Array.isArray(acceptance) || acceptance.some((cmd) => typeof cmd !== 'string' || !cmd.trim())) {
      throw new UsageError(`${where}.acceptance must be an array of non-empty command strings`);
    }
    return { id, briefPath, baseCommit, acceptance: acceptance.map((cmd) => cmd.trim()) };
  });
}

/** Worktree path for one (brief, arm) run, under the shared agent worktree root. */
function worktreePathFor(briefId, arm, root) {
  const base = root || path.join(os.homedir(), 'ws', 'tools', '.claude', 'worktrees');
  return path.join(base, `ab-${String(briefId).replace(/[^A-Za-z0-9._-]/g, '_')}-${arm}`);
}

/** The planned runs: grouped by arm (arm-major), brief order preserved inside an arm. */
function planRuns(briefs, arms, { worktreeRoot } = {}) {
  const runs = [];
  for (const arm of arms) {
    const spec = ARMS[arm];
    if (!spec) throw new UsageError(`unknown arm "${arm}"`);
    for (const brief of briefs) {
      runs.push({
        index: runs.length + 1,
        arm,
        agent: spec.agent,
        env: { ...spec.env },
        briefId: brief.id,
        briefPath: brief.briefPath,
        baseCommit: brief.baseCommit,
        acceptance: brief.acceptance.slice(),
        worktreePath: worktreePathFor(brief.id, arm, worktreeRoot),
      });
    }
  }
  return runs;
}

/** [{ arm, runs: [...] }] in first-seen arm order. */
function groupByArm(runs) {
  const order = [];
  const byArm = new Map();
  for (const run of runs) {
    if (!byArm.has(run.arm)) { byArm.set(run.arm, []); order.push(run.arm); }
    byArm.get(run.arm).push(run);
  }
  return order.map((arm) => ({ arm, runs: byArm.get(arm) }));
}

/** The pilot's stop rule: stop before launching a new run once the sum reaches the cap. */
function shouldStop(sumTokens, cap) {
  const total = Number(sumTokens) || 0;
  const ceiling = Number.isFinite(Number(cap)) ? Number(cap) : DEFAULT_CAP_CONTEXT_TOKENS;
  return total >= ceiling;
}

/** Median of the finite numbers in `values`; null for an empty/fully non-finite list. */
function median(values) {
  const nums = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function countBy(values) {
  const out = {};
  for (const value of values) {
    const key = String(value == null ? 'unknown' : value);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

/**
 * Per-arm aggregates plus the pre-registered verdict for each treated/control pair.
 * A verdict is `passed: true` only when BOTH clauses hold; `null` when the pair is
 * incomplete (an arm with no runs yet) so a partial run can never read as a pass.
 */
function summarize(results) {
  const rows = Array.isArray(results) ? results.filter((r) => r && typeof r === 'object') : [];
  const arms = {};
  for (const { arm, runs } of groupByArm(rows)) {
    arms[arm] = {
      runs: runs.length,
      acceptance_passes: runs.filter((r) => r.acceptance_passed === true).length,
      acceptance_total: runs.filter((r) => Number.isFinite(Number(r.acceptance_commands)) && Number(r.acceptance_commands) > 0).length,
      median_context_tokens: median(runs.map((r) => r.context_total_tokens)),
      median_peak_context_tokens: median(runs.map((r) => r.context_peak_tokens)),
      median_calls: median(runs.map((r) => r.calls)),
      median_wall_ms: median(runs.map((r) => r.wall_ms)),
      statuses: countBy(runs.map((r) => r.status)),
    };
  }
  const verdicts = VERDICT_PAIRS.map(([arm, control]) => {
    const treated = arms[arm];
    const base = arms[control];
    if (!treated || !base) return { arm, control, passed: null, reason: 'incomplete_arm' };
    const acceptanceOk = treated.acceptance_passes >= base.acceptance_passes - VERDICT_ACCEPTANCE_SLACK;
    const treatedMedian = treated.median_context_tokens;
    const baseMedian = base.median_context_tokens;
    const tokensOk = Number.isFinite(treatedMedian) && Number.isFinite(baseMedian) && baseMedian > 0
      && treatedMedian <= VERDICT_TOKEN_RATIO * baseMedian;
    return {
      arm,
      control,
      passed: acceptanceOk && tokensOk,
      acceptance_ok: acceptanceOk,
      tokens_ok: tokensOk,
      acceptance_passes: treated.acceptance_passes,
      control_acceptance_passes: base.acceptance_passes,
      median_context_tokens: treatedMedian,
      control_median_context_tokens: baseMedian,
      token_ratio: Number.isFinite(treatedMedian) && Number.isFinite(baseMedian) && baseMedian > 0 ? treatedMedian / baseMedian : null,
      threshold_ratio: VERDICT_TOKEN_RATIO,
    };
  });
  return { arms, verdicts };
}

// ---------------------------------------------------------------------------------------
// Route seeding (--seed-route). Pure row->payload mapping is testable in process; the read
// and the POST are injected so the unit test never opens the primary brain nor a socket.
// ---------------------------------------------------------------------------------------

/** The primary brain path: `live-data` when it exists, else the documented `data` fallback. */
function primaryBrainPath({ home = os.homedir(), exists = fs.existsSync } = {}) {
  const candidates = PRIMARY_BRAIN_RELS.map((rel) => path.join(home, rel));
  return candidates.find((file) => exists(file)) || candidates[candidates.length - 1];
}

/** A `*_null` column -> Number or null (never NaN). */
function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** `1`/`true` -> 1, anything else -> 0 (the dev route's own truthiness mapping). */
function enabledFlag(value) {
  return value === 1 || value === true || value === '1' ? 1 : 0;
}

/**
 * A primary `model_providers` row -> the dev admin route's camelCase payload. Only the keys
 * `upsertModelProvider` accepts are carried; `auth_method` and the audit columns are dropped
 * because the route's `...body` spread would otherwise be noise (and snake_case is dropped
 * silently, which is the bug the caller-door probe found).
 */
function providerRowToPayload(row) {
  const payload = {
    id: String(row.id),
    name: String(row.name),
    type: String(row.type),
    baseUrl: row.base_url == null ? null : String(row.base_url),
    apiKeyEncrypted: row.api_key_encrypted == null ? null : String(row.api_key_encrypted),
    customHeaders: row.custom_headers == null ? null : String(row.custom_headers),
    enabled: enabledFlag(row.enabled),
    caCertPem: row.ca_cert_pem == null ? null : String(row.ca_cert_pem),
    maxOutputTokens: finiteOrNull(row.max_output_tokens),
    reasoningField: row.reasoning_field == null ? null : String(row.reasoning_field),
    reasoningEffortDefault: row.reasoning_effort_default == null ? null : String(row.reasoning_effort_default),
  };
  return pickFields(payload, PROVIDER_PAYLOAD_FIELDS);
}

/** A primary `model_registry` row -> the registry route's camelCase payload. */
function registryRowToPayload(row) {
  let capabilities = row.capabilities;
  if (typeof capabilities === 'string') {
    try { capabilities = JSON.parse(capabilities); } catch { capabilities = []; /* expected: a malformed catalog blob seeds as no capabilities, never as a bogus string */ }
  }
  if (!Array.isArray(capabilities) && !(capabilities && typeof capabilities === 'object')) capabilities = [];
  const payload = {
    id: String(row.id),
    providerId: String(row.provider_id),
    modelId: String(row.model_id),
    displayName: String(row.display_name == null ? row.model_id : row.display_name),
    capabilities,
    enabled: enabledFlag(row.enabled),
    maxContextTokens: finiteOrNull(row.max_context_tokens),
    maxOutputTokens: finiteOrNull(row.max_output_tokens),
    speedTier: finiteOrNull(row.speed_tier),
    source: row.source == null ? 'manual' : String(row.source),
    verificationStatus: row.verification_status == null ? null : String(row.verification_status),
  };
  // packages/agent/http/model-admin.js MODEL_REGISTRY_POST_ALLOWED_FIELDS -- any other key is a 400.
  return pickFields(payload, REGISTRY_PAYLOAD_FIELDS);
}

/** Keep only `fields`, in their declared order (stable payloads are easier to reason about). */
function pickFields(source, fields) {
  const out = {};
  for (const field of fields) if (Object.hasOwn(source, field)) out[field] = source[field];
  return out;
}

/** Read the ONE provider row plus its enabled registry rows from a brain, READ-ONLY. */
function readSeedRows({ providerId, brainPath, openDb = openReadOnlyDb }) {
  const db = openDb(brainPath);
  try {
    const provider = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(String(providerId)) || null;
    const registry = provider
      ? db.prepare('SELECT * FROM model_registry WHERE provider_id = ? AND enabled = 1').all(String(providerId))
      : [];
    return { provider, registry };
  } finally {
    try { db.close(); } catch { /* expected: a close failure on a read-only handle never masks the read */ }
  }
}

function openReadOnlyDb(file) {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file, { readOnly: true });
}

async function postJson(url, body, { timeoutMs = SEED_TIMEOUT_MS, fetchImpl = fetch, token = '' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(url, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; /* expected: an error body may be empty or non-JSON */ }
  return { status: res.status, json, text };
}

/**
 * The dev instance's CTM answers /api/health before its Memda child has bound its port, so
 * seeding must wait for the Memda admin route itself (a GET that must not be reused as the
 * seeding read -- it returns the redacted feed, never a write).
 */
async function waitForDevAdmin(memdaPort, { timeoutMs = READY_TIMEOUT_MS, pollMs = 750, fetchImpl = fetch, now = Date.now, sleep = sleepMs } = {}) {
  const deadline = now() + timeoutMs;
  let last = 'no attempt';
  while (now() < deadline) {
    try {
      const res = await fetchJson(`http://127.0.0.1:${memdaPort}/api/models/providers`, { fetchImpl, timeoutMs: 5000 });
      if (res.status > 0) return true;
      last = `status ${res.status}`;
    } catch (error) {
      last = error && error.message ? error.message : String(error);
    }
    await sleep(pollMs);
  }
  throw new Error(`dev Memda admin on :${memdaPort} never became reachable (last: ${last})`);
}

/**
 * Seed exactly ONE provider row (and its registry rows) from the primary brain into a dev
 * instance's own Memda admin route. The provider's key is placed only in the POST body.
 * `log` receives progress lines that must never contain the key; nothing here ever returns
 * or prints it.
 */
async function seedRouteIntoInstance({
  providerId, memdaPort, brainPath, fetchImpl = fetch, openDb = openReadOnlyDb, log = () => {}, token = '',
}) {
  const resolvedBrain = brainPath || primaryBrainPath();
  const { provider, registry } = readSeedRows({ providerId, brainPath: resolvedBrain, openDb });
  if (!provider) throw new Error(`provider "${providerId}" not found in ${resolvedBrain}`);
  const providerRes = await postJson(`http://127.0.0.1:${memdaPort}/api/models/providers`, providerRowToPayload(provider), { fetchImpl, token });
  if (providerRes.status !== 200) {
    throw new Error(`seed provider "${providerId}" refused (${providerRes.status}): ${String((providerRes.json && providerRes.json.error) || providerRes.text || '').slice(0, 200)}`);
  }
  let seeded = 0;
  for (const row of registry) {
    const res = await postJson(`http://127.0.0.1:${memdaPort}/api/models/registry`, registryRowToPayload(row), { fetchImpl, token });
    if (res.status !== 200) {
      throw new Error(`seed registry row "${row.id}" refused (${res.status}): ${String((res.json && res.json.error) || res.text || '').slice(0, 200)}`);
    }
    seeded += 1;
  }
  log(`[worker-context-ab] seeded route "${providerId}" into dev :${memdaPort} (1 provider, ${seeded} registry row(s)); source ${resolvedBrain}`);
  return { provider_id: String(providerId), registry_rows: seeded };
}

// ---------------------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    mode: null, briefs: '', arms: DEFAULT_ARMS.slice(), out: '', model: '', route: '',
    agent: '', capContextTokens: DEFAULT_CAP_CONTEXT_TOKENS, devPort: 0, seedRoute: '',
    caller: DEFAULT_CALLER, tokenFile: '', devNetwork: '',
  };
  const args = Array.isArray(argv) ? argv.slice() : [];
  const next = (flag) => {
    if (!args.length) throw new UsageError(`${flag} requires a value`);
    return args.shift();
  };
  while (args.length) {
    const flag = args.shift();
    switch (flag) {
      case '--plan': opts.mode = 'plan'; break;
      case '--run': opts.mode = 'run'; break;
      case '--probe': opts.mode = 'probe'; break;
      case '--briefs': opts.briefs = next(flag); break;
      case '--arms': opts.arms = parseArmsList(next(flag)); break;
      case '--out': opts.out = next(flag); break;
      case '--model': opts.model = String(next(flag)).trim(); break;
      case '--route': opts.route = String(next(flag)).trim(); break;
      case '--seed-route': opts.seedRoute = String(next(flag)).trim(); break;
      case '--agent': opts.agent = String(next(flag)).trim(); break;
      case '--cap-context-tokens': {
        const value = Number(next(flag));
        if (!Number.isFinite(value) || value <= 0) throw new UsageError('--cap-context-tokens must be a positive number');
        opts.capContextTokens = value;
        break;
      }
      case '--dev-network': {
        const value = String(next(flag)).trim().toLowerCase();
        if (!NETWORK_MODES.has(value)) throw new UsageError(`--dev-network must be one of ${[...NETWORK_MODES].join(', ')}`);
        opts.devNetwork = value;
        break;
      }
      case '--token-file': opts.tokenFile = String(next(flag)).trim(); break;
      case '--caller': {
        // `shell` (the --run default) opens a dev shell session and names it as the
        // delegate caller; `none` sends no parent at all (the door then refuses with
        // caller_unresolved).
        const value = String(next(flag)).trim().toLowerCase();
        if (!CALLER_MODES.has(value)) throw new UsageError(`--caller must be one of ${[...CALLER_MODES].join(', ')}`);
        opts.caller = value;
        break;
      }
      case '--dev-port': {
        const value = Number(next(flag));
        if (!Number.isInteger(value) || value <= 0) throw new UsageError('--dev-port must be a positive integer');
        opts.devPort = value;
        break;
      }
      case '--help': case '-h': opts.mode = opts.mode || 'help'; break;
      default: throw new UsageError(`unknown option "${flag}"`);
    }
  }
  if (!opts.mode) throw new UsageError('one of --plan, --run or --probe is required');
  // A `--run` exists to make real provider requests, so its dev instances get dev.sh's bounded
  // live-network allowlist by default; `--probe` stays local-only (no provider request).
  if (!opts.devNetwork) opts.devNetwork = opts.mode === 'run' ? DEV_NETWORK_LIVE : DEV_NETWORK_LOCAL;
  if (opts.mode !== 'help' && !opts.briefs && opts.mode !== 'probe') throw new UsageError('--briefs is required');
  if (opts.mode === 'run' && !opts.out) throw new UsageError('--run requires --out <results.jsonl>');
  if ((opts.mode === 'run' || opts.mode === 'probe') && !opts.model) throw new UsageError(`--model is required for --${opts.mode}`);
  return opts;
}

function usage() {
  return [
    'Usage:',
    '  node bin/worker-context-ab.js --plan  --briefs <file.json> [--arms C0,C1,X0,X1] [--model <id>]',
    '  node bin/worker-context-ab.js --run   --briefs <file.json> --arms C0,C1,X0,X1 --out <results.jsonl>',
    '        --model <id> [--cap-context-tokens 600000000] [--dev-port <n>] [--route <alias>]',
    '        [--seed-route <providerId>] [--caller shell|none] [--dev-network live|local-only]',
    '  node bin/worker-context-ab.js --probe --dev-port <n> --model <id> [--agent claude|codex] [--route <alias>]',
    '        [--seed-route <providerId>] [--token-file <path>] [--caller shell|none]',
  ].join('\n');
}

// ---------------------------------------------------------------------------------------
// File / process / HTTP helpers
// ---------------------------------------------------------------------------------------
function readBriefsFile(file, { readFileSync = fs.readFileSync } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UsageError(`cannot read briefs file ${file}: ${error && error.message}`);
  }
  return validateBriefs(parsed);
}

/** git env with every ambient work-tree pointer removed (never inherit GIT_DIR et al). */
function gitEnv(base) {
  const env = { ...(base || process.env) };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function addWorktree({ repoRoot, worktreePath, baseCommit, run = spawnSync, materializeDeps = materializeWorktreeDeps }) {
  // Idempotent: a crash between `worktree add` and teardown leaves the path registered, and
  // `git worktree add` refuses to reuse it ("already exists"). Reclaim it first, best-effort.
  if (fs.existsSync(worktreePath)) {
    removeWorktree({ repoRoot, worktreePath, run });
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* expected: `git worktree remove` already unlinked it */ }
  }
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const res = run('git', ['-C', repoRoot, 'worktree', 'add', '--detach', worktreePath, baseCommit], {
    encoding: 'utf8', env: gitEnv(),
  });
  if (res.error) throw new Error(`git worktree add failed: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`git worktree add failed (${res.status}): ${String(res.stderr || '').trim().slice(0, 400)}`);
  // A fresh worktree carries tracked files only, so every acceptance command failed with
  // "Cannot find module 'acorn'" in the pilot -- a verdict-voiding harness
  // fault. Borrow node_modules from the live checkout the same way gate/landing trees do.
  materializeDeps({ source: repoRoot, target: worktreePath });
  return worktreePath;
}

function removeWorktree({ repoRoot, worktreePath, run = spawnSync }) {
  const res = run('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreePath], { encoding: 'utf8', env: gitEnv() });
  run('git', ['-C', repoRoot, 'worktree', 'prune'], { encoding: 'utf8', env: gitEnv() });
  return !res.error && res.status === 0;
}

// ---------------------------------------------------------------------------------------
// Brief placement + the shell caller
// ---------------------------------------------------------------------------------------

/**
 * Rewrite the value of the `## Report path` section to `{{report_path}}` -- and NOTHING else.
 *
 * The pilot briefs are production RENDERED briefs: they name a literal absolute report path,
 * which can never equal this delegation's canonical `<dataDir>/worker-reports/<newWorkerId>.md`,
 * so `loadWorkerBrief` refuses them with `400 brief_report_path_conflict`. CTM renders
 * `{{report_path}}` itself; every other byte of the brief (prose, other sections, inline
 * backticks, fenced commands) is returned untouched.
 */
function renderPilotBrief(text) {
  const lines = String(text == null ? '' : text).split('\n');
  let inReportSection = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (REPORT_SECTION_HEADING.test(trimmed)) { inReportSection = true; continue; }
    if (inReportSection && ANY_HEADING.test(trimmed)) { inReportSection = false; continue; }
    if (!inReportSection) continue;
    const labeled = LABELED_REPORT_PATH.exec(trimmed);
    if (labeled) {
      const at = lines[i].indexOf(labeled[1]);
      lines[i] = `${lines[i].slice(0, at)}${REPORT_PLACEHOLDER}`;
      inReportSection = false;
      continue;
    }
    // A bare absolute path is the other supported declaration shape.
    if (trimmed.startsWith('/')) { lines[i] = REPORT_PLACEHOLDER; inReportSection = false; }
  }
  return lines.join('\n');
}

/** Where a run's brief is placed: inside that run's worktree, so `brief_path` resolves in cwd. */
function briefPlacementPath(worktreePath) {
  return path.join(String(worktreePath), IN_WORKTREE_BRIEF_NAME);
}

/** Render the source brief into the run's worktree; returns the in-worktree brief path. */
function placeBriefInWorktree({ sourcePath, worktreePath, readFileSync = fs.readFileSync, writeFileSync = fs.writeFileSync } = {}) {
  const dest = briefPlacementPath(worktreePath);
  writeFileSync(dest, renderPilotBrief(readFileSync(sourcePath, 'utf8')), { mode: 0o600 });
  return dest;
}

/**
 * The delegate request body -- the ONLY place one is assembled, so a test can pin both
 * properties that matter: the caller id rides along, and no credential ever does (the runtime
 * bearer lives in the Authorization HEADER; the body is written to the results JSONL's sibling
 * logs, never to disk, so a secret here would be a leak).
 */
function buildDelegateBody({ briefPath, cwd, agent, model, route = '', parentAgentSessionId = '' } = {}) {
  const body = {
    brief_path: String(briefPath || ''),
    cwd: String(cwd || ''),
    agent: String(agent || ''),
    model: String(model || ''),
    worker_profile: 'implementation',
  };
  if (route) body.route = String(route);
  if (parentAgentSessionId) body.parent_agent_session_id = String(parentAgentSessionId);
  return body;
}

/**
 * Open a plain terminal session (owner default shell -- no `cmd`) on the dev CTM over its
 * WebSocket, the only create path CTM has. The id is a live, non-worker session, which is
 * exactly what `checkCallerAuthority` wants as `parent_agent_session_id`.
 *
 * The socket is deliberately LEFT OPEN until teardown (an unattached shell is a reaping
 * candidate); `close()` terminates it after the CTM-side session is deleted. Injectable via
 * `deps.openShellSession` so the unit tier never opens a socket.
 */
function openShellSession({
  ctmPort, cwd, label = SHELL_SESSION_LABEL, cols = 120, rows = 40,
  timeoutMs = SHELL_CREATE_TIMEOUT_MS, WebSocketImpl, id,
} = {}) {
  const Socket = WebSocketImpl || require('ws');
  const sessionId = id || crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new Socket(`ws://127.0.0.1:${ctmPort}/`);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* expected: already closing */ }
      finish(reject, new Error(`shell session on :${ctmPort} was not created within ${timeoutMs} ms`));
    }, timeoutMs);
    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON frame is not the create reply */ }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'hello') {
        // CTM expects the client's protocol handshake before a create frame.
        ws.send(JSON.stringify({
          type: 'client-info',
          terminalProtocol: Number(msg.terminalProtocol || 0),
          assetEpoch: String((msg.appVersion && msg.appVersion.assetEpoch) || ''),
          surface: 'worker-context-ab',
        }));
        ws.send(JSON.stringify({ type: 'create', id: sessionId, cwd, label, cols, rows }));
        return;
      }
      if (msg.type === 'created' && msg.id === sessionId) {
        finish(resolve, { id: sessionId, frame: msg, close: () => { try { ws.terminate(); } catch { /* expected: already closed */ } } });
        return;
      }
      if (msg.type === 'error') {
        try { ws.terminate(); } catch { /* expected: already closing */ }
        finish(reject, new Error(`shell session refused: ${JSON.stringify(msg)}`));
      }
    });
    ws.on('error', (error) => finish(reject, error));
  });
}

/** Delete the shell session the run used as its caller. Best-effort: teardown never throws. */
async function closeShellSession({ ctmPort, sessionId, token = '', fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  if (!sessionId) return false;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${ctmPort}/api/session?id=${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false; // expected: a dev instance already stopped by teardown
  }
}

/**
 * Read the runtime bearer for an ALREADY-RUNNING dev instance (`--probe`). A FILE, never an
 * argument: the secret stays out of argv, `ps` and the shell history. Accepts a bare token or
 * an `export CTM_TOKEN=...` line; the value is never logged and never written anywhere.
 */
function readTokenFile(file, { readFileSync = fs.readFileSync } = {}) {
  const text = String(readFileSync(file, 'utf8'));
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^(?:export[ \t]+)?(?:CTM_TOKEN|MEMDA_CTM_TOKEN|CTM_API_TOKEN)=(.*)$/.exec(trimmed);
    const value = (match ? match[1] : trimmed).trim().replace(/^["']|["']$/g, '');
    if (value) return value;
  }
  throw new UsageError(`--token-file ${file} holds no token`);
}

/** Run every acceptance command in the worktree; all must exit 0 for the run to pass. */
function runAcceptance(commands, cwd, { timeoutMs = ACCEPTANCE_TIMEOUT_MS, run = spawnSync, env } = {}) {
  const results = [];
  for (const command of commands) {
    const res = run('bash', ['-lc', command], { cwd, timeout: timeoutMs, encoding: 'utf8', env: env || process.env });
    const passed = !res.error && res.status === 0;
    results.push({ passed, exit_code: res.error ? null : res.status, timed_out: !!(res.error && res.error.code === 'ETIMEDOUT') });
  }
  return { commands: results.length, failed: results.filter((r) => !r.passed).length, passed: results.length > 0 && results.every((r) => r.passed) };
}

async function fetchJson(url, { timeoutMs = 10_000, fetchImpl = fetch, headers = null } = {}) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), ...(headers ? { headers } : {}) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; /* expected: a non-JSON error body still has a status */ }
  return { status: res.status, json, text };
}

async function waitForHealth(ctmPort, { timeoutMs = READY_TIMEOUT_MS, pollMs = 750, fetchImpl = fetch, now = Date.now, sleep = sleepMs } = {}) {
  const deadline = now() + timeoutMs;
  let last = 'no attempt';
  while (now() < deadline) {
    try {
      const res = await fetchJson(`http://127.0.0.1:${ctmPort}/api/health`, { fetchImpl, timeoutMs: 5000 });
      if (res.status === 200 && res.json && res.json.ok === true) return res.json;
      last = `status ${res.status}`;
    } catch (error) {
      last = error && error.message ? error.message : String(error);
    }
    await sleep(pollMs);
  }
  throw new Error(`dev CTM on :${ctmPort} never became healthy (last: ${last})`);
}

function sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * The dev instance's Memda bearer. `MEMDA_API_TOKEN` when the caller's own environment carries
 * it (dev.sh sources production .env, so a pinned value wins over the generated one), otherwise
 * the `memdaToken` the dev CTM persisted in its own data dir's config.json at first boot — the
 * same value CTM exports to the Memda child it supervises. '' when neither exists: the caller
 * then sends no bearer at all and is refused, never trusted.
 */
function resolveDevMemdaToken(ctmPort, { token, readFileSync = fs.readFileSync } = {}) {
  if (typeof token === 'string' && token) return token;
  const fromEnv = strFlag('MEMDA_API_TOKEN', '').trim();
  if (fromEnv) return fromEnv;
  try {
    const config = JSON.parse(String(readFileSync(path.join(devDataDirFor(ctmPort), 'config.json'), 'utf8')));
    return String(config?.memdaToken || '');
  } catch {
    return ''; // expected: an instance that never wrote a config has no token to offer
  }
}

/**
 * The route feed the delegate path itself resolves against. Memda's internal feed is loopback-only
 * AND demands the internal-caller proof — which CTM's generic proxy deliberately never adds — so the
 * driver reads the dev instance's own Memda port directly with its bearer and the proof, instead of
 * relaying through the dev CTM's proxy port.
 */
async function fetchRouteFeed(ctmPort, opts = {}) {
  const memdaPort = opts.memdaPort || ctmPort + 1;
  const { token: injectedToken, ...rest } = opts;
  const token = resolveDevMemdaToken(ctmPort, { token: injectedToken });
  const res = await fetchJson(`http://127.0.0.1:${memdaPort}/api/memda/internal/model-proxy-providers`, {
    ...rest,
    headers: token
      ? { authorization: `Bearer ${token}`, [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(token) }
      : null,
  });
  if (res.status !== 200 || !res.json || !Array.isArray(res.json.providers)) {
    throw new Error(`route feed unavailable on Memda :${memdaPort} (status ${res.status})`);
  }
  return res.json.providers;
}

/** Can a route serve this agent? Twin of proxy-route-readiness.js's servability predicate. */
function routeServesAgent(route, agent) {
  const apis = Array.isArray(route && route.upstream_apis) ? route.upstream_apis : [];
  return agent === 'codex'
    ? (apis.includes('openai-responses') || apis.includes('openai-chat'))
    : (apis.includes('anthropic-messages') || apis.includes('openai-chat'));
}

/** Does the route's deployment metadata list this wire model? Unknown metadata => not provable. */
function routeListsModel(route, model) {
  const deployments = Array.isArray(route && route.model_deployments) ? route.model_deployments : [];
  if (!deployments.length) return false;
  return deployments.some((item) => item && String(item.wireModelId || '') === String(model));
}

/**
 * Pick the route a production pick would resolve to. An explicit `--route` alias wins.
 * Otherwise: the feed's first servable route whose deployment metadata names the model,
 * falling back to the first servable route (exactly the condition createWorkerSession's
 * own resolveRoute enforces -- servability of the alias, never a deployment listing).
 * `model_listed` reports which of the two it was.
 */
function selectRoute(routes, { model, agent = 'claude', route = '' } = {}) {
  const list = Array.isArray(routes) ? routes : [];
  if (route) {
    const named = list.find((item) => item && String(item.id) === String(route));
    if (!named) throw new UsageError(`--route "${route}" is not in the dev instance's route feed`);
    return { alias: String(named.id), upstream_apis: Array.isArray(named.upstream_apis) ? named.upstream_apis : [], model_listed: routeListsModel(named, model) };
  }
  const servable = list.filter((item) => item && item.routable !== false && routeServesAgent(item, agent));
  if (!servable.length) {
    throw new UsageError(`no route on the dev instance serves agent "${agent}" (feed aliases: ${list.map((r) => r && r.id).filter(Boolean).join(', ') || 'none'})`);
  }
  const match = servable.find((item) => routeListsModel(item, model)) || servable[0];
  return { alias: String(match.id), upstream_apis: Array.isArray(match.upstream_apis) ? match.upstream_apis : [], model_listed: routeListsModel(match, model) };
}

// ---------------------------------------------------------------------------------------
// Dev instance lifecycle
// ---------------------------------------------------------------------------------------
function pickDevPort({ random = Math.random } = {}) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const port = DEV_PORT_MIN + Math.floor(random() * (DEV_PORT_MAX - DEV_PORT_MIN));
    if (!PRIMARY_PORTS.has(port) && !PRIMARY_PORTS.has(port + 1) && !PRIMARY_PORTS.has(port + 2)) return port;
  }
  throw new Error('could not pick a dev port outside the primary range');
}

function startDevInstance({ repoRoot, ctmPort, armEnv, token, logStream, network = DEV_NETWORK_LOCAL, spawnImpl = spawn }) {
  const env = { ...process.env, ...armEnv, DEV_CTM_PORT: String(ctmPort) };
  // The runtime bearer the delegate route demands is the dev instance's own CTM_TOKEN, so the
  // driver supplies it explicitly rather than reading the dev data dir's config.json (which a
  // `--fresh` boot only writes later, and which a production .env must never leak into).
  if (token) env.CTM_TOKEN = token;
  // dev.sh appends the organisation's gateway hosts to its live-network allowlist by shelling
  // out to a BARE `node` (packages/shared/plugin-host/cli.js dev-allowlist). A durable job runs under
  // systemd's user manager, whose PATH has no nvm node: the call silently fails, the allowlist
  // keeps only the public provider hosts, and every delegate is then refused
  // `503 upstream_unready (… CTM_EXTERNAL_NETWORK_DISABLED)` even in --live-network mode. The
  // driver knows its own interpreter, so it puts that directory on the child's PATH.
  const nodeDir = path.dirname(process.execPath);
  const basePath = String(env.PATH || '');
  env.PATH = basePath ? `${nodeDir}${path.delimiter}${basePath}` : nodeDir;
  const args = [binScript('dev.sh', __dirname, { root: repoRoot }), '--fresh'];
  // `--live-network` = the dev BOUNDED allowlist; without it the proxy refuses every upstream
  // dial (CTM_EXTERNAL_NETWORK_DISABLED) and no run can make a provider request.
  if (network === DEV_NETWORK_LIVE) args.push('--live-network');
  // Never leave a child pipe unread: with no logStream the pilot piped the dev CTM's
  // stdout/stderr to the driver and never drained them; after ~165 KB of log lines the CTM's
  // main thread blocked in a socket write (wchan sock_alloc_send_pskb) and the whole dev
  // instance hung -- health, worker-status and shell creation all timed out. Without a
  // logStream the output is discarded; the instance keeps its own logs in its data dir.
  const piped = Boolean(logStream);
  const child = spawnImpl('bash', args, {
    cwd: repoRoot, env, stdio: ['ignore', piped ? 'pipe' : 'ignore', piped ? 'pipe' : 'ignore'], detached: false,
  });
  if (logStream) {
    if (child.stdout) child.stdout.on('data', (chunk) => logStream.write(chunk));
    if (child.stderr) child.stderr.on('data', (chunk) => logStream.write(chunk));
  }
  return { child, ctmPort, memdaPort: ctmPort + 1, token };
}

/** The scratch data dir `tools/dev.sh` gives a dev instance on `ctmPort` (its MEMDA_DEV_DIR default). */
function devDataDirFor(ctmPort) {
  assertSafePort(ctmPort, 'dev port');
  return path.join('/tmp', `memda-dev-${Number(ctmPort)}`);
}

/**
 * Remove the dev instance's data dir after it stopped. It holds the seeded provider row and a
 * copied codex auth.json; ctm-dev-cleanup --rm-dirs deliberately keeps a dir
 * this fresh (DIR_MIN_AGE_SEC / launcher marker), so the driver that created it deletes it.
 */
function removeDevDataDir(ctmPort, { rmSync = fs.rmSync } = {}) {
  const dir = devDataDirFor(ctmPort);
  try { rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; /* expected: the false return is the report */ }
}

function stopDevInstance({ repoRoot, ctmPort, memdaPort, run = spawnSync }) {
  const res = run(process.execPath, [binScript('ctm-dev-cleanup.js', __dirname, { root: repoRoot }), '--kill', '--rm-dirs',
    '--port', String(ctmPort), '--memda-port', String(memdaPort)], { encoding: 'utf8' });
  const stopped = !res.error && res.status === 0;
  if (stopped) removeDevDataDir(ctmPort);
  return stopped;
}

// ---------------------------------------------------------------------------------------
// Delegation + polling
// ---------------------------------------------------------------------------------------
async function delegateRun({ ctmPort, token, agent, model, route, briefPath, cwd, parentAgentSessionId = '', fetchImpl = fetch }) {
  const body = buildDelegateBody({ briefPath, cwd, agent, model, route, parentAgentSessionId });
  const res = await fetchImpl(`http://127.0.0.1:${ctmPort}/api/sessions/delegate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; /* expected: an error body may be empty */ }
  if (res.status !== 201 || !json || !json.ctm_session_id) {
    // The code leads (so it stays greppable/parseable); the 503-class `detail` follows, because
    // for a readiness refusal it names the failing upstream address and code -- the one fact a
    // zero-request pilot run needs in its record.
    const code = (json && (json.error || json.detail)) || text.slice(0, 200);
    const detail = json && json.error && json.detail ? ` (${String(json.detail).slice(0, 300)})` : '';
    throw new Error(`delegate refused (${res.status}): ${code}${detail}`);
  }
  return json;
}

function contextFromStatus(status) {
  const budget = status && status.request_budget && typeof status.request_budget === 'object' ? status.request_budget : {};
  const context = budget.context && typeof budget.context === 'object' ? budget.context : {};
  const calls = Number.isFinite(Number(budget.completedRequests)) ? Number(budget.completedRequests) : null;
  return {
    context_total_tokens: Number.isFinite(Number(context.totalTokens)) ? Number(context.totalTokens) : null,
    context_peak_tokens: Number.isFinite(Number(context.peakTokens)) ? Number(context.peakTokens) : null,
    context_last_tokens: Number.isFinite(Number(context.lastTokens)) ? Number(context.lastTokens) : null,
    compactions: Number.isFinite(Number(context.compactions)) ? Number(context.compactions) : null,
    calls,
  };
}

/** Best-effort stop of a run's worker (POST worker-stop, mode now). Returns true on HTTP 2xx. */
async function stopRunWorker({ ctmPort, token, sessionId, parentAgentSessionId = '', fetchImpl = fetch }) {
  try {
    const res = await fetchImpl(`http://127.0.0.1:${ctmPort}/api/sessions/${encodeURIComponent(sessionId)}/worker-stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode: 'now', reason: 'worker-context-ab driver: run ended without a terminal status', ...(parentAgentSessionId ? { parent_agent_session_id: parentAgentSessionId } : {}) }),
      signal: AbortSignal.timeout(30_000),
    });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false; /* expected: arm teardown stops the whole dev instance, which ends the worker too */
  }
}

async function pollWorkerStatus({ ctmPort, sessionId, timeoutMs = WORKER_TIMEOUT_MS, pollMs = PROGRESS_POLL_MS, fetchImpl = fetch, now = Date.now, sleep: sleepFn = sleepMs, onTick }) {
  const deadline = now() + timeoutMs;
  let last = null;
  let lastError = null;
  while (true) {
    // A status read is an observation, not the run: one slow reply from a loaded dev CTM (the
    // pilot lost run C0 to a single 60 s read timeout at load 16, and its
    // worker kept running orphaned) is retried on the next tick until the run deadline.
    let res = null;
    try {
      res = await fetchJson(`http://127.0.0.1:${ctmPort}/api/sessions/${encodeURIComponent(sessionId)}/worker-status`, { fetchImpl, timeoutMs: 60_000 });
    } catch (error) {
      lastError = String((error && error.message) || error);
    }
    if (res && res.status === 200 && res.json) {
      lastError = null;
      last = res.json;
      if (onTick) onTick(last);
      if (WORKER_TERMINAL_STATUSES.has(String(last.status))) return last;
    } else if (res) {
      lastError = `worker status read failed (${res.status})`;
    }
    if (now() >= deadline) {
      if (last) return { ...last, poll_timed_out: true, ...(lastError ? { poll_error: lastError } : {}) };
      throw new Error(lastError || 'worker status never read before the run deadline');
    }
    await sleepFn(pollMs);
  }
}

// ---------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------
function renderPlan(runs, arms) {
  const lines = [];
  lines.push(`[worker-context-ab] plan: ${runs.length} runs (${arms.length} arms)`);
  lines.push('[worker-context-ab] dev-instance env per arm:');
  for (const arm of arms) lines.push(`  ${arm} agent=${ARMS[arm].agent} env=${JSON.stringify(ARMS[arm].env)}`);
  lines.push('[worker-context-ab] runs (arm-grouped, in launch order):');
  for (const run of runs) lines.push(`  ${String(run.index).padStart(3, ' ')} ${run.arm} ${run.briefId} base=${run.baseCommit}`);
  return `${lines.join('\n')}\n`;
}

async function cmdPlan(opts, io) {
  const briefs = readBriefsFile(opts.briefs);
  const runs = planRuns(briefs, opts.arms);
  io.stdout.write(renderPlan(runs, opts.arms));
  return 0;
}

/** The synthesized brief `--probe` uses when no `--briefs` is given: minimal but valid. */
function probeBriefText() {
  return [
    '# caller-door probe',
    '',
    '## Files owned',
    '',
    '- `.ab-probe-noop.txt`',
    '',
    '## Report path',
    '',
    REPORT_PLACEHOLDER,
    '',
  ].join('\n');
}

/**
 * `--probe`: the caller-door proof. Read-only against the dev instance
 * EXCEPT for one deliberate delegate attempt, which is expected to be refused AFTER the
 * caller door (`model_unknown` / `route_*`) because `--model` is a deliberately invalid id.
 * A refusal of the shape `caller_unresolved` / `worker_cwd_outside_lead` means the shell
 * caller is NOT accepted. No worker ever launches; the shell session and worktree are torn
 * down before returning.
 */
async function cmdProbe(opts, io, deps = {}) {
  if (!opts.devPort) throw new UsageError('--probe requires --dev-port <n>');
  assertSafePort(opts.devPort, '--dev-port');
  const repoRoot = deps.repoRoot || path.resolve(__dirname, '..', '..', '..');
  const agent = opts.agent || 'claude';
  const health = await waitForHealth(opts.devPort, { fetchImpl: deps.fetchImpl, now: deps.now, sleep: deps.sleep });
  const seeded = await seedForCommand(opts, deps, opts.devPort + 1, io);
  const routes = await fetchRouteFeed(opts.devPort, { fetchImpl: deps.fetchImpl });
  const selected = selectRoute(routes, { model: opts.model, agent, route: opts.route });
  const report = {
    ctm_port: opts.devPort,
    health_endpoint: `http://127.0.0.1:${opts.devPort}/api/health`,
    health_ok: health.ok === true,
    route_endpoint: `http://127.0.0.1:${opts.devPort + 1}/api/memda/internal/model-proxy-providers`,
    delegate_endpoint: `http://127.0.0.1:${opts.devPort}/api/sessions/delegate`,
    agent,
    model: opts.model,
    seeded_provider: seeded ? seeded.provider_id : null,
    route_alias: selected.alias,
    route_upstream_apis: selected.upstream_apis,
    routes_seen: routes.length,
    worker_launched: false,
  };

  // The caller-door probe itself: a fresh worktree, a rendered brief inside it, and a shell
  // session on that same cwd as the delegate parent.
  const briefs = opts.briefs ? readBriefsFile(opts.briefs) : [];
  const source = briefs[0] || null;
  const worktreePath = deps.probeWorktreePath || worktreePathFor('caller', 'probe', deps.worktreeRoot);
  // `--probe` targets an instance the operator already started, so the bearer comes from
  // `--token-file`; a random fallback only ever produces a truthful 401 report.
  const token = deps.token || (opts.tokenFile ? readTokenFile(opts.tokenFile) : crypto.randomBytes(24).toString('hex'));
  report.token_source = deps.token ? 'injected' : (opts.tokenFile ? 'file' : 'generated');
  let shell = null;
  try {
    addWorktree({ repoRoot, worktreePath, baseCommit: source ? source.baseCommit : 'HEAD', run: deps.spawnSync });
    const briefPath = source
      ? placeBriefInWorktree({ sourcePath: source.briefPath, worktreePath, readFileSync: deps.readFileSync, writeFileSync: deps.writeFileSync })
      : (() => { const dest = briefPlacementPath(worktreePath); (deps.writeFileSync || fs.writeFileSync)(dest, probeBriefText(), { mode: 0o600 }); return dest; })();
    shell = await openRunCaller({ caller: opts.caller, ctmPort: opts.devPort, cwd: worktreePath, deps });
    report.caller = opts.caller;
    report.caller_session_id = shell ? shell.id : null;
    report.brief_path_in_cwd = briefPath;
    try {
      const launched = await delegateRun({
        ctmPort: opts.devPort, token, agent, model: opts.model, route: opts.route || selected.alias,
        briefPath, cwd: worktreePath, parentAgentSessionId: shell ? shell.id : '', fetchImpl: deps.fetchImpl,
      });
      report.delegate_status = 201;
      report.delegate_response = launched;
      report.caller_door_passed = true;
    } catch (error) {
      const message = String((error && error.message) || error);
      const code = (/^delegate refused \((\d+)\): ([A-Za-z0-9_]+)/.exec(message) || [])[2] || null;
      report.delegate_status = Number((/^delegate refused \((\d+)\)/.exec(message) || [])[1] || 0) || null;
      report.delegate_code = code;
      report.delegate_error = message.slice(0, 300);
      // Post-door refusals prove the caller door accepted the shell session.
      report.caller_door_passed = !PROBE_CALLER_DOOR_CODES.has(code);
    }
  } finally {
    await closeRunCaller({ shell, ctmPort: opts.devPort, token, deps });
    try { removeWorktree({ repoRoot, worktreePath, run: deps.spawnSync }); } catch { /* expected: best-effort probe cleanup */ }
  }
  io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

function assertSafePort(port, label) {
  if (PRIMARY_PORTS.has(Number(port))) throw new UsageError(`${label} ${port} is a primary port -- refusing`);
}

/** `--seed-route` is a no-op unless named. The dev Memda admin route lives at CTM port + 1. */
async function seedForCommand(opts, deps, memdaPort, io) {
  if (!opts.seedRoute) return null;
  const log = deps.log || ((line) => io.stderr.write(`${line}\n`));
  await waitForDevAdmin(memdaPort, { fetchImpl: deps.fetchImpl, now: deps.now, sleep: deps.sleep });
  return seedRouteIntoInstance({
    providerId: opts.seedRoute,
    memdaPort,
    brainPath: deps.brainPath,
    fetchImpl: deps.fetchImpl,
    openDb: deps.openDb,
    token: deps.seedToken || '',
    log,
  });
}

/**
 * The pilot loop: one (brief, arm) pair at a time, dev instances grouped by arm.
 * NOTE: not exercised by the unit tests -- it launches real workers. It is
 * written so the lead can run it as a durable job; every exit path tears dev instances and
 * worktrees down.
 */
async function cmdRun(opts, io, deps = {}) {
  const repoRoot = deps.repoRoot || path.resolve(__dirname, '..', '..', '..');
  // Refuse the primary range BEFORE any read or spawn: a typo must never reach the workbench.
  if (opts.devPort) assertSafePort(opts.devPort, '--dev-port');
  const briefs = readBriefsFile(opts.briefs);
  const runs = planRuns(briefs, opts.arms);
  const outStream = fs.createWriteStream(opts.out, { flags: 'a' });
  const state = { dev: null, worktrees: [], contextTokens: 0, launched: 0, stopped: false };
  let exitCode = 0;
  const teardown = () => {
    for (const wt of state.worktrees.splice(0)) {
      try { removeWorktree({ repoRoot, worktreePath: wt }); } catch { /* expected: teardown is best-effort on exit */ }
    }
    if (state.dev) {
      try { stopDevInstance({ repoRoot, ctmPort: state.dev.ctmPort, memdaPort: state.dev.memdaPort }); } catch { /* expected: teardown is best-effort on exit */ }
      state.dev = null;
    }
  };
  const onSignal = (signal) => { io.stderr.write(`[worker-context-ab] ${signal}: tearing down\n`); teardown(); outStream.end(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    for (const group of groupByArm(runs)) {
      if (shouldStop(state.contextTokens, opts.capContextTokens)) { state.stopped = true; break; }
      // One dev instance per arm; the instance carries the arm's env, so the arm is the
      // restart boundary (the driver never restarts mid-arm).
      const ctmPort = opts.devPort || pickDevPort();
      assertSafePort(ctmPort, 'dev port');
      const token = deps.token || crypto.randomBytes(24).toString('hex');
      state.dev = startDevInstance({ repoRoot, ctmPort, armEnv: ARMS[group.arm].env, token, logStream: deps.logStream, network: opts.devNetwork });
      io.stderr.write(`[worker-context-ab] dev :${ctmPort} arm ${group.arm} network=${opts.devNetwork}\n`);
      await waitForHealth(ctmPort, { fetchImpl: deps.fetchImpl });
      await seedForCommand(opts, { ...deps, seedToken: token }, ctmPort + 1, io);
      const routes = await fetchRouteFeed(ctmPort, { fetchImpl: deps.fetchImpl });
      const selected = selectRoute(routes, { model: opts.model, agent: ARMS[group.arm].agent, route: opts.route });
      for (const run of group.runs) {
        if (shouldStop(state.contextTokens, opts.capContextTokens)) { state.stopped = true; break; }
        state.worktrees.push(run.worktreePath);
        const record = await runOne({ run, model: opts.model, ctmPort, token, route: selected.alias, repoRoot, deps, io, caller: opts.caller });
        state.launched += 1;
        state.contextTokens += Number(record.context_total_tokens) || 0;
        state.worktrees = state.worktrees.filter((wt) => wt !== run.worktreePath);
        outStream.write(`${JSON.stringify(record)}\n`);
      }
      stopDevInstance({ repoRoot, ctmPort, memdaPort: ctmPort + 1 });
      state.dev = null;
    }
    const summary = summarize(readResults(opts.out));
    io.stdout.write(`${JSON.stringify({ launched: state.launched, stopped_at_cap: state.stopped, context_tokens: state.contextTokens, dev_network: opts.devNetwork, caller: opts.caller, summary }, null, 2)}\n`);
  } catch (error) {
    exitCode = 1;
    io.stderr.write(`[worker-context-ab] ${error && error.stack ? error.stack : error}\n`);
  } finally {
    teardown();
    await new Promise((resolve) => outStream.end(resolve));
  }
  return exitCode;
}

/** Open this run's caller session (`--caller none` sends no parent at all). */
async function openRunCaller({ caller, ctmPort, cwd, deps = {} }) {
  if (caller !== 'shell') return null;
  const open = deps.openShellSession || openShellSession;
  return open({ ctmPort, cwd, label: SHELL_SESSION_LABEL, WebSocketImpl: deps.WebSocketImpl });
}

/** Delete the caller session and drop its socket. Never throws. */
async function closeRunCaller({ shell, ctmPort, token, deps = {} }) {
  if (!shell) return;
  const close = deps.closeShellSession || closeShellSession;
  try { await close({ ctmPort, sessionId: shell.id, token, fetchImpl: deps.fetchImpl }); } catch { /* expected: best-effort teardown */ }
  if (typeof shell.close === 'function') { try { shell.close(); } catch { /* expected: socket already gone */ } }
}

async function runOne({ run, model, ctmPort, token, route, repoRoot, deps = {}, io, caller = 'none' }) {
  const startedAt = Date.now();
  const wall = () => new Date().toISOString();
  const record = {
    brief_id: run.briefId, arm: run.arm, agent: run.agent, base_commit: run.baseCommit,
    route_alias: route || null,
    status: 'not_started', context_total_tokens: null, context_peak_tokens: null, context_last_tokens: null,
    compactions: null, calls: null, wall_ms: null, acceptance_passed: null, acceptance_commands: run.acceptance.length,
    acceptance_failed: null, started_at: wall(), finished_at: null,
  };
  let shell = null;
  let launched = null;
  let finished = false;
  try {
    addWorktree({ repoRoot, worktreePath: run.worktreePath, baseCommit: run.baseCommit });
    // The brief must live INSIDE cwd, with its one declared report path turned into
    // `{{report_path}}` -- otherwise the delegate is refused before route lookup.
    const briefPath = placeBriefInWorktree({ sourcePath: run.briefPath, worktreePath: run.worktreePath, readFileSync: deps.readFileSync, writeFileSync: deps.writeFileSync });
    shell = await openRunCaller({ caller, ctmPort, cwd: run.worktreePath, deps });
    launched = await delegateRun({
      ctmPort, token, agent: run.agent, model, route, briefPath, cwd: run.worktreePath,
      parentAgentSessionId: shell ? shell.id : '', fetchImpl: deps.fetchImpl,
    });
    const status = await pollWorkerStatus({ ctmPort, sessionId: launched.ctm_session_id, fetchImpl: deps.fetchImpl, sleep: deps.sleep });
    finished = WORKER_TERMINAL_STATUSES.has(String(status.status));
    Object.assign(record, contextFromStatus(status), { status: String(status.status || 'unknown') });
    const acceptance = runAcceptance(run.acceptance, run.worktreePath, { run: deps.spawnSync, env: { ...process.env, ...run.env } });
    record.acceptance_passed = acceptance.passed;
    record.acceptance_failed = acceptance.failed;
  } catch (error) {
    record.status = 'driver_error';
    record.error = String((error && error.message) || error).slice(0, 300);
    io.stderr.write(`[worker-context-ab] run ${run.arm}/${run.briefId} failed: ${record.error}\n`);
  } finally {
    // Never leave a launched worker running past its run: nothing records its result any more,
    // so every further request would be spend with no measurement.
    if (launched && launched.ctm_session_id && !finished) {
      await stopRunWorker({ ctmPort, token, sessionId: launched.ctm_session_id, parentAgentSessionId: shell ? shell.id : '', fetchImpl: deps.fetchImpl });
    }
    await closeRunCaller({ shell, ctmPort, token, deps });
    record.wall_ms = Date.now() - startedAt;
    record.finished_at = wall();
    try { removeWorktree({ repoRoot, worktreePath: run.worktreePath }); } catch { /* expected: best-effort worktree cleanup */ }
  }
  return record;
}

/** Read back a results JSONL file (aggregates only) for the summary. */
function readResults(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; /* expected: no file yet before the first run */ }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* expected: a truncated last line from a killed run */ }
  }
  return rows;
}

// ---------------------------------------------------------------------------------------
async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`worker-context-ab: ${error.message}\n${usage()}\n`);
    return 2;
  }
  if (opts.mode === 'help') { io.stdout.write(`${usage()}\n`); return 0; }
  try {
    if (opts.mode === 'plan') return await cmdPlan(opts, io, deps);
    if (opts.mode === 'probe') return await cmdProbe(opts, io, deps);
    return await cmdRun(opts, io, deps);
  } catch (error) {
    const prefix = error instanceof UsageError ? '' : `${error && error.stack ? error.stack : error}`;
    io.stderr.write(`worker-context-ab: ${prefix || error.message}\n${usage()}\n`);
    return 2;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code || 0; });
}

module.exports = {
  ARMS, DEFAULT_ARMS, VERDICT_PAIRS, DEFAULT_CAP_CONTEXT_TOKENS,
  CALLER_MODES, DEFAULT_CALLER, NETWORK_MODES, IN_WORKTREE_BRIEF_NAME, REPORT_PLACEHOLDER, PROBE_CALLER_DOOR_CODES,
  startDevInstance,
  parseArmsList, validateBriefs, worktreePathFor, planRuns, groupByArm, shouldStop, median,
  summarize, parseArgs, usage, readBriefsFile, renderPlan, cmdPlan, cmdProbe, cmdRun, main,
  renderPilotBrief, briefPlacementPath, placeBriefInWorktree, buildDelegateBody, probeBriefText, readTokenFile,
  openShellSession, closeShellSession, openRunCaller, closeRunCaller, addWorktree, removeWorktree, delegateRun,
  runAcceptance, selectRoute, routeServesAgent, routeListsModel, contextFromStatus, pickDevPort,
  readResults, UsageError, waitForHealth, fetchRouteFeed, sleepMs, pollWorkerStatus, stopRunWorker, devDataDirFor, removeDevDataDir,
  primaryBrainPath, providerRowToPayload, registryRowToPayload, readSeedRows, openReadOnlyDb,
  postJson, seedRouteIntoInstance, waitForDevAdmin, pickFields, enabledFlag, finiteOrNull,
};
