'use strict';

// OpenAI Codex CLI approval prompt provider.
// Detection signals based on codex-rs/tui/src/bottom_pane/approval_overlay.rs.

const { extractMcpServerTool } = require('./codex-mcp-extract');
// The dedicated MCP provider owns the "Allow the … MCP server to run tool …?" form
// (footer-independent since Codex 0.142.x). We delegate to it so this generic Codex
// fallback recognizes that shape too — without duplicating its parser and risking the
// two drifting apart. No cycle: codex-mcp only requires codex-mcp-extract.
const codexMcp = require('./codex-mcp');

const QUESTION_RE = /Would you like to (run the following command|make the following edits|grant these permissions)|Do you want to approve network access|.+ needs your approval\./;
const ANCHOR_RE = /Press enter to confirm or esc to cancel/;
const YES_RE = /^\s*[❯›> ]?\s*1\.\s*Yes\b/i;
const OPTION_RE = /^\s*[›❯> ]?\s*(\d+)\.\s*(Yes|No)\b/i;
const REASON_RE = /^Reason:\s*(.*)$/i;
const APPROVE_ALL_RE = /don't ask again|for this session|for these files|allow this host|for this conversation|grant these permissions for this session|always allow/i;
const SHORTCUT_RE = /\(([a-z])\)\s*$/i;
// Codex's durable-deny option ("No, and block this host in the future").
// Positive match ONLY on deny-ish wording — this must never be confused with
// the allow-durable options above (APPROVE_ALL_RE only ever matches "Yes"
// lines, which this loop never scans).
const DENY_DURABLE_RE = /\bblock this host\b/i;
// The sub-agent-thread widget's durable option reads "Yes, and
// don't ask again for commands that start with `…` (p)" — a per-command-prefix
// persist, not the legacy "…in the future (p)" wording. Both must yield
// persistentShortcut so declaredOptions() (lib/approval-admission.js) surfaces
// the 'future' scope; the `.` (not a literal apostrophe) tolerates both the
// straight and curly apostrophe codex renders depending on terminal/locale.
const PERSISTENT_DURABLE_RE = /in the future|don.t ask again for commands that start with/i;
// Codex sub-agent-thread approvals prepend two metadata lines right
// after the question ("Thread: Agent (…)" / "Environment: local"). These are
// header metadata, never part of the command/diff block — for a `$`-less
// widget (edits/permissions/network/MCP) they would otherwise become the
// leading "command" lines and corrupt actionDigest/promptId (lib/approval-
// admission.js) and rule matching.
const THREAD_METADATA_RE = /^(Thread|Environment):\s(.*)$/;

function extractShortcut(line, fallback = null) {
  const match = String(line || '').match(SHORTCUT_RE);
  return match ? match[1].toLowerCase() : fallback;
}

