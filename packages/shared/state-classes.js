'use strict';

const STATE_CLASSES = Object.freeze({
  external_source_record: Object.freeze({
    id: 'external_source_record',
    sync: 'convergent_upsert',
    syncPlane: 'convergent',
    authority: 'external',
    ownership: 'external_id',
    storage: 'replicable_db',
    mergeDerived: false,
    invariant: 'unique_external_source_id',
  }),
  ingestion_cursor: Object.freeze({
    id: 'ingestion_cursor',
    sync: 'never',
    syncPlane: 'host_local',
    authority: 'host',
    ownership: 'host',
    storage: 'host_local',
    resetOnClone: true,
    invariant: 'reset_on_clone',
  }),
  side_effect_action: Object.freeze({
    id: 'side_effect_action',
    sync: 'never',
    syncPlane: 'divergent',
    authority: 'responder',
    ownership: 'single_responder',
    storage: 'action_ledger',
    singleResponder: true,
    invariant: 'observer_cannot_claim',
  }),
  live_execution: Object.freeze({
    id: 'live_execution',
    sync: 'mirror_readonly',
    syncPlane: 'divergent',
    authority: 'owner',
    ownership: 'fenced_owner',
    storage: 'owner_host',
    handoff: 'stop_checkpoint_only',
    invariant: 'no_live_process_migration',
  }),
  completed_record: Object.freeze({
    id: 'completed_record',
    sync: 'append_import',
    syncPlane: 'history',
    authority: 'origin',
    ownership: 'origin',
    storage: 'replicable_db',
    invariant: 'append_only_import',
  }),
  mergeable_metadata: Object.freeze({
    id: 'mergeable_metadata',
    sync: 'lww_merge',
    syncPlane: 'convergent',
    authority: 'last_writer',
    ownership: 'multi_writer',
    storage: 'replicable_db',
    invariant: 'versioned_mutation',
  }),
  derived_state: Object.freeze({
    id: 'derived_state',
    sync: 'never',
    syncPlane: 'derived',
    authority: 'host',
    ownership: 'host',
    storage: 'recomputable',
    regenerate: true,
    invariant: 'regenerate_not_merge',
  }),
  host_capability: Object.freeze({
    id: 'host_capability',
    sync: 'never',
    syncPlane: 'host_local',
    authority: 'host_os',
    ownership: 'host',
    storage: 'host_local',
    invariant: 'display_capability_gap',
  }),
  client_profile: Object.freeze({
    id: 'client_profile',
    sync: 'never',
    syncPlane: 'device_local',
    authority: 'device',
    ownership: 'client_device',
    storage: 'browser_local',
    invariant: 'never_trust_client_for_identity',
  }),
  host_identity: Object.freeze({
    id: 'host_identity',
    sync: 'never',
    syncPlane: 'identity',
    authority: 'identity_file',
    ownership: 'host',
    storage: 'outside_replicable_store',
    invariant: 'clone_mints_new_identity',
  }),
});

function listStateClasses() {
  return Object.entries(STATE_CLASSES).map(([key, value]) => ({ key, ...value }));
}

module.exports = {
  STATE_CLASSES,
  listStateClasses,
};
