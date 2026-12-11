#!/usr/bin/env node
'use strict';

// Split a phase's file list and run one shard on another pool member,
// with local re-run as the fallback. The transport is injected -- this module never opens a
// socket, spawns a runner or reads a wall clock of its own -- so the whole offload flow is a
// pure state machine the unit tests drive in milliseconds.
//
// Hard rules:
//   * A remote PASS counts only when verifyReceipt accepts the shard's receipt.
//   * Any refused shard, lost member, silent member (silentBeats heartbeats), transport error,
//     missing receipt, expired remote deadline or a remote slower than the local half re-runs
//     those files locally; the LOCAL result is the verdict.
//   * No reachable member => today's all-local run with ZERO added wait: runLocal sees every
//     file before any network wait or timer.
//   * The final verdict equals an all-local run whenever remote results are rejected; remote
//     can only turn a local PASS into a bound remote PASS.
//   * A remote can never push the wall past an all-local run: once the local half has finished,
//     the remote is given a hedge grace and then abandoned (cancel + local), and a hard
//     remoteDeadlineMs caps the whole shard.

const { verifyReceipt } = require('./receipt');

// ── per-file platform-neutral acceptance ────────────────────────────────────────────────────────
//
// A receipt refused ONLY for `platform-mismatch` (verifyReceipt's `platformOnly`) may still count,
// PER FILE, when the ledger proves that file's outcome is platform-independent at the run's exact
// input digest. Everything here is injected through the `neutral` option (`{ enabled, isNeutral,
// localDigest, record }`) so the flow stays a pure state machine a unit test drives with a fake;
// index.js wires the real ledger. Nothing else about what counts as green changes: a remote FAIL
// still re-runs locally, and every file that is not proven neutral still re-runs locally.

// A receipt row -> the ledger row tools/remote-shard/platform-ledger.js persists. os/arch come from
// the RECEIPT's own binding (the member's platform), never this process's.
function receiptLedgerRows(receipt, { member = null, accepted = false, reason = null } = {}) {
  const platform = receipt && typeof receipt === 'object' && receipt.platform && typeof receipt.platform === 'object' ? receipt.platform : {};
  const rows = receipt && Array.isArray(receipt.files) ? receipt.files : [];
  // Only rows with a real verdict are evidence; the ledger drops anything else too.
  return rows.filter((row) => row && typeof row === 'object' && (row.verdict === 'pass' || row.verdict === 'fail')).map((row) => ({
    file: row.file,
    os: platform.os,
    arch: platform.arch,
    inputDigest: row.inputDigest,
    verdict: row.verdict,
    source: 'remote',
    member,
    accepted,
    reason,
  }));
}

// Persist ledger rows through the injected recorder; a recorder fault is REPORTED and never fails
// the run (the run's verdict does not depend on the ledger).
function recordVerdicts(neutral, rows, log) {
  if (!neutral || typeof neutral.record !== 'function') return;
  try {
    neutral.record(rows);
  } catch (err) {
    log(`remote-shard: ledger record failed: ${err && err.message ? err.message : err}`);
  }
}

// The coordinator's own digest for `file`, or null on any fault (a null digest can never be
// accepted, so a fault degrades to today's local re-run rather than a wrong acceptance).
function safeLocalDigest(neutral, file, log) {
  if (!neutral || typeof neutral.localDigest !== 'function') return null;
  try {
    const digest = neutral.localDigest(file);
    return typeof digest === 'string' ? digest : null;
  } catch (err) {
    log(`remote-shard: localDigest failed for ${file}: ${err && err.message ? err.message : err}`);
    return null;
  }
}

function safeIsNeutral(neutral, file, digest, log) {
  if (!neutral || typeof neutral.isNeutral !== 'function') return false;
  try {
    return neutral.isNeutral(file, digest) === true;
  } catch (err) {
    log(`remote-shard: isNeutral failed for ${file}: ${err && err.message ? err.message : err}`);
    return false;
  }
}

// Every dispatched file refused, none accepted by neutrality (a non-platform refusal, a lost/error
// outcome, or a platform refusal with no ledger wired).
function refusedAllCounts(n) {
  return { acceptedNeutral: 0, refusedNotProven: 0, refusedOther: n };
}

