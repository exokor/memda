'use strict';

function workspaceIdentityFromCompact(compact) {
  if (!compact || typeof compact !== 'object') return null;

  const seen = new Set();
  const agents = [];
  const workspaces = Array.isArray(compact.agentWorkspaces) ? compact.agentWorkspaces : [];
  for (const workspace of workspaces) {
    const projectPath = String(workspace?.projectPath || '').trim();
    const gitBranch = String(workspace?.gitBranch || '').trim();
    const key = `${projectPath}\0${gitBranch}`;
    if (!projectPath || seen.has(key)) continue;
    seen.add(key);
    const isPrimary = projectPath === String(compact.primaryProjectPath || '').trim();
    agents.push({
      agent_session_id: isPrimary ? String(compact.primaryAgentSessionId || '') : '',
      project_path: projectPath,
      provider: isPrimary ? String(compact.primaryProvider || '') : '',
      git_branch: gitBranch,
    });
  }

  const primaryProjectPath = String(compact.primaryProjectPath || '').trim();
  if (primaryProjectPath && !agents.some((agent) => agent.project_path === primaryProjectPath)) {
    agents.unshift({
      agent_session_id: String(compact.primaryAgentSessionId || ''),
      project_path: primaryProjectPath,
      provider: String(compact.primaryProvider || ''),
      git_branch: '',
    });
  }

  return {
    ctm: {
      id: String(compact.ctmSessionId || ''),
      cwd: String(compact.ctmCwd || ''),
      project_path: String(compact.ctmProjectPath || ''),
      provider: String(compact.ctmProvider || ''),
    },
    agents,
  };
}

module.exports = { workspaceIdentityFromCompact };
