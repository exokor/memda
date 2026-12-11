'use strict';

// An explicit,
// exhaustive classification of every column matching `%instance_id%` anywhere in the CTM schema —
// plus every `%_ids_json%` column (a JSON ARRAY of instance ids is the same kind of pointer, and the
// coordinator re-key touches exactly those). tests-integration/instance-id-ownership-manifest.test.js
// enumerates the live schema and fails loudly if a column exists that isn't listed here (a future
// column can't be silently forgotten) or if a `live` column has neither a
// restamp path nor a documented lineage read-fallback.
//
// Classifications:
//   'live'      — a live ownership/holder pointer. Must be either restamped by
//                 db.js#restampOwnerLineage on a re-mint, or have a documented lineage-tolerant
//                 read path (reusing isSameOwnerLineage / getOwnerLineageComponent). Losing sync
//                 with the current instance id after a flap is a real bug.
//   'provenance'— historical/immutable. Records WHO/WHAT something was true of at a point in
//                 time. Must NEVER be rewritten by the restamp — doing so would falsify history
//                 (and, for instance_lineage itself, would corrupt the very graph the restamp
//                 walks to decide what counts as "lineage-linked").
//   'live-peer-owner' — a CURRENT-OWNER pointer that names a machine in the owner's own
//                 configuration (a fleet responsibility, a population coordinator). Unlike a bare
//                 'live-peer' sync/identity pin, it MUST follow a PROVEN successor: a re-minted
//                 machine is the SAME machine, so the pointer is re-keyed in place by
//                 lib/storage/hub-role-store.js#successorRekey (see LIVE_PEER_OWNER_COLUMNS — the
//                 gate asserts the manifest's set equals the op's reach). It is deliberately NOT
//                 restamped by db.js#restampOwnerLineage, which restamps the WHOLE local id set with
//                 no proof; this family moves only under a proven old→new alias.
//   'non-instance-ids' — matched the `%_ids_json%` enumeration but the column holds ids of a DIFFERENT
//                 namespace (goal requirement ids, observation ids). It names no machine, so no re-mint
//                 disposition applies; classified (not excluded) so the gate still enumerates it.
//   'live-peer' — owned by the peer-sync subsystem (sync_outbox/sync_applied/sync_hwm/
//                 sync_peer_conflicts/sync_outbox_peer_hwm/sync_id_map/synced_entities, and the
//                 sync-apply-only current_owner_instance_id/origin_instance_id pair on
//                 prompts/folders — see db.js `_applySyncPromptOnHandle` / `_applySyncFolderOnHandle`).
//                 Deliberately OUT OF SCOPE for local restamping: peer sync has its own
//                 handoff semantics, and restamping these columns locally could trigger
//                 re-delivery storms or desync a peer's own bookkeeping. Classified here (not
//                 silently excluded) so the manifest gate still catches a new sync column.
//   'self'      — the row IS the current instance's own identity; by construction it always
//                 already equals the live id and is never a target of restamping.
//
// `restamped: true` means db.js#restampOwnerLineage covers this exact column today.
// `readFallback` (when present) names the lineage-tolerant read path a `live` column relies on
// instead of (or in addition to) restamping.

