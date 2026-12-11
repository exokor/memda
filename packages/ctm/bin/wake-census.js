#!/usr/bin/env node
'use strict';

// The wake census: it folds together
// the ad-hoc wake/duplicate measurement (wakes by class, tokens, noop/tool share, context per
// wake, plus duplicate notices and already-known facts), as ONE checked-in CLI, so every later
// change is accepted on the same
// numbers instead of a fresh throwaway script.
//
// WHY IT EXISTS. The census found that most of what wakes a session is Claude Code's own traffic, not the
// owner's prompt, and that CTM re-delivers facts the receiver already read. The reference
// scripts were not in the tree, so "the census says X" was unreproducible.
//
// WHAT IT MEASURES (the reference method, ported faithfully).
//   Table A: a WAKE is a top-level user record that is not a tool result, OR an
//     `attachment` of type `queued_command`, OR an `isMeta` user record carrying a native
//     cross-session message (`Another Claude session sent a message` / `<cross-session-message`).
//     A wake's cost is the usage summed over the assistant records until the next wake, assistant
//     messages de-duplicated by `message.id`. `firstCtxSum` is the input of the first request
//     after the wake (cache-read + input + cache-write) -- reported as ctx/wake in thousands.
//     A wake is a NOOP when its reply made no tool call and wrote under 400 characters.
//     Class rules are the anchored headers of the reference cls(); local commands, skill bodies,
//     re-invocations, compaction continuations and interrupts are skipped exactly as it skips them.
//   Table B: the reference counters -- `MCP task ...` backgrounding, worker-watch notices
//     that arrive after the agent already read the terminal status or repeat for the same worker,
//     the same pair for landing notices, gate-watch notices -- plus `backgroundedMcp`, the
//     `MCP task <id> (<server>/<tool>) completed|failed` notifications grouped by the TOOL (the
//     server is dropped, as the table lists memda_worker_wait / memda_landing_wait / ...).
//   lead-wake-mode: occurrences of `"lead_wake":"hook"` vs `"lead_wake":"wait"` in
//     tool-result text. In a probe corpus `wait` answers far outnumbered the watcher firings in the
//     same sessions; this counter is how the missing rows show up.
//
// READ-ONLY. Transcripts are opened with a read stream; no file is created, no DB is opened, no
// port is contacted, nothing is written outside stdout. Files are streamed line by line and never
// read whole.
//
// usage:
//   node bin/wake-census.js [--root <dir>] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]
//
//   --root   transcript tree to scan (default ~/.claude/projects)
//   --since  oldest day to include (default, the full population). Applied twice, as the
//            reference applies it: a file whose mtime is older is not opened, and a record whose
//            timestamp is older is not counted.
//   --until  newest day to include (default: no upper bound). Records only -- a transcript touched
//            after the window still contributes the records inside it.
//   --json   print the machine-readable document instead of the text tables: sorted keys, so two
//            runs over the same tree are byte-identical. Every class of the fixed class list is
//            present, zero-filled, so a rule regression shows as a moved number rather than a
//            missing row.
//
// exit 0 the census printed · 1 usage error.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const DEFAULT_ROOT = path.join(os.homedir(), '.claude', 'projects');
const DEFAULT_SINCE = '2026-01-01';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOOP_CHARS = 400;
const STOP_HOOK_PROBE_CHARS = 300;
const TABLE_B_HEAD_CHARS = 200;

// The class list, exactly as the brief fixes it; the reference labels are the slugs here.
const CLASSES = Object.freeze([
  'owner',
  'bg-task-notification',
  'stop-hook-notice',
  'native-cross-session',
  'agent-hand-back',
  'ctm-program-update',
  'ctm-program-notice',
  'ctm-session-ask',
  'system-notification',
  'system-reminder-only',
]);