function sameMembers(a, b) {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

// A stable split that preserves the input order inside each half. The caller passes files in its
// run order (run-first then longest-first), so taking every other file from index 1 gives both
// halves a mix of long and short work. Fewer than minRemoteFiles*2 files stay entirely local.
function splitForRemote(files, { remoteShare = 0.5, minRemoteFiles = 4 } = {}) {
  const list = Array.isArray(files) ? files.slice() : [];
  const total = list.length;
  if (total < minRemoteFiles * 2) {
    return { local: list, remote: [] };
  }
  const capacity = Math.floor(total / 2);
  const desired = Math.max(minRemoteFiles, Math.round(total * remoteShare));
  const targetRemote = Math.min(capacity, desired);
  const local = [];
  const remote = [];
  for (let i = 0; i < total; i += 1) {
    if (i % 2 === 1 && remote.length < targetRemote) remote.push(list[i]);
    else local.push(list[i]);
  }
  if (!sameMembers([...local, ...remote], list)) {
    throw new Error('splitForRemote: output is not a permutation of the input');
  }
  return { local, remote };
}

// The last ~300 chars of a child-process error's stderr, collapsed to ONE line, or '' when there is
// none. `transport.start` shells out (`git bundle create`), so its failure carries the real reason
// (e.g. "fatal: Refusing to create empty bundle.") on `stderr` -- which the bare `err.message` drops.
function stderrTail(err, limit = 300) {
  const stderr = err ? err.stderr : undefined;
  // `execFileSync` with `encoding: 'utf8'` gives a string; without it, a Buffer -- accept both so the
  // diagnostic never silently vanishes.
  const raw = typeof stderr === 'string' ? stderr : (Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '');
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  return oneLine.length > limit ? oneLine.slice(-limit) : oneLine;
}

function collect(result, map, ranOn, member) {
  const rows = result && Array.isArray(result.files) ? result.files : [];
  for (const row of rows) {
    if (!row || typeof row.file !== 'string') continue;
    map.set(row.file, {
      file: row.file,
      verdict: row.verdict,
      attempts: row.attempts,
      seconds: row.seconds,
      ranOn,
      ...(member ? { member } : {}),
    });
  }
}

// Merge the per-file rows into the ORIGINAL input order, every input file exactly once.
function finalize(files, map, remote) {
  const out = files.map((file) => {
    const row = map.get(file);
    if (!row) throw new Error(`runWithRemoteOffload: no verdict for ${file}`);
    return row;
  });
  if (out.length !== files.length || new Set(out.map((row) => row.file)).size !== files.length) {
    throw new Error('runWithRemoteOffload: result is not a permutation of the input');
  }
  return { files: out, remote };
}

// The hedge grace after the local half finishes: never less than minHedgeMs, otherwise a fraction of
// how long the local half took.
const hedgeGraceFor = (elapsedMs, minHedgeMs, hedgeFraction) => Math.max(minHedgeMs, hedgeFraction * elapsedMs);

// Poll the member until it exits or must be abandoned. Returns `{ exited: true }` when the job
// exited, or `{ exited: false, outcome, reasons }` for a local fallback (silence, loss, deadline,
// hedge or a transport throw). The wait is bounded by the nearest of the heartbeat, the remote
// deadline and the hedge boundary, so a live-but-slow remote is caught promptly.
async function pollRemoteJob({
  transport, member, jobId, heartbeatMs, silentBeats, remoteDeadlineMs,
  minHedgeMs, hedgeFraction, localStart, localState, jobStart, cancelJob, wait, now, log,
}) {
  let silent = 0;
  let previousBeat;
  for (;;) {
    const t0 = now();
    const untilDeadline = jobStart + remoteDeadlineMs - t0;
    const untilHedge = localState.settled && !localState.error
      ? localStart + localState.elapsedMs + hedgeGraceFor(localState.elapsedMs, minHedgeMs, hedgeFraction) - t0
      : Infinity;
    await wait(Math.max(1, Math.min(heartbeatMs, untilDeadline, untilHedge)));

    if (localState.settled && localState.error) {
      await cancelJob();
      throw localState.error;
    }

    let status;
    try {
      status = await transport.status({ member, jobId });
    } catch (err) {
      log(`remote-shard: status failed on ${member}: ${err && err.message ? err.message : err}`);
      await cancelJob();
      return { exited: false, outcome: 'error', reasons: [`status-failed: ${err && err.message ? err.message : err}`] };
    }
    const state = status && status.state;
    if (state === 'exited') return { exited: true };

    const t = now();
    if (t - jobStart >= remoteDeadlineMs) {
      await cancelJob();
      return { exited: false, outcome: 'lost', reasons: ['remote-deadline'] };
    }
    if (localState.settled && !localState.error
      && t - localStart >= localState.elapsedMs + hedgeGraceFor(localState.elapsedMs, minHedgeMs, hedgeFraction)) {
      // The local half is already done; a remote not finished inside its grace would only make the
      // wall worse than an all-local run.
      await cancelJob();
      return { exited: false, outcome: 'lost', reasons: ['remote-slower-than-local'] };
    }
    if (state === 'lost') {
      await cancelJob();
      return { exited: false, outcome: 'lost', reasons: ['member-lost'] };
    }
    if (state === 'running' && status.heartbeatAt !== undefined && status.heartbeatAt !== null && status.heartbeatAt !== previousBeat) {
      previousBeat = status.heartbeatAt;
      silent = 0;
    } else {
      silent += 1;
    }
    if (silent >= silentBeats) {
      await cancelJob();
      return { exited: false, outcome: 'lost', reasons: [`member-silent: ${silent} heartbeats`] };
    }
  }
}

// Merge an accepted receipt into the local half's rows: PASS rows are kept as `ranOn:'remote'`, FAIL
// rows are re-run locally and the LOCAL verdict decides. A local-half rejection cancels the job and
// propagates.
async function acceptRemoteShard({ receipt, localPromise, member, runLocal, cancelJob }) {
  let localResult;
  try {
    localResult = await localPromise;
  } catch (err) {
    await cancelJob();
    throw err;
  }
  const map = new Map();
  collect(localResult, map, 'local');
  const failed = [];
  for (const row of receipt.files) {
    if (row.verdict === 'pass') {
      map.set(row.file, {
        file: row.file,
        verdict: 'pass',
        attempts: row.attempts,
        seconds: row.seconds,
        ranOn: 'remote',
        member,
      });
    } else {
      failed.push(row.file);
    }
  }
  if (failed.length) {
    // Any remote FAIL re-runs locally; the LOCAL result decides.
    const reRun = await runLocal(failed);
    collect(reRun, map, 'local');
  }
  return map;
}

// One line naming WHY a job produced no receipt: its exit code and last log line, from the
// transport's optional `describeJob`. '' when there is nothing to say. Never throws.
function formatJobCause(info) {
  if (!info || typeof info !== 'object') return '';
  const parts = [];
  if (info.rc !== null && info.rc !== undefined && Number.isFinite(Number(info.rc))) parts.push(`rc=${Number(info.rc)}`);
  const line = typeof info.lastLine === 'string' ? info.lastLine.trim() : '';
  if (line) parts.push(`last=${JSON.stringify(line)}`);
  return parts.join(' ');
}

// Ask the transport why its job produced no receipt. A transport with no `describeJob` (a unit
// fake) or a failing probe degrades to '' (the bare `receipt-missing`), never a throw.
async function describeJobCause(transport, { member, jobId, log }) {
  if (!transport || typeof transport.describeJob !== 'function') return '';
  try {
    return formatJobCause(await transport.describeJob({ member, jobId }));
  } catch (err) {
    log(`remote-shard: describeJob failed on ${member}: ${err && err.message ? err.message : err}`);
    return '';
  }
}

async function runWithRemoteOffload({
  files,
  runLocal,
  transport,
  expected,
  platformNeutral = false,
  neutral = null,
  heartbeatMs = 30000,
  silentBeats = 3,
  pickTimeoutMs = 2000,
  minHedgeMs = 60000,
  hedgeFraction = 0.25,
  remoteDeadlineMs = 7200000,
  log = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const input = Array.isArray(files) ? files.slice() : [];
  if (new Set(input).size !== input.length) {
    throw new Error('runWithRemoteOffload: duplicate file in input');
  }
  const wait = (ms) => new Promise((resolve) => { setTimer(resolve, ms); });

  // Zero-added-wait path: no transport, or the transport's synchronous availability cache says
  // no member is reachable. runLocal is called before any await, so an all-local run pays
  // nothing and creates no timer.
  const cached = transport && typeof transport.cachedAvailable === 'function'
    ? transport.cachedAvailable()
    : undefined;
  if (!transport || cached === false) {
    const result = await runLocal(input);
    const map = new Map();
    collect(result, map, 'local');
    return finalize(input, map, { member: null, outcome: 'none', reasons: [] });
  }

  const { local, remote } = splitForRemote(input);
  if (remote.length === 0) {
    // Too few files to be worth splitting: same zero-added-wait all-local run.
    const result = await runLocal(input);
    const map = new Map();
    collect(result, map, 'local');
    return finalize(input, map, { member: null, outcome: 'none', reasons: [] });
  }

  // The local half starts before any pick wait. A copy carries a no-op catch so a rejection that
  // lands while we await the pick or poll the status is never an unhandled rejection; the ORIGINAL
  // `localPromise` is still awaited, where the error rethrows (after a best-effort cancel).
  const localStart = now();
  const localPromise = runLocal(local);
  const localState = { settled: false, elapsedMs: null, error: null };
  localPromise.catch(/* expected: the local promise is awaited again below (the await still sees the rejection); this only marks it observed so a rejection during the pick or poll is not an unhandled rejection */ () => {});
  localPromise.then(
    () => { localState.settled = true; localState.elapsedMs = now() - localStart; },
    (err) => { localState.settled = true; localState.elapsedMs = now() - localStart; localState.error = err; },
  );

  let member = null;
  let jobId;
  let cancelled = false;
  const cancelJob = async () => {
    if (cancelled || jobId === undefined || jobId === null) return;
    cancelled = true;
    try {
      await transport.cancel({ member, jobId });
    } catch (err) {
      log(`remote-shard: cancel failed on ${member}: ${err && err.message ? err.message : err}`);
    }
  };

  try {
    member = typeof transport.pickMember === 'function'
      ? await transport.pickMember({ timeoutMs: pickTimeoutMs })
      : null;
  } catch (err) {
    log(`remote-shard: pickMember failed: ${err && err.message ? err.message : err}`);
    member = null;
  }

  // Await the local half and the local run of the remote files; if the local half rejected, cancel
  // the remote job (best effort) and let the rejection propagate. `counts` (when given) rides onto
  // the returned `remote` object: a run that reached a member reports how its dispatched files were
  // resolved; a run that never dispatched (no member, too few files, no transport) reports nothing.
  const localOnly = async (outcome, reasons, memberTag, counts) => {
    let localResult;
    try {
      localResult = await localPromise;
    } catch (err) {
      await cancelJob();
      throw err;
    }
    const remoteResult = await runLocal(remote);
    const map = new Map();
    collect(localResult, map, 'local');
    collect(remoteResult, map, 'local');
    const remoteOutcome = { member: memberTag, outcome, reasons };
    if (memberTag != null && counts) Object.assign(remoteOutcome, counts);
    return finalize(input, map, remoteOutcome);
  };

  if (!member) {
    return localOnly('none', [], null);
  }

  const jobStart = now();
  try {
    const started = await transport.start({ member, files: remote, expected, deadlineMs: remoteDeadlineMs });
    jobId = started && started.jobId;
    if (jobId === undefined || jobId === null) throw new Error('transport.start returned no jobId');
  } catch (err) {
    const detail = stderrTail(err);
    const reason = `start-failed: ${err && err.message ? err.message : err}${detail ? ` stderr="${detail}"` : ''}`;
    log(`remote-shard: start failed on ${member}: ${reason}`);
    return localOnly('error', [reason], member, refusedAllCounts(remote.length));
  }

  const polled = await pollRemoteJob({
    transport, member, jobId, heartbeatMs, silentBeats, remoteDeadlineMs,
    minHedgeMs, hedgeFraction, localStart, localState, jobStart, cancelJob, wait, now, log,
  });
  if (!polled.exited) {
    return localOnly(polled.outcome, polled.reasons, member, refusedAllCounts(remote.length));
  }

  let receipt;
  try {
    receipt = await transport.fetchReceipt({ member, jobId });
  } catch (err) {
    log(`remote-shard: fetchReceipt failed on ${member}: ${err && err.message ? err.message : err}`);
    await cancelJob();
    return localOnly('error', [`fetch-failed: ${err && err.message ? err.message : err}`], member, refusedAllCounts(remote.length));
  }
  if (!receipt) {
    await cancelJob();
    const cause = await describeJobCause(transport, { member, jobId, log });
    return localOnly('error', [cause ? `receipt-missing: ${cause}` : 'receipt-missing'], member, refusedAllCounts(remote.length));
  }

  const verdict = verifyReceipt(receipt, expected, { files: remote, platformNeutral });
  if (!verdict.accept) {
    log(`remote-shard: receipt refused on ${member}: ${verdict.reasons.join('; ')}`);
    // A refused receipt is persisted too -- its darwin PASS rows are exactly the evidence a
    // later neutral acceptance is built from.
    if (neutral) recordVerdicts(neutral, receiptLedgerRows(receipt, { member, accepted: false, reason: verdict.reasons.join('; ') }), log);
    await cancelJob();

    // A refusal whose ONLY reason is `platform-mismatch` may still count per file, when the
    // ledger proves each file neutral at the run's exact input digest. Nothing else about the
    // refusal path changes: a file not proven neutral re-runs locally and the LOCAL verdict decides.
    // A platform-only refusal with NO ledger wired (`neutral` null, or `CTM_REMOTE_SHARD_NEUTRAL=0`)
    // resolves nothing: every pass row is simply "not proven" and re-runs locally.
    if (verdict.platformOnly) {
      const enabled = Boolean(neutral) && neutral.enabled !== false;
      // The job is already cancelled above, so a local-half rejection simply propagates.
      const localResult = await localPromise;
      const map = new Map();
      collect(localResult, map, 'local');
      const rows = Array.isArray(receipt.files) ? receipt.files : [];
      const acceptedRows = [];
      const reRun = [];
      let passCount = 0;
      let failCount = 0;
      for (const row of rows) {
        if (!row || typeof row.file !== 'string') continue;
        if (row.verdict !== 'pass') {
          failCount += 1;
          reRun.push(row.file);
          continue;
        }
        passCount += 1;
        let neutralOk = false;
        if (enabled) {
          const digest = safeLocalDigest(neutral, row.file, log);
          neutralOk = digest !== null && row.inputDigest === digest && safeIsNeutral(neutral, row.file, digest, log);
        }
        if (neutralOk) acceptedRows.push(row);
        else reRun.push(row.file);
      }
      for (const row of acceptedRows) {
        map.set(row.file, { file: row.file, verdict: 'pass', attempts: row.attempts, seconds: row.seconds, ranOn: 'remote', member });
      }
      if (reRun.length) {
        const reRunResult = await runLocal(reRun);
        collect(reRunResult, map, 'local');
      }
      const counts = {
        acceptedNeutral: acceptedRows.length,
        refusedNotProven: passCount - acceptedRows.length,
        refusedOther: failCount,
      };
      const outcome = acceptedRows.length ? 'accepted-neutral' : 'rejected';
      return finalize(input, map, { member, outcome, reasons: outcome === 'rejected' ? verdict.reasons : [], ...counts });
    }

    return localOnly('rejected', verdict.reasons, member, refusedAllCounts(remote.length));
  }

  // The receipt bound every field, so its rows are accepted as today -- and persisted as accepted.
  if (neutral) recordVerdicts(neutral, receiptLedgerRows(receipt, { member, accepted: true, reason: null }), log);
  const remoteFailRows = (Array.isArray(receipt.files) ? receipt.files : []).filter((row) => row && row.verdict !== 'pass').length;
  const map = await acceptRemoteShard({ receipt, localPromise, member, runLocal, cancelJob });
  return finalize(input, map, { member, outcome: 'accepted', reasons: [], acceptedNeutral: 0, refusedNotProven: 0, refusedOther: remoteFailRows });
}

function summarize(result) {
  const files = result && Array.isArray(result.files) ? result.files : [];
  const pass = files.filter((row) => row && row.verdict === 'pass').length;
  const fail = files.filter((row) => row && row.verdict === 'fail').length;
  const remotePass = files.filter((row) => row && row.verdict === 'pass' && row.ranOn === 'remote').length;
  return { rc: fail > 0 ? 1 : 0, pass, fail, remotePass };
}

module.exports = {
  splitForRemote,
  runWithRemoteOffload,
  summarize,
};
