'use strict';

// The durable,
// ONE-PER-BOX "restart when idle" intent.
//
// A single JSON file records the owner's request to restart CTM once it is idle, together with the
// detached helper (tools/fleet-apply.js `--idle-restart`) that is doing the waiting, the deadline the
// owner chose, and the blocker set the helper last saw. Because the file lives OUTSIDE the data dir,
// a restart -- or a crash mid-wait -- does not
// carry it away, and because it is keyed by nothing but its own name there is exactly one per box.
//
// The file is:
//   { v:1, id:"rint_<16 hex>", scope:"ctm"|"all",
//     state:"waiting"|"restarting"|"done"|"expired"|"cancelled"|"failed",
//     requester:{source,label,clientId,owner,owner_via}, created_at, deadline_at, updated_at,
//     helper:{pid,start_token}|null, last_blockers:[{id,label,why,why_text,since}], verdict }
//
// Env is a PARAMETER (`{ env = process.env }`), so this module holds no raw `process.env.CTM_*` read of
// its own (tools/flag-lint.js); the API handler passes the live env in.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('../atomic-write');
const { registryDir } = require('./restart-inhibitors');
const { appendLifecycleLine } = require('./lifecycle-journal');
const { restartLedgerPath } = require('./restart-ledger');
const procInfo = require('@memda/shared/platform/proc-info');
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs');

const FORMAT_VERSION = 1;
/** The two scopes an intent may name: CTM alone, or CTM with its Memda daemon. */
const SCOPES = Object.freeze(['ctm', 'all']);
/** The states an intent file may hold. */
const STATES = Object.freeze(['waiting', 'restarting', 'done', 'expired', 'cancelled', 'failed']);
/** The owner-facing deadline choices — 30 min, 2 h, 8 h, in that order. */
const DEADLINE_CHOICES_MS = Object.freeze([
  30 * 60 * 1000,
  2 * 60 * 60 * 1000,
  8 * 60 * 60 * 1000,
]);
/** The default window when the caller names none — 2 h (the middle choice). */
const DEFAULT_DEADLINE_MS = 2 * 60 * 60 * 1000;
/** No intent may pin the box for longer than 24 h — the same ceiling lib/fleet-idle-restart.js's
 *  `DEFAULTS.idleMaxMs` already holds for the fleet wait, kept a literal so this module stays a leaf. */
const MAX_DEADLINE_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^rint_[0-9a-f]{16}$/;

/** `<dirname(registryDir())>/restart-intent.json` — OUTSIDE the data dir, one per box. */
function intentPath({ env = process.env, dataDir } = {}) {
  const dir = dataDir === undefined ? registryDir({ env }) : registryDir({ env, dataDir });
  // One intent per CTM instance, not per box: registryDir() is per-instance (`…/restart-inhibitors/<hash>`),
  // and a dev instance on the same box must never read, replace or run the primary's intent. The file sits
  // beside that dir, named by the same instance hash.
  return path.join(path.dirname(dir), `restart-intent-${path.basename(dir)}.json`);
}

// The module's own signatures name the file directly (`{ path }`); the handlers name the box (`{ env, dataDir }`).
// Both are accepted: an explicit `path` wins, otherwise the path is derived from the environment. Kept a
// separate helper so no other function has to repeat the choice (or shadow the `path` module).
function fileFor({ path: filePath, env = process.env, dataDir } = {}) {
  return filePath ? String(filePath) : intentPath({ env, dataDir });
}

function newId() {
  return `rint_${crypto.randomBytes(8).toString('hex')}`;
}

function isPending(intent) {
  return !!intent && (intent.state === 'waiting' || intent.state === 'restarting');
}

function isoNow(now) {
  const at = typeof now === 'function' ? now() : now;
  return new Date(Number(at) || Date.now()).toISOString();
}

// A deadline is a POSITIVE number of milliseconds inside (0, 24 h]. Anything else is a caller bug and
// is rejected as a RangeError, never silently clamped.
function assertDeadlineMs(deadlineMs) {
  const value = Number(deadlineMs);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_DEADLINE_MS) {
    throw new RangeError(`deadline_ms must be > 0 and <= ${MAX_DEADLINE_MS}`);
  }
  return Math.round(value);
}

function assertScope(scope) {
  if (!SCOPES.includes(scope)) throw new TypeError(`unknown scope: ${scope}`);
  return scope;
}

// Normalize an incoming requester to the bounded `{source,label,clientId,owner,owner_via}`
// records. `label` is the human-facing identity (the header's user, or the UI's clientId); `clientId`
// is kept separate so a UI restart can still be traced. `owner`/`owner_via` are CARRIED, never
// derived: they are the verdict lib/restart-owner.js#ownerRestartPrincipal returned for the request
// (`owner` boolean, `owner_via` its `via` or `reason`), and this function deliberately never reads
// `label`/`source`/a header to decide ownership — a claimed label is not a credential. An
// unattributed caller never reaches here (the API fence refuses them), but a plain unit test can pass
// one.
function normalizeRequester(requester = {}) {
  const source = requester && requester.source != null ? String(requester.source) : 'unknown';
  const label = requester && (requester.label || requester.user || requester.raw) != null
    ? String(requester.label || requester.user || requester.raw).slice(0, 160)
    : '';
  const clientId = requester && requester.clientId != null ? String(requester.clientId).slice(0, 160) : '';
  const owner = !!(requester && requester.owner === true);
  const ownerVia = requester && requester.owner_via != null ? String(requester.owner_via).slice(0, 80) : '';
  return { source, label, clientId, owner, owner_via: ownerVia };
}

