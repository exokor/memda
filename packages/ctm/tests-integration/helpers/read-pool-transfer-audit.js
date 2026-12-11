'use strict';

/*
 * The read-pool worker's complete transfer/bounded classification audit, extracted from
 * tests-integration/read-pool.test.js so that file stays under its file-size freeze.
 *
 * Pure mechanical move: no op name, count, duplicate guard, DI regex or assertion changed. All ambient
 * context is injected by the caller (test/assert/fs/path/extractFunctionSource + testDir), so every path
 * this helper builds keeps the ORIGINAL entry file's __dirname semantics -- `testDir` IS the entry's
 * __dirname (tests-integration/). Production requires are rewritten relative to THIS file's own
 * location (tests-integration/helpers/ -> ../../workers/...), never left pointing at the old entry dir.
 *
 * The two module reads below are the SPLIT-AWARE ones (the worker was split into a loader plus parts
 * after this audit was written); every classification, count, duplicate guard and assertion is
 * unchanged, only the source those assertions read.
 */

const { createReadPoolOperationSources, ENTRY_REL } = require('../../tests/helpers/read-pool-operation-sources');
const logical = require('../../../../tools/logical-source.js');

// The four conversation-read operations whose worker case arm only DELEGATES to
// workers/conversation-read-operations.js#runConversationReadOperation: the conversation change
// feed (ctmConversationChanges / ctmConversationItems) and the two prompt-origin provenance reads
// (resolvePromptOriginAuthorities / resolveSourceBoundAuthority). They are classified as
// transfer-backed, but their transfer is proven by EXECUTING the extracted module at the bottom of this
// helper, not by a `_transferJson` regex inside the worker switch -- that arm is a single delegation.
const CONVERSATION_READ_OPS = Object.freeze([
  'ctmConversationChanges',
  'ctmConversationItems',
  'resolvePromptOriginAuthorities',
  'resolveSourceBoundAuthority',
]);

