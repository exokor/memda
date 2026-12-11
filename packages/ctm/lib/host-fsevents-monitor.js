'use strict';

// The fseventsd health monitor.
//
// Why it exists: fseventsd can log an `event table has grown too large` warning,
// grow to tens of GB at ~100% CPU and silently lose most
// fs.watch events. The sampler (lib/host-fseventsd-sampler.js) wrote one attribution row and
// then nothing for 6 h BY DESIGN, so nobody was alerted and the gate kept reporting PASS on work it
// could no longer see. This monitor runs every 5 minutes beside that sampler and answers one
// question with three cheap reads: is FSEvents delivering on this host right now?
//
//   (a) footprint  — the sampler's own `sampleOnce` (`pgrep -x fseventsd` + one async `top`);
//   (b) probe — `node tools/fsevents-probe.js --json` (the delivery probe, 3 attempts);
//   (c) log scan — `/usr/bin/log show --last 6m --style ndjson --predicate <predicate>`.
//
// Rules it obeys:
//   * read-only instrumentation: it never starts, signals, kills or heals fseventsd, never calls
//     sudo and never deletes anything — the remedy is printed in the alert for the human to run;
//   * a footprint at or above FOOTPRINT_WARN_BYTES is a `warn` ROW, never a verdict and never
//     an alert: a burst that drains on its own must not
//     page anyone;
//   * the state is `degraded` iff the probe says degraded on two consecutive ticks, or an overflow
//     line has been seen for the CURRENT fseventsd pid; a probe `error` never changes state;
//   * RECOVERY IS HYSTERETIC: the probe is noisy — with DEGRADED_MISSES = 1
//     it still reads `ok` in a good fraction of runs on a genuinely degraded host, so a single
//     `ok` must not flip the state back or the state would flap every
//     ~15 min and re-page each time. Three consecutive ok probes are required, and a remembered
//     overflow line for the current pid blocks recovery outright;
//   * one alert per transition, never per tick: a steady degraded state appends nothing. A
//     re-degrade on the SAME pid inside NOTIFY_MIN_GAP_MS records its row but does not page again.
//
// Command surface: the monitor's own children are `node tools/fsevents-probe.js` and `/usr/bin/log`;
// the sampler's `sampleOnce` adds `pgrep`/`top`, and the injected `notify` adds `osascript`. Nothing
// else is ever spawned (asserts the call list).
//
// `createFsEventsMonitor` arms no timer of its own — startHostFsEventsWatch (bottom of this file) owns
// the named `timer:fsevents-health` interval plus the one-shot 90 s first tick, so a test that never
// ticks never keeps the process up.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile: defaultExecFile } = require('node:child_process');
const { binScript } = require('@memda/shared/repo-root');

// runChild is the sampler's bounded async child launcher, reused here so the monitor's probe and
// log children have NO launch site of their own (one place to review; main-thread-lint stays green).
const { DEFAULT_LOG_PATH, runChild, sampleOnce: defaultSampleOnce } = require('./host-fseventsd-sampler');
const { notifyDesktop: defaultNotify } = require('./desktop-notify');

