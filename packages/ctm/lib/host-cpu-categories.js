'use strict';

// The pure half of `host_samples.cpuByCategory`. lib/host-stats.js takes ONE async `ps -axo pid=,ppid=,time=,command=`
// snapshot per resource tick; this module turns two consecutive snapshots into "cores used per process
// category over the interval".
//
// Method (NOT instantaneous %CPU, which is a decayed average that overcounts
// short-lived children and misses processes that exited between samples):
//   1. `ps -o time` prints each process's CUMULATIVE cpu time ([[dd-]hh:]mm:ss[.ss]); parsePsTime
//      converts it to ms.
//   2. The delta between two snapshots is that interval's CPU consumption, per pid, in ms.
//      A pid with no previous entry (started since the last sample) counts its FULL cumulative time
//      (an accepted simplification: the process started inside the interval, so its whole
//      life is inside the interval). A pid that exited between samples is GONE from the snapshot and
//      its last interval's consumption is lost — a documented, bounded undercount, never a wrong
//      number (it is dropped, and the missing ms are visible as a small shortfall in the census check).
//   3. cpuMs / intervalMs = cores used, per category, 2 decimals.
//
// Every function here is pure and sync: no I/O, no clock, no process launch, no throw on hostile
// input (a malformed line is skipped). The caller owns the single `ps` launch and passes its args.
//
// Classification: a process's OWN command decides; the table below orders the own-command rules
// (highest first). A process with no own match inherits from its NEAREST matched ancestor, and an
// unmatched strict descendant of the sampler is ctmChildren (classifyProcesses walks the ppid chain
// inside one snapshot):
//
//   rank  category       matched by
//   0     ctmPrimary     the sampler's own pid (opts.selfPid)
//   1     ctmChildren    an unmatched strict descendant of selfPid (no own match; nearest is selfPid)
//   2     tests          node test runners / test-gate / run-test-suite / landing-gate processes
//   3     ctmDev         a CTM server process (`server.js`) that is NOT selfPid — dev/test instances
//   4     agentCli       the claude / codex CLIs and their descendants, not otherwise classified
//   5     chrome         Google Chrome and its helpers
//   6     windowServer   macOS WindowServer (compositing)
//   7     security       security-agent process names, matched by SECURITY_RE below
//   8     other          everything else
//
// So a claude CLI or a test run started by this CTM stays agentCli / tests (as the split reports),
// while the git/ps children of this CTM, and those CLIs' own unmatched tool children, inherit.

const MAX_ANCESTRY_DEPTH = 64;
// A ps snapshot is normally ~1,000 lines; the cap only bounds a pathological or hostile output that
// would otherwise be far larger than any real snapshot.
const MAX_ROWS = 20_000;

// Exact argv: `=` suffixes suppress the header row, `command` is last so it may contain
// spaces. 5 s bounded, generous maxBuffer — the same shape the module's other probes use.
const PS_ARGS = Object.freeze(['-axo', 'pid=,ppid=,time=,command=']);
const PS_TIMEOUT_MS = 5000;
const PS_MAX_BUFFER = 8 * 1024 * 1024;

/** Highest-precedence first. Index in this array IS the rank used by classifyProcesses. */
const PRECEDENCE = Object.freeze([
  'ctmPrimary',
  'ctmChildren',
  'tests',
  'ctmDev',
  'agentCli',
  'chrome',
  'windowServer',
  'security',
  'other',
]);
const RANK = new Map(PRECEDENCE.map((category, index) => [category, index]));

// --- own-command matchers (documented below; the ancestry walk handles "and their descendants") ---
//
// Two shapes, both deliberately narrow:
//   * NAME rules run against the process's EXECUTABLE TOKENS — argv[0]'s basename plus argv[1]'s when
//     argv[0] is an interpreter — never the whole command line. That distinction is load-bearing: a
//     `claude -p --allowedTools … packages/ctm/server.js …` process carries "server.js" in its
//     ARGS and must classify as agentCli, not ctmDev, and every worktree path contains `.claude`
//     (so there is no substring rule on `.claude`).
//   * PREFIX rules are anchored to the START of the command, for the cases a whitespace split cannot
//     reach: macOS executable paths with spaces ("Google Chrome.app", "Application Support") and the
//     rewritten process.title ("Coding Task Manager dev-0000"), which replaces the argv entirely.

