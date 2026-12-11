'use strict';

function _limit(value, fallback = 50, max = 500) {
  const n = Number(value);
  return Math.max(1, Math.min(max, Number.isFinite(n) ? Math.trunc(n) : fallback));
}

function _promptUsage(db, promptId) {
  return db.prepare(
    `SELECT COUNT(*) as use_count, AVG(effectiveness_score) as avg_score,
            MAX(used_at) as last_used
       FROM prompt_usage WHERE prompt_id = ?`,
  ).get(promptId);
}

function _queueTimestampMs(value) {
  if (value == null) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const raw = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function _savedQueue(row) {
  if (!row) return null;
  let items = [];
  try { items = JSON.parse(row.items || '[]'); } catch {}
  return {
    sessionId: row.ctm_session_id,
    mode: row.mode,
    status: row.status,
    currentIndex: row.current_index,
    items,
    idleTimeoutMs: row.idle_timeout_ms,
    createdAt: _queueTimestampMs(row.created_at),
    updatedAt: _queueTimestampMs(row.updated_at),
  };
}

function _sanitizeFtsQuery(query) {
  const words = String(query || '').trim().split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}_-]/gu, ''))
    .filter(Boolean);
  return words.map((word) => `"${word}"`).join(' ');
}

function _resourceResult(build) {
  try {
    return { data: build() };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EINVAL') {
      return { error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}

function queryRequestControl(db, action, input = {}) {
  const id = Number(input.id);
  switch (String(action || '')) {
    case 'desktopForks':
      return {
        rows: db.prepare(
          `SELECT forked_from_desktop_uuid AS desktopUuid,
                  agent_session_id AS forkSessionId,
                  jsonl_path AS jsonlPath,
                  project_path AS projectPath
             FROM agent_sessions
            WHERE forked_from_desktop_uuid != ''`,
        ).all(),
      };
    case 'prompt':
      return {
        prompt: db.prepare(
          `SELECT p.*,
                  (SELECT COUNT(*) FROM prompts c WHERE c.parent_id = p.id) AS child_count
             FROM prompts p WHERE p.id = ?`,
        ).get(id) || null,
      };
    case 'promptBundle': {
      const prompt = db.prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM prompts c WHERE c.parent_id = p.id) AS child_count
           FROM prompts p WHERE p.id = ?`,
      ).get(id) || null;
      if (!prompt) return { prompt: null };
      prompt.images = db.prepare(
        'SELECT * FROM images WHERE prompt_id = ? ORDER BY created_at',
      ).all(id);
      prompt.usage = _promptUsage(db, id);
      prompt.children = db.prepare(
        'SELECT * FROM prompts WHERE parent_id = ? ORDER BY sort_order ASC, updated_at DESC',
      ).all(id);
      return { prompt };
    }
    case 'promptVersions':
      return {
        rows: db.prepare(
          'SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC',
        ).all(id),
      };
    case 'promptUsage':
      return { usage: _promptUsage(db, id) };
    case 'promptUsageSessions':
      return {
        rows: db.prepare(
          `SELECT session_id, used_at, result
             FROM prompt_usage
            WHERE prompt_id = ?
            ORDER BY used_at DESC LIMIT 50`,
        ).all(id),
      };
    case 'sessionPrompts':
      return {
        rows: db.prepare(
          `SELECT pu.prompt_id, pu.used_at, pu.result, p.title
             FROM prompt_usage pu
             LEFT JOIN prompts p ON p.id = pu.prompt_id
            WHERE pu.session_id = ?
            ORDER BY pu.used_at DESC`,
        ).all(String(input.sessionId || '')),
      };
    case 'promptChildren':
      return {
        rows: db.prepare(
          'SELECT * FROM prompts WHERE parent_id = ? ORDER BY sort_order ASC, updated_at DESC',
        ).all(id),
      };
    case 'promptsByIds': {
      const ids = [...new Set((Array.isArray(input.ids) ? input.ids : [])
        .map(Number).filter(Number.isInteger))].slice(0, 100);
      if (ids.length === 0) return { rows: [] };
      const placeholders = ids.map(() => '?').join(',');
      return { rows: db.prepare(`SELECT * FROM prompts WHERE id IN (${placeholders})`).all(...ids) };
    }
    case 'folders':
      return { rows: db.prepare('SELECT * FROM folders ORDER BY sort_order, name').all() };
    case 'promptCatalog':
      return {
        rows: db.prepare(
          'SELECT * FROM prompts ORDER BY pinned DESC, starred DESC, sort_order ASC, updated_at DESC LIMIT 2000',
        ).all(),
      };
    case 'image':
      return { image: db.prepare('SELECT * FROM images WHERE id = ?').get(id) || null };
    case 'imagePathsByFilename': {
      const filename = String(input.filename || '').slice(0, 512);
      return {
        rows: db.prepare(
          `SELECT file_path FROM images
            WHERE filename = ? OR file_path LIKE ? OR file_path LIKE ?
            LIMIT 5`,
        ).all(filename, `%/${filename}`, `%\\${filename}`),
      };
    }
    case 'terminalDraftImageByAttachment': {
      const attachmentId = String(input.attachmentId || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attachmentId)) {
        return { draft: null };
      }
      return {
        draft: db.prepare(
          `SELECT d.attachment_id, d.revision, d.current_filename, d.current_image_id,
                  i.file_path AS image_file_path, d.working_path
             FROM terminal_draft_images d
             LEFT JOIN images i ON i.id = d.current_image_id
            WHERE d.attachment_id = ?
            LIMIT 1`,
        ).get(attachmentId) || null,
      };
    }
    case 'chains':
      return { rows: db.prepare('SELECT * FROM chains ORDER BY updated_at DESC').all() };
    case 'chain': {
      const chain = db.prepare('SELECT * FROM chains WHERE id = ?').get(id) || null;
      if (!chain) return { chain: null };
      chain.nodes = db.prepare(
        'SELECT * FROM chain_nodes WHERE chain_id = ? ORDER BY sort_order',
      ).all(id);
      chain.edges = db.prepare('SELECT * FROM chain_edges WHERE chain_id = ?').all(id);
      return { chain };
    }
    case 'permissionLog': {
      let sql = 'SELECT * FROM permission_log WHERE 1=1';
      const params = [];
      if (input.sessionId) { sql += ' AND session_id = ?'; params.push(String(input.sessionId)); }
      if (input.toolName) { sql += ' AND tool_name = ?'; params.push(String(input.toolName)); }
      sql += ' ORDER BY timestamp DESC LIMIT ?';
      params.push(_limit(input.limit, 100, 500));
      return { rows: db.prepare(sql).all(...params) };
    }
    case 'templates':
      return { rows: db.prepare('SELECT * FROM templates ORDER BY category, name').all() };
    case 'template':
      return { template: db.prepare('SELECT * FROM templates WHERE id = ?').get(id) || null };
    case 'autoApprovals':
      return { rows: db.prepare('SELECT * FROM auto_approvals ORDER BY category, label').all() };
    case 'approvalDashboard':
      return {
        rules: db.prepare(
          'SELECT * FROM approval_rules ORDER BY times_matched DESC, label',
        ).all(),
        decisions: db.prepare(
          'SELECT * FROM approval_decisions ORDER BY created_at DESC LIMIT 20',
        ).all(),
        pending: db.prepare(
          "SELECT * FROM approval_decisions WHERE decision = 'escalated' ORDER BY created_at DESC",
        ).all(),
      };
    case 'approvalDecisions': {
      let sql = 'SELECT * FROM approval_decisions WHERE 1=1';
      const params = [];
      if (input.sessionId) { sql += ' AND session_id = ?'; params.push(String(input.sessionId)); }
      sql += ' ORDER BY created_at DESC LIMIT ?';
      params.push(_limit(input.limit, 50, 500));
      return { rows: db.prepare(sql).all(...params) };
    }
    case 'pendingEscalations': {
      let sql = "SELECT * FROM approval_decisions WHERE decision = 'escalated'";
      const params = [];
      if (input.sessionId) { sql += ' AND session_id = ?'; params.push(String(input.sessionId)); }
      if (input.memdaOnly === true) sql += " AND memda_request_id != ''";
      sql += ' ORDER BY created_at DESC LIMIT 500';
      return { rows: db.prepare(sql).all(...params) };
    }
    case 'patterns':
      return {
        rows: db.prepare(
          'SELECT * FROM prompt_patterns ORDER BY frequency DESC LIMIT 50',
        ).all(),
      };
    case 'queueSaved':
      return {
        queue: _savedQueue(db.prepare(
          'SELECT * FROM prompt_queues WHERE ctm_session_id = ?',
        ).get(String(input.sessionId || ''))),
      };
    case 'paletteData':
      return {
        pinned: db.prepare(
          'SELECT id, title, content FROM prompts WHERE pinned = 1 ORDER BY updated_at DESC LIMIT 10',
        ).all(),
        recent: db.prepare(
          `SELECT message_text, session_id, executed_at
             FROM prompt_executions
            WHERE role = 'user' AND length(message_text) > 10
            ORDER BY executed_at DESC LIMIT 50`,
        ).all(),
        patterns: db.prepare(
          'SELECT normalized_text, frequency, example_text FROM prompt_patterns ORDER BY frequency DESC LIMIT 15',
        ).all(),
        library: db.prepare(
          "SELECT id, title, content FROM prompts WHERE lifecycle_status != 'archived' ORDER BY updated_at DESC LIMIT 20",
        ).all(),
      };
    case 'promptFtsSearch': {
      const query = String(input.query || '').slice(0, 1000);
      const limit = _limit(input.limit, 20, 100);
      const ftsQuery = _sanitizeFtsQuery(query);
      if (ftsQuery) {
        try {
          return {
            rows: db.prepare(
              `SELECT p.*, rank
                 FROM prompts_fts fts
                 JOIN prompts p ON p.id = fts.rowid
                WHERE prompts_fts MATCH ?
                ORDER BY rank LIMIT ?`,
            ).all(ftsQuery, limit),
          };
        } catch {}
      }
      const like = `%${query}%`;
      return {
        rows: db.prepare(
          'SELECT * FROM prompts WHERE title LIKE ? OR content LIKE ? LIMIT ?',
        ).all(like, like, limit),
      };
    }
    case 'sessionTrajectory':
      return {
        rows: db.prepare(
          `SELECT message_text, role, message_index, executed_at
             FROM prompt_executions
            WHERE session_id = ? AND message_index > ? AND role = 'user'
            ORDER BY message_index ASC LIMIT 5`,
        ).all(String(input.sessionId || ''), Math.max(0, Number(input.afterIndex) || 0)),
      };
    case 'patternSuggestions':
      return {
        patterns: db.prepare(
          `SELECT id, normalized_text, example_text, frequency, last_used_at
             FROM prompt_patterns WHERE frequency >= 3
            ORDER BY frequency DESC LIMIT 50`,
        ).all(),
        prompts: db.prepare('SELECT title, content FROM prompts').all(),
      };
    case 'resourceContext': {
      const resourceLinks = require('./resource-links');
      return _resourceResult(() => resourceLinks.queryResourceContext(db, input));
    }
    case 'resourceViews': {
      const resourceLinks = require('./resource-links');
      return _resourceResult(() => resourceLinks.queryResourceViews(db, input));
    }
    default: {
      const error = new Error(`Unknown request control read: ${String(action || '')}`);
      error.code = 'CTM_REQUEST_CONTROL_READ_UNKNOWN';
      throw error;
    }
  }
}

module.exports = { queryRequestControl };