module.exports = {
  id: 'codex',
  name: 'OpenAI Codex',
  // Structure-anchored approval evidence (lib/approval-preflight-
  // evidence.js) scopes the fingerprint to [question .. last option] using
  // THESE SAME regexes, never the footer text — which varies by widget
  // (threaded sub-agent approvals append "or o to open thread").
  questionRe: QUESTION_RE,
  optionRe: OPTION_RE,

  detect(text) {
    // Footer-independent MCP approval ("Allow the … MCP server to run tool …?").
    // codex-mcp runs first in the registry, but the remote-approval fallback loop can
    // call this provider's parse() directly — recognize the shape so it never regresses
    // to "unrecognized".
    if (codexMcp.detect(text)) return true;

    const allLines = text.split('\n');
    const nonEmpty = allLines.filter(l => l.trim());
    if (nonEmpty.length < 3) return false;

    // Anchor: "Press enter to confirm or esc to cancel" in last 5 non-empty lines
    const tail = nonEmpty.slice(-5);
    const hasAnchor = tail.some(l => ANCHOR_RE.test(l));
    if (!hasAnchor) return false;

    // Must have either a Yes option or a question
    const hasYes = nonEmpty.some(l => YES_RE.test(l));
    const hasQuestion = nonEmpty.some(l => QUESTION_RE.test(l));

    return hasYes || hasQuestion;
  },

  // parse(text) is tolerant of "viewport-overflow" Codex prompts. A typical
  // Codex approval has [question] / [reason] / [command block] / [option list] /
  // [anchor] stacked top-to-bottom, but a multi-line command (heredoc, diff, etc.)
  // can push the question + reason + command above the captured window. When
  // that happens we still parse the option list + anchor and emit a partial
  // context (toolName='Bash command', empty command/warning) so the upstream
  // approver can decide based on its general rules. Returning null here would
  // silently drop the prompt — which is exactly the bug this guards against.
  parse(text) {
    // MCP approval form ("Allow the … MCP server to run tool …?") — delegate to the
    // dedicated provider so {server, tool} extraction and option shortcuts stay in one
    // place. Its providerId ('codex-mcp') flows through so the right keystroke is used.
    if (codexMcp.detect(text)) {
      const mcpCtx = codexMcp.parse(text);
      if (mcpCtx) return mcpCtx;
    }

    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

    // questionIdx may stay -1 for tall prompts whose question scrolled out.
    let questionIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (QUESTION_RE.test(lines[i])) { questionIdx = i; break; }
    }

    // Locate the Yes option. When the question is visible we anchor the
    // search to it; otherwise we scan the whole captured text — for very
    // tall prompts (e.g. node heredoc) the question may have aged out of
    // scrollback while the option list is still on screen.
    let firstYesIdx = -1;
    const yesStart = questionIdx >= 0 ? questionIdx + 1 : 0;
    const yesEnd = questionIdx >= 0
      ? Math.min(questionIdx + 80, lines.length)
      : lines.length;
    for (let i = yesStart; i < yesEnd; i++) {
      if (YES_RE.test(lines[i])) { firstYesIdx = i; break; }
      if (questionIdx >= 0 && ANCHOR_RE.test(lines[i])) break;
    }
    if (firstYesIdx < 0) return null;

    // When the question scrolled off, require the anchor as a second
    // signal so we don't accidentally fire on stale or partial widgets.
    if (questionIdx < 0 && !lines.some(l => ANCHOR_RE.test(l))) return null;

    // Default toolName when scrolled off. Codex shell-exec ("Would you like
    // to run the following command?") is the dominant approval path, so this
    // is the safest guess for caller rule-matching. A wrong default still
    // produces a parsed context (better than null), letting blocklists and
    // safety heuristics inspect whatever header text survived in fullContext.
    let toolName = questionIdx < 0 ? 'Bash command' : 'Unknown';
    if (questionIdx >= 0) {
      const q = lines[questionIdx];
      if (/run the following command/.test(q)) toolName = 'Bash command';
      else if (/make the following edits/.test(q)) toolName = 'Edit';
      else if (/grant these permissions/.test(q)) toolName = 'Permissions';
      else if (/approve network access/.test(q)) toolName = 'Network';
      else if (/needs your approval\./.test(q)) toolName = 'MCP';
    }

    // Codex renders the header as:
    //   [question]
    //   Reason: ...
    //   $ command / diff / permission summary
    // so reason must be extracted from the post-question header block, not only
    // from lines above the question.
    let warning = '';
    let threadLabel = null;
    let environment = null;
    const headerLines = [];
    for (let i = questionIdx + 1; i < firstYesIdx; i++) {
      const line = lines[i];
      if (ANCHOR_RE.test(line)) break;
      const metaMatch = line.match(THREAD_METADATA_RE);
      if (metaMatch) {
        if (metaMatch[1] === 'Thread') threadLabel = metaMatch[2];
        else environment = metaMatch[2];
        continue;
      }
      if (!warning && REASON_RE.test(line)) {
        warning = line;
        continue;
      }
      headerLines.push(line);
    }

    // Backward-compat fallback for earlier synthetic fixtures that placed
    // Reason above the question.
    if (!warning) {
      for (let i = questionIdx - 1; i >= Math.max(0, questionIdx - 5); i--) {
        if (REASON_RE.test(lines[i])) {
          warning = lines[i];
          break;
        }
      }
    }

    // Prefer the real post-question header block. If it is unexpectedly empty,
    // fall back to command lines above the question for compatibility.
    //
    // The command is introduced by the `$ ` marker. A long Reason line wraps across
    // viewport rows, and its continuation rows do NOT re-match REASON_RE — so
    // without anchoring on `$ ` they get glued onto the front of the command,
    // corrupting the command HEAD (e.g. "$ EXAMPLE_VAR=1 node tool.js" parsed as
    // "an read the files EXAMPLE_VAR=1 node tool.js"), which breaks permission-rule
    // matching (Bash(node:*) no longer matches → no deterministic auto-approve) and makes the
    // title read as prose. So when a `$ ` line is present, take the command from
    // there onward (its own wrapped continuations included); rows above it are the
    // reason and its wraps. Diff/permission approvals (no `$ `) keep prior behavior.
    const dollarIdx = headerLines.findIndex((l) => /^\$\s/.test(l));
    const cmdSource = dollarIdx >= 0 ? headerLines.slice(dollarIdx) : headerLines;
    const cmdLines = [];
    for (const line of cmdSource) {
      if (!line || REASON_RE.test(line)) continue;
      cmdLines.push(line.replace(/^\$\s*/, ''));
    }
    if (cmdLines.length === 0) {
      for (let i = questionIdx - 1; i >= Math.max(0, questionIdx - 15); i--) {
        const line = lines[i];
        if (/^\$\s/.test(line)) {
          cmdLines.unshift(line.replace(/^\$\s*/, ''));
        } else if (cmdLines.length > 0) {
          break;
        }
      }
    }
    const command = cmdLines.join('\n').trim();

    const approveShortcut = extractShortcut(lines[firstYesIdx], 'y');
    let approveAllShortcut = null;
    let hasAllowAll = false;
    // Codex's durable options are already captured by APPROVE_ALL_RE
    // above ("for this conversation" / "in the future" both match it) — this is
    // classification of the ALREADY-MATCHED line text into the provider's own
    // vocabulary, not new prompt parsing. `hasAllowAll`/`approveAllShortcut`
    // keep their exact legacy value (first matching line, then break-equivalent:
    // only set once) so existing callers see byte-identical fields.
    let conversationShortcut = null;
    let persistentShortcut = null;
    for (let i = firstYesIdx + 1; i < Math.min(firstYesIdx + 8, lines.length); i++) {
      const line = lines[i];
      if (!OPTION_RE.test(line)) continue;
      if (/^\s*[›❯> ]?\s*1\./.test(line)) continue;
      if (!/\bYes\b/i.test(line)) continue;
      if (!APPROVE_ALL_RE.test(line)) continue;
      if (!hasAllowAll) {
        hasAllowAll = true;  // Found allow-all option
        approveAllShortcut = extractShortcut(line, null);
      }
      if (conversationShortcut === null && /for this conversation/i.test(line)) {
        conversationShortcut = extractShortcut(line, null);
      }
      if (persistentShortcut === null && PERSISTENT_DURABLE_RE.test(line)) {
        persistentShortcut = extractShortcut(line, null);
      }
    }

    // The durable-deny option ("No, and block this host in the
    // future"). Scanned over the SAME numbered-option window as the allow
    // options above, but only lines whose option text is "No" AND matches
    // DENY_DURABLE_RE (block this host) — a positive match on deny-ish
    // wording, never on the allow lines already consumed above. This never
    // sets a shortcut for an allow/persist-allow option.
    let denyDurableShortcut = null;
    for (let i = firstYesIdx + 1; i < Math.min(firstYesIdx + 8, lines.length); i++) {
      const line = lines[i];
      if (!OPTION_RE.test(line)) continue;
      if (!/\bNo\b/i.test(line)) continue;
      if (!DENY_DURABLE_RE.test(line)) continue;
      if (denyDurableShortcut === null) denyDurableShortcut = extractShortcut(line, null);
    }

    // Build full context — anchor on the question if visible, otherwise on
    // the Yes option line so the snippet is still meaningful when the
    // prompt has scrolled.
    const ctxAnchor = questionIdx >= 0 ? questionIdx : firstYesIdx;
    const ctxStart = Math.max(0, ctxAnchor - 5);
    const ctxEnd = Math.min(lines.length, ctxAnchor + 10);
    const fullContext = lines.slice(ctxStart, ctxEnd).join('\n');

    // Network-access prompts ("Do you want to approve network access to 'host'?")
    // carry the target host in the question/reason, NOT in a `$ ` command block — so
    // `command` is empty and the host would be lost to the approver. Pull it out so
    // the auto-approver can allowlist-match the host and mint a granular per-host
    // Network(<host>) rule, and synthesize a clean command so the Pending title and
    // grouping signature read "network access to <host>" instead of empty/garbled.
    let networkHost = '';
    let outCommand = command;
    if (toolName === 'Network') {
      const hay = [questionIdx >= 0 ? lines[questionIdx] : '', warning, fullContext].join('\n');
      const m = hay.match(/network access to ['"]?([a-z0-9.-]+\.[a-z]{2,})['"]?/i)
        || hay.match(/([a-z0-9.-]+\.[a-z]{2,})\s+is\s+not\s+in\s+the\s+allowed[_ ]?domains/i);
      networkHost = m ? m[1].toLowerCase().replace(/[.'"]+$/, '') : '';
      // Use the BARE host as the command so a minted `Network(<host>)` permission rule
      // (an exact match in lib/permission-match) matches this context on the next call.
      // The human-readable "Network access to <host>" wording comes from the approver's
      // ruleLabel, not from here.
      if (networkHost) outCommand = networkHost;
    }

    // MCP prompts ("<server> needs your approval." form) carry the verb in a
    // "Calling server.tool(" echo or an "Allow the … server to run tool …?" line,
    // NOT in `command`. The specific codex-mcp provider extracts {server, tool}
    // and fires first — but when it doesn't (viewport wrap drops its "enter to
    // submit" anchor, so the registry falls through to this generic codex parser),
    // we must surface the verb ourselves. Without it the read/write classifier
    // sees a bare "MCP" and strands read-only calls (search_graph, get_*) on a
    // manual banner. Extraction is additive: it only sets mcpServer/mcpTool and,
    // when `command` is empty, a server.tool({}) signature mirroring codex-mcp.
    let mcpServer = '';
    let mcpTool = '';
    if (toolName === 'MCP') {
      const mcp = extractMcpServerTool(lines);
      if (mcp) {
        mcpServer = mcp.server;
        mcpTool = mcp.tool;
        if (!outCommand) outCommand = `${mcp.server}.${mcp.tool}({})`;
      }
    }

    return {
      toolName,
      command: outCommand.slice(0, 2000),
      warning,
      fullContext: fullContext.slice(0, 2000),
      hasAllowAll,
      approveShortcut,
      approveAllShortcut,
      // The option vocabulary, named. `onceShortcut` mirrors the
      // legacy `approveShortcut` field (kept for back-compat); conversation/
      // persistent are null on prompts that don't offer that durable option
      // (legacy prompts, non-Network prompts).
      onceShortcut: approveShortcut,
      conversationShortcut,
      persistentShortcut,
      denyDurableShortcut,
      networkHost,
      mcpServer,
      mcpTool,
      // Sub-agent-thread metadata, surfaced but never folded into
      // command/actionDigest so promptId stays identical with/without it.
      threadLabel,
      environment,
      providerId: 'codex',
    };
  },

  approveKeystroke(ctx) {
    // If allow-all option exists, prefer it (use shortcut if available, else '2')
    if (ctx.hasAllowAll) {
      return ctx.approveAllShortcut || '2';
    }
    return ctx.approveShortcut || 'y';
  },

  approveAllKeystroke(ctx) {
    return ctx.approveAllShortcut || null;
  },

  // MCP permission menus are a Codex-owned protocol variant, not a different
  // session provider. Keep admission bound to the authoritative `codex`
  // adapter while delegating the exact option/Enter mapping to that variant.
  interactionMappingProvider(ctx) {
    return ctx && ctx.providerId === 'codex-mcp' ? codexMcp : this;
  },

  denyKeystroke() {
    return '\x1b';
  },

  denyRequiresEnter: false,

  requiresEnter: false,

  classifyNonApproval(text) {
    const lines = String(text || '').split('\n').filter(line => line.trim());
    const tail = lines.slice(-8).join('\n');
    if (/^\s*›\s+\S/m.test(tail)
        && /(?:gpt-[\w.-]+|codex)[^\n]*[·•][^\n]*(?:~\/|\/[\w.-])/i.test(tail)) {
      return 'composer';
    }
    if (/\besc to interrupt\b/i.test(tail)) return 'busy';
    return 'unknown';
  },
};

// Returns the option index for codex's durable-deny option ("No, and block
// this host in the future") when lib/approval-admission's declaredOptions()
// surfaced it (scope 'deny-future' — only added when the prompt text itself
// carried denyDurableShortcut, see parse() above), else the plain reject
// option (scope 'deny', codex's Esc). This is a POSITIVE match on deny-scoped
// options only — it never inspects/selects 'once'/'conversation'/'future'
// (those are allow/persist-allow scopes) — so it can never return an
// allow keystroke even given an adversarial/shuffled options array. Returns
// -1 (press nothing) only when neither deny scope is present at all, which
// the caller must treat as "cannot safely answer — escalate only".
function _optionIndexForDurableDeny(interaction) {
  const options = interaction && interaction.approval && interaction.approval.options;
  if (!Array.isArray(options) || !options.length) return -1;
  const durableIdx = options.findIndex((opt) => opt && opt.scope === 'deny-future');
  if (durableIdx >= 0) return durableIdx;
  return options.findIndex((opt) => opt && opt.scope === 'deny');
}

module.exports._optionIndexForDurableDeny = _optionIndexForDurableDeny;
