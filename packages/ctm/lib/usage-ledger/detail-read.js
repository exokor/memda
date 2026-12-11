'use strict';

const { createHash } = require('node:crypto');
const { promptTextFields } = require('./claude-parse');
const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
const failure = (status, code) => Object.assign(new Error(code), { status, code });
function boundedDetail(row, identityBasis, purged = false, redactionUnresolved = false) {
  const text = purged || redactionUnresolved || row.text == null ? null : promptTextFields(row.text);
  const detail = { text: text?.text ?? null, text_truncated: Boolean(text?.text_truncated || row.text_truncated || Number(row.text_chars) > 65536),
    kind: row.kind ?? null, identity_basis: identityBasis, purged, text_available: text != null, redaction_unresolved: redactionUnresolved };
  // JSON escaping can cost six bytes per control character. The text cap alone does not
  // establish the operation's 256 KiB transport bound.
  if (detail.text != null && Buffer.byteLength(JSON.stringify(detail)) > 240 * 1024) {
    const points = [...detail.text];
    let low = 0; let high = points.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      detail.text = points.slice(0, mid).join('');
      if (Buffer.byteLength(JSON.stringify(detail)) <= 240 * 1024) low = mid; else high = mid - 1;
    }
    detail.text = points.slice(0, low).join(''); detail.text_truncated = true;
  }
  return detail;
}

