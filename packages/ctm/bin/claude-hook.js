#!/usr/bin/env node
// Claude Code hook wrapper. Installed into ~/.claude/settings.json by
// lib/agent-hooks-installer.js. Reads Claude's hook JSON payload on stdin,
// forwards it to CTM's /hook/claude/<route> endpoint along with the CTM
// session id captured from CTM_SESSION_ID env at spawn time.
//
// Usage (from Claude Code's settings.json):
//   node <ctm>/bin/claude-hook.js <PORT> <ROUTE>
//   PORT  — CTM HTTP port (also available via $CTM_PORT if the parent set it)
//   ROUTE — start | stop | idle | waiting | menu | model
//
// Ported from an open-source hook script.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { strFlag: flagString, boolFlag: flagEnabled } = require('../lib/env-flags');
const modelGeneration = flagString('CTM_MODEL_PROCESS_GENERATION', '');
// The runtime bearer the
// CTM memory API authenticates with. Same resolver every other runtime-bearer client uses, so the
// hook adds no new secret surface — an unset token simply sends no header.
const { resolveRuntimeGoalToken } = require('../lib/runtime-goal-api');
// The memory hook's OUTER cap lives in its own zero-require leaf module
// (lib/agent-memory-hook-deadline.js) so this file's import graph — which reaches the whole CTM
// landing/test-env closure — is not dragged into any test that only needs the number.
const { MEMORY_HOOK_RESPONSE_TIMEOUT_MS } = require('../lib/agent-memory-hook-deadline');
// The pattern-kill rule (lib/lead-work-policy.js#patternKillDenial): the ONE shared parse of a shell
// command (clauses, `$( … )`, backticks, shell `-c`, `ssh host "…"`) — the same one the lead-work policy
// uses — so this hook never grows a second shell parser. Pure and dependency-free (`node:path`), so
// it keeps this bridge on builtins plus bundled local helpers.
const { patternKillDenial } = require('../lib/lead-work-policy');

// The broker's own query cap ("input query cap 8000 chars"). The full prompt is NEVER placed in
// the canonical payload — `memory_query` is a separate, bounded field used only for recall.
const MEMORY_QUERY_MAX_CHARS = 8000;

// The conversation TAIL (`context_tail`) is read HERE, in this short-lived hook process
// (off CTM's event loop), so a synchronous chunked read is fine. The PURE
// parts (the constants and the per-line turn helpers) live in the LEAF module lib/memory-context-tail.js
// so lib/memory-injection-turn.js can reuse them without importing this hook's whole dependency graph
// (test-reach-lint hubFilesOver25Pct) or putting a sync read in CTM's request path (main-thread-lint).
// `memoryContextTail` is still exported from this module, and its output is byte-identical to before.
const {
  memoryTurnText,
  MEMORY_CONTEXT_CHUNK_BYTES,
  MEMORY_CONTEXT_TAIL_MAX_BYTES,
  MEMORY_CONTEXT_TURNS,
  MEMORY_CONTEXT_MAX_CHARS,
} = require('../lib/memory-context-tail');

/**
 * The last MEMORY_CONTEXT_TURNS user/assistant TEXT turns of a Claude transcript, joined as
 * "USER: …\nASSISTANT: …" and capped at MEMORY_CONTEXT_MAX_CHARS (NEWEST kept).
 *
 * The file is read BACKWARDS in MEMORY_CONTEXT_CHUNK_BYTES steps (readSync at decreasing offsets) and
 * the walk stops as soon as MEMORY_CONTEXT_TURNS text turns are collected — or at the file start, or
 * after MEMORY_CONTEXT_TAIL_MAX_BYTES. A line that straddles a chunk boundary is carried across it, so
 * a turn split between two chunks still parses.
 *
 * Returns undefined on ANY failure — a missing file, a partial first line, a binary/garbage tail, a
 * truncated JSON line — so the hook simply omits `memory_context` and never throws.
 * `fs` is injectable so a test can prove the read is bounded.
 *
 * @param {string} transcriptPath
 * @param {{fs?: object}} [deps]
 * @returns {string|undefined}
 */
function memoryContextTail(transcriptPath, { fs: fsModule = fs } = {}) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return undefined;
  let fd = null;
  try {
    fd = fsModule.openSync(transcriptPath, 'r');
    const size = fsModule.fstatSync(fd).size;
    if (!Number.isFinite(size) || size <= 0) return undefined;
    const turns = [];   // NEWEST first, as collected
    let end = size;     // exclusive upper bound of the next chunk
    let read = 0;       // bytes read so far
    // The chunk-to-our-right's leading partial line, kept as BYTES: decoding before the join would
    // turn a multibyte character split at a chunk boundary into U+FFFD. 0x0A never occurs inside a
    // UTF-8 multibyte sequence, so splitting the bytes at the first newline is safe.
    let pending = Buffer.alloc(0);
    while (end > 0 && turns.length < MEMORY_CONTEXT_TURNS && read < MEMORY_CONTEXT_TAIL_MAX_BYTES) {
      const want = Math.min(MEMORY_CONTEXT_CHUNK_BYTES, end, MEMORY_CONTEXT_TAIL_MAX_BYTES - read);
      const start = end - want;
      const buffer = Buffer.allocUnsafe(want);
      fsModule.readSync(fd, buffer, 0, want, start);
      read += want;
      end = start;
      let data = pending.length ? Buffer.concat([buffer, pending]) : buffer;
      pending = Buffer.alloc(0);
      // A chunk that does not begin at byte 0 starts with a PARTIAL line whose head is in the older
      // chunk: carry it forward instead of parsing it here.
      if (start > 0) {
        const newline = data.indexOf(0x0a);
        if (newline === -1) { pending = data; continue; }
        pending = data.subarray(0, newline);
        data = data.subarray(newline + 1);
      }
      const lines = data.toString('utf8').split('\n');
      // Walk the chunk's complete lines NEWEST-first (the last line is the newest).
      for (let i = lines.length - 1; i >= 0 && turns.length < MEMORY_CONTEXT_TURNS; i -= 1) {
        const turn = memoryTurnText(lines[i]);
        if (turn) turns.push(turn);
      }
    }
    if (!turns.length) return undefined;
    let joined = turns.slice(0, MEMORY_CONTEXT_TURNS).reverse().join('\n');
    if (joined.length > MEMORY_CONTEXT_MAX_CHARS) joined = joined.slice(joined.length - MEMORY_CONTEXT_MAX_CHARS);
    return joined || undefined;
  } catch {
    /* expected: an unreadable transcript omits the tail — a read failure never fails the hook */
    return undefined;
  } finally {
    if (fd !== null) {
      try { fsModule.closeSync(fd); } catch { /* expected: a close failure cannot fail the hook */ }
    }
  }
}