// Anchored headers only. Non-global regexes are
// stateless; the global ones are used through String.prototype.matchAll, which clones them and so
// never advances lastIndex on the shared object.
// The reference tests the WHOLE head ("[program <label>] <n> update(s)") before it reads the label,
// so prose that merely opens with "[program notice]" is the owner's own content, not a class.
const PROGRAM_HEAD_RE = /^\[program ([^\]\n]{1,80})\] \d+ updates?/;
const SESSION_ASK_HEAD_RE = /^(?:<session-(?:ask|reply) id="|\[session asks?\] \d+ messages?)/;
// Facts already known to the agent, read in the reference's order and widths verbatim.
const KNOWN_WORKER_A_RE = /"ctm_session_id":"([0-9a-f-]{36})"[^{}]{0,400}?"status":"(report_ready|exited|failed)"/g;
const KNOWN_WORKER_B_RE = /"status":"(report_ready|exited|failed)"[^{}]{0,2000}?"ctm_session_id":"([0-9a-f-]{36})"/g;
const KNOWN_JOB_RE = /"jobId":"(01[0-9a-z]{14})"[^{}]{0,600}?"state":"(landed|failed|canceled|superseded)"/g;
const WORKER_NOTICE_RE = /Worker ([0-9a-f-]{36}) (report_ready|exited|failed)/;
const LANDING_NOTICE_RE = /Landing job (01[0-9a-z]{14})/;
const TASK_STATUS_RE = /<status>(\w+)<\/status>/;
const TASK_ID_RE = /<task-id>([^<]+)<\/task-id>/;
const PROGRAM_NOTICE_HEAD_RE = /^\[program notice\] \d+ updates?/;
const MCP_TASK_RE = /MCP task \S+ \(([^()\s]+)\) (?:completed|failed)/g;
const LEAD_WAKE_RE = /"lead_wake":"(hook|wait)"/g;

class UsageError extends Error {}

// Python's str.lstrip() is the reference; \s is the JS superset of the same whitespace class.
function lstrip(text) {
  return String(text).replace(/^\s+/, '');
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// --- Table A: wake class ------------------------------------------------------------------------

function classifyWakeText(text) {
  const t = lstrip(text);
  if (t.startsWith('<task-notification>')) {
    return t.slice(0, STOP_HOOK_PROBE_CHARS).includes('Stop hook feedback')
      ? 'stop-hook-notice'
      : 'bg-task-notification';
  }
  if (t.startsWith('Another Claude session sent a message') || t.startsWith('<cross-session-message')) {
    return 'native-cross-session';
  }
  if (t.startsWith('<agent-message')) return 'agent-hand-back';
  const program = PROGRAM_HEAD_RE.exec(t);
  if (program) return program[1] === 'notice' ? 'ctm-program-notice' : 'ctm-program-update';
  if (SESSION_ASK_HEAD_RE.test(t)) return 'ctm-session-ask';
  if (t.startsWith('[SYSTEM NOTIFICATION')) return 'system-notification';
  if (t.startsWith('<local-command') || t.startsWith('<command-')) return null;
  if (t.startsWith('Base directory for this skill') || t.startsWith('(Re-invocation')) return null;
  if (t.startsWith('This session is being continued')) return null;
  if (t.startsWith('[Request interrupted')) return null;
  if (t.startsWith('<system-reminder>')) return 'system-reminder-only';
  return 'owner';
}

// The reference's text_of(): a list content carrying a tool_result is NOT a wake and does not end
// the current wake either (the caller gets null and leaves the open wake alone).
function textOfMessage(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_result') return null;
      if (block.type === 'text') parts.push(typeof block.text === 'string' ? block.text : '');
    }
    return parts.length ? parts.join('\n') : null;
  }
  return null;
}

function isQueuedCommand(record) {
  const attachment = record.attachment;
  return record.type === 'attachment'
    && Boolean(attachment)
    && typeof attachment === 'object'
    && !Array.isArray(attachment)
    && attachment.type === 'queued_command';
}

function isMetaPeer(record) {
  if (record.type !== 'user' || !record.isMeta || record.isSidechain) return false;
  const t = lstrip(textOfMessage(record.message) || '');
  return t.startsWith('Another Claude session sent a message') || t.startsWith('<cross-session-message');
}

function isWakeRecord(record) {
  if (record.type === 'user' && !record.isSidechain && (!record.isMeta || isMetaPeer(record))) return true;
  return isQueuedCommand(record);
}

function wakeTextOf(record) {
  if (isQueuedCommand(record)) {
    const prompt = record.attachment.prompt;
    return typeof prompt === 'string' ? prompt : null;
  }
  return textOfMessage(record.message);
}