// Validate one blocker row. Unknown fields are dropped; every string is bounded so a
// hostile gate body can never grow the file.
function normalizeBlocker(blocker = {}) {
  return {
    id: blocker && blocker.id != null ? String(blocker.id).slice(0, 160) : '',
    label: blocker && blocker.label != null ? String(blocker.label).slice(0, 160) : '',
    why: blocker && blocker.why != null ? String(blocker.why).slice(0, 80) : '',
    why_text: blocker && blocker.why_text != null ? String(blocker.why_text).slice(0, 240) : '',
    since: blocker && blocker.since != null ? String(blocker.since).slice(0, 40) : null,
  };
}

function normalizeBlockers(blockers) {
  return Array.isArray(blockers) ? blockers.slice(0, 50).map(normalizeBlocker) : [];
}

// The liveness default: a helper is alive iff its pid still names a process with the SAME kernel start
// token. A reused pid is a different
// process lifetime, so its token differs and the helper reads as gone.
function defaultIsAlive(pid, startToken, { platform = process.platform } = {}) {
  const token = procInfo.readProcessStartTimeSync(Number(pid), { platform });
  return token != null && token === startToken;
}

/** Is this intent's helper still running? `false` for any intent with no helper recorded. */
function helperAlive(intent, { isAlive = defaultIsAlive } = {}) {
  const helper = intent && intent.helper;
  if (!helper || !Number.isInteger(Number(helper.pid)) || Number(helper.pid) <= 0) return false;
  const token = helper.start_token == null ? null : String(helper.start_token);
  if (token == null) return false;
  return !!isAlive(Number(helper.pid), token);
}

// Shape one on-disk object, keeping only known fields. Returns null for anything that is not a
// well-formed intent (missing id / unknown state), so a corrupt file reads as "no intent".
function coerceIntent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.v !== FORMAT_VERSION) return null;
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  if (!STATES.includes(raw.state)) return null;
  const helper = raw.helper && typeof raw.helper === 'object' && Number.isInteger(Number(raw.helper.pid)) && Number(raw.helper.pid) > 0
    ? { pid: Number(raw.helper.pid), start_token: raw.helper.start_token == null ? null : String(raw.helper.start_token) }
    : null;
  return {
    v: FORMAT_VERSION,
    id: raw.id,
    scope: SCOPES.includes(raw.scope) ? raw.scope : 'ctm',
    state: raw.state,
    requester: normalizeRequester(raw.requester),
    created_at: raw.created_at != null ? String(raw.created_at) : null,
    deadline_at: raw.deadline_at != null ? String(raw.deadline_at) : null,
    updated_at: raw.updated_at != null ? String(raw.updated_at) : null,
    helper,
    last_blockers: normalizeBlockers(raw.last_blockers),
    verdict: raw.verdict == null ? null : String(raw.verdict).slice(0, 80),
  };
}

/**
 * Read the intent file. Returns the intent object, or `null` when there is none (or the file is
 * unreadable/malformed — a corrupt file must never be mistaken for a live intent).
 *
 * A `waiting` intent whose recorded helper pid is DEAD reads as `state:'failed'`. That is a
 * READ-side overlay only — the read never writes — so two readers always agree, and the next
 * writeIntent (a cancel, a new POST) persists the truth.
 *
 * @param {{path?: string, env?: object, dataDir?: string, isAlive?: Function}} [options]
 * @returns {object|null}
 */
function readIntent({ path: filePath, env = process.env, dataDir, isAlive = defaultIsAlive } = {}) {
  const file = fileFor({ path: filePath, env, dataDir });
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    // HANDLE: an unreadable intent file is "no intent" for the caller, never a throw — the caller
    // (a request handler or the helper) must decide what to do, and a read fault is not a reason to
    // block a restart forever.
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* expected: a partial/corrupt write (the atomic rename means this is rare) reads as no intent */
    return null;
  }
  const intent = coerceIntent(parsed);
  if (!intent) return null;
  if (intent.state === 'waiting' && intent.helper && !helperAlive(intent, { isAlive })) {
    return { ...intent, state: 'failed', verdict: intent.verdict || 'helper_gone' };
  }
  return intent;
}

/**
 * Write the intent atomically (temp file + rename, the repo's atomic-write helper — the same one
 * lib/restart-inhibitors.js uses). The directory is created first so a first-ever intent on a fresh
 * box works. Returns the file path.
 */
