'use strict';

// The inbound applier
// for a name the CODING AGENT wrote into its own transcript — Claude's `ai-title` / `custom-title`
// records, captured during ingest (lib/transcript-store.js claudeMessagesFromEntry).
//
// Pure SQL on the caller's better-sqlite3 handle. This module is loaded on the ingest path
// (transcript-store → the db-owner worker, the read pool and the main thread), so it must never
// require lib/db.js — the domain router owns the handles and passes one in.
//
// Contract:
//   * Tier 1 (`user_renamed=1`) is never rewritten. A drifted agent name only asks for ONE
//     re-assert outward (`reassert: true`; the caller runs mirrorSessionTitle({force:true})).
//     `ai-title` alone is never drift — Claude keeps writing ai-titles under a custom title.
//   * `custom-title` equal to `title_mirror_value` is CTM's own echo of what it pushed into the
//     agent, not the agent's name, so the `ai-title` wins instead.
//   * A tier-2 write touches ctm_sessions only. The caller (server.js _runTranscriptDeltaPipeline)
//     moves `startup_tasks.label` through db.updateStartupTaskLabel, which also enqueues the
//     multi-machine sync outbox row this db.js-free module cannot reach.

const { normalizeSessionTitle } = require('./session-title-signals');
const { isUuidLike } = require('./session-title-mirror');
const { titleRank, titleRankSql } = require('./session-title/policy');

// These two states mean "a push was attempted and did not land" — a row already sitting at
// that outcome for the CURRENT title is not re-driven from inbound (exit and relink keep retrying).
const MIRROR_RETRY_STATES = new Set(['failed', 'unsupported']);

/**
 * @param {import('better-sqlite3').Database} coreDb handle carrying ctm_sessions + startup_tasks
 *   (the caller's CORE domain handle — `options.coreDb || db` at the ingest choke point).
 * @param {{ ctmSessionId: string, provider?: string, customTitle?: string, aiTitle?: string }} o
 *   `provider` is accepted for call-site symmetry; the provider gate (titleSpec.readsAiTitle) is
 *   the caller's, because the reason string and the SQL are provider-independent.
 * @returns {{ applied: 'agent'|'none', reason: string, title?: string, reassert: boolean }}
 */
function applyAgentTitleSignals(coreDb, { ctmSessionId, customTitle = '', aiTitle = '' } = {}) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return { applied: 'none', reason: 'no_session', reassert: false };
  const row = coreDb.prepare(
    'SELECT title, user_renamed, title_source, title_mirror_state, title_mirror_value FROM ctm_sessions WHERE id = ?',
  ).get(id);
  if (!row) return { applied: 'none', reason: 'no_row', reassert: false };

  const title = normalizeSessionTitle(row.title);
  const custom = normalizeSessionTitle(customTitle);
  const ai = normalizeSessionTitle(aiTitle);
  const mirrorValue = normalizeSessionTitle(row.title_mirror_value);
  const mirrorState = String(row.title_mirror_state || '');

  if (titleRank(row) >= 40) {
    // A rank>=40 row (user 50 or program 40) is NEVER rewritten by a provider name — the
    // agent has at most drifted from it, and CTM re-asserts its own name outward instead. Checked
    // before the drift vocabulary below — nothing was pushed yet, so the agent cannot have drifted
    // FROM anything, and naming the real condition is what a diagnosis should report.
    if (mirrorState === '') return { applied: 'none', reason: 'tier1_unmirrored', reassert: true };
    if (custom && custom !== title) {
      if (MIRROR_RETRY_STATES.has(mirrorState) && mirrorValue === title) {
        return { applied: 'none', reason: 'tier1_drift', reassert: false };
      }
      // Drift is recorded either way: a later batch carrying the CTM name back converges
      // (`mirrorSessionTitle` persists state='mirrored') and the next observation is quiet.
      coreDb.prepare('UPDATE ctm_sessions SET title_mirror_state = ? WHERE id = ?').run('drifted', id);
      return { applied: 'none', reason: 'tier1_drift', reassert: true };
    }
    return { applied: 'none', reason: 'tier1', reassert: false };
  }

  // The agent's name wins, unless the custom-title is CTM's own echo of title_mirror_value.
  const name = (custom && custom !== mirrorValue) ? custom : ai;
  if (!name) return { applied: 'none', reason: 'unchanged', reassert: false };
  // A provider name that is just the provider's opaque session id names nothing.
  if (isUuidLike(name)) return { applied: 'none', reason: 'uuid_like', reassert: false };
  if (name === title) return { applied: 'none', reason: 'unchanged', reassert: false };

  const reason = name === custom ? 'provider_custom_title' : 'provider_ai_title';
  const updatedAt = new Date().toISOString();
  // The rank guard lives in the WHERE (rank 30 >= stored), so a concurrent user/program
  // rename is never overwritten and a provider name never lands over a rank>=40 title.
  const changes = coreDb.prepare(`
    UPDATE ctm_sessions
       SET title = ?, title_source = 'provider_title', title_status = 'imported',
           title_status_reason = ?, title_updated_at = ?, updated_at = datetime('now')
     WHERE id = ? AND 30 >= ${titleRankSql('ctm_sessions')}
  `).run(name, reason, updatedAt, id).changes;
  if (!changes) return { applied: 'none', reason: 'tier1', reassert: false };
  return { applied: 'agent', title: name, reason, reassert: false };
}

module.exports = { applyAgentTitleSignals };