function blankStats() {
  return {
    wakes: 0, inputPlusWrite: 0, cacheRead: 0, output: 0, noop: 0, tool: 0, firstCtxSum: 0,
  };
}

function blankWakeStats() {
  return {
    inputPlusWrite: 0, cacheRead: 0, output: 0, tool: 0, chars: 0, first: null,
  };
}

function closeWake(acc, className, stats) {
  const entry = acc.classes.get(className);
  entry.wakes += 1;
  entry.inputPlusWrite += stats.inputPlusWrite;
  entry.cacheRead += stats.cacheRead;
  entry.output += stats.output;
  if (stats.tool === 0 && stats.chars < NOOP_CHARS) entry.noop += 1;
  if (stats.tool > 0) entry.tool += 1;
  entry.firstCtxSum += stats.first || 0;
}

function accumulateAssistant(record, stats, seenMessageIds) {
  if (record.isSidechain) return;
  const message = record.message || {};
  const usage = message.usage || {};
  if (!seenMessageIds.has(message.id)) {
    seenMessageIds.add(message.id);
    stats.inputPlusWrite += numberOrZero(usage.input_tokens) + numberOrZero(usage.cache_creation_input_tokens);
    stats.cacheRead += numberOrZero(usage.cache_read_input_tokens);
    stats.output += numberOrZero(usage.output_tokens);
    if (stats.first === null) {
      stats.first = numberOrZero(usage.cache_read_input_tokens)
        + numberOrZero(usage.input_tokens)
        + numberOrZero(usage.cache_creation_input_tokens);
    }
  }
  if (!Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool_use') stats.tool += 1;
    // Length in UTF-16 units rather than code points; the 400-character noop threshold is a coarse
    // bucket, so an astral reply cannot move a class.
    if (block.type === 'text') stats.chars += String(block.text || '').length;
  }
}

// --- Table B: duplicates and already-known facts -------------------------------------------------

function newDupState() {
  return {
    knownWorkers: new Set(),
    knownJobs: new Set(),
    notifiedJobs: new Map(),
    notifiedWorkers: new Map(),
    stoppedTasks: new Set(),
    readTasks: new Set(),
  };
}

function bump(counter, key, by = 1) {
  counter.set(key, (counter.get(key) || 0) + by);
}

// The reference's texts(): message content strings, text blocks, and tool_result payloads.
function textsOfMessage(message) {
  const out = [];
  const content = message && message.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return out;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') out.push(typeof block.text === 'string' ? block.text : '');
    if (block.type !== 'tool_result') continue;
    const inner = block.content;
    if (typeof inner === 'string') out.push(inner);
    else if (Array.isArray(inner)) {
      for (const part of inner) {
        if (part && typeof part === 'object' && part.type === 'text') out.push(typeof part.text === 'string' ? part.text : '');
      }
    }
  }
  return out;
}

function tableBTexts(record) {
  if (record.type === 'attachment') {
    const attachment = record.attachment;
    if (attachment && typeof attachment === 'object' && typeof attachment.prompt === 'string') {
      return [attachment.prompt];
    }
  }
  return textsOfMessage(record.message);
}

function toolResultTexts(record) {
  const out = [];
  const content = (record.message || {}).content;
  if (!Array.isArray(content)) return out;
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
    const inner = block.content;
    if (typeof inner === 'string') out.push(inner);
    else if (Array.isArray(inner)) {
      for (const part of inner) {
        if (part && typeof part === 'object' && part.type === 'text') out.push(typeof part.text === 'string' ? part.text : '');
      }
    }
  }
  return out;
}

function collectToolUseFacts(record, dup) {
  const content = (record.message || {}).content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue;
    const name = block.name || '';
    const input = block.input && typeof block.input === 'object' ? block.input : {};
    if (name === 'TaskStop' || name === 'KillShell') dup.stoppedTasks.add(String(input.task_id || input.shell_id || ''));
    if (name === 'TaskOutput' || name === 'BashOutput') dup.readTasks.add(String(input.task_id || input.bash_id || ''));
  }
}

