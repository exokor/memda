'use strict';
function memdaWorkspaceActivity(sessionId, runtimeTurnId, event) {
  const lane = event?.type === 'lane_event' ? (event.data || {}) : {};
  const payload = lane.data || event?.detail || event?.data || {};
  const name = lane.name || event?.type;
  const phase = name === 'tool.finished' || name === 'tool_finished' ? 'finished'
    : name === 'tool.failed' || name === 'tool_failed' ? 'failed' : '';
  const workspace = payload.workspace;
  const path = workspace?.filePath || workspace?.cwd;
  const toolCallId = payload.toolCallId || payload.tool_call_id;
  if (!phase || !sessionId || !runtimeTurnId || !toolCallId || !path || !workspace?.cwd) return null;
  return { eventId:`memda:${runtimeTurnId}:${toolCallId}:${phase}`, actorId:payload.actorId || sessionId, actorRole:payload.actorRole || 'foreground', sourceId:`memda:${runtimeTurnId}`, sourceEpoch:runtimeTurnId, sourceSeq:null, path, pathKind:workspace.filePath ? 'file' : 'directory', evidenceKind:'memda-tool-execution', orderingKind:'completion-observed', observedAt:event.timestamp || payload.timestamp, phase:'execution-completed' };
}
module.exports = { memdaWorkspaceActivity };