// Only these routes can carry a notice back to the model (Claude hook stdout JSON). `stop` is
// here: the Stop hook is answered
// synchronously so a lead that still owns a live worker is told to keep waiting.
const NOTICE_ROUTES = new Set(['PostToolUse', 'start', 'stop']);

// The hook stdout for a CTM response body: one JSON object when it carries notices, else ''.
// Against an OLD server that answers {"matched":true} there is no `notices` array, so nothing is
// printed (safe in either rollout order). SessionStart is here for the compact artifact carry: the
// post-compaction SessionStart is the one event where the session's own artifact ids are otherwise lost.
function formatHookOutput(responseText, hookEventName) {
  let parsed;
  try { parsed = JSON.parse(responseText); } catch { return ''; }
  const notices = parsed && Array.isArray(parsed.notices) ? parsed.notices : [];
  const texts = notices.map((n) => (n && typeof n.text === 'string' ? n.text : '')).filter(Boolean);
  if (!texts.length || !['PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart'].includes(hookEventName)) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: texts.join('\n') } });
}

// A command that already declares its own lifetime somewhere on the line: an absolute, relative or
// quoted path to bounded.js followed by `--deadline-ms N` (whitespace or `=`). This is guidance for
// honest agents, not a security boundary — a command can always spell its way around a regex.
const BOUNDED_DEADLINE_RE = /bounded\.js['"]?\s+--deadline-ms(?:\s+|=)\d+/;
// bounded.js dies with the agent session, so a declared lifetime past
// 2 h belongs to tools/durable-job.js instead (its job is owned by the service manager, not by this session).
const DURABLE_THRESHOLD_MS = 7_200_000;
const BOUNDED_DEADLINE_VALUE_RE = /bounded\.js['"]?\s+--deadline-ms(?:\s+|=)(\d+)/;

// L1 declare: a Bash command launched with `run_in_background: true` must name its own lifetime, so there is
// always a clock its launcher chose. The decision is made here in the bridge rather than in CTM: it
// takes effect on the next hook invocation (no restart), it can name the absolute path of bounded.js
// for an agent whose cwd is another repo, and it fails open when bounded.js was never installed.
// Returns the deny reason, or null to allow (and print nothing).
function backgroundDeadlineDenial(hook, { boundedPath, boundedExists, durablePath, durableExists } = {}) {
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return null;
  if (hook.hook_event_name !== 'PreToolUse' || hook.tool_name !== 'Bash') return null;
  const input = hook.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.run_in_background !== true) return null;
  if (boundedExists !== true) return null;
  if (BOUNDED_DEADLINE_RE.test(String(input.command || ''))) {
    const long = BOUNDED_DEADLINE_VALUE_RE.exec(String(input.command || ''));
    if (long && Number(long[1]) > DURABLE_THRESHOLD_MS && durableExists === true && durablePath) {
      const durableShown = /\s/.test(String(durablePath)) ? `'${durablePath}'` : String(durablePath);
      return 'A background job longer than 2 h must not live inside this agent session (a CTM restart or the agent process exiting kills it). '
        + `Launch it with: node ${durableShown} start --name <slug> --deadline-ms ${long[1]} -- <command>   `
        + 'then wait with Monitor until the printed receipt= file exists.';
    }
    return null;
  }
  const shown = /\s/.test(String(boundedPath)) ? `'${boundedPath}'` : String(boundedPath);
  return `Background Bash commands must declare their own lifetime. Re-run it as: node ${shown} --deadline-ms <N> -- <command>   (N = its honest worst case in ms, at most 86400000 = 24 h; e.g. 5400000 for a commit gate; use -- sh -c '<…>' for a compound command). Foreground commands are not affected.`;
}

// The ONE refusal that keeps a hand-rolled CPU burner off a shared box.
// A worker once ran many
// `node ../../tools/bounded.js --deadline-ms 1800000 -- node -e "for(;;){}"` burners on a shared box
// (load far above its core count), starving every session on it, while the sanctioned, capped path already existed
// (`bash tools/deflake.sh <file> [n] --load` -> tools/host-load.js: one burner per core, one load campaign
// per host, always stopped on exit).
//
// Foreground AND background: the incident's launches were backgrounded with setsid/nohup, but a
// foreground burner starves the box just as well. The matcher is deliberately conservative —
// this is guidance for honest agents, not a security boundary — so it fires only on a LAUNCH:
//   * `node -e` / `node --eval` whose script carries a busy loop (`for(;;)` / `while(true|1)`),
//   * `yes` redirected into /dev/null (the redirect is what makes it spin),
//   * `stress` / `stress-ng` as the command word,
//   * a direct tools/cpu-burn.js launch (host-load.js is exempted above).
// A mention inside a SEARCH command's arguments (`grep`, `rg`, `git grep`, …), inside a text WRITER's
// (`echo`, `printf`, `cat`, `tee`), or anywhere on a line carrying a heredoc (`<<`) is not a launch and
// is allowed.
//
// A delegated worker reproducing a flake once hand-rolled load by writing a burner
// SCRIPT to a temp dir, then running it through `node tools/bounded.js --deadline-ms 600000 -- bash
// <file>` at growing counts. Load climbed far past the core count and a post-merge verify running
// concurrently took a large multiple of its budget and went red on several load-starved test files. Two spellings escaped
// the launch matcher above: (a) a SHELL no-op loop (`while true; do :; done`, also spread over
// newlines), which the JS-only `LOAD_BUSY_LOOP_RE` never saw, and (b) a burner hidden inside a script
// FILE, whose contents the matcher never read. The guard therefore also matches a shell no-op loop on
// the WHOLE command and inspects the script a shell is asked to run (`bash <file>`, `./<file>.sh`, or
// that same form after a wrapper), reading at most 256 KiB and skipping `#` comment lines. Still open:
// one command that both writes a burner through a heredoc and runs it (heredoc lines stay allowed).
const LOAD_GENERATOR_DENY = 'Hand-rolled CPU load starves every session on this box. '
  + 'Use: bash tools/deflake.sh <test file> [n] --load — one burner per core, one load campaign per host, always stopped on exit.';

/**
 * Split one command line into the units a shell would run separately, on the UNQUOTED separators only
 * (`;`, `&&`, `||`, `|`, `&`, newline). Quote-awareness is what keeps `node -e "for(;;){}"` one unit:
 * splitting on the raw `;` would cut the busy-loop script in half and see no burner at all.
 */
function splitLoadSegments(command) {
  const text = String(command == null ? '' : command);
  const segments = [];
  let current = '';
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === '\\' && quote === '"' && index + 1 < text.length) { index += 1; current += text[index]; continue; }
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; current += char; continue; }
    if (char === '\\') { current += char; index += 1; if (index < text.length) current += text[index]; continue; }
    if (char === ';' || char === '|' || char === '&' || char === '\n') {
      if ((char === '|' || char === '&') && text[index + 1] === char) index += 1;
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments;
}
// A command word that only reads or writes TEXT: a burner mentioned in its arguments is a string, not
// a launch. `git grep` is matched separately (the word is `git`).
const LOAD_SEARCH_WORDS = new Set(['grep', 'rg', 'ag', 'ack', 'ugrep', 'findstr']);
const LOAD_WRITE_WORDS = new Set(['echo', 'printf', 'cat', 'tee', 'head', 'tail', 'sed', 'awk', 'python', 'python3', 'perl', 'ruby']);
// Transparent prefixes an agent may put in front of the real command word (`setsid nohup node …`), plus
// the option tokens (`nice -n 5`, `sh -c`) that belong to the prefix and not to the command.
const LOAD_WRAPPER_WORDS = new Set(['sudo', 'doas', 'env', 'nohup', 'setsid', 'command', 'exec', 'time', 'nice', 'ionice', 'stdbuf', 'xargs', 'sh', 'bash', 'zsh', 'dash', 'ksh']);
// A busy loop, as it is spelled inside a `-e` script.
const LOAD_BUSY_LOOP_RE = /for\s*\(\s*;\s*;\s*\)|while\s*\(\s*(?:true|1)\s*\)/;
// `node … -e/--eval <script>` anywhere on the segment (the incident's wrapper form puts the real launch
// after ` -- `, so this is not anchored to the segment start).
const LOAD_NODE_EVAL_RE = /(?:^|[\s;"'])(?:[\w./-]*\/)?node(?:\.exe)?\b[^\n]*?(?:^|\s)(?:-e|--eval)\b([\s\S]*)$/;
// `yes > /dev/null` — the redirect is what makes it spin, so the redirect is required. Matched on the
// segment text (not only the first word) because a wrapper form (`… -- yes > /dev/null`) is a real
// launch; a search command or a text writer is exempted before this runs.
const LOAD_YES_SPIN_RE = /(?:^|[\s;&|("'])yes\s[^\n]*>+\s*\/dev\/null/;
// A SHELL no-op busy loop: a `while`/`until` whose body is only `:` or `true` (`while true; do :; done`),
// possibly spread over newlines (`while true` / `do` / `:` / `done`). The no-op body is what makes it
// spin. It spans several `;`-separated segments, so the caller matches it on the WHOLE command text
// rather than one segment.
const LOAD_SHELL_LOOP_RE = /\b(?:while|until)\b[\s\S]*?\bdo\s*(?::|true)\s*(?:;|\n)\s*done\b/;
// Shell interpreters whose operand is a script the guard may inspect (a script FILE, or a `-c` script).
// Derived from the wrapper set (its five shells are the only words ending in `sh`) so the shell names are
// spelled once in this file.
const LOAD_SHELL_WORDS = new Set([...LOAD_WRAPPER_WORDS].filter((word) => /sh$/.test(word)));
// `bash -c '<script>'` / `sh -c "<script>"` anywhere in a segment (a wrapper form puts the shell after
// ` -- `). Group 1 is the script text, which is scanned with the same signatures as a script file.
const LOAD_DASH_C_RE = /(?:^|[\s;&|("'])(?:[\w./-]*\/)?(?:bash|sh|zsh|dash|ksh)\b[^\n]*?\s-c\s+([\s\S]*)$/;
// A script we are willing to read to judge it: at most 256 KiB. A larger file is not the tiny burner the
// incident wrote, and reading it would itself cost the box the guard is defending.
const LOAD_SCRIPT_MAX_BYTES = 256 * 1024;

/**
 * The command word of one shell segment: leading `VAR=value` assignments, the wrapper prefixes above
 * and their own option/value tokens (`-n`, `5`, `-c`) are stripped. Returns `{ word, rest }`, with
 * `word` lowercased, path-stripped (`/usr/bin/env` -> `env`) and unquoted (`'stress` -> `stress`).
 */
function loadCommandWord(segment) {
  let rest = String(segment == null ? '' : segment).trim();
  for (let guard = 0; guard < 16; guard += 1) {
    const match = /^(\S+)(?:\s+|$)/.exec(rest);
    if (!match) return { word: '', rest: '' };
    const token = match[1];
    // `VAR=value` in front of the real command (PATH=/x cmd, FOO=1 node …): never the command word.
    // A bare option/value token (`-n`, `5`, `-c`) belongs to the wrapper that precedes it.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || /^-/.test(token) || /^\d+$/.test(token)) {
      rest = rest.slice(token.length).trim();
      continue;
    }
    const word = token.replace(/^.*\//, '').replace(/^["']|["']$/g, '').toLowerCase();
    if (!LOAD_WRAPPER_WORDS.has(word)) return { word, rest: rest.slice(token.length).trim() };
    rest = rest.slice(token.length).trim();
  }
  return { word: '', rest: '' };
}

/**
 * True when one shell segment is ONLY a search command or a text writer (`grep …`, `echo …`, `git grep …`)
 * — a burner STRING in its arguments is data, never a launch. An empty segment counts as such
 * (a trailing separator leaves one). Used to exempt a whole command that merely mentions a pattern.
 */
function segmentIsSearchOrWriter(segment) {
  const text = String(segment == null ? '' : segment).trim();
  if (!text) return true;
  const { word, rest } = loadCommandWord(text);
  if (LOAD_SEARCH_WORDS.has(word) || LOAD_WRITE_WORDS.has(word)) return true;
  return word === 'git' && /^grep\b/.test(rest);
}

/**
 * True when a SCRIPT's TEXT (a script file's contents, or a `bash -c '<script>'` operand) launches a
 * hand-rolled CPU burner: a shell no-op loop, `yes … > /dev/null`, a `stress`/`stress-ng` launch, a
 * `cpu-burn.js` launch, or a `node -e`/`--eval` busy loop. A script that only invokes the sanctioned
 * path (`host-load.js`, `deflake.sh … --load`) carries none of these, so it stays allowed.
 */
function textLaunchesLoad(text) {
  const body = String(text == null ? '' : text);
  if (!body) return false;
  if (LOAD_SHELL_LOOP_RE.test(body)) return true;
  if (LOAD_YES_SPIN_RE.test(body)) return true;
  if (/(?:^|[\s;&|("'])stress(?:-ng)?(?=\s|$)/.test(body)) return true;
  if (/(?:^|[\s/"'])cpu-burn\.js\b/.test(body)) return true;
  const nodeEval = LOAD_NODE_EVAL_RE.exec(body);
  return Boolean(nodeEval && LOAD_BUSY_LOOP_RE.test(nodeEval[1]));
}

/**
 * The script file ONE shell segment would run, or null: the first non-option argument after a
 * `bash|sh|zsh|dash|ksh` word anywhere in the segment (so a wrapper form such as
 * `node tools/bounded.js --deadline-ms N -- bash f.sh` counts), or a first token that is a `.sh` path /
 * starts with `./`. A `-c` operand is a script STRING, not a file, so it yields null here (its text is
 * scanned by loadDashCScript / textLaunchesLoad instead).
 */
function loadScriptPath(segment) {
  const text = String(segment == null ? '' : segment).trim();
  if (!text) return null;
  const tokens = text.split(/\s+/);
  const first = (tokens[0] || '').replace(/^["']|["']$/g, '');
  if (/\.sh$/.test(first) || first.startsWith('./')) return first;
  for (let index = 0; index < tokens.length; index += 1) {
    const word = tokens[index].replace(/^.*\//, '').replace(/^["']|["']$/g, '').toLowerCase();
    if (!LOAD_SHELL_WORDS.has(word)) continue;
    for (let next = index + 1; next < tokens.length; next += 1) {
      const arg = tokens[next];
      if (arg === '--') continue;
      if (arg.startsWith('-')) {
        if (arg === '-c') return null;
        continue;
      }
      return arg.replace(/^["']|["']$/g, '');
    }
    return null;
  }
  return null;
}

/**
 * The script text of a `bash -c '<script>'` / `sh -c "<script>"` in one segment, or null. A wrapping
 * quote pair is stripped; the caller scans the result with the same signatures as a script file.
 */
function loadDashCScript(segment) {
  const text = String(segment == null ? '' : segment).trim();
  const match = text ? LOAD_DASH_C_RE.exec(text) : null;
  if (!match) return null;
  let script = match[1].trim();
  const quote = script[0];
  if (quote === '"' || quote === "'") {
    const end = script.lastIndexOf(quote);
    if (end > 0) script = script.slice(1, end);
  }
  return script;
}

/** True when the script file at `scriptPath` (resolved against `cwd`) carries a burner signature. */
function scriptLaunchesLoad(scriptPath, cwd) {
  let resolved;
  try {
    resolved = path.resolve(cwd || process.cwd(), scriptPath);
  } catch {
    /* expected: a script name that cannot be resolved has no content to judge, so it is not a launch */
    return false;
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    /* expected: an absent or unstat-able script (e.g. `bash missing.sh`) has no content, so it is not a launch */
    return false;
  }
  if (!stat.isFile() || stat.size > LOAD_SCRIPT_MAX_BYTES) return false;
  let text;
  try {
    text = fs.readFileSync(resolved, 'utf8');
  } catch {
    /* expected: a script we cannot read cannot be judged a burner, so it is treated as not one */
    return false;
  }
  // A shell `#` comment line is prose, never a launch: tools/deflake.sh's own header NAMES cpu-burn.js
  // while explaining --load, and `bash tools/deflake.sh <file> 5` must stay allowed.
  return textLaunchesLoad(text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n'));
}

/** True when one shell segment LAUNCHES a busy-loop CPU burner. */
function segmentLaunchesLoad(segment, cwd) {
  const text = String(segment == null ? '' : segment).trim();
  if (!text) return false;
  // A search command's arguments are patterns, a text writer's are bytes — never a launch.
  if (segmentIsSearchOrWriter(text)) return false;
  // The sanctioned path: deflake.sh … --load (which brokers host-load.js) and host-load.js itself.
  if (/\bdeflake\.sh\b/.test(text) && /(?:^|\s)--load\b/.test(text)) return false;
  if (/(?:^|[\s/"'])host-load\.js\b/.test(text)) return false;
  const { word } = loadCommandWord(text);
  const nodeEval = LOAD_NODE_EVAL_RE.exec(text);
  if (nodeEval && LOAD_BUSY_LOOP_RE.test(nodeEval[1])) return true;
  if (LOAD_YES_SPIN_RE.test(text)) return true;
  if (word === 'stress' || word === 'stress-ng') return true;
  if (/(?:^|[\s/"'])cpu-burn\.js\b/.test(text)) return true;
  // (3) A `bash -c '<script>'` operand is a script the shell runs: scan its text with the same signatures.
  const dashC = loadDashCScript(text);
  if (dashC !== null && textLaunchesLoad(dashC)) return true;
  // (2) A script FILE (`bash f`, `./f.sh`, or that form after a wrapper): read it and judge its text.
  const scriptPath = loadScriptPath(text);
  return Boolean(scriptPath && scriptLaunchesLoad(scriptPath, cwd));
}

/**
 * The deny reason for a Bash tool call whose command launches a hand-rolled CPU burner, or null to
 * allow (and print nothing). PreToolUse + Bash, foreground or background; a malformed hook is an
 * allow, never a throw. A line carrying a heredoc only ever WRITES a program, so it is allowed
 * and the sanctioned deflake/host-load command is allowed wherever it appears.
 */
function loadGeneratorDenial(hook) {
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return null;
  if (hook.hook_event_name !== 'PreToolUse' || hook.tool_name !== 'Bash') return null;
  const input = hook.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const command = String(input.command || '');
  if (!command.trim()) return null;
  if (command.includes('<<')) return null;
  // A script FILE is resolved against the hook's own cwd, so the wrapper's real working directory is
  // what `bash busy.sh` is judged against.
  const cwd = typeof hook.cwd === 'string' && hook.cwd ? hook.cwd : process.cwd();
  const segments = splitLoadSegments(command);
  // (1) A shell no-op busy loop spans several `;`-separated segments, so it is matched on the WHOLE
  // command; it is a launch unless EVERY segment is only a search command or a text writer, which keeps
  // a mere mention (`grep -n 'while true; do :; done' x`) allowed.
  if (LOAD_SHELL_LOOP_RE.test(command) && !segments.every(segmentIsSearchOrWriter)) return LOAD_GENERATOR_DENY;
  return segments.some((segment) => segmentLaunchesLoad(segment, cwd)) ? LOAD_GENERATOR_DENY : null;
}

// The work class of
// a PostToolUse call, computed HERE in the wrapper from the RAW hook input — before `tool_input` is
// stripped to structured locations below — so an edit spelled as `sed -i …`, a `perl -i …` or a `>`
// redirect is classified as the edit it is. Only the enum crosses to CTM; command text still never does.
//
// The classifier is the ONE shared module (packages/shared/lead-work-class.js, the same file the census reads),
// required by a LITERAL relative specifier so the tools → memda-oss export rewrites it like every other
// module specifier. This wrapper runs IN PLACE from the CTM checkout — lib/agent-hooks-installer points
// settings.json at `<ctm>/bin/claude-hook.js` — so the `../../shared/` beside it is the real one.
let classifyToolCall = null;
try {
  ({ classifyToolCall } = require('@memda/shared/lead-work-class'));
} catch {
  /* expected: a tree that ships no packages/shared/ classifier (a runtime-only install) sends no work_class —
     the notice is advice and every other field of the body is unchanged */
}

// The `work_class` body field, or undefined to omit it. PostToolUse only (it is the tool-call event),
// and a classifier throw omits the field rather than failing the hook: the hook always exits 0.
function workClassField(hook) {
  if (typeof classifyToolCall !== 'function') return undefined;
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return undefined;
  if (String(hook.hook_event_name) !== 'PostToolUse') return undefined;
  try {
    return classifyToolCall({ tool_name: hook.tool_name, tool_input: hook.tool_input });
  } catch {
    /* expected: a classifier throw omits work_class; the hook still answers and exits 0 */
    return undefined;
  }
}

// Follow-up (long owner documents): two requests this wrapper sends can LEGITIMATELY be a
// whole document — the PostToolUse of the writing check (its draft AND its result) and the PreToolUse
// `menu` request that carries the published text in `owner_sink.text`. CTM's
// lib/api/ingress.js#collectHook reads this header to raise its body bound (4 MB) for exactly
// those two kinds; every other request keeps the historical 100 KB bound.
//
// The literal is ALSO spelled in bin/codex-workspace-hook.js (writing-check) and lib/api/ingress.js
// (the reader); tests-integration/codex-owner-sink-receipt.test.js pins the sites equal. This
// hot per-call wrapper deliberately pulls in no module graph, so there is no shared home for it.
const HOOK_KIND_HEADER = 'x-ctm-hook-kind';
const HOOK_KIND_WRITING_CHECK = 'writing-check';
const HOOK_KIND_OWNER_SINK = 'owner-sink';
// The publish gate's ONE provider tool whose DRAFT and RESULT CTM needs. Matched by suffix
// (lib/turn-route-ledger.js#CHECK_TOOL_SUFFIX and bin/codex-workspace-hook.js are the same string),
// so this wrapper pulls in no module graph.
const CHECK_TOOL_SUFFIX = 'memda_writing_check';
// The socket timeout every hook request falls back to when the caller passes none: a CTM that accepts
// and never answers is dropped at 2 s, so a wedged server never holds the agent's hook.
const HOOK_RESPONSE_TIMEOUT_MS = 2000;
// The `start` route's OUTER memory cap is MEMORY_HOOK_RESPONSE_TIMEOUT_MS, imported from
// its own leaf module at the top of this file (broker 6,000 < 7,000 < hang guard 9,000 < installed 10 s).
// Every other route keeps the 2 s default above.

function post(port, route, body, onResponse, timeoutMs, hookKind) {
  const token = resolveRuntimeGoalToken(process.env);
  const req = http.request({
    hostname: 'localhost',
    port,
    path: `/hook/claude/${route}`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...(hookKind ? { [HOOK_KIND_HEADER]: hookKind } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    timeout: Number.isFinite(timeoutMs) ? timeoutMs : HOOK_RESPONSE_TIMEOUT_MS,
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  if (onResponse) {
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (text.length < 1e5) text += chunk; });
      res.on('end', () => onResponse(text, res.statusCode));
      res.on('error', () => {});
    });
  }
  req.end(body);
  return req;
}

// The
// publish gate's wrapper half. A tool call that publishes text AS THE OWNER (a "sink",
// packages/shared/owner-sinks.js — the SAME registry CTM decides with) is asked about before it runs, and CTM
// may refuse it.
//
// The wrapper is the only side that still holds the provider's raw tool_input, so it is the side that
// classifies: CTM receives `owner_sink: { surface, words }` (plus the published text on the PreToolUse
// `menu` route, capped at OWNER_SINK_TEXT_MAX characters — the whole request is loopback-only).
// Everything else about the body is unchanged, and a tree that ships no packages/shared/ classifier simply sends
// no `owner_sink` field.
const SINK_GATE_TIMEOUT_MS = 800;
// The gate now compares the WHOLE text, so the cap exists only to bound the wire. A text past
// it is sent as its first OWNER_SINK_TEXT_MAX characters AND flagged `truncated: true`, which CTM
// refuses with `TOO_LONG_SINK_REASON` — never silently compared as if the prefix were the whole text.
// A text of at most this length is ALWAYS delivered whole (see HOOK_BODY_SAFE_MAX below), so
// the flag now only ever means "the document really is longer than one call can compare".
const OWNER_SINK_TEXT_MAX = 800000;
// The body this wrapper will not exceed. The receiver destroys anything over its own 4e6
// (lib/api/ingress.js#LARGE_HOOK_BODY_LIMIT), and a destroyed request is no verdict at all — the sink
// would then run ungated. Worst case, one level of JSON escaping doubles a character (`"` -> `\"`) and a
// JSON string embedded in a JSON string quadruples it, so the only way a legal text can blow the bound
// is the SECOND copy of it: `payload` carries the provider's raw tool input, escaped once as a string
// and again when embedded in the body, i.e. ~4 x 800000 = 3.2e6. This therefore drops that copy
// FIRST (nothing on either document route reads it — see the rebuild below) and only falls back to
// cutting the text when the body is still over. 3800000 = 4e6 minus a margin.
const HOOK_BODY_SAFE_MAX = 3800000;

/**
 * The raw `payload` JSON string without the named keys (a hook object in, a payload string out).
 * Returns the input unchanged when it is not a JSON object, or when it names none of the keys.
 */
function payloadWithout(payload, keys) {
  if (typeof payload !== 'string' || !payload) return payload;
  let parsed;
  try { parsed = JSON.parse(payload); } catch { return payload; /* expected: the raw stdin text is not ours to reshape */ }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return payload;
  const rest = { ...parsed };
  let dropped = false;
  for (const key of keys) if (key in rest) { delete rest[key]; dropped = true; }
  return dropped ? JSON.stringify(rest) : payload;
}

/**
 * Serialize a hook body and keep it at or under `safeMax` characters, so the receiver never DESTROYS
 * the request: a destroyed request is no verdict at all — the sink would run with the gate never having
 * seen it, and a check would leave no receipt (lib/api/ingress.js#collectJsonBody destroys over-bound
 * bodies; see HOOK_BODY_SAFE_MAX).
 *
 * Both document routes carry the published text TWICE — the typed field and the raw provider JSON on
 * `payload` — and the `payload` copy is the expensive one: escaped once as a JSON string and again when
 * embedded in the body, i.e. roughly 4x the raw text. So the rebuild drops that redundant copy FIRST and
 * keeps the text whole; only a body STILL over the bound loses its text (flagged `truncated`, which the
 * gate answers with TOO_LONG_SINK_REASON).
 *
 * `bodyObject` is the caller's object and its `payload` / `owner_sink` fields are replaced in place,
 * exactly as the inline block this replaces did. Returns the serialized body, under `safeMax` whenever a
 * step could bring it there, and the plain serialization otherwise.
 */
function boundHookBody(bodyObject, { route, toolName, safeMax = HOOK_BODY_SAFE_MAX } = {}) {
  let body = JSON.stringify(bodyObject);
  if (body.length <= safeMax) return body;
  const sinkTextPresent = Boolean(bodyObject.owner_sink) && typeof bodyObject.owner_sink.text === 'string';
  const checkCall = route === 'PostToolUse' && String(toolName == null ? '' : toolName).endsWith(CHECK_TOOL_SUFFIX);
  if (sinkTextPresent) {
    // Nothing on the sink route reads the raw tool input: the gate reads `owner_sink`, and
    // lib/api/ingress.js#rawToolInputOf (its only reader, reached solely from the writing-check
    // RECEIPT) never sees a PreToolUse `menu` request.
    const trimmed = payloadWithout(bodyObject.payload, ['tool_input']);
    if (trimmed !== bodyObject.payload) { bodyObject.payload = trimmed; body = JSON.stringify(bodyObject); }
  } else if (checkCall) {
    // The tool RESULT is the disposable half: the draft still records a receipt (whose evidence status is
    // then `unknown`, the same degradation the Codex bridge already performs when its result is
    // over-bound), so the base gate stays satisfied.
    const trimmed = payloadWithout(bodyObject.payload, ['tool_response', 'tool_result']);
    if (trimmed !== bodyObject.payload) { bodyObject.payload = trimmed; body = JSON.stringify(bodyObject); }
  }
  if (body.length > safeMax && sinkTextPresent) {
    const { text: _droppedText, ...rest } = bodyObject.owner_sink;
    bodyObject.owner_sink = { ...rest, truncated: true };
    body = JSON.stringify(bodyObject);
  } else if (body.length > safeMax && checkCall) {
    // Only reachable for a draft over OWNER_SINK_TEXT_MAX characters (whose publish is refused as too
    // long anyway): the draft goes, so this request carries no receipt at all.
    bodyObject.payload = payloadWithout(bodyObject.payload, ['tool_input']);
    body = JSON.stringify(bodyObject);
  }
  return body;
}

let ownerSinks = null;
try {
  ownerSinks = require('@memda/shared/owner-sinks');
} catch {
  /* expected: a runtime-only install ships no packages/shared/ module — the gate then never asks (fail open) */
}

/** The publish-gate switch (CTM_OWNER_SINK_GATE, default ON in source); off ⇒ nothing is asked. */
function ownerSinkGateOn() {
  try {
    return flagEnabled('CTM_OWNER_SINK_GATE', true) === true;
  } catch {
    return true; // REPORT: an unreadable flag keeps the source default (ON), never a silent disable
  }
}

/**
 * The `owner_sink` body field for a hook payload, or undefined. `withText` is set on the PreToolUse
 * `menu` route only: CTM needs the text there to compare against the turn's check receipts, and does
 * not need it on the PostToolUse counter path.
 */
function ownerSinkField(hook, { withText = false } = {}) {
  if (!ownerSinks || !ownerSinkGateOn()) return undefined;
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return undefined;
  let verdict = null;
  try {
    verdict = ownerSinks.isOwnerSink({ toolName: hook.tool_name, toolInput: hook.tool_input });
  } catch {
    return undefined; /* expected: an unclassifiable call sends no sink field (fail open) */
  }
  if (!verdict || !verdict.sink) return undefined;
  const text = typeof verdict.text === 'string' ? verdict.text : '';
  // `words` is always counted over the WHOLE text, truncated or not, so the gate's 25-word floor reads
  // the real document length.
  const field = { surface: verdict.surface, words: ownerSinks.wordCount(text) };
  if (withText && text) {
    field.text = text.length > OWNER_SINK_TEXT_MAX ? text.slice(0, OWNER_SINK_TEXT_MAX) : text;
    if (text.length > OWNER_SINK_TEXT_MAX) field.truncated = true;
  }
  return field;
}

/** CTM's answer as the PreToolUse wire, or '' when it did not deny (the wrapper prints nothing). */
function ownerSinkDenyOutput(statusCode, text) {
  if (Number(statusCode) !== 200) return '';
  let answer = null;
  try { answer = JSON.parse(text); } catch { return ''; /* expected: a non-JSON body is no opinion */ }
  if (!answer || typeof answer !== 'object' || answer.deny !== true) return '';
  const reason = typeof answer.reason === 'string' && answer.reason ? answer.reason : 'denied by the owner publish gate';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
}

/**
 * Ask CTM about ONE sink call and print its answer, within a bounded budget. The budget IS the
 * request's own deadline (`post`'s socket `timeout`): CTM stopping mid-answer destroys the request,
 * 'error' fires, nothing is printed, and the tool call proceeds — an outage may never block the
 * owner's publish.
 */
function askOwnerSinkGate(port, route, body, hookKind) {
  return post(port, route, body, (text, statusCode) => {
    const out = ownerSinkDenyOutput(statusCode, text);
    if (out) process.stdout.write(out + '\n');
  }, SINK_GATE_TIMEOUT_MS, hookKind);
}

module.exports = {
  post,
  formatHookOutput,
  patternKillDenial,
  backgroundDeadlineDenial,
  loadGeneratorDenial,
  segmentLaunchesLoad,
  segmentIsSearchOrWriter,
  textLaunchesLoad,
  loadScriptPath,
  ownerSinkField,
  ownerSinkDenyOutput,
  boundHookBody,
  memoryContextTail,
  HOOK_RESPONSE_TIMEOUT_MS,
  MEMORY_HOOK_RESPONSE_TIMEOUT_MS,
};

if (require.main === module) {
  const port = parseInt(process.argv[2], 10) || parseInt(process.env.CTM_PORT, 10);
  const route = process.argv[3];
  if (!port || !route) process.exit(0);

  // The raw hook JSON without the two large free-text fields (the receiver's body limit is 100 KB).
  function forwardedPayload(hook, raw) {
    if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return raw.trim() || undefined;
    const { last_assistant_message: _m, prompt: _p, ...rest } = hook;
    return JSON.stringify(rest);
  }

  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { stdin += chunk; });
  process.stdin.on('end', () => {
    let hook = {};
    let parsed = false;
    try { hook = stdin ? JSON.parse(stdin) : {}; parsed = true; } catch {}
    const str = (v) => (v == null ? '' : String(v));
    // `plugin-pre-tool-use`: the generic before-edit seam. Core requires only the module
    // each plugin's static `memda.hooks.preToolUse` names; none prints nothing. Codex runs the same bin.
    if (route === 'plugin-pre-tool-use') {
      require('./plugin-hook').runPreToolUse(stdin, { provider: 'claude' });
      return;
    }
    // The
    // `landing-watch` route is an asyncRewake hook whose whole job is to block on the landing job
    // file and exit 2 once it reaches a terminal state. It is dispatched BEFORE any post() and
    // returns here, so it makes no HTTP request to CTM at all: the job files are the entire input,
    // which is what lets it outlive a CTM restart. Exit 2 wakes the session; every other
    // path exits 0 silently.
    if (route === 'landing-watch') {
      require('../lib/landing/rewake-watch').main({ stdinText: stdin }).then(
        (code) => process.exit(code),
        (err) => { process.stderr.write(String(err && err.message) + '\n'); process.exit(0); },
      );
      return;
    }
    // The
    // `worker-watch` route is the same shape as `landing-watch` — a blocking background run whose
    // whole job is to wait for the worker's terminal sentinel file and exit 2 once there is a fact
    // to deliver. It is dispatched before any post() and never makes an HTTP request, so it
    // survives a CTM restart. Exit 2 wakes the session; every other path exits 0 silently.
    if (route === 'worker-watch') {
      require('../lib/session-create/worker-watch').main({ stdinText: stdin }).then(
        (code) => process.exit(code),
        (err) => { process.stderr.write(String(err && err.message) + '\n'); process.exit(0); },
      );
      return;
    }
    // The
    // `gate-watch` route is the landing-watch idea applied to a background commit gate. It returns
    // at once for any Bash call that was not a background gate, and otherwise blocks on the run's
    // record, exiting 2 with the wake text the moment `failing.json` appears — so a session whose
    // gate is already FAIL stops waiting for the ~90-minute run to finish. Like landing-watch it is
    // dispatched BEFORE any post(), reads only files, and so needs no CTM process.
    if (route === 'gate-watch') {
      require('../lib/gate-watch').main({ stdinText: stdin }).then(
        (code) => process.exit(code),
        (err) => { process.stderr.write(String(err && err.message) + '\n'); process.exit(0); },
      );
      return;
    }
    // The `inbox-watch` route is the same shape as the three watchers above — a blocking background run
    // whose whole job is to wait for a fact CTM writes to this session's inbox file and exit 2 with its
    // text on stderr, so the session is woken by a system notice rather than by typed text that looks
    // like the owner's prompt. It is dispatched BEFORE any post(), reads only files (the session id is
    // the CTM_SESSION_ID this process was spawned with), and so needs no CTM process — the watcher keeps
    // working across a CTM restart. Exit 2 wakes the session; every other path exits 0 silently:
    // the drain types into the PTY whenever this process is not holding the session's lock.
    if (route === 'inbox-watch') {
      require('../lib/session-inbox-watch').runInboxWatch({ sessionId: process.env.CTM_SESSION_ID || '' }).then(
        (code) => process.exit(code),
        (err) => { process.stderr.write(String(err && err.message) + '\n'); process.exit(0); },
      );
      return;
    }
    // The `lint-watch` route is
    // the gate-watch shape applied to the EDIT-TIME lint. It runs tools/lint-changed.js against
    // the file the Edit/Write/MultiEdit/NotebookEdit just touched, in the repository that holds it,
    // and exits 2 with lint-changed's own report the moment that edit introduced a violation — so a
    // lint verdict arrives seconds after the edit instead of 20-90 minutes later in the commit gate.
    // Like landing-watch and gate-watch it is dispatched BEFORE any post(), reads only files and
    // spawns no CTM request, so it needs no CTM process. Exit 2 wakes the session; every
    // other path exits 0 silently.
    if (route === 'lint-watch') {
      require('../lib/lint-watch').main({ stdinText: stdin }).then(
        (code) => process.exit(code),
        (err) => { process.stderr.write(String(err && err.message) + '\n'); process.exit(0); },
      );
      return;
    }
    // The guarded identifiers and the native switch fields cross the boundary as their RAW value —
    // an absent value is an explicit null, and a malformed one (object/array/number where a string
    // belongs) reaches the receiver AS ITSELF. `str({})` would have sent the label "[object Object]"
    // and relabelled a malformed session id / model / switch cause as a real one; the receiver
    // rejects these typed rather than accepting a coerced label.
    const rawField = (v) => (v === undefined ? null : v);
    // One evidence id per PostModelSwitch invocation, minted here and preserved verbatim in the
    // single posted body. Never a retry, never a second request: the receiver treats a missing or
    // malformed id as untrusted and substitutes a server-minted one.
    const isPostModelSwitch = str(hook.hook_event_name) === 'PostModelSwitch';
    const modelEventId = isPostModelSwitch ? crypto.randomUUID() : undefined;
    // A bounded recall query for a UserPromptSubmit ONLY, derived from the prompt the provider
    // already handed us. It rides its own top-level field (never `payload`, which is the raw hook
    // JSON) so the raw audit body gains no new private content, and it is absent on every other route.
    const memoryQuery = str(hook.hook_event_name) === 'UserPromptSubmit' && hook.prompt != null
      ? str(hook.prompt).slice(0, MEMORY_QUERY_MAX_CHARS)
      : undefined;
    // The bounded conversation tail, read from the transcript ONLY on the same
    // UserPromptSubmit turn that carries a recall query, and any failure simply omits it. It rides its
    // own top-level field — never `payload`, the raw hook JSON — so the audited body gains no new
    // private content, and Codex/opencode (which send no `memory_query`) send no tail at all.
    const memoryContext = memoryQuery !== undefined ? memoryContextTail(str(hook.transcript_path)) : undefined;
    // The publish sink this call is (computed ONCE, from the raw input). The published
    // text rides only the PreToolUse `menu` route — the one route CTM answers with a deny; every other
    // route carries the surface and the word count, which is all the ledger's sink counter needs.
    const sinkCall = ownerSinkField(hook, { withText: true });
    const ownerSinkBody = sinkCall
      ? (route === 'menu' ? sinkCall : { surface: sinkCall.surface, words: sinkCall.words })
      : undefined;
    const bodyObject = {
      ctm_id: process.env.CTM_SESSION_ID || '',
      process_generation: modelGeneration || undefined,
      session_id: rawField(hook.session_id),
      hook_event_name: str(hook.hook_event_name),
      transcript_path: str(hook.transcript_path),
      cwd: str(hook.cwd),
      new_cwd: str(hook.new_cwd),
      tool_name: str(hook.tool_name),
      tool_use_id: str(hook.tool_use_id),
      turn_id: str(hook.turn_id),
      // Root-guard identifiers. The receiver's existing guards reject any clustered/child hook;
      // hoisting all three (not just agent_id) lets it enforce them against an older installed
      // wrapper that only ever saw these fields inside the embedded raw payload too.
      agent_id: rawField(hook.agent_id),
      parent_session_id: rawField(hook.parent_session_id),
      child_session_id: rawField(hook.child_session_id),
      // Only structured locations cross the hook boundary; command text and
      // full tool input remain inside the provider.
      tool_input: hook.tool_input && typeof hook.tool_input === 'object' ? {
        file_path: str(hook.tool_input.file_path),
        filePath: str(hook.tool_input.filePath),
        cwd: str(hook.tool_input.cwd),
        workdir: str(hook.tool_input.workdir),
      } : undefined,
      // The work class of a PostToolUse call — the enum only, computed above from the raw
      // input. Absent on every other route, and omitted entirely for a classifier that cannot answer.
      work_class: workClassField(hook),
      model: rawField(hook.model), to_model: rawField(hook.to_model), from_model: rawField(hook.from_model),
      requested_model: rawField(hook.requested_model),
      source: rawField(hook.source),
      model_event_id: modelEventId,
      // Typed fields for the status ledger: the receiver routes Notification
      // by notification_type and drops a stale Stop by prompt_id.
      notification_type: str(hook.notification_type),
      stop_reason: str(hook.stop_reason),
      prompt_id: str(hook.prompt_id),
      last_assistant_message_len: hook.last_assistant_message == null ? 0 : String(hook.last_assistant_message).length,
      // Background work: the arrays and the task-notification, typed.
      background_tasks: Array.isArray(hook.background_tasks) ? hook.background_tasks : undefined,
      session_crons: Array.isArray(hook.session_crons) ? hook.session_crons : undefined,
      // Head of the prompt only: the receiver parses a task-notification from it (the bridge stays dependency-free).
      prompt_head: hook.prompt == null ? undefined : String(hook.prompt).slice(0, 1024),
      // The separate bounded recall query (UserPromptSubmit only). Never part of `payload`.
      memory_query: memoryQuery,
      // The bounded conversation tail (UserPromptSubmit only), likewise never part of `payload`.
      memory_context: memoryContext,
      owner_sink: ownerSinkBody,
      payload: parsed ? forwardedPayload(hook, stdin) : (stdin.trim() || undefined),
    };
    // This wrapper must never send a body the receiver will DESTROY (a destroyed request is
    // no verdict at all). The rebuild lives in boundHookBody above, unchanged.
    const body = boundHookBody(bodyObject, { route, toolName: str(hook.tool_name) });
    // The declared hook kind for CTM's body bound (see HOOK_KIND_* above): the writing check's
    // PostToolUse (draft + result) and the `menu` request that actually carries the published text in
    // `owner_sink.text`. Every other request sends no header, so its only bound stays 100 KB.
    const hookKind = (route === 'PostToolUse' && str(hook.tool_name).endsWith(CHECK_TOOL_SUFFIX))
      ? HOOK_KIND_WRITING_CHECK
      : (ownerSinkBody && typeof ownerSinkBody.text === 'string' && ownerSinkBody.text ? HOOK_KIND_OWNER_SINK : undefined);
    // The menu route (the `.*` PreToolUse matcher) refuses an explicit background Bash launch with no
    // declared lifetime, and asks CTM about a publish sink before it runs.
    if (route === 'menu') {
      const boundedPath = path.resolve(__dirname, '..', '..', '..', 'tools', 'bounded.js');
      let boundedExists = false;
      try { boundedExists = fs.existsSync(boundedPath); } catch { /* expected: a path we cannot stat means no wrapper to name, so the gate stays open */ }
      const durablePath = path.resolve(__dirname, '..', '..', '..', 'tools', 'durable-job.js');
      let durableExists = false;
      try { durableExists = fs.existsSync(durablePath); } catch { /* expected: an unstat-able durable-job.js means nothing to name, so the long-deadline gate stays open */ }
      // Runs BEFORE the background-deadline rule: a hand-rolled burner is refused whether it
      // is a foreground call or a background launch, and a wrapped one (`bounded.js -- … node -e …`)
      // is refused with the load reason rather than told to add a lifetime it already declared.
      // The pattern-kill rule (lib/lead-work-policy.js#patternKillDenial) runs FIRST of all: it is
      // role-free and absolute — every session on this box shares one pid space, so a name/pattern
      // kill is refused before any budget or lifetime question is asked.
      const reason = parsed
        ? (patternKillDenial(hook) || loadGeneratorDenial(hook) || backgroundDeadlineDenial(hook, { boundedPath, boundedExists, durablePath, durableExists }))
        : null;
      if (reason) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
        }) + '\n');
      }
      // A sink call waits (≤ 800 ms) for CTM's verdict; a non-sink call keeps the old behaviour
      // exactly — POST and ignore the response.
      if (sinkCall) { askOwnerSinkGate(port, route, body, hookKind); return; }
    }
    if (!NOTICE_ROUTES.has(route)) { post(port, route, body, undefined, undefined, hookKind); return; }
    post(port, route, body, (text) => {
      const out = formatHookOutput(text, str(hook.hook_event_name));
      if (out) process.stdout.write(out + '\n');
    }, route === 'start' ? MEMORY_HOOK_RESPONSE_TIMEOUT_MS : undefined, hookKind);
  });
  process.stdin.resume();
}
