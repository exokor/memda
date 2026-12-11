'use strict';

const { reduceModelObservation, validateModelState } = require('../coding-session-model-state');
// The owner agent-type list is the ONE declaration in
// lib/coding-session-model-owner.js — this module keeps no private copy of it.
const { OWNER_AGENT_TYPES } = require('../coding-session-model-owner');
const { compatibilityModelFact } = require('../coding-session-model-projection');
const { readLaunchGenerationRow, applyGenerationAdoption } = require('./coding-session-generation-store');

function createCodingSessionModelStore({ getCoreDb, tableExists, projectCompatibility = () => {} } = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');
  const exists = typeof tableExists === 'function' ? tableExists : () => true;
  const invalidState = () => Object.assign(new Error('invalid durable coding-session model state'), { code: 'INVALID_MODEL_STATE' });
  const decode = (row) => {
    if (!row) return null;
    let state;
    try { state = { ctmSessionId: row.ctm_session_id, agentType: row.agent_type, providerSessionId: row.provider_session_id,
      processGeneration: row.process_generation, revision: row.revision,
      selection: row.selection_json == null ? null : JSON.parse(row.selection_json),
      resolved: row.resolved_json == null ? null : JSON.parse(row.resolved_json),
      lastCompletedTurn: row.completed_turn_json == null ? null : JSON.parse(row.completed_turn_json) }; }
    catch { throw invalidState(); }
    if (!validateModelState(state)) throw invalidState();
    return state;
  };
  const select = (db, id) => db.prepare('SELECT * FROM coding_session_model_state WHERE ctm_session_id = ?').get(id);
  const get = (ctmSessionId) => {
    const db = getCoreDb();
    if (!exists(db, 'coding_session_model_state')) return null;
    return decode(select(db, String(ctmSessionId || '').trim()));
  };
  const ownerValid = (owner) => owner && typeof owner.ctmSessionId === 'string' && owner.ctmSessionId.trim() === owner.ctmSessionId && Buffer.byteLength(owner.ctmSessionId, 'utf8') > 0 && Buffer.byteLength(owner.ctmSessionId, 'utf8') <= 256 &&
    OWNER_AGENT_TYPES.includes(owner.agentType) &&
    typeof owner.providerSessionId === 'string' && owner.providerSessionId.trim() === owner.providerSessionId && Buffer.byteLength(owner.providerSessionId, 'utf8') > 0 && Buffer.byteLength(owner.providerSessionId, 'utf8') <= 256 &&
    Number.isSafeInteger(owner.processGeneration) && owner.processGeneration >= 0;
  const ownerRow = (db, owner) => db.prepare(`
    SELECT agent_session_id, provider FROM agent_sessions
    WHERE ctm_session_id = ? AND agent_session_id = ?
  `).get(owner.ctmSessionId, owner.providerSessionId);
  const sameOwner = (a, b) => a && b && a.ctmSessionId === b.ctmSessionId && a.agentType === b.agentType && a.providerSessionId === b.providerSessionId && a.processGeneration === b.processGeneration;
  const toDb = (state) => [
    state.ctmSessionId, state.agentType, state.providerSessionId, state.processGeneration,
    state.revision, state.selection == null ? null : JSON.stringify(state.selection),
    state.resolved == null ? null : JSON.stringify(state.resolved),
    state.lastCompletedTurn == null ? null : JSON.stringify(state.lastCompletedTurn),
  ];
  const writeState = (db, state) => db.prepare(`
    INSERT INTO coding_session_model_state
      (ctm_session_id, agent_type, provider_session_id, process_generation, revision, selection_json, resolved_json, completed_turn_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ctm_session_id) DO UPDATE SET agent_type=excluded.agent_type,
      provider_session_id=excluded.provider_session_id, process_generation=excluded.process_generation,
      revision=excluded.revision, selection_json=excluded.selection_json,
      resolved_json=excluded.resolved_json, completed_turn_json=excluded.completed_turn_json
  `).run(...toDb(state));
  const empty = (owner, revision = 0, prior = null) => ({
    ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
    providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
    revision, selection: prior?.selection || null, resolved: prior?.resolved || null,
    lastCompletedTurn: prior?.lastCompletedTurn || null,
  });
  const FACTS = ['selection', 'resolved', 'lastCompletedTurn'];
  /*
 /*
   * adoption fence . The fence exists ONLY once an adoption has actually established a retirement
   * watermark (`retired_through_generation > 0`): before that, an ordinary bind keeps its
   * legacy numerical/CAS behavior, and a migration-seeded counter row (whose retired
   * watermark is 0 by construction) is a floor, not a restriction — otherwise a legitimate
   * higher legacy owner on a supported host would be refused by the seed alone.
   * the fence established
   *   - an owner at/below retired_through_generation is retired;
   *   - any OTHER proposed generation must be the latest ACTUAL reservation
   *     (last_reserved_generation), never a migration-seeded floor and never an
   *     arbitrary bigger number, so "numerically greater" alone can never undo adoption;
   *   - a missing model-state row does NOT disable the fence: a session with a watermark is
   *     fail-closed against retired/unreserved owners instead of re-creating state below it.
   * The exact already-current tuple and a same-generation provider rebind (exact
   * previousOwner/revision CAS) are handled by the ordinary branches below and are never
   * blocked here.
   */
  const reservedGenerationRejected = (db, owner, current) => {
    const launch = readLaunchGenerationRow(db, exists, owner.ctmSessionId);
    if (!launch || launch.retiredThroughGeneration === 0) return false;
    // Exact current tuple / same-generation rebind: decided by the ordinary branches.
    if (current && owner.processGeneration === current.processGeneration) return false;
    if (owner.processGeneration <= launch.retiredThroughGeneration) return true;
    return launch.lastReservedGeneration === 0 || owner.processGeneration !== launch.lastReservedGeneration;
  };
  // A cross-thread adoption may not let the previous owner's model facts keep headlining the
  // session: `startup_tasks.model_id` and the EXACT new agent row's compatibility columns are
  // cleared (other linked agent rows are untouched — the same rule the projector follows).
  const clearOwnerHeadline = (db, owner) => {
    const startupColumns = new Set(db.prepare('PRAGMA table_info(startup_tasks)').all().map((row) => row.name));
    if (startupColumns.has('model_id')) {
      const sets = ['model_id = ?'];
      const values = [''];
      if (startupColumns.has('model_provider')) { sets.push('model_provider = ?'); values.push(''); }
      db.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`).run(...values, owner.ctmSessionId);
    }
    const columns = new Set(db.prepare('PRAGMA table_info(agent_sessions)').all().map((row) => row.name));
    const sets = [];
    const values = [];
    if (columns.has('model')) { sets.push('model = ?'); values.push(''); }
    if (columns.has('model_provider')) { sets.push('model_provider = ?'); values.push(''); }
    if (columns.has('model_selected')) { sets.push('model_selected = ?'); values.push(''); }
    if (columns.has('model_source')) { sets.push('model_source = ?'); values.push(''); }
    if (columns.has('model_observed_at')) { sets.push('model_observed_at = ?'); values.push(0); }
    if (columns.has('model_last_turn')) { sets.push('model_last_turn = ?'); values.push(''); }
    if (sets.length) {
      db.prepare(`UPDATE agent_sessions SET ${sets.join(', ')} WHERE ctm_session_id = ? AND agent_session_id = ?`)
        .run(...values, owner.ctmSessionId, owner.providerSessionId);
    }
  };
  function bind(owner, { previousOwner, expectedRevision } = {}) {
    if (!ownerValid(owner)) return { changed: false, reason: 'owner', state: null };
    const db = getCoreDb();
    if (!exists(db, 'coding_session_model_state')) return { changed: false, reason: 'owner', state: null };
 // this is a
    // read-then-write (SELECT current/owner row, then maybe writeState), so it must take the
    // write lock up front via IMMEDIATE — a plain deferred txn acquires it lazily on the first
    // write, after the reads, and cross-process upgrade contention is what produces the
 // multi-second holds. No restructuring.
    return db.transaction(() => {
      const current = decode(select(db, owner.ctmSessionId));
      if (current && owner.processGeneration < current.processGeneration) return { changed: false, reason: 'stale', revision: current.revision, state: current };
      const row = ownerRow(db, owner);
      const expectedProvider = owner.agentType === 'gemini' ? 'gemini_cli' : owner.agentType;
      if (!row || row.provider !== expectedProvider) return { changed: false, reason: 'owner', state: decode(select(db, owner.ctmSessionId)) };
      // Checked before ANY mutation, and only inside the transaction (a read outside
      // it could observe a different adoption state than the write below). `current` may be
      // null here (a watermark with no state row) — that is a fail-closed rejection, not a
      // "nothing to compare" pass.
      if (reservedGenerationRejected(db, owner, current)) {
        return { changed: false, reason: 'stale', revision: current ? current.revision : null, state: current };
      }
      if (!current) {
        const state = empty(owner);
        writeState(db, state);
        return { changed: true, revision: state.revision, state };
      }
      if (current.agentType !== owner.agentType || current.providerSessionId !== owner.providerSessionId) {
        if (owner.processGeneration < current.processGeneration) return { changed: false, reason: 'stale', revision: current.revision, state: current };
        if (owner.processGeneration === current.processGeneration && (current.agentType !== owner.agentType || !sameOwner(previousOwner, current) || expectedRevision !== current.revision)) return { changed: false, reason: 'owner', revision: current.revision, state: current };
        if (!Number.isSafeInteger(current.revision + 1)) return { changed: false, reason: 'invalid', revision: current.revision, state: current };
        // Exact-owner rule: a THREAD change never carries the previous thread's model
        // facts, not even at the same generation with an exact previousOwner/revision CAS — the
        // old thread's model value must not headline the new owner (the same rule adopt()
        // applies). Facts survive as db:restore evidence only when BOTH agentType and
        // providerSessionId are unchanged (the new-generation branch below). The new owner's
        // compatibility fields are cleared with it, while the OLD linked agent row keeps its
        // own history.
        const state = empty(owner, current.revision + 1);
        writeState(db, state);
        clearOwnerHeadline(db, owner);
        return { changed: true, revision: state.revision, state };
      }
      if ((previousOwner || expectedRevision != null) && (!sameOwner(previousOwner, current) || expectedRevision !== current.revision)) return { changed: false, reason: 'owner', revision: current.revision, state: current };
      if (owner.processGeneration < current.processGeneration) return { changed: false, reason: 'stale', revision: current.revision, state: current };
      if (owner.processGeneration === current.processGeneration) return { changed: false, revision: current.revision, state: current };
      if (!Number.isSafeInteger(current.revision + 1)) return { changed: false, reason: 'invalid', revision: current.revision, state: current };
      const state = empty(owner, current.revision + 1, current);
      for (const key of FACTS) {
        if (state[key]) state[key] = { ...state[key], source: 'db:restore' };
      }
      writeState(db, state);
      projectCompatibility(db, state);
      return { changed: true, revision: state.revision, state };
    }).immediate();
  }
  /*
   * Verified host adoption (never called from ordinary polling/resolution — the only
   * caller is the captured host-adoption finalization path, and this operation is
   * deliberately not exposed as an HTTP/client-controlled route). It is the ONLY path that
   * may move the stored owner DOWN to a surviving process's physical generation, and only
   * against an exact previousOwner tuple + exact revision CAS.
   *
   * Retains every known floor in the counter, advances the fence only through the replaced
   * model-state generation, and leaves last_reserved_generation untouched, so a pending
   * future reservation stays admissible while the replaced (retired) owner does not.
   */
  function adopt(owner, { previousOwner, expectedRevision } = {}) {
    if (!ownerValid(owner)) return { changed: false, reason: 'owner', state: null };
    const db = getCoreDb();
    if (!exists(db, 'coding_session_model_state')) return { changed: false, reason: 'owner', state: null };
    return db.transaction(() => {
      const current = decode(select(db, owner.ctmSessionId));
      if (!current) return { changed: false, reason: 'owner', state: null };
      if (!sameOwner(previousOwner, current) || expectedRevision !== current.revision) {
        return { changed: false, reason: 'owner', revision: current.revision, state: current };
      }
      const row = ownerRow(db, owner);
      const expectedProvider = owner.agentType === 'gemini' ? 'gemini_cli' : owner.agentType;
      if (!row || row.provider !== expectedProvider) return { changed: false, reason: 'owner', revision: current.revision, state: current };
      if (owner.processGeneration === current.processGeneration && owner.agentType === current.agentType
          && owner.providerSessionId === current.providerSessionId) {
        return { changed: false, revision: current.revision, state: current };
      }
      if (!Number.isSafeInteger(current.revision + 1)) return { changed: false, reason: 'invalid', revision: current.revision, state: current };
      // Facts survive only for the SAME provider thread (exact agentType AND
      // providerSessionId). A different thread — even the same harness — starts clean: the
      // previous owner's DeepSeek/model facts must not headline the new owner.
      const sameThread = current.agentType === owner.agentType && current.providerSessionId === owner.providerSessionId;
      const state = sameThread
        ? { ...current, ctmSessionId: owner.ctmSessionId, agentType: owner.agentType, providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration, revision: current.revision + 1 }
        : empty(owner, current.revision + 1);
      if (sameThread) for (const key of FACTS) if (state[key]) state[key] = { ...state[key], source: 'db:restore' };
      writeState(db, state);
      if (!sameThread) clearOwnerHeadline(db, owner);
      projectCompatibility(db, state);
      applyGenerationAdoption(db, exists, owner.ctmSessionId, current.processGeneration);
      return { changed: true, revision: state.revision, state };
    }).immediate();
  }
  function persist(expectedRevision, observation) {
    const db = getCoreDb();
    if (!exists(db, 'coding_session_model_state')) return { changed: false, reason: 'owner' };
    return db.transaction(() => {
      const state = decode(select(db, observation?.ctmSessionId));
      if (!state) return { changed: false, reason: 'owner' };
      if (!observation || state.ctmSessionId !== observation.ctmSessionId || state.agentType !== observation.agentType ||
          state.providerSessionId !== observation.providerSessionId || state.processGeneration !== observation.processGeneration) {
        return { changed: false, reason: 'owner', revision: state.revision, state };
      }
      const mapped = ownerRow(db, observation);
      const expectedProvider = observation.agentType === 'gemini' ? 'gemini_cli' : observation.agentType;
      if (!mapped || mapped.provider !== expectedProvider) return { changed: false, reason: 'owner', revision: state.revision, state };
      if (expectedRevision !== state.revision) return { changed: false, reason: 'stale', revision: state.revision, state };
      const reduced = reduceModelObservation(state, observation);
      if (!reduced.changed) return { changed: false, ...(reduced.rejected ? { reason: reduced.rejected } : {}), revision: state.revision, state };
      writeState(db, reduced.state);
      projectCompatibility(db, reduced.state);
      return { changed: true, revision: reduced.state.revision, state: reduced.state };
    })();
  }
  return { get, bind, persist, adopt };
}

function createCodingSessionModelCompatibilityProjector({ updateModelOnHandle, getAgentSessionColumns } = {}) {
  return (db, state) => {
    const selected = state.selection;
    const modelFact = compatibilityModelFact(state);
    const existing = db.prepare('SELECT model, model_selected, model_last_turn, model_provider FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?')
      .get(state.ctmSessionId, state.providerSessionId);
    const modelProvider = modelFact?.providerId || (modelFact?.value === existing?.model ? existing?.model_provider : '') || '';
    const provenance = {
      selected: selected?.value || existing?.model_selected || '', source: modelFact?.source || selected?.source || 'db:restore',
      observedAtMs: modelFact?.observedAtMs ?? selected?.observedAtMs ?? 0,
      lastTurn: state.lastCompletedTurn?.value || existing?.model_last_turn || '',
    };
    if (modelFact) {
      updateModelOnHandle(db, state.ctmSessionId, modelProvider, modelFact.value, state.providerSessionId, provenance);
      if (getAgentSessionColumns(db).has('model_provider')) db.prepare('UPDATE agent_sessions SET model_provider = ? WHERE ctm_session_id = ? AND agent_session_id = ?')
        .run(modelProvider, state.ctmSessionId, state.providerSessionId);
      return;
    }
    if (!selected || !['alias', 'policy'].includes(selected.selectionKind)) return;
    const cols = getAgentSessionColumns(db);
    const sets = [];
    const values = [];
    if (cols.has('model_selected')) { sets.push('model_selected = ?'); values.push(selected.value); }
    if (cols.has('model_source')) { sets.push('model_source = ?'); values.push(selected.source); }
    if (cols.has('model_observed_at')) { sets.push('model_observed_at = ?'); values.push(selected.observedAtMs); }
    if (sets.length) db.prepare(`UPDATE agent_sessions SET ${sets.join(', ')} WHERE ctm_session_id = ? AND agent_session_id = ?`)
      .run(...values, state.ctmSessionId, state.providerSessionId);
  };
}

/*
 * The `persistModelSelections` DB-owner batch body, moved verbatim out of
 * workers/db-owner-worker.js so the worker can format its four
 * model-owner dispatch cases normally instead of packing them onto one line to stay under
 * the file-size ratchet. It is the same batch semantics as before — one entry per intent,
 * model persisted through db.updateCodingSessionModel, codex titles mirrored through the
 * existing helpers.
 *
 * `deps` INJECTS the two helper modules the batch uses (lib/coding-agent-models,
 * lib/session-title-mirror) rather than requiring them here: this module is loaded by db.js
 * at boot, and those helpers must not become a transitive require of every db.js consumer
 * (load cost + a potential require cycle through the session/title stores). The worker
 * already requires both for this op, so it passes them straight through.
 */
function persistModelSelectionBatch(db, payload = {}, deps = {}) {
  const generation = Number(payload.generation) || 0;
  const intents = Array.isArray(payload.intents) ? payload.intents : [];
  if (!intents.length) return { generation, entries: [] };
  // Fail fast on a wiring mistake instead of a half-working batch (the model half would
  // persist while the codex title half silently threw).
  // `canWriteTier3Title` is gone; the injected predicate is policy.canWrite (the rank
  // pre-filter). The durable decision remains setSessionTitleNew's own rank gate.
  for (const name of ['isGenericCodingSessionLabel', 'applyProviderTitle', 'canWrite']) {
    if (typeof deps[name] !== 'function') throw new TypeError(`persistModelSelectionBatch requires deps.${name}`);
  }
  const { isGenericCodingSessionLabel } = deps;
  const { applyProviderTitle, canWrite } = deps;
  const entries = [];
  for (const intent of intents) {
    const id = String(intent?.id || '').trim();
    if (!id) continue;
    const entry = {
      id,
      generation: Number(intent.generation) || generation,
      capturedSignature: String(intent.capturedSignature || ''),
      modelPersisted: false,
      titleApplied: false,
      title: '',
      titleSynced: intent.agentType !== 'codex',
    };
    const modelId = String(intent.modelId || '').trim();
    if (modelId) {
      const provenance = {
        selected: String(intent.modelSelected || ''),
        source: String(intent.modelSource || ''),
        observedAtMs: Number(intent.modelObservedAt || 0) || 0,
        lastTurn: String(intent.modelLastTurn || ''),
      };
      const changes = db.updateCodingSessionModel(
        id,
        String(intent.modelProvider || ''),
        modelId,
        String(intent.agentSessionId || ''),
        provenance,
      );
      entry.modelPersisted = Number(changes) > 0;
      entry.modelId = modelId;
      entry.modelProvider = String(intent.modelProvider || '');
      entry.modelSelected = provenance.selected;
      entry.modelSource = provenance.source;
      entry.modelObservedAt = provenance.observedAtMs;
      entry.modelLastTurn = provenance.lastTurn;
    }
    if (intent.agentType === 'codex') {
      const existingTitle = db.getSessionTitleNew(id) || null;
      const liveLabel = String(intent.liveLabel || '').trim();
      // The thread's own name wins on EVERY observation — no one-shot `titleSynced`
      // latch, and no `shouldApplyCodexAutoTitle` precedence test that could let a CTM title block
      // the name. applyProviderTitle owns the tier rules (tier-1 re-assert, equal-name
      // no-op, tier-2 write); the label-only fallback runs only when the thread has no name.
      const agentName = String(intent.title || '').trim();
      if (agentName) {
        const outcome = applyProviderTitle({ db, sessionId: id, provider: 'codex', agentName });
        if (outcome.applied === 'agent') { entry.titleApplied = true; entry.title = agentName; entry.titleKind = 'provider'; }
      } else if (liveLabel
          && !isGenericCodingSessionLabel(liveLabel, 'codex')
          && String(existingTitle?.title || '').trim() !== liveLabel
          && canWrite({ userRenamed: existingTitle?.userRenamed, title_source: db.getDomainDb('core').prepare('SELECT title_source FROM ctm_sessions WHERE id=?').get(id)?.title_source }, 'default')) {
        db.setSessionTitleNew(id, liveLabel, false, { source: 'default' });
        entry.titleApplied = true;
        entry.title = liveLabel;
        entry.titleKind = 'live';
      }
      // The decision RAN (whatever it decided) — this receipt is the batch's completion signal
      // (cacheCompleted) and the durable applier's latch; it is no longer a one-shot name gate.
      entry.titleSynced = true;
    }
    entries.push(entry);
  }
  return { generation, entries };
}

module.exports = { createCodingSessionModelStore, createCodingSessionModelCompatibilityProjector, persistModelSelectionBatch };
