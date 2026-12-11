'use strict';

// A tool's side-effect class (read | write | process | network | external), inferred from its
// name. A leaf module with no requires so the permission gate (class-permission-gate.js) can
// use it without pulling in tool-registry.js and the tool modules it loads.
// web_fetch, web_search and check_url are not in the read list; they are `network`.

function inferSideEffect(name) {
  const toolName = String(name || '');
  if (/^(think|read_file|read_project_file|github_accounts|github_read|github_search|list_directory|search_files|search_project|ripgrep|grep|grep_files|glob|find_files|lsp_|session_search|session_load|load_skill|ctm_context|ctm_remote_access_status|ctm_session_search|lookup_person|list_mcp_tools|list_jobs|calendar_events|calendar_list|mail_messages|mail_read|mail_search|slack_search|slack_read_channel|system_info|clipboard_read|bg_output)$/.test(toolName)) {
    return 'read';
  }
  if (/^(write_file|edit_file|multi_edit|apply_patch|delete_file|move_file|remember_fact|mail_reply|slack_send_message|calendar_create|create_job|start_coding|notification|open_url|open_app|applescript|reminder_create)$/.test(toolName)) {
    return 'write';
  }
  if (/^(run_shell|shell|bash|terminal|start_static_server|stop_static_server)$/.test(toolName)) {
    return 'process';
  }
  if (/^(web_|fetch|http_|check_url|mail_|slack_|calendar_)/.test(toolName)) {
    return 'network';
  }
  if (/^(mcp_call|mcp__|skill|skill__|task)$/.test(toolName)) {
    return 'external';
  }
  return 'external';
}

module.exports = { inferSideEffect };