// Interpreters whose argv[1] is a program name rather than an option.
const INTERPRETER_NAMES = /^(?:node|nodejs|npx|bun|deno|bash|sh|zsh|dash)$/;
// "Local test runs": the brokered runner, the commit gate, the deflake/nightly harnesses.
const TEST_RUNNER_NAMES = /^(?:run-test-suite\.js|test-gate\.sh|deflake\.js|deflake\.sh|nightly-gate\.sh|node-nightly-gate\.js)$/;
// Both CTM and its test launcher REWRITE process.title (lib/process-title.js, bin/run-test-suite.js
// :544), so `ps -o command=` shows the title INSTEAD of the argv — and the title contains spaces and
// loses the script name. These prefix rules recover what the argv rules can no longer see.
const TEST_TITLE_RE = /^ctm-test\b/;
const CTM_TITLE_RE = /^Coding Task Manager(?:\s|$)/;
const CTM_LEGACY_TITLE_RE = /^ctm-(?:dev|badge|test)\b/;
// "Dev/test CTM instances" (and the primary's own server): a CTM process runs `node server.js`.
const CTM_SERVER_NAME = /^server\.js$/;
// "Agent CLIs (claude/codex)": the executable, and nothing else.
const AGENT_CLI_NAMES = /^(?:claude|codex)(?:$|[-.])/;
// "Chrome": the app binary and every `Google Chrome Helper …` renderer/gpu/utility process.
// macOS executable paths contain spaces ("Google Chrome.app", "Application Support"), so the three
// rules below are anchored to the COMMAND START (argv[0]'s path region) rather than to a whitespace
// token — a whitespace split would give "Google" for `/Applications/Google Chrome.app/…`.
const APP_LAUNCH_RE = /^(?:[^\s]*\/)?(?:Google Chrome|Chromium)/;
// "WindowServer".
const WINDOW_SERVER_RE = /^(?:[^\s]*\/)?WindowServer(?:\s|$)/;
// Security agents: match their process names, never a bare `/traps/` path fragment. Last of the
// own-command rules, so it can only ever claim a process nothing else claimed (rank 7, above `other`).
const SECURITY_RE = /santad|santablock|santactl|com\.google\.santa|cortex-xdr|Cortex XDR|\bTraps\b|\btrapsd\b/i;

/**
 * `ps -o time` cumulative CPU time → milliseconds, or `null` for anything that is not the shape
 * `[[dd-]hh:]mm:ss[.ss]`. Examples: `0:01.50` → 1500, `12:34.00` → 754000, `01:02:03` → 3723000,
 * `2-03:04:05` → 183845000.
 */
function parsePsTime(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  let rest = text;
  let days = 0;
  const dayMatch = /^(\d+)-/.exec(rest);
  if (dayMatch) {
    days = Number(dayMatch[1]);
    rest = rest.slice(dayMatch[0].length);
  }
  const parts = rest.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  // mm:ss or hh:mm:ss — the LAST field is seconds and may carry a fraction.
  const secondsText = parts[parts.length - 1];
  if (!/^\d+(?:\.\d+)?$/.test(secondsText)) return null;
  const numbers = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (!/^\d+$/.test(parts[index])) return null;
    numbers.push(Number(parts[index]));
  }
  const seconds = Number(secondsText);
  const minutes = parts.length === 3 ? numbers[1] : numbers[0];
  const hours = parts.length === 3 ? numbers[0] : 0;
  const totalMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  return Number.isFinite(totalMs) ? Math.round(totalMs) : null;
}

