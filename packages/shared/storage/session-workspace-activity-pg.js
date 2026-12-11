'use strict';

const { bindWorkspaceActivitySource, cloneState, reduceWorkspaceActivity,
  revalidateWorkspaceSelection } = require('./session-workspace-activity');

const SEED = `INSERT INTO ctm.session_workspace_activity (session_id, session_epoch, state_json, updated_at)
  VALUES ($1, 0, '{}', to_char(now(), 'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT (session_id) DO NOTHING`;
const LOCK = 'SELECT state_json FROM ctm.session_workspace_activity WHERE session_id = $1 FOR UPDATE';
const UPSERT = `INSERT INTO ctm.session_workspace_activity (session_id, session_epoch, state_json, updated_at)
  VALUES ($1, $2, $3, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
  ON CONFLICT (session_id) DO UPDATE SET session_epoch = EXCLUDED.session_epoch,
    state_json = EXCLUDED.state_json, updated_at = EXCLUDED.updated_at`;

function parseRow(row) {
  if (!row) return null;
  try { return JSON.parse(row.state_json); } catch (error) { error.code = 'SESSION_WORKSPACE_ACTIVITY_CORRUPT'; throw error; }
}

// Every mutation runs as one transaction: SELECT ... FOR UPDATE, pure reducer validation,
// parameterized UPSERT. No filesystem or Git work happens while the row lock is held, and the
// reducer decides acceptance so SQLite and PostgreSQL return identical results. The lifecycle
// row is NEVER created here: `beginSessionWorkspaceEpoch` is the only writer that seeds it, so an
// unseeded session stays unseeded (`epoch_not_started`) exactly as the SQLite owner reports it.
function transactional(pool, input, apply) {
  const clientPromise = pool.connect();
  return clientPromise.then(async (client) => {
    try {
      await client.query('BEGIN');
      const existing = await client.query(LOCK, [input?.sessionId]);
      const result = apply(parseRow(existing.rows[0]));
      if (result?.accepted && result.state) {
        await client.query(UPSERT, [result.state.sessionId, result.state.sessionEpoch, JSON.stringify(result.state)]);
      }
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
}

// Transactions and row locks preserve the same activity contract as SQLite.
module.exports = {
  async getSessionWorkspace(pool, [sessionId]) {
    const { rows } = await pool.query(
      'SELECT workspace_id FROM ctm.workspace_sessions WHERE session_id = $1',
      [sessionId]);
    return rows.length ? rows[0].workspace_id : null; // workspace_id string or null
  },
  async beginSessionWorkspaceEpoch(pool, [sessionId]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(SEED, [sessionId]);
      const existing = await client.query(LOCK, [sessionId]);
      const prior = parseRow(existing.rows[0]);
      const epoch = Number(prior?.sessionEpoch || 0) + 1;
      // The CTM session epoch fences in-flight callbacks, not provider source history.
      // Durable cursors, recent event IDs and source-generation bindings survive the bump. The
      // cold seed is the literal `{}` above and legacy rows are v1, so both are normalized to
      // the complete v2 shape exactly as the SQLite owner does.
      const state = { ...cloneState(prior, sessionId, epoch), sessionId, sessionEpoch: epoch };
      await client.query(UPSERT, [sessionId, epoch, JSON.stringify(state)]);
      await client.query('COMMIT'); return state;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  },
  async applySessionWorkspaceActivity(pool, [event]) {
    return transactional(pool, event, (prior) => (prior
      ? reduceWorkspaceActivity(prior, event)
      : { state: null, accepted: false, reason: 'epoch_not_started', selectionChanged: false }));
  },
  // Owner CAS: revalidate a persisted legacy/current selection against an independently
  // verified workspace before the runtime installs a snapshot from it.
  async revalidateSessionWorkspaceSelection(pool, [input]) {
    return transactional(pool, input, (prior) => revalidateWorkspaceSelection(prior, input));
  },
  // Owner-authorized provider source generation binding.
  async bindSessionWorkspaceActivitySource(pool, [input], options = {}) {
    return transactional(pool, input, (prior) => bindWorkspaceActivitySource(prior, input, options));
  },
  async readSessionWorkspaceTracking(pool, [sessionId]) {
    const { rows } = await pool.query('SELECT state_json FROM ctm.session_workspace_activity WHERE session_id = $1', [sessionId]);
    return parseRow(rows[0]);
  },
};
