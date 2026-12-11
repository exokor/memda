'use strict';

// delegate_pref_mirror + session_subagent_pick_launch (migration v48).
// Memda's delegate-pref GET is the authority, but a 1500 ms
// read that FAILS (stall / ECONNREFUSED / non-2xx) must not cost a freshly launched lead its pick
// for the life of the process. So CTM keeps a local mirror of the two STORED rungs and folds it on a
// failed read. The vendor rung is never mirrored: "no rows" is still "no pick".
//
// The injected getters select the core-domain handle and the table-exists probe (the
// session-lead-route-store pattern); every method degrades to null / 0 / an empty result when the
// tables are absent, so a not-yet-migrated database is inert rather than fatal.
//
// v50: the launch row also
// carries the effort the spawn actually applied. The token grammar is the SHARED launch-effort
// validator (lib/launch-model-override.js, one literal definition) -- the same bound CTM already
// enforces before putting an effort on a CLI/role-file launch, and far under MAX_FIELD_LENGTH.
const { isValidEffort } = require('../launch-model-override');

const MAX_FIELD_LENGTH = 200;
// The MIRROR table admits
// 'dsh' — migration v60 widened its agent CHECK to ('claude','codex','opencode','dsh') so a dsh lead's
// `default:dsh` rung can be held here like default:claude/default:codex, and lib/acp/dsh-default-pick.js
// reads it as the first stored rung.
//
// The LAUNCH table was deliberately NOT widened with it (v60-delegate-pref-mirror-dsh.js:25-34: no
// writer can reach a dsh launch row), so the two sets stay apart on purpose. One shared set would let
// setLaunch() admit 'dsh' past its JS guard and fail LATER, as a raw SQLITE_CONSTRAINT_CHECK out of
// sqlite — exactly the "clean TypeError turned into a constraint error" v60 warns about. A dsh launch
// row stays refused HERE, by the same typed error it has always been.
const MIRROR_AGENTS = new Set(['claude', 'codex', 'opencode', 'dsh']);
const LAUNCH_AGENTS = new Set(['claude', 'codex', 'opencode']);
const LANES = new Set(['native', 'routed', 'inherit']);
const LAUNCH_KINDS = new Set(['none', 'native', 'inherit', 'routed', 'unservable']);
const MIRROR_TABLE = 'delegate_pref_mirror';
const LAUNCH_TABLE = 'session_subagent_pick_launch';

