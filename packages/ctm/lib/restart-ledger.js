'use strict';

// Attributable restarts.
//
// Evidence: six primary boots, four of them SIGKILLs with no
// log line at all -- nobody could say who/why. This module gives every
// restart of the primary an append-only, best-effort ledger entry BEFORE the
// restart acts: {at, method, requester, reason, force, guardVerdict, build}.
//
// Path resolution mirrors lib/park-journal.js / lib/ctm-boot-lifecycle.js:
// CTM_RESTART_LEDGER_PATH is the test/dev escape hatch (never write into the
// user's REAL ~/.memda/logs from a test that forgot to override); otherwise
// the ledger lives under the instance's own resolved data dir (never a
// hard-coded ~/.memda path independent of CTM_DATA_DIR/MEMDA_DATA_DIR).
//
// Storage is JSONL (append-only, rotated by lib/lifecycle-journal.js's
// shared appender) at <dataDir>/../logs/restart-ledger.jsonl -- i.e. the same
// "logs" sibling directory ctm.log and the lifecycle journals already use.
// Each entry is ALSO emitted as a single console line (`[restart-ledger] ...`)
// so it lands in ctm.log itself, satisfying the "also a line in
// ctm.log" requirement without a second file write.

const os = require('os');
const path = require('path');
const crypto = require('node:crypto');
// The boot-identity file and the cgroup probe are read/written OFF the main thread. This module
// is loaded by the CTM server (server/parts/60-run-boot.js) whose boot path bin/main-thread-lint.js
// scans for sync fs -- the async form is the one that keeps a boot from blocking the event loop.
const fsp = require('node:fs').promises;
const { appendLifecycleLine, readLastLifecycleLine } = require('./lifecycle-journal');
const { getDataDir } = require('./data-dir');

// 'self-watchdog' is an
// UNATTENDED in-process restart -- S.restartCtmInProcess() called by the watchdog itself, never an
// HTTP request. It rides this same ledger so one reader (GET /api/diagnostics/restarts) attributes
// every restart, whatever started it.
const VALID_METHODS = new Set(['api', 'script-api', 'script-kickstart', 'launchd-respawn', 'self-watchdog']);
const VALID_STAGES = new Set([
  'requested', 'quiesced', 'old_process_exiting', 'new_process_started',
  'ready', 'failed', 'rollback_started', 'rollback_ready',
  // A DB-owner worker
  // that didn't ack `close` in time -- evidence for the overrun, not tied to
  // any one restartId (the plain `shutdown` path has none).
  'db_close_timed_out',
  // The new process finished its restore loop;
  // carries the adoption rollup so the ledger says what happened to sessions.
  'restore_complete',
  // The detached
  // recovery script SIGKILLed the old primary -- the process declared it was exiting and lived
  // (wedged inside process.exit's worker join). Appended by the SHELL (one printf >>), not
  // by this process: {at, method:'api', restartId, stage, oldPid, exitCause:'force-killed', graceSec}.
  'old_process_force_killed',
  // The post-restart health
  // window. One `opened` row per boot, one closing row (`blessed`|`boot_failed`|`superseded`) per
  // window; written by lib/restart-health-window.js through appendHealthWindowRow below (it carries
  // window fields this file's fixed field list lacks, and no restartId on a launchd respawn).
  'health_window',
  // Declared work (a restart
  // inhibitor hold) whose HOLDER DIED while CTM was down -- a restart or a reboot interrupted it.
  // One row per interrupted id, written at boot by lib/restart-inhibitor-announce.js through
  // appendInhibitorInterruptedRow below; it carries holder/cause fields this file's fixed field
  // list lacks, and it is not tied to any one restartId (a reboot has none).
  'inhibitor_interrupted',
  // The respawn-LOOP notice. The health window prints ONE
  // `[restart-health] EXTERNAL-KILL LOOP ...` line per window and records it here, so the NEXT boot
  // (a fresh process, with no shared memory) can suppress a second line inside the same window. Written
  // by lib/restart-health-window.js through appendRestartHealthLoopRow below; the row carries
  // `count`/`windowMs`, which this file's fixed field list lacks.
  'restart_health_loop',
]);

function boundedId(value, fallback = '') {
  const id = String(value || fallback).trim();
  return id && id.length <= 160 && /^[A-Za-z0-9._:-]+$/.test(id) ? id : '';
}

// The closed set of requester actions.
// Anything else -- a caller-supplied garbage token, an absent field, an older client -- normalizes to
// `unknown`, so the ledger can never carry an out-of-band action string.
const RESTART_ACTIONS = new Set([
  'restart-all', 'restart-ctm', 'restart-memda', 'force-after-blockers',
  'script', 'script-kickstart', 'fleet-idle', 'self-watchdog', 'remote-exec', 'unknown',
]);

/** Map any caller-supplied action token onto the closed set (`unknown` for anything else). */
function normalizeRestartAction(value) {
  const action = String(value == null ? '' : value).trim();
  return RESTART_ACTIONS.has(action) ? action : 'unknown';
}

// The first 200 characters of the caller's parent process command line. Bounded here so a
// hostile parent command cannot grow the JSONL file.
function boundedParentCommand(value) {
  return value == null ? '' : String(value).slice(0, 200);
}

// The attribution a restart query carries (`?action=<closed set>&chain=<id>`). The two rows of
// one Restart All share `chain`, and every requested row names its `action` -- so this is the ONE
// query-to-attribution reader both HTTP doors and their tests use.
function restartAttributionFromQuery(searchParams) {
  const get = (name) => (searchParams && typeof searchParams.get === 'function' ? searchParams.get(name) : null);
  return {
    clientId: String(get('clientId') || '').trim(),
    sessionId: String(get('sessionId') || '').trim(),
    action: normalizeRestartAction(get('action')),
    chainId: boundedId(get('chain')),
  };
}

// The ledger is diagnostics plumbing, not a general-purpose payload store --
// bound every caller-supplied stage detail (request/trace/quiesce/readiness/
// rollback/error) so one oversized or hostile object can never grow the
// JSONL file unbounded: strings capped at 160 chars, arrays/objects capped
// at 10 entries, recursion capped at depth 4.
function boundedRecordDetail(value, depth = 0) {
  if (depth > 4) return null;
  if (typeof value === 'string') return value.slice(0, 160);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 10).map((item) => boundedRecordDetail(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 10)) out[key] = boundedRecordDetail(item, depth + 1);
    return out;
  }
  return null;
}

function restartLedgerPath(env = process.env) {
  const override = String(env.CTM_RESTART_LEDGER_PATH || '').trim();
  if (override) return override;
  const home = String(env.HOME || os.homedir());
  // Primary vs. dev/test instance: same signal as ctm-boot-lifecycle.js --
  // whatever the effective data dir resolves to. A dev instance (its own
  // CTM_DATA_DIR/MEMDA_DATA_DIR) writes its OWN ledger, never the primary's.
  const dataDir = getDataDir();
  const primaryDataDir = path.resolve(home, '.memda', 'data');
  if (dataDir === primaryDataDir) {
    return path.join(home, '.memda', 'logs', 'restart-ledger.jsonl');
  }
  return path.join(dataDir, 'logs', 'restart-ledger.jsonl');
}

function cleanShutdownMarkerPath(env = process.env) {
  const override = String(env.CTM_CLEAN_SHUTDOWN_MARKER_PATH || '').trim();
  if (override) return override;
  return path.join(getDataDir(), 'clean-shutdown.marker');
}

// Best-effort requester identity. Prefers the explicit `X-CTM-Restart-Requester`
// header restart-ctm.sh sets (`$USER pid=$$ tty=$(tty) session=${CTM_SESSION_ID:-}`);
// falls back to the UI restart button's clientId/sessionId fields (from the request
// body/query, since a browser cannot set a custom identity header on a POST from a
// plain fetch without a CORS preflight complication); falls back to "api-unknown"
// when neither is present so a caller with no attribution is still visible AS
// unattributed, never silently defaulted to something that looks like real data.
function requesterFromRequest(req, extra = {}) {
  // The peer identity (remoteAddress/userAgent) is recorded on EVERY
  // path -- including a valid header/UI identity -- so a compromised or
  // spoofed requester string is still traceable to a socket.
  const remoteAddress = String(req?.socket?.remoteAddress || '');
  // userAgent is peer-controlled and gets written unbounded
  // to the JSONL ledger + ctm.log otherwise.
  const userAgent = String(req?.headers?.['user-agent'] || '').slice(0, 200);
  // The attribution rides EVERY path when the caller supplies one. It is
  // added ONLY when present (an older caller or a bare header probe must keep
  // its exact historical requester shape -- restart-ledger.test.js asserts it).
  const attribution = {};
  if (extra.action !== undefined && extra.action !== null && extra.action !== '') attribution.action = normalizeRestartAction(extra.action);
  if (extra.chainId) attribution.chainId = boundedId(extra.chainId);
  if (extra.parentCommand) attribution.parentCommand = boundedParentCommand(extra.parentCommand);
  const headerValue = String(req?.headers?.['x-ctm-restart-requester'] || '').trim();
  if (headerValue) {
    const parsed = { raw: headerValue, ...attribution };
    const userMatch = /^(\S+)/.exec(headerValue);
    if (userMatch) parsed.user = userMatch[1];
    const pidMatch = /pid=(\d+)/.exec(headerValue);
    if (pidMatch) parsed.pid = Number(pidMatch[1]);
    const ttyMatch = /tty=(\S+)/.exec(headerValue);
    if (ttyMatch) parsed.tty = ttyMatch[1];
    const sessionMatch = /session=(\S*)/.exec(headerValue);
    if (sessionMatch && sessionMatch[1]) parsed.sessionId = sessionMatch[1];
    // The script's own `action=<closed set>` token rides the SAME header the identity does
    // (`bin/restart-ctm.sh` appends `action=script`), so the server-side row is attributed the way the
    // script's own ledger row already is, WITHOUT adding a query param (the bare-URL test forbids that).
    // Validated against the closed set, so a hostile header can only ever normalize to `unknown`.
    const actionMatch = /\baction=(\S+)/.exec(headerValue);
    if (actionMatch) parsed.action = normalizeRestartAction(actionMatch[1]);
    return { ...parsed, remoteAddress, userAgent };
  }
  const clientId = String(extra.clientId || '').trim();
  const sessionId = String(extra.sessionId || '').trim();
  if (clientId || sessionId) {
    const parsed = { source: 'ui', ...attribution };
    if (clientId) parsed.clientId = clientId;
    if (sessionId) parsed.sessionId = sessionId;
    return { ...parsed, remoteAddress, userAgent };
  }
  return { source: 'unknown', ...attribution, remoteAddress, userAgent };
}