/**
 * One `ps -axo pid=,ppid=,time=,command=` stdout → `[{ pid, ppid, cpuMs, command }]`.
 * A line that does not match the four-column shape (ps truncation, a mid-write partial line) is
 * skipped, never fatal. Bounded to MAX_ROWS.
 */
function parsePsOutput(stdout) {
  const rows = [];
  for (const line of String(stdout == null ? '' : stdout).split('\n')) {
    if (!line.trim()) continue;
    if (rows.length >= MAX_ROWS) break;
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const cpuMs = parsePsTime(match[3]);
    if (cpuMs == null) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      cpuMs,
      command: match[4],
    });
  }
  return rows;
}

/** The basename of a path, POSIX or Windows separators — `null` for an empty token. */
function _basename(token) {
  const text = String(token == null ? '' : token).trim();
  if (!text) return null;
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

/** The executable tokens of a command line: argv[0]'s basename, plus argv[1]'s when argv[0] is an interpreter. */
function _executableNames(command) {
  const parts = String(command == null ? '' : command).trim().split(/\s+/).filter(Boolean);
  const names = [];
  const first = _basename(parts[0]);
  if (first) names.push(first);
  if (first && INTERPRETER_NAMES.test(first) && parts[1] && !parts[1].startsWith('-')) {
    const second = _basename(parts[1]);
    if (second) names.push(second);
  }
  return names;
}

/** The category a process matches by its OWN command (never its ancestry). `selfPid` → ctmPrimary. */
function ownCategory(command, pid, selfPid) {
  if (Number.isFinite(selfPid) && pid === selfPid) return 'ctmPrimary';
  const cmd = String(command == null ? '' : command).trim();
  const names = _executableNames(cmd);
  // First match wins, and this order IS the precedence table (tests 2 < ctmDev 3 < agentCli 4 <
  // chrome 5 < windowServer 6 < security 7).
  if (names.some((name) => TEST_RUNNER_NAMES.test(name)) || TEST_TITLE_RE.test(cmd)) return 'tests';
  if (names.some((name) => CTM_SERVER_NAME.test(name)) || CTM_TITLE_RE.test(cmd) || CTM_LEGACY_TITLE_RE.test(cmd)) {
    return 'ctmDev';
  }
  if (names.some((name) => AGENT_CLI_NAMES.test(name))) return 'agentCli';
  // `node --test tests/foo.test.js`: no runner file, just the flag. Only consulted for a node
  // interpreter, so a matching substring in some other program's arguments cannot reach it.
  if ((names[0] === 'node' || names[0] === 'nodejs') && /(?:^|\s)--test(?:\s|$|=)/.test(cmd)) return 'tests';
  if (APP_LAUNCH_RE.test(cmd)) return 'chrome';
  if (WINDOW_SERVER_RE.test(cmd)) return 'windowServer';
  if (SECURITY_RE.test(cmd)) return 'security';
  return null;
}

/**
 * rows (from parsePsOutput) → `Map<pid, category>`, every pid classified once. A process's OWN
 * command decides first (so a claude CLI or a test run launched by CTM stays `agentCli` / `tests`,
 * as the split reports). A process with no own match inherits from its NEAREST matched ancestor in
 * the same snapshot, and a strict descendant of the sampler (`selfPid`) with no own match is
 * `ctmChildren` (e.g. the radar's git children). PRECEDENCE only orders the own-command rules.
 * Cycle-guarded, depth-bounded.
 */
function classifyProcesses(rows, { selfPid } = {}) {
  const byId = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && Number.isFinite(row.pid)) byId.set(row.pid, row);
  }
  const result = new Map();
  for (const [pid, row] of byId) {
    let category = ownCategory(row.command, pid, selfPid);
    let current = row;
    const seen = new Set([pid]);
    for (let depth = 0; !category && depth < MAX_ANCESTRY_DEPTH; depth += 1) {
      const ppid = current.ppid;
      if (!Number.isFinite(ppid) || ppid <= 0 || seen.has(ppid)) break;
      seen.add(ppid);
      if (Number.isFinite(selfPid) && ppid === selfPid) { category = 'ctmChildren'; break; }
      const parent = byId.get(ppid);
      if (!parent) break;
      category = ownCategory(parent.command, ppid, selfPid);
      current = parent;
    }
    result.set(pid, category || 'other');
  }
  return result;
}

