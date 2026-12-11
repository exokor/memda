'use strict';

// The ONE lead-work
// classifier. The census (`packages/ctm/bin/lead-work-census.js`) and the per-prompt cost
// notice (`packages/ctm/bin/claude-hook.js` `work_class`) both import this file,
// so a class means the same thing in the measurement and in the notice ("Classifier
// parity"). Pure: no I/O, no dependencies, node: builtins not even required.
//
// The tool sets and regexes came from an earlier census scratch script, moved here VERBATIM so the
// census reproduces that script's
// numbers. Two rules from that script are worth stating because they look wrong until you
// know why they are there — both are kept:
//
//   * The TEST regex is deliberately WIDER than `tools/lead-wait-census.js`'s `TEST_RE`
//     (`run-test-suite`/`run-hermetic`/`box-gate`/`npm run lint`/a bare `playwright` are tests
//     here).
//   * The agent-orchestration tools (Agent/Task/spawn_agent, SendMessage/TaskStop/send_input,
//     memda_resume_worker/memda_stop_worker) land in 'talk', not 'delegate'. The scratch script's
//     accumulator routed them into categories its `classOf` never tested, so they fell through to
//     the same class as a text-only reply. Their share is small (the delegation census measures
//     hand-offs from `worker_sessions`) and changing it would move the published class shares,
//     so `classifyToolCall` returns exactly what it returned.
//
// CLASSES. `classifyToolCall` returns one of `WORK_CLASSES`, or 'lead-doc' for the
// lead-doc exemption (an edit outside the worker's remit: a design doc, a memory file, a brief).
// 'lead-doc' is NOT in `WORK_CLASSES`: it is lead work, and it keeps an edit out of the notice's
// worker-class count. `classifyResponse` folds it back onto 'edit' (see its own comment).

/** Work classes, in precedence order (first match wins for a response with several tool calls). */
const WORK_CLASSES = Object.freeze(['delegate', 'wait', 'edit', 'test', 'git-write', 'read', 'shell-other', 'talk']);
/** The classes assigned to workers. 'git-write' is excluded: commit/land are lead work. */
const WORKER_CLASSES = Object.freeze(new Set(['edit', 'test', 'read', 'shell-other']));

/**
 * The lead-doc exemption: an edit to a design doc (`docs/*.html`), a `.superpowers/` asset, a
 * Claude project memory file, a scratchpad file, or ANY `.md` file is lead work, never worker work.
 */
const LEAD_DOC_PATH_RE = /(^|\/)(docs\/[^/]+\.html|\.superpowers\/|\.claude\/projects\/[^/]+\/memory\/|scratchpad\/)|\.md$/;

/* ------------------------------------------------------------------ *
 * Tool sets — the scratch script's `DELEG` map and `addTool` switch
 * ------------------------------------------------------------------ */

/** The one delegation tool whose accumulator category the scratch's `classOf` tested first. */
const DELEGATE_TOOLS = Object.freeze(new Set(['memda_delegate_implementation']));
/**
 * The scratch's wait families (`WAIT_FAMILIES` = worker_wait · worker_status · wait_sub · poll):
 * the two Memda worker tools, the sub-agent waits, and the poll tools (`write_stdin`, `Monitor`,
 * `sleep`, `BashOutput`, `KillShell`, `ScheduleWakeup`, `clock__curr_time`).
 */
