'use strict';
const S = require('../state');
const loadCache = require('../parts/01-load-cache');
const readDelegated = require('../parts/02-read-delegated');
const parseConfig = require('../parts/03-parse-config');







{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; S.spawnSync = __split_t.spawnSync; }

S.flakyLedgerLib = require('../../flaky-ledger-lib');
S.testGroupsLib = require('../../lib-test-groups');
S.quarantineLib = require('../../quarantine-lib');
S.platformSkipsLib = require('../../platform-skips-lib');
{ const __split_t = require('../../lib-test-env'); S.fileTimeoutMsFor = __split_t.fileTimeoutMsFor; S.tierForFile = __split_t.tierForFile; S.createRunTmpRoot = __split_t.createRunTmpRoot; S.childLauncherEnv = __split_t.childLauncherEnv; }
{ const __split_t = require('../../test-process-launcher'); S.ChildProcessRegistry = __split_t.ChildProcessRegistry; S.PARENT_PROCESS_REGISTRY_ENV = __split_t.PARENT_PROCESS_REGISTRY_ENV; S.TestProcessLauncher = __split_t.TestProcessLauncher; S.classifyHarnessAttribution = __split_t.classifyHarnessAttribution; S.digestFiles = __split_t.digestFiles; S.hasCompleteTapSummary = __split_t.hasCompleteTapSummary; S.attemptCause = __split_t.attemptCause; }
{ const __split_t = require('../../test-resource-scheduler'); S.TestResourceScheduler = __split_t.TestResourceScheduler; }
{ const __split_t = require('../../test-slot-broker'); S.HostSlotBroker = __split_t.HostSlotBroker; S.hostPortBlockDir = __split_t.hostPortBlockDir; S.isAdmissionError = __split_t.isAdmissionError; S.ADMISSION_EXIT_CODE = __split_t.ADMISSION_EXIT_CODE; S.formatAdmissionFailure = __split_t.formatAdmissionFailure; }
{ const __split_t = require('../../test-slot-broker'); S.failurePrimaryExitCode = __split_t.failurePrimaryExitCode; S.receiptRecordedFailRow = __split_t.receiptRecordedFailRow; }
{ const __split_t = require('../../test-slot-delegation'); S.DESCRIPTOR_ENV = __split_t.DESCRIPTOR_ENV; S.decodeDescriptor = __split_t.decodeDescriptor; S.validateDescriptor = __split_t.validateDescriptor; S.DelegatedSlotBroker = __split_t.DelegatedSlotBroker; }
{ const __split_t = require('../../test-broker-context'); S.resolveBrokerContext = __split_t.resolveBrokerContext; S.contextEnv = __split_t.contextEnv; S.gitLayout = __split_t.gitLayout; }
{ const __split_t = require('../../test-result-schema'); S.writeTestResultAtomic = __split_t.writeTestResultAtomic; }
S.gateCoverage = require('../../test-gate-coverage');
S.graphLib = require('../../test-impact-graph');
S.digestLib = require('../../test-input-digest');
S.resultCacheLib = require('../../test-result-cache');
// The guard owner records each file's execution
// window, so a later detection names the files running when the marker appeared.
S.tmpLeakGuard = require('../../tmp-leak-guard');
{ const __split_t = require('../../split-rerun-eligibility'); S.splitRerunForSpecs = __split_t.splitRerunForSpecs; S.markChangedTests = __split_t.markChangedTests; S.splitRerunOf = __split_t.splitRerunOf; }
{ const __split_t = require('../../tap-failure-text'); S.extractFailureMessage = __split_t.extractFailureMessage; }

S.PROJECTS = new Set(['ctm', 'memda', 'root']);

// The per-file cache descriptor and the cache-authority helpers it needs live in their own
// module, so this frozen file keeps only thin call sites.
{ const __split_t = require('../../lib-test-cache-descriptor'); S.ACTUAL_TOOLCHAIN_IDENTITY = __split_t.ACTUAL_TOOLCHAIN_IDENTITY; S.unknownCacheInputs = __split_t.unknownCacheInputs; S.cacheSourceKnown = __split_t.cacheSourceKnown; S.closureSourceKnown = __split_t.closureSourceKnown; S.undeclaredClosureReads = __split_t.undeclaredClosureReads; S.slash = __split_t.slash; S.projectFile = __split_t.projectFile; S.cacheDescriptorFor = __split_t.cacheDescriptorFor; }

if (S.__require.main === S.__module) {
  let config;
  try {
    config = parseConfig.parseConfigArg(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[test-runner-adapter] ${error.message}\n`);
    process.exitCode = 1;
  }
  if (config) {
    parseConfig.runAdapterCli(() => readDelegated.runProjectTestFiles({ ...config, baseEnv: process.env }));
  }
}

S.__module.exports = {
  backgroundBrokerOwner: loadCache.backgroundBrokerOwner,
  // The warm plan (packages/ctm/lib/landing/warm.js) builds the SAME cache graph a
  // runner would, so its planned digests match the run's.
  loadCacheGraph: loadCache.loadCacheGraph,
  exitHangDetail: loadCache.exitHangDetail,
  resolveTree: loadCache.resolveTree,
  runAdapterCli: parseConfig.runAdapterCli,
  annotateCacheEligibility: loadCache.annotateCacheEligibility,
  attributeRedFailures: loadCache.attributeRedFailures,
  attemptsFor: loadCache.attemptsFor,
  buildUnitBundleEntries: loadCache.buildUnitBundleEntries,
  changedPathsFromPlan: loadCache.changedPathsFromPlan,
  changedTestFilesForProject: loadCache.changedTestFilesForProject,
  deriveFileSpec: loadCache.deriveFileSpec,
  resourceRequestFor: loadCache.resourceRequestFor,
  groupHasMembers: loadCache.groupHasMembers,
  groupLimit: loadCache.groupLimit,
  inferLane: loadCache.inferLane,
  legacyAttemptVerdict: loadCache.legacyAttemptVerdict,
  extractFailureMessage: S.extractFailureMessage,
  failureTextFor: loadCache.failureTextFor,
  normalizeFailureText: loadCache.normalizeFailureText,
  parseConfigArg: parseConfig.parseConfigArg,
  planBundles: loadCache.planBundles,
  bundleResourcesFor: loadCache.bundleResourcesFor,
  runProjectTestFiles: readDelegated.runProjectTestFiles,
  canonicalizeImmediateResultParent: loadCache.canonicalizeImmediateResultParent,
  shadowCompareAttemptVerdict: loadCache.shadowCompareAttemptVerdict,
  printResult: loadCache.printResult,
};