function collectNoticeFacts(text, dup, acc) {
  if (typeof text !== 'string') return;
  const head = lstrip(text).slice(0, TABLE_B_HEAD_CHARS);

  for (const match of text.matchAll(KNOWN_WORKER_A_RE)) dup.knownWorkers.add(match[1]);
  for (const match of text.matchAll(KNOWN_WORKER_B_RE)) dup.knownWorkers.add(match[2]);
  for (const match of text.matchAll(KNOWN_JOB_RE)) dup.knownJobs.add(match[1]);
  for (const match of text.matchAll(MCP_TASK_RE)) {
    const tool = String(match[1]).split('/').pop();
    bump(acc.backgroundedMcp, tool);
  }

  if (head.startsWith('<task-notification>')) {
    collectTaskNotification(text, head, dup, acc);
    return;
  }
  if (PROGRAM_NOTICE_HEAD_RE.test(head)) {
    const job = LANDING_NOTICE_RE.exec(text);
    if (!job) return;
    const id = job[1];
    bump(dup.notifiedJobs, id);
    bump(acc.dupes, 'program notice: landing');
    if ((dup.notifiedJobs.get(id) || 0) > 1 || dup.knownJobs.has(id)) {
      bump(acc.dupes, 'program notice: landing ALREADY notified/known');
    }
  }
}

function collectTaskNotification(text, head, dup, acc) {
  const worker = WORKER_NOTICE_RE.exec(text);
  const job = LANDING_NOTICE_RE.exec(text);
  const isStopHook = text.slice(0, STOP_HOOK_PROBE_CHARS).includes('Stop hook feedback')
    || text.slice(0, STOP_HOOK_PROBE_CHARS).includes('Stop hook blocking error');
  if (isStopHook) {
    if (worker) {
      const id = worker[1];
      bump(dup.notifiedWorkers, id);
      bump(acc.dupes, 'stop-hook: worker notice');
      if (dup.knownWorkers.has(id)) bump(acc.dupes, 'stop-hook: worker notice AFTER agent already read the terminal status');
      if ((dup.notifiedWorkers.get(id) || 0) > 1) bump(acc.dupes, 'stop-hook: worker notice repeated for same worker');
      return;
    }
    if (job) {
      const id = job[1];
      bump(dup.notifiedJobs, id);
      bump(acc.dupes, 'stop-hook: landing notice');
      if (dup.knownJobs.has(id)) bump(acc.dupes, 'stop-hook: landing notice AFTER agent already read landed state');
      if ((dup.notifiedJobs.get(id) || 0) > 1) bump(acc.dupes, 'stop-hook: landing notice repeated for same job');
      return;
    }
    bump(acc.dupes, text.includes('gate-watch') ? 'stop-hook: gate-watch' : 'stop-hook: other');
    return;
  }
  const status = TASK_STATUS_RE.exec(text);
  const taskId = TASK_ID_RE.exec(text);
  const state = status ? status[1] : 'none';
  bump(acc.dupes, `bg task: status ${state}`);
  if (taskId && dup.stoppedTasks.has(taskId[1]) && state === 'killed') {
    bump(acc.dupes, 'bg task: killed notice for a task the agent itself stopped');
  }
  if (taskId && dup.readTasks.has(taskId[1])) {
    bump(acc.dupes, 'bg task: notice for a task whose output the agent already read');
  }
  const probe = text.slice(0, NOOP_CHARS);
  if (probe.includes('MCP task') || probe.toLowerCase().includes('mcp task')) {
    bump(acc.dupes, 'bg task: MCP tool moved to background');
  }
}

function countLeadWakeModes(acc, texts) {
  for (const text of texts) {
    for (const match of String(text).matchAll(LEAD_WAKE_RE)) {
      if (match[1] === 'hook') acc.leadWakeMode.hook += 1;
      else acc.leadWakeMode.wait += 1;
    }
  }
}

// --- Corpus and per-file scan -------------------------------------------------------------------

function newAccumulator() {
  return {
    classes: new Map(CLASSES.map((name) => [name, blankStats()])),
    dupes: new Map(),
    backgroundedMcp: new Map(),
    leadWakeMode: { hook: 0, wait: 0 },
  };
}