// The query-to-requester reader the HTTP doors (and their tests) share. Reads `action`/`chain`
// off the restart URL, validates the action against the closed set, and hands both to
// requesterFromRequest. The restart-ledger tests unit-test THIS function directly.
function requesterForRestartQuery(req, searchParams) {
  return requesterFromRequest(req, restartAttributionFromQuery(searchParams));
}

// A primary restart must name its requester or it does not happen.
// Returns { ok:true, requester } when the request is attributable (the
// X-CTM-Restart-Requester header restart-ctm.sh sends, or a UI clientId/
// sessionId); otherwise { ok:false, status:409, error, requester:{source:
// 'rejected', remoteAddress, userAgent} } so the caller can both refuse the
// restart and ledger exactly who tried it unattributed.
function requireRestartRequester(req, extra = {}) {
  const requester = requesterFromRequest(req, extra);
  if (requester.source === 'unknown') {
    // The refusal row keeps its rejected shape, but still carries the action/chain the query
    // named (when it named one) -- an unattributable restart-all is worth recording as such. The
    // attribution is added only when present, so an older caller's rejected row is byte-identical.
    const rejected = { source: 'rejected', remoteAddress: requester.remoteAddress, userAgent: requester.userAgent };
    if (requester.action) rejected.action = requester.action;
    if (requester.chainId) rejected.chainId = requester.chainId;
    return { ok: false, status: 409, error: 'restart_requester_required', requester: rejected };
  }
  return { ok: true, requester };
}

// The single call site both restart handlers (apiRestartCtm in
// server.js, apiRestartMemda in lib/api/worktrees.js) use to enforce
// requireRestartRequester before doing ANY guard/quiesce work. On rejection
// it ledgers the refusal and writes the 409 itself (so neither handler
// duplicates that JSON shape) and returns true -- the caller must stop. On
// acceptance it invokes `onAccept(requester)` (each handler's own ledger
// entry / existing ledgerRestartAttempt call) and returns false.
function guardApiRestart(req, res, reqUrl, { build = null, onAccept, ledgerOptions } = {}) {
  const check = requireRestartRequester(req, restartAttributionFromQuery(reqUrl.searchParams));
  if (!check.ok) {
    appendRestartLedgerEntry({
      method: 'api',
      requester: check.requester,
      reason: 'restart_requester_required',
      force: false,
      guardVerdict: { blocked: false, blockers: [] },
      build,
    }, ledgerOptions);
    res.writeHead(check.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: false, // shape parity with the guard's own 409 body
      error: check.error,
      hint: 'send X-CTM-Restart-Requester (bin/restart-ctm.sh does) or use the UI',
    }));
    return true;
  }
  if (onAccept) onAccept(check.requester);
  return false;
}

// Appends one restart-ledger entry. NEVER throws -- ledgering is diagnostics
// plumbing and must not be able to block or fail a restart it is trying to
// make attributable. Returns true on a successful JSONL append.
function appendRestartLedgerEntry(entry, options = {}) {
  const env = options.env || process.env;
  const method = VALID_METHODS.has(entry?.method) ? entry.method : 'api';
  // A requester that names an action is normalized onto the closed set at the ONE write boundary,
  // so no producer -- a shell payload, a future caller -- can put an out-of-band token in the ledger.
  // An ABSENT action is left absent, so an older caller's requester shape is byte-identical.
  const rawRequester = entry?.requester || { source: 'unknown' };
  const requester = rawRequester && typeof rawRequester === 'object' && rawRequester.action !== undefined && rawRequester.action !== null
    ? { ...rawRequester, action: normalizeRestartAction(rawRequester.action) }
    : rawRequester;
  const record = {
    at: entry?.at || new Date().toISOString(),
    method,
    requester,
    reason: String(entry?.reason || ''),
    force: !!entry?.force,
    guardVerdict: entry?.guardVerdict || { blocked: false, blockers: [] },
    build: entry?.build || null,
  };
  if (entry?.restartId) record.restartId = boundedId(entry.restartId);
  if (entry?.stage) record.stage = VALID_STAGES.has(entry.stage) ? entry.stage : 'failed';
  if (entry?.request) record.request = boundedRecordDetail(entry.request);
  if (entry?.trace) record.trace = boundedRecordDetail(entry.trace);
  if (Number.isSafeInteger(Number(entry?.oldPid))) record.oldPid = Number(entry.oldPid);
  if (Number.isSafeInteger(Number(entry?.newPid))) record.newPid = Number(entry.newPid);
  if (entry?.exitCause) record.exitCause = String(entry.exitCause).slice(0, 160);
  if (entry?.quiesce) record.quiesce = boundedRecordDetail(entry.quiesce);
  if (entry?.readiness) record.readiness = boundedRecordDetail(entry.readiness);
  if (entry?.rollback) record.rollback = boundedRecordDetail(entry.rollback);
  if (entry?.error) record.error = boundedRecordDetail(entry.error);
  if (entry?.adoption) record.adoption = boundedRecordDetail(entry.adoption);
  // Top-level `survival`, deliberately
  // NOT nested inside `adoption`. `adoption` already fills the 10-key window `boundedRecordDetail`
  // (lib/restart-ledger.js:57-68) keeps, so a key appended there would be silently dropped. This row
  // object is NOT passed through `boundedRecordDetail` -- it is built by explicit field assignment
  // below -- so a top-level key is never subject to that 10-key cap. `survival` is already self-bounded
  // by survivalOutcome (lost[] capped at 50, ids/why sliced), so it is written as-is.
  if (entry?.survival) record.survival = entry.survival;
  // Validated-boot observability: the on-disk HEAD a restart was requested at, and its read-only
  // verdict (`{verdict, validated}`) -- see lib/validated-boot.js. Top-level keys built by explicit
  // assignment (like `survival` above), so they are not subject to `boundedRecordDetail`'s 10-key
  // window; `validatedBoot` is itself passed through it (2 keys).
  if (entry?.headSha) record.headSha = String(entry.headSha).slice(0, 64);
  if (entry?.validatedBoot) record.validatedBoot = boundedRecordDetail(entry.validatedBoot);
  // An OWNER restart's
  // licence, written top-level (like `survival`/`headSha` above) so it is never subjected to the
  // `request` object's 10-key `boundedRecordDetail` window. Self-bounded (`{via, sessions[], inhibitors[],
  // backup}`), and passed through `boundedRecordDetail` anyway so one oversized list can never grow the
  // JSONL. Absent for every non-owner attempt => today's row shape exactly.
  if (entry?.ownerOverride) record.ownerOverride = boundedRecordDetail(entry.ownerOverride);
  const filePath = options.filePath || restartLedgerPath(env);
  const wrote = appendLifecycleLine(filePath, record, options.fsModule ? { fsModule: options.fsModule } : undefined);
  try {
    const blockedNote = record.guardVerdict.blocked ? ' blocked=true' : '';
    (options.logger || console).log(
      `[restart-ledger] method=${record.method} requester=${JSON.stringify(record.requester)} reason=${JSON.stringify(record.reason)} force=${record.force}${blockedNote} build=${record.build || 'unknown'}${record.validatedBoot ? ` validated=${record.validatedBoot.verdict}` : ''}`
    );
  } catch { /* expected: logging is best-effort, must never affect the caller */ }
  return wrote;
}

// The health-window rows. Its
// OWN appender, not appendRestartLedgerEntry: a health-window row has no restartId at all on the
// launchd-respawn path (appendRestartReceiptStage would throw without one) and carries window fields
// (`windowId`/`outcome`/`windowMs`/`openedAt`/`pid`) that appendRestartLedgerEntry's fixed field list
// does not include. Bounded exactly like every other row -- ids through `boundedId`, every string
// sliced, the record built by explicit field assignment -- so one oversized value can never grow the
// JSONL file. Never throws.
// The open-window outcome is spelled `opened`, not the bare word `open`: the platform-seam ratchet
// (tools/platform-seam-lint.js pattern 16, "Desktop program") counts any quoted `open` line -- it
// deliberately does not mask strings -- and its ctm ceiling only moves down, so this domain token
// must not collide with the macOS `open` binary's name.
const HEALTH_WINDOW_OUTCOMES = new Set(['opened', 'blessed', 'boot_failed', 'superseded']);