/** rows → `Map<pid, cpuMs>`: the previous-snapshot map cpuByCategoryDelta consumes. Bounded by the row count. */
function snapshotCpuMap(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && Number.isFinite(row.pid) && Number.isFinite(row.cpuMs)) map.set(row.pid, row.cpuMs);
  }
  return map;
}

/**
 * Cores per category over the interval between two snapshots.
 *
 * @param {Map<number, number>|null} prevMap  pid → cumulative cpuMs at the previous snapshot (null on the first)
 * @param {Array<{pid:number,ppid:number,cpuMs:number,command:string}>} rows  the current snapshot
 * @param {number} intervalMs  wall time between the two snapshots (> 0; otherwise `{}`)
 * @param {{selfPid?: number}} [opts]
 * @returns {Record<string, number>} category → cores (2 decimals). Only categories with a non-zero
 *   delta appear, so the object is bounded to ≤ 9 keys. The sum × intervalMs equals the total per-pid
 *   deltas within per-category rounding.
 */
function cpuByCategoryDelta(prevMap, rows, intervalMs, opts = {}) {
  const out = {};
  const interval = Number(intervalMs);
  if (!(interval > 0)) return out;
  const categories = classifyProcesses(rows, opts);
  const deltaMs = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !Number.isFinite(row.pid)) continue;
    const nowMs = Number(row.cpuMs);
    if (!Number.isFinite(nowMs)) continue;
    const previous = prevMap instanceof Map ? prevMap.get(row.pid) : undefined;
    // Existing pid: the interval's delta. New pid: its full cumulative time (it started inside the
    // interval). A pid that exited is simply absent — its last interval is lost, never misattributed.
    const delta = Number.isFinite(previous) ? Math.max(0, nowMs - previous) : nowMs;
    const category = categories.get(row.pid) || 'other';
    deltaMs.set(category, (deltaMs.get(category) || 0) + delta);
  }
  for (const category of PRECEDENCE) {
    const ms = deltaMs.get(category);
    if (!ms) continue;
    const cores = Math.round((ms / interval) * 100) / 100;
    if (cores > 0) out[category] = cores;
  }
  return out;
}

/**
 * Adds `_unattributed`: the host's busy cores over the same interval (cpuPct/100 × cores) minus the
 * categorised sum. A process that starts AND exits between two ps snapshots is invisible to the
 * per-pid delta (short-lived test runners under a commit gate are the common case), so this keeps
 * that CPU visible as a number instead of silently missing. Never negative; null/absent inputs leave
 * the object unchanged.
 */
function withUnattributed(categories, cpuPct, cores) {
  if (!categories || typeof categories !== 'object') return categories;
  if (cpuPct == null || cores == null) return categories;
  const busy = (Number(cpuPct) / 100) * Number(cores);
  if (!Number.isFinite(busy)) return categories;
  const sum = Object.values(categories).reduce((total, value) => total + (Number(value) || 0), 0);
  return { ...categories, _unattributed: Math.max(0, Math.round((busy - sum) * 100) / 100) };
}

module.exports = {
  withUnattributed,
  PRECEDENCE,
  PS_ARGS,
  PS_TIMEOUT_MS,
  PS_MAX_BUFFER,
  MAX_ANCESTRY_DEPTH,
  MAX_ROWS,
  parsePsTime,
  parsePsOutput,
  ownCategory,
  classifyProcesses,
  snapshotCpuMap,
  cpuByCategoryDelta,
};