const INSTANCE_ID_COLUMN_MANIFEST = [
  // --- live: restamped by restampOwnerLineage ---
  {
    table: 'ctm_sessions', column: 'current_owner_instance_id', classification: 'live', restamped: true,
    note: 'Primary session ownership pointer. Restamped.',
  },
  {
    table: 'ctm_sessions', column: 'execution_host_instance_id', classification: 'live', restamped: true,
    note: 'Stamped separately from current_owner_instance_id; the identity-flap incident (stale execution host blocked client image sends). Restamped.',
  },
  {
    table: 'startup_tasks', column: 'current_owner_instance_id', classification: 'live', restamped: true,
    note: 'Startup-task ownership pointer, mirrors ctm_sessions. Restamped.',
  },
  {
    table: 'terminal_draft_images', column: 'owner_host_instance_id', classification: 'live', restamped: true,
    note: 'Gates draft-image/attachment writes (lib/terminal-draft-owner.js, assertLocalTerminalDraftOwnerSync). attachment_id is the sole PK, so restamping this column can never hit a PK/UNIQUE conflict. Added.',
  },
  {
    table: 'workspace_bindings', column: 'host_instance_id', classification: 'live', restamped: true,
    readFallback: 'listHostedWorkspaceBindings (db.js) expands the query across getOwnerLineageComponent(instanceId) so a lineage-sibling binding is still returned before the restamp catches up.',
    note: 'Worst case: part of the PRIMARY KEY (logical_id, host_instance_id) and had NO lineage-tolerant read at all — listHostedWorkspaceBindings(identity.instance_id) returned zero rows after a flap, hard-failing _startupTaskRestoreCwd / remapWorkspacePath with binding_not_available. Restamp resolves a PK conflict by deleting the stale duplicate when a currentId row for the same logical_id already exists (see restampOwnerLineage). Added.',
  },
  {
    table: 'startup_tasks', column: 'ctm_instance_id', classification: 'live', restamped: true,
    note: "A legacy second owner column, never lineage-aware. Its value space (`${hostname}:${pid}:${bootTimestamp}`, see db.js CTM_INSTANCE_ID) is disjoint from the lineage-tracked hosted instance id, so in production this restamp is a structural no-op today — added anyway for manifest completeness and so a seeded test row is covered like every other live pointer. Added.",
  },
  {
    table: 'resource_leases', column: 'holder_instance_id', classification: 'live', restamped: true,
    note: 'Found during the full-schema census (not named, but matches %instance_id% and is a genuine live holder pointer — lib/resource-lease.js). Already self-healing within `lease_seconds` (default 30s) via TTL expiry, but restamping converges it to the current id immediately instead of waiting out the TTL, and closes the manifest gate honestly rather than inventing a third disposition. holder_instance_id is not part of the PK (resource_type, resource_id), so no PK-conflict handling is needed. Added.',
  },

  // --- provenance: historical, never restamped ---
  {
    table: 'session_queue_origin', column: 'owner_instance_id', classification: 'provenance',
    note: 'The core owner that issued the immutable queue-origin certificate (session-queue-origin-store insertOnHandle). The store compares the complete certificate on replay; queue-session-policy readOrigin requires the current owner to match exactly. A re-mint must preserve the issuer and fail closed on that old certificate, never silently transfer its authority through restampOwnerLineage.',
  },
  {
    table: 'conversation_item_clock', column: 'origin_instance_id', classification: 'provenance',
    note: 'Shared-memory (migration v61): the machine that authored a conversation item — the replica feed addresses a change by (origin, seq), so it must never be restamped.',
  },
  {
    table: 'conversation_vv', column: 'origin_instance_id', classification: 'provenance',
    note: 'Shared-memory (migration v61): per-origin version vector key — one row per authoring machine; never restamped.',
  },
  {
    table: 'ctm_sessions', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical: which instance a session was originally created on. Documented at db.js ~line 1234.',
  },
  {
    table: 'startup_tasks', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical, mirrors ctm_sessions.origin_instance_id.',
  },
  {
    table: 'agent_sessions', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical provider-session origin.',
  },
  {
    table: 'runtime_tasks', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical runtime-task origin.',
  },
  {
    table: 'prompts', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical: which instance a prompt was authored on.',
  },
  {
    table: 'folders', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical: which instance a folder was created on.',
  },
  {
    table: 'ctm_runtime_events', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical: which instance emitted a runtime event. Rewriting would falsify the event log.',
  },
  {
    table: 'ctm_runtime_route_snapshots', column: 'origin_instance_id', classification: 'provenance',
    note: 'Historical: which instance resolved a model route snapshot.',
  },
  {
    table: 'ctm_remote_audit_log', column: 'instance_id', classification: 'provenance',
    note: 'Audit-log row: which instance performed a remote-relay action, at the time it happened (lib/remote-relay-store.js). Rewriting would falsify the audit trail. Lazily created via ensureRemoteRelaySchema, but caught by the full-schema census.',
  },
  {
    table: 'ctm_remote_command_receipts', column: 'instance_id', classification: 'provenance',
    note: 'The instance namespace under which this command was admitted. Never restamp across remint; doing so would falsify the receipt identity.',
  },
  {
    table: 'hub_role_operations', column: 'target_instance_id', classification: 'provenance',
    note: 'Hub-role operation RECEIPT: the instance the commit/advance request named AT REQUEST TIME (lib/hub-role-lifecycle.js advance() passes facade.selfInstanceId()). The row is inserted once per request id and read back only for revision/state fencing (lib/hub-role-lifecycle.js _stillCurrent compares requestId + resultingRevision; lib/storage/hub-role-store.js readOperationRow), never as a live owner pointer — rewriting it after a re-mint would falsify which box the recorded operation targeted.',
  },
  {
    table: 'instance_lineage', column: 'prior_instance_id', classification: 'provenance',
    note: 'IS the lineage graph itself (the edges restampOwnerLineage/isSameOwnerLineage walk). Rewriting an edge would corrupt the mechanism used to decide what "lineage-linked" even means.',
  },
  {
    table: 'instance_lineage', column: 'new_instance_id', classification: 'provenance',
    note: 'See prior_instance_id above.',
  },
  {
    table: 'pool_box_ids', column: 'instance_id', classification: 'provenance',
    note: 'Box→instance ledger: the instance id a box_uuid PROVED itself under (source declared/alias_proof/owner). Historical witness, not a live ownership pointer — a re-mint must NOT rewrite it, because the alias graph then resolves the OLD id to the SAME box_uuid (lib/box-identity.js propagateAliasProofs), and rewriting would erase the very edge that proves the two ids are one box.',
  },

  // --- self: the row IS this instance's own identity ---
  {
    table: 'instance_identity', column: 'instance_id', classification: 'self',
    note: "This instance's own identity row (its PRIMARY KEY). Always already equal to the live id by construction; never a restamp target.",
  },

  // --- live-peer: peer-sync owned, deliberately out of scope for local restamping ---
  {
    table: 'machines', column: 'instance_id', classification: 'live-peer',
    note: 'Remote-machine-hub: the REMOTE box\'s minted identity, pinned from its GET /api/sync/manifest at registration. It names another machine, never this one — a local re-mint changes nothing about which box the row points at, so restamping it would corrupt the pin.',
  },
  {
    table: 'sync_outbox', column: 'source_instance_id', classification: 'live-peer',
    note: 'Peer sync bookkeeping. Restamping locally could trigger re-delivery storms on the peer side. Deferred.',
  },
  {
    table: 'sync_outbox', column: 'origin_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'sync_outbox', column: 'current_owner_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'sync_applied', column: 'source_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'sync_hwm', column: 'source_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'sync_peer_conflicts', column: 'source_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'sync_outbox_peer_hwm', column: 'peer_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'sync_id_map', column: 'origin_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'synced_entities', column: 'origin_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'synced_entities', column: 'current_owner_instance_id', classification: 'live-peer', note: 'See sync_outbox.source_instance_id.',
  },
  {
    table: 'sync_transcript_replicas', column: 'instance_id', classification: 'live-peer',
    note: 'Which instance a transcript copy lives on, per (agent_session_id, instance_id) PK. REMOVED the transcript-file copy: this table is HISTORY-ONLY and has NO writer any more — the rows already on disk are never deleted or restamped, and nothing inserts a new one.',
  },
  {
    table: 'prompts', column: 'current_owner_instance_id', classification: 'live-peer',
    note: 'Written ONLY by the sync-apply pathway (db.js _applySyncPromptOnHandle) when materializing a peer-originated prompt — never by local prompt CRUD. Same peer-sync semantics as synced_entities.current_owner_instance_id, so same out-of-scope treatment.',
  },
  {
    table: 'folders', column: 'current_owner_instance_id', classification: 'live-peer',
    note: 'Written ONLY by the sync-apply pathway (db.js _applySyncFolderOnHandle). See prompts.current_owner_instance_id above.',
  },

  // live-peer: hub-role / population identity namespaces (the ensure-only
  // modules lib/migrations/hub-role.js and lib/migrations/population-history.js) ---
  // Every column below names a PEER-owned identity — an owner-pinned assignment, an authenticated
  // source-to-origin binding, or a peer-replicated source sequence / replica checkpoint / file-seed
  // namespace — and none of them has a lineage-tolerant read. The local id is not what these rows
  // MEAN, so a local re-mint must not rewrite them: a rename would either forge a claim on another
  // box, silently transfer an owner's pin, or diverge from the sequence peers already replicated
  // (including the population_history_fanout -> population_history_entries foreign key).
  {
    table: 'machine_responsibilities', column: 'assignee_instance_id', classification: 'live-peer-owner',
    note: 'Owner-pinned fleet responsibility (memory-home / fleet-updates), now classified live-peer-owner: a PROVEN successor is the SAME machine, not a transfer, so lib/storage/hub-role-store.js#successorRekey re-keys this pin in place (revision+1, no rehome, no owner ceremony) when an old→new alias is recorded. The PLAIN edit path is unchanged and still refuses: responsibilitySet writes ONLY through an explicit CAS-checked reassignment, memory-home is sticky (migration_required), and lib/storage/hub-role-store.js#responsibilityMove still refuses unless the target is the applied primary. The re-key is a SEPARATE closed op, so no ordinary edit gained a bypass.',
  },
  {
    table: 'hub_role', column: 'coordinator_ids_json', classification: 'live-peer-owner',
    note: 'The hub role\'s own coordinator id list (the same 1..2 PRIMARY-then-STANDBY ids as the population assignment): a CURRENT-OWNER pointer, so a PROVEN successor is re-keyed here in place by lib/storage/hub-role-store.js#successorRekey (element replaced, deduped, revision bumped only when the array changed) — the machine is the same machine, so this is not a transfer. Not a bare live-peer pin: it is not restamped by restampOwnerLineage and it does not follow an UNPROVEN id.',
  },
  {
    table: 'population_assignment', column: 'coordinator_ids_json', classification: 'live-peer-owner',
    note: 'The owner-pinned population assignment\'s coordinator ids (PRIMARY-then-STANDBY): like hub_role.coordinator_ids_json, a PROVEN successor is re-keyed in place by lib/storage/hub-role-store.js#successorRekey with the row\'s LOCAL revision bumped only when the array changed (the assignment\'s own authority_revision is untouched — a re-key is the same intent under a new machine id). Not restamped by restampOwnerLineage.',
  },
  {
    table: 'population_assignment', column: 'authority_coordinator_ids_json', classification: 'provenance',
    note: 'Migration lib/migrations/v98-population-authority-ids.js: the coordinator-id list AS THE AUTHORITY WROTE IT, kept verbatim in a nullable second column so a LOCAL machine-id re-key can never fork the assignment digest every machine compares. The migration header calls it "the list as the AUTHORITY wrote it: a re-key never touches it"; lib/storage/hub-role-store.js#rekeyCoordinatorIds rewrites ONLY `coordinator_ids_json` (205-213), never this column, and successorRekey never restamps it — a local re-mint must leave it byte-for-byte or the fleet would compare a forked digest and refuse `population_assignment_mismatch` forever. Historical/invariant record, exactly the hub_role_operations.coordinator_ids_json / coordinator_switch.prior_ids_json precedent — deliberately NOT live-peer-owner (it is absent from the store\'s LIVE_PEER_OWNER_COLUMNS rekey reach). NULL is the pre-migration sentinel: "the authority list equals the working list", never backfilled from the ambiguous alias table.',
  },
  {
    table: 'hub_role_operations', column: 'coordinator_ids_json', classification: 'provenance',
    note: 'Hub-role operation RECEIPT: the coordinator id list the commit/advance request named AT REQUEST TIME, mirroring target_instance_id in the same row. Read back only for revision/state fencing, never as a live owner pointer — a re-mint must not rewrite it (that would falsify which ids the recorded operation targeted). successorRekey deliberately does NOT touch this table.',
  },
  {
    table: 'coordinator_switch', column: 'prior_ids_json', classification: 'provenance',
    note: 'The coordinatorIds list from BEFORE a switch, kept so a cancel can restore the previous list at a higher revision. It is a historical snapshot of an operation, not a current-owner pointer — a re-mint must not rewrite it, and successorRekey does not touch this table.',
  },
  {
    table: 'machine_id_aliases', column: 'prior_id', classification: 'live-peer',
    note: 'The durable machine-id ALIAS primary key (the OLD id). It IS the proof record of a re-mint, so it must never be restamped or rewritten — rewriting an alias row would corrupt the very graph a re-key walks (the same reason instance_lineage.prior_instance_id is provenance). Names the prior identity of a machine, so classified live-peer (out of scope for local restamping); written only through lib/storage/hub-role-store.js#aliasRecord: a FALSE edge (a key id written by the receive re-key) is REMOVED through lib/storage/hub-role-store.js#aliasDrop, never rewritten — a drop deletes the one edge and writes no successor.',
  },
  {
    table: 'machine_id_aliases', column: 'successor_id', classification: 'live-peer',
    note: 'See machine_id_aliases.prior_id above: the successor side of the durable alias, written only through lib/storage/hub-role-store.js#aliasRecord (and removed, never rewritten, through lib/storage/hub-role-store.js#aliasDrop). Never restamped.',
  },
  {
    table: 'ctm_runtime_goal_evidence', column: 'requirement_ids_json', classification: 'non-instance-ids',
    note: 'Matched only by the %_ids_json% enumeration sweep (extended the census to that suffix): a JSON array of runtime GOAL REQUIREMENT ids, not machine/instance ids. Names no machine, so no re-mint disposition applies — classified (never excluded) so the gate still enumerates it and a future instance-id column under this suffix cannot hide behind it.',
  },
  {
    table: 'usage_observations', column: 'canonical_member_observation_ids_json', classification: 'non-instance-ids',
    note: 'See ctm_runtime_goal_evidence.requirement_ids_json: matched only by the %_ids_json% sweep, and it holds canonical MEMBER OBSERVATION ids — not machine/instance ids. Names no machine; classified so the gate stays exhaustive over the suffix.',
  },
  {
    table: 'population_origin_bindings', column: 'source_instance_id', classification: 'live-peer',
    note: 'Fixed roots: the authenticated SOURCE side of the durable origin binding, written once by the hub-role store\'s bind op under PRIMARY KEY (pool_id, domain, source_instance_id) after the serving thread checked it against the authenticated peer id (server/parts/48-api-instance.js compares it with principalPeerId). Restamping would falsify the binding and forge a claim on another box\'s origin.',
  },
  {
    table: 'population_origin_bindings', column: 'origin_instance_id', classification: 'live-peer',
    note: 'The bound ORIGIN side, UNIQUE(pool_id, domain, origin_instance_id) — deliberately a SEPARATE identity namespace per domain (`brain` vs `conversation`, a CHECK, not prose), so one source can never hold two origins and two sources can never claim one origin. A local re-mint must leave both sides byte-for-byte or the durable identity fact is rewritten.',
  },
  {
    table: 'population_history_entries', column: 'source_instance_id', classification: 'live-peer',
    note: 'Per-source history JOURNAL: part of PRIMARY KEY (pool_id, source_instance_id, source_seq) and, with operation_id, the idempotency key. It ADDRESSES a published sequence that peers replicate by (source, seq); restamping it locally would falsify — or split — that sequence rather than move an owner.',
  },
  {
    table: 'population_history_sources', column: 'source_instance_id', classification: 'live-peer',
    note: 'Per-source CURSOR row, PRIMARY KEY (pool_id, source_instance_id): the ONE place a source\'s high-water mark, bounded seed phase/cursor and retained byte count live, for the local source and every accepted foreign upload alike. It is the address population_history_fanout points at, so a re-mint-driven rename would diverge from what peers already replicated instead of fixing anything.',
  },
  {
    table: 'population_history_fanout', column: 'source_instance_id', classification: 'live-peer',
    note: 'Pool-wide fanout ORDER INDEX (no payload of its own): it names the entry by its logical keys (pool_id, source_instance_id, source_seq) with a FOREIGN KEY into population_history_entries, so restamping only this side would break the index instead of moving it.',
  },
  {
    table: 'population_history_replicas', column: 'primary_instance_id', classification: 'live-peer',
    note: 'Replica checkpoint: the pool PRIMARY this replica followed, keyed by (pool_id, primary_instance_id) and compared against the OWNER-PINNED assignment, never against the live local id (lib/storage/population-history-store.js applyReplica refuses history_primary_mismatch when it differs from config.primaryInstanceId). Restamping would desynchronize the row from the assignment that defines the pool.',
  },
  {
    table: 'population_history_file_seed', column: 'source_instance_id', classification: 'live-peer',
    note: 'Bounded raw-file bootstrap work list, PRIMARY KEY (pool_id, source_instance_id, session_id): one row per (pool, source, session) whose transcript still has to be copied. The source names WHOSE sequence the copy is for, so rewriting it would re-address another box\'s pending work as this host\'s own.',
  },

  // live-peer: the reverse-join request ledger (migration lib/migrations/v98-machine-pairing-requests.js;
  // "Reverse join") ---------------------------
  {
    table: 'machine_pairing_requests', column: 'instance_id', classification: 'live-peer',
    note: 'Reverse join: the REQUESTER\'s (remote outbound-only peer\'s) own instance id, inserted verbatim from the inbound join body by lib/machine-pairing-requests-store.js#insert (179-183, `input.instanceId`, validated <= 160 chars at:84-85). The migration names it "the requester\'s instance id — what approving registers in the roster", i.e. it names ANOTHER machine, never this one. No local code restamps or re-keys it: lib/storage/hub-role-store.js#successorRekey (the local re-mint path) touches only machine_responsibilities / population_assignment / hub_role / program_lanes|members, never this ledger — so a local re-mint must leave it byte-for-byte or approving the join would register the wrong box in the roster. Same disposition as machines.instance_id.',
  },

  // live-peer: the source-custody RECEIPT (migration v63; shared-agent-memory) ---
  {
    table: 'conversation_text_items_v2', column: 'authority_peer_instance_id', classification: 'live-peer',
    note: "Migration v63 (lib/migrations/v63-conversation-origin-custody.js) SECOND additive column: the RETAINED PEER RECEIPT — a bounded instance id recording that this row's admitted authority document came from a paired CTM service whose principal the RECEIVING process itself resolved (lib/conversation-replica-custody.js#derivePairedServiceCustody, sealed into the binding by the same module's buildReplicaOriginBindings and written by lib/conversation-origin-custody.js#applyConversationOriginCustody, only for a PROVED document — a cleared proof writes ''). It names the REMOTE peer's authenticated identity, never this box: each relay derives its OWN receiver-side receipt from the service principal it authenticated, so a local re-mint must leave the column byte-for-byte or the row would appear to hold a grant this host issued. Readers: lib/conversation-replica-custody.js#readSealedOriginBindingReceipt and lib/agent-memory-source-scope.js#_canonicalRootAuthority (boundedStoredReceipt -> the paired_journal basis); '' and every malformed value read as local/unattested and are never backfilled from a journal, a document or a wire field.",
  },

  // --- owner-presence persistence (migration v82, lib/migrations/v82-owner-presence.js) -----------
  // The two columns below are the SIBLINGS the landing that added the migration never
  // registered, and they classify DIFFERENTLY — which is the whole reason they are a gate hit rather
  // than a formality. The migration's own header splits them: `owner_presence_surfaces` holds "THIS
  // machine's surfaces ... written and read by the SAME machine", while `owner_presence_origins` holds
  // "REMOTE origin summaries". The write path proves the split: lib/owner-presence-runtime.js#_persistDue
  // stamps a surface row with `self.instanceId` (:213) and an origin row with `row.machine.instanceId`
  // (:225), i.e. a local surface never carries a peer id and an origin never carries this machine's id.
  {
    table: 'owner_presence_surfaces', column: 'machine_instance_id', classification: 'self',
    note: 'Migration v82 (owner-presence read-back): the machine a LOCAL surface row belongs to. By construction this can only ever be THIS machine\'s own minted id — lib/owner-presence-runtime.js#_persistDue writes `self.instanceId` and nothing else, and the migration says the row is "written and read by the SAME machine" — so it is never a restamp target: renaming it would be a no-op that the writer itself redoes on the next persist. Considered and rejected: \'live\' (its only reader is the read-back at lib/owner-presence.js#restore, which collapses every restored surface row to confidence:\'stale\'/never-active, so there is no lineage-tolerant read to name — and restampOwnerLineage (db/parts/06-current-hosted.js) does not cover this table, so \'live\' without either would be a false claim); \'provenance\' (the row is not immutable history — the runtime upserts it every persist with the CURRENT id); \'live-peer\' (the column names this machine, never a peer). The one honest caveat: a row persisted before a re-mint keeps the previous id until the next persist window (PERSIST_MS, ~30 s), where it can only label a stale row a live surface already supersedes.',
  },
  {
    table: 'owner_presence_origins', column: 'origin_instance_id', classification: 'live-peer',
    note: 'Migration v82: the REMOTE machine whose presence frame this summary was derived from — one row per (origin instance, surface), and PART of that composite PRIMARY KEY. It names a peer-owned minted identity (lib/owner-presence-runtime.js#_persistDue takes it from the remote frame\'s own `row.machine.instanceId`), has no lineage-tolerant read (lib/owner-presence.js#restore stores it verbatim and only ever renders it on a stale, never-fresh restored row), and the local id is not what the row MEANS: a local re-mint must leave it byte-for-byte or the summary would be relabelled as this host\'s own surface. Same treatment as machines.instance_id and the population_* / sync_* namespaces — out of scope for local restamping, classified here so the manifest gate still catches a new peer-identity column.',
  },

  // --- live-peer: the credential-share identity namespace (migration v95, lib/migrations/v95-pool-credentials.js)
  // Both columns name the ORIGIN that SEALED a replicated credential envelope (the per-item LWW
  // register `{itemKey, groupId, rev, origin, tombstone}`). The origin is the machine whose PINNED
  // member key a receiver checks before it will open the ciphertext: lib/pool-credentials.js#_memberKeyOf
  // (:300-308) resolves it to `identity.memberKey` (self) or the roster peer's `memberKey`, applyIncoming
  // refuses `origin_unknown` when it cannot (:464-465), and the payload is then opened WITH that origin
  // key (:468). The hub stores envelopes SEALED BY PEERS verbatim (sweepMember adopts a member's own
  // copies, :592-597), so these are peer-owned identity namespaces, not local pointers — a local re-mint
  // that renamed the origin would point the key lookup at the wrong member (or at nothing), and the
  // sealed payload could no longer be opened or verified. Same out-of-scope treatment as the
  // population_* / owner_presence_origins / machines identity namespaces above.
  {
    table: 'pool_credential_envelopes', column: 'origin_instance_id', classification: 'live-peer',
    note: 'Migration v95 hub-side CIPHERTEXT store (lib/pool-credentials.js). Writer: _upsertEnvelope (lib/pool-credentials.js:202-218) stores `envelope.origin`, the seal-time signing origin — `self` for an item this machine captured/sealed (crypto.seal at:324, called from _captureGroup:352/:360), or the member\'s own `env.origin` when the hub ADOPTS a peer copy during sweepMember (596). Reader: _envelopeFromRow exposes it as `origin` (197); _fillWraps (534) and _askHolderFor (550) resolve it through _memberKeyOf to a pinned member key, and applyIncoming opens the payload with that key (468) after refusing `origin_unknown` (464-465). It is also the LWW tie-break the pool orders equal revs by (_isNewer:63-68). A local re-mint must NOT restamp it: it is the authenticated signing identity of a peer-replicated envelope, so renaming it would forge a claim on another box\'s sealing identity and break the key lookup that opens the ciphertext.',
  },
  {
    table: 'pool_credential_local', column: 'origin_instance_id', classification: 'live-peer',
    note: 'Migration v95 per-machine item LEDGER (lib/pool-credentials.js). Writer: _upsertLocal (lib/pool-credentials.js:158-168) stores `originInstanceId` — `self` for a locally captured own item (:353, :361), the envelope\'s `env.origin` (a PEER) for an item applied from the pool (:484, :498), and the row\'s existing `row.origin_instance_id` carried through on an unshare/forget tombstone (:397, :421). Reader: snapshot (664) reports it as `origin`, and _isNewer (63-68) uses it as the LWW TIE-BREAK (equal rev ordered by the origin string), i.e. the address the pool compares revisions by. A local re-mint must NOT restamp it: the pool-provenance rows name the sealing MEMBER (a peer-owned identity), so a rename would relabel a peer\'s admitted identity as this host\'s own and diverge the tie-break key peers order by, exactly as the envelope column above; an own row\'s origin is rewritten to the current id by the next capture anyway, so a restamp could only ever be a no-op or a forgery.',
  },

  // --- live-peer: the desktop-browser owner-credential namespace
  // lib/desktop-pairing.js + lib/mobile-auth-desktop-store.js ------------------------------------------
  // Both columns name the machine a browser paired THROUGH — the hub that relaid the pairing over the signed peer
  // link. The value is taken FROM the signature, never the body (`lib/desktop-pairing-api.js` sets it to `selfInstanceId()`
  // for a loopback page or the PROVEN `auth.provenInstanceId` for a relayed one), and it is re-checked at admission
  // (`lib/program/owner-auth.js#_desktopRowAdmits`): a token paired through hub A is worthless at hub B. It names a
  // PEER-owned identity (on the page's own box the value is that box's own id; on the coordinator it is the relaying
  // peer), so a local re-mint must NOT rename it — doing so would point the admit check at the wrong hub (or forge a
  // claim on one) rather than move an owner. Same out-of-scope treatment as machines.instance_id / the population_*
  // identity namespaces. The mobile-auth tables are replicated by lib/phone-auth-replica.js, which refreshes an own
  // row\'s value on the next pairing rather than through restampOwnerLineage.
  {
    table: 'ctm_device_tokens', column: 'paired_via_instance_id', classification: 'live-peer',
    note: 'The desktop-browser credential (`kind=\'desktop-browser\'`) records the hub it paired through, re-checked by lib/program/owner-auth.js#_desktopRowAdmits against the request\'s PROVEN signer. It travels to the box over the phone-auth replica carrier (lib/phone-auth-replica.js DEVICE_FIELDS) verbatim; a local re-mint must not rewrite it or the credential would appear to admit at a hub that never paired it.',
  },
  {
    table: 'ctm_desktop_pairings', column: 'paired_via_instance_id', classification: 'live-peer',
    note: 'The coordinator-side pending pairing request, stamped at create time (lib/desktop-pairing-api.js#desktopPairingCreate) with the PROVEN peer\'s instance id (or `selfInstanceId()` for the coordinator\'s own loopback page) and compared again on poll (`:194`). It names the relaying machine, never the coordinator row itself, so a local re-mint must leave it byte-for-byte.',
  },
  // The enrolled Secure-Enclave presence
  // key names the machine it approves FOR, stamped from the pairing row's own paired_via at enrolment
  // (lib/mobile-auth-desktop-store.js#enrolPresenceKey) and compared against the proven caller on
  // presence-approve. It is a peer instance id like its desktop-pairing sibling, so a local re-mint
  // must leave it byte-for-byte.
  {
    table: 'ctm_presence_keys', column: 'instance_id', classification: 'live-peer',
    note: 'The machine this enrolled presence key approves for, copied from `ctm_desktop_pairings.paired_via_instance_id` at enrolment and re-checked against the PROVEN signer on every presence-approve (lib/desktop-pairing.js#presenceApproveVerifyForRequestPath). A local re-mint must not rewrite it or the key would appear to approve for a machine that never enrolled it.',
  },
];

const VALID_CLASSIFICATIONS = new Set(['live', 'provenance', 'live-peer', 'live-peer-owner', 'self', 'non-instance-ids']);

function findManifestEntry(table, column) {
  return INSTANCE_ID_COLUMN_MANIFEST.find((entry) => entry.table === table && entry.column === column) || null;
}

module.exports = {
  INSTANCE_ID_COLUMN_MANIFEST,
  VALID_CLASSIFICATIONS,
  findManifestEntry,
};