function appendHealthWindowRow(row = {}, options = {}) {
  const env = options.env || process.env;
  const record = {
    at: row.at || new Date().toISOString(),
    stage: 'health_window',
    windowId: boundedId(row.windowId) || boundedId(`healthwin-${crypto.randomUUID()}`),
    outcome: HEALTH_WINDOW_OUTCOMES.has(row.outcome) ? row.outcome : 'opened',
    build: row.build ? String(row.build).slice(0, 64) : null,
  };
  if (Number.isSafeInteger(Number(row.pid)) && Number(row.pid) > 0) record.pid = Number(row.pid);
  if (Number.isSafeInteger(Number(row.windowMs)) && Number(row.windowMs) > 0) record.windowMs = Number(row.windowMs);
  if (row.openedAt) record.openedAt = String(row.openedAt).slice(0, 40);
  if (row.reason) record.reason = String(row.reason).slice(0, 160);
  if (row.restartId) record.restartId = boundedId(row.restartId);
  if (row.alerted === true) record.alerted = true;
  const filePath = options.filePath || restartLedgerPath(env);
  const wrote = appendLifecycleLine(filePath, record, options.fsModule ? { fsModule: options.fsModule } : undefined);
  try {
    (options.logger || console).log(`[restart-health] window=${record.windowId} outcome=${record.outcome} build=${record.build || 'unknown'}${record.reason ? ` reason=${record.reason}` : ''}${record.alerted ? ' alerted=true' : ''}`);
  } catch { /* expected: logging is best-effort, must never affect the caller */ }
  return wrote;
}

// The respawn-loop notice row. Its OWN appender (like appendHealthWindowRow above): the row carries
// `count`/`windowMs`, which appendRestartLedgerEntry's fixed field list lacks, and it is not a window
// OUTCOME (it must never be read back as one by newestUnclosedWindow/readHealthWindowOutcome, which
// filter on `stage:'health_window'`). Bounded field by field and never throws -- the health window
// writes it on the BOOT path, where a failed diagnostics append must never delay or fail a boot.
function appendRestartHealthLoopRow(row = {}, options = {}) {
  const env = options.env || process.env;
  const count = Number(row.count);
  const windowMs = Number(row.windowMs);
  const record = {
    at: row.at || new Date().toISOString(),
    stage: 'restart_health_loop',
    count: Number.isSafeInteger(count) && count > 0 ? count : 0,
    windowMs: Number.isSafeInteger(windowMs) && windowMs > 0 ? windowMs : 0,
    build: row.build ? String(row.build).slice(0, 64) : null,
  };
  const filePath = options.filePath || restartLedgerPath(env);
  return appendLifecycleLine(filePath, record, options.fsModule ? { fsModule: options.fsModule } : undefined);
}

// The declared-work-interrupted rows.
// Its OWN appender, exactly as `appendHealthWindowRow` above is: the row carries `id`/`holder`/`cause`
// that appendRestartLedgerEntry's fixed field list does not include, and a reboot has no restartId, so
// it cannot ride the receipt machinery. Bounded like every other row -- the id through `boundedId`,
// every string sliced, the holder rebuilt by explicit field assignment -- so one oversized or hostile
// value can never grow the JSONL file. Never throws: this runs on the BOOT path, and a failure to
// ledger an interruption must never be able to delay or fail a boot.
const INHIBITOR_INTERRUPT_CAUSES = new Set(['reboot', 'holder_exit']);

/** The holder of a hold, bounded field by field, or null when there is nothing to record. */
function boundedInhibitorHolder(holder) {
  if (!holder || typeof holder !== 'object') return null;
  const pid = Number(holder.pid);
  return {
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    start_token: holder.start_token == null ? null : String(holder.start_token).slice(0, 64),
    host: holder.host == null ? null : String(holder.host).slice(0, 120),
    cmd: holder.cmd == null ? '' : String(holder.cmd).slice(0, 240),
  };
}

function appendInhibitorInterruptedRow(row = {}, options = {}) {
  const env = options.env || process.env;
  const record = {
    at: row.at || new Date().toISOString(),
    stage: 'inhibitor_interrupted',
    id: boundedId(row.id),
    reason: String(row.reason == null ? '' : row.reason).slice(0, 200),
    holder: boundedInhibitorHolder(row.holder),
    cause: INHIBITOR_INTERRUPT_CAUSES.has(row.cause) ? row.cause : 'holder_exit',
  };
  const filePath = options.filePath || restartLedgerPath(env);
  const wrote = appendLifecycleLine(filePath, record, options.fsModule ? { fsModule: options.fsModule } : undefined);
  try {
    (options.logger || console).log(`[restart-ledger] stage=${record.stage} id=${record.id} cause=${record.cause} holder=${record.holder ? record.holder.pid : 'unknown'} reason=${JSON.stringify(record.reason)}`);
  } catch { /* expected: logging is best-effort, must never affect the caller */ }
  return wrote;
}

// The boot identity this boot pins so
// the NEXT boot can compare its activation (INVOCATION_ID / launchd pid) and exit. One small JSON
// file beside the ledger, best-effort in both directions -- a missing/unreadable identity file just
// reads as "no previous boot" and must never block or fail a boot.
function restartBootIdentityPath(env = process.env) {
  const override = String(env.CTM_RESTART_BOOT_IDENTITY_PATH || '').trim();
  if (override) return override;
  return path.join(path.dirname(restartLedgerPath(env)), 'restart-boot-identity.json');
}

async function readBootIdentity(options = {}) {
  const fsPromises = (options.fsModule && options.fsModule.promises) || fsp;
  try {
    const parsed = JSON.parse(await fsPromises.readFile(options.bootIdentityPath || restartBootIdentityPath(options.env || process.env), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; /* expected: absent/first boot/unreadable identity file */ }
}

async function writeBootIdentity(identity = {}, options = {}) {
  const fsPromises = (options.fsModule && options.fsModule.promises) || fsp;
  const filePath = options.bootIdentityPath || restartBootIdentityPath(options.env || process.env);
  try {
    await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
    await fsPromises.writeFile(filePath, JSON.stringify({
      invocationId: String(identity.invocationId || ''),
      pid: Number.isSafeInteger(Number(identity.pid)) ? Number(identity.pid) : null,
      at: String(identity.at || new Date().toISOString()),
    }));
    return true;
  } catch { return false; /* expected: identity persistence is best-effort */ }
}

// The honest label for a death CTM did not cause: no clean-shutdown marker AND the manager's own
// report says the previous run was SIGKILLed (9). Kept beside the reason string the boot writes so
// the loop detector in lib/restart-health-window.js matches on ONE owned constant, never a copy.
const EXTERNAL_SIGKILL_REASON = 'external SIGKILL (no clean-shutdown marker)';
// A no-marker boot keeps this reason byte-for-byte unless the manager names SIGKILL.
const UNCLEAN_BOOT_REASON = 'no clean-shutdown marker found at boot (signal or kill)';

// True when the manager's own read-only report names SIGKILL (9). macOS launchctl prints the raw wait
// status on `last exit code` (`137` = 128+SIGKILL, or the negative-signal form `-9`); Linux systemd
// reports `ExecMainStatus=137`. A manager that names anything else (or nothing) is NOT a kill, so the
// caller keeps the old reason. Never throws.
function managerReportedSigkill(manager) {
  if (!manager || typeof manager !== 'object') return false;
  const lastExit = Number(manager.lastExitCode);
  if (Number.isSafeInteger(lastExit) && (lastExit === 137 || lastExit === -9)) return true;
  const execMain = Number(manager.execMainStatus);
  if (Number.isSafeInteger(execMain) && execMain === 137) return true;
  return typeof manager.signal === 'string' && manager.signal.toUpperCase() === 'SIGKILL';
}

// The manager's own report of the PREVIOUS run's exit, normalized to a closed verdict. Linux comes
// from `systemctl show -p ExecMainStatus` (128+signal for a killed process: 143=SIGTERM, 137=SIGKILL);
// macOS from launchctl's `last exit code` (negative = signal: -15=SIGTERM).
function classifyPrevExit(manager) {
  if (!manager || typeof manager !== 'object') return 'unknown';
  if (Number.isSafeInteger(Number(manager.lastExitCode))) {
    const code = Number(manager.lastExitCode);
    if (code === -15) return 'sigterm';
    if (code < 0) return 'other-signal';
    return code > 0 ? 'nonzero' : 'zero';
  }
  if (Number.isSafeInteger(Number(manager.execMainStatus))) {
    const status = Number(manager.execMainStatus);
    if (status === 143) return 'sigterm';
    if (status >= 128) return 'other-signal';
    return status > 0 ? 'nonzero' : 'zero';
  }
  const result = String(manager.result || '').toLowerCase();
  if (result === 'success' || result === '') return 'unknown';
  if (['watchdog', 'oom-kill', 'timeout', 'core-dump', 'signal', 'exit-code', 'start-limit-hit', 'resources'].includes(result)) return 'crash';
  return 'unknown';
}

const BOOT_CAUSE_KINDS = new Set(['planned', 'manager_restart', 'crash', 'first_start', 'unknown']);

/**
 * Pure boot attribution. `marker` is the clean-shutdown marker (the OLD process's own record),
 * `prevBoot` the previous boot's persisted identity, `manager` the platform's read-only facts. Returns
 * `{kind, restartId?, requester?, manager}` -- never throws.
 */
function classifyBootCause({ marker = null, prevBoot = null, manager = null } = {}) {
  const mgr = manager && typeof manager === 'object' ? manager : null;
  if (marker && typeof marker === 'object') {
    return {
      kind: 'planned',
      restartId: boundedId(marker.restartId) || null,
      requester: (marker.request && marker.request.requester) || null,
      manager: mgr,
    };
  }
  if (!prevBoot || typeof prevBoot !== 'object') return { kind: 'first_start', manager: mgr };
  // Same activation (same INVOCATION_ID, or the same launchd pid) => nothing restarted the process.
  const prevKey = String(prevBoot.invocationId || '') || String(prevBoot.pid || '');
  const nowKey = String((mgr && mgr.invocationId) || '') || String((mgr && mgr.pid) || '');
  if (prevKey && nowKey && prevKey === nowKey) return { kind: 'unknown', manager: mgr };
  const exit = classifyPrevExit(mgr);
  if (exit === 'sigterm') return { kind: 'manager_restart', manager: mgr };
  if (exit === 'other-signal' || exit === 'nonzero') return { kind: 'crash', manager: mgr };
  return { kind: 'unknown', manager: mgr };
}

/** Run `execFn(file, args, {timeoutMs})` best-effort: resolve to its result, or null on error/timeout. */
function execBounded(execFn, file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const timer = setTimeout(() => finish(null), Math.max(1, timeoutMs));
    Promise.resolve()
      .then(() => execFn(file, args, { timeoutMs }))
      .then((result) => { clearTimeout(timer); finish(result); }, () => { clearTimeout(timer); finish(null); });
  });
}

