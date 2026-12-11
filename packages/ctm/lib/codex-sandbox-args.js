'use strict';

// Opt-in Codex autonomy/containment: when CTM spawns a Codex session and the operator
// has turned this on (CTM_CODEX_SANDBOX=1), inject Codex's NATIVE sandbox + approval
// policy so Codex auto-runs safe commands inside its own OS sandbox (Seatbelt/landlock)
// and prompts far less — keeping the Codex TUI, no UI rebuild. This does NOT route the
// remaining approvals through CTM's classifier (that needs driven mode); it reduces
// their number and contains execution.
//
// Defaults: `--sandbox workspace-write` (writes limited to the workspace, network OFF)
// + `--ask-for-approval on-request` (model escalates only when it needs to). Both are
// top-level Codex options, so they are PREPENDED before any subcommand (resume/exec).
//
// Never overrides an explicit operator choice: if the args already carry a sandbox /
// approval / bypass / full-auto flag, we leave them untouched.

// Flags that mean "the user already chose a sandbox/approval posture" — don't touch.
const _SANDBOX_FLAGS = new Set(['-s', '--sandbox']);
const _APPROVAL_FLAGS = new Set(['-a', '--ask-for-approval']);
const _BYPASS_FLAGS = new Set(['--dangerously-bypass-approvals-and-sandbox', '--full-auto', '--yolo']);

function _hasOwnPolicy(args) {
  const a = Array.isArray(args) ? args : [];
  for (const tok of a) {
    const t = String(tok);
    if (_SANDBOX_FLAGS.has(t) || _APPROVAL_FLAGS.has(t) || _BYPASS_FLAGS.has(t)) return true;
    // `-c sandbox_mode=…` / `-c approval_policy=…` config overrides also count.
    if (/^(sandbox_mode|approval_policy|sandbox_permissions)=/.test(t)) return true;
  }
  return false;
}

// Returns { args, injected, reason }. Prepends the sandbox + approval flags when
// enabled and the operator hasn't already set a policy.
function injectCodexSandboxArgs(args, {
  enabled = false,
  sandboxMode = 'workspace-write',
  approvalPolicy = 'on-request',
} = {}) {
  const original = Array.isArray(args) ? args.slice() : [];
  if (!enabled) return { args: original, injected: false, reason: 'disabled' };
  if (_hasOwnPolicy(original)) return { args: original, injected: false, reason: 'operator-set-policy' };
  const prefix = ['--sandbox', sandboxMode, '--ask-for-approval', approvalPolicy];
  return { args: [...prefix, ...original], injected: true, reason: 'injected' };
}

module.exports = { injectCodexSandboxArgs, _hasOwnPolicy };
