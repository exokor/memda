#!/usr/bin/env node
'use strict';

// The ONE entry point a phase calls to run a shard, locally or
// distributed.
//
//   runShardWithRemote({ files, project, family, runShard, env, repoRoot, commit })
//     -> { rc, files:[{file, verdict, ...}], remote:{ member, outcome, reasons } }
//
// `runShard` is the LOCAL entry point (built elsewhere): `runShard({files, project, family}) ->
// {rc, files:[{file, verdict, ...}]}`. This function returns the SAME shape, so a caller swaps one
// call for the other with no other change.
//
// Sharding is ON by default: it is enabled unless `env.CTM_REMOTE_SHARD === '0'` (the opt-out). The
// member list is `env.CTM_REMOTE_SHARD_MEMBERS` (a comma list) when non-empty; otherwise the
// transport discovers members lazily from this machine's own CTM (see hub-transport.js). Either way
// an unusable pool is today's all-local run with ZERO added wait (./dispatch.js calls runLocal before
// any network wait or timer). A run with NO caller session (neither the `callerSessionId` option nor
// `CTM_SESSION_ID`) is all-local too, and reaches no hub at all: the hub would refuse any
// session it does not mirror from the target machine, so there is nothing to offload under. Machine
// names are never spelled here.
//
// Every run emits exactly one outcome line through `log` (default: one `[remote-shard] `-prefixed
// line on stderr), which is what the verify log records. The transport's own diagnostic lines flow
// through that SAME `log`, so a `no usable member` outcome is preceded by the reason it found none.

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { computeBinding } = require('./receipt.js');
const { runWithRemoteOffload, summarize } = require('./dispatch.js');
const { createHubTransport, shardRunner, resolveCallerSessionId } = require('./hub-transport.js');
const platformLedger = require('./platform-ledger.js');

/** The verify log's one writer: single lines on stderr, each prefixed `[remote-shard] `. */
function stderrLog(line) {
  process.stderr.write(`[remote-shard] ${line}\n`);
}

/** Sharding is ON by default; `CTM_REMOTE_SHARD=0` is the only opt-out. */
function remoteShardEnabled(env = process.env) {
  const value = env ? env.CTM_REMOTE_SHARD : undefined;
  return String(value == null ? '' : value) !== '0';
}

