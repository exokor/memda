'use strict';

const { resolveTasks, buildJudgeContexts, JUDGE_QUESTIONS, applyJudgeAnswer } = require('./task-grouping');
const TASK_TURN_LIMIT = 2000;
const TASK_PAYLOAD_BYTES = 2 * 1024 * 1024;
const RELATIONS = new Set(['starts_new_task', 'continues_current_task']);
const DERIVED = ['canonical_turn_id', 'provider_session_id', 'prompt_id', 'provider_message_digest', 'source_event_digest',
  'position_key', 'ts', 'kind', 'text', 'text_truncated', 'text_omitted', 'identity_basis', 'source_refs_json', 'content_fingerprint',
  'judge_context_fingerprint', 'rule_relation', 'rule_source', 'predecessor_turn_key'];
const COLUMNS = ['ctm_session_id', 'turn_key', ...DERIVED, 'judge_relation', 'judge_probability', 'judge_model',
  'judge_fingerprint', 'judged_at', 'judge_error', 'retry_after', 'last_judge_attempt', 'user_relation', 'active_snapshot', 'unresolved_override', 'revision'];
function failure(status, code) { return Object.assign(new Error(code), { status, code }); }
function identifier(value) { return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f]/.test(value); }
function relation(value) { return value == null || RELATIONS.has(value); }
function refs(row) {
  if (Array.isArray(row.source_refs)) return row.source_refs;
  try { return JSON.parse(row.source_refs_json || '[]'); } catch { return []; /* expected: legacy invalid source refs have no proof */ }
}
function refKey(ref) { return JSON.stringify([ref.session_id, ref.prompt_id]); }
function payloadBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { throw failure(400, 'invalid_snapshot'); /* HANDLE: cyclic/nonserializable snapshots are invalid */ }
}
function sameDerived(a, b) { return DERIVED.every((key) => a[key] === b[key]); }