function defaultExecFile(file, args, { timeoutMs } = {}) {
  // The reviewed, brokered launcher (lib/process-launch.js) is the ONE seam that keeps a native
  // fork() off CTM's main thread. Required lazily so bin/restart-ledger-append.js -- the tiny CLI the
  // shell spawns on every restart, which never reads manager facts -- does not pull the broker
  // machinery into its closure. Aliased to `launchThroughBroker` (the repo's convention) so it reads
  // as the brokered launch it is, never a bare native `execFile(`.
  // eslint-disable-next-line global-require -- only the boot path needs the launcher
  const { execFile: launchThroughBroker } = require('./process-launch');
  return new Promise((resolve) => {
    launchThroughBroker(file, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (Number.isInteger(error.code) ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * The platform's own facts about the unit that just started, each read best-effort with a 2 s
 * timeout through the injectable `exec`. NEVER throws and NEVER rejects; on any failure it returns
 * `{platform}` alone. Linux: `systemctl --user show <unit> -p INVOCATION_ID -p NRestarts -p Result
 * -p ExecMainStatus`, the unit parsed from `/proc/self/cgroup`. macOS: the last exit code from
 * `launchctl print gui/<uid>/com.memda.server`.
 */
async function readManagerFacts({ platform = process.platform, env = process.env, exec = defaultExecFile, timeoutMs = 2000, cgroupPath = '/proc/self/cgroup', label = 'com.memda.server' } = {}) {
  const facts = { platform: platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux' };
  try {
    if (platform === 'darwin' || platform === 'win32') {
      if (platform !== 'darwin') return facts;
      const out = await execBounded(exec, 'launchctl', ['print', `gui/${process.getuid()}/${label}`], timeoutMs);
      if (!out || out.code !== 0) return facts;
      facts.label = label;
      const text = String(out.stdout || '');
      const pidMatch = /(?:^|\s)pid\s*=\s*(\d+)/.exec(text);
      if (pidMatch) facts.pid = Number(pidMatch[1]);
      const exitMatch = /last exit code\s*=\s*(-?\d+)/.exec(text);
      if (exitMatch) facts.lastExitCode = Number(exitMatch[1]);
      return facts;
    }
    // Linux: an explicit unit wins — the same CTM_SYSTEMD_UNIT the restart path honours — so a
    // host whose cgroup is a `.scope` (systemd-run --scope, a CI runner) can still attribute its
    // manager. Unset, the unit name is whatever cgroup this process was started under.
    let unit = String(env.CTM_SYSTEMD_UNIT || '').trim();
    if (!unit) {
      try {
        const cgroup = await fsp.readFile(cgroupPath, 'utf8');
        const unitMatch = /\/([^/\n]*\.service)\s*$/m.exec(cgroup);
        if (unitMatch) unit = unitMatch[1];
      } catch { /* expected: no /proc/self/cgroup -- facts stay {platform} */ }
    }
    if (!unit) return facts;
    facts.unit = unit;
    const out = await execBounded(exec, 'systemctl', ['--user', 'show', unit, '-p', 'INVOCATION_ID', '-p', 'NRestarts', '-p', 'Result', '-p', 'ExecMainStatus'], timeoutMs);
    if (!out || out.code !== 0) return facts;
    const props = {};
    for (const line of String(out.stdout || '').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1);
    }
    if (props.INVOCATION_ID) facts.invocationId = String(props.INVOCATION_ID).slice(0, 64);
    if (Number.isSafeInteger(Number(props.NRestarts))) facts.nRestarts = Number(props.NRestarts);
    if (props.Result) facts.result = String(props.Result).slice(0, 40);
    if (Number.isSafeInteger(Number(props.ExecMainStatus))) facts.execMainStatus = Number(props.ExecMainStatus);
    return facts;
  } catch { return facts; /* expected: manager facts are best-effort, never throw */ }
}

/**
 * Exactly ONE boot row per boot. Its OWN appender (like appendHealthWindowRow above): the row
 * carries `startedBecause`/`pid`, which appendRestartLedgerEntry's fixed field list lacks, and
 * `boundedRecordDetail`'s 10-key window would drop. Bounded field by field, never throws.
 */
function appendBootRow(row = {}, options = {}) {
  const env = options.env || process.env;
  const startedBecause = row.startedBecause && typeof row.startedBecause === 'object' ? row.startedBecause : {};
  const record = {
    at: row.at || new Date().toISOString(),
    method: 'boot',
    stage: 'boot',
    build: row.build ? String(row.build).slice(0, 64) : null,
    startedBecause: {
      kind: BOOT_CAUSE_KINDS.has(startedBecause.kind) ? startedBecause.kind : 'unknown',
      ...(boundedId(startedBecause.restartId) ? { restartId: boundedId(startedBecause.restartId) } : {}),
      ...(startedBecause.requester && typeof startedBecause.requester === 'object' ? { requester: boundedRecordDetail(startedBecause.requester) } : {}),
      manager: startedBecause.manager && typeof startedBecause.manager === 'object' ? boundedRecordDetail(startedBecause.manager) : null,
      ...(startedBecause.blockedBy && typeof startedBecause.blockedBy === 'object' ? { blockedBy: boundedRecordDetail(startedBecause.blockedBy) } : {}),
    },
  };
  if (Number.isSafeInteger(Number(row.pid)) && Number(row.pid) > 0) record.pid = Number(row.pid);
  const filePath = options.filePath || restartLedgerPath(env);
  const wrote = appendLifecycleLine(filePath, record, options.fsModule ? { fsModule: options.fsModule } : undefined);
  try {
    (options.logger || console).log(`[restart-ledger] stage=boot kind=${record.startedBecause.kind} build=${record.build || 'unknown'} pid=${record.pid || 'unknown'}`);
  } catch { /* expected: logging is best-effort, must never affect the caller */ }
  return wrote;
}

function beginRestartReceipt(input = {}, options = {}) {
  const restartId = boundedId(input.restartId)
    || `restart-${crypto.randomUUID()}`;
  const request = {
    requestId: boundedId(input.requestId) || restartId,
    requester: input.requester || { source: 'unknown' },
    reason: String(input.reason || '').slice(0, 200),
    force: input.force === true,
    build: input.build || null,
    trace: input.trace || null,
    // Validated-boot observability: the on-disk HEAD at request time and its read-only verdict
    // (`{verdict, validated}`). Carried on the `request` object so the clean-shutdown marker (which
    // stores `request`) hands the SAME verdict to the next boot's line, AND written top-level on the
    // `requested` row by appendRestartLedgerEntry below. Placed before the `input.request` merge so
    // the 10-key `boundedRecordDetail` window keeps both fields.
    headSha: input.headSha ? String(input.headSha).slice(0, 64) : null,
    validatedBoot: input.validatedBoot || null,
    // An in-process caller may attach
    // its own bounded detail to the SAME `request` field the HTTP path fills above. The watchdog's is
    // `{ verdict, evidenceId }` -- what it was reacting to -- so the row is attributable to a cause,
    // not just a method. Merged (not replaced) so requestId/trace still correlate; the whole object is
    // still passed through `boundedRecordDetail` by appendRestartLedgerEntry, so it cannot grow past
    // the ledger's usual bounds. Absent for every HTTP caller => today's request shape exactly.
    ...(input.request && typeof input.request === 'object' && !Array.isArray(input.request) ? input.request : {}),
  };
  appendRestartLedgerEntry({
    method: input.method || 'api',
    requester: request.requester,
    reason: request.reason,
    force: request.force,
    guardVerdict: input.guardVerdict || { blocked: false, blockers: [] },
    build: request.build,
    restartId,
    stage: 'requested',
    request,
    trace: request.trace,
    oldPid: input.oldPid,
    headSha: request.headSha,
    validatedBoot: request.validatedBoot,
    // The owner licence an owner press carries, on the row (top-level, see
    // appendRestartLedgerEntry). Absent for every non-owner attempt.
    ownerOverride: input.ownerOverride,
  }, options);
  return Object.freeze({ restartId, request });
}

function appendRestartReceiptStage(restartId, stage, detail = {}, options = {}) {
  const id = boundedId(restartId);
  if (!id) throw new Error('restartId is required');
  if (!VALID_STAGES.has(stage) || stage === 'requested') {
    throw new Error(`invalid restart stage: ${stage}`);
  }
  // (validated-boot): a stage row inherits the requester of its restartId's `requested` row
  // (`readRequestedRow` is the same reader the survival join uses). Stage
  // rows read `{"source":"unknown"}` even though the requested row named a real requester, so the
  // restart that booted unvalidated code was unattributable from its own stage rows. A restart with no requested row (a launchd respawn) keeps
  // its own `detail.requester` or the appendRestartLedgerEntry default.
  const requested = readRequestedRow(id, options);
  appendRestartLedgerEntry({
    method: detail.method || 'api',
    requester: detail.requester || requested?.requester || undefined,
    restartId: id,
    stage,
    build: detail.build,
    trace: detail.trace,
    oldPid: detail.oldPid,
    newPid: detail.newPid,
    exitCause: detail.exitCause,
    quiesce: detail.quiesce,
    readiness: detail.readiness,
    rollback: detail.rollback,
    error: detail.error,
    adoption: detail.adoption,
    survival: detail.survival,
    headSha: detail.headSha,
    validatedBoot: detail.validatedBoot,
  }, options);
  return Object.freeze({ restartId: id, stage });
}

// `predictedAdoptButRevived`
// is the JOIN of a restart's two halves, and it is computed at READ time because the halves are
// written by two different processes: the preflight (`guardVerdict.preflight.willAdopt`) is
// produced by the OLD process at request time (server/parts/52-restart-guard.js ->
// ledgerRestartAttempt), while `restore_complete` (whose `adoption.revivedSessions[]` names who
// was actually revived, and why -- lib/host-adoption-metrics.js's recordRevived) is written by
// the NEW process, which never held the preflight object. Both halves do land in this one ledger,
// so every reader below joins them from the rows it already has: the prediction wins the order,
// ids are deduped, and a receipt with NO preflight row (a launchd respawn, an earlier restart)
// gets NO field at all -- an unknown prediction must not read as "nothing was predicted".
function predictedAdoptButRevived(willAdopt, adoption) {
  if (!Array.isArray(willAdopt) || !adoption || typeof adoption !== 'object') return undefined;
  const revived = new Set(
    (Array.isArray(adoption.revivedSessions) ? adoption.revivedSessions : [])
      .map((row) => String((row && row.id) || ''))
      .filter(Boolean),
  );
  const predicted = [];
  for (const id of willAdopt) {
    const sessionId = String(id == null ? '' : id);
    if (sessionId && revived.has(sessionId) && !predicted.includes(sessionId)) predicted.push(sessionId);
  }
  return predicted;
}

// The preflight half, as it is stored on the `requested` row (written raw, NOT bounded).
function willAdoptFromEntry(entry) {
  const willAdopt = entry?.guardVerdict?.preflight?.willAdopt;
  return Array.isArray(willAdopt) ? willAdopt : null;
}

// `adoption` + the join, or the adoption untouched when this restart carries no prediction.
function withAdoptPrediction(adoption, willAdopt) {
  const revivedAfterPrediction = predictedAdoptButRevived(willAdopt, adoption);
  return revivedAfterPrediction === undefined ? adoption : { ...adoption, predictedAdoptButRevived: revivedAfterPrediction };
}

// `survivalOutcome` is the TURN-level
// join -- the complement of `predictedAdoptButRevived` above, which only asks whether a PREDICTED
// adoption was contradicted by a revive. This asks the question: of the open turns the restart
// RECORDED on its `requested` row (each carrying the `proven`), which ones did the restart NOT
// actually carry? A turn whose `sessionId` shows up in `restoreRow.adoption.revivedSessions[].id` was
// relaunched, so its open turn was cut; and -- ONLY when the caller supplies the adopted set -- a turn
// whose session is absent from that set was cut too. A `proven:true` entry that was cut is the "the
// proof was wrong" case: `mismatch`. Pure: no I/O and no logging (the writer that logs is
// survivalForRestore below). Read the real shapes in lib/host-adoption-metrics.js:115-155
// (recordRevived) and predictedAdoptButRevived above; both halves come from rows the caller already has.
const SURVIVAL_LOST_MAX = 50;
/**
 * @param {object} requestedRow the restart's `requested` row (its guardVerdict.openTurnsCut carries the per-turn evidence)
 * @param {object} restoreRow the `restore_complete` row (its adoption.revivedSessions[] names who was revived)
 * @param {{ adoptedSessionIds?: (Set<string>|string[]) | null }} [options]
 * @returns {{ openTurns:number, proven:number, lost:{sessionId:string, proven:boolean, why:string}[], mismatch:number }}
 */
function survivalOutcome(requestedRow, restoreRow, { adoptedSessionIds = null } = {}) {
  const entries = Array.isArray(requestedRow?.guardVerdict?.openTurnsCut)
    ? requestedRow.guardVerdict.openTurnsCut
    : [];
  const openTurns = entries.length;
  let proven = 0;
  for (const entry of entries) if (entry && entry.proven === true) proven += 1;
  const revived = new Set(
    (Array.isArray(restoreRow?.adoption?.revivedSessions) ? restoreRow.adoption.revivedSessions : [])
      .map((row) => String((row && row.id) || ''))
      .filter(Boolean),
  );
  // An ABSENT adopted set is "unknown", never "nothing was adopted": only when the caller supplies one
  // does "absent from it" mean lost (otherwise every carried-but-not-revived turn would read as lost).
  const adopted = adoptedSessionIds == null
    ? null
    : new Set(Array.from(adoptedSessionIds, (id) => String(id == null ? '' : id)).filter(Boolean));
  const lost = [];
  const seen = new Set();
  for (const entry of entries) {
    if (lost.length >= SURVIVAL_LOST_MAX) break;
    const sessionId = String(entry?.sessionId == null ? '' : entry.sessionId);
    if (!sessionId || seen.has(sessionId)) continue;
    const carried = !revived.has(sessionId) && (adopted === null || adopted.has(sessionId));
    if (carried) continue;
    seen.add(sessionId);
    lost.push({
      sessionId: sessionId.slice(0, 128),
      proven: entry.proven === true,
      why: String(entry.why == null ? '' : entry.why).slice(0, 160),
    });
  }
  const mismatch = lost.filter((entry) => entry.proven === true).length;
  return { openTurns, proven, lost, mismatch };
}

// This restart's `requested` row, read back from the ledger the same way
// buildRestartReceipts/readRecentRestoreOutcomes read their rows. The preflight half is written by the
// OLD process before it exits, so at restore_complete time it is only in the file -- never in the new
// process's memory. Returns null when the ledger holds no `requested` row for this restartId.
function readRequestedRow(restartId, options = {}) {
  const id = boundedId(restartId);
  if (!id) return null;
  const rows = Array.isArray(options.entries)
    ? options.entries
    : readRestartLedgerEntries({ ...options, limit: Math.max(Number(options.limit) || 0, 500) });
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row && row.stage === 'requested' && String(row.restartId || '') === id) return row;
  }
  return null;
}

// The writer-side half. Reads this restart's `requested` row, joins it with the adoption
// outcome the NEW process just produced, logs the mismatch ONCE through this module's own logger
// convention (the same `options.logger || console` appendRestartLedgerEntry uses), and returns the
// `survival` object for the restore_complete row -- or null when this restart has no requested row (a
// launchd respawn): nothing was recorded, so the row carries no `survival` key at all, rather than a
// zeroed one that would read as "nothing was lost".
function survivalForRestore(restartId, adoption, options = {}) {
  const id = boundedId(restartId);
  const requestedRow = readRequestedRow(id, options);
  if (!requestedRow) return null;
  // `options.adoptedSessionIds` is the wire point for the restore rollup's adopted-set (never
  // written into `adoption`). No production caller supplies it yet -- the rollup
  // counts adopts without an id, so capturing them needs an out-of-scope call-site change.
  const survival = survivalOutcome(requestedRow, { adoption }, { adoptedSessionIds: options.adoptedSessionIds || null });
  if (survival.mismatch > 0) {
    const ids = survival.lost.filter((entry) => entry.proven).map((entry) => entry.sessionId);
    const log = options.logger || console;
    const write = typeof log.warn === 'function' ? log.warn : log.log;
    try {
      write.call(log, `[restart] survival mismatch restartId=${id} sessions=${ids.join(',')}`);
    } catch { /* expected: logging is best-effort, must never affect the writer */ }
  }
  return survival;
}

function buildRestartReceipts(entries = []) {
  const receipts = new Map();
  const predictions = new Map(); // restartId -> willAdopt, from that restart's `requested` row
  for (const entry of Array.isArray(entries) ? entries : []) {
    const restartId = boundedId(entry?.restartId);
    if (!restartId) continue;
    // A `health_window` row is
    // POST-restart observation of the new build, not a stage of the restart transaction itself, which
    // is over at `ready`. It carries the restartId for correlation, but it must not join the
    // receipt's stage list: the receipt is the 5 stages of ONE restart (its own test pins that), and
    // `receiptLastStamp` -- what the read-only gate serves as `last_restart` -- must keep reading the
    // pipeline's last stage, not a later health-window write.
    if (entry.stage === 'health_window') continue;
    if (entry.stage === 'requested') {
      const willAdopt = willAdoptFromEntry(entry);
      if (willAdopt) predictions.set(restartId, willAdopt);
    }
    let receipt = receipts.get(restartId);
    if (!receipt) {
      receipt = {
        schemaVersion: 1,
        restartId,
        verdict: 'in_progress',
        request: null,
        // Validated-boot observability: the on-disk HEAD the restart was requested at and its
        // read-only verdict (`{verdict, validated}`) -- written on the `requested` row and passed
        // through here so GET /api/diagnostics/restarts carries them on the receipt.
        headSha: null,
        validatedBoot: null,
        quiesce: null,
        oldProcess: null,
        newProcess: null,
        readiness: null,
        rollback: null,
        trace: null,
        stages: [],
      };
      receipts.set(restartId, receipt);
    }
    receipt.stages.push({ stage: entry.stage || 'unknown', at: entry.at || null });
    if (entry.stage === 'requested') {
      receipt.request = entry.request || {
        requester: entry.requester, reason: entry.reason, force: entry.force, build: entry.build,
      };
      receipt.trace = entry.trace || entry.request?.trace || null;
      // (validated-boot): the request-time HEAD + verdict ride on the receipt itself.
      receipt.headSha = entry.headSha || entry.request?.headSha || null;
      receipt.validatedBoot = entry.validatedBoot || entry.request?.validatedBoot || null;
      // An owner press' licence rides its receipt, read off the requested row. Additive --
      // only present when the row carried it, so every non-owner receipt is unchanged.
      if (entry.ownerOverride) receipt.ownerOverride = entry.ownerOverride;
      if (entry.guardVerdict?.blocked) receipt.verdict = 'inhibited';
      if (entry.oldPid) receipt.oldProcess = { pid: entry.oldPid, exitCause: null };
    } else if (entry.stage === 'quiesced') {
      receipt.quiesce = entry.quiesce || {};
    } else if (entry.stage === 'old_process_exiting') {
      receipt.oldProcess = { pid: entry.oldPid || receipt.oldProcess?.pid || null, exitCause: entry.exitCause || null };
    } else if (entry.stage === 'old_process_force_killed') {
      // The recovery script's kill wins the exitCause -- the process did not exit on
      // its own, so the receipt says so instead of leaving the `old_process_exiting` value (or null)
      // in place. The pid falls back to the one already known from `requested`/`old_process_exiting`.
      receipt.oldProcess = { pid: entry.oldPid || receipt.oldProcess?.pid || null, exitCause: 'force-killed' };
    } else if (entry.stage === 'new_process_started') {
      // The NEW process's own verdict for the build it just booted (when the
      // boot supplied one; `null` for a launchd respawn / an earlier boot).
      receipt.newProcess = { pid: entry.newPid || null, build: entry.build || null, validatedBoot: entry.validatedBoot || null };
    } else if (entry.stage === 'ready' || entry.stage === 'rollback_ready') {
      receipt.verdict = entry.stage === 'ready' ? 'restarted' : 'rolled_back';
      receipt.readiness = entry.readiness || null;
      receipt.rollback = entry.rollback || receipt.rollback;
    } else if (entry.stage === 'rollback_started') {
      receipt.rollback = entry.rollback || { verdict: 'started' };
    } else if (entry.stage === 'failed') {
      receipt.verdict = 'failed';
      receipt.readiness = entry.readiness || null;
      receipt.rollback = entry.rollback || { verdict: 'not_available' };
      receipt.error = entry.error || null;
    } else if (entry.stage === 'restore_complete') {
      receipt.adoption = entry.adoption || null;
      // The turn-level outcome the writer recorded on the row (survivalForRestore).
      // Absent (no `requested` row, or an earlier row) => no field at all, so an unknown outcome never
      // reads as "nothing lost".
      if (entry.survival) receipt.survival = entry.survival;
    }
  }
  for (const [restartId, receipt] of receipts) {
    if (receipt.adoption) receipt.adoption = withAdoptPrediction(receipt.adoption, predictions.get(restartId));
  }
  return [...receipts.values()].map((receipt) => Object.freeze({
    ...receipt,
    stages: Object.freeze(receipt.stages.map((stage) => Object.freeze(stage))),
  }));
}

function assertCompleteRestartReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') throw new Error('restart receipt is required');
  const required = receipt.verdict === 'restarted'
    ? ['requested', 'quiesced', 'old_process_exiting', 'new_process_started', 'ready']
    : receipt.verdict === 'rolled_back'
      ? ['requested', 'failed', 'rollback_started', 'rollback_ready']
      : receipt.verdict === 'failed'
        ? ['requested', 'failed']
        : ['requested'];
  const present = new Set((receipt.stages || []).map((stage) => stage.stage));
  for (const stage of required) {
    if (present.has(stage)) continue;
    const error = new Error(`missing restart stage: ${stage}`);
    error.code = 'RESTART_RECEIPT_INCOMPLETE';
    error.stage = stage;
    throw error;
  }
  if (receipt.verdict === 'restarted') {
    for (const [field, value] of [
      ['request', receipt.request],
      ['quiesce', receipt.quiesce],
      ['oldProcess', receipt.oldProcess],
      ['newProcess', receipt.newProcess],
      ['readiness', receipt.readiness],
      ['rollback', receipt.rollback],
      ['trace', receipt.trace],
    ]) {
      if (value) continue;
      const error = new Error(`missing restart receipt field: ${field}`);
      error.code = 'RESTART_RECEIPT_INCOMPLETE';
      error.field = field;
      throw error;
    }
  }
  if (receipt.verdict === 'failed') {
    for (const [field, value] of [
      ['readiness', receipt.readiness],
      ['rollback', receipt.rollback],
      ['error', receipt.error],
    ]) {
      if (value) continue;
      const error = new Error(`missing failed restart receipt field: ${field}`);
      error.code = 'RESTART_RECEIPT_INCOMPLETE';
      error.field = field;
      throw error;
    }
  }
  return true;
}

function recordRestartQuiesced(receipt, detail = {}, options = {}) {
  return appendRestartReceiptStage(receipt?.restartId, 'quiesced', {
    oldPid: detail.oldPid,
    build: detail.build,
    trace: receipt?.request?.trace || null,
    quiesce: {
      checkpoint: { mode: 'unknown', reason: 'not-reported' },
      websocket: 'closed',
      http: 'closed',
      workers: 'closed',
      sessions: 'quiesced',
      ...(detail.quiesce || {}),
    },
  }, options);
}

// One ledger entry per DB-owner worker close() that did not report
// `closed: 'clean'` -- the timeout/postMessage-failure evidence the earlier
// wedge investigation had none of. Not restart-receipt-scoped (no restartId
// required) because `_closeDbWorkers` also runs on the plain `shutdown` path,
// which has no in-flight restart. Never throws -- see appendRestartLedgerEntry.
function recordDbCloseTimedOut(detail = {}, options = {}) {
  return appendRestartLedgerEntry({
    method: detail.method || 'api',
    reason: `db-close-${detail.closed || 'timed_out'}: ${detail.worker || 'unknown'}`,
    stage: 'db_close_timed_out',
    restartId: detail.restartId,
    quiesce: {
      worker: detail.worker || null,
      active: detail.active || null,
      pending: detail.pending,
      queueDepths: detail.queueDepths || null,
      durationMs: detail.durationMs,
    },
  }, options);
}

// server.js's _closeDbWorkers call-site helper: records one worker's close()
// result into the caller's `results`/`workers` accumulators and, when it
// didn't come back `closed: 'clean'`, ledgers it via recordDbCloseTimedOut
// above. Never throws -- ledgering must not be able to fail a shutdown/restart.
function recordDbWorkerCloseResult(workers, name, closeResult, reason) {
  workers.push({ name, ...closeResult });
  if (closeResult?.closed === 'clean') return;
  try {
    recordDbCloseTimedOut({
      worker: name,
      closed: closeResult?.closed,
      active: closeResult?.active,
      pending: closeResult?.pending,
      queueDepths: closeResult?.queueDepths,
      durationMs: closeResult?.durationMs,
      reason,
    });
  } catch (err) {
    console.warn(`[${name}] restart-ledger stage append failed: ${err.message}`);
  }
}

// Reads the last N entries (default 20) from the ledger's JSONL file, oldest
// first within the returned window. Never throws -- an unreadable/missing
// ledger returns an empty array so the diagnostics route degrades gracefully.
function readRestartLedgerEntries(options = {}) {
  const fs = options.fsModule || require('fs');
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 20));
  const filePath = options.filePath || restartLedgerPath(options.env || process.env);
  const tailBytes = Math.max(4096, Number(options.tailBytes) || 256 * 1024);
  const results = [];
  for (const candidatePath of [filePath, `${filePath}.1`]) {
    let fd;
    try {
      fd = fs.openSync(candidatePath, 'r');
      const size = Math.max(0, Number(fs.fstatSync(fd).size) || 0);
      if (size === 0) continue;
      const readSize = Math.min(size, tailBytes);
      const buffer = Buffer.alloc(readSize);
      fs.readSync(fd, buffer, 0, readSize, size - readSize);
      const lines = buffer.toString('utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        try { results.push(JSON.parse(line)); } catch { /* expected: partial/corrupt line at buffer edge */ }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') { /* expected: best-effort read, degrade to empty */ }
    } finally {
      if (fd != null) { try { fs.closeSync(fd); } catch { /* expected: fd already invalid */ } }
    }
  }
  results.sort((a, b) => Date.parse(a?.at || 0) - Date.parse(b?.at || 0));
  return results.slice(-limit);
}