/** `CTM_REMOTE_SHARD_MEMBERS` -> a list of machine names (accepts an array too). */
function parseMembers(value) {
  if (Array.isArray(value)) return value.map((name) => String(name).trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  return value.split(',').map((name) => name.trim()).filter(Boolean);
}

/** The 40-hex tree of `commit` in `repoRoot`. */
function treeForCommit(commit, repoRoot, exec = execFileSync) {
  return String(exec('git', ['rev-parse', `${commit}^{tree}`], { cwd: repoRoot, encoding: 'utf8' })).trim();
}

/**
 * The per-file neutral-acceptance object runWithRemoteOffload consumes. The ledger is read ONCE per
 * run; the per-file digests are computed LAZILY (only a platform-only refusal asks for one). The
 * exclude set is the pinned shard-0 files plus every platform-sensitive source in the tree. `enabled`
 * carries CTM_REMOTE_SHARD_NEUTRAL so a disabled run still persists rows but accepts nothing.
 */
function buildNeutral({ files, repoRoot, projectRoot, project, pinned, env, log, ledgerPath: ledgerOverride }) {
  const file = ledgerOverride || platformLedger.ledgerPath(env);
  const excluded = new Set([...(pinned || []), ...platformLedger.platformSensitiveFiles(files, { projectRoot })]);
  const neutralMap = platformLedger.deriveNeutralSet(platformLedger.readVerdicts({ ledgerPath: file }), { exclude: excluded });
  let digests = null;
  const localDigest = (target) => {
    if (digests === null) {
      try {
        digests = platformLedger.fileDigests(files, { repoRoot, projectRoot, project, env, log });
      } catch (error) {
        // REPORT: a digest failure disables neutral acceptance (every file stays null), never the run.
        log(`remote-shard: digest computation failed: ${error && error.message ? error.message : error}`);
        digests = new Map();
      }
    }
    return digests.get(target) || null;
  };
  return {
    enabled: platformLedger.neutralEnabled(env),
    isNeutral: (target, digest) => platformLedger.isNeutral(neutralMap, target, digest),
    localDigest,
    record: (rows) => platformLedger.appendVerdicts(rows, { ledgerPath: file, log }),
    size: neutralMap.size,
  };
}

/**
 * Run a shard, offloading part of it to a pool member when CTM_REMOTE_SHARD_MEMBERS names one. The
 * remote result counts ONLY when its receipt verifies (./receipt.js); every other outcome re-runs
 * those files locally and the LOCAL verdict decides (./dispatch.js). Returns `{ rc, files, remote }`.
 */
async function runShardWithRemote({
  files,
  project,
  family,
  runShard,
  env = process.env,
  repoRoot,
  commit,
  log = stderrLog,
  platformNeutral = false,
  // Per-file neutral acceptance. `pinned` is the shard-0 set (resource class fixed-port /
  // platform-service) the caller already computed, folded into the never-neutral exclude set;
  // `ledgerPath` lets a test point the ledger at a temp dir (the default is the real cache dir).
  pinned,
  ledgerPath: ledgerOverride,
  execFileSync: exec = execFileSync,
  // Transport wiring. The gate passes none of these (the transport then resolves this machine's own
  // CTM); a test passes `baseUrl`/`fetch` so it drives a fake hub on port 0 and never touches a real
  // port, plus `availabilityCachePath` so it never writes the real `$HOME` cache. Each is forwarded
  // verbatim to createHubTransport, which owns its own defaults.
  baseUrl,
  fetch: fetchImpl,
  token,
  callerSessionId,
  tmpDir,
  availabilityCachePath,
  ...offloadOptions
} = {}) {
  const list = Array.isArray(files) ? files.slice() : [];
  const runLocal = (subset) => runShard({ files: subset, project, family });
  // Per-file neutral acceptance is opt-in: the caller supplies the shard-0 `pinned` set (and/or a
  // `ledgerPath`) to engage it. A caller that supplies neither -- e.g. a transport unit test that
  // never wired a ledger -- gets today's behaviour EXACTLY: no ledger read or write, no extra log
  // line. The gate matters because the default ledger lives in the real `$HOME` cache, which a test
  // must never touch; a test points `ledgerPath` at a temp dir to engage it safely.
  const neutralOn = platformLedger.neutralEnabled(env);
  const neutralRequested = pinned !== undefined || ledgerOverride !== undefined;
  let neutral = null;
  let neutralSetSize = 0;
  if (neutralRequested) {
    try {
      const spec = shardRunner(project);
      neutral = buildNeutral({
        files: list, repoRoot, projectRoot: path.join(repoRoot, spec.projectDirRel), project,
        pinned, env, log, ledgerPath: ledgerOverride,
      });
      neutralSetSize = neutral.size;
    } catch (error) {
      // REPORT: a failure to build the neutral object (an unknown project, an unresolvable root)
      // degrades to today's behaviour, never a shard failure.
      log(`remote-shard: neutral support unavailable: ${error && error.message ? error.message : error}`);
      neutral = null;
    }
  }
  // ONE line naming the run's neutral accounting, ALWAYS when neutrality is engaged -- even a run
  // that dispatched nothing. It rides the same `log` writer as the outcome lines; `enabled=0` still
  // prints (with the rows persisted by dispatch, nothing accepted).
  const printNeutralLine = (remoteCounts) => {
    const counts = remoteCounts || {};
    log(`neutral accepted-neutral=${counts.acceptedNeutral || 0} refused-not-proven=${counts.refusedNotProven || 0} refused-other=${counts.refusedOther || 0} neutral-set=${neutralSetSize} enabled=${neutralOn ? 1 : 0}`);
  };
  // The one all-local exit: run the whole list locally and record a `none` remote outcome.
  const allLocal = async (line) => {
    log(line);
    const result = await runLocal(list);
    if (neutralRequested) printNeutralLine(null);
    return { rc: summarize(result).rc, files: result.files, remote: { member: null, outcome: 'none', reasons: [] } };
  };

  if (!remoteShardEnabled(env)) return allLocal('disabled (CTM_REMOTE_SHARD=0): all-local');

  // The hub refuses any caller session it does not mirror from the target machine, so a
  // run with NO caller session must never reach the hub at all: it is today's all-local run, with no
  // transport built and no network call. The session is this run's explicit option or `CTM_SESSION_ID`
  // (there is no synthetic default: the constant that used to supply one is gone).
  const callerSession = resolveCallerSessionId(callerSessionId, env);
  if (!callerSession) return allLocal('no caller session (CTM_SESSION_ID unset): all-local');

  const members = parseMembers(env && env.CTM_REMOTE_SHARD_MEMBERS);
  let transport;
  try {
    transport = createHubTransport({
      members, repoRoot, commit, project, family, baseUrl, fetch: fetchImpl, token, callerSessionId: callerSession, tmpDir, env,
      enabled: true, discover: true, availabilityCachePath,
      // The transport's diagnostic lines (discovery failure, machine.state failure, a member unknown
      // or not an ancestor, the availability cache) go through the SAME writer as the outcome line, so
      // the verify log records WHY the pool was unusable instead of a bare "no usable member".
      log,
    });
  } catch (error) {
    // An unsupported project cannot be sharded, so it runs all-local exactly as it does with no
    // transport. Any other bad-options error is a caller bug and still throws.
    if (error && error.code === 'unknown_project') return allLocal('no usable member (probed): all-local');
    throw error;
  }

  const cached = transport.cachedAvailable();
  // A cached "no member" run needs no binding and pays no git call. When the cache says to probe, the
  // binding is computed up front; a tree this machine cannot resolve is not a shard failure, so the
  // run falls back to all-local.
  let expected = null;
  if (cached) {
    try {
      const spec = shardRunner(project);
      const tree = treeForCommit(commit, repoRoot, exec);
      expected = computeBinding({ repoRoot, tree, runnerPath: spec.runnerRel, projects: spec.lockProjects });
    } catch (error) {
      // REPORT via the outcome line: an unresolvable tree binds nothing, so run all-local.
      return allLocal('no usable member (probed): all-local');
    }
  }

  // Wrap `start` so the dispatched line is emitted from index.js the moment a job is actually put on
  // a member (job id + the tree the receipt will be checked against).
  const dispatch = { files: 0 };
  const wrappedTransport = {
    ...transport,
    start: async (args) => {
      const started = await transport.start(args);
      dispatch.files = Array.isArray(args.files) ? args.files.length : 0;
      log(`dispatched ${dispatch.files} file(s) to ${args.member} job=${started.jobId} tree=${expected && expected.tree}`);
      return started;
    },
  };

  const result = await runWithRemoteOffload({ files: list, runLocal, transport: wrappedTransport, expected, platformNeutral, neutral, ...offloadOptions });
  const summary = summarize(result);
  const remote = result.remote || { member: null, outcome: 'none', reasons: [] };
  if (remote.member == null) {
    log(`no usable member (${cached ? 'probed' : 'cached'}): all-local`);
  } else if (remote.outcome === 'accepted' || remote.outcome === 'accepted-neutral') {
    // Files the member ran and passed count as remote-pass; anything else sent to the member was
    // re-run locally (a remote FAIL, or a file not proven neutral), which is what `local-rerun`
    // reports. The tree-check passed in both cases: a platform-only refusal matched every binding
    // except the platform.
    const localRerun = Math.max(0, dispatch.files - summary.remotePass);
    log(`merged outcome=${remote.outcome} member=${remote.member} tree-check=ok remote-pass=${summary.remotePass} local-rerun=${localRerun}`);
  } else {
    log(`local fallback outcome=${remote.outcome} member=${remote.member} reason=${(remote.reasons || []).join(';')}`);
  }
  // The neutral accounting line, for every run that reached a member (the counts are zero on a
  // plain all-local run, where nothing was dispatched; that run's single outcome line already names
  // itself and the pinned transport tests assert it is the only line).
  if (remote.member != null) printNeutralLine(remote);
  return { rc: summary.rc, files: result.files, remote };
}

module.exports = {
  parseMembers,
  treeForCommit,
  remoteShardEnabled,
  stderrLog,
  buildNeutral,
  runShardWithRemote,
};
