'use strict';

// Stable worktree identity for the host test broker.  The context is deliberately
// data, not a process-local singleton: a pre-commit staged worktree and its child
// runners must retain the originating checkout's share of host capacity.
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONTEXT_ENV = 'CTM_TEST_BROKER_CONTEXT';
const DIR_ENV = 'CTM_TEST_BROKER_DIR';
const PROTOCOL_ENV = 'CTM_TEST_BROKER_PROTOCOL_VERSION';
const CONTEXT_VERSION = 1;
const PROTOCOL_VERSION = 2;

// The
// ON-DISK record protocol. Scope stamps made a record self-describing, which is not
// enough: an already-running older broker reads the same files and decides deletion
// with rules this tree cannot change retroactively. Every persisted broker record
// (a context, a physical slot/token/.admission owner stamp, the shared admission
// queue) is therefore wrapped in one opaque, versioned envelope whose TOP LEVEL
// carries nothing an older reader recognizes -- no pid, no rootOwner, no version --
// so an old reader sees "unreadable"/"skipped"/"corrupt" and fails closed, exactly
// where this tree refuses to guess. The logical record inside is byte-for-byte the
// record this tree always wrote; readers unwrap exactly one layer of the ONE kind
// they asked for, and never adopt/adopt-guess metadata from an envelope.
const BROKER_RECORD_VERSION = 1;
const BROKER_RECORD_KINDS = Object.freeze(['context', 'owner', 'queue']);

function encodeBrokerRecord(record, kind) {
  if (!BROKER_RECORD_KINDS.includes(kind)) throw new Error(`unsupported broker record kind ${kind}`);
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('broker records are plain objects');
  return { brokerRecordVersion: BROKER_RECORD_VERSION, kind, record };
}

// Returns the LOGICAL record: the unwrapped payload of a supported envelope of
// exactly this kind, or -- when no envelope key is present at all -- the value
// itself, so every legacy flat record ever written stays readable. Everything else
// is null: a malformed value, an unsupported (future) version, an unknown or
// mismatched kind, or an envelope whose payload is not an object. A nested envelope
// is never recursively unwrapped -- one layer per call, of the requested kind only.
function decodeBrokerRecord(value, kind) {
  if (!BROKER_RECORD_KINDS.includes(kind)) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Object.prototype.hasOwnProperty.call(value, 'brokerRecordVersion')) return value;
  if (value.brokerRecordVersion !== BROKER_RECORD_VERSION || value.kind !== kind) return null;
  const record = value.record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return record;
}

// A NEWER writer's envelope (brokerRecordVersion above the one this tree reads) is not "corrupt":
// it is a broker format this tree predates. Readers that fail closed on it say so by name --
// BROKER_FORMAT_NEWER, with both versions -- so a mixed-version host reads "rebase", never
// "invalid queue schema". Returns the newer version, or null for anything else (a legacy flat
// record, this tree's own version, or a malformed value, which keep their existing handling).
function brokerFormatNewer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const version = value.brokerRecordVersion;
  return Number.isSafeInteger(version) && version > BROKER_RECORD_VERSION ? version : null;
}

function brokerFormatNewerError(version, kind) {
  const error = new Error(`broker format v${version} (${kind} record), this tree reads v${BROKER_RECORD_VERSION} -- rebase onto a main that carries the newer broker`);
  error.code = 'BROKER_FORMAT_NEWER';
  error.found = version;
  error.reads = BROKER_RECORD_VERSION;
  return error;
}

// The ROLE of the work a registered context belongs to, read from the identity env the
// landing runner already puts on every landing child (no new variable, no new numeric constant):
//   * `LAND_TRIAGE`      -- the admission / base lint a merge-first admission starts (triage.js);
//   * `LAND_JOB_KIND`    -- the kind the landing gate runs for (`train` | `verifier`, gate.js);
//   * `LAND_JOB`         -- any other landing child (a gate, a plist/lint child of a train job);
//   * none of them       -- a session pre-commit gate or the nightly: `null`, i.e. an ordinary tenant.
// The role is persisted on the context record so every descendant inherits it, and the broker's
// admission policy reads it off the queue row. Pure: it never touches the environment itself.
function landingRoleOf(env) {
  const value = env || {};
  if (value.LAND_TRIAGE) return 'admission-lint';
  if (value.LAND_JOB_KIND) return String(value.LAND_JOB_KIND);
  if (value.LAND_JOB) return 'landing';
  return null;
}