// The ASYNC twin of readRestartLedgerEntries, same window and same degrade-to-empty rule, for a
// caller that serves an HTTP poll: the read-only restart gate (lib/restart-gate.js) runs on CTM's
// main thread, where bin/main-thread-lint.js forbids the sync fs calls above. Never rejects.
async function readRestartLedgerEntriesAsync(options = {}) {
  const fsp = (options.fsModule || require('fs')).promises;
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 20));
  const filePath = options.filePath || restartLedgerPath(options.env || process.env);
  const tailBytes = Math.max(4096, Number(options.tailBytes) || 256 * 1024);
  const results = [];
  for (const candidatePath of [filePath, `${filePath}.1`]) {
    let text = '';
    try {
      const handle = await fsp.open(candidatePath, 'r');
      try {
        const size = Math.max(0, Number((await handle.stat()).size) || 0);
        if (size === 0) continue;
        const readSize = Math.min(size, tailBytes);
        const buffer = Buffer.alloc(readSize);
        await handle.read(buffer, 0, readSize, size - readSize);
        text = buffer.toString('utf8');
      } finally {
        await handle.close();
      }
    } catch (err) {
      /* expected: a missing/unreadable ledger (or its rotated .1) degrades to the rows the other
         candidate had -- exactly the sync reader's rule, and never a rejection on a poll */
      continue;
    }
    for (const line of text.split('\n').filter(Boolean)) {
      try { results.push(JSON.parse(line)); } catch { /* expected: partial/corrupt line at buffer edge */ }
    }
  }
  results.sort((a, b) => Date.parse(a?.at || 0) - Date.parse(b?.at || 0));
  return results.slice(-limit);
}