function sinceEpochOf(dateText) {
  const parsed = new Date(`${dateText}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) throw new UsageError(`not a YYYY-MM-DD date: ${dateText}`);
  return parsed.getTime();
}

// The reference globs `<root>/*/*.jsonl`; this walks the same tree and skips every `subagents`
// directory (subagent transcripts are the one thing both references exclude), so the file set is
// the glob's, without depending on the tree's depth.
function listTranscripts(root, sinceEpoch) {
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      /* expected: an unreadable directory is skipped, exactly as a glob simply does not match it */
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'subagents') stack.push(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        /* expected: a transcript that vanished between readdir and stat is not a census input */
        continue;
      }
      if (stat.mtimeMs < sinceEpoch) continue;
      files.push(full);
    }
  }
  return files.sort();
}

function inWindow(timestamp, since, until) {
  if (!timestamp) return true; // the reference keeps a record with no timestamp
  const day = String(timestamp).slice(0, 10);
  if (since && day < since) return false;
  if (until && day > until) return false;
  return true;
}

async function scanTranscriptFile(file, acc, options) {
  let className = null;
  let stats = null;
  const seenMessageIds = new Set();
  const dup = newDupState();
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        /* expected: a malformed transcript line is skipped, as both reference scripts skip it */
        continue;
      }
      if (!record || typeof record !== 'object') continue;
      if (!inWindow(record.timestamp, options.since, options.until)) continue;

      if (record.type === 'assistant') {
        if (stats) accumulateAssistant(record, stats, seenMessageIds);
        collectToolUseFacts(record, dup);
        continue;
      }
      if (record.type !== 'user' && record.type !== 'attachment') continue;

      if (isWakeRecord(record)) {
        const text = wakeTextOf(record);
        if (text !== null) {
          if (stats) closeWake(acc, className, stats);
          className = null;
          stats = null;
          const next = classifyWakeText(text);
          if (next !== null) {
            className = next;
            stats = blankWakeStats();
          }
        }
      }
      const texts = tableBTexts(record);
      for (const text of texts) collectNoticeFacts(text, dup, acc);
      countLeadWakeModes(acc, toolResultTexts(record));
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  if (stats) closeWake(acc, className, stats);
}

function isUnreadableTranscript(error) {
  return Boolean(error) && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(error.code);
}

async function scanRoot(root, options) {
  const files = listTranscripts(root, sinceEpochOf(options.since));
  const acc = newAccumulator();
  for (const file of files) {
    try {
      await scanTranscriptFile(file, acc, options);
    } catch (error) {
      // HANDLE: the reference skips a transcript it cannot open; anything else is a real fault.
      if (!isUnreadableTranscript(error)) throw error;
    }
  }
  return { files: files.length, acc };
}

// --- Rendering ----------------------------------------------------------------------------------

function sortedObject(entries) {
  const out = {};
  for (const key of [...entries.keys()].sort()) out[key] = entries.get(key);
  return out;
}

function sortValueKeys(value) {
  if (Array.isArray(value)) return value.map(sortValueKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortValueKeys(value[key]);
    return out;
  }
  return value;
}

function jsonDocument(acc, meta) {
  const classes = {};
  for (const name of CLASSES) {
    const entry = acc.classes.get(name);
    classes[name] = {
      wakes: entry.wakes,
      inputPlusWrite: entry.inputPlusWrite,
      cacheRead: entry.cacheRead,
      output: entry.output,
      noop: entry.noop,
      tool: entry.tool,
      firstCtxSum: entry.firstCtxSum,
    };
  }
  return sortValueKeys({
    since: meta.since,
    until: meta.until,
    files: meta.files,
    classes,
    dupes: sortedObject(acc.dupes),
    backgroundedMcp: sortedObject(acc.backgroundedMcp),
    leadWakeMode: { ...acc.leadWakeMode },
  });
}

function padLeft(value, width) {
  return String(value).padStart(width, ' ');
}

function padRight(value, width) {
  return String(value).padEnd(width, ' ');
}

function millions(value, digits) {
  return (value / 1e6).toFixed(digits);
}

function percent(count, total) {
  return `${Math.round((100 * count) / Math.max(total, 1))}%`;
}

