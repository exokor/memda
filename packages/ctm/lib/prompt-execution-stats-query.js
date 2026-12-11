'use strict';

function queryPromptExecutionStats(d) {
  const totalSessions = d.prepare(
    'SELECT COUNT(DISTINCT session_id) AS count FROM prompt_executions',
  ).get().count;
  const totalPairs = d.prepare(`
    SELECT COUNT(*) AS count FROM prompt_executions u
    JOIN prompt_executions a
      ON a.session_id = u.session_id AND a.message_index = u.message_index + 1
    WHERE u.role = 'user' AND a.role = 'assistant'
      AND length(u.message_text) >= 20 AND length(a.message_text) >= 20
  `).get().count;
  const multiTurnSessions = d.prepare(`
    SELECT COUNT(*) AS count FROM (
      SELECT session_id FROM prompt_executions WHERE role = 'user'
      GROUP BY session_id HAVING COUNT(*) >= 2
    )
  `).get().count;
  return { totalSessions, totalPairs, multiTurnSessions };
}

module.exports = { queryPromptExecutionStats };