// The newest receipt in the ledger tail: the row the read-only restart gate serves as `last_restart`
// so a phone or a remote desktop can see what became of the last restart -- /api/diagnostics/
// restarts is loopback-only (lib/security/auth-matrix.json). Async, same read as the diagnostics
// route, never rejects; null when the ledger is missing/empty or holds no restart rows.
async function readNewestRestartReceipt(options = {}) {
  const entries = await readRestartLedgerEntriesAsync(options);
  if (entries.length === 0) return null;
  const receipts = buildRestartReceipts(entries);
  if (receipts.length === 0) return null;
  let newest = receipts[0];
  for (const receipt of receipts) {
    // `entries` is time-sorted and buildRestartReceipts keeps first-seen order, so `>=` makes the
    // LAST receipt with an equal final stamp win -- the one whose rows sit later in the file.
    if (receiptLastStamp(receipt) >= receiptLastStamp(newest)) newest = receipt;
  }
  return newest;
}

// THE receipt for ONE press,
// matched by `restartId`, read off the same tail as `readNewestRestartReceipt`. A client resolving a
// pending restart asks for ITS id, so it can never be handed another press's outcome (the cross-machine
// banner). Read-only, async, never rejects; `null` when the ledger is missing/empty or holds no receipt
// with that id (yet).
async function readRestartReceiptById(restartId, options = {}) {
  const wanted = restartId == null ? '' : String(restartId);
  if (!wanted) return null;
  const entries = await readRestartLedgerEntriesAsync(options);
  if (entries.length === 0) return null;
  const receipts = buildRestartReceipts(entries);
  return receipts.find((receipt) => receipt && String(receipt.restartId || '') === wanted) || null;
}

