# Cursor CLI hook probe

What was run: interactive `cursor-agent` 2026.09.28-64d2043, on 2026-09-29, inside a PTY (node-pty), cwd = a scratch directory holding a PROJECT level `.cursor/hooks.json` that registered a probe command for all 14 documented events (no `failClosed`, timeout 5). The probe logged the event name, the stdin JSON key list, id fields and environment presence, printed `{}` and exited 0. `CTM_SESSION_ID=probe-1 CTM_PORT=1` were set on the CLI process. One launch without a prompt, then two prompts (`Run: ls`, `Run: curl -sI https://example.com | head -3`). `events.json` is the ordered record (both prompt runs).

Verdict:
- Fired in the interactive CLI: sessionStart (when the composer opens, before any prompt), beforeSubmitPrompt (turn start), afterAgentThought, preToolUse, beforeShellExecution, afterShellExecution, postToolUse, stop (turn end), afterAgentResponse (right after stop), sessionEnd (on exit). Never fired: beforeMCPExecution, afterMCPExecution, beforeReadFile, afterFileEdit (the prompts did not use those tools, so this is "not exercised", not "absent"). One stop fired twice at Ctrl+C exit of run 2.
- CTM_SESSION_ID and CTM_PORT were inherited by the hook process. CURSOR_PROJECT_DIR is set; CURSOR_TRANSCRIPT_PATH is not (transcript_path is in the stdin JSON).
- Printing `{}` from every hook, including preToolUse and beforeShellExecution, did NOT remove Cursor's own approval prompt: for the non-allowlisted `curl` Cursor still showed "Run this command? ... Run (once) (y)" and waited. A sandbox-allowed `ls` ran with no prompt (so no prompt, with or without hooks).
- Every event's stdin carries conversation_id, session_id, generation_id, workspace_roots, hook_event_name, transcript_path.
- Caveat: a new-workspace trust prompt appears first; the probe accepted it for the scratch directory only.