function createTaskStore(db, { bumpLedgerRevision = () => {} } = {}) {
  const sessionStmt = db.prepare('SELECT * FROM usage_task_sessions WHERE ctm_session_id = ?');
  const turnsStmt = db.prepare('SELECT * FROM usage_task_turns WHERE ctm_session_id = ? AND active_snapshot=1 ORDER BY position_key,turn_key LIMIT 2000');
  const purgeStmt = db.prepare('SELECT 1 FROM usage_prompt_purges WHERE session_id = ? AND prompt_id = ?');
  const retireStmt = db.prepare(`UPDATE usage_task_turns SET active_snapshot=0,
    unresolved_override=CASE WHEN user_relation IS NOT NULL THEN 1 ELSE unresolved_override END
    WHERE ctm_session_id=@session AND active_snapshot=1 AND turn_key NOT IN (SELECT value FROM json_each(@keys))`);
  const archiveStmt = db.prepare(`SELECT turn_key,canonical_turn_id,provider_session_id,prompt_id,source_event_digest,
    user_relation,revision,source_refs_json,unresolved_override FROM usage_task_turns
    WHERE ctm_session_id=? AND active_snapshot=0 AND user_relation IS NOT NULL ORDER BY turn_key LIMIT 2001`);
  const overlayColumns = `t.ctm_session_id,t.turn_key,t.canonical_turn_id,t.source_event_digest,t.source_refs_json,t.content_fingerprint,
    t.user_relation,t.judge_relation,t.judge_probability,t.judge_model,t.judge_fingerprint,t.judged_at,t.judge_error,
    t.retry_after,t.last_judge_attempt,t.active_snapshot,t.unresolved_override,t.revision`;
  const exactPriorStmt = db.prepare(`SELECT ${overlayColumns} FROM usage_task_turns t
    WHERE t.ctm_session_id=@session AND t.turn_key IN (SELECT value FROM json_each(@keys)) LIMIT 2000`);
  const archivedCandidatesStmt = db.prepare(`SELECT ${overlayColumns} FROM usage_task_turns t JOIN (
    SELECT r.turn_key FROM json_each(@refs) j JOIN usage_task_source_refs r
      ON r.ctm_session_id=@session AND r.provider_session_id=json_extract(j.value,'$.session_id') AND r.prompt_id=json_extract(j.value,'$.prompt_id')
    UNION SELECT e.turn_key FROM json_each(@digests) j JOIN usage_task_turns e
      ON e.ctm_session_id=@session AND e.source_event_digest=j.value
    ) matched ON matched.turn_key=t.turn_key
    WHERE t.ctm_session_id=@session AND t.user_relation IS NOT NULL AND t.canonical_turn_id IS NULL LIMIT 2001`);
  const priorTextStmt = db.prepare('SELECT text,text_truncated,text_omitted FROM usage_task_turns WHERE ctm_session_id=? AND turn_key=? AND content_fingerprint=?');
  const clearRefsStmt = db.prepare('DELETE FROM usage_task_source_refs WHERE ctm_session_id=? AND turn_key=?');
  const saveRefStmt = db.prepare('INSERT OR IGNORE INTO usage_task_source_refs(ctm_session_id,turn_key,provider_session_id,prompt_id) VALUES (?,?,?,?)');
  const migrateArchiveStmt = db.prepare('UPDATE usage_task_turns SET user_relation=NULL,unresolved_override=0,active_snapshot=0,revision=revision+1 WHERE ctm_session_id=? AND turn_key=? AND user_relation IS NOT NULL');
  const saveTurn = db.prepare(`INSERT INTO usage_task_turns (${COLUMNS.join(',')}) VALUES (${COLUMNS.map((c) => '@' + c).join(',')})
    ON CONFLICT(ctm_session_id,turn_key) DO UPDATE SET ${COLUMNS.slice(2).map((c) => `${c}=excluded.${c}`).join(',')}`);
  const saveSession = db.prepare(`INSERT INTO usage_task_sessions
    (ctm_session_id,projection_revision,fingerprint,canonical_generation,ledger_revision,complete,updated_at,canonical_available,truncated,ambiguous_count,pending_count)
    VALUES (@ctm_session_id,@projection_revision,@fingerprint,@canonical_generation,@ledger_revision,@complete,@updated_at,@canonical_available,@truncated,@ambiguous_count,@pending_count)
    ON CONFLICT(ctm_session_id) DO UPDATE SET projection_revision=excluded.projection_revision,fingerprint=excluded.fingerprint,
    canonical_generation=excluded.canonical_generation,ledger_revision=excluded.ledger_revision,complete=excluded.complete,updated_at=excluded.updated_at,
    canonical_available=excluded.canonical_available,truncated=excluded.truncated,ambiguous_count=excluded.ambiguous_count,pending_count=excluded.pending_count`);
  const bumpSession = db.prepare('UPDATE usage_task_sessions SET projection_revision=projection_revision+1,updated_at=? WHERE ctm_session_id=?');
  const pendingStmt = db.prepare(`SELECT ctm_session_id,turn_key FROM usage_task_turns
    WHERE active_snapshot=1 AND kind='human' AND rule_source='own' AND user_relation IS NULL AND text IS NOT NULL AND text_omitted=0 AND unresolved_override=0
      AND judge_context_fingerprint IS NOT NULL AND (judge_fingerprint IS NOT judge_context_fingerprint OR judge_relation IS NULL)
      AND retry_after<=? ORDER BY last_judge_attempt,ctm_session_id,position_key,turn_key LIMIT ?`);
  const attempted = db.prepare('UPDATE usage_task_turns SET last_judge_attempt=? WHERE ctm_session_id=? AND turn_key=?');

  function readTaskState(ctmSessionId) {
    if (!identifier(ctmSessionId)) throw failure(400, 'invalid_session');
    const session = sessionStmt.get(ctmSessionId);
    const archived = archiveStmt.all(ctmSessionId);
    return { ...(session || { ctm_session_id: ctmSessionId, projection_revision: 0, fingerprint: null }),
      archived_overrides: archived.slice(0, TASK_TURN_LIMIT).map((turn) => ({ ...turn, source_refs: refs(turn) })),
      archived_overrides_truncated: archived.length > TASK_TURN_LIMIT,
      turns: turnsStmt.all(ctmSessionId).map((turn) => {
        const sourceRefs = refs(turn);
        const purged = sourceRefs.some((ref) => purgeStmt.get(ref.session_id, ref.prompt_id));
        return { ...turn, ...(purged ? { text: null, judge_context_fingerprint: null } : {}), source_refs: sourceRefs, text_truncated: !!turn.text_truncated };
      }) };
  }

  function normalizeTurn(turn, sessionId) {
    if (!turn || !identifier(turn.turn_key) || !identifier(turn.order_key ?? turn.position_key) || !identifier(turn.kind)
      || !identifier(turn.identity_basis) || !relation(turn.rule_relation) || !relation(turn.user_relation)
      || !relation(turn.judge_relation) || (turn.text != null && typeof turn.text !== 'string')) throw failure(400, 'invalid_turn');
    const sourceRefs = refs(turn);
    if (!Array.isArray(sourceRefs) || sourceRefs.length > 50 || sourceRefs.some((r) => !r || !identifier(r.session_id) || !identifier(r.prompt_id))) throw failure(400, 'invalid_source_refs');
    const row = Object.fromEntries(COLUMNS.map((column) => [column, null]));
    for (const key of DERIVED) row[key] = turn[key] ?? null;
    Object.assign(row, { ctm_session_id: sessionId, turn_key: turn.turn_key, position_key: turn.order_key ?? turn.position_key, source_refs_json: JSON.stringify(sourceRefs),
      text_truncated: turn.text_truncated ? 1 : 0, text_omitted: turn.text_omitted ? 1 : 0, active_snapshot: 1, retry_after: 0, last_judge_attempt: 0, unresolved_override: 0, revision: 1 });
    // Snapshot fields are derived observations, never an authority to rewrite user/judge intent.
    row.user_relation = null;
    row.judge_relation = null;
    if (sourceRefs.some((ref) => purgeStmt.get(ref.session_id, ref.prompt_id))) { row.text = null; row.text_truncated = 0; row.text_omitted = 0; row.judge_context_fingerprint = null; }
    return row;
  }

  const applyTaskSnapshot = db.transaction((snapshot) => {
    if (!snapshot || !identifier(snapshot.ctm_session_id) || !Array.isArray(snapshot.turns) || snapshot.turns.length > TASK_TURN_LIMIT
      || payloadBytes(snapshot) > TASK_PAYLOAD_BYTES) throw failure(400, 'invalid_snapshot');
    for (const token of ['canonical_generation', 'ledger_revision']) if (snapshot[token] != null && (!Number.isSafeInteger(snapshot[token]) || snapshot[token] < 0)) throw failure(400, 'invalid_snapshot_revision');
    const id = snapshot.ctm_session_id;
    const previous = sessionStmt.get(id);
    if (previous && ['canonical_generation', 'ledger_revision'].some((key) => previous[key] != null && (snapshot[key] == null || snapshot[key] < previous[key]))) throw failure(409, 'stale_snapshot');
    const current = turnsStmt.all(id);
    const next = snapshot.turns.map((turn) => normalizeTurn(turn, id));
    if (new Set(next.map((turn) => turn.turn_key)).size !== next.length) throw failure(400, 'duplicate_turn');
    const keys = JSON.stringify(next.map((turn) => turn.turn_key));
    const exactPrior = exactPriorStmt.all({ session: id, keys });
    const candidates = archivedCandidatesStmt.all({ session: id, refs: JSON.stringify(next.flatMap(refs)),
      digests: JSON.stringify(next.map((turn) => turn.source_event_digest).filter(Boolean)) });
    const candidateOverflow = candidates.length > TASK_TURN_LIMIT;
    const old = [...new Map([...candidates.slice(0, TASK_TURN_LIMIT), ...exactPrior, ...current].map((row) => [row.turn_key, row])).values()];
    const byKey = new Map(old.map((row) => [row.turn_key, row]));
    let textBudget = TASK_PAYLOAD_BYTES - payloadBytes(snapshot);
    for (const turn of next) if (turn.text_omitted && turn.content_fingerprint && !refs(turn).some((ref) => purgeStmt.get(ref.session_id, ref.prompt_id))) {
      const priorText = priorTextStmt.get(id, turn.turn_key, turn.content_fingerprint);
      if (priorText?.text != null && !priorText.text_omitted) {
        const addedBytes = Buffer.byteLength(JSON.stringify(priorText.text)) - 4;
        if (addedBytes <= textBudget) { turn.text = priorText.text; turn.text_truncated = priorText.text_truncated; turn.text_omitted = 0; textBudget -= addedBytes; }
      }
    }
    const contexts = buildJudgeContexts(next);
    for (let i = 0; i < next.length; i += 1) next[i].judge_context_fingerprint = contexts[i].complete ? contexts[i].fingerprint : null;
    const nextKeys = new Set(next.map((turn) => turn.turn_key));
    let changed = false;
    let migrated = 0;
    let unresolved = 0;
    const migratedKeys = new Set();
    const canonicalMatches = (prior) => next.filter((turn) => turn.canonical_turn_id && (refs(prior).some((ref) => refs(turn).some((candidate) => refKey(candidate) === refKey(ref)))
      || (prior.source_event_digest && prior.source_event_digest === turn.source_event_digest)));
    for (const turn of next) {
      const prior = byKey.get(turn.turn_key);
      if (prior) for (const field of ['user_relation', 'judge_relation', 'judge_probability', 'judge_model', 'judge_fingerprint', 'judged_at', 'judge_error', 'retry_after', 'last_judge_attempt']) turn[field] = prior[field];
      if (turn.canonical_turn_id) {
        const candidates = candidateOverflow ? [] : old.filter((row) => !nextKeys.has(row.turn_key) && !row.canonical_turn_id && row.user_relation
          && canonicalMatches(row).length === 1 && canonicalMatches(row)[0].turn_key === turn.turn_key);
        const relations = new Set(candidates.map((row) => row.user_relation));
        if (turn.user_relation) relations.add(turn.user_relation);
        if (relations.size === 1) {
          turn.user_relation = [...relations][0];
          for (const candidate of candidates) { migratedKeys.add(candidate.turn_key); migrated += 1; }
        } else if (relations.size > 1) unresolved += candidates.length;
      }
      const candidates = Array.isArray(snapshot.migration_candidates) ? snapshot.migration_candidates : [];
      const legacyCandidate = candidates.find((entry) => entry.turn_key === turn.turn_key && entry.canonical_turn_id === turn.canonical_turn_id && turn.canonical_turn_id);
      if (!turn.user_relation && legacyCandidate) {
        const turnIndex = next.indexOf(turn);
        const preceding = next[turnIndex - 1];
        const precedingCandidate = candidates.find((entry) => entry.turn_key === preceding?.turn_key);
        if (legacyCandidate.user_head_turn_key === turn.turn_key) turn.user_relation = 'starts_new_task';
        else if (preceding && (preceding.turn_key === legacyCandidate.user_head_turn_key || precedingCandidate?.user_head_turn_key === legacyCandidate.user_head_turn_key)
          && next.some((head) => head.turn_key === legacyCandidate.user_head_turn_key) && !['clear', 'compaction'].includes(preceding.kind)) turn.user_relation = 'continues_current_task';
        else unresolved += 1;
      }
      const legacy = (Array.isArray(snapshot.legacy_overrides) ? snapshot.legacy_overrides : []).filter((entry) => entry.canonical_turn_id === turn.canonical_turn_id && turn.canonical_turn_id && RELATIONS.has(entry.user_relation));
      if (!turn.user_relation && new Set(legacy.map((entry) => entry.user_relation)).size === 1) turn.user_relation = legacy[0].user_relation;
      if (!prior || !sameDerived(prior, turn) || prior.user_relation !== turn.user_relation || prior.unresolved_override || !prior.active_snapshot) {
        turn.revision = prior ? prior.revision + 1 : 1;
        saveTurn.run(turn);
        clearRefsStmt.run(id, turn.turn_key);
        for (const ref of refs(turn)) saveRefStmt.run(id, turn.turn_key, ref.session_id, ref.prompt_id);
        changed = true;
      }
    }
    const retired = retireStmt.run({ session: id, keys }).changes;
    if (retired) changed = true;
    for (const key of migratedKeys) migrateArchiveStmt.run(id, key);
    unresolved += archiveStmt.all(id).length;
    const metadata = { complete: snapshot.complete && !snapshot.truncated ? 1 : 0, canonical_available: snapshot.canonical_available ? 1 : 0,
      truncated: snapshot.truncated ? 1 : 0, ambiguous_count: Number(snapshot.ambiguous_count) || 0, pending_count: Number(snapshot.pending_count) || 0 };
    if (!previous || Object.entries(metadata).some(([key, value]) => previous[key] !== value)) changed = true;
    const revision = (previous?.projection_revision || 0) + (changed ? 1 : 0);
    saveSession.run({ ctm_session_id: id, projection_revision: revision, fingerprint: snapshot.fingerprint ?? null,
      canonical_generation: snapshot.canonical_generation ?? null, ledger_revision: snapshot.ledger_revision ?? null, ...metadata, updated_at: changed ? Date.now() : previous.updated_at });
    if (changed) bumpLedgerRevision();
    return { accepted: true, changed, projection_revision: revision, migrated_overrides: migrated, unresolved_overrides: unresolved, archived_lookup_truncated: candidateOverflow };
  });

  function refreshContexts(id) {
    const turns = turnsStmt.all(id).filter((turn) => !turn.unresolved_override);
    const contexts = buildJudgeContexts(turns);
    for (let i = 0; i < turns.length; i += 1) {
      const fingerprint = contexts[i].complete ? contexts[i].fingerprint : null;
      if (turns[i].judge_context_fingerprint !== fingerprint) saveTurn.run({ ...turns[i], judge_context_fingerprint: fingerprint, revision: turns[i].revision + 1 });
    }
  }

  const mutateTask = db.transaction(({ ctm_session_id: id, turn_key: key, action, grouping = 'heuristics', expected_revision } = {}) => {
    if (!identifier(id) || !identifier(key) || !['split', 'merge_prev'].includes(action) || !['heuristics', 'jev'].includes(grouping) || !Number.isSafeInteger(expected_revision)) throw failure(400, 'invalid_task_operation');
    const state = readTaskState(id);
    if (!state.turns.some((turn) => turn.turn_key === key)) throw failure(404, 'unknown_turn');
    if (state.projection_revision !== expected_revision) throw failure(409, 'stale_revision');
    const resolved = resolveTasks(state.turns.filter((turn) => !turn.unresolved_override), { grouping });
    const index = resolved.findIndex((turn) => turn.turn_key === key);
    const target = resolved[index];
    if (!target || target.task_head_key == null) throw failure(409, 'hard_divider');
    const members = resolved.filter((turn) => turn.task_head_key === target.task_head_key);
    const headIndex = resolved.findIndex((turn) => turn.turn_key === target.task_head_key);
    if (action === 'merge_prev' && (headIndex <= 0 || resolved[headIndex - 1].task_head_key == null)) throw failure(409, headIndex <= 0 ? 'first_task' : 'hard_divider');
    const affected = action === 'split' ? members.filter((turn) => resolved.indexOf(turn) >= index) : members;
    let changed = false;
    for (const turn of affected) {
      const nextRelation = action === 'split' && turn.turn_key === key ? 'starts_new_task' : 'continues_current_task';
      if (turn.user_relation !== nextRelation) { saveTurn.run({ ...turn, source_refs_json: JSON.stringify(refs(turn)), text_truncated: turn.text_truncated ? 1 : 0, user_relation: nextRelation, revision: turn.revision + 1 }); changed = true; }
    }
    if (changed) { refreshContexts(id); bumpSession.run(Date.now(), id); bumpLedgerRevision(); }
    return { changed, ...readTaskState(id) };
  });

  const pendingTaskJudgments = db.transaction(({ limit = 25 } = {}) => {
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw failure(400, 'invalid_limit');
    const now = Date.now();
    const pending = pendingStmt.all(now, limit);
    const collections = new Map();
    return pending.map((candidate) => {
      if (!collections.has(candidate.ctm_session_id)) {
        const turns = readTaskState(candidate.ctm_session_id).turns.filter((turn) => !turn.unresolved_override);
        collections.set(candidate.ctm_session_id, { turns, contexts: buildJudgeContexts(turns) });
      }
      const { turns, contexts } = collections.get(candidate.ctm_session_id);
      const index = turns.findIndex((turn) => turn.turn_key === candidate.turn_key);
      const turn = turns[index];
      const context = contexts[index];
      if (!context?.complete || !context.fingerprint) return null;
      if (turn.judge_context_fingerprint !== context.fingerprint) saveTurn.run({ ...turn, text_truncated: turn.text_truncated ? 1 : 0, judge_context_fingerprint: context.fingerprint });
      attempted.run(now, candidate.ctm_session_id, candidate.turn_key);
      return { ctm_session_id: candidate.ctm_session_id, turn_key: turn.turn_key, fingerprint: context.fingerprint,
        state: context.state, questions: JUDGE_QUESTIONS };
    }).filter(Boolean);
  });

  const applyTaskJudgment = db.transaction(({ ctm_session_id: id, turn_key: key, fingerprint, relation: label, probability, model, observed_at, error_code } = {}) => {
    if (!identifier(id) || !identifier(key) || !identifier(fingerprint) || (error_code != null && !identifier(error_code))) throw failure(400, 'invalid_judgment');
    const turn = turnsStmt.all(id).find((row) => row.turn_key === key);
    if (!turn) throw failure(404, 'unknown_turn');
    const currentTurns = readTaskState(id).turns.filter((row) => !row.unresolved_override);
    const currentIndex = currentTurns.findIndex((row) => row.turn_key === key);
    const contexts = buildJudgeContexts(currentTurns);
    const currentFingerprint = contexts[currentIndex]?.complete ? contexts[currentIndex].fingerprint : null;
    if (currentIndex < 0 || currentFingerprint !== fingerprint) throw failure(409, 'stale_judgment');
    if (error_code) {
      saveTurn.run({ ...turn, judge_error: error_code.slice(0, 100), retry_after: Date.now() + 60000, last_judge_attempt: Date.now() });
      return { accepted: false, pending: true, error_code };
    }
    const answer = applyJudgeAnswer({ choice: label, probabilities: { starts_new_task: probability, continues_current_task: 1 - probability } });
    if (!answer.valid || !identifier(model) || !Number.isFinite(observed_at)) throw failure(400, 'invalid_judgment');
    const changed = turn.judge_fingerprint !== fingerprint || turn.judge_relation !== answer.judge_label || turn.judge_probability !== probability || turn.judge_model !== model;
    if (changed) {
      saveTurn.run({ ...turn, judge_relation: answer.judge_label, judge_probability: probability, judge_model: model,
        judge_fingerprint: fingerprint, judged_at: observed_at, judge_error: null, retry_after: 0, revision: turn.revision + 1 });
      bumpSession.run(Date.now(), id); bumpLedgerRevision();
    }
    return { accepted: true, changed, projection_revision: sessionStmt.get(id).projection_revision };
  });
  return { applyTaskSnapshot, readTaskState, mutateTask, pendingTaskJudgments, applyTaskJudgment };
}

module.exports = { createTaskStore, TASK_TURN_LIMIT, TASK_PAYLOAD_BYTES };