function registerReadPoolTransferAudit({ test, assert, fs, path, extractFunctionSource, testDir }) {
  // The read-pool worker is a SPLIT entry: `workers/read-pool-worker.js` is a loader that
  // requires its state/parts/init files, and whole op groups are handed to exported async leaves in
  // three worker-private modules. Reading the loader's own bytes would see zero `case` labels and no
  // op body at all, so both readers are the split-aware ones:
  //   * readLogicalSource() concatenates the manifest's files (tests/helpers/source-slice.js);
  //   * createReadPoolOperationSources() resolves every case label to the file that really implements
  //     it (tests/helpers/read-pool-operation-sources.js) and returns that owner's own case text.
  const logicalWorkerPath = path.resolve(path.join(testDir, '..', 'workers', 'read-pool-worker.js'));
  const workerSource = require('../../tests/helpers/source-slice').readLogicalSource(logicalWorkerPath);
  const createReadPoolOperationSources = require('../../tests/helpers/read-pool-operation-sources').createReadPoolOperationSources;
  test('read-pool operation audit marks every unbounded result as transfer-backed', async () => {
    const transferOps = [
      'statFiles',
      'statTranscripts',
      'seedRowCursorRegistry',
      'seedScopedRowCursorRegistry',
      'codexFullTokenScan',
      // Newer ops (all _transferJson-backed):
      'computeSessionTokenUsage',            // cold token seed
      'latestContextTruthBatch',             // heartbeat truth batch
      'readRuntimeProjection',               // runtime registry/context/lineage/replay
      'readRuntimeInputEnvelope',            // durable input dedup lookup
      'findRuntimeInputEnvelope',            // delivered input confirmation lookup
      'readPromptSubmissionDiagnostics',     // bounded prompt delivery diagnostics
      'readLaunchMetadata',                  // bounded launch identity/title/model projection
      'readSessionOwnership',                // bounded ownership projection for hot input gates
      'findCodexThreadForSession',           // background Codex rollout/state discovery
      'readHistoryTransitionSnapshot',       // exact-owner, bounded native history metadata snapshot
      'verifyHistoryTransitionFork',          // Native fork readback and checkpoint verification
      'readCanonicalAgentEvents',            // startup canonical cache hydration
      'getHostedRuntimeStorageContext',       // hosted read-only status projection
      'readConversationImportDiagnostics',   // bounded conversation-import freshness diagnostics
      'readConversationProjectionDiagnostics', // batch-lane projection doctor, off the hot path
      'readResumeReadyHistory',            // bounded resume-ready conversation projection
      'readMemdaProjectionManifestHealth', // bounded Memda projection manifest aggregate
      'readRemoteSecuritySummary',            // bounded remote-device aggregate projection
      'nativeSubagentCodexDescendants',      // bounded Codex subagent descendant walk
      'listRemoteSubmissions', 'getRemoteIdempotentResult', 'getRemoteCommandReceipt', // bounded phone-submission lifecycle listing and keyed receipt read
      'hasLegacyRemoteCommandPresence', 'getRemoteCommandPublicIdentity', 'listScopedRemoteSubmissions',
      'getAcceptedRootJobMetadata', 'getLatestRootJobDeliveryReceipt',
      'getSessionMessageFullContent',         // explicit overflow hydration from the validated source range
      'getSessionMessagesHwm',                // compact durable row HWM + owning projection epoch
      'restoreInterruptionTail',             // restore tail read
      'getMemdaHistoryWindow',              // bounded page + compact all-user prompt index
      'appVersionSignature',                 // stat+hash off main
      'staticAssetEpoch',                    // live full-tree asset drift, off main
      'loadAgentSessionsCompact',            // reconciliation map load
      'parseSessionMetaBatch',               // new-file metadata parse
      'getSessionIdentitiesCompact',         // model-sync identity batch
      'findSessionTextMentions',             // terminal-link read grant (bounded: 4 needles / 8 rows)
      'resolveAgentModels',
      'resolveSessionFiles',
      'resolveHeartbeatTokenPaths',
      'getSessionTimelineSummary',
      'parseSessionFiles',
      'getAllSessionsData',
      'ghostReaperCandidates',
      'requestControlRead',
      'readControlSnapshot',
      'readSessionMessageExclusions',
      'readSessionDiagnostics',
      // Worker side of the /api/diagnostics/session-diagnostics route added by the session-memory
      // campaign. _transferJson-backed and bounded twice over in its own body: limit
      // clamps to <=500 rows and the window clamps to <=168 hours before the query runs.
      'listSessionDiagnostics',
      'readMemdaPendingPermissions',
      'extractMemdaRuntimeDiagnostics',
      'scanRecentSessions',
      'loadBroadcastPayloadRows',
      'searchSessionFtsCorpus',
      'searchSessionConversations',
      'searchSessionVectors',
      'listSessionRowMetadata',
      'listPrompts',
      'listPromptExecutions',
      'listPromptExecutionPairs',
      'listPromptExecutionSessions',
      'promptDomainStats',
      'promptHarvestStats',
      'loadCursorConversation',
      'computeUserPromptIndex',
      'projectSessionMessagesPage',
      'parseJsonlTail',
      'parseTranscriptDelta',
      'loadTranscriptMessagesBounded',        // bounded transcript-store read (was the on-main `transcript-store:bounded-fallback`)
      'loadMemdaCtmHistory',
      'loadMemdaTurnContext',
      'getSessionMessagesPage',
      'getSessionMessagesArray',
      'getSessionMessagesRecent',
      'getSessionRowMetadata',
      'loadCodingJournalOutcomes',            // bounded outcome-aware idle analysis rows
      'buildSessionAnalysisCandidates',       // bounded recently-idle candidate primitives
      'readRuntimeThreadHistory',
      'titleCandidates',
      'backfillAgentTitles',                 // session-name read: one <=20-row page, <=64 KiB tail per row, _transferJson-backed
      'sessionSearchStatus',
      'sessionIntegrityDetect',
      'auditRelink',
      'listSessionRowMetadata',
      'renderRolloutHistory',
      'renderRolloutHistoryWindow',
      'readTranscriptHistoryWindow',
      // One bounded page of a
      // native child's transcript, parsed by the shared reader (lib/native-subagent-review-page.js)
      // on the worker thread. _transferJson-backed; lib/read-pool-op-registry.js bounds it at
      // maxRows 100 / maxOutputBytes 768KiB (the reader's own MAX_WIRE_BYTES) and the reader caps its
      // raw source read at 128KiB per page. No main-thread DB read: the worker opens the read-only
      // routed handle and receives the cursor secret as a HEX string (a Buffer would arrive as a
      // Uint8Array under structured clone).
      'readNativeSubagentReview',
      'readScrollbackSnapshotRecord',
      'readRuntimeTasks',
      'readSessionRuntimeAuthorityReadiness',
      'startupTasksScan',
      'ctmSessionMemorySearch',
      'ctmSessionMemoryContext',
      'ctmSessionMemoryHealth',
      'ctmSessionMemoryContextPack',
      'ctmConversationChanges', // Change feed: bounded page (limit-clamped), _transferJson-backed
      'ctmConversationItems',   // Change feed bootstrap snapshot page, _transferJson-backed
      // Provenance reads. Transfer-backed like
      // every other read-pool page; their worker case arm delegates to
      // workers/conversation-read-operations.js#runConversationReadOperation, proven by the DI /
      // real-SQLite execution of that module below rather than by a regex inside the worker switch.
      'resolvePromptOriginAuthorities',
      'resolveSourceBoundAuthority',
      // One page of archived scrollback rows. Bounded twice over — server.js clamps
      // count to ARCHIVE_READ_MAX_ROWS (2000) before dispatch, and the worker charges every
      // row through createStreamingByteBound against the op's declared 4MB maxOutputBytes.
      'readScrollbackArchive',
      'readScrollbackSnapshotRecord',
      'readRuntimeTasks',
      'renderRolloutHistoryWindow',
      // Added when the diagnostics-listing op landed without an audit classification, which is
      // exactly what this audit exists to catch. It qualifies as transfer-backed: the worker
      // returns through `_transferJson(...)` (framed/bounded parse on main, no raw-buffer opt-out),
      // and lib/read-pool-op-registry.js bounds it at maxRows 500 / maxOutputBytes 2MB with the
      // query itself clamping `limit` to 500 and `hours` to 168.
      'listSessionDiagnostics',
      // The memda-permission-reconcile tick's
      // two plain reads, moved off the main thread. _transferJson-backed; bounded by
      // lib/read-pool-op-registry.js's maxRows 600 / maxOutputBytes 4MB, with the
      // forwarding query itself clamping `limit` to 500 and the pty query fixed at 500.
      'memdaPermissionReconcileRead',
      // Codex rollout metadata for the session-file walk.
      // _transferJson-backed; bounded by lib/read-pool-op-registry.js's maxRows 64 (the
      // batch's own per-call path cap).
      'codexRolloutMetadataBatch',
      // The session-metadata-sync
      // job's whole read decision (row selection + logical stat + Codex fallback discovery +
      // effective compact-bak size), off the main thread. _transferJson-backed; bounded by
      // lib/read-pool-op-registry.js at maxRows 5000 / maxOutputBytes 2MB (the op's own per-request
      // row ceiling), with the job partitioning live ids and clamping the cold page before dispatch.
      'sessionMetadataBatch',
      // Canonical usage accounting is a read-only, bounded transfer from the
      // telemetry domain; the shared observations/accounting/reporting arm uses
      // _transferJson in the worker (the scoped/task/turn usage reads were retired).
      'readUsageObservations',
      'readUsageAccounting',
      'readUsageReporting',
      'readUsageLedgerSession',   // usage-ledger session read model, _transferJson-backed
      'readUsageLedgerPrompt',
      'readUsageLedgerCalls',     // usage-ledger keyset call page, _transferJson-backed
      // One keyset page of the CORE
      // agent_sessions source catalog. _transferJson-backed; bounded by
      // lib/read-pool-op-registry.js at maxRows 201 / maxOutputBytes 1MB, with the reader itself
      // clamping `limit` to 1..200 and returning no prompt text.
      'readUsageLedgerSources',
      'resolveResumeRung',                    // resume ladder: rung + store coverage, _transferJson-backed (maxOutputBytes 64KB)
      'buildResumeContext',                   // resume-from-store: whole-turn budget (maxOutputBytes 2MB+64KB), _transferJson-backed
    ];
    const directBufferOps = [
      'getAcceptedRootJobText',
      'getCanonicalConversationResponse',
      'buildRecentCatalogVariants',
      'buildSessionExportResponse',
      'serializeHeartbeatDelta',
      // The session-list broadcast fan-out payload,
      // serialised once off-main. _transferBuffer-backed, same shape as serializeHeartbeatDelta.
      'serializeSessionListPayload',
      'buildConversationPageV4', // contract v4 turn page: bounded by maxBytes elision; bytes, or a small { error }
    ];
    const selfBoundedPageOps = [
      'buildSessionMessagesPageResponseFromRows',
    ];
    const boundedPlainOps = [
      'ping',
      'drain',
      'promptExecutionStats', // exactly three numeric aggregate fields
      'readMobileAuthStore', // allowlisted <=500-row auth projection; structured clone preserves credential Buffer fields
      'readOwnerAuthStore', // owner auth reads are capped at 20 rows and 32 KiB by the op registry
    ];
    // The op set is the split family's own switch case values, resolved through
    // tests/helpers/read-pool-operation-sources.js (which fails closed on an unprovable delegation).
    const operationSources = createReadPoolOperationSources();
    const allOps = operationSources.opNames;
    assert.deepEqual(
      [...new Set([...transferOps, ...directBufferOps, ...selfBoundedPageOps, ...boundedPlainOps])].sort(),
      [...new Set(allOps)].sort(),
      'every read-pool operation has an explicit transfer or bounded-plain classification',
    );
    for (const proof of operationSources.rejectionProofs()) { // fail-closed: an unprovable delegation throws
      assert.throws(() => createReadPoolOperationSources({ overrides: proof.overrides }).blockFor(proof.op),
        /read-pool-operation-sources/, proof.why);
    }
    // The four conversation-read ops were MOVED into workers/conversation-read-operations.js; their
    // worker case arm only delegates, so the per-op transfer check below must NOT expect `_transferJson`
    // inside that arm. Every other transfer op is checked on the block of its ACTUAL owner.
    for (const op of transferOps.filter((name) => !CONVERSATION_READ_OPS.includes(name))) {
      if (op === 'getAcceptedRootJobMetadata' || op === 'getLatestRootJobDeliveryReceipt') {
        const dispatcher = fs.readFileSync(path.join(testDir, '..', 'lib', 'root-job-read-worker.js'), 'utf8');
        assert.match(dispatcher, new RegExp(`case '${op}':[\\s\\S]*?transferJson\\(queries\\.${op}`, 'u'));
        continue;
      }
      // The block is the ACTUAL owner's case text (the split entry, or the leaf module it delegates
      // to), sliced out of that owner's real bytes by tests/helpers/read-pool-operation-sources.js.
      const block = operationSources.blockFor(op);
      if (op === 'readUsageLedgerPrompt') {
        assert.match(block, /^case 'readUsageLedgerPrompt':\n    case 'readUsageLedgerCalls':\n      return _transferJson\(/,
          'only the exact prompt-to-calls shared readonly transport arm may share this audit block');
      }
      assert.match(block, /return _transferJson\(/, `${op} must use the zero-copy JSON transfer path`);
      const rawBufferAllowed = new Set([
        'resolveAgentModels',
        'listPromptExecutions', // HTTP response bytes, forwarded unparsed
        'listPromptExecutionPairs', // bounded paired HTTP response bytes, forwarded unparsed
        'listPromptExecutionSessions', // bounded session/message page, forwarded unparsed
      ]);
      if (rawBufferAllowed.has(op)) {
        assert.match(block, /_transferJson\([\s\S]*?false\)/,
          `${op} is explicitly bounded or forwarded without parsing`);
      } else {
        assert.doesNotMatch(block, /_transferJson\([\s\S]*?false\)/,
          `${op} must use bounded framed parsing on main`);
      }
    }
    for (const op of directBufferOps) {
      if (op === 'getAcceptedRootJobText') {
        const dispatcher = fs.readFileSync(path.join(testDir, '..', 'lib', 'root-job-read-worker.js'), 'utf8');
        assert.match(dispatcher, /case 'getAcceptedRootJobText':[\s\S]*?transferBuffer\(accepted\.buffer, accepted\.metadata\)/,
          'Root full text is transferred as raw bytes with bounded metadata');
        continue;
      }
      const block = operationSources.blockFor(op);
      assert.match(block, /return _transferBuffer\(/,
        `${op} forwards raw bytes without parsing on main`);
    }
    const conversationV2Path = path.join(testDir, '..', 'lib', 'conversation-page-v2.js');
    const conversationV2Source = fs.readFileSync(conversationV2Path, 'utf8');
    for (const op of selfBoundedPageOps) {
      const block = operationSources.blockFor(op);
      assert.match(block, /conversationV2\.runWorkerOp\(d, \{ \.\.\.payload, imageManifests \}(?:, historyReaderContext)?\)/,
        `${op} must delegate its bounded page to the extracted V2 producer`);
      assert.match(block, /return _transferBuffer\(out\.body, out\.metadata\)/,
        `${op} transfers the producer's serialized bytes and its metadata unchanged`);
    }
    // The adaptive serializer's owner MOVED to the producer module, so this pin follows the moved
    // owner instead of requiring a dead worker-local copy. Function-bounded through
    // tests/helpers/source-slice.js -- never a cross-neighbor regex over the module text.
    const serializerSource = extractFunctionSource(conversationV2Source, '_selfBoundedJsonPage',
      { sourcePath: conversationV2Path }).text;
    assert.match(serializerSource, /Buffer\.from\(JSON\.stringify\(value\), 'utf8'\)/,
      'the moved serializer is the one that frames the response bytes');
    assert.match(serializerSource, /buffer\.byteLength <= targetBytes \|\| effectiveLimit <= 5/,
      'the moved serializer keeps its byte target and its terminal shrink floor');
    assert.match(serializerSource, /effectiveLimit = Math\.max\(5, Math\.floor\(effectiveLimit \/ 2\)\)/,
      'the moved serializer keeps the exact halving formula');
    // The legacy metadata constructor is asserted on its own (both keys), and the returned pair
    // separately, so a later observation field copied conditionally BETWEEN the declaration and the
    // return does not need this pin changed. This is not an arity/key-count freeze.
    assert.match(serializerSource,
      /const metadata = \{\s*settled: typeof value\?\.settled === 'boolean' \? value\.settled : null,\s*protocolFieldDrops,\s*\};/,
      'the moved serializer keeps its legacy settled/protocolFieldDrops metadata constructor');
    assert.match(serializerSource, /return \{ body: buffer, metadata \};/,
      'the moved serializer returns final bytes plus that metadata object');
    // A future PRIVATE third argument (the worker's own bootstrap context) is deliberately not
    // pinned here: this pin is the producer/transfer boundary, not the call arity.
    assert.match(
      extractFunctionSource(conversationV2Source, 'runWorkerOp', { sourcePath: conversationV2Path }).text,
      /return _selfBoundedJsonPage\(/,
      'the extracted V2 producer serializes and shrinks its bounded page before returning its bytes',
    );
    const memoryGroup = workerSource.slice(
      workerSource.indexOf("case 'ctmSessionMemorySearch':"),
      workerSource.indexOf("case 'ctmConversationChanges':"),
    );
    assert.equal((memoryGroup.match(/return _transferJson\(/g) || []).length, 4,
      'every grouped session-memory operation (search/context/health/context-pack) transfers its result');
    assert.doesNotMatch(memoryGroup, /_transferJson\([\s\S]*?false\)/,
      'session-memory operations use bounded framed parsing');
    // The four conversation-read ops (change feed x2 + the two provenance reads) were MOVED out of
    // the worker's own switch into workers/conversation-read-operations.js#runConversationReadOperation;
    // the physical case arm now only delegates. Prove the DELEGATION on the real bytes of the manifest's
    // own `_runOp` dispatcher -- never on the logical reconstruction, where the require path and the
    // parseJson namespace are normalized away -- so the worker's own handle-lifecycle ownership is pinned.
    const repoRoot = logical.repoRoot();
    const manifest = logical.manifestFor(ENTRY_REL, { root: repoRoot });
    const dispatcherRel = manifest && manifest.names && manifest.names._runOp;
    assert.equal(typeof dispatcherRel, 'string',
      'the read-pool split manifest names its own _runOp dispatcher');
    const dispatcherSource = fs.readFileSync(path.join(repoRoot, dispatcherRel), 'utf8');
    const conversationArm = workerSource.slice(
      workerSource.indexOf("case 'ctmConversationChanges':"),
      workerSource.indexOf("case 'readScrollbackSnapshotRecord':"),
    );
    assert.equal((conversationArm.match(/runConversationReadOperation\(/g) || []).length, 1,
      'the four conversation-read operations funnel through exactly one extracted delegation');
    assert.match(dispatcherSource,
      /case 'ctmConversationChanges':\n\s*case 'ctmConversationItems':\n\s*case 'resolvePromptOriginAuthorities':\n\s*case 'resolveSourceBoundAuthority':\n\s*return require\('\.\.\/\.\.\/conversation-read-operations'\)\.runConversationReadOperation\(op, payload, \{\n\s*readonlyDb: parseJson\._readonlyDb, readonlyRoutedDb: parseJson\._readonlyRoutedDb, transferJson: parseJson\._transferJson,\n\s*\}\);/,
      'the dispatcher hands the extracted conversation-read operations its own transferJson and read-only handles');
    // Require the REAL module and read the ACTUAL exported function source, so these assertions pin the
    // shipped implementation rather than a byte-identical copy of the file.
    const conversationReadOpSource = require('../../workers/conversation-read-operations').runConversationReadOperation.toString();
    assert.equal((conversationReadOpSource.match(/return transferJson\(/g) || []).length, 4,
      'all four grouped conversation read operations transfer their result through the injected helper');
    assert.doesNotMatch(conversationReadOpSource, /transferJson\([\s\S]*?false\)/,
      'conversation read operations use bounded framed parsing');
    // A per-label text slice cannot tell the two change-feed arms apart: `case 'ctmConversationChanges':`
    // falls through into `case 'ctmConversationItems':`'s shared body, so a label-bounded slice stops at
    // the empty label. Execute the ACTUAL required dispatcher over a real in-memory database instead, and
    // prove the four-op contract end to end: every op returns exactly what the injected transferJson
    // returned, transfers exactly once, never takes the unbounded `false` opt-out, and uses the read-only
    // handle factory its arm is designed around (base for the two feed arms, routed for the two provenance
    // arms). Scope-invalid args reach the real resolver and come back as a typed unknown, never a throw.
    const { loadSqliteDriver } = require('../../lib/sqlite-driver');
    const { ensureConversationStoreV2 } = require('../../lib/conversation-store-v2');
    const { migrateToV36 } = require('../../lib/migrations/v36-conversation-projection-deletes');
    const { ensurePromptOriginSchema } = require('../../lib/migrations/v62-prompt-origin');
    const runConversationReadOperation = require('../../workers/conversation-read-operations').runConversationReadOperation;
    const Database = loadSqliteDriver();
    const fixture = new Database(':memory:');
    try {
      // Real schema, no initDb(): the v2 conversation store, the v36 feed delete-log/epoch, the v62
      // origin journal + coverage tables. The fixture is the read-only handle the factories hand back.
      ensureConversationStoreV2(fixture);
      migrateToV36({ getDb: () => fixture, setSchemaVersion: () => {} });
      ensurePromptOriginSchema({ getDb: () => fixture });
      const sentinel = { sentinel: 'read-pool-transfer-audit' };
      let readonlyCalls = 0;
      let routedCalls = 0;
      const transfers = [];
      const transferJson = (value, ...args) => {
        assert.ok(!args.includes(false), 'a conversation read op may not take the unbounded raw-buffer opt-out');
        transfers.push(value);
        return sentinel;
      };
      const handles = {
        readonlyDb: () => { readonlyCalls += 1; return fixture; },
        readonlyRoutedDb: () => { routedCalls += 1; return fixture; },
        transferJson,
      };
      for (const op of CONVERSATION_READ_OPS) {
        transfers.length = 0;
        const result = runConversationReadOperation(op, { dbPath: '/audit/fixture', args: {} }, handles);
        assert.equal(result, sentinel, `${op} must return exactly what the injected transferJson returned`);
        assert.equal(transfers.length, 1, `${op} must transfer its result exactly once`);
      }
      assert.equal(readonlyCalls, 2, 'the two change-feed ops read through the base read-only handle');
      assert.equal(routedCalls, 2, 'the two provenance ops read through the routed read-only handle');
    } finally {
      fixture.close();
    }
    const modelReadOpSource = fs.readFileSync(path.join(testDir, '..', 'lib', 'coding-agent-models-read-op.js'), 'utf8');
    const modelReadLimitSource = fs.readFileSync(path.join(testDir, '..', 'lib', 'coding-agent-models-read-limit.js'), 'utf8');
    assert.match(workerSource, /require\(['"]\.\.\/lib\/coding-agent-models-read-op['"]\)\.resolveAgentModelsRead\(payload\)/,
      'model-resolution dispatch delegates to the extracted read operation');
    assert.match(modelReadOpSource, /items\.length > MAX_AGENT_MODEL_ITEMS/,
      'the extracted operation enforces the shared page limit');
    assert.match(modelReadLimitSource, /const MAX_AGENT_MODEL_ITEMS = 32;/,
      'the read-pool page and collector share the explicit 32-item cap');
    assert.doesNotMatch(
      workerSource,
      /case '(?:listRichWorktrees|richWorktreeStatusForPath|revParseCurrentBranch)':/,
      'worktree Git operations must stay in the dedicated worktree worker',
    );

  });
}

module.exports = { registerReadPoolTransferAudit };
