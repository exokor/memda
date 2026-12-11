'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { extractFunctionSource, maskStringsAndComments } = require('../../../tools/source-slice');

const db = require('../db');

const CTM_ROOT = path.join(__dirname, '..');
const RAW_SQL_STATEMENT_RE = /\.(?:prepare|exec)\s*\(\s*(['"`])((?:(?!\1)[\s\S]){0,4000})\1/g;
const SQL_WRITE_RE = /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VACUUM)\b/i;
const OWNER_CALL_RE = /\b(?:this\.)?(?:dbModule|dbApi|db|client)\.([A-Za-z_$][\w$]*)\s*\(/g;
const APPROVED_OWNER_EXECUTION_ZONES = Object.freeze([
  'db.js',
  'workers/',
  'lib/storage/',
  'lib/migrations/',
  'lib/conversation-store-v2.js',
  'lib/conversation-item-clock.js', // shared-memory: the conversation replica clock's INSERT..ON CONFLICT writes run only inside the store's commitConversationBatchV2 transaction or the purge/sync owner paths that pass an open handle
  // memory-integrity: the canonical source-custody metadata UPDATE (authority/peer columns on the
  // items table, line ~365) runs on the OPEN handle conversation-store-v2 passes into
  // applyConversationOriginCustody, INSIDE the same commitConversationBatchV2 transaction and BEFORE the
  // outbox + clock writes that batch produces. Sole write caller is lib/conversation-store-v2.js;
  // source-scope and change-feed import only its read-only exports, so no serving path gets a handle.
  'lib/conversation-origin-custody.js',
  'lib/conversation-turn-index.js',
  'lib/feedback-store.js',
  'lib/mobile-auth-store.js',
  'lib/mobile-auth-device-tokens.js', // Hand-split: the store's device-token DML moved here verbatim; same callers
  // hand-split of lib/mobile-auth-store.js (same rule as the device-token split above): the desktop
  // pairing DML moved here verbatim, re-exported from the store and reached through the same store
  // mutation bridge (server/parts/06-run-ctm.js#_installStoreMutationBridges).
  'lib/mobile-auth-desktop-store.js',
  // Handle-param session_links writer: recordSessionLink(db, …) runs only on the owner handle that
  // recordSessionLinkRouted's dbModule.enqueueOwnerWrite callback passes in.
  'lib/session-links.js',
  // Handle-param retention helpers: drainSyncOutboxBatch(d, …) runs only on writeLock.dbFor('sync_outbox')
  // from db/init/02.js's DB_OWNER_MUTATION_ACTIONS.drainSyncOutboxBatch owner action.
  'lib/core-db-retention.js',
  // ONE-TIME OFFLINE shrink tool (bin/core-db-shrink.js): writes only its own new output file while the
  // service is down (pre-flight liveness probe refuses a live holder); never loaded by the serving process.
  'lib/core-db-shrink.js',
  'lib/mobile-push-store.js',
  // The phone-auth replica union.
  // Its DML is INSERT/UPDATE — never DELETE — on the four base-resident phone-auth tables
  // (ctm_device_tokens / ctm_webauthn_credentials / ctm_push_subs / ctm_push_settings), and
  // lib/phone-auth-replica.js#assertBundle is the schema ratchet that refuses a raw token, a private
  // key or a step-up/session field by NAME and by SHAPE, so only sha256 token hashes and passkey
  // public keys ever cross. Sole write caller is lib/api/phone-auth.js: its two routes are the owner
  // channel's (lib/auth-rules/init/02.js — admin + loopbackOnly + peerOwner, and REACH_NEVER in
  // init/03.js), the coordinator's pull/switch port `copyPhoneAuth` rides that same peer owner
  // channel, and the handle it passes is the already-resolved process one (`dbModule.getDb()`),
  // exactly as lib/mobile-auth-api.js's phone endpoints do against lib/mobile-auth-store.js above.
  'lib/phone-auth-replica.js',
  'lib/remote-relay-store.js',
  // Handle-param receipt helper: writes are reachable only through the finite
  // remoteRelay.reserveRemoteCommand/completeRemoteCommand/markRemoteCommandUnknown RPCs;
  // getRemoteCommandReceipt is read-pool-only.
  'lib/remote-command-store.js',
  'lib/resource-lease.js',
  'lib/session-content-backfill.js',
  'lib/session-identity-guard.js', // guarded reap: executes inside db.js / db-owner transactions only
  // Multi-machine: the retired `transcript_file` / `transcript_manifest` arms no longer write
  // anything (the sync-apply consumer ACKNOWLEDGES and DROPS them: `{ materialized: false, retired:
  // 'transcript_copy_removed' }`), so this module's only remaining raw DML is the one-time retirement
  // UPDATE over `sync_peer_conflicts` (`retireTranscriptCopyConflicts`), run from the startup part on
  // the owner handle db.js passes in; its sync-inbox reader is read-only.
  'lib/sync-transcript-file.js',
  // Provider-history transition store: its raw DML is reachable only from the closed
  // DB_OWNER_MUTATION_ACTIONS map in db.js. The serving process imports db-owner-client;
  // runDbMutation is dispatched to workers/db-owner-worker.js, which invokes
  // runDbOwnerMutationAction there. A focused contract below pins the sole importer,
  // exact action map and main-client dispatch path. Direct readers remain SELECT-only.
  'lib/lead-model-transition-store.js',
  'lib/migrations/dc-legacy-row-store-upgrade.js',
  'lib/migrations/v13-canonical-row-ownership.js',
  'lib/migrations/v14-conversation-source-kernel.js',
  'lib/migrations/v15-incremental-import-control-plane.js',
  'lib/migrations/v16-memda-submit-order.js',
  'lib/conversation-commit-kernel.js',
  'lib/conversation-integrity-audit.js',
  'lib/conversation-source-registry.js',
  // The deleteCtmSession saga + its tombstone-orphan
  // reconciler. Both take an already-open db handle and only ever run from
  // an approved owner context — db.js's deleteCtmSession (itself owner-
  // routed via DB_OWNER_MUTATION_ACTIONS) for the saga, and the coop-
  // scheduler's bounded main-thread tick (the same established pattern as
  // the row-cursor-reconcile job) for the reconciler.
  'lib/delete-ctm-session-saga.js',
  // conversation change feed: the ack/purge writes run only inside the db.js
  // DB_OWNER_MUTATION_ACTIONS.ackConversationChanges owner action; the projection-delete
  // recorder is called only with the owner handle from the delete saga's and prompt purge's
  // owner transactions (both zones above). Reads in the feed run on read-pool handles.
  'lib/conversation-change-feed.js',
  'lib/conversation-projection-deletes.js',
  // Conversation self-link adoption: deletes a thread-keyed v2 partition and its source
  // cursors in one transaction on an already-open handle, and runs only from approved owner
  // contexts — the v2 ingest in lib/transcript-store.js (zone above), db.js's boot
  // migration sweep, and the stopped-DB CLI bin/conversation-adopt-self-links.js. It never
  // inserts rows; the replay re-enters through commitConversationBatchV2.
  'lib/conversation-self-link-adoption.js',
  // The rename-at-flip domain-split migration engine.
  // Like every lib/migrations/* file above, its body is inherently raw schema SQL
  // (CREATE/rename/INSERT/DROP driven off sqlite_master), and it runs only from the
  // owner/migration context — the migration ladder at boot and the coop-scheduler's
  // bounded copy tick, never a request-path write. Flag-off it is a total no-op.
  'lib/domain-split-migration.js',
  // Classification reconciliation and the stopped-service updater call this
  // helper with an explicitly opened sibling handle. It is part of the same
  // migration write path above, never a request-path mutation.
  'lib/domain-base-resident-sweep.js',
  'lib/prompt-purge-store.js',
  // The prompt-origin journal writer. Its raw DML
  // (INSERT/UPDATE on ctm_prompt_origins and the coverage upsert) is the store's ONLY write shape and is
  // reachable exclusively through the closed db-owner ops declared in lib/db-owner-op-registry.js
  // (recordPromptOrigin / recordPromptOriginCoverage), dispatched by workers/db-owner-worker.js on the
  // CORE domain handle. No request path gets a raw handle, the store exports no read that writes, and its
  // sole own read is a module-private SELECT. The contract below pins that exact chain.
  'lib/prompt-origin-store.js',
  // The
  // ctm_prompt_provenance writer + retention sweep, the sibling of prompt-origin-store.js above. Its
  // raw DML (one INSERT on ctm_prompt_provenance; the age-first and cap DELETEs of the retention sweep)
  // is the store's ONLY write shape and is reachable exclusively through the closed db-owner ops
  // declared in lib/db-owner-op-registry.js (recordPromptProvenance / prunePromptProvenance), dispatched
  // by workers/db-owner-worker.js on the CORE domain handle. The other importers load only its pure
  // helpers (mintOriginStamp / honourOriginStamp / mintPhoneForwardStamp) or the bounded SELECT read
  // (readProvenanceRows) — no request path is ever handed a raw handle.
  'lib/prompt-origin-stamp.js',
  // The owner-presence
  // persistence writer/reader/retention sweep (owner_presence_surfaces + owner_presence_origins). Its raw
  // DML (the batch upsert; the age-first prunes) is the store's ONLY write shape and takes an already-open
  // handle (`_requireHandle`). It is reached exclusively through the closed db-owner ops declared in
  // lib/db-owner-op-registry.js (persistOwnerPresence / loadOwnerPresence / pruneOwnerPresence), dispatched
  // by workers/db-owner-worker/parts/02-run-op.js on the CORE domain handle — never on the main thread.
  'lib/owner-presence-store.js',
  // Helpers extracted from approved owner-zone files and required ONLY from them:
  // prompt-purge-store.js owns prompt-purge-legacy-rows/prompt-purge-v2, db.js
  // owns approval-held-decision-store, memda-history-migrator-v2.js
  // owns memda-history-cutover-repair. Each takes an already-open owner handle.
  'lib/prompt-purge-legacy-rows.js',
  'lib/prompt-purge-v2.js',
  'lib/approval-held-decision-store.js',
  'lib/memda-history-cutover-repair.js',
  'lib/runtime-goal-store.js',
  'lib/session-history.js',
  'lib/session-rows-dedup-migration.js',
  'lib/session-runtime/',
  'lib/tombstone-orphan-reconciler.js',
  'lib/transcript-store.js',
  'lib/terminal-draft-create.js', // Legacy draft inserts run only inside db.js DB-owner transactions.
  'lib/terminal-draft-request-cancellations.js', // Cancellation SQL runs only inside db.js DB-owner transactions.
  'lib/terminal-draft-cancellation-record.js', // Open-core cancellation marker helper; exact callers checked below.
  'lib/terminal-draft-delivery-ledger.js', // Every exported ledger operation requires an active owner transaction.
  'lib/terminal-draft-legacy-completion.js', // Legacy outcome UPDATE runs through the injected owner queue.
  'lib/terminal-draft-retention.js', // Retention checks and deletes share an immediate owner transaction.

  'lib/media-journal-projection.js', // Explicit CORE handle, imported only by the closed db.js owner actions.
  'lib/startup-task-retirement.js', // DB capability injected only by the DB-owner worker dispatch.
  // The jsonl-reconciliation batch body, extracted VERBATIM out of
  // workers/db-owner-worker (an owner zone above) so that op case stays a thin resolve-and-delegate.
  // applyReconciliationBatch runs ONLY inside the `persistJsonlReconciliationBatch` op body
  // (workers/db-owner-worker/parts/02-run-op.js:718) on the two handles the worker resolved
  // (dbFor('agent_sessions') / dbFor('conversation_text_items_v2')). The one main-thread caller,
  // lib/session-jobs.js, never passes a handle: it redrives through drainReconBatch ->
  // runDbOwnerOp('persistJsonlReconciliationBatch', …) (lib/session-jobs.js:373). Every statement is
  // id-addressed or COALESCE-guarded, so replay is idempotent and no cursor is stored.
  'lib/jsonl-reconciliation-batch.js',
  'lib/conversation-import/bak-cursor-owner.js', // Full-witness .bak cursor SQL, called only by the v2 transcript owner.
  'lib/agent-title-apply.js', // Agent-name ctm_sessions UPDATEs on the core handle passed in by transcript-store owner ingestion only.
  'lib/conversation-import/cursor-guard-owner.js', // Resumable guard progress is persisted only by transcript ingestion.
  'lib/transcript-manifest-store.js', // manifest SQL: executes only inside the db-owner op transcriptManifestOp
  'lib/memda-history-restamp.js', // restamps the Memda import rows of a restored log; called with the owner handle from restampIdentity inside transcriptManifestOp
  // usage-ledger rebuild: <dataDir>/usage.db is a separate database whose ONE writer is
  // the workers/usage-ledger-worker.js thread (the only requirer of store.js); schema.js
  // runs its v1 DDL through createMigrationRunner from that store. Never the CTM DB.
  'lib/usage-ledger/schema.js',
  'lib/usage-ledger/store.js',
  // Explicit usage.db handle-param task projection store. Imported/invoked only by
  // openUsageLedger in store.js; the serving runtime opens that store only inside
  // workers/usage-ledger-worker.js. The contract below pins this chain, never a
  // folder-wide exception or a main-request SQLite write allowance.
  'lib/usage-ledger/task-store.js',
  // Lane model fit: the lane outcome ledger is a handle-param store. Its ONLY write is the one
  // INSERT..ON CONFLICT upsert on `program_lane_outcomes` (the table
  // lib/migrations/v78-program-lane-outcomes.js ensures), on the core handle
  // lib/storage/program-store.js hands into its op dispatch (OPS lane_end/release) and
  // lib/program/lane-close.js's close writer. The backfill (bin/lane-outcomes-backfill.js, already a
  // `bin/` zone) opens the same store read-only by default. No request path receives a raw handle.
  'lib/program/lane-outcome.js',
  // Pool-shared configuration: the per-machine pool-config register store is a handle-param store, the
  // generalization of lib/notify-prefs-pool.js from one key to N. Its DML is INSERT/UPDATE — never
  // DELETE/DROP — on the ONE core-domain bookkeeping table `pool_config_registers`
  // (lib/db-domain-tables.js classifies it 'core', lib/migrations/v79-pool-config-registers.js ensures
  // its DDL, and its status column carries a CHECK). The handle is the already-resolved process one:
  // server/init/09.js injects `db: S.dbModule`, and _handle() resolves db / dbFor('pool_config_registers')
  // / getDb(). Every write is reachable only through this module's finite mutators — the 15 s local
  // capture tick (tickLocal), the hub's fan-out apply (applyIncoming <- PUT /api/pool/config), and the
  // per-machine override writers (setOverride/clearOverride <- PUT/DELETE /api/pool/config/:key/override).
  // All three routes carry the owner peer-control tuple (respond scope + step-up 'remote' + peerControl,
  // lib/auth-rules/init/02.js), the exact tuple of the notify-prefs PUT they neighbour, and the STORE
  // writes they drive still go through memdaOwnerWrite (lib/pool-config-adapters.js). No general request
  // path is handed a raw handle; a route calls the module's own method.
  'lib/pool-config.js',
  // The pool-config adapter layer:
  // lib/pool-config-adapters.js is the pool-config store's adapter layer, handed the already-resolved
  // process handle (`db: S.dbModule`, server/init/09.js) exactly like lib/pool-config.js above. Its
  // store writes are one read-modify pair per key — `db.getSetting(k)` read, `await db.setSetting(k,v)`
  // and `await db.deleteSetting(k)` — plus the mandated one-time boot repair `repairEmptyRows()`, a
  // SYNCHRONOUS sweep over sync better-sqlite3 calls (deleteSetting(k) for a `''` pool row) run once per
  // process from pool-config.js's _ensureSchema at the first capture tick. That sync boot write is a
  // required behaviour, not a serving-path main-thread write; no request path is
  // handed the handle. No raw SQL in this file.
  'lib/pool-config-adapters.js',
  // lib/pool-credentials.js is the credential-group engine — the SAME handle-param store shape as
  // lib/pool-config.js above, on the two core-domain bookkeeping tables its migration ensures
  // (`pool_credential_envelopes` / `pool_credential_local`, both classified 'core' in
  // lib/db-domain-tables.js — "exactly like the pool_config_registers rows they sit beside",
  // lib/migrations/v95-pool-credentials.js:18). The handle is the already-resolved process one:
  // server/init/09.js:999 injects `db: S.dbModule`, and _resolveHandle() (lib/pool-credentials.js:86-91)
  // resolves prepare() / dbFor('pool_credential_local') / getDb() on the flip-aware core handle — the
  // identical resolution lib/pool-config.js:335 uses for pool_config_registers. Every write is reachable
  // only through this module's finite mutators, each driven by an authenticated route or the tick: the
  // 15 s local capture (capture/tickLocal), the hub's fan-out apply (applyIncoming <- PUT
  // /api/pool/credentials, owner peer-control tuple), the owner switch write (setShare <- PUT
  // /api/pool/credentials/share), forget (POST /api/pool/credentials/forget) and the hub's member sweep
  // (sweepMember/forgetMemberWraps). Its DML is INSERT..ON CONFLICT upserts on its two own tables plus
  // ONE DELETE that is the switch-off step ("the hub deletes every envelope of the
  // group"), confined to its OWN pool_credential_envelopes — never another module's table.
  'lib/pool-credentials.js',
  // The ONE write outside its own pair is the group SHARE switch (lib/pool-credentials.js:246-251): an
  // INSERT..ON CONFLICT on `pool_config_registers` for key `pool.share.<group>`. That is its own
  // mandate ("The switch is a v1 register: pool.share.google and pool.share.ai_keys"), on the very table
  // lib/pool-config.js above owns and writes from its own approved zone in the same INSERT..ON CONFLICT
  // shape — the pool.share.* keys are ordinary entries in lib/pool-config-registry.js:82-83. There is no
  // db-owner op routing `pool_config_registers` to the worker (lib/pool-config.js's raw DML is that
  // table's only writer today), so writing the switch row through the same process handle is the
  // sanctioned pattern, not a new one. tests/pool-credentials.test.js:398 pins this register row.
  // One-off lifecycle: the one-off attempt ledger is a handle-param store. lib/api/fleet.js
  // builds it with the core handle it resolves (dbModule.getDomainDb('core')); its only writes are
  // INSERT/UPDATE on `oneoff_attempts`, forward-only transitions, on the table
  // lib/migrations/v71-oneoff-attempts.js ensures. No request path receives a raw handle.
  'lib/oneoff/ledger.js',
  'lib/memda-session-cache.js',
  'lib/memda-history-cutover-v2.js',
  'lib/memda-history-projection.js',
  'lib/memda-row-attachment-backfill.js',
  'session-integrity.js',
  'bin/',
  'scripts/',
]);

function productionJsFiles(dir = CTM_ROOT, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    // Every test tier is skipped by prefix (tests/, tests-integration/, tests-e2e/,
    // tests-slow/ and any tier added later): test files are not production code, and
    // an unlisted tier (tests-slow/ was added later) made this scan report test bodies as
    // owner-zone violations.
    if (entry.name === 'node_modules' || entry.name === 'public' || /^tests(?:-|$)/.test(entry.name)) continue;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) productionJsFiles(absolute, files);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(absolute);
  }
  // A split entry (server.js) is scanned as its logical program under the entry's own path (readProductionSource),
  // so the files its split manifest lists are not scanned on their own as well.
  return dir === CTM_ROOT ? files.filter((file) => !splitEmittedFiles().has(relativeCtmPath(file))) : files;
}

let _splitEmitted = null;
function splitEmittedFiles() {
  if (_splitEmitted) return _splitEmitted;
  const manifests = require('../../../tools/logical-source.js').loadManifestIndex(path.resolve(CTM_ROOT, '../..'));
  _splitEmitted = new Set([...manifests.values()].flatMap((manifest) => manifest.files.filter((rel) => rel !== manifest.entry))
    .map((rel) => rel.replace(/^packages\/ctm\//, '')));
  return _splitEmitted;
}

// The text a production file is scanned as: a split entry reads as its logical (pre-split) program, every
// other file as its plain bytes (tests/helpers/source-slice.js readLogicalSource decides by manifest).
function readProductionSource(file) {
  return require('../tests/helpers/source-slice').readLogicalSource(`packages/ctm/${relativeCtmPath(file)}`);
}

function relativeCtmPath(file) {
  return path.relative(CTM_ROOT, file).split(path.sep).join('/');
}

function isApprovedOwnerExecutionZone(relative) {
  return APPROVED_OWNER_EXECUTION_ZONES.some((zone) => relative === zone || (zone.endsWith('/') && relative.startsWith(zone)));
}

function sourceLine(source, index) {
  return source.slice(0, index).split('\n').length;
}

function executableSource(source) {
  let output = '';
  let state = 'code';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (state === 'line-comment') {
      output += char === '\n' ? '\n' : ' ';
      if (char === '\n') state = 'code';
      continue;
    }
    if (state === 'block-comment') {
      output += char === '\n' ? '\n' : ' ';
      if (char === '*' && next === '/') {
        output += ' ';
        index += 1;
        state = 'code';
      }
      continue;
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      output += char;
      if (char === '\\') {
        output += next || '';
        index += 1;
      } else if ((state === 'single' && char === "'")
        || (state === 'double' && char === '"')
        || (state === 'template' && char === '`')) {
        state = 'code';
      }
      continue;
    }
    if (char === '/' && next === '/') {
      output += '  ';
      index += 1;
      state = 'line-comment';
    } else if (char === '/' && next === '*') {
      output += '  ';
      index += 1;
      state = 'block-comment';
    } else {
      output += char;
      if (char === "'") state = 'single';
      else if (char === '"') state = 'double';
      else if (char === '`') state = 'template';
    }
  }
  return output;
}

// Does the 320-char context ending at an owner-mutation call prove the promise is handed to a
// caller (or deliberately detached)? Extracted from ownerMutationViolations() so the disposition
// contract can be pinned by its own test — see "owner-mutation disposition predicate ...".
function isDispositioned(context) {
  // Dependency-injected calls such as `await _deps.dbModule.mutate()` are
  // just as disposition-safe as `await dbModule.mutate()`.  OWNER_CALL_RE
  // starts at `dbModule`, so the context ends after the optional object
  // qualifier rather than immediately after `await`.
  // An arrow body's implicit return (`=> dbModule.x(`) hands the promise to the arrow's
  // caller exactly like an explicit `return` does; the caller owns the disposition.
  return /(?:await|return|void)\s+(?:[A-Za-z_$][\w$]*\.)*$/.test(context)
    || /=>\s*(?:[A-Za-z_$][\w$]*\.)*$/.test(context)
    // detachOwnerMutation (no underscore) is server/boot.js and server/approvals.js's
    // dependency-injected alias for server.js's own _detachOwnerMutation (see
    // server/boot.js:49's `detachOwnerMutation, // server.js's _detachOwnerMutation`).
    || /(?:_?detachOwnerMutation|dispatchOwnerMutation|callOwnerMutation|chainOwnerMutation|Promise\.resolve)\([^]{0,280}$/.test(context);
}

function ownerMutationViolations() {
  const actions = new Set(Object.keys(db.DB_OWNER_MUTATION_ACTIONS));
  const violations = [];
  let directOwnerClientCalls = 0;
  for (const file of productionJsFiles()) {
    const relative = relativeCtmPath(file);
    if (isApprovedOwnerExecutionZone(relative)) continue;
    const source = executableSource(readProductionSource(file));
    const importsOwnerClient = /require\(['"][^'"]*db-owner-client['"]\)/.test(source);
    OWNER_CALL_RE.lastIndex = 0;
    let match;
    while ((match = OWNER_CALL_RE.exec(source))) {
      if (!actions.has(match[1])) continue;
      if (importsOwnerClient) {
        directOwnerClientCalls += 1;
        continue;
      }
      const context = source.slice(Math.max(0, match.index - 320), match.index);
      if (isDispositioned(context)) {
        continue;
      }
      violations.push(`${relative}:${sourceLine(source, match.index)} ${match[1]} lacks await/return/detached disposition`);
    }
  }
  return { directOwnerClientCalls, violations };
}

function rawMainThreadSqlWriteViolations() {
  const violations = [];
  for (const file of productionJsFiles()) {
    const relative = relativeCtmPath(file);
    if (isApprovedOwnerExecutionZone(relative)) continue;
    const source = executableSource(readProductionSource(file));
    RAW_SQL_STATEMENT_RE.lastIndex = 0;
    let match;
    while ((match = RAW_SQL_STATEMENT_RE.exec(source))) {
      if (!SQL_WRITE_RE.test(match[2])) continue;
      violations.push(`${relative}:${sourceLine(source, match.index)} raw SQL write`);
    }
  }
  return violations;
}

test('owner client routes explicitly configured mutations without replacing db exports', async () => {
  const client = require('../db-owner-client');
  const requests = [];
  const commits = [];
  client.configureOwnerMutations(async (action, args) => {
    requests.push({ action, args });
    return { action, args };
  }, {
    onCommitted: (action, args, value) => commits.push({ action, args, value }),
  });
  try {
    assert.equal(Object.isFrozen(db.DB_OWNER_MUTATION_ACTIONS), true);
    const result = await client.setSetting('setting-test', { enabled: true });
    assert.deepEqual(result, { action: 'setSetting', args: ['setting-test', { enabled: true }] });
    assert.deepEqual(requests, [result]);
    assert.deepEqual(commits, [{ action: 'setSetting', args: result.args, value: result }]);
    assert.equal(db.setSetting, db.DB_OWNER_MUTATION_ACTIONS.setSetting);
  } finally {
    client.configureOwnerMutations(null);
  }
});

test('provider-history transition SQL stays behind the closed DB-owner dispatch path', async () => {
  const fs = require('node:fs');
  const client = require('../db-owner-client');
  const storePath = path.join(CTM_ROOT, 'lib', 'lead-model-transition-store.js');
  const dbSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(CTM_ROOT, 'db.js')));
  const workerSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  const actions = [
    ['saveCodingModelProfile', 'saveProfile'],
    ['beginCodingModelTransition', 'begin'],
    ['advanceCodingModelTransition', 'advance'],
    ['commitCodingModelTransition', 'commit'],
    ['recordCodingModelTransitionFork', 'recordFork'],
    ['stageSessionLeadToken', 'stageToken'],
    ['clearStagedSessionLeadToken', 'clearStagedToken'],
  ];
  assert.ok(fs.existsSync(storePath));
  const importers = productionJsFiles().filter((file) =>
    /require\(['"]\.\/lib\/lead-model-transition-store['"]\)/.test(readProductionSource(file)))
    .map(relativeCtmPath).sort();
  assert.deepEqual(importers, ['db.js'], 'only the DB owner module loads the transition store');
  // The approved
  // session-model-intent store is the SAME kind of owner-side module — its handle-local writers
  // take the caller's exact core handle, so only the DB owner may load it. Serving code gets no
  // generic intent mutation export and no dedicated owner write action: the EXISTING begin/commit
  // transition transport stays the only way approved intent is written.
  const intentStoreImporters = productionJsFiles().filter((file) =>
    /require\(['"][^'"]*session-model-intent-store['"]\)/.test(readProductionSource(file)))
    .map(relativeCtmPath).sort();
  assert.deepEqual(intentStoreImporters, ['db.js'], 'only the DB owner module may load the intent store');
  for (const name of ['setSessionModelIntent', 'recordSessionModelIntent', 'writeSessionModelIntent', 'applySessionModelIntent']) {
    assert.equal(Object.hasOwn(db, name), false, `${name} must not exist: a confirmed transition is the only intent write transport`);
    assert.equal(Object.hasOwn(db.DB_OWNER_MUTATION_ACTIONS, name), false, `${name} must not be an owner mutation action`);
  }
  assert.equal(Object.hasOwn(db.DB_OWNER_MUTATION_ACTIONS, 'getSessionModelIntent'), false,
    'the bounded intent read is a dedicated owner op, never a mutation action');
  assert.equal(typeof db.getSessionModelIntent, 'function', 'the validated intent getter must be reachable for the async owner read');
  for (const [action, method] of actions) {
    assert.match(dbSource, new RegExp(`${action}:\\s*\\([^\\n]*\\)\\s*=>\\s*leadModelTransitionStore\\.${method}\\(`),
      `${action} must be the exact closed DB-owner wrapper for ${method}`);
    assert.equal(typeof db.DB_OWNER_MUTATION_ACTIONS[action], 'function', `${action} is on the frozen mutation surface`);
  }
  assert.match(workerSource, /case 'runDbMutation':[\s\S]*?db\.runDbOwnerMutationAction\(payload\.action, payload\.args \|\| \[\]\)/,
    'the existing DB-owner worker executes closed mutation actions');

  const requested = [];
  client.configureOwnerMutations(async (action, args) => {
    requested.push({ action, args });
    return { action };
  });
  try {
    for (const [action] of actions) {
      assert.deepEqual(await client[action]({ contractProbe: action }), { action });
    }
    assert.deepEqual(requested.map((entry) => entry.action), actions.map(([action]) => action),
      'each main-process mutation request crosses the owner client before the store method executes');
  } finally {
    client.configureOwnerMutations(null);
  }
});

// The prompt-origin journal is written ONLY through
// the closed DB-owner op dispatch. This mirrors the lead-model-transition-store contract: pin the sole
// production importer, the exact worker case -> store method dispatch (on the CORE domain handle), the
// owner-op declarations, and the fact that the module exposes no request-path write and no non-SELECT read.
test('prompt-origin journal SQL stays behind the closed DB-owner op dispatch', () => {
  const fs = require('node:fs');
  const storePath = path.join(CTM_ROOT, 'lib', 'prompt-origin-store.js');
  assert.ok(fs.existsSync(storePath));
  const storeSource = fs.readFileSync(storePath, 'utf8');

  // 1. ONLY the DB-owner worker may load the origin store in production; its two write helpers are typed
  //    owner ops, so no serving/request module is ever handed a handle to them.
  const importers = productionJsFiles().filter((file) =>
    /require\(['"][^'"]*prompt-origin-store['"]\)/.test(readProductionSource(file))).map(relativeCtmPath).sort();
  assert.deepEqual(importers, ['workers/db-owner-worker.js'], 'only the DB-owner worker loads the origin store');

  // 2. The worker dispatches the EXACT closed op names to the exact store methods, on the CORE domain
  //    handle resolved inside the owner — never a request-path raw handle.
  const workerSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  // The worker's LOGICAL source normalizes its handle argument `S.db` to `db`, so accept either
  // spelling (the reviewed queue-autosend audit does the same) while keeping op/method/core-handle
  // exact. `regex.test(...)` + assert.ok avoids echoing the multi-thousand-line worker source.
  // recordPromptOriginCoverage stays the exact one-line dispatch.
  const coverageDispatch = new RegExp(`case 'recordPromptOriginCoverage': return require\\('[^']*prompt-origin-store'\\)\\.recordPromptOriginCoverage\\((?:S\\.)?db\\.getDomainDb\\('core'\\), payload \\|\\| \\{\\}\\);`);
  assert.ok(coverageDispatch.test(workerSource),
    'recordPromptOriginCoverage must be the exact worker dispatch to the store method on the CORE domain handle');
  // recordPromptOrigin is a BLOCK, not a one-line dispatch: it retains the
  // ORIGINAL store result on the CORE domain handle, reconciles a journal row that landed after its
  // transcript was ingested on the ACTUAL firehose + core handles, and returns the ORIGINAL stored row
  // even when that derived reconciliation throws. Pin the real block's shape AND order so it cannot
  // degrade into a one-line dispatch or drop the original-result return.
  const originStart = workerSource.indexOf("case 'recordPromptOrigin':");
  const coverageStart = workerSource.indexOf("case 'recordPromptOriginCoverage':");
  assert.ok(originStart > -1 && coverageStart > originStart,
    'the recordPromptOrigin block precedes the recordPromptOriginCoverage dispatch');
  const originBlock = workerSource.slice(originStart, coverageStart);
  assert.match(originBlock,
    /const coreHandle = (?:S\.)?db\.getDomainDb\('core'\);/,
    'recordPromptOrigin resolves the CORE domain handle inside the owner before any write');
  assert.match(originBlock,
    /const stored = require\('[^']*prompt-origin-store'\)\.recordPromptOrigin\(coreHandle, payload \|\| \{\}\);/,
    'recordPromptOrigin is dispatched with that resolved core handle (never a request-path raw handle)');
  assert.match(originBlock,
    /try \{\s*require\('[^']*transcript-store'\)\.reconcileRecordedPromptOrigin\(\{\s*firehoseDb: (?:S\.)?db\.getDomainDb\('firehose'\),\s*coreDb: coreHandle,\s*origin: stored,\s*\}\);/,
    'the late-journal reconciliation runs on the ACTUAL firehose + core handles with the stored row');
  assert.match(originBlock, /\}\s*catch\s*\{[\s\S]*?\}\s*return stored;\s*\}/,
    'the ORIGINAL stored result is returned after the reconciliation failure is contained');
  const storeCallAt = originBlock.indexOf('.recordPromptOrigin(coreHandle');
  const reconcileAt = originBlock.indexOf('reconcileRecordedPromptOrigin(');
  const returnStoredAt = originBlock.indexOf('return stored;');
  assert.ok(storeCallAt > -1 && reconcileAt > storeCallAt && returnStoredAt > reconcileAt,
    'order: store write on the resolved core handle, then the firehose reconcile, then the original result');
  assert.ok(!/require\('[^']*prompt-origin-store'\)[^;]*\.getDb\(\)/.test(workerSource),
    'the worker never reaches the store through a raw main handle — only the routed core domain handle');

  // 3. Both ops are declared as non-resumable owner ops with an explicit durable budget.
  const registry = require('../lib/db-owner-op-registry');
  for (const op of ['recordPromptOrigin', 'recordPromptOriginCoverage']) {
    const declaration = registry.getDbOwnerOpDeclaration(op);
    assert.equal(declaration.resumable, false, `${op} is a non-resumable owner op`);
    assert.ok(Number.isInteger(declaration.expectedMs) && declaration.expectedMs > 0, `${op} declares a durable budget`);
  }

  // 4. No request-path raw handle and no hidden reader: the module exposes only the two handle-requiring
  //    write helpers, its frozen column-name constants, and the pure seal check — and every raw statement
  //    is either a write to the journal tables or a SELECT-only read.
  const store = require('../lib/prompt-origin-store');
  assert.deepEqual(Object.keys(store).sort(),
    ['BINDING_COLUMNS', 'IMMUTABLE_FIELDS', 'ORIGIN_COLUMNS', 'isSealedPromptOrigin', 'recordPromptOrigin', 'recordPromptOriginCoverage']);
  assert.equal(typeof store.getDb, 'undefined', 'the store cannot hand out a database handle');
  const statements = [...executableSource(storeSource).matchAll(RAW_SQL_STATEMENT_RE)].map((match) => match[2]);
  assert.ok(statements.length >= 4, 'the store is the raw-SQL writer under audit');
  for (const statement of statements) {
    if (SQL_WRITE_RE.test(statement)) {
      assert.match(statement, /ctm_prompt_origin(?:s|_coverage)\b/, 'every write targets the origin journal tables');
    } else {
      assert.match(statement, /^\s*SELECT\b/i, "the store's only reads are SELECTs");
    }
  }
});

// owner boundary. NOT proved here (deliberately deferred to a separate server-runtime handoff,
// and therefore not asserted either way): WHICH production runtime factory performs the async intent
// read, and that it injects `_runCtmDbWorkerOp`. What IS proved: the read has an exact owner-op
// declaration, no generic intent writer is reachable from the main process, and serving code never
// takes a synchronous handle-local intent path.
test('the read has an exact owner-op budget and serving code never takes a synchronous intent path', () => {
  const client = require('../db-owner-client');
  const registry = require('../lib/db-owner-op-registry');
  const declaration = registry.getDbOwnerDispatchDeclaration('getSessionModelIntent', {});
  assert.equal(declaration.expectedMs, 100, 'the intent read declares its exact owner-op budget');
  assert.equal(declaration.resumable, false);
  // No generic intent writer is reachable from the main process: begin/commit stay the transport.
  assert.equal(client.setSessionModelIntent, undefined, 'the main-process client exposes no intent mutation');
  assert.equal(client.recordSessionModelIntent, undefined);
  const servingViolations = [];
  for (const file of productionJsFiles()) {
    const relative = relativeCtmPath(file);
    if (isApprovedOwnerExecutionZone(relative)) continue;
    const source = executableSource(readProductionSource(file));
    if (/session-model-intent-store/.test(source)) servingViolations.push(`${relative} imports the owner intent store`);
    // The forbidden shape is a DIRECT handle-local getter call on a db/dbModule object (the plain
    // `db.getSessionModelIntent(...)`, or a handle-flavoured `…OnHandle/…Sync` spelling). The
    // permitted shape is the async owner op — `_runCtmDbWorkerOp('getSessionModelIntent', …)` — which
    // is a string argument, not a member call, so it never matches here.
    if (/\b(?:db|dbModule|dbApi|client)\s*\.\s*getSessionModelIntent[A-Za-z]*\s*\(/.test(source)) {
      servingViolations.push(`${relative} takes a synchronous handle-local intent path`);
    }
  }
  assert.deepEqual(servingViolations, [], 'only owner-side modules may reach the handle-local intent store');
});

test('owner client reports projection failures without changing a committed result', async () => {
  const client = require('../db-owner-client');
  const detachedErrors = [];
  const projectionError = new Error('projection refresh failed');
  client.configureOwnerMutations(async () => ({ committed: true }), {
    onCommitted: () => { throw projectionError; },
    onDetachedError: (error, context) => detachedErrors.push({ error, context }),
  });
  try {
    assert.deepEqual(await client.setSetting('projection-test', true), { committed: true });
    assert.deepEqual(detachedErrors, [{
      error: projectionError,
      context: 'setSetting:onCommitted',
    }]);
  } finally {
    client.configureOwnerMutations(null);
  }
});

test('DB-owner mutation executor rejects unknown and malformed actions', () => {
  assert.throws(
    () => db.runDbOwnerMutationAction('getDb', []),
    (error) => error?.code === 'CTM_DB_OWNER_MUTATION_NOT_ALLOWED',
  );
  assert.throws(
    () => db.runDbOwnerMutationAction('setSetting', {}),
    /args must be an array/,
  );
});

function assertShutdownRetainsWriteEnforcement(source) {
  const shutdown = extractFunctionSource(source, 'shutdown').text;
  assert.doesNotMatch(maskStringsAndComments(shutdown), /\bsetMainThreadWriteEnforcement\s*\(\s*false\s*\)/);
}

test('shutdown enforcement guard rejects parameterized and late disable calls', () => {
  for (const signature of ['', 'signal']) {
    for (const padding of ['', 'void 0;\n'.repeat(40)]) {
      const violating = `function shutdown(${signature}) { ${padding}setMainThreadWriteEnforcement(false); }`;
      assert.throws(() => assertShutdownRetainsWriteEnforcement(violating), { code: 'ERR_ASSERTION' },
        'the guard must reject the real disable call for every signature and position');
    }
  }
  assert.doesNotThrow(() => assertShutdownRetainsWriteEnforcement(
    'function shutdown(signal) { /* setMainThreadWriteEnforcement(false); */ const note = "setMainThreadWriteEnforcement(false)"; } function other() { setMainThreadWriteEnforcement(false); }'),
  'comments, strings and another function are not shutdown mutations');
});

test('boot arms the explicit owner client after owner readiness', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const workerReady = source.indexOf('await worker.start()');
  const repairs = source.indexOf("worker.request('runBootRepairs'", workerReady);
  const ownerConfigured = source.indexOf('dbModule.configureOwnerMutations(', repairs);
  const enforcementArmed = source.indexOf('setMainThreadWriteEnforcement(true)', ownerConfigured);
  assert.ok(workerReady >= 0 && repairs > workerReady && ownerConfigured > repairs && enforcementArmed > ownerConfigured,
    'worker readiness, boot repairs, owner mutation wiring, and enforcement stay ordered');
  assert.doesNotMatch(source, /installMainThreadMutationBridge/);
  const relaySchema = source.indexOf('ensureRemoteRelaySchema(dbModule.getDb())');
  const relayInstance = source.indexOf('getOrCreateInstance(dbModule.getDb())', relaySchema);
  assert.ok(relaySchema >= 0 && relayInstance > relaySchema,
    'remote relay schema and singleton materialization remain ordered during boot');
  assertShutdownRetainsWriteEnforcement(source);
});

test('owner operations are explicitly declared', () => {
  const registry = require('../lib/db-owner-op-registry');
  for (const op of [
    'runDbMutation',
    'runBootRepairs',
    'persistRecentSessionIndex',
    'updateAgentSessionFileMetadata',
    'runStoreMutation',
    'applySafeRelinkRepairs',
  ]) {
    assert.ok(registry.DB_OWNER_OPS[op], `${op} must have a budget declaration`);
  }
  for (const action of [
    'autoTagAllPrompts',
    'invalidateSessionCachesForIds',
    'cleanupOrphanScrollbackIdentities',
    'deleteAgentSessionForCtm',
    'reapGhostSessions',
  ]) {
    assert.equal(typeof db.DB_OWNER_MUTATION_ACTIONS[action], 'function', `${action} must be owner-routed`);
  }
});

test('identity is not an asynchronous owner-client mutation', () => {
  assert.equal(Object.hasOwn(db.DB_OWNER_MUTATION_ACTIONS, 'getOrCreateInstanceIdentity'), false);
});

test('startup persistence retries await owner completion before reporting success', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  for (const name of ['addStartupTaskWithRetry', 'createSessionWithStartupTaskWithRetry']) {
    const start = source.indexOf(`async function ${name}(`);
    assert.notEqual(start, -1, `${name} must be async`);
    const body = source.slice(start, source.indexOf('\n}\n', start) + 2);
    assert.match(body, /await _detachOwnerMutation\(/, `${name} must observe owner rejection before retrying`);
  }
});

test('armed production code has no raw SQLite write statements or owner-queue fallback', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const jobs = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-jobs.js'), 'utf8');
  assert.doesNotMatch(server, /function _runCtmDbOwnerTaskFallback\b/);
  assert.doesNotMatch(server, /dbModule\.enqueueOwnerWrite\s*\(/);
  assert.doesNotMatch(server, /prepare\(\s*['"`]DELETE FROM (?:session_messages|session_messages_fts|session_analyses|scrollback_identity|agent_sessions)\b/);
  assert.doesNotMatch(server, /repairSafeRelinkSwaps\(dbModule\.getDb\(\)/);
  assert.doesNotMatch(jobs, /prepare\(\s*['"`]DELETE FROM (?:sessions|agent_sessions|ctm_sessions)\b/);
});

test('main-thread allowance is restricted to frozen boot/shutdown purposes', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const lockSource = fs.readFileSync(path.join(__dirname, '..', '..', 'shared', 'sqlite-write-lock.js'), 'utf8');
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(lockSource, /Object\.freeze\([^)]*(?:boot|shutdown)/s);
  assert.doesNotMatch(server, /withMainThreadWriteAllowance\(\(\)\s*=>/);
});

test('all production owner mutations and SQL writes stay in owner-safe zones', () => {
  assert.ok(Object.keys(db.DB_OWNER_MUTATION_ACTIONS).length > 100, 'owner mutation APIs must be enumerated from the frozen DB surface');
  const ownerMutationScan = ownerMutationViolations();
  assert.ok(ownerMutationScan.directOwnerClientCalls > 0, 'direct owner-client mutation call sites must be scanned');
  assert.deepEqual(ownerMutationScan.violations, []);
  assert.deepEqual(rawMainThreadSqlWriteViolations(), []);
});

// Pins the disposition contract of isDispositioned(), the predicate ownerMutationViolations() uses.
// The scanner hands it the source text PRECEDING the call NAME (OWNER_CALL_RE starts at `dbModule`),
// so a context ends after any dotted object qualifier and never includes the call's `(`. These cases
// keep that shape explicit so the accepted dispositions cannot silently re-widen — and so a call that
// only *looks* hand-off-safe (a ternary branch) stays flagged until it uses an explicit `return`.
test('owner-mutation disposition predicate recognises only provable hand-offs', () => {
  // Mirror the scanner: slice the 320-char context that ends where the call name begins.
  const contextBeforeCall = (snippet) => snippet.slice(0, snippet.search(/\b(?:dbModule|dbApi|db|client)\b/));
  const accepted = [
    'await dbModule.mutate(',
    'return dbModule.mutate(',
    'void dbModule.mutate(',
    'const f = () => dbModule.mutate(',
    'const f = () => deps.dbModule.mutate(',
    // detach/dispatch/resolve helpers own the disposition explicitly.
    'await _detachOwnerMutation(dbModule.mutate(',
  ];
  for (const snippet of accepted) {
    const context = contextBeforeCall(snippet);
    assert.equal(isDispositioned(context), true, `expected disposition: ${JSON.stringify(context)}`);
  }
  // Red of a prior revision: watchdog-wiring.js's guardrailDeps used a concise-arrow
  // TERNARY, i.e. `(op, args) => (cond ? S.dbModule.laneTrialStoreMutate(...) : ...)`. The runtime
  // value is returned, but the scanner cannot see through `?`/`:` and these contexts carry no
  // await/return/`=>`, so each branch is correctly rejected — which is why that call site must use
  // two explicit `return`s in a block-bodied arrow.
  const rejected = [
    "typeof S.dbModule.laneTrialStoreMutate === 'function'\n        ? S.",
    "typeof S.dbModule.laneTrialStoreMutate === 'function'\n        ? S.dbModule.laneTrialStoreMutate(op, args)\n        : S.",
  ];
  for (const context of rejected) {
    assert.equal(isDispositioned(context), false, `expected flag: ${JSON.stringify(context)}`);
  }
});

test('bak cursor SQL helper is called only by transcript-store owner ingestion', () => {
  const helperCallers = productionJsFiles().filter((file) => {
    const source = readProductionSource(file);
    return /require\(['"][^'"]*bak-cursor-owner['"]\)/.test(source) && /\bseedBakTranscriptFileCursor\s*\(/.test(source);
  })
    .map(relativeCtmPath).sort();
  assert.deepEqual(helperCallers, ['lib/transcript-store.js']);
});

test('agent title SQL helper is called only by transcript-store owner ingestion', () => {
  const helperCallers = productionJsFiles().filter((file) => {
    const source = readProductionSource(file);
    return /require\(['"][^'"]*agent-title-apply['"]\)/.test(source) && /\bapplyAgentTitleSignals\s*\(/.test(source);
  })
    .map(relativeCtmPath).sort();
  assert.deepEqual(helperCallers, ['bin/repair-resume-echo-titles.js', 'db.js', 'lib/transcript-store.js']);
});

test('resumable prefix guard SQL helper is called only by transcript-store owner ingestion', () => {
  const helperCallers = productionJsFiles().filter((file) => {
    const source = readProductionSource(file);
    return /require\(['"][^'"]*cursor-guard-owner['"]\)/.test(source)
      && /\b(?:prepareCursorGuardStart|prepareCursorGuardCommit|commitConversationBatchAndTranscriptCursor)\s*\(/.test(source);
  }).map(relativeCtmPath).sort();
  assert.deepEqual(helperCallers, ['lib/transcript-store.js']);
});

test('terminal draft SQL helpers stay behind the closed CORE DB-owner actions', () => {
  const sources = productionJsFiles().map((file) => ({
    file: relativeCtmPath(file), source: executableSource(readProductionSource(file)),
  }));
  const createImports = sources.filter(({ source }) => /require\(['"][^'"]*terminal-draft-create['"]\)/.test(source))
    .map(({ file }) => file).sort();
  assert.deepEqual(createImports, ['db.js'], 'legacy draft creation is imported only by db.js');
  for (const [helper, declarationModule] of [
    ['createLegacyTerminalDraftCreate', 'lib/terminal-draft-create.js'],
    ['createLegacyDraftCancellationOperations', 'lib/terminal-draft-request-cancellations.js'],
    ['recordDraftRequestCancellation', 'lib/terminal-draft-cancellation-record.js'],
    ['replayDraftRequestCancellation', 'lib/terminal-draft-cancellation-record.js'],
  ]) {
    const callers = sources.filter(({ file, source }) => file !== declarationModule
      && new RegExp(`\\b${helper}\\s*\\(`).test(source)).map(({ file }) => file).sort();
    const expected = helper === 'recordDraftRequestCancellation'
      ? ['lib/media-journal-projection.js', 'lib/terminal-draft-delivery-ledger.js', 'lib/terminal-draft-request-cancellations.js']
      : helper === 'replayDraftRequestCancellation' ? ['lib/media-journal-projection.js'] : ['db.js'];
    assert.deepEqual(callers, expected, `${helper} is invoked only by the declared CORE projection owner`);
  }
  for (const action of ['createTerminalDraftImage', 'cancelTerminalDraftRequest', 'applyMediaJournalEntry',
    'admitTerminalDraftImageDelivery', 'recordTerminalDraftImageDispatch',
    'recordTerminalDraftImageWriteAck', 'withdrawTerminalDraftImageDelivery']) {
    assert.equal(typeof db.DB_OWNER_MUTATION_ACTIONS[action], 'function');
    assert.equal(db.DB_OWNER_MUTATION_ACTIONS[action], db[action], `${action} maps to its exact DB export`);
  }
  for (const [module, callers] of [
    ['media-journal-projection', ['db.js']], ['startup-task-retirement', ['workers/db-owner-worker.js'] /* the worker is a split entry: its emitted files are scanned as the entry (readProductionSource) */],
    ['terminal-draft-cancellation-record', ['lib/terminal-draft-delivery-ledger.js', 'lib/terminal-draft-request-cancellations.js']],
    ['terminal-draft-delivery-ledger', ['db.js', 'lib/media-journal-projection.js', 'lib/terminal-draft-delivery-actions.js',
      'lib/terminal-draft-request-cancellations.js', 'lib/terminal-draft-retention.js']],
    ['terminal-draft-legacy-completion', ['db.js']], ['terminal-draft-retention', ['db.js']],
    ['terminal-draft-delivery-actions', ['db.js']],

  ]) {
    const actual = sources.filter(({ source }) => new RegExp(`require\\(['"][^'"]*${module}['"]\\)`).test(source))
      .map(({ file }) => file).sort();
    assert.deepEqual(actual, callers, `${module} is reachable only from its approved owner capability`);
  }
  const dbSource = sources.find(({ file }) => file === 'db.js').source;
  assert.match(dbSource, /createLegacyDraftCancellationOperations\(\{\s*getCoreDb:\s*\(\) => getDomainDb\('core'\)/);
  assert.match(dbSource, /createLegacyTerminalDraftCreate\(\{[^}]*getCoreDb:\s*\(\) => getDomainDb\('core'\)/);
  assert.match(dbSource, /function applyMediaJournalEntry\(entry = \{\}\) \{ return applyMediaJournalEntryOnHandle\(getDomainDb\('core'\), entry\); \}/);
  const projectionSource = sources.find(({ file }) => file === 'lib/media-journal-projection.js').source;
  assert.match(projectionSource, /function applyMediaJournalEntryOnHandle\(d, entry = \{\}\)/);
  assert.match(projectionSource, /const run = d\.transaction\(/);
});

test('static ownership scan ignores comments without masking string literal URLs', () => {
  const source = "const url = 'https://owner.example'; dbModule.setSetting('key', 'value'); // dbModule.deletePrompt('ignored')";
  assert.match(executableSource(source), /dbModule\.setSetting/);
  assert.doesNotMatch(executableSource(source), /dbModule\.deletePrompt/);
});

test('runtime record consumers await owner-backed return values before projecting them', () => {
  const source = readProductionSource(path.join(CTM_ROOT, 'server.js'));
  assert.match(source, /result = await runtimeRegistry\.recordRuntimeRouteResolved\(dbModule, payload\)/);
  assert.match(source, /result = await runtimeRegistry\.recordRuntimeRegistryStatus\(dbModule, payload\)/);
  assert.match(source, /result = await runtimeLineage\.recordRuntimeLineage\(dbModule, payload\)/);
  // The turn-time route-resolution call site moved to lib/memda/turn.js during
  // The memda turn extraction; server.js keeps only the projection-read-pool
  // call sites checked above.
  const turnSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(CTM_ROOT, 'lib', 'memda', 'turn.js')));
  assert.match(turnSource, /runtimeRoute = await runtimeRegistry\.recordRuntimeRouteResolved\(dbModule, \{/);
});


test('usage task SQL remains behind the explicit usage.db single-writer capability', () => {
  const sources = productionJsFiles().map((file) => ({
    absolute: file, file: relativeCtmPath(file), source: executableSource(readProductionSource(file)),
  }));
  const importersOf = (relativeModule) => sources.filter(({ absolute, source }) => {
    const target = path.join(CTM_ROOT, relativeModule);
    return [...source.matchAll(/require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].some((match) => {
      if (!match[1].startsWith('.')) return false;
      const resolved = path.resolve(path.dirname(absolute), match[1]);
      return resolved === target || `${resolved}.js` === target;
    });
  }).map(({ file }) => file).sort();
  assert.deepEqual(importersOf('lib/usage-ledger/task-store.js'), ['lib/usage-ledger/store.js'],
    'only the explicit usage.db store can obtain the task SQL factory');
  assert.deepEqual(sources.filter(({ file, source }) => file !== 'lib/usage-ledger/task-store.js'
    && /\bcreateTaskStore\s*\(/.test(source)).map(({ file }) => file).sort(), ['lib/usage-ledger/store.js'],
  'no main request, coordinator or read worker directly invokes task mutation SQL');
  assert.deepEqual(importersOf('lib/usage-ledger/store.js'), ['workers/usage-ledger-worker.js'],
    'the runtime usage ledger has one writer; no offline CLI caller exists to exempt');
  assert.deepEqual(sources.filter(({ file, source }) => file !== 'lib/usage-ledger/store.js'
    && /\bopenUsageLedger\s*\(/.test(source)).map(({ file }) => file).sort(), ['workers/usage-ledger-worker.js']);
  const sourceFor = (name) => sources.find(({ file }) => file === name).source;
  const storeSource = sourceFor('lib/usage-ledger/store.js');
  assert.match(storeSource, /function openUsageLedger\(dbPath,[\s\S]*?const db = new Driver\(dbPath\)/);
  assert.match(storeSource, /require\(['"]\.\/task-store['"]\)\.createTaskStore\(db,\s*\{\s*bumpLedgerRevision:/,
    'task projection receives the same explicit usage.db writer handle and revision capability');
  const taskSource = sourceFor('lib/usage-ledger/task-store.js');
  assert.match(taskSource, /function createTaskStore\(db,/);
  assert.doesNotMatch(taskSource, /require\(['"][^'"]*(?:sqlite-driver|better-sqlite3|db-owner-client)['"]\)/,
    'the task helper cannot open a hidden database or obtain a main-process write path');
  const workerSource = sourceFor('workers/usage-ledger-worker.js');
  assert.match(workerSource, /const \{ parentPort, workerData \} = require\('node:worker_threads'\)/);
  assert.match(workerSource, /const store = openUsageLedger\(data\.dbPath\)/);
  const clientSource = sourceFor('lib/usage-ledger/client.js');
  assert.match(clientSource, /path\.join\(__dirname, '\.\.', '\.\.', 'workers', 'usage-ledger-worker\.js'\)/);
  // the single writer is spawned from
  // resolvedWorkerPath with workerData carrying the usage.db path, its options built through
  // workerOptions('usageLedger', …). BOTH routes must be present so neither can drift into a second
  // writer: the process-host adapter (default, behind the process boundary) and the plain
  // worker_threads Worker (CTM_WORKER_PROCESS_HOST=0).
  assert.match(clientSource, /workerOptions\(\s*'usageLedger',\s*\{\s*workerData:\s*\{\s*dbPath,/);
  assert.match(clientSource, /createProcessHostedWorker\(resolvedWorkerPath,\s*\{\s*\.\.\.workerOpts,\s*logger\s*\}\)/);
  assert.match(clientSource, /new Worker\(resolvedWorkerPath,\s*workerOpts\)/);
  assert.equal(isApprovedOwnerExecutionZone('lib/usage-ledger/task-store.js'), true);
  assert.equal(isApprovedOwnerExecutionZone('lib/usage-ledger/task-store.js-wrapper.js'), false);
  assert.equal(isApprovedOwnerExecutionZone('lib/usage-ledger/main-request-writes.js'), false);
});


test('every delivery ledger export rejects SQL before an active transaction and owner-zone siblings stay refused', () => {
  const ledger = require('../lib/terminal-draft-delivery-ledger');
  assert.equal(Object.keys(ledger).length, 7);
  for (const [name, operation] of Object.entries(ledger)) {
    assert.throws(() => operation({ inTransaction: false, prepare() {
      assert.fail(`${name} evaluated SQL before proving the transaction`);
    } }, {}), error => error?.code === 'CTM_DRAFT_ADMISSION_TRANSACTION_REQUIRED', name);
  }
  for (const zone of ['lib/terminal-draft-delivery-ledger.js', 'lib/terminal-draft-cancellation-record.js',
    'lib/terminal-draft-legacy-completion.js', 'lib/terminal-draft-retention.js']) {
    assert.equal(isApprovedOwnerExecutionZone(zone), true);
    assert.equal(isApprovedOwnerExecutionZone(zone.replace(/\.js$/, '-wrapper.js')), false);
  }
});