const TICK_MS = 5 * 60_000;
const FOOTPRINT_WARN_BYTES = 1024 ** 3;
const PROBE_TIMEOUT_MS = 15_000;
const LOG_TIMEOUT_MS = 20_000;
const LOG_MAX_BUFFER = 4 * 1024 * 1024;
// At most one `warn` row per fseventsd pid per 6 h, so a draining burst cannot fill the log.
const WARN_MIN_GAP_MS = 6 * 60 * 60_000;
// A re-degrade on the same fseventsd pid inside 6 h records its row and its
// log line but sends NO notification and runs NO attribution, so a flapping probe cannot page every
// 15 min. Separate constant from WARN_MIN_GAP_MS because the two answer different questions.
const NOTIFY_MIN_GAP_MS = 6 * 60 * 60_000;
// Recovery hysteresis: consecutive ok probes required to leave `degraded`. See the header note.
const RECOVERY_OK_TICKS = 3;
// The monitor's
// memory now survives a CTM restart. An overflow row could be written, CTM restarted, and every
// row after that read `healthy` while fseventsd kept growing —
// the state lived only in memory and the 6-minute `log show` window had rotated past the line.
// At creation the monitor reads the tail of its OWN JSONL and rebuilds overflowPids /
// notifiedAt / warnedAt / the per-pid footprint series. A pid whose footprint is ≥ 8 GiB
// and has risen for 6 consecutive samples is `runaway`, a degraded reason that blocks recovery for
// that pid exactly like an overflow line (no pid above 8 GiB ever drained).
const REHYDRATE_MAX_BYTES = 1024 * 1024; // tail of logPath read once at create time
const SAMPLE_SERIES_MAX = 16; // per pid, newest last
// The `series` spacing rule: 5-min ticks must not add a point per tick, so a new point lands only
// once the previous one is 25 min old — rehydrated 30-min sampler rows and ticks then agree.
const SERIES_MIN_SPACING_MS = 25 * 60_000;
const RUNAWAY_BYTES = 8 * 1024 ** 3;
const RUNAWAY_RISING_SAMPLES = 6; // 3 h at the sampler's 30-min cadence
// No messageType filter: the overflow line is Error ("E") but the malloc line is Default ("Df").
const LOG_PREDICATE = 'process == "fseventsd" AND '
  + '(eventMessage CONTAINS "event table has grown too large" OR eventMessage CONTAINS "Failed to allocate segment")';
const OVERFLOW_MESSAGE = 'event table has grown too large';
// The overflow memory is keyed by pid and only ever asked about the CURRENT pid, so a handful of
// entries is all that can matter; the cap keeps a long-lived primary from growing it forever.
const RECENT_PIDS_MAX = 8;
// The human remedy. CTM never runs it: SIP refuses a tool's kickstart and the root CLAUDE.md
// forbids escalation from tools, so the alert NAMES it instead.
const REMEDY = 'sudo kill -TERM $(pgrep -x fseventsd)';

const MB = 1024 ** 2;

function toText(value) {
  return String(value === null || value === undefined ? '' : value);
}

// ---------------------------------------------------------------------------
// Pure parsers (exported for the tests: pinning the wire shape here keeps the assertions about the
// probe/log contract rather than about a whole tick).
// ---------------------------------------------------------------------------

// `tools/fsevents-probe.js --json` prints { verdict, attempts:[{deliveredMs}], platform, at, dir }.
// `unsupported` (non-darwin) is a verdict callers treat as healthy — it is NOT an error.
function parseProbeJson(stdout) {
  const parsed = JSON.parse(toText(stdout));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.verdict !== 'string') {
    throw new Error('probe JSON carries no verdict');
  }
  return { verdict: parsed.verdict, attempts: Array.isArray(parsed.attempts) ? parsed.attempts : [] };
}

// `log show --style ndjson` is one JSON object per line. A line that is not JSON is skipped: the
// tool can print a banner (and can print a partial final line when the read is truncated).
function parseNdjsonLines(stdout) {
  const rows = [];
  for (const line of toText(stdout).split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      /* expected: `log show` may emit a non-JSON banner line; it is not an fseventsd event */
    }
  }
  return rows;
}

// The tail of the monitor's own JSONL, at most `maxBytes`, as a string. A missing or
// unreadable file is '' (nothing is remembered yet), never a throw: arming a monitor must not be
// able to fail on its own log. When the read started mid-file the first, partial line is dropped.
async function defaultReadLogTail(filePath, maxBytes) {
  try {
    const { size } = await fs.promises.stat(filePath);
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      if (start === 0) return text;
      const newline = text.indexOf('\n');
      return newline === -1 ? '' : text.slice(newline + 1);
    } finally {
      await handle.close();
    }
  } catch {
    /* expected: ENOENT/EACCES/EIO on the monitor's own JSONL means "nothing remembered"; a
       rehydration that cannot read is the earlier behaviour, which is the safe fallback */
    return '';
  }
}

