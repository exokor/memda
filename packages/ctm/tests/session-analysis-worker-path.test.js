'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Shard S10 moved _recordAcceptedInteractiveInputForAnalysis and _handleInputPrepared VERBATIM out of
// server.js into lib/terminal-input-prepared.js, so their bodies read server.js bindings as
// `_deps.<name>`; append the module with that seam prefix stripped (shard S6 convention).
const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');

function sourceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing ${endMarker}`);
  return source.slice(start, end);
}

test('scheduled analysis worker V2 defaults on and dispatches one declared bounded batch op', () => {
  assert.match(source, /CTM_ANALYSIS_WORKER_V2\s*!==\s*'0'/);
  assert.match(source, /CTM_ANALYSIS_WORKER_SHADOW\s*===\s*'1'/);
  assert.match(source, /shadowEnabled:\s*_analysisWorkerShadowEnabled/);
  assert.match(source, /summarizeSessionAnalysisShadowComparison/);
  assert.match(source, /missingFromPrimaryCount=/);
  assert.match(source, /unexpectedInPrimaryCount=/);
  assert.match(source, /referenceParseErrors=/);
  assert.match(source, /orchestrateScheduledAnalysisTick/);
  const loader = sourceBetween(
    'async function _loadScheduledAnalysisCandidatesOffThread',
    '\nasync function runAnalysisBackground',
  );
  assert.match(loader, /_analysisWorkerCoordinator\.load/);
  assert.match(source, /_runReadPoolOp\(\s*'buildSessionAnalysisCandidates'/);
  assert.match(source, /desktopSnapshotPath:\s*_desktopIndex\.snapshotPath/);
  assert.match(source, /inventoryArtifactDir/);
  assert.match(source, /shadow:\s*_analysisWorkerShadowEnabled/);
  assert.doesNotMatch(loader, /getAllSessionFiles\(|parseSessionFile\(|getSessionAnalysis\(/);
  assert.doesNotMatch(loader, /fallback|runAnalysisBackground/);
});

test('scheduled path consumes compact worker candidates while manual path retains legacy parsing', () => {
  const body = sourceBetween(
    'async function runAnalysisBackground',
    '\nconst _analysisAdmissionV2Enabled',
  );
  const scheduledStart = body.indexOf('if (recentlyIdleOnly)');
  const legacyStart = body.indexOf('const sessionsToAnalyze = []', scheduledStart);
  assert.ok(scheduledStart >= 0 && legacyStart > scheduledStart, 'expected explicit scheduled/manual split');
  const scheduled = body.slice(scheduledStart, legacyStart);
  const manual = body.slice(legacyStart);
  assert.match(scheduled, /orchestrateScheduledAnalysisTick/);
  assert.match(scheduled, /loadSelection:\s*_loadScheduledAnalysisCandidatesOffThread/);
  assert.match(scheduled, /analyzeCandidates:\s*async\s*\(candidates, selection\)/);
  assert.match(scheduled, /deleteStaleSessionAnalysesFromArtifact/);
  assert.doesNotMatch(scheduled, /currentSessionIds|new Set|deleteStaleAnalyses\(/);
  assert.doesNotMatch(scheduled, /getAllSessionFiles\(|parseSessionFile\(|getSessionAnalysis\(/);
  // The manual/legacy path also walks off-thread
  // (getAllSessionFilesAsyncOnMain) and parses in read-pool batches
  // (_parseSessionMetaBatchOffThread) rather than a synchronous getAllSessionFiles()/
  // parseSessionFile() loop on main.
  assert.match(manual, /getAllSessionFilesAsyncOnMain\(\)/);
  assert.match(manual, /_parseSessionMetaBatchOffThread\(/);
  assert.doesNotMatch(manual, /getAllSessionFiles\(\)/);
  assert.doesNotMatch(manual, /parseSessionFile\(/);
  assert.match(manual, /getSessionAnalysis\(/);
  assert.match(manual, /deleteStaleAnalyses\(/);
  assert.match(source, /s\.analysisInput\s*\|\|\s*buildOutcomeAwareAnalysisInput/);
  assert.match(source, /analyses\.slice\(0,\s*batch\.length\)/,
    'LLM output application is capped to the bounded request batch');
  const groupingStart = body.indexOf('const allAnalyses = dbModule.getAllSessionAnalyses()');
  assert.ok(groupingStart > 0, 'manual grouping path remains');
  assert.match(body.slice(0, groupingStart), /if \(recentlyIdleOnly\)[\s\S]*return;/,
    'scheduled work returns before full analysis-corpus grouping');
});

test('scheduled worker failure or stale generation defers observably without local heavy fallback', () => {
  const loader = sourceBetween(
    'async function _loadScheduledAnalysisCandidatesOffThread',
    '\nasync function runAnalysisBackground',
  );
  const coordinator = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'session-analysis-worker-coordinator.js'),
    'utf8',
  );
  assert.match(coordinator, /deferred:\s*true/);
  assert.match(coordinator, /stale-generation/);
  assert.match(coordinator, /reportError/);
  assert.match(loader, /session-analysis.*defer/i);
  assert.doesNotMatch(loader, /getAllSessionFiles|parseSessionFile|getSessionAnalysis/);
});

test('accepted server input increments analysis generation and aborts only the active candidate request', () => {
  const input = sourceBetween(
    'function _recordAcceptedInteractiveInputForAnalysis',
    '\nasync function _handleInputPrepared',
  );
  assert.match(input, /_analysisWorkerCoordinator\.recordAcceptedInput/);
  // Shard S10: _handleInputPrepared is the last declaration in the appended module, so the handler
  // body now runs to the end of the composed source rather than to the next server.js declaration.
  const handler = source.slice(source.indexOf('async function _handleInputPrepared'));
  assert.match(handler, /_recordAcceptedInteractiveInputForAnalysis\(now\)/);
});

test('candidate op declaration enforces 20s deadline, 25 rows, and compact output bound', () => {
  const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
  assert.deepEqual(READ_POOL_OPS.buildSessionAnalysisCandidates, {
    class: 'batch',
    expectedMs: 20_000,
    deadlineMs: 20_000,
    maxRows: 25,
    maxInputBytes: 256 * 1024,
    maxOutputBytes: 640 * 1024,
    resumable: true,
    cancellable: true,
  });
});

test('unexpected scheduled LLM or upsert failures are reported, not only broadcast', () => {
  const helper = sourceBetween(
    'async function _analyzeSessionCandidateBatches',
    '\nasync function runAnalysisBackground',
  );
  assert.match(helper, /errorSink\.report\('session-analysis-batch'/);
});

test('scheduled generation ownership is rechecked after LLM completion and before every upsert', () => {
  const helper = sourceBetween(
    'async function _analyzeSessionCandidateBatches',
    '\nasync function runAnalysisBackground',
  );
  const batchStart = helper.indexOf('for (let i = 0;');
  const llmAwait = helper.indexOf('await callClaudeAsync', batchStart);
  const firstPostLlmGuard = helper.indexOf('assertGenerationOwned()', llmAwait);
  const upsert = helper.indexOf('await upsertAnalysis', firstPostLlmGuard);
  const upsertGuard = helper.lastIndexOf('assertGenerationOwned()', upsert);
  const postUpsertGuard = helper.indexOf('assertGenerationOwned()', upsert);
  assert.ok(batchStart >= 0, 'batch loop exists');
  assert.ok(helper.indexOf('assertGenerationOwned()', batchStart) < llmAwait,
    'generation is checked before starting each later batch');
  assert.ok(llmAwait >= 0 && firstPostLlmGuard > llmAwait && firstPostLlmGuard < upsert,
    'generation is checked after the awaited LLM and before applying its result');
  assert.ok(upsertGuard >= firstPostLlmGuard && upsertGuard < upsert,
    'generation is checked immediately before every upsert');
  assert.ok(postUpsertGuard > upsert,
    'generation is checked after the awaited DB-owner write returns');

  const scheduled = sourceBetween(
    'async function runAnalysisBackground',
    '\nconst _analysisAdmissionV2Enabled',
  );
  assert.match(scheduled, /isCurrentGeneration:\s*\(generation\)\s*=>\s*_analysisWorkerCoordinator\.isCurrentGeneration\(generation\)/);
  assert.match(scheduled, /signalForGeneration\(\s*selection\.generation,?\s*\)/);
  assert.match(scheduled, /action:\s*'upsertSessionAnalysis'/);
  assert.match(scheduled, /signal:\s*generationSignal/);
});