function writeIntent(intent, { path: filePath, env = process.env, dataDir } = {}) {
  const shaped = coerceIntent(intent);
  if (!shaped) throw new TypeError('writeIntent: not a valid intent');
  const file = fileFor({ path: filePath, env, dataDir });
  // The directory is created the way lib/restart-inhibitors.js creates its registry dir; the file itself
  // is owner-only through the platform seam's constant (platform-seam-lint pattern 6).
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify(shaped, null, 2)}\n`, { mode: OWNER_FILE_MODE });
  return file;
}

/**
 * POST: create a new intent, or REPLACE a pending one in place (same id, new deadline/scope,
 * requester refreshed). A terminal intent (done/expired/cancelled/failed) is not reused — a fresh
 * request after one finished is a fresh intent with a fresh id.
 *
 * @returns {{intent: object, replaced: boolean}}
 */
function createOrReplace({
  scope = 'ctm',
  deadlineMs = DEFAULT_DEADLINE_MS,
  requester,
  path: filePath,
  env = process.env,
  dataDir,
  now = Date.now,
  isAlive = defaultIsAlive,
} = {}) {
  const wantedScope = assertScope(scope);
  const window = assertDeadlineMs(deadlineMs);
  const existing = readIntent({ path: filePath, env, dataDir, isAlive });
  const at = isoNow(now);
  const replaced = isPending(existing);
  const intent = {
    v: FORMAT_VERSION,
    id: replaced ? existing.id : newId(),
    scope: wantedScope,
    state: 'waiting',
    requester: normalizeRequester(requester),
    created_at: replaced ? existing.created_at : at,
    deadline_at: new Date((typeof now === 'function' ? now() : Number(now) || Date.now()) + window).toISOString(),
    updated_at: at,
    helper: replaced ? existing.helper : null,
    last_blockers: [],
    verdict: replaced ? existing.verdict : null,
  };
  writeIntent(intent, { path: filePath, env, dataDir });
  return { intent, replaced };
}

/**
 * DELETE: cancel a PENDING intent. Returns the cancelled intent, or `null` when there is no
 * intent (`not_found`) or the intent is already terminal (`not_pending`) — the two are distinct to the
 * caller, which owns the HTTP status.
 *
 * `isAlive` is forwarded to the read so a caller (the DELETE handler) can cancel an intent whose helper
 * it just proved live with ITS OWN probe — without it the read's `helper_gone` overlay would turn the
 * pending intent into a terminal `failed` and cancel nothing.
 */
function cancel({ path: filePath, env = process.env, dataDir, now = Date.now, isAlive = defaultIsAlive } = {}) {
  const existing = readIntent({ path: filePath, env, dataDir, isAlive });
  if (!existing) return null;
  if (!isPending(existing)) return null;
  const intent = { ...existing, state: 'cancelled', updated_at: isoNow(now), verdict: 'cancelled' };
  writeIntent(intent, { path: filePath, env, dataDir });
  return intent;
}

/**
 * Append ONE intent ledger row. The row shape is:
 *   { at, method:'intent', stage, intentId, scope, deadline_at, requester, blockers?, verdict? }
 *
 * It is written through the ledger's own low-level appender rather than `appendRestartLedgerEntry`
 * because that function's fixed field list (lib/restart-ledger.js) does not include
 * `intentId`/`scope`/`deadline_at`/`blockers`/`verdict` and would DROP them, and its VALID_METHODS
 * would coerce `'intent'` to `'api'`. The JSONL reader (`readRestartLedgerEntries`) is a plain
 * pass-through, so the rows are visible to the diagnostics surface unchanged. Never throws.
 */
function appendIntentLedger(row = {}, options = {}) {
  const env = options.env || process.env;
  const record = {
    at: row.at || new Date().toISOString(),
    method: 'intent',
    stage: String(row.stage || ''),
    intentId: row.intentId != null ? String(row.intentId).slice(0, 160) : '',
    scope: SCOPES.includes(row.scope) ? row.scope : 'ctm',
    deadline_at: row.deadline_at != null ? String(row.deadline_at).slice(0, 40) : null,
    requester: normalizeRequester(row.requester),
  };
  if (row.blockers) record.blockers = normalizeBlockers(row.blockers);
  if (row.verdict != null) record.verdict = String(row.verdict).slice(0, 80);
  const filePath = options.filePath || restartLedgerPath(env);
  const wrote = appendLifecycleLine(filePath, record, options.fsModule ? { fsModule: options.fsModule } : undefined);
  try {
    (options.logger || console).log(
      `[restart-ledger] method=intent stage=${record.stage} intent=${record.intentId} scope=${record.scope} verdict=${record.verdict || ''}`
    );
  } catch { /* expected: logging is best-effort, must never affect the caller */ }
  return wrote;
}

module.exports = {
  FORMAT_VERSION,
  SCOPES,
  STATES,
  DEADLINE_CHOICES_MS,
  DEFAULT_DEADLINE_MS,
  MAX_DEADLINE_MS,
  intentPath,
  helperAlive,
  isPending,
  readIntent,
  writeIntent,
  createOrReplace,
  cancel,
  appendIntentLedger,
};
