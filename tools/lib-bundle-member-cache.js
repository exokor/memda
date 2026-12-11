'use strict';

// The bundle-member
// cache annotation. A bundle entry's members never get their own fileSpec, so the
// caller (tools/test-runner-adapter.js's annotateCacheEligibility) puts the SAME
// per-file cache descriptor a single-file run of that member carries -- the exact
// `{ eligible, digest }` it would be looked up by -- on the bundle entry under
// `fileSpec.cache.members[<member rel>]`. The launcher DERIVES NO DIGEST OF ITS
// OWN: it only reads that caller-supplied digest, so a member served (or
// recorded) inside a bundle is keyed identically to the standalone run of the
// same file.
//
// This module is the launcher-side half of that logic, extracted out of
// tools/test-process-launcher.js (the frozen launcher may only shrink), so
// the launcher keeps thin call sites. Behaviour is unchanged: every entry point
// below is the code that used to run inline, taking the launcher instance as its
// first argument.

const fs = require('node:fs');
const path = require('node:path');
const { createTestResult, writeTestResultAtomic, validateCachedSourceEvidence, captureCacheHit } = require('./test-result-schema');
const { computeTaskVerdict } = require('./task-verdict');

// CTM_TEST_CACHE_BUNDLE_MEMBERS: default ON in source (`!== '0'`); `0` restores
// today's behaviour exactly (a bundled member is never looked up and never
// recorded, cacheDecision stays 'bundle'). Read at CALL time, never captured at
// module load.
function bundleMembersCacheEnabled(env = process.env) {
  try {
    return String(env?.CTM_TEST_CACHE_BUNDLE_MEMBERS ?? '') !== '0';
  } catch {
    return false; // an unreadable env projection is not the enabled state
  }
}

// The per-member descriptor map, or null when the caller supplied none (today's
// bundles). A hostile/absent/malformed map is simply "no annotation" -- never an
// exception into the run.
function bundleMemberCacheEntries(cacheInfo) {
  try {
    const members = cacheInfo?.members;
    if (!members || typeof members !== 'object' || Array.isArray(members)) return null;
    return members;
  } catch {
    return null;
  }
}