const WAIT_TOOLS = Object.freeze(new Set([
  'memda_worker_wait', 'memda_worker_status',
  'TaskOutput', 'AgentOutputTool', 'wait', 'wait_agent', 'list_agents', 'ListAgents',
  'write_stdin', 'BashOutput', 'KillShell', 'Monitor', 'sleep', 'ScheduleWakeup', 'clock__curr_time',
]));
/** The edit tools; `apply_patch` is handled separately (its paths live in the patch text). */
const EDIT_TOOLS = Object.freeze(new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']));
/** The read tools. */
const READ_TOOLS = Object.freeze(new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead']));
/** The shell tools, whose command string decides the class. */
const SHELL_TOOLS = Object.freeze(new Set(['Bash', 'shell', 'exec_command', 'local_shell']));
/**
 * The scratch's fall-through families (spawn_sub · msg_sub · worker_resume · worker_stop ·
 * handback) — see the header: they are 'talk' here exactly as they were there.
 */
const TALK_TOOLS = Object.freeze(new Set([
  'Agent', 'Task', 'spawn_agent',
  'send_message', 'send_input', 'SendMessage', 'close_agent', 'TaskStop', 'followup_task',
  'memda_resume_worker', 'memda_stop_worker', 'SubagentHandback',
]));
/** The scratch's `addTool` default branch: a code-graph/memory query is a read. */
const READ_LIKE_RE = /search_graph|search_code|get_code_snippet|trace_path|query_graph|get_architecture|codebase/i;
/** The scratch's browser-tool set (a shell-other class). */
const BROWSER_TOOL_RE = /^(browser_batch|computer|javascript_tool|navigate|tabs_[a-z_]+|find|get_page_text|read_page|form_input|read_console_messages|read_network_requests|gif_creator|upload_image|resize_window)$/;
/** The scratch's web-tool set (a read class). */
const WEB_TOOL_RE = /^(WebFetch|WebSearch|web__run|web_search)$/;
/** The scratch's Memda / memory-tool prefix (a read class). */
const MEMORY_TOOL_RE = /^memda_|lookup_context|search_memories|context_hint/;

/* ------------------------------------------------------------------ *
 * The command classifier (the scratch's `classifyCommandR2`)
 * ------------------------------------------------------------------ */

/** Test regex, verbatim (the scratch script). Wider than the waits census's own. */
const TEST_RE = /\b(test-gate|box-gate|deflake|run-test-suite|run-hermetic|npm\s+(run\s+)?test|node\s+--test|playwright|npm\s+run\s+lint|pytest|vitest|jest|go\s+test|cargo\s+test|phpunit)\b/;
/** Edit rules: `sed -i …`, `perl -i …`, `tee <path>`, `<n>> <path>` (never /dev/null or /tmp). */
const EDIT_SED_RE = /(?:^|[;&|]\s*)sed\s+(?:-[^\s]+\s+)*-i/;
const EDIT_PERL_RE = /(?:^|[;&|]\s*)perl\s+-[a-zA-Z]*i/;
const EDIT_WRITE_RE = /(?:^|[;&|]\s*|\s)tee\s+(?!\/dev\/null|\/tmp\/)\S|(?:^|[;&|]\s*|\s)\d*>{1,2}\s*(?!&|\/dev\/null|\/tmp\/)\S/;
// An
// interpreter running an INLINE script — a heredoc (`<<` / `<<-`) or `-c` / `-e` — whose body opens a
// file for WRITING (`open(…,'w'|'a'|'w+'|'a+'|"…")`, `writeFileSync`, `appendFileSync`,
// `.write_text(`, `File.write`) is an EDIT. A write in this shape
// (`python3 - <<'EOF' … open(p,'w').write(s) … EOF`) was classed `shell-other` by every meter, so the
// board showed nothing. The read-only call in the same shape (`open(p).read()`) has no mode literal
// and is NOT matched; the mode literal is what makes the write unambiguous.
const EDIT_INTERP_RE = /(?:^|[;&|]\s*)(?:python3?|node|ruby)\b[\s\S]*?(?:<<-?\s*['"]?[A-Za-z_]\w*|(?:^|[\s;|&])-[ce](?:\s|$))[\s\S]*?(?:open\([^)]*['"][wa]\+?['"]|writeFileSync|appendFileSync|\.write_text\(|File\.write)/;

/**
 * The string literals in `cmd` that look like a FILE PATH: they contain a slash or end in a file
 * extension. `'w'`, `'a'`, `'EOF'` and `'y'` are not paths and are ignored; a source file's
 * `'src/constants.js'` and a scratchpad heredoc's `'…/scratchpad/out.txt'` both are.
 */
function interpPathLiterals(cmd) {
  const out = [];
  const re = /(['"])([^'"]*)\1/g;
  let match;
  while ((match = re.exec(cmd)) !== null) {
    const literal = match[2];
    if (!literal) continue;
    if (literal.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(literal)) out.push(literal);
  }
  return out;
}

/**
 * The interpreter-edit rule with the SAME lead-doc exemption the Edit tool gets: the command
 * is an edit UNLESS every path literal it shows is lead-doc (scratchpad/, *.md, docs/*.html, memory).
 * A write whose path is behind a variable (`open(p,'w')`) shows no literal and is therefore an edit.
 * Pure, no I/O.
 */
function isInterpreterEdit(cmd) {
  if (!EDIT_INTERP_RE.test(cmd)) return false;
  const literals = interpPathLiterals(cmd);
  if (literals.length && literals.every((literal) => LEAD_DOC_PATH_RE.test(literal))) return false;
  return true;
}

/** git-write: commit / merge / worktree / land (lead-owned). `git diff|show|log` is a READ. */
const GIT_WRITE_RE = /\bgit\s+(?:-C\s+\S+\s+)?(commit|merge|worktree|cherry-pick|rebase|push|revert|tag|stash)\b|\bland\s+submit\b|\bbin\/land\.js\b/;
/** Read set: every non-neutral `&&` / `;` / `|` / newline segment must be a read. */
const READ_SEG_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(cat|sed|head|tail|rg|grep|ls|find|wc|nl|less|awk|tree|jq|sqlite3|diff|file|stat|du|df|which|type|sort|uniq|cut|tr|basename|dirname|realpath|echo|printf|pwd|env|date|git\s+(?:-C\s+\S+\s+)?(?:diff|show|log|status|branch|rev-parse|ls-files|grep))\b/;
/** A segment that is neither work nor a read: `cd x`, `:`, `true`, `set -e`, a comment. */
const NEUTRAL_SEG_RE = /^\s*(?:cd\s+\S+\s*|:\s*|true\s*|set\s+-[a-zA-Z]+\s*|#.*)$/;

/** The `&&` / `||` / `;` / `|` / newline segments of a shell command, trimmed and non-empty. */
function commandSegments(cmd) {
  return String(cmd || '').replace(/\r/g, '\n').split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean);
}

/**
 * The command classifier, precedence edit › test › git-write › read › shell-other. NOT the waits
 * census's `classifyCommand`: that one tests its READ_RE first, so `sed -i … file` reads as a read
 * and it anchors READ_RE at the start of the whole command.
 */
function classifyCommand(cmd) {
  const c = String(cmd || '');
  if (!c.trim()) return 'shell-other';
  if (EDIT_SED_RE.test(c) || EDIT_PERL_RE.test(c) || EDIT_WRITE_RE.test(c)) return 'edit';
  // The interpreter rule sits with the other edit rules, so edit keeps its
  // precedence over test / git-write / read.
  if (isInterpreterEdit(c)) return 'edit';
  if (TEST_RE.test(c)) return 'test';
  if (GIT_WRITE_RE.test(c)) return 'git-write';
  const segments = commandSegments(c);
  const isRead = (s) => READ_SEG_RE.test(s);
  if (segments.length && segments.every((s) => NEUTRAL_SEG_RE.test(s) || isRead(s)) && segments.some(isRead)) return 'read';
  return 'shell-other';
}

/* ------------------------------------------------------------------ *
 * The API
 * ------------------------------------------------------------------ */

/** `mcp__<server>__tool` -> `tool` (the normalisation: `mcp__memda__X` -> `X`). */
function normalizeToolName(toolName) {
  return String(toolName === undefined || toolName === null ? '' : toolName).replace(/^mcp__[a-z_-]+__/i, '');
}

/** The command text of a shell tool input (`.command`, else `.cmd`; an array is joined). */
function commandOf(input) {
  if (!input || typeof input !== 'object') return '';
  // `??`, not `||`: the scratch script's `input.command ?? input.cmd` is kept, so a null command
  // still falls through to `.cmd` instead of becoming the string 'null'.
  const command = input.command ?? input.cmd;
  return Array.isArray(command) ? command.join(' ') : String(command === undefined || command === null ? '' : command);
}

/** The file an edit tool names (`.file_path`, else `.notebook_path`, else `.path`). */
function filePathOf(input) {
  if (!input || typeof input !== 'object') return '';
  const value = input.file_path || input.notebook_path || input.path;
  return value === undefined || value === null ? '' : String(value);
}

/**
 * classifyToolCall({ tool_name, tool_input }) -> one of WORK_CLASSES, or 'lead-doc'
 *  tool_name  string  Claude tool name or Codex function name (mcp__memda__X normalised to X)
 *  tool_input object  the provider's tool input; only .command, .file_path, .path, .cmd are read
 * Lead-doc exemption: an edit whose file_path matches LEAD_DOC_PATH_RE returns 'lead-doc'
 * (counted as lead work; not in WORKER_CLASSES).
 *
 * A call this module does not recognise is 'shell-other', never 'talk': only the scratch script's
 * fall-through families and an empty class list are 'talk' (see the header and `classifyResponse`).
 */
function classifyToolCall({ tool_name: toolName, tool_input: toolInput } = {}) {
  const base = normalizeToolName(toolName);
  if (!base) return 'talk';
  if (DELEGATE_TOOLS.has(base)) return 'delegate';
  if (WAIT_TOOLS.has(base)) return 'wait';
  if (EDIT_TOOLS.has(base)) {
    const filePath = filePathOf(toolInput);
    if (filePath && LEAD_DOC_PATH_RE.test(filePath)) return 'lead-doc';
    return 'edit';
  }
  // `apply_patch` is always an edit: its per-file paths live in the patch text, not in a field this
  // function reads. The scratch script counted every patch as one edit (patchStats), and the census
  // reproduces that.
  if (base === 'apply_patch') return 'edit';
  if (READ_TOOLS.has(base)) return 'read';
  if (SHELL_TOOLS.has(base)) return classifyCommand(commandOf(toolInput));
  if (TALK_TOOLS.has(base)) return 'talk';
  if (READ_LIKE_RE.test(base)) return 'read';
  if (BROWSER_TOOL_RE.test(base)) return 'shell-other';
  if (WEB_TOOL_RE.test(base)) return 'read';
  if (MEMORY_TOOL_RE.test(base)) return 'read';
  return 'shell-other';
}

/**
 * classifyResponse(toolCalls[]) -> highest-precedence class, 'talk' when empty.
 *
 * `toolCalls` is a list of `{ tool_name, tool_input }`. 'lead-doc' is folded onto 'edit' before the
 * precedence is taken: a response that edits a design doc is an edit response, exactly as the
 * scratch script's accumulator classed it (its `fileClass` mapped briefs and docs into `cat.edit`).
 * The raw 'lead-doc' class stays available from `classifyToolCall` for the notice, which counts one
 * tool call at a time and must not count a lead-doc edit.
 */
function classifyResponse(toolCalls) {
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  let best = null;
  let bestRank = WORK_CLASSES.length;
  for (const call of list) {
    const cls = classifyToolCall(call);
    const rank = WORK_CLASSES.indexOf(cls === 'lead-doc' ? 'edit' : cls);
    if (rank < 0 || rank >= bestRank) continue;
    best = WORK_CLASSES[rank];
    bestRank = rank;
  }
  return best === null ? 'talk' : best;
}

module.exports = {
  WORK_CLASSES,
  WORKER_CLASSES,
  LEAD_DOC_PATH_RE,
  classifyToolCall,
  classifyResponse,
};