function readPromptDetail(coreDb, ledgerDb, ctmSessionId, scope, { providerSessionId, promptId, turnKey } = {}) {
  const ids = (scope.provider_sessions || []).map((s) => s.session_id);
  const promptCols = columns(ledgerDb, 'usage_prompts');
  const purgeAvailable = columns(ledgerDb, 'usage_prompt_purges').has('prompt_id');
  const isPurged = (session, prompt) => purgeAvailable && Boolean(ledgerDb.prepare('SELECT 1 FROM usage_prompt_purges WHERE session_id=? AND prompt_id=?').get(session, prompt));
  if (providerSessionId != null || promptId != null) {
    if (!providerSessionId || !promptId || turnKey) throw failure(400, 'INVALID_PROMPT_QUERY');
    if (!ids.includes(providerSessionId)) throw failure(404, 'PROMPT_NOT_FOUND');
    if (!promptCols.has('text')) throw failure(404, 'PROMPT_NOT_FOUND');
    const row = ledgerDb.prepare(`SELECT substr(text,1,65537) AS text,length(text) AS text_chars,kind,text_truncated
      FROM usage_prompts WHERE session_id=? AND prompt_id=?`).get(providerSessionId, promptId);
    if (!row) {
      if (isPurged(providerSessionId, promptId)) return boundedDetail({ text: null, kind: null }, 'source', true);
      throw failure(404, 'PROMPT_NOT_FOUND');
    }
    return boundedDetail(row, 'source', isPurged(providerSessionId, promptId));
  }
  if (typeof turnKey !== 'string') throw failure(400, 'INVALID_PROMPT_QUERY');
  if (turnKey.startsWith('source:')) {
    let refs = [];
    if (columns(ledgerDb, 'usage_task_turns').has('source_refs_json')) {
      const stored = ledgerDb.prepare('SELECT substr(source_refs_json,1,16384) AS refs FROM usage_task_turns WHERE ctm_session_id=? AND turn_key=?').get(ctmSessionId, turnKey);
      try { refs = JSON.parse(stored?.refs || '[]'); } catch { throw failure(404, 'PROMPT_NOT_FOUND'); }
    }
    if (!Array.isArray(refs)) throw failure(404, 'PROMPT_NOT_FOUND');
    if (refs.length === 0 && promptCols.has('prompt_id')) {
      // A pending snapshot need not be persisted before its qualified fallback can expand.
      // This bounded key-only read verifies the exact hash; timestamps only choose the page.
      refs = ledgerDb.prepare(`SELECT session_id,prompt_id FROM usage_prompts
        WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY ts DESC,prompt_id DESC LIMIT 2000`).all(JSON.stringify(ids))
        .filter((ref) => `source:${createHash('sha256').update(JSON.stringify([ref.session_id, ref.prompt_id])).digest('hex')}` === turnKey);
    }
    if (refs.length !== 1) throw failure(404, 'PROMPT_NOT_FOUND');
    return readPromptDetail(coreDb, ledgerDb, ctmSessionId, scope, { providerSessionId: refs[0].session_id, promptId: refs[0].prompt_id });
  }
  if (!turnKey.startsWith('canonical:')) throw failure(404, 'PROMPT_NOT_FOUND');
  if (!['conversation_turn_index_v2', 'conversation_text_items_v2', 'conversation_item_placement_v2'].every((t) => columns(coreDb, t).size)) throw failure(404, 'PROMPT_NOT_FOUND');
  const row = coreDb.prepare(`SELECT substr(i.text,1,65537) AS text,length(i.text) AS text_chars,t.kind,
      i.provider_message_digest,i.source_event_digest
    FROM conversation_turn_index_v2 t
    LEFT JOIN conversation_text_items_v2 i ON i.session_id=t.session_id AND i.stable_key=t.prompt_stable_key AND i.turn_id=t.turn_id
    LEFT JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
    WHERE t.session_id=? AND t.turn_id=? AND (
      (t.kind='human' AND i.kind='user_prompt' AND i.provenance='human' AND p.visible=1)
      OR (t.kind IN ('clear','compaction') AND EXISTS (
        SELECT 1 FROM conversation_text_items_v2 d JOIN conversation_item_placement_v2 v ON v.session_id=d.session_id AND v.stable_key=d.stable_key
        WHERE d.session_id=t.session_id AND d.turn_id=t.turn_id AND v.visible=1)))`).get(ctmSessionId, turnKey.slice('canonical:'.length));
  if (!row) throw failure(404, 'PROMPT_NOT_FOUND');
  const redactions = readCanonicalRedactions(ledgerDb, ctmSessionId, scope, [{ turn_key: turnKey,
    provider_message_digest: row.provider_message_digest, source_event_digest: row.source_event_digest }]);
  const redaction = redactions.get(turnKey);
  return boundedDetail(row, 'canonical', redaction?.purged === true, redaction?.redaction_unresolved === true);
}
// One bounded set read for the whole canonical page; reused by detail reads. Tombstones survive
// source reset, so identity/redaction checks never depend on replay having rebuilt usage_prompts.
function readCanonicalRedactions(db, ctmSessionId, scope, turns) {
  const result = new Map();
  const purgeCols = columns(db, 'usage_prompt_purges');
  if (!purgeCols.has('prompt_id') || turns.length === 0) return result;
  const ids = (scope.provider_sessions || []).filter((entry) => entry.role === 'self').map((entry) => entry.session_id);
  const params = { ids: JSON.stringify(ids) };
  const selected = turns.filter((turn) => String(turn.turn_key).startsWith('canonical:'));
  const key = (session, prompt) => JSON.stringify([session,prompt]);
  const index = new Map();
  for (const turn of selected) for (const [type,value] of [['provider',turn.provider_message_digest],['event',turn.source_event_digest]]) {
    if (!value) continue;
    const tag = `${type}:${value}`;
    if (!index.has(tag)) index.set(tag,new Set());
    index.get(tag).add(turn.turn_key);
  }
  const identityColumns = ['provider_message_digest','source_event_digest','provider_message_digests_json','aliases_json','provider_message_aliases_json'];
  const select = identityColumns.map((name) => purgeCols.has(name) ? name : `NULL AS ${name}`).join(',');
  const tombstones = db.prepare(`SELECT session_id,prompt_id,${select} FROM usage_prompt_purges
    WHERE session_id IN (SELECT value FROM json_each(@ids)) ORDER BY session_id,prompt_id LIMIT 4001`).all(params);
  if (tombstones.length === 0) return result;
  const tombstoneKeys = new Set(tombstones.map((row) => key(row.session_id,row.prompt_id)));
  const proof = new Map(tombstones.map((row) => [key(row.session_id,row.prompt_id),{provider:new Set(),event:new Set(),turns:new Set()}]));
  let unresolved = tombstones.length > 4000;
  const add = (target,type,value) => { if (typeof value === 'string' && value) target[type].add(value); };
  for (const row of tombstones.slice(0,4000)) {
    const target = proof.get(key(row.session_id,row.prompt_id));
    add(target,'provider',row.provider_message_digest);add(target,'event',row.source_event_digest);
    for (const field of identityColumns.slice(2)) if (row[field]) {
      let aliases;
      try { aliases=JSON.parse(row[field]); } catch { unresolved=true;continue; }
      if (!Array.isArray(aliases) || aliases.length>8000) {unresolved=true;continue;}
      for (const alias of aliases) add(target,'provider',typeof alias==='string'?alias:alias?.provider_message_digest);
    }
  }
  const promptCols=columns(db,'usage_prompts');
  if(promptCols.has('prompt_id')) {
    const pselect=['provider_message_digest','source_event_digest'].map((name)=>promptCols.has(name)?`p.${name}`:`NULL AS ${name}`).join(',');
    const rows=db.prepare(`SELECT p.session_id,p.prompt_id,${pselect} FROM usage_prompts p
      WHERE p.session_id IN (SELECT value FROM json_each(@ids)) AND EXISTS(SELECT 1 FROM usage_prompt_purges z WHERE z.session_id=p.session_id AND z.prompt_id=p.prompt_id)
      ORDER BY p.session_id,p.prompt_id LIMIT 4001`).all(params);
    if(rows.length>4000)unresolved=true;
    for(const row of rows.slice(0,4000)) {
      const target=proof.get(key(row.session_id,row.prompt_id));if(!target)continue;
      add(target,'provider',row.provider_message_digest);add(target,'event',row.source_event_digest);
    }
  }
  for (const aliasTable of ['usage_prompt_aliases','usage_prompt_purge_aliases']) if(columns(db,aliasTable).has('provider_message_digest')) {
    const aliases=db.prepare(`SELECT DISTINCT a.session_id,a.prompt_id,a.provider_message_digest FROM ${aliasTable} a
      WHERE a.session_id IN (SELECT value FROM json_each(@ids)) AND EXISTS(SELECT 1 FROM usage_prompt_purges z WHERE z.session_id=a.session_id AND z.prompt_id=a.prompt_id)
      ORDER BY a.session_id,a.prompt_id,a.provider_message_digest LIMIT 8001`).all(params);
    if(aliases.length>8000)unresolved=true;
    for(const row of aliases.slice(0,8000)){const target=proof.get(key(row.session_id,row.prompt_id));if(target)add(target,'provider',row.provider_message_digest);}
  }
  if(columns(db,'usage_prompt_purge_events').has('source_event_digest')) {
    const events=db.prepare(`SELECT session_id,prompt_id,source_event_digest FROM usage_prompt_purge_events
      WHERE session_id IN (SELECT value FROM json_each(@ids)) ORDER BY session_id,prompt_id,source_event_digest LIMIT 8001`).all(params);
    if(events.length>8000)unresolved=true;
    for(const row of events.slice(0,8000)){const target=proof.get(key(row.session_id,row.prompt_id));if(target)add(target,'event',row.source_event_digest);}
  }
  if(columns(db,'usage_task_turns').has('source_refs_json')) {
    const rows=db.prepare(`SELECT turn_key,substr(source_refs_json,1,262144) AS refs FROM usage_task_turns
      WHERE ctm_session_id=@ctm AND turn_key IN(SELECT value FROM json_each(@keys)) LIMIT 2001`).all({ctm:ctmSessionId,keys:JSON.stringify(selected.map((turn)=>turn.turn_key))});
    if(rows.length>2000)unresolved=true;
    for(const row of rows.slice(0,2000)){
      let refs;try{refs=JSON.parse(row.refs||'[]');}catch{unresolved=true;continue;}
      if(!Array.isArray(refs)){unresolved=true;continue;}
      for(const ref of refs){const sourceKey=key(ref.session_id,ref.prompt_id);if(tombstoneKeys.has(sourceKey))proof.get(sourceKey).turns.add(row.turn_key);}
    }
  }
  for(const value of proof.values()){
    if(value.provider.size===0&&value.event.size===0&&value.turns.size===0){unresolved=true;continue;}
    const targets=new Set(value.turns);
    const proven=new Set(value.turns);
    for(const type of ['provider','event'])for(const identity of value[type]) {
      const matches=index.get(`${type}:${identity}`)||new Set();
      for(const target of matches)targets.add(target);
      if(matches.size===1)proven.add([...matches][0]);
    }
    for(const target of targets) {
      const exact=proven.has(target);
      const prior=result.get(target);
      if(!prior?.purged)result.set(target,{purged:exact,redaction_unresolved:!exact});
    }
  }
  if(unresolved)for(const turn of selected)if(!result.has(turn.turn_key))result.set(turn.turn_key,{purged:false,redaction_unresolved:true});
  return result;
}

module.exports = { readPromptDetail, readCanonicalRedactions };