// The FAMILY of one gate RUN -- the id every slot request that run makes carries, so the
// broker can tell "waited behind a SIBLING phase" (another TENANT of my own run) from "waited behind
// an unrelated worktree": only the former restarts the admission clock instead of consuming it
// (tools/test-slot-broker/init/02.js#_acquireGlobal). Read from the env the gate exports ONCE per run
// (CTM_TEST_SLOT_FAMILY, tools/test-gate.sh) and persisted on the context record, so every descendant
// inherits it exactly as it already inherits `role`. Pure: it never touches the environment itself.
// An empty, missing or non-string value is null -- no family, which is every older run and every
// ordinary session row.
function familyOf(env) {
  const value = env ? env.CTM_TEST_SLOT_FAMILY : undefined;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function nonce() { return crypto.randomBytes(16).toString('hex'); }
function real(value, fsImpl = fs) { try { return fsImpl.realpathSync(value); } catch { return path.resolve(value); } }

// The observer domain a
// numeric PID belongs to. Inside a PID namespace kill(pid, 0)'s ESRCH says nothing
// about the same number in another namespace, so records are stamped and compared by
// scope instead of by number alone. Linux scope is the host boot id plus this
// process's PID-namespace identity; an unavailable or malformed read is UNKNOWN
// (null), never a guessed scope. Non-Linux hosts have no PID namespaces, so the
// platform string is the whole domain and no /proc read is attempted.
function pidScope({ platform = process.platform, fsImpl = fs } = {}) {
  if (platform !== 'linux') return `platform:${platform}`;
  try {
    const bootId = String(fsImpl.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')).trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(bootId)) return null;
    const namespace = String(fsImpl.readlinkSync('/proc/self/ns/pid')).trim();
    if (!/^pid:\[\d+\]$/.test(namespace)) return null;
    return `linux:${bootId}:${namespace}`;
  } catch { return null; }
}

// An unknown current scope is never comparable, and a record is only the same
// domain when both sides name the same scope. A legacy record with no scope is
// comparable only off Linux, where the platform is the whole domain; on Linux a
// missing scope stays uncertain, and an explicitly different scope never matches.
function samePidScope(current, recorded) {
  if (typeof current !== 'string' || current.length === 0) return false;
  if (typeof recorded === 'string' && recorded.length > 0) return recorded === current;
  if (recorded !== null && recorded !== undefined && recorded !== '') return false;
  return !current.startsWith('linux:');
}

// The scope reader is injectable; a reader that throws, returns nothing or returns a
// non-string is an UNKNOWN observer scope, never an implicit match.
function observePidScope(reader = pidScope) {
  let value;
  try { value = typeof reader === 'function' ? reader() : reader; } catch { return null; }
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function gitLayout(cwd = process.cwd(), { fsImpl = fs } = {}) {
  let dir = real(cwd, fsImpl);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    if (fsImpl.existsSync(dotGit)) {
      let gitDir = dotGit;
      try {
        if (fsImpl.statSync(dotGit).isFile()) {
          const match = fsImpl.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)\s*$/m);
          if (!match) throw new Error('malformed .git file');
          gitDir = path.resolve(dir, match[1]);
        }
      } catch (error) { throw new Error(`cannot resolve git identity for ${dir}: ${error.message}`); }
      gitDir = real(gitDir, fsImpl);
      let commonDir = gitDir;
      const commonFile = path.join(gitDir, 'commondir');
      if (fsImpl.existsSync(commonFile)) commonDir = real(path.resolve(gitDir, fsImpl.readFileSync(commonFile, 'utf8').trim()), fsImpl);
      return { worktree: dir, gitDir, commonDir };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { worktree: real(cwd, fsImpl), gitDir: null, commonDir: null };
    dir = parent;
  }
}

// Host-shared, inline (no new require -- see tools/test-broker-protocol.js
// REQUIRED_FILES). A hermetic child's os.tmpdir() is its own disposable run root, so the
// broker directory has to come from CTM_TEST_HOST_TMPDIR when the runner set one.
function defaultBrokerDir() { return path.join(process.env.CTM_TEST_HOST_TMPDIR || os.tmpdir(), 'ctm-memda-test-slots'); }
function ownerIsValid(owner) { return Number.isInteger(owner?.pid) && owner.pid > 0 && Number.isInteger(owner?.ppid) && owner.ppid >= 0; }
// The /proc reader lives in the platform seam (packages/shared/platform/procfs.js) -- the one place this tree
// spells a kernel interface. It is loaded LAZILY so a fixture world that copies tools/ WITHOUT
// packages/shared/platform/ still runs: the require fails, the seam is absent, and parentPidOf falls back to
// its `ps` call. `undefined` = not tried yet, `null` = the seam is not reachable from this tree.
let procfsSeam;
function loadProcfsSeam() {
  if (procfsSeam === undefined) {
    try { procfsSeam = require('../packages/shared/platform/procfs.js'); }
    catch { procfsSeam = null; /* expected: a fixture world that copies tools/ without packages/shared/platform -- parentPidOf falls back to `ps` */ }
  }
  return procfsSeam;
}

// `platform` and `procParentPid` are seams for callers/tests. The default source on Linux is the
// platform seam (no subprocess at all); an injected `procParentPid` wins, and an explicitly injected
// `execFileSync` keeps the OLD ps-only path (a caller that said how to read the parent is honoured).
// A null /proc answer -- or an unreachable seam -- falls through to the bounded ps call, whose
// existing failure contract (null here) is unchanged.
function parentPidOf(pid, execFileSync, { platform, procParentPid } = {}) {
  const effectivePlatform = platform ?? (execFileSync === undefined ? process.platform : null);
  const reader = procParentPid ?? loadProcfsSeam()?.processParentPid;
  if (effectivePlatform === 'linux' && typeof reader === 'function') {
    const ppid = reader(pid);
    if (ppid !== null) return ppid;
  }
  const read = execFileSync === undefined ? childProcess.execFileSync : execFileSync;
  try { const value = Number(String(read('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim()); return Number.isInteger(value) && value >= 0 ? value : null; } catch { return null; }
}
function isDescendantOf(pid, ancestor, parentOf = parentPidOf) {
  const seen = new Set(); let current = pid;
  while (Number.isInteger(current) && current > 0 && !seen.has(current)) { if (current === ancestor) return true; seen.add(current); current = parentOf(current); }
  return false;
}
// The start-time authority. It must never hang a wrapper: every `ps` spawn is bounded by
// an explicit timeout and retried EXACTLY once, and on Linux the same answer comes from /proc with
// no subprocess at all. Both paths answer in the exact `ps -o lstart=` shape under LC_ALL=C
// TZ=UTC (`Sun Nov  9 03:12:45 2026`), because these strings are persisted in broker/registry
// records and compared against values OTHER processes read from `ps` -- a differently formatted
// answer would read as a different process.
const PROC_ROOT = '/proc';
// Linux /proc/<pid>/stat field 22 `starttime` is in USER_HZ; 100 on x86-64 and arm64.
const PROC_USER_HZ = 100;
// starttime is field 22 (1-based), and the first field after `comm` -- which may itself contain
// spaces and `)` -- is field 3, so the post-`)` token index of starttime is 22 - 3.
const PROC_STAT_STARTTIME = 22;
const PROC_STAT_AFTER_COMM = 3;
const PS_START_TIMEOUT_MS = 5000;
const PS_START_ATTEMPTS = 2; // one attempt + one retry
const START_WEEKDAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const START_MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);

// `%a %b %e %H:%M:%S %Y` in UTC -- the LC_ALL=C TZ=UTC `lstart` line, byte for byte. The caller
// floors the tick arithmetic, so the seconds are TRUNCATED here (never rounded): rounding would
// print a second ps does not.
function formatStartTime(epochSeconds) {
  const date = new Date(epochSeconds * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  const pad = (value) => String(value).padStart(2, '0');
  return `${START_WEEKDAYS[date.getUTCDay()]} ${START_MONTHS[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, ' ')} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
}

// Boot time in epoch seconds from /proc/stat's `btime` line, or null when it cannot be read or
// parsed. /proc is a per-PID-namespace view, so this is the same host boot instant `ps` uses.
function readProcBootSeconds({ procRoot = PROC_ROOT, fsImpl = fs } = {}) {
  try {
    const match = /^btime[ \t]+(\d+)[ \t]*$/m.exec(String(fsImpl.readFileSync(path.join(procRoot, 'stat'), 'utf8')));
    if (!match) return null;
    const btime = Number(match[1]);
    return Number.isSafeInteger(btime) && btime > 0 ? btime : null;
  } catch { return null; }
}

// The subprocess-free Linux answer: `btime` + `starttime` / USER_HZ, floored to the second.
// `comm` is parsed AFTER the LAST ')' because it may contain spaces and ')' of its own.
function readProcStart(pid, { procRoot = PROC_ROOT, fsImpl = fs, bootSeconds } = {}) {
  const boot = bootSeconds === undefined ? readProcBootSeconds({ procRoot, fsImpl }) : bootSeconds;
  if (boot === null) return { start: null, reason: 'proc-unreadable' };
  let stat;
  try { stat = String(fsImpl.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8')); }
  catch (error) { return { start: null, reason: error?.code === 'ENOENT' ? 'no-such-process' : 'proc-unreadable' }; }
  const close = stat.lastIndexOf(')');
  if (close < 0) return { start: null, reason: 'proc-unreadable' };
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const starttime = Number(fields[PROC_STAT_STARTTIME - PROC_STAT_AFTER_COMM]);
  if (!Number.isSafeInteger(starttime) || starttime < 0) return { start: null, reason: 'proc-unreadable' };
  const start = formatStartTime(boot + Math.floor(starttime / PROC_USER_HZ));
  return start ? { start, reason: null } : { start: null, reason: 'proc-unreadable' };
}

// A killed-for-timeout child reports ETIMEDOUT (Node's own timeout code) or the kill signal we
// asked for; anything else a spawn can throw is a plain ps failure.
function psFailureReason(error) {
  return error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM' ? 'ps-timeout' : 'ps-failed';
}

// The portable (non-Linux) answer, bounded: one `ps` under an explicit timeout, retried once.
// An EMPTY answer is terminal, not transient -- a nonexistent pid prints nothing and exits, and
// resweeping it would only double the spawn cost of every stale-record check.
function readPsStartDetailed(pid, { execFileSync = childProcess.execFileSync, timeoutMs = PS_START_TIMEOUT_MS } = {}) {
  let reason = 'ps-failed';
  for (let attempt = 0; attempt < PS_START_ATTEMPTS; attempt += 1) {
    try {
      const start = String(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      })).trim();
      if (start) return { start, reason: null };
      return { start: null, reason: 'ps-empty' };
    } catch (error) { reason = psFailureReason(error); }
  }
  return { start: null, reason };
}

// The DETAILED reader: `{ start, reason }`, where reason is null on success and otherwise names
// WHY the start time is unknown, so a refusal can say which one it was instead of "unavailable".
// `platform`, `procRoot` and `execFileSync` are injectable only so the paths can be exercised
// without a real host of that kind.
// An EXPLICITLY injected `execFileSync` is the caller saying "read the start time THIS way" and is
// honoured on every platform; /proc is only the DEFAULT Linux source, never a silent override of an
// injected reader (the broker, the registry and their tests inject one).
function processStartDetailed(pid, { platform = process.platform, execFileSync, procRoot = PROC_ROOT, fsImpl = fs, timeoutMs = PS_START_TIMEOUT_MS } = {}) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return { start: null, reason: 'no-such-process' };
  if (platform === 'linux' && execFileSync === undefined) return readProcStart(value, { procRoot, fsImpl });
  return readPsStartDetailed(value, { execFileSync: execFileSync === undefined ? childProcess.execFileSync : execFileSync, timeoutMs });
}

// The public contract every caller already relies on: a `lstart` string, or null.
// An injected reader wins here too; with no reader, the platform's default source is used.
function processStart(pid, execFileSync) { return processStartDetailed(pid, execFileSync === undefined ? {} : { execFileSync }).start; }
// The BATCH form of the same authority. Off Linux, ONE `ps` answers for every
// candidate pid instead of one spawn each: a `ps` spawn is expensive, so a full sweep would cost
// seconds of every runner start.
// The process table snapshot is the same `lstart` column in the same pinned locale/TZ,
// so the batch and the single-pid call answer with byte-identical strings (asserted by
// tests/test-run-tmpdir-ownership.test.js on whichever host runs it).
// With no injected reader on Linux it reads each pid's /proc entry instead (no subprocess
// at all), under the same rules as processStartDetailed: bounded `ps` (timeout + one retry)
// elsewhere, and an explicitly injected reader always wins over the /proc default.
// An EMPTY map means "no start time could be read" -- the same signal a null
// processStart carries -- so every caller falls back to the bare liveness probe and
// fails closed.
function processStarts(pids, execFileSync, { platform = process.platform, procRoot = PROC_ROOT, fsImpl = fs, timeoutMs = PS_START_TIMEOUT_MS } = {}) {
  const wanted = new Set([...(pids || [])].map((pid) => String(pid)));
  const starts = new Map();
  if (!wanted.size) return starts;
  if (platform === 'linux' && execFileSync === undefined) {
    const boot = readProcBootSeconds({ procRoot, fsImpl });
    if (boot === null) return starts;
    for (const raw of wanted) {
      const pid = Number(raw);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const { start } = readProcStart(pid, { procRoot, fsImpl, bootSeconds: boot });
      if (start) starts.set(pid, start);
    }
    return starts;
  }
  const reader = execFileSync === undefined ? childProcess.execFileSync : execFileSync;
  let output = null;
  for (let attempt = 0; attempt < PS_START_ATTEMPTS && output === null; attempt += 1) {
    try {
      output = String(reader('ps', ['-A', '-o', 'pid=,lstart='], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }));
    } catch { /* retry once; then the empty map below = fail closed, as with processStart's null */ }
  }
  if (output === null) return starts;
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!match || !wanted.has(match[1])) continue;
    starts.set(Number(match[1]), match[2]);
  }
  return starts;
}
function contextFile(dir, runId) { return path.join(dir, 'contexts', `${runId}.json`); }
function pruneContexts(dir, { fsImpl = fs, kill = process.kill, limit = 32, cursor, maxEntries = 8192, pidScope: scopeReader = pidScope } = {}) {
  const currentScope = observePidScope(scopeReader);
  const base = path.join(dir, 'contexts');
  const names = [];
  let handle;
  try {
    handle = fsImpl.opendirSync(base);
    // Bound directory reads as well as liveness probes; never load/sort an
    // unbounded directory just to inspect a small batch.
    for (let reads = 0; reads < maxEntries; reads += 1) {
      const entry = handle.readSync();
      if (!entry) break;
      if (entry.isFile() && entry.name.endsWith('.json')) names.push(entry.name);
    }
  } catch { return 0; }
  finally { try { handle?.closeSync(); } catch { /* diagnostic cleanup only */ } }
  if (!names.length) return 0;
  names.sort();
  const cursorPath = path.join(base, '.prune-cursor');
  let last = '';
  try { last = fsImpl.readFileSync(cursorPath, 'utf8').trim(); } catch { /* first scan */ }
  let start = cursor === undefined ? names.findIndex(name => name > last) : Math.abs(Number(cursor) || 0) % names.length;
  if (start < 0) start = 0;
  const selected = Array.from({ length: Math.min(limit, names.length) }, (_, i) => names[(start + i) % names.length]);
  let removed = 0;
  for (const name of selected) {
    const file = path.join(base, name); const value = readContext(file, fsImpl); const owner = value?.rootOwner;
    if (!ownerIsValid(owner) || !owner.start) continue;
    // A scope that is not provably ours (foreign, Linux legacy, unknown current)
    // is retained WITHOUT a kill probe -- ESRCH observed in another namespace is not
    // evidence that the recorded process is dead.
    if (!samePidScope(currentScope, owner.pidScope)) continue;
    let dead = false;
    try { kill(owner.pid, 0); } catch (error) { dead = error?.code === 'ESRCH'; }
    if (!dead) continue;
    try { fsImpl.rmSync(file); removed += 1; } catch { /* retain on uncertainty */ }
  }
  // The cursor survives short-lived registrar CLI processes. Atomic replacement
  // makes concurrent cleanup advisory rather than a source of invalid JSON.
  const tmp = `${cursorPath}.${process.pid}.${nonce()}.tmp`;
  try { fsImpl.writeFileSync(tmp, selected.at(-1)); fsImpl.renameSync(tmp, cursorPath); }
  catch { /* failure to advance cannot authorize deletion */ }
  finally { try { fsImpl.rmSync(tmp, { force: true }); } catch { /* own scratch */ } }
  return removed;
}

// A persisted context is decoded through the ONE codec, so an unsupported
// envelope (a future version, another kind, a torn payload) reads as "no context" here
// exactly as an unreadable file does. A flat legacy record still reads as itself.
function readContext(file, fsImpl = fs) { try { return decodeBrokerRecord(JSON.parse(fsImpl.readFileSync(file, 'utf8')), 'context'); } catch { return null; } }

// The LANDING ROLE recorded on the context REGISTERED under `runId`, or null. The
// registered record is the single source of a run's identity, so a broker whose owner record carries
// no role (tools/test-runner-adapter/parts/02-read-delegated.js builds one from the resolved context
// without copying `role` onto the owner) inherits the role its context registered -- never a LESSER
// one. A verifier's ctm-changed phase child can run with LAND_JOB_KIND=verifier and an inherited
// context whose role WAS 'verifier', yet its wait lines read `role session`, because the runner's
// owner object never carried the role onto the row. An
// unknown/unregistered runId, an unreadable record, or a non-string/empty role is null -- an
// ordinary tenant, never a guessed landing one.
function roleOfRegisteredContext(dir, runId, fsImpl = fs) {
  if (typeof dir !== 'string' || dir.length === 0 || typeof runId !== 'string' || runId.length === 0) return null;
  let record = null;
  try { record = readContext(contextFile(dir, runId), fsImpl); } catch { return null; }
  return record && typeof record.role === 'string' && record.role ? record.role : null;
}
// The FAMILY recorded on the context REGISTERED under `runId`, or null -- the same
// single-source-of-identity rule as roleOfRegisteredContext above: a runner that builds its broker
// owner WITHOUT copying the context's `family` (tools/test-runner-adapter/parts/02-read-delegated.js)
// still inherits the run's family, never a weaker identity. An unknown/unregistered runId, an
// unreadable record, or a non-string/empty value is null -- an ordinary tenant, never a guessed one.
function familyOfRegisteredContext(dir, runId, fsImpl = fs) {
  if (typeof dir !== 'string' || dir.length === 0 || typeof runId !== 'string' || runId.length === 0) return null;
  let record = null;
  try { record = readContext(contextFile(dir, runId), fsImpl); } catch { return null; }
  return record && typeof record.family === 'string' && record.family ? record.family : null;
}
function validContext(value) {
  return !!value && value.version === CONTEXT_VERSION && value.protocolVersion === PROTOCOL_VERSION
    && typeof value.brokerDir === 'string' && path.isAbsolute(value.brokerDir) && /^[a-f0-9]{64}$/.test(value.tenantId || '')
    && /^[a-f0-9]{32}$/.test(value.runId || '') && /^[a-f0-9]{32}$/.test(value.nonce || '')
    // The landing role is ADDITIVE. A context written before this field existed reads as
    // `undefined` -- an ordinary tenant, exactly how it behaved then -- and a malformed value is
    // refused rather than silently treated as a session.
    && (value.role === undefined || value.role === null || typeof value.role === 'string')
    // The gate-run FAMILY is additive in the same way -- an older context reads as
    // `undefined` (no family), and a malformed value is refused.
    && (value.family === undefined || value.family === null || typeof value.family === 'string')
    && ownerIsValid(value.rootOwner) && typeof value.rootOwner.start === 'string' && value.rootOwner.start.length > 0 && /^[a-f0-9]{32}$/.test(value.rootOwner.nonce || '');
}
function inheritedContext(env, owner, options = {}) {
  const raw = env?.[CONTEXT_ENV];
  if (!raw) return null;
  let value; try { value = JSON.parse(raw); } catch { throw new Error('invalid inherited broker context'); }
  if (!validContext(value) || env[DIR_ENV] !== value.brokerDir || String(env[PROTOCOL_ENV] || '') !== String(PROTOCOL_VERSION)) throw new Error('invalid inherited broker context');
  // Compare domains BEFORE any liveness or ancestry probe. The current scope is
  // observed by this process, never taken from the inherited record.
  if (!samePidScope(options.currentPidScope, value.rootOwner.pidScope)) throw new Error('inherited broker context PID scope does not match this process');
  const ancestry = options.isDescendantOf || isDescendantOf;
  const currentStart = (options.processStart || processStart)(value.rootOwner.pid);
  if (!currentStart || currentStart !== value.rootOwner.start) throw new Error('inherited broker context root owner is unavailable');
  if (!ownerIsValid(owner) || !ancestry(owner.pid, value.rootOwner.pid)) throw new Error('inherited broker context owner is not descended from its origin');
  const persisted = readContext(contextFile(value.brokerDir, value.runId), options.fsImpl || fs);
  const fields = ['version', 'protocolVersion', 'brokerDir', 'tenantId', 'runId', 'parentRunId', 'rootOwner', 'nonce', 'originWorktree', 'policyGeneration', 'role', 'family'];
  if (!persisted || fields.some(key => JSON.stringify(persisted[key]) !== JSON.stringify(value[key]))) throw new Error('inherited broker context is not registered');
  return { ...persisted, testedWorktree: options.testedWorktree ? real(options.testedWorktree, options.fsImpl || fs) : gitLayout(options.cwd || process.cwd(), { fsImpl: options.fsImpl || fs }).worktree };
}

function registerBrokerContext({ cwd = process.cwd(), env = process.env, owner = { pid: process.pid, ppid: process.ppid }, brokerDir, testedWorktree, fsImpl = fs, isDescendantOf: ancestry, processStart: startOf = processStart, processStartDetailed: startDetailOf = processStartDetailed, pidScope: scopeReader = pidScope } = {}) {
  // Observe our own domain exactly once, BEFORE any mutation. An UNKNOWN observer
  // scope refuses registration rather than persisting a record whose owner could never
  // be proven dead.
  const currentScope = observePidScope(scopeReader);
  if (!currentScope) throw new Error('broker context requires a known PID scope (this process cannot observe its own PID namespace)');
  const inherited = inheritedContext(env, owner, { fsImpl, isDescendantOf: ancestry, processStart: startOf, cwd, testedWorktree, currentPidScope: currentScope });
  if (inherited) return inherited;
  const ownerStart = ownerIsValid(owner) ? startOf(owner.pid) : null;
  if (!ownerIsValid(owner) || !ownerStart || !(ancestry || isDescendantOf)(process.pid, owner.pid)) {
    // Name WHY the owner's start time is missing instead of only that it is: an interrupted read
    // (a timed-out `ps`, an unreadable /proc entry) and a genuinely absent process are different
    // events, and the caller cannot tell them apart from "unavailable".
    let reason = null;
    if (ownerIsValid(owner) && !ownerStart) {
      try { reason = startDetailOf(owner.pid)?.reason || null; } catch { reason = null; }
    }
    throw new Error(`broker context requires a live self-or-ancestor owner pid and ppid${reason ? ` (start time unreadable: ${reason})` : ''}`);
  }
  // The reader is passed through as a constant so pruning compares against the scope
  // read above instead of re-observing the host.
  pruneContexts(path.resolve(brokerDir || env?.[DIR_ENV] || defaultBrokerDir()), { fsImpl, processStart: startOf, pidScope: () => currentScope });
  const layout = gitLayout(cwd, { fsImpl });
  const stable = layout.commonDir && layout.gitDir ? `${layout.commonDir}\n${layout.gitDir}` : `standalone\n${layout.worktree}`;
  const dir = path.resolve(brokerDir || env?.[DIR_ENV] || defaultBrokerDir());
  const context = {
    version: CONTEXT_VERSION, protocolVersion: PROTOCOL_VERSION, brokerDir: dir,
    tenantId: sha(stable), runId: nonce(), parentRunId: null,
    rootOwner: { pid: owner.pid, ppid: owner.ppid, start: startOf(owner.pid), nonce: nonce(), pidScope: currentScope }, nonce: nonce(),
    originWorktree: layout.worktree, testedWorktree: testedWorktree ? real(testedWorktree, fsImpl) : layout.worktree,
    policyGeneration: 1,
    // The landing role is part of the REGISTERED identity, so a child that inherits this
    // context (CTM_TEST_BROKER_CONTEXT) keeps its origin's role without a second source of truth.
    role: landingRoleOf(env),
    // The gate-run FAMILY, registered the same way -- one id per run, inherited by every
    // phase's broker through CTM_TEST_BROKER_CONTEXT (see familyOf / familyOfRegisteredContext).
    family: familyOf(env),
  };
  fsImpl.mkdirSync(path.join(dir, 'contexts'), { recursive: true });
  const target = contextFile(dir, context.runId);
  const stage = fsImpl.mkdtempSync(path.join(dir, 'contexts', '.context-'));
  try { fsImpl.writeFileSync(path.join(stage, 'record.json'), JSON.stringify(encodeBrokerRecord(context, 'context'))); fsImpl.renameSync(path.join(stage, 'record.json'), target); }
  finally { try { fsImpl.rmSync(stage, { recursive: true, force: true }); } catch {} }
  return context;
}
function resolveBrokerContext(options = {}) { return registerBrokerContext(options); }
function contextEnv(context) { if (!validContext(context)) throw new Error('invalid broker context'); return { [CONTEXT_ENV]: JSON.stringify(context), [DIR_ENV]: context.brokerDir, [PROTOCOL_ENV]: String(PROTOCOL_VERSION) }; }

if (require.main === module) {
  const args = process.argv.slice(2); const option = (name) => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
  if (args[0] !== 'register') { process.stderr.write('usage: test-broker-context.js register --cwd <dir> --owner-pid <pid> --owner-ppid <ppid> [--tested-worktree <dir>]\n'); process.exit(64); }
  try {
    const context = registerBrokerContext({ cwd: option('--cwd') || process.cwd(), testedWorktree: option('--tested-worktree') || undefined, owner: { pid: Number(option('--owner-pid')), ppid: Number(option('--owner-ppid')) } });
    process.stdout.write(`${JSON.stringify(context)}\n`);
  } catch (error) { process.stderr.write(`[broker-context] ${error.message}\n`); process.exit(1); }
}

// --- The broker's GRANT LOG, and the landing-slot reading over it ----------------------
//
// The broker appends ONE row per grant and per release to `<brokerDir>/grant-log/<YYYY-MM-DD>.jsonl`
// (tools/test-slot-broker/init/02.js#_logSlotEvent):
//
//   { at, event: 'grant'|'release', role, tenantId, runId, pid, cpuSlots, leaseId,
//     waitMs?,        // grants only: how long the public acquire waited
//     reason? }       // releases only: 'reaped' when the holder died and the broker reclaimed it
//
// The reader and the summary live HERE, beside `defaultBrokerDir` -- the one authority for where that
// directory is -- so `land stats` finds exactly the directory the broker writes. They were moved out
// of packages/ctm/lib/landing/stats.js: that file is at its
// 1500-line cap. This module keeps its builtin-only dependency set: no packages/ctm module is
// loaded from here.
const GRANT_LOG_DIR = 'grant-log';
const GRANT_DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** The broker's grant-log directory, or null when this tree carries no broker directory at all. */
function defaultGrantLogDir() {
  const dir = defaultBrokerDir();
  return typeof dir === 'string' && dir.length > 0 ? path.join(dir, GRANT_LOG_DIR) : null;
}

// The broker's EXISTING lease ceiling (the constructor's own default). It lives HERE because both
// sides already share this module -- the broker requires it (its queue codec, its context reader) --
// and a constant reached by requiring the broker FROM here would close a cycle. `tools/test-slot-broker
// /init/02.js` reads it from this module, so there is exactly one copy of the number.
const DEFAULT_MAX_LEASE_AGE_MS = 7_200_000;

/** The broker's lease ceiling. Named accessor so a reader does not import the constant for nothing. */
function maxLeaseAgeMs() { return DEFAULT_MAX_LEASE_AGE_MS; }

// ---------------------------------------------------------------------------------------------------
// The COOPERATIVE background-residency cap.
//
// Bound residency cooperatively: while a verifier row is waiting, the broker refuses to renew a
// background or nightly lease held past a cap, with the cap set from measured nightly phase durations
// rather than a guess. The holder releases the lease at its next check-in, with no signal sent: a
// running nightly is never cancelled or signalled, and its dirs are never touched.
//
// The cap is derived read-only from the broker's own grant log. The `cpuSlots == 3` browser vector
// (the nightly render's, and the ONLY class with a multi-hour p90) is BIMODAL -- its p50 is seconds
// and its p90 hours -- so the mean describes nothing real, and a cap at the median long hold would
// not release a blocked verify. 30 min bounds a waiting verify while staying comfortably inside the
// shortest observed long hold. Its cost is bounded by construction: it only ever bites while a
// verifier waits. Do NOT change this silently -- its price is nightly work discarded per verify, so a
// different value is a different trade-off, not a tuning knob.
const DEFAULT_BACKGROUND_RESIDENCY_CAP_MS = 1_800_000;

/** The cooperative background-residency cap (ms). Named accessor, like maxLeaseAgeMs(). */
function backgroundResidencyCapMs() { return DEFAULT_BACKGROUND_RESIDENCY_CAP_MS; }

// The refusal is DELIVERED, never enforced by force. The broker publishes one small
// intent file per yielding TENANT in its OWN directory -- the same cooperative pattern it already
// uses for `.admission-cancel-<id>` (tools/test-slot-broker/init/02.js#_cancelQueuedRequest). It never
// sends a signal, never reaps, never deletes or rewrites the holder's claim directory and never
// touches its artifacts. The HOLDER reads the intent at its next check-in -- its next acquisition
// through this same broker -- and releases the host itself. A holder that never checks in keeps its
// lease until the EXISTING ceiling above (DEFAULT_MAX_LEASE_AGE_MS, 2 h); this cap is NOT a hard
// bound on an in-flight holder, and nothing here may be read as one.
const YIELD_INTENT_PREFIX = 'yield-';

/** The broker-owned intent path for one yielding tenant. Never a holder-owned path. */
function yieldIntentPath(dir, tenantId) { return path.join(dir, `${YIELD_INTENT_PREFIX}${tenantId}`); }

/** True for a directory entry named as a yield intent (the caller already listed the broker dir). */
function isYieldIntentName(name) { return typeof name === 'string' && name.startsWith(YIELD_INTENT_PREFIX); }

/**
 * The ONE renewal-refusal decision, and it is pure -- no I/O and no environment
 * read (`enabled` is the caller's single read of the verifier-priority switch, tools/test-admission-policy.js
 * #brokerPriorityEnabled), so the same inputs always answer the same way in a test.
 *
 * It refuses renewal iff ALL of: the switch is on; a REQUESTED, non-stale `verifier` row is waiting;
 * the claim is a BACKGROUND one (`claim.background === true` -- the field stamped on the broker
 * OWNER and on the queue ROW, now stamped onto the physical claim as well, see
 * tools/test-slot-broker/init/02.js#_claimDir); and the claim's own age exceeds the cap.
 */
function backgroundLeaseYieldRefused({ claim, now, verifierWaiting, capMs = DEFAULT_BACKGROUND_RESIDENCY_CAP_MS, enabled = true }) {
  if (!enabled || !verifierWaiting || !claim || claim.background !== true || typeof claim.since !== 'string') return null;
  const since = Date.parse(claim.since);
  if (!Number.isFinite(since)) return null;
  const ageMs = now - since;
  if (!(ageMs > capMs)) return null;
  return { tenantId: typeof claim.tenantId === 'string' && claim.tenantId ? claim.tenantId : null, requestId: claim.requestId || null, ageMs, capMs };
}

/** Publish (idempotently) one tenant's yield intent. Returns true only when this call created it. */
function publishBackgroundYield(dir, tenantId, payload = {}, fsImpl = fs) {
  if (typeof dir !== 'string' || !dir || typeof tenantId !== 'string' || !tenantId) return false;
  const file = yieldIntentPath(dir, tenantId);
  try {
    if (fsImpl.existsSync(file)) return false;
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.writeFileSync(file, JSON.stringify({ version: 1, tenantId, ...payload }));
    return true;
  } catch {
    /* expected: a broker directory this process cannot write is a refusal it cannot deliver -- the
       holder simply keeps its lease (nobody is signalled, nothing is evicted) and the next
       transaction retries, exactly as a lost `.admission-cancel-<id>` intent behaves */
    return false;
  }
}

/** Withdraw one tenant's intent. Returns true only when a standing file was actually removed. */
function clearBackgroundYield(dir, tenantId, fsImpl = fs) {
  if (typeof dir !== 'string' || !dir || typeof tenantId !== 'string' || !tenantId) return false;
  const file = yieldIntentPath(dir, tenantId);
  try {
    if (!fsImpl.existsSync(file)) return false;
    fsImpl.rmSync(file, { force: true });
    return true;
  } catch { return false; }
}

/**
 * Read a tenant's pending yield intent, or null. An intent older than `maxAgeMs` (default: the cap)
 * is EXPIRED and removed -- it described a verifier wait that is long over, and honouring it would
 * let one contended minute yield a nightly hour later. `consume` additionally removes a live intent,
 * which is what the holder's own check-in does (the refusal is delivered exactly once).
 */
function readBackgroundYield(dir, tenantId, { fsImpl = fs, now = Date.now(), maxAgeMs = DEFAULT_BACKGROUND_RESIDENCY_CAP_MS, consume = false } = {}) {
  if (typeof dir !== 'string' || !dir || typeof tenantId !== 'string' || !tenantId) return null;
  const file = yieldIntentPath(dir, tenantId);
  let raw;
  try { raw = fsImpl.readFileSync(file, 'utf8'); } catch { return null; }
  let intent = null;
  try { intent = JSON.parse(raw); } catch { intent = null; }
  const at = Date.parse(intent && intent.at);
  if (!Number.isFinite(at) || !(now - at <= maxAgeMs)) { clearBackgroundYield(dir, tenantId, fsImpl); return null; }
  if (consume) clearBackgroundYield(dir, tenantId, fsImpl);
  return intent;
}

/**
 * The ONE pass the broker's fair transaction runs. It takes the live CLAIMS and the
 * intent NAMES the transaction has ALREADY listed (so it adds no directory read of its own) and
 * returns which tenants must yield. `dir` is the broker's own directory; nothing outside it is
 * written, and no holder-owned path is ever touched.
 */
function backgroundYieldPass({ dir, fsImpl = fs, claims = [], intentNames = [], now = Date.now(), verifierWaiting = false, capMs = DEFAULT_BACKGROUND_RESIDENCY_CAP_MS, enabled = true }) {
  const tenants = [];
  let published = 0;
  for (const claim of Array.isArray(claims) ? claims : []) {
    const refused = backgroundLeaseYieldRefused({ claim, now, verifierWaiting, capMs, enabled });
    if (!refused || !refused.tenantId) continue;
    tenants.push(refused);
    if (publishBackgroundYield(dir, refused.tenantId, { at: new Date(now).toISOString(), phase: typeof claim.phase === 'string' ? claim.phase : null, requestId: refused.requestId, ageMs: refused.ageMs, capMs: refused.capMs }, fsImpl)) published += 1;
  }
  // The refusal is scoped to "while a verifier waits", never a standing residency limit: once
  // no verifier row waits, every outstanding intent is withdrawn, so a verifier that finished before
  // a holder's next check-in costs the nightly nothing.
  if (!verifierWaiting) for (const name of Array.isArray(intentNames) ? intentNames : []) clearBackgroundYield(dir, name.slice(YIELD_INTENT_PREFIX.length), fsImpl);
  return { tenants, published };
}

/**
 * The coded outcome a YIELDING holder reports. It carries the ordinary shared admission code
 * prefix, so every existing catch site (isAdmissionError/ADMISSION_EXIT_CODE = 3, recorded by the
 * nightly receipt as INCONCLUSIVE rather than FAIL) already reports it correctly -- a yield is the
 * host being given to a verify, not a test failure.
 */
function backgroundYieldError({ tenantId = null, phase = null, requestId = null, ageMs = null, capMs = DEFAULT_BACKGROUND_RESIDENCY_CAP_MS } = {}) {
  const error = new Error(`HostSlotBroker: a background lease older than the ${Math.round(capMs / 1000)}s residency cap is refused renewal while a verifier waits (tenant ${tenantId || 'unknown'})`);
  error.code = 'TEST_RESOURCE_ADMISSION_YIELDED';
  Object.defineProperty(error, 'details', { value: { tenantId, phase, requestId, ageMs, capMs, reason: 'background-residency-cap' } });
  return error;
}

/**
 * Only the day files the window can hold are read. `since` is the report
 * window's start (an ISO instant, or null for the whole history); a file dated before that day is
 * skipped, so a month-old log costs nothing to report on. A null/absent directory reads as an empty
 * log (never a throw).
 */
async function readGrantLog(dir, { since = null } = {}) {
  if (typeof dir !== 'string' || dir.length === 0) return [];
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (error) {
    /* expected: no broker has ever written a grant log on this host (or the broker dir lives
       elsewhere) -- "no log" is the correct reading and the caller reports null */
    return [];
  }
  const sinceMs = since ? Date.parse(since) : NaN;
  const sinceDay = Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString().slice(0, 10) : null;
  const rows = [];
  for (const name of names.filter((entry) => GRANT_DAY_FILE_RE.test(entry)).sort()) {
    if (sinceDay !== null && name.slice(0, 10) < sinceDay) continue;
    let text;
    try {
      text = await fs.promises.readFile(path.join(dir, name), 'utf8');
    } catch (error) {
      /* expected: the day file vanished between readdir and read (a test cleanup) -- its rows are
         simply absent, exactly as an unreadable metrics file is treated */
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (error) {
        /* expected: torn trailing line -- the log is append-only, one JSON object per line */
        continue;
      }
      if (row && typeof row === 'object') rows.push(row);
    }
  }
  rows.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  return rows;
}

function percentileOf(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

// The one sample array below is a CALLER's rows -- for `land stats` the whole host grant log, which is
// cumulative (millions of lines and climbing on a busy host). V8 bounds a call's argument count
// (~125,975 on this platform), so `Math.max(...values)` throws "Maximum call stack size exceeded" once
// the log is big enough, and the whole report degrades to an error envelope. Fold instead: no argument
// list, so no ceiling. `null` for an empty input, exactly as the guarded spread form was.
function maxOf(values) {
  let max = null;
  for (const value of values) if (max === null || value > max) max = value;
  return max;
}

/**
 * The landing slot section, over the grant/release rows in the window.
 * `null` when no landing lease is measurable (no log, no landing work, or only rows a pre-`leaseId`
 * writer left behind) -- never a fabricated zero.
 *
 * Concurrency is OPEN leases: a grant opens `cpuSlots` under its `leaseId`, a release or a reap row
 * closes what it names, and a lease no row ever closed stops counting `maxLeaseAgeMs` after its own
 * `at` (the broker's existing ceiling, imported rather than copied). Rows without a `leaseId` cannot
 * be attributed to a lease and are ignored for concurrency.
 */
function slotsFrom(rows, { since = null, maxLeaseAge = null } = {}) {
  const sinceMs = since ? Date.parse(since) : NaN;
  const events = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.role && typeof row.leaseId === 'string' && row.leaseId
      && (row.event === 'grant' || row.event === 'release')
      && (!Number.isFinite(sinceMs) || (Number.isFinite(Date.parse(row.at)) && Date.parse(row.at) >= sinceMs)));
  if (!events.length) return null;
  // Read the ceiling only when there is something to measure: a report over an empty log never loads
  // the broker module just to discover it has nothing to expire.
  const ceiling = Number.isSafeInteger(maxLeaseAge) && maxLeaseAge > 0 ? maxLeaseAge : maxLeaseAgeMs();
  const open = new Map();
  const concurrent = [];
  const waits = [];
  let earliest = null;
  const expire = (atMs) => {
    if (!Number.isSafeInteger(ceiling)) return;
    for (const [leaseId, lease] of [...open]) {
      if (Number.isFinite(atMs) && lease.at !== null && atMs - lease.at >= ceiling) open.delete(leaseId);
    }
  };
  const held = () => [...open.values()].reduce((sum, lease) => sum + lease.cpuSlots, 0);
  for (const row of events) {
    const cpuSlots = Number.isSafeInteger(row.cpuSlots) && row.cpuSlots > 0 ? row.cpuSlots : 1;
    const atMs = Date.parse(row.at);
    if (row.event === 'grant') {
      const previous = open.get(row.leaseId);
      open.set(row.leaseId, { at: Number.isFinite(atMs) ? atMs : null, cpuSlots: (previous ? previous.cpuSlots : 0) + cpuSlots });
      if (typeof row.waitMs === 'number' && Number.isFinite(row.waitMs) && row.waitMs >= 0) waits.push(row.waitMs);
    } else {
      const lease = open.get(row.leaseId);
      if (lease) {
        const remaining = lease.cpuSlots - cpuSlots;
        if (remaining > 0) lease.cpuSlots = remaining;
        else open.delete(row.leaseId);
      }
    }
    expire(atMs);
    concurrent.push(held());
    if (earliest === null || String(row.at) < earliest) earliest = String(row.at);
  }
  return {
    landingP90Concurrent: percentileOf(concurrent, 0.9),
    landingMaxConcurrent: maxOf(concurrent),
    landingWaitP90Ms: percentileOf(waits, 0.9),
    samples: events.length,
    since: earliest,
  };
}

module.exports = { CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV, CONTEXT_VERSION, PROTOCOL_VERSION, BROKER_RECORD_VERSION, BROKER_RECORD_KINDS, brokerFormatNewer, brokerFormatNewerError, encodeBrokerRecord, decodeBrokerRecord, gitLayout, isDescendantOf, parentPidOf, processStart, processStartDetailed, processStarts, pidScope, samePidScope, observePidScope, pruneContexts, validContext, contextEnv, resolveBrokerContext, registerBrokerContext,
  // The ONE role reader and the ONE broker-directory authority (the grant log lives
  // under it, and `land stats` must find the same directory the broker writes).
  landingRoleOf, defaultBrokerDir,
  // The role recorded on a REGISTERED context, read by (dir, runId) -- the fallback the
  // broker stamps onto its queue rows when its owner record carries no role.
  roleOfRegisteredContext,
  // The gate-run FAMILY -- read from the env at registration (familyOf) and, like `role`,
  // from the registered context record (familyOfRegisteredContext) when a broker owner carries none.
  familyOf, familyOfRegisteredContext,
  // The grant-log reader and the landing-slot summary over it.
  GRANT_LOG_DIR, readGrantLog, defaultGrantLogDir, slotsFrom, maxLeaseAgeMs, DEFAULT_MAX_LEASE_AGE_MS,
  // The cooperative background-residency cap, its ONE refusal decision, and the
  // intent files the broker publishes into its OWN directory for a holder to read at its next check-in.
  DEFAULT_BACKGROUND_RESIDENCY_CAP_MS, backgroundResidencyCapMs, YIELD_INTENT_PREFIX, yieldIntentPath, isYieldIntentName, backgroundLeaseYieldRefused, publishBackgroundYield, clearBackgroundYield, readBackgroundYield, backgroundYieldPass, backgroundYieldError };