// Pure. `series` is an array of {at, memBytes} objects or of plain numbers (the tests
// use both). True iff the last RUNAWAY_RISING_SAMPLES points are strictly increasing and the newest
// one is at or above RUNAWAY_BYTES. A pid that passed 8 GiB never drained, and no healthy pid
// ever rose for more than 3 samples in a row, so this window is the runaway signature.
function isRunawaySeries(series) {
  if (!Array.isArray(series) || series.length < RUNAWAY_RISING_SAMPLES) return false;
  const values = series
    .slice(-RUNAWAY_RISING_SAMPLES)
    .map((point) => (typeof point === 'number' ? point : Number(point && point.memBytes)));
  if (!values.every((value) => Number.isFinite(value))) return false;
  if (values[values.length - 1] < RUNAWAY_BYTES) return false;
  for (let index = 1; index < values.length; index += 1) {
    if (!(values[index] > values[index - 1])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// createFsEventsMonitor
//
// HealthRow (the `health` rows appended to logPath AND the object snapshot() returns):
//   { kind:'health', at, state:'healthy'|'degraded', reason:'probe'|'overflow-line'|null,
//     probe:{verdict, attempts}, footprintBytes, fseventsdPid, overflowLines:[{at,message}],
//     consecutiveProbeDegraded, consecutiveProbeOk, logError:string|null }
// `logError` is the one field beyond the list: without it a `log show` failure would be read as
// "no overflow line", which is exactly the silent-loss shape this monitor exists to remove.
// ---------------------------------------------------------------------------
function createFsEventsMonitor({
  sampler = null,
  execFile = defaultExecFile,
  notify = defaultNotify,
  logPath = DEFAULT_LOG_PATH,
  repoRoot,
  now = Date.now,
  hostName = os.hostname(),
  sampleOnce = defaultSampleOnce,
  readLogTail = defaultReadLogTail,
  rehydrate = true,
} = {}) {
  // (shared/repo-root.resolveBinDir): the export renames `bin/` to `tools/`, so the probe child is
  // located by candidate probe against the caller's root (or this checkout's marker root) rather than by
  // spelling `bin/`. Resolved at the first probe, NOT at construction: arming a monitor must not depend on
  // a file that boot may never run.
  let probePath = null;
  const resolvedLogPath = logPath;

  // Pids whose overflow line we have seen, most recent last.
  const overflowPids = [];
  const warnedAt = new Map();
  // Pids we have already paged, so a re-degrade on the same pid inside 6 h stays silent.
  const notifiedAt = new Map();
  // Per-pid footprint history ({at, memBytes}, newest last) feeding the runaway rule.
  // Insertion-ordered like warnedAt/notifiedAt, so the same RECENT_PIDS_MAX cap drops the oldest pid.
  const sampleSeries = new Map();
  let state = 'healthy';
  let degradedReason = null;
  let consecutiveProbeDegraded = 0;
  let consecutiveProbeOk = 0;
  let lastRow = null;

  function rememberOverflow(pid) {
    if (!overflowPids.includes(pid)) overflowPids.push(pid);
    while (overflowPids.length > RECENT_PIDS_MAX) overflowPids.shift();
  }

  function seriesFor(pid) {
    let list = sampleSeries.get(pid);
    if (!list) {
      list = [];
      sampleSeries.set(pid, list);
      while (sampleSeries.size > RECENT_PIDS_MAX) sampleSeries.delete(sampleSeries.keys().next().value);
    }
    return list;
  }

  // The ONE site that appends to a pid's series: a tick and a rehydrated `sample` row both go
  // through it, so the spacing rule (and the cap) cannot drift between the two.
  function pushSample(pid, at, memBytes) {
    if (pid === null || !Number.isFinite(memBytes) || !Number.isFinite(at)) return;
    const list = seriesFor(pid);
    const previous = list[list.length - 1];
    if (previous && at - previous.at < SERIES_MIN_SPACING_MS) return;
    list.push({ at, memBytes });
    while (list.length > SAMPLE_SERIES_MAX) list.shift();
  }

  // Rebuild the memory this monitor keeps from the tail of its own JSONL, oldest row
  // first. An unparsable line is skipped (`log show` banners never land here, but a torn final line
  // from an interrupted write can). `state` deliberately stays 'healthy': the first tick re-derives
  // it through the normal path and appends the transition row, while the restored `notifiedAt`
  // keeps that re-derivation from paging again inside NOTIFY_MIN_GAP_MS.
  function rehydrateFromTail(text) {
    for (const row of parseNdjsonLines(text)) {
      if (!row || typeof row !== 'object') continue;
      if (row.kind === 'health' && row.state === 'degraded') {
        const pid = Number.isFinite(row.fseventsdPid) ? row.fseventsdPid : null;
        if (row.reason === 'overflow-line' || row.reason === 'runaway') rememberOverflow(pid);
        if (Number.isFinite(row.at)) {
          notifiedAt.set(pid, row.at);
          while (notifiedAt.size > RECENT_PIDS_MAX) notifiedAt.delete(notifiedAt.keys().next().value);
        }
      } else if (row.kind === 'warn') {
        if (Number.isFinite(row.fseventsdPid) && Number.isFinite(row.at)) {
          warnedAt.set(row.fseventsdPid, row.at);
          while (warnedAt.size > RECENT_PIDS_MAX) warnedAt.delete(warnedAt.keys().next().value);
        }
      } else if (row.kind === 'sample') {
        pushSample(Number.isFinite(row.pid) ? row.pid : null, row.at, row.memBytes);
      }
    }
  }

  // Started at construction, awaited at the top of the first tick (below) so no tick can evaluate
  // state against a half-rebuilt memory. The IIFE swallows everything: a rehydration failure is
  // exactly the earlier behaviour (start clean), never a reason to fail a tick.
  const rehydrated = rehydrate === false
    ? null
    : (async () => {
      try {
        rehydrateFromTail(toText(await readLogTail(resolvedLogPath, REHYDRATE_MAX_BYTES)));
      } catch (err) {
        // REPORT: a readLogTail that throws is the same class as an unreadable file — nothing is
        // remembered and the monitor starts clean; stderr keeps the failure visible.
        process.stderr.write(`[fsevents-health] rehydrate failed: ${toText(err && err.message) || toText(err)}\n`);
      }
    })();

  async function appendRow(row) {
    await fs.promises.mkdir(path.dirname(resolvedLogPath), { recursive: true });
    await fs.promises.appendFile(resolvedLogPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }

  // REPORT: an unwritable JSONL must not stop the monitor — the alert still goes out, and the next
  // tick retries. stderr keeps the failure visible where the caller's own log line would be.
  async function appendRowSafe(row) {
    try {
      await appendRow(row);
    } catch (err) {
      process.stderr.write(`[fsevents-health] log write failed: ${(err && err.message) || err}\n`);
    }
  }

  async function runProbe() {
    let stdout;
    try {
      if (probePath === null) probePath = binScript('fsevents-probe.js', __dirname, { root: repoRoot });
      const out = await runChild(execFile, process.execPath, [probePath, '--json'], { timeout: PROBE_TIMEOUT_MS });
      stdout = out.stdout;
    } catch (err) {
      // Exit code 3 IS the degraded verdict, not a failure — execFile reports it as an error
      // whose stdout still carries the JSON. A timeout (SIGTERM), ENOENT or garbage output is an
      // `error`, which never changes state on its own.
      if (!err || !err.stdout) return { verdict: 'error', message: toText(err && err.message) || toText(err) };
      stdout = toText(err.stdout);
    }
    try {
      return parseProbeJson(stdout);
    } catch (err) {
      return { verdict: 'error', message: `probe output unparsable: ${toText(err && err.message) || toText(err)}` };
    }
  }

  // The 6-minute window is what the sibling ticks overlap on, so a line seen once is remembered
  // (keyed by pid, in memory) rather than re-derived from a log that rotates past it.
  async function scanLog(pid) {
    let stdout;
    try {
      const out = await runChild(
        execFile,
        '/usr/bin/log',
        ['show', '--last', '6m', '--style', 'ndjson', '--predicate', LOG_PREDICATE],
        { timeout: LOG_TIMEOUT_MS, maxBuffer: LOG_MAX_BUFFER },
      );
      stdout = out.stdout;
    } catch (err) {
      if (err && err.stdout) stdout = toText(err.stdout);
      else return { overflowLines: [], error: toText(err && err.message) || toText(err) };
    }
    const overflowLines = [];
    for (const row of parseNdjsonLines(stdout)) {
      const rowPid = Number(row && row.processID);
      const message = toText(row && row.eventMessage);
      if (!Number.isFinite(rowPid)) continue;
      // The memory is keyed by pid, so a line from an EARLIER fseventsd (one that has
      // since restarted) can never degrade the pid running now.
      if (message.includes(OVERFLOW_MESSAGE)) rememberOverflow(rowPid);
      if (rowPid === pid) overflowLines.push({ at: (row && row.timestamp) || null, message });
    }
    return { overflowLines, error: null };
  }

  // Fire-and-forget on purpose: the census child runs ~30 s and must not delay the alert.
  function attributeNow() {
    if (!sampler || typeof sampler.attributeNow !== 'function') return;
    try {
      const pending = sampler.attributeNow();
      if (pending && typeof pending.catch === 'function') {
        // REPORT: the attribution is best-effort evidence beside the alert; its failure reaches
        // stderr only and never the state machine (the row is already written by now).
        pending.catch((err) => console.warn(`[fsevents-health] attribution failed: ${toText(err && err.message) || toText(err)}`));
      }
    } catch (err) {
      // REPORT: a synchronous throw from the injected sampler is the same class as a rejection.
      console.warn(`[fsevents-health] attribution failed: ${toText(err && err.message) || toText(err)}`);
    }
  }

  // At most one alert + one attribution per fseventsd pid per NOTIFY_MIN_GAP_MS. With a
  // flapping probe the same pid would otherwise re-degrade every ~15 min and page each time. A null
  // pid is a valid Map key, so "no pid at all" is deduped as its own bucket rather than paging freely.
  function shouldAnnounce(pid, at) {
    return at - (notifiedAt.get(pid) || 0) >= NOTIFY_MIN_GAP_MS;
  }

  function markAnnounced(pid, at) {
    notifiedAt.set(pid, at);
    while (notifiedAt.size > RECENT_PIDS_MAX) notifiedAt.delete(notifiedAt.keys().next().value);
  }

  function notifyDegraded(row) {
    const footprintMb = row.footprintBytes === null ? '?' : Math.round(row.footprintBytes / MB);
    try {
      notify(
        `fseventsd degraded on ${hostName}`,
        `File-change events are being lost (${row.reason}, ${footprintMb} MB). Gates will report INCONCLUSIVE. Fix: ${REMEDY}`,
      );
    } catch (err) {
      // REPORT: a notification failure must never break the tick — the row and the log line stand.
      console.warn(`[fsevents-health] notify failed: ${toText(err && err.message) || toText(err)}`);
    }
  }

  async function maybeWarn(at, footprintBytes, pid) {
    if (pid === null || footprintBytes === null || footprintBytes < FOOTPRINT_WARN_BYTES) return;
    if (at - (warnedAt.get(pid) || 0) < WARN_MIN_GAP_MS) return;
    warnedAt.set(pid, at);
    while (warnedAt.size > RECENT_PIDS_MAX) warnedAt.delete(warnedAt.keys().next().value);
    await appendRowSafe({
      kind: 'warn',
      at,
      state: 'healthy',
      reason: 'footprint',
      footprintBytes,
      fseventsdPid: pid,
      message: `fseventsd footprint ${Math.round(footprintBytes / MB)} MB >= 1 GiB — warning only; no alert is sent`,
    });
  }

  async function tick() {
    // The rehydrated memory must be complete before this tick judges the host; the
    // promise is already resolved after the first tick, so later ticks pay nothing.
    if (rehydrated) await rehydrated;
    const at = now();
    let foot = null;
    try {
      foot = await sampleOnce({ execFile, now });
    } catch (err) {
      // REPORT: sampleOnce is documented never to throw; a fake that does must not reject the tick.
      foot = { at, error: toText(err && err.message) || toText(err) };
    }
    const footprintBytes = Number.isFinite(foot && foot.memBytes) && Number.isFinite(foot && foot.cmprsBytes)
      ? foot.memBytes + foot.cmprsBytes
      : null;
    const fseventsdPid = Number.isFinite(foot && foot.pid) ? foot.pid : null;

    const probe = await runProbe();
    const scan = await scanLog(fseventsdPid);

    // A probe `error` keeps BOTH counters and the previous state ("count it",
    // never `reset` it): a probe that cannot run is missing evidence, not a healthy host.
    const probeFailed = probe.verdict === 'error';
    const probeDegraded = probe.verdict === 'degraded';
    // `ok` and `unsupported` both mean "delivery was not reported broken"; only `degraded` clears the
    // ok streak, only `ok` advances it, and `error` touches neither.
    const probeOk = !probeFailed && !probeDegraded;
    if (probeDegraded) {
      consecutiveProbeDegraded += 1;
      consecutiveProbeOk = 0;
    } else if (probeOk) {
      consecutiveProbeDegraded = 0;
      consecutiveProbeOk += 1;
    }
    const overflowNow = fseventsdPid !== null && overflowPids.includes(fseventsdPid);
    // This tick's footprint is a point in the pid's series (top MEM only — the
    // evidence is on memBytes, NOT memBytes + cmprsBytes), and the series decides `runaway`.
    pushSample(fseventsdPid, at, foot && foot.memBytes);
    const runawayNow = fseventsdPid !== null && isRunawaySeries(seriesFor(fseventsdPid));
    // A runaway is terminal for its pid: remember it exactly as an overflow line, so the recovery
    // branch below (`consecutiveProbeOk >= RECOVERY_OK_TICKS && !overflowNow`) keeps the state
    // degraded until the pid changes. Reason precedence: overflow-line > runaway > probe.
    if (runawayNow) rememberOverflow(fseventsdPid);
    const enterDegraded = (probeDegraded && consecutiveProbeDegraded >= 2) || overflowNow || runawayNow;
    // Hysteresis: leaving `degraded` needs RECOVERY_OK_TICKS consecutive ok probes AND no remembered
    // overflow line for the pid running now. `overflowNow` is already false on this branch (it would
    // have entered above), but it is written out because the rule is the rule.
    let nextState;
    if (enterDegraded) nextState = 'degraded';
    else if (state === 'degraded') nextState = consecutiveProbeOk >= RECOVERY_OK_TICKS && !overflowNow ? 'healthy' : 'degraded';
    else nextState = 'healthy';
    let reason = null;
    if (nextState === 'degraded') {
      reason = overflowNow ? 'overflow-line' : (degradedReason || (runawayNow ? 'runaway' : 'probe'));
      degradedReason = reason;
    } else {
      degradedReason = null;
    }

    const row = {
      kind: 'health',
      at,
      state: nextState,
      reason,
      probe,
      footprintBytes,
      fseventsdPid,
      overflowLines: scan.overflowLines,
      consecutiveProbeDegraded,
      consecutiveProbeOk,
      logError: scan.error,
    };
    lastRow = row;

    const transition = nextState !== state;
    state = nextState;
    if (transition) {
      await appendRowSafe(row);
      if (nextState === 'degraded') {
        console.warn(`[fsevents-health] DEGRADED reason=${reason} footprintMB=${footprintBytes === null ? '?' : Math.round(footprintBytes / MB)} probe=${probe.verdict} pid=${fseventsdPid} — remedy: ${REMEDY}`);
        // The row and the log line above always land; the PAGE and the census are
        // capped at one per pid per 6 h, so a flapping probe cannot alert every 15 min.
        if (shouldAnnounce(fseventsdPid, at)) {
          markAnnounced(fseventsdPid, at);
          attributeNow();
          notifyDegraded(row);
        }
      } else {
        console.warn('[fsevents-health] recovered — FSEvents delivery is healthy again');
      }
    } else if (nextState === 'healthy') {
      await maybeWarn(at, footprintBytes, fseventsdPid);
    }
    return row;
  }

  // The last tick's row (null before the first tick) — what lib/api/host-stats.js serves.
  function snapshot() {
    return lastRow;
  }

  return { tick, snapshot, logPath: resolvedLogPath };
}

// The host fseventsd boot wiring, moved
// verbatim out of server.js (frozen file). PRIMARY only: dev and Linux never double-sample the host.
// One `top` per 30 min plus a 60 s post-boot baseline (sampler); the health monitor ticks every
// 5 min plus a 90 s first tick. Returns the monitor (handed to hostStatsApi), or null when off.
function startHostFsEventsWatch({ platform = process.platform, devPort, flag, namedInterval, repoRoot, log = console } = {}) {
  if (platform !== 'darwin') return null;
  if (devPort || flag === '0') {
    log.log(`[fseventsd-sampler] disabled: ${devPort ? 'dev' : 'flag'}`);
    return null;
  }
  const sampler = require('./host-fseventsd-sampler').createSampler({ repoRoot });
  const sampleLog = (e) => log.warn(`[fseventsd-sampler] ${e?.message || e}`);
  const monitor = createFsEventsMonitor({ sampler, repoRoot });
  const healthTick = () => { monitor.tick().catch((e) => log.warn(`[fsevents-health] ${e?.message || e}`)); };
  const bootTick = setTimeout(() => { sampler.tick().catch(sampleLog); }, 60_000); /* deadline-exempt: one-shot post-boot baseline sample, not a recovery or resume deadline */
  const healthBootTick = setTimeout(healthTick, 90_000); /* deadline-exempt: the 90 s one-shot is the monitor's first tick, not a recovery/resume deadline */
  const timers = [
    namedInterval('timer:fseventsd-sample', () => { sampler.tick().catch(sampleLog); }, 30 * 60_000),
    bootTick,
    namedInterval('timer:fsevents-health', healthTick, 5 * 60_000),
    healthBootTick,
  ];
  for (const timer of timers) { if (timer && typeof timer.unref === 'function') timer.unref(); }
  return monitor;
}

module.exports = {
  TICK_MS,
  FOOTPRINT_WARN_BYTES,
  PROBE_TIMEOUT_MS,
  LOG_TIMEOUT_MS,
  LOG_PREDICATE,
  OVERFLOW_MESSAGE,
  NOTIFY_MIN_GAP_MS,
  RECOVERY_OK_TICKS,
  RUNAWAY_BYTES,
  RUNAWAY_RISING_SAMPLES,
  REMEDY,
  createFsEventsMonitor,
  startHostFsEventsWatch,
  parseProbeJson,
  parseNdjsonLines,
  isRunawaySeries,
};