// The one digest shape the content-addressed cache accepts. A member whose
// descriptor is missing, ineligible or malformed is simply not cacheable: it
// runs inside the bundle exactly as it does today.
function bundleMemberCacheDigest(entry) {
  try {
    if (!entry || entry.eligible !== true) return null;
    const candidate = entry.digest;
    return typeof candidate === 'string' && /^[a-f0-9]{64}$/.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// The ONE content-addressed pre-check, shared by the
// single-file path and the bundle-member path so a hit means exactly the same
// thing in both. Returns the synthetic CACHED row when THIS run can own verified
// evidence for `digest`, else null: a miss, a stale FAIL row, or a hit whose
// ownership cannot be proven -- in which case the caller spawns exactly as it
// always did. The row is NOT completed here; the caller decides when the unit
// is finished (tools/test-process-launcher.js `_completeRow`).
//
// Ask for evidence THIS run can own (its own run root and the
// receipt it is about to persist), then verify that ownership before a single
// spawn is elided. The hit's fields are read ONCE into locals; a bare, legacy,
// malformed or foreign hit is a miss, and an explicitly injected callout that
// throws keeps its own contract (it is not caught).
function serveCacheHit(launcher, options, { relFile, digest, fileTimeoutMs, processTimeoutMs, onDecision }) {
  const rawHit = launcher.resultCache.lookup(digest, {
    file: relFile,
    evidenceRoot: options.outputRoot,
    consumerReceiptPath: options.resultPath,
    context: options.cacheLookupContext,
    onDecision,
  });
  const hit = captureCacheHit(rawHit, relFile, digest);
  if (!hit) return null;
  const hitSource = hit.receiptPath;
  const nowIso = launcher._at();
  const cachedAttempt = {
    attempt: 0,
    verdict: 'CACHED',
    cached: true,
    source: hitSource,
    startedAt: nowIso,
    finishedAt: nowIso,
    durationMs: 0,
    fileTimeoutMs,
    processTimeoutMs,
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    outputBytes: 0,
    outputPath: null,
    outputDigest: null,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    records: [],
    skips: [],
    failed: [],
    quarantined: [],
    resources: {},
  };
  const cachedResult = {
    file: relFile,
    verdict: 'CACHED',
    exitCode: 0,
    reasons: [`cache hit: digest ${digest} recorded at ${hit.recordedAt} on ${hit.hostId}`],
    attempts: [cachedAttempt],
    skips: [],
    quarantined: [],
    digest,
    cached: true,
    source: hitSource,
  };
  // The hit is only usable when the consuming run owns a labeled snapshot
  // under its own evidence root whose copied bytes still hash correctly.
  // Capture the SAME snapshot text read by the ownership validator. Its
  // only readFileSync is the canonical owned snapshot; raw evidence keeps
  // its existing bounded no-follow fd/hash checks. Never reread a producer
  // path or substitute another snapshot after successful validation.
  let ownedSnapshotText;
  const owned = validateCachedSourceEvidence(cachedResult, {
    consumerReceiptPath: options.resultPath,
    cacheEvidenceRoot: options.outputRoot,
    fsImpl: { ...fs, readFileSync(...args) {
      const text = fs.readFileSync(...args);
      ownedSnapshotText = text;
      return text;
    } },
  });
  if (!owned.ok) return null;
  const sourceRow = JSON.parse(ownedSnapshotText).tests[0];
  // CACHED rows report only observations ALREADY recorded by their
  // validated original native row. Legacy omissions remain unknown:
  // never reparse raw TAP into historical metadata or execution credit.
  if (Array.isArray(sourceRow.skips)) {
    cachedAttempt.skips = structuredClone(sourceRow.skips);
    cachedResult.skips = structuredClone(sourceRow.skips);
  }
  cachedResult.cacheDecision = 'hit';
  return cachedResult;
}

// A member whose OWN input digest has a verified PASS
// in the content-addressed cache is served here as a synthetic CACHED row --
// exactly the single-file pre-check above (`serveCacheHit`), never a second
// digest algorithm. The bundle child is then formed from the REMAINING members
// only, and a bundle with nothing left spawns no process at all.
// `options.bundleCache` is the caller's per-member descriptor map (the same
// `{ eligible, digest }` a single-file run of that member carries); with no
// annotation, or with CTM_TEST_CACHE_BUNDLE_MEMBERS=0, every member bundles
// exactly as before.
//
// `resolveTimeoutMs` is the launcher's own `resolveTimeout(value, relFile)` -- the
// per-file timeout resolution this loop must use verbatim.
function serveBundleMembers(launcher, options, resolveTimeoutMs) {
  const memberCache = (!launcher.noCache && launcher.resultCache && bundleMembersCacheEnabled(options.baseEnv))
    ? bundleMemberCacheEntries(options.bundleCache) : null;
  const servedRows = [];
  const pendingMembers = [];
  for (const rel of options.bundleSpec.files) {
    const digest = memberCache ? bundleMemberCacheDigest(memberCache[rel]) : null;
    if (!digest) { pendingMembers.push(rel); continue; }
    const memberFileTimeoutMs = resolveTimeoutMs(options.fileTimeoutMs, rel);
    const served = serveCacheHit(launcher, options, {
      relFile: rel,
      digest,
      fileTimeoutMs: memberFileTimeoutMs,
      processTimeoutMs: memberFileTimeoutMs + 250,
      onDecision: null,
    });
    if (!served) { pendingMembers.push(rel); continue; }
    launcher._completeRow(options, served);
    servedRows.push(served);
  }
  if (servedRows.length) {
    process.stdout.write(`[launcher] bundle ${options.bundleSpec.id}: ${servedRows.length} member(s) served from cache, ${pendingMembers.length} bundled\n`);
  }
  return { memberCache, servedRows, pendingMembers };
}

// After ONE clean bundle attempt,
// each member's PASS is recorded in the content-addressed cache under that
// member's OWN input digest -- the caller-supplied digest a standalone run of
// the same file is looked up by, never a digest derived here.
//
// The recorded native row CANNOT be the bundle-attributed row the suite receipt
// carries: the cache's source-row validator (tools/test-result-schema.js
// `validateCapturedNativeRow`) refuses a row whose attempt carries a `bundle`
// marker or a qualification, and requires the row's own `digest` binding, a
// complete terminal TAP summary and a positive cleanup proof. So each clean
// member's PASS is written as a plain single-file-shaped source row -- its own
// depth-0 TAP block, its own digest, the bundle attempt's real output artifact
// and its real cleanup receipt -- into one private per-bundle evidence receipt
// under this run's own output root (the same lifetime the single-file path's
// source rows and copied outputs have). Nothing about the bundle rows in the
// suite receipt changes: they keep their 'bundle' cacheDecision and provenance.
//
// Eligibility is deliberately bundle-wide: a bundle that did not exit
// 0, printed TEST_BUNDLE_CLEANUP_FAILED, left a member without an ok depth-0 row
// or its completion authority, or reran/FLAKY'd a member records NOTHING here.
// Callers contain every throw: cache evidence never changes a verdict.
//
// `verifiedAttemptCleanup` / `parseTapSkipObservations` are the launcher's own
// module-scope helpers (tools/test-process-launcher.js), passed in so this module
// never has to reach back into the launcher.
function recordBundleMembers(launcher, {
  options, bundleSpec, bundleAttempt, memberCache, byName, fileTimeoutMsForMember,
  verifiedAttemptCleanup, parseTapSkipObservations,
}) {
  if (!launcher.resultCache || typeof launcher.resultCache.record !== 'function') return [];
  // The bundle-wide cleanliness gate. ANY other outcome -- a nonzero exit, a
  // TEST_BUNDLE_CLEANUP_FAILED line, a kill/cancel/starve, an unverified cleanup
  // proof, or ONE member without its ok depth-0 row and completion authority --
  // records NOTHING for ANY member (they keep today's single-file rerun path).
  if (bundleAttempt.exitCode !== 0 || bundleAttempt.bundleCleanupFailure
    || bundleAttempt.timedOut || bundleAttempt.cancelled || bundleAttempt.starved) return [];
  if (!verifiedAttemptCleanup(bundleAttempt)) return [];
  const completed = bundleAttempt.bundleMemberCompletionAuthority;
  if (!Array.isArray(completed)) return [];
  const unclean = bundleSpec.files.filter((rel) => {
    const member = byName.get(rel);
    return !member || member.ok !== true || !completed.includes(rel);
  });
  if (unclean.length) return [];
  const tree = options.tree;
  // The cache row binds its producer tree; without a real tree there is nothing
  // to bind and nothing is recorded (never a fabricated '0'*40 tree).
  if (typeof tree !== 'string' || !/^[a-f0-9]{40}$/.test(tree)) return [];
  // Every member is ok and complete, so no member rerun was ever enqueued: a
  // member that passed inside the shared child cannot also be FLAKY.
  const records = [];
  for (const rel of bundleSpec.files) {
    const digest = bundleMemberCacheDigest(memberCache[rel]);
    if (!digest) continue;
    const member = byName.get(rel);
    const resolvedFileTimeoutMs = fileTimeoutMsForMember(rel);
    const attempt = {
      attempt: 1,
      verdict: 'PASS',
      startedAt: bundleAttempt.startedAt,
      finishedAt: bundleAttempt.finishedAt,
      durationMs: Math.max(0, Math.round(typeof member.durationMs === 'number' ? member.durationMs : 0)),
      fileTimeoutMs: resolvedFileTimeoutMs,
      processTimeoutMs: resolvedFileTimeoutMs + 250,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      terminalExitStall: false,
      exitHang: false,
      outputBytes: bundleAttempt.outputBytes,
      // The REAL artifact this member's TAP block was read from, and its real
      // digest -- the same evidence the bundle attempt itself persisted.
      outputPath: bundleAttempt.outputPath,
      outputDigest: bundleAttempt.outputDigest,
      outputTruncated: false,
      terminalSummaryComplete: true,
      stdout: member.blockText,
      stderr: '',
      records: [{ name: member.name, ok: true, skip: null, skipReason: '' }],
      skips: parseTapSkipObservations(member.blockText),
      failed: [],
      quarantined: [],
      cleanup: bundleAttempt.cleanup,
      resources: bundleAttempt.resources,
    };
    // A member's row verdict is decided by the SAME pure verdict function every
    // other row uses: only a real PASS is recordable (a SKIPPED/QUARANTINED
    // member is not a green first-attempt result).
    const verdict = computeTaskVerdict({ mode: options.mode, attempts: [attempt], quarantined: [], skips: attempt.skips, expectedSkips: [] });
    if (verdict.verdict !== 'PASS') continue;
    records.push({
      digest,
      file: rel,
      row: {
        file: rel,
        verdict: 'PASS',
        exitCode: 0,
        reasons: [],
        attempts: [attempt],
        skips: attempt.skips,
        quarantined: [],
        digest,
        cacheDecision: 'bundle',
      },
    });
  }
  if (!records.length) return [];
  const evidenceDir = path.join(options.outputRoot, 'bundle-member-sources');
  const evidencePath = path.join(evidenceDir, `${bundleSpec.id.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  const receipt = createTestResult({
    tree,
    artifactDigest: bundleAttempt.outputDigest,
    lane: options.lane,
    phases: records.map(({ row }) => ({
      id: row.file,
      startedAt: row.attempts[0].startedAt,
      finishedAt: row.attempts[0].finishedAt,
      durationMs: row.attempts[0].durationMs,
      verdict: row.verdict,
    })),
    tests: records.map(({ row }) => row),
    skips: records.flatMap(({ row }) => row.skips.map((skip) => ({ file: row.file, ...skip }))),
    flaky: [],
    quarantined: [],
    resources: { usage: null, leases: records.map(({ row }) => ({ file: row.file, ...row.attempts[0].resources })) },
    startedAt: bundleAttempt.startedAt,
    finishedAt: bundleAttempt.finishedAt,
    verdict: 'PASS',
    planPath: null,
  });
  writeTestResultAtomic(receipt, evidencePath);
  for (const { digest, file } of records) {
    launcher.resultCache.record(digest, {
      verdict: 'PASS',
      file,
      tree,
      receiptPath: evidencePath,
      recordedAt: launcher._at(),
    });
  }
  return records.map(({ file }) => file);
}

module.exports = {
  bundleMembersCacheEnabled,
  bundleMemberCacheEntries,
  bundleMemberCacheDigest,
  serveCacheHit,
  serveBundleMembers,
  recordBundleMembers,
};