/** The `at` of a receipt's last stage, in ms (0 when unknown). */
function receiptLastStamp(receipt) {
  const stages = Array.isArray(receipt?.stages) ? receipt.stages : [];
  const last = stages.length ? stages[stages.length - 1] : null;
  return Date.parse((last && last.at) || '') || 0;
}

// Writes the clean-shutdown marker on a graceful exit path. Best-effort,
// never throws.
//
// `db_close` records what the
// DB-owner worker(s) reported at close() -- 'clean' | 'timed_out' | 'post_failed' | 'skipped'
// -- so a next-boot reader can tell a clean exit-42 from one that had to SIGKILL past a
// wedged worker. Defaults to 'unknown' so an older marker (written before this field
// existed) round-trips without one, rather than reading back `undefined`.
function writeCleanShutdownMarker(info = {}, options = {}) {
  const fs = options.fsModule || require('fs');
  const filePath = options.filePath || cleanShutdownMarkerPath(options.env || process.env);
  const record = {
    at: info.at || new Date().toISOString(),
    exitCode: info.exitCode ?? null,
    reason: String(info.reason || ''),
    restartId: boundedId(info.restartId),
    oldPid: Number.isSafeInteger(Number(info.oldPid)) ? Number(info.oldPid) : null,
    request: info.request || null,
    trace: info.trace || null,
    db_close: info.dbClose ? String(info.dbClose) : 'unknown',
  };
  // Sessions with a turn / background work in flight at shutdown (omitted when not supplied).
  if (Array.isArray(info.inFlight)) {
    record.inFlight = info.inFlight.slice(0, 200).map((e) => ({
      id: String(e && e.id).slice(0, 128),
      since: Number.isFinite(Number(e && e.since)) && e.since ? Number(e.since) : null,
      source: String((e && e.source) || '').slice(0, 64),
    }));
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(record));
    return true;
  } catch { return false; }
}

// Reads and deletes the clean-shutdown marker at boot. Returns the parsed
// marker record, or null if absent/unreadable (an absent marker means the
// previous exit was NOT graceful -- a SIGKILL, crash, or first-ever boot).
function readAndDeleteCleanShutdownMarker(options = {}) {
  const fs = options.fsModule || require('fs');
  const filePath = options.filePath || cleanShutdownMarkerPath(options.env || process.env);
  let record = null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    record = JSON.parse(raw);
  } catch { record = null; }
  try { fs.unlinkSync(filePath); } catch { /* expected: marker absent or already removed */ }
  return record;
}

// Everything the boot line needs: read+delete the clean-shutdown marker,
// compute `prev=`, ledger a launchd-respawn entry when the marker is absent,
// and print the `[boot] build=... node=... prev=...` line itself. Kept as
// ONE call site so server.js's boot sequence gains a single line, not a
// multi-statement block (file-size ratchet discipline -- logic lives here).
let _bootRestartId = '';
function setBootRestartId(id) { _bootRestartId = id ? String(id) : ''; }
function getBootRestartId() { return _bootRestartId; }

const RESTORE_OUTCOMES_TAIL_BYTES = 8 * 1024 * 1024;