function _str(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _ownerError(code, message) {
  return Object.assign(new Error(message), { code });
}

// effort: null = UNKNOWN (written before v50, or a launch whose native-role path applies none);
// '' = a KNOWN "no role effort override" (the Codex role file carries no model_reasoning_effort
// line -- which is NOT a guarantee that the child runs at the model default: Codex role config
// preserves any previously resolved effort, and an implicit child may inherit or request the CLI
// default); else the bounded identifier CTM actually wrote into the role file. A non-string, an
// over-long value or a malformed token is refused here rather than stored, so a read can never
// report a malformed effort as applied truth.
function _normalizeEffort(effort) {
  if (effort === null || effort === undefined) return null;
  if (typeof effort === 'string' && effort.length <= MAX_FIELD_LENGTH && (effort === '' || isValidEffort(effort))) return effort;
  throw new TypeError("effort must be null, '' or a bounded effort identifier");
}

// v58: the launch row also
// records what the spawn DID about Codex native sub-agents. Exactly two known states plus unknown:
//   null       = unknown (no fact recorded, i.e. every pre-v58 row)
//   ''         = this launch did NOT deny native sub-agents
//   'disabled' = this launch carried CODEX_NATIVE_SUBAGENT_DENY_ARGS
// A non-string or any other token is refused here rather than stored, so a read can never report a
// malformed value as the deny fact.
function _normalizeNativeSubagents(value) {
  if (value === null || value === undefined) return null;
  if (value === '' || value === 'disabled') return value;
  throw new TypeError("nativeSubagents must be null, '' or 'disabled'");
}

function createDelegatePrefMirrorStore({ getCoreDb, tableExists, flushWal = () => {}, now = () => new Date().toISOString() } = {}) {
  if (typeof getCoreDb !== 'function' || typeof tableExists !== 'function') throw new TypeError('getCoreDb and tableExists are required');

  // ---- delegate_pref_mirror: the two stored ladder rungs -------------------

  function upsertFromLadder(agent, ctmSessionId, ladder) {
    if (!tableExists(MIRROR_TABLE)) return { upserted: 0, deleted: 0 };
    const rungs = Array.isArray(ladder) ? ladder : [];
    const sessionId = _str(ctmSessionId);
    const validAgent = MIRROR_AGENTS.has(agent);
    const db = getCoreDb();
    const upsertStmt = db.prepare(
      `INSERT INTO delegate_pref_mirror
         (scope_key, agent, lane, model, route_id, identity_id, display, effort, updated_at, mirrored_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET agent = excluded.agent, lane = excluded.lane,
         model = excluded.model, route_id = excluded.route_id, identity_id = excluded.identity_id,
         display = excluded.display, effort = excluded.effort, updated_at = excluded.updated_at,
         mirrored_at = excluded.mirrored_at`
    );
    const deleteStmt = db.prepare('DELETE FROM delegate_pref_mirror WHERE scope_key = ?');
    const mirroredAt = now();
    let upserted = 0;
    let deleted = 0;
    // One transaction per call: a read's whole ladder lands or none of it does.
    const run = db.transaction(() => {
      for (const rung of rungs) {
        if (!rung || typeof rung !== 'object') continue;
        let scopeKey = null;
        if (rung.rung === 'session') {
          // A session rung is only meaningful with a real session id.
          if (!sessionId) continue;
          scopeKey = 'session:' + sessionId;
        } else if (rung.rung === 'default') {
          scopeKey = validAgent ? 'default:' + agent : null;
        } else {
          continue; // the vendor rung (and anything unknown) is never mirrored
        }
        if (!scopeKey) continue;
        const value = rung.value;
        if (value === null || value === undefined) {
          // A cleared pick is forgotten by the next good read. Count only rows that were
          // actually there -- `deleted` is "rows removed by this call", not "null rungs seen".
          const changes = deleteStmt.run(scopeKey).changes || 0;
          if (changes) deleted += changes;
          continue;
        }
        if (typeof value !== 'object' || !validAgent || !LANES.has(value.lane)) continue;
        const model = _str(value.model);
        const routeId = _str(value.route_id);
        const identityId = _str(value.identity_id);
        const display = _str(value.display);
        const effort = _str(value.effort);
        // A rung whose value fails validation is skipped, never thrown.
        if ([model, routeId, identityId, display, effort].some((f) => f.length > MAX_FIELD_LENGTH)) continue;
        const updatedAt = value.updated_at === null || value.updated_at === undefined ? null : _str(value.updated_at);
        upsertStmt.run(scopeKey, agent, value.lane, model, routeId, identityId, display, effort, updatedAt, mirroredAt);
        upserted += 1;
      }
    });
    run();
    if (upserted || deleted) flushWal();
    return { upserted, deleted };
  }

  function fold({ ctmSessionId, agent } = {}) {
    if (!tableExists(MIRROR_TABLE)) return null;
    const sessionId = _str(ctmSessionId);
    const select = getCoreDb().prepare(
      'SELECT lane, model, route_id, identity_id, display, effort, mirrored_at FROM delegate_pref_mirror WHERE scope_key = ?'
    );
    // Session row wins, else the per-agent default: the two-rung fold, reimplemented in
    // twelve lines and pinned equal to Memda's foldDelegateLadder.
    let source = 'session';
    let row = sessionId ? select.get('session:' + sessionId) : null;
    if (!row) {
      source = 'default';
      row = MIRROR_AGENTS.has(agent) ? select.get('default:' + agent) : null;
    }
    if (!row) return null;
    return {
      effective: {
        lane: row.lane,
        model: row.model,
        route_id: row.route_id,
        identity_id: row.identity_id,
        display: row.display,
        effort: row.effort,
        source,
      },
      mirrored_at: row.mirrored_at,
    };
  }

  function deleteSession(ctmSessionId) {
    const sessionId = _str(ctmSessionId);
    if (!sessionId || !tableExists(MIRROR_TABLE)) return 0;
    // Only the session scope row: the per-agent defaults survive a session.
    const changes = getCoreDb().prepare('DELETE FROM delegate_pref_mirror WHERE scope_key = ?').run('session:' + sessionId).changes || 0;
    if (changes) flushWal();
    return changes;
  }

  // ---- session_subagent_pick_launch: durable launch truth ------------

  function toLaunchRow(row) {
    if (!row) return null;
    return {
      ctm_session_id: row.ctm_session_id, agent: row.agent, kind: row.kind, model: row.model,
      source: row.source, origin: row.origin, reason: row.reason, route_id: row.route_id,
      launched_at: row.launched_at,
      process_generation: row.process_generation == null ? null : row.process_generation,
      harness: row.harness || null,
      provider_thread_id: row.provider_thread_id == null ? null : row.provider_thread_id,
      // Absent (pre-v50) is NULL = unknown; a stored '' is the separate "known NO role effort
      // override" state. Read verbatim -- the projection decides what a kind/agent may claim.
      effort: row.effort == null ? null : row.effort,
      // v58: what this launch DID about Codex native sub-agents. Absent (pre-v58) is NULL =
      // unknown; read verbatim, so a malformed stored value never becomes a claim.
      native_subagents: row.native_subagents == null ? null : row.native_subagents,
    };
  }

  function getLaunch(ctmSessionId) {
    const sessionId = _str(ctmSessionId);
    if (!sessionId || !tableExists(LAUNCH_TABLE)) return null;
    return toLaunchRow(getCoreDb().prepare(
      'SELECT ctm_session_id, agent, kind, model, source, origin, reason, route_id, launched_at, process_generation, harness, provider_thread_id, effort, native_subagents FROM session_subagent_pick_launch WHERE ctm_session_id = ?'
    ).get(sessionId));
  }

  function setLaunch({ ctmSessionId, agent, kind, model = '', source = '', origin = '', reason = '', routeId = '',
    processGeneration, harness, providerThreadId, launchedAt, effort = null, nativeSubagents = null } = {}) {
    const sessionId = _str(ctmSessionId).trim();
    if (!sessionId) throw new TypeError('ctmSessionId is required');
    if (!LAUNCH_AGENTS.has(agent)) throw new TypeError("agent must be 'claude', 'codex' or 'opencode'");
    if (!LAUNCH_KINDS.has(kind)) throw new TypeError('kind must be none, native, inherit, routed or unservable');
    const effortValue = _normalizeEffort(effort);
    const nativeSubagentsValue = _normalizeNativeSubagents(nativeSubagents);
    // Only Codex has its own harness label. An 'opencode' lead owns its launch row under the same
    // non-Codex label Claude uses: CTM's owner tuple (generation/harness/thread, see
    // subagent-pick-table._launchOwnerContext and deleteOwnedLaunch) has exactly two values, and an
    // OpenCode lead has no lead-route token to conflict with either. Per-launch model projection for
    // OpenCode is env-only (OPENCODE_CONFIG_CONTENT), so there is no third harness to add here.
    const expectedHarness = agent === 'codex' ? 'codex-cli' : 'claude-code';
    if (!Number.isSafeInteger(processGeneration) || processGeneration < 1) {
      throw new TypeError('processGeneration must be a positive integer');
    }
    if (harness !== expectedHarness) throw new TypeError(`harness must be ${expectedHarness} for ${agent}`);
    if (providerThreadId !== null && providerThreadId !== undefined
        && (typeof providerThreadId !== 'string' || !providerThreadId || providerThreadId.length > 256)) {
      throw new TypeError('providerThreadId must be a bounded nonempty thread reference or null');
    }
    const threadId = providerThreadId == null ? null : providerThreadId;
    const fields = { model: _str(model), source: _str(source), origin: _str(origin), reason: _str(reason), routeId: _str(routeId) };
    for (const [label, value] of Object.entries(fields)) {
      if (value.length > MAX_FIELD_LENGTH) throw new TypeError(`${label} must be at most ${MAX_FIELD_LENGTH} characters`);
    }
    const launched = launchedAt === null || launchedAt === undefined ? now() : _str(launchedAt);
    if (launched.length > MAX_FIELD_LENGTH) throw new TypeError(`launchedAt must be at most ${MAX_FIELD_LENGTH} characters`);
    if (!tableExists(LAUNCH_TABLE)) return null;
    const db = getCoreDb();
    const run = db.transaction(() => {
      const current = db.prepare(
        'SELECT process_generation, harness, provider_thread_id FROM session_subagent_pick_launch WHERE ctm_session_id = ?'
      ).get(sessionId);
      if (current && current.process_generation != null) {
        if (current.process_generation > processGeneration) {
          throw _ownerError('DELEGATE_LAUNCH_STALE_GENERATION', 'a newer subagent launch already owns this session');
        }
        if (current.process_generation === processGeneration
            && (current.harness !== harness || (current.provider_thread_id ?? null) !== threadId)) {
          throw _ownerError('DELEGATE_LAUNCH_OWNER_CONFLICT', 'same-generation subagent launch ownership differs');
        }
      }
      db.prepare(
        `INSERT INTO session_subagent_pick_launch
           (ctm_session_id, agent, kind, model, source, origin, reason, route_id, launched_at,
            process_generation, harness, provider_thread_id, effort, native_subagents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ctm_session_id) DO UPDATE SET agent = excluded.agent, kind = excluded.kind,
           model = excluded.model, source = excluded.source, origin = excluded.origin,
           reason = excluded.reason, route_id = excluded.route_id, launched_at = excluded.launched_at,
           process_generation = excluded.process_generation, harness = excluded.harness,
           provider_thread_id = excluded.provider_thread_id, effort = excluded.effort,
           native_subagents = excluded.native_subagents`
      ).run(sessionId, agent, kind, fields.model, fields.source, fields.origin, fields.reason,
        fields.routeId, launched, processGeneration, harness, threadId, effortValue, nativeSubagentsValue);
      return getLaunch(sessionId);
    });
    const result = run();
    flushWal();
    return result;
  }

  function deleteOwnedLaunch({ ctmSessionId, processGeneration, harness, providerThreadId, deleteSessionMirror = false } = {}) {
    const sessionId = _str(ctmSessionId).trim();
    if (!sessionId) throw new TypeError('ctmSessionId is required');
    if (!Number.isSafeInteger(processGeneration) || processGeneration < 1) throw new TypeError('processGeneration must be a positive integer');
    if (!['claude-code', 'codex-cli'].includes(harness)) throw new TypeError('harness must be claude-code or codex-cli');
    if (providerThreadId !== null && providerThreadId !== undefined
        && (typeof providerThreadId !== 'string' || !providerThreadId || providerThreadId.length > 256)) {
      throw new TypeError('providerThreadId must be a bounded nonempty thread reference or null');
    }
    if (typeof deleteSessionMirror !== 'boolean') throw new TypeError('deleteSessionMirror must be boolean');
    if (!tableExists(LAUNCH_TABLE)) return { deleted: 0, mirrorDeleted: 0, reason: 'launch_table_missing' };
    const threadId = providerThreadId == null ? null : providerThreadId;
    const db = getCoreDb();
    const run = db.transaction(() => {
      const result = db.prepare(`DELETE FROM session_subagent_pick_launch
        WHERE ctm_session_id = ? AND process_generation = ? AND harness = ? AND provider_thread_id IS ?`)
        .run(sessionId, processGeneration, harness, threadId);
      if (!result.changes) return { deleted: 0, mirrorDeleted: 0, reason: 'owner_mismatch' };
      let mirrorDeleted = 0;
      if (deleteSessionMirror && tableExists(MIRROR_TABLE)) {
        mirrorDeleted = db.prepare('DELETE FROM delegate_pref_mirror WHERE scope_key = ?')
          .run('session:' + sessionId).changes || 0;
      }
      return { deleted: result.changes, mirrorDeleted };
    });
    const outcome = run();
    if (outcome.deleted || outcome.mirrorDeleted) flushWal();
    return outcome;
  }

  function deleteLaunch(ctmSessionId) {
    const sessionId = _str(ctmSessionId);
    if (!sessionId || !tableExists(LAUNCH_TABLE)) return 0;
    const changes = getCoreDb().prepare('DELETE FROM session_subagent_pick_launch WHERE ctm_session_id = ?').run(sessionId).changes || 0;
    if (changes) flushWal();
    return changes;
  }

  return { upsertFromLadder, fold, deleteSession, getLaunch, setLaunch, deleteOwnedLaunch, deleteLaunch };
}

module.exports = { createDelegatePrefMirrorStore };