// Classes in descending cache-read order -- the reference's sort, and the order the census reads in.
// Array.prototype.sort is stable, so zero-wake classes keep the canonical class order.
function orderedClasses(acc) {
  return [...CLASSES].sort((a, b) => acc.classes.get(b).cacheRead - acc.classes.get(a).cacheRead);
}

function renderText(acc, meta) {
  const lines = [];
  lines.push(`files ${meta.files}`);
  lines.push([
    padRight('class', 26), padLeft('wakes', 7), padLeft('in+cw M', 9), padLeft('cacheRd M', 10),
    padLeft('out M', 8), padLeft('noop%', 6), padLeft('tool%', 6), padLeft('ctx/wake k', 9),
  ].join(' '));
  const totals = { wakes: 0, inputPlusWrite: 0, cacheRead: 0, output: 0 };
  for (const name of orderedClasses(acc)) {
    const entry = acc.classes.get(name);
    totals.wakes += entry.wakes;
    totals.inputPlusWrite += entry.inputPlusWrite;
    totals.cacheRead += entry.cacheRead;
    totals.output += entry.output;
    lines.push([
      padRight(name, 26),
      padLeft(entry.wakes, 7),
      padLeft(millions(entry.inputPlusWrite, 1), 9),
      padLeft(millions(entry.cacheRead, 1), 10),
      padLeft(millions(entry.output, 2), 8),
      padLeft(percent(entry.noop, entry.wakes), 6),
      padLeft(percent(entry.tool, entry.wakes), 6),
      padLeft(Math.round(entry.firstCtxSum / Math.max(entry.wakes, 1) / 1e3), 9),
    ].join(' '));
  }
  lines.push(`TOTAL wakes ${totals.wakes} in+cw ${millions(totals.inputPlusWrite, 1)}M `
    + `cacheRead ${millions(totals.cacheRead, 1)}M out ${millions(totals.output, 2)}M`);
  lines.push('');
  lines.push('dupes (duplicate-notice counters: was the fact already known when the notice arrived?)');
  const dupes = sortedObject(acc.dupes);
  for (const key of Object.keys(dupes)) lines.push(`${padLeft(dupes[key], 6)}  ${key}`);
  lines.push('');
  lines.push(`lead-wake-mode "lead_wake":"hook" ${acc.leadWakeMode.hook} · "lead_wake":"wait" ${acc.leadWakeMode.wait}`);
  lines.push('backgrounded MCP notifications by tool');
  const mcp = sortedObject(acc.backgroundedMcp);
  for (const key of Object.keys(mcp)) lines.push(`${padLeft(mcp[key], 6)}  ${key}`);
  return `${lines.join('\n')}\n`;
}

// --- CLI ----------------------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, since: DEFAULT_SINCE, until: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--root' || arg === '--since' || arg === '--until') {
      const value = argv[index + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--root') options.root = value;
      if (arg === '--since') {
        if (!DATE_RE.test(value)) throw new UsageError(`--since needs YYYY-MM-DD, got ${value}`);
        options.since = value;
      }
      if (arg === '--until') {
        if (!DATE_RE.test(value)) throw new UsageError(`--until needs YYYY-MM-DD, got ${value}`);
        options.until = value;
      }
      continue;
    }
    throw new UsageError(`unknown argument ${arg}`);
  }
  return options;
}

async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`${error.message}\n`);
    return 1;
  }
  if (!fs.existsSync(options.root) || !fs.statSync(options.root).isDirectory()) {
    stderr.write(`--root is not a directory: ${options.root}\n`);
    return 1;
  }
  const { files, acc } = await scanRoot(options.root, options);
  const meta = { since: options.since, until: options.until, files };
  stdout.write(options.json ? `${JSON.stringify(jsonDocument(acc, meta), null, 2)}\n` : renderText(acc, meta));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`${(error && error.stack) || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  CLASSES,
  DEFAULT_ROOT,
  DEFAULT_SINCE,
  main,
  parseArgs,
  classifyWakeText,
  textOfMessage,
  isWakeRecord,
  isQueuedCommand,
  wakeTextOf,
  collectNoticeFacts,
  countLeadWakeModes,
  listTranscripts,
  scanTranscriptFile,
  scanRoot,
  jsonDocument,
  renderText,
  newAccumulator,
  newDupState,
};