// Newest-first restore_complete rows from the JSONL ledger. Async (off the
// main-thread sync-IO ratchet; serves an HTTP handler). Never rejects.
async function readRecentRestoreOutcomes({ limit = 20, filePath, env = process.env, fsModule } = {}) {
  const fsp = (fsModule || require('fs')).promises;
  let text = '';
  try {
    const p = filePath || restartLedgerPath(env);
    const size = (await fsp.stat(p)).size;
    if (size <= RESTORE_OUTCOMES_TAIL_BYTES) {
      text = await fsp.readFile(p, 'utf8');
    } else {
      const handle = await fsp.open(p, 'r');
      try {
        const buf = Buffer.alloc(RESTORE_OUTCOMES_TAIL_BYTES);
        await handle.read(buf, 0, buf.length, size - buf.length);
        text = buf.toString('utf8');
      } finally { await handle.close(); }
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
  } catch { return []; /* expected: missing/unreadable ledger reads as no outcomes */ }
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  const lines = text.split('\n');
  // The prediction half lives on the restart's `requested` row, which the tail
  // window usually still holds, so each served outcome row carries predictedAdoptButRevived
  // (see predictedAdoptButRevived above). The substring gate keeps this pass off the hot path:
  // the tail can be 8 MB of rows this endpoint never returns, and appendRestartLedgerEntry
  // writes the stage as `"stage":"requested"` (JSON.stringify, no spaces) -- if that ever
  // changes, tests/restart-ledger-revived.test.js fails rather than the field quietly vanishing.
  const predictions = new Map();
  for (const line of lines) {
    if (!line.includes('"stage":"requested"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; /* expected: truncated/torn ledger line */ }
    if (!row || row.stage !== 'requested' || !row.restartId) continue;
    const willAdopt = willAdoptFromEntry(row);
    if (willAdopt) predictions.set(String(row.restartId), willAdopt);
  }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; /* expected: truncated/torn ledger line */ }
    if (!row || row.stage !== 'restore_complete') continue;
    out.push({
      at: row.at, restartId: row.restartId, method: row.method, build: row.build, newPid: row.newPid,
      adoption: withAdoptPrediction(row.adoption, predictions.get(String(row.restartId))),
    });
  }
  return out;
}

function logCtmBootLine({ build, nodeVersion, validatedBoot = null, options = {} } = {}) {
  const record = readAndDeleteCleanShutdownMarker(options);
  const prev = record
    ? `${record.reason || 'unknown'} (exitCode=${record.exitCode ?? 'unknown'})`
    : 'unclean';
  // (validated-boot): the boot line records the booted sha (`build`) AND the boot's verdict.
  // The boot's OWN verdict is preferred when the caller computed it (`validatedBoot`); otherwise the
  // verdict the restart was admitted under is read back from the clean-shutdown marker's `request`
  // (the OLD process wrote it there from the `requested` row). Both stages below carry it, so the
  // receipt's `newProcess.validatedBoot` says what code this boot actually ran.
  const bootVerdict = validatedBoot || record?.request?.validatedBoot || null;
  if (record?.restartId) {
    setBootRestartId(record.restartId);
    // A foreign or malformed clean-shutdown marker (wrong version, hand-edited,
    // truncated write) must never be able to throw on the boot path --
    // appendRestartReceiptStage throws on an invalid restartId/stage by design
    // (it is also called from live request handlers where that's correct), so
    // guard it here and report rather than crash the boot.
    try {
      appendRestartReceiptStage(record.restartId, 'new_process_started', {
        oldPid: record.oldPid,
        newPid: process.pid,
        build,
        trace: record.trace,
        validatedBoot: bootVerdict,
      }, options);
      appendRestartReceiptStage(record.restartId, 'ready', {
        newPid: process.pid,
        build,
        trace: record.trace,
        readiness: { ok: true, source: 'ctm-listener' },
        rollback: { verdict: 'not_required' },
        validatedBoot: bootVerdict,
      }, options);
    } catch (e) { try { console.error('[restart-ledger] boot receipt stage failed:', e.message); } catch { /* expected: logging is best-effort */ } }
  }
  console.log(`[boot] build=${build} node=${nodeVersion} prev=${prev}${bootVerdict ? ` validated=${bootVerdict.verdict}` : ''}`);
  // The no-marker launchd respawn AND the advisory boot row are both written fire-and-forget here,
  // because BOTH need the manager's exit facts (a sync read is impossible: this module runs on CTM's
  // main thread, where the sync fs/process forms are lint-forbidden). The boot path itself stays
  // synchronous -- a slow/absent manager must never delay or fail a boot -- and the respawn row is
  // written BEFORE the boot row, exactly as it was when it ran inline above. The previous identity is
  // read before this boot's is written, so the comparison names the run that really ended.
  void (async () => {
    try {
      const prevBoot = await readBootIdentity(options);
      await writeBootIdentity({ invocationId: process.env.INVOCATION_ID || '', pid: process.pid, at: new Date().toISOString() }, options);
      // The platform/env/cgroup/label seams are injectable through `options` so a test on
      // any host can force a `crash` classification with no launchd/systemd job; unset falls back to this
      // process's own platform/env, i.e. the exact earlier read.
      const manager = await readManagerFacts({
        platform: options.platform || process.platform,
        env: options.env || process.env,
        exec: options.exec,
        timeoutMs: options.managerTimeoutMs,
        cgroupPath: options.cgroupPath,
        label: options.label,
      });
      if (!record) {
        // No clean-shutdown marker: the previous run did not exit on purpose. When the manager's own
        // report says it was SIGKILLed, name that honestly (an external kill, no CTM exit path fired);
        // every other case keeps the old reason byte-for-byte.
        appendRestartLedgerEntry({
          method: 'launchd-respawn',
          requester: { source: 'launchd' },
          reason: managerReportedSigkill(manager) ? EXTERNAL_SIGKILL_REASON : UNCLEAN_BOOT_REASON,
          force: false,
          guardVerdict: { blocked: false, blockers: [] },
          build,
          validatedBoot: bootVerdict,
        }, options);
      }
      const startedBecause = classifyBootCause({ marker: record, prevBoot, manager });
      try { if (typeof options.onStartedBecause === 'function') options.onStartedBecause(startedBecause); } catch { /* expected: a listener must never fail the boot row */ } // the lane ledger's machine_restarted row reads this
      appendBootRow({ build, pid: process.pid, startedBecause }, options);
    } catch { /* expected: the boot row is best-effort, never a boot failure */ }
  })();
  return record;
}

// A second pass ("they must still record the verdict"): an UNGATED boot -- the
// self-restart watchdog, a crash respawn, or launchd bringing the box back after a kill -- never went
// through the API door, so its `new_process_started`/`ready` rows carried no verdict. Called
// fire-and-forget AFTER the box is listening (server/parts/60-run-boot.js), this reads the on-disk
// HEAD's verdict and, when the clean-shutdown marker carried no request-time verdict, appends ONE
// `boot_validated_check` row so every boot is attributable. It never throws and never blocks the boot
// path: the caller hands the promise to `.catch`, and every git failure is recorded in the row
// (verdict `unreadable`) rather than thrown.
async function recordBootValidatedCheck({ build, repoRoot, runGit, prevMarker, options = {} } = {}) {
  // A boot whose restart already recorded a verdict at request time (the API path wrote it into the
  // marker's `request`) is attributed by the boot line; nothing to add.
  const requestVerdict = prevMarker?.request?.validatedBoot || null;
  if (requestVerdict) return { skipped: 'request_verdict_recorded', validatedBoot: requestVerdict };
  // Lazy on purpose: this is the ONLY command in the file that needs git, and lib/restart-ledger.js is
  // also the writer behind bin/restart-ledger-append.js -- the tiny CLI the shell spawns on EVERY
  // restart. Loading the brokered process launcher into that CLI's closure (validated-boot ->
  // ./process-launch -> ../../shared/platform/shell.js) buys nothing on the append path, which never
  // reads a verdict. The verdict reader is the same read-only, async, fail-open seam the API door uses.
  // eslint-disable-next-line global-require -- only the server-side boot check needs the git seam
  const validatedBoot = require('./validated-boot');
  const verdict = await validatedBoot.validatedBootVerdict({ repoRoot, runGit });
  // The method the boot line itself reports: the restart's own method when the marker named a
  // restartId, else the launchd respawn this boot actually is.
  const method = prevMarker?.restartId
    ? (readRequestedRow(prevMarker.restartId, options)?.method || 'api')
    : 'launchd-respawn';
  appendRestartLedgerEntry({
    method,
    requester: { source: 'boot' },
    reason: 'boot_validated_check',
    force: false,
    guardVerdict: { blocked: false, blockers: [] },
    build,
    validatedBoot: { verdict: verdict.verdict, validated: verdict.validated },
  }, options);
  return verdict;
}

// Ledgers one restart attempt (accepted or refused) BEFORE the caller acts on it. Kept as ONE call
// site in server.js (through restartCtmInProcess) so the 409-refusal and 200-accepted branches each
// stay a single line (file-size ratchet discipline -- logic lives here, not duplicated inline in
// server.js).
//
// This is now also the ledger
// door for the in-process watchdog, which has NO `req` and NO `reqUrl`. An in-process caller supplies
// its own `requester` (`{ source: 'self-watchdog', pid: process.pid }`), its own `method`
// ('self-watchdog') and its own bounded `request` detail; the HTTP path keeps building all three
// exactly as before (from `req`/`reqUrl`), so its row is unchanged. Every read of `reqUrl` is guarded
// so a caller that has none cannot throw here.
function ledgerRestartAttempt({
  req, reqUrl, guard, force, build, method = 'api', requester, request, reason: reasonOverride, headSha, validatedBoot,
  // Which guard REFUSED this attempt ('backup'|'inhibitor'|'sessions'), or null. A
  // non-null value marks the row blocked even when the session guard would not have (a backup or an
  // inhibitor hold refuses with `guard.blockingCount === 0`), so the refusal's receipt reads
  // `inhibited` instead of staying `in_progress` forever. `ownerOverride` is an owner press'
  // licence, written onto the row verbatim.
  blockedBy = null, ownerOverride = null,
} = {}) {
  const searchParams = reqUrl && typeof reqUrl.searchParams?.get === 'function' ? reqUrl.searchParams : null;
  const param = (name) => (searchParams ? searchParams.get(name) : '');
  const resolvedRequester = requester || requesterFromRequest(req, {
    clientId: param('clientId'),
    sessionId: param('sessionId'),
  });
  // `o.reason` (the in-process caller) wins when supplied; otherwise the HTTP path's own `?reason=`
  // is read exactly as before.
  const reason = String((reasonOverride === undefined || reasonOverride === null ? param('reason') : reasonOverride) || '').slice(0, 200);
  const blocked = blockedBy != null ? true : (guard.blockingCount > 0 && !force);
  const trace = Object.freeze({
    traceId: crypto.randomBytes(16).toString('hex'),
    spanId: crypto.randomBytes(8).toString('hex'),
    parentSpanId: '',
    requestId: boundedId(param('requestId')) || `request-${crypto.randomUUID()}`,
    boundary: 'ctm.restart.request',
  });
  const receipt = beginRestartReceipt({
    method,
    requester: resolvedRequester,
    reason,
    force: !!force,
    guardVerdict: { blocked, blockers: blocked ? guard.blockers.slice(0, 10) : [], preflight: guard.preflight || undefined, ...(Array.isArray(guard.openTurnsCut) && guard.openTurnsCut.length ? { openTurnsCut: guard.openTurnsCut } : {}), ...(blockedBy != null ? { blockedBy } : {}) }, // What will happen to each session; the open turns it cuts (capped at 50 by lib/restart-guard.js; absent when none); which guard refused (absent unless it did)
    build,
    oldPid: process.pid,
    trace,
    request,
    // (validated-boot): the on-disk HEAD + verdict the caller's gate computed (absent for the
    // HTTP path when the guard is off, and for the in-process watchdog/crash paths).
    headSha,
    validatedBoot,
    // An owner press' licence (top-level on the row; absent for every other attempt).
    ownerOverride,
  });
  return Object.freeze({ ...receipt, requester: resolvedRequester, blocked });
}

module.exports = {
  assertCompleteRestartReceipt,
  appendRestartReceiptStage,
  beginRestartReceipt,
  buildRestartReceipts,
  recordRestartQuiesced,
  recordDbCloseTimedOut,
  recordDbWorkerCloseResult,
  restartLedgerPath,
  cleanShutdownMarkerPath,
  RESTART_ACTIONS,
  normalizeRestartAction,
  restartAttributionFromQuery,
  requesterForRestartQuery,
  classifyBootCause,
  classifyPrevExit,
  readManagerFacts,
  appendBootRow,
  restartBootIdentityPath,
  readBootIdentity,
  writeBootIdentity,
  requesterFromRequest,
  requireRestartRequester,
  guardApiRestart,
  appendRestartLedgerEntry,
  appendHealthWindowRow,
  HEALTH_WINDOW_OUTCOMES,
  appendRestartHealthLoopRow,
  EXTERNAL_SIGKILL_REASON,
  managerReportedSigkill,
  appendInhibitorInterruptedRow,
  INHIBITOR_INTERRUPT_CAUSES,
  readRestartLedgerEntries,
  readRestartLedgerEntriesAsync,
  readNewestRestartReceipt,
  readRestartReceiptById,
  writeCleanShutdownMarker,
  readAndDeleteCleanShutdownMarker,
  readLastLifecycleLine,
  logCtmBootLine,
  recordBootValidatedCheck,
  ledgerRestartAttempt,
  readRecentRestoreOutcomes,
  survivalOutcome,
  survivalForRestore,
  readRequestedRow,
  setBootRestartId,
  getBootRestartId,
};
