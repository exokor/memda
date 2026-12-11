'use strict';

let dsmlCallSeq = 0;

const DSML_MARKER = '(?:[|｜]\\s*){1,2}DSML\\s*(?:[|｜]\\s*){1,2}';
const DSML_OPEN = `<\\s*${DSML_MARKER}\\s*`;
const DSML_CLOSE = `<\\/\\s*${DSML_MARKER}\\s*`;
const DSML_TOOL_CALLS_START_RE = new RegExp(`${DSML_OPEN}tool_calls\\s*>`, 'i');
const DSML_TOOL_CALLS_RE = new RegExp(`${DSML_OPEN}tool_calls\\s*>[\\s\\S]*?${DSML_CLOSE}tool_calls\\s*>`, 'gi');
const DSML_INVOKE_RE = new RegExp(`${DSML_OPEN}invoke\\s+([^>]*)>([\\s\\S]*?)${DSML_CLOSE}invoke\\s*>`, 'gi');
const DSML_PARAMETER_RE = new RegExp(`${DSML_OPEN}parameter\\s+([^>]*)>([\\s\\S]*?)${DSML_CLOSE}parameter\\s*>`, 'gi');
const DSML_ANY_TOOL_MARKUP_RE = new RegExp(`${DSML_OPEN}(?:tool_calls|invoke|parameter)\\b|${DSML_CLOSE}(?:tool_calls|invoke|parameter)\\b|invoke\\s+name=|tool_calls\\s*>`, 'i');
const ATTR_RE = /([A-Za-z_][A-Za-z0-9_-]*)="([^"]*)"/g;

function parseAttrs(text = '') {
  const attrs = {};
  for (const match of String(text).matchAll(ATTR_RE)) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

function coerceValue(value, attrs = {}) {
  const raw = String(value ?? '');
  const stringAttr = String(attrs.string ?? '').trim().toLowerCase();
  if (stringAttr === 'true') return raw;

  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (stringAttr === 'false' && trimmed) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  return value;
}

// Index maximal prose-run candidates and syntactic block boundary positions
// without carrying Markdown state. The forward scanner owns fence state and raw
// DSML skipping; a later opener consults only a successor, never a predecessor.
// The scanner recognizes LF and CRLF line endings; it deliberately does not
// claim CR-only CommonMark line-ending support.
function inlineRunIndex(text) {
  const runs = new Map();
  const boundaries = [];
  let lineStart = 0;
  while (lineStart < text.length) {
    const lineEnd = text.indexOf('\n', lineStart);
    const end = lineEnd < 0 ? text.length : lineEnd;
    const line = text.slice(lineStart, end);
    const inspectedLine = line.endsWith('\r') ? line.slice(0, -1) : line;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(inspectedLine);
    const suffix = fenceMatch ? inspectedLine.slice(fenceMatch[0].length) : '';
    if (fenceMatch && !(fenceMatch[1][0] === '`' && suffix.includes('`'))) {
      boundaries.push(lineStart);
    } else if (/^ {0,3}(?:> ?)+/.test(inspectedLine)) {
      boundaries.push(lineStart);
    } else {
      for (const match of inspectedLine.matchAll(/`+/g)) {
        const start = lineStart + match.index;
        const length = match[0].length;
        if (!runs.has(length)) runs.set(length, []);
        runs.get(length).push(start);
      }
    }
    lineStart = lineEnd < 0 ? text.length : lineEnd + 1;
  }
  return { runs, boundaries };
}

function firstAfter(values, position) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (values[mid] <= position) low = mid + 1;
    else high = mid;
  }
  return values[low];
}

function nextInlineCloser(index, length, inlineIndex) {
  const closer = firstAfter(inlineIndex.runs.get(length) || [], index);
  if (closer === undefined) return null;
  const boundary = firstAfter(inlineIndex.boundaries, index);
  return boundary !== undefined && boundary < closer ? null : closer;
}

function advanceMarkdown(text, from, to, state, inlineIndex) {
  let index = from;
  while (index < to) {
    if (state.atLineStart) {
      const lineEnd = text.indexOf('\n', index);
      const end = lineEnd < 0 ? text.length : lineEnd;
      const line = text.slice(index, end);
      const inspectedLine = line.endsWith('\r') ? line.slice(0, -1) : line;
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(inspectedLine);
      if (state.fence) {
        if (fenceMatch && fenceMatch[1][0] === state.fence.char && fenceMatch[1].length >= state.fence.length
          && /^[ \t]*$/.test(inspectedLine.slice(fenceMatch[0].length))) state.fence = null;
        index = Math.min(to, lineEnd < 0 ? end : lineEnd + 1);
        state.atLineStart = index > 0 && text[index - 1] === '\n';
        state.quoted = false;
        continue;
      }
      const suffix = fenceMatch ? inspectedLine.slice(fenceMatch[0].length) : '';
      if (fenceMatch && !(fenceMatch[1][0] === '`' && suffix.includes('`'))) {
        state.fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
        state.inline = null;
        index = Math.min(to, lineEnd < 0 ? end : lineEnd + 1);
        state.atLineStart = index > 0 && text[index - 1] === '\n';
        state.quoted = false;
        continue;
      }
      state.quoted = /^ {0,3}(?:> ?)+/.test(inspectedLine);
      if (state.quoted) {
        state.inline = null;
        index = Math.min(to, lineEnd < 0 ? end : lineEnd + 1);
        state.atLineStart = index > 0 && text[index - 1] === '\n';
        continue;
      }
      state.atLineStart = false;
    }
    if (state.fence || state.quoted) {
      while (index < to && text[index] !== '\n') index += 1;
      if (index < to && text[index] === '\n') {
        index += 1;
        state.atLineStart = true;
        state.quoted = false;
      } else state.atLineStart = false;
      continue;
    }
    const char = text[index];
    if (char === '\n') {
      state.atLineStart = true;
      state.quoted = false;
      index += 1;
    } else if (char === '`') {
      let end = index + 1;
      while (end < to && text[end] === '`') end += 1;
      if (state.inline) {
        if (state.inline.end === index) state.inline = null;
      } else {
        const closer = nextInlineCloser(index, end - index, inlineIndex);
        if (closer !== null) state.inline = { end: closer };
      }
      index = end;
    } else index += 1;
  }
}

function eligibleDsmlToolCallBlocks(content) {
  const text = typeof content === 'string' ? content : '';
  const blocks = [];
  let incompleteStart = -1;
  let hasMarkup = false;
  const markup = new RegExp(DSML_ANY_TOOL_MARKUP_RE.source, 'gi');
  const starts = new RegExp(DSML_TOOL_CALLS_START_RE.source, 'iy');
  const state = { atLineStart: true, quoted: false, fence: null, inline: null };
  const inlineIndex = inlineRunIndex(text);
  let cursor = 0;
  let match;

  while ((match = markup.exec(text))) {
    const start = match.index;
    advanceMarkdown(text, cursor, start, state, inlineIndex);
    cursor = start;
    if (state.fence || state.quoted || state.inline !== null) continue;
    hasMarkup = true;
    starts.lastIndex = start;
    const opening = starts.exec(text);
    if (!opening) continue;
    DSML_TOOL_CALLS_RE.lastIndex = start;
    const complete = DSML_TOOL_CALLS_RE.exec(text);
    if (!complete || complete.index !== start) {
      incompleteStart = start;
      break;
    }
    blocks.push({ start, end: start + complete[0].length, block: complete[0] });
    markup.lastIndex = start + complete[0].length;
    cursor = start + complete[0].length;
    state.atLineStart = cursor > 0 && text[cursor - 1] === '\n';
    state.quoted = false;
    state.inline = null;
  }
  return { text, blocks, incompleteStart, hasMarkup };
}

function parseDsmlBlock(block, toolCalls) {
  for (const invokeMatch of block.matchAll(DSML_INVOKE_RE)) {
    const invokeAttrs = parseAttrs(invokeMatch[1]);
    const name = invokeAttrs.name;
    if (!name) continue;

    const input = {};
    for (const paramMatch of invokeMatch[2].matchAll(DSML_PARAMETER_RE)) {
      const paramAttrs = parseAttrs(paramMatch[1]);
      const paramName = paramAttrs.name;
      if (!paramName) continue;
      input[paramName] = coerceValue(paramMatch[2], paramAttrs);
    }
    toolCalls.push({ id: `call_dsml_${++dsmlCallSeq}`, name, input });
  }
}

function parseDsmlToolCallBlocks(content) {
  const eligible = eligibleDsmlToolCallBlocks(content);
  if (!eligible.blocks.length) {
    return { content, toolCalls: [] };
  }

  const toolCalls = [];
  let cursor = 0;
  let withoutToolBlocks = '';
  for (const block of eligible.blocks) {
    withoutToolBlocks += eligible.text.slice(cursor, block.start);
    parseDsmlBlock(block.block, toolCalls);
    cursor = block.end;
  }
  withoutToolBlocks += eligible.text.slice(cursor);

  return {
    content: withoutToolBlocks.trim() || null,
    toolCalls,
  };
}

function firstDefined(input, keys) {
  for (const key of keys) {
    if (input[key] != null && input[key] !== '') return input[key];
  }
  return undefined;
}

function assignAlias(input, canonical, aliases) {
  if (input[canonical] != null && input[canonical] !== '') return;
  const value = firstDefined(input, aliases);
  if (value !== undefined) input[canonical] = value;
}

function normalizeEditAliases(edit) {
  if (!edit || typeof edit !== 'object') return edit;
  const normalized = { ...edit };
  assignAlias(normalized, 'old_string', ['oldString', 'old', 'find']);
  assignAlias(normalized, 'new_string', ['newString', 'new', 'replace']);
  assignAlias(normalized, 'replace_all', ['replaceAll', 'replace_all']);
  return normalized;
}

function commandBasename(command) {
  const text = String(command || '').trim();
  if (!text) return '';
  return text.split(/\s+/)[0].split(/[\\/]/).pop().toLowerCase();
}

function looksLikeShellScript(text) {
  const script = String(text || '');
  if (!script) return false;
  return /<<\s*['"]?[A-Za-z0-9_ -]+['"]?/.test(script)
    || /(^|\n)\s*cat\s+>\s+\S+/.test(script)
    || /(^|\n)\s*(cd|mkdir|cp|mv|rm|touch|npm|node|python3?|git|curl)\b[\s\S]*(\|\||&&|[<>])/.test(script)
    || /(^|\n)\s*(for|while)\s+.+;\s*do\b/.test(script);
}

function normalizeRunShellInput(input) {
  if (!input || typeof input !== 'object') return input;
  const normalized = { ...input };
  const commandName = commandBasename(normalized.command);
  const args = Array.isArray(normalized.args) ? normalized.args : [];
  if (args.length >= 2 && args[0] === '-c' && typeof args[1] === 'string') {
    const script = args[1];
    const shellCommands = new Set(['sh', 'bash', 'zsh', 'fish']);
    const interpreters = new Set(['python', 'python3', 'node', 'ruby', 'perl']);
    if (shellCommands.has(commandName) || (interpreters.has(commandName) && looksLikeShellScript(script))) {
      normalized.command = script;
      delete normalized.args;
    }
  }
  return normalized;
}

function normalizeToolCall(call) {
  const input = call && typeof call.input === 'object' && call.input !== null ? { ...call.input } : {};
  let name = call?.name;

  assignAlias(input, 'file_path', ['filePath', 'filepath', 'file', 'filename']);
  assignAlias(input, 'old_string', ['oldString', 'old', 'find']);
  assignAlias(input, 'new_string', ['newString', 'new', 'replace']);
  assignAlias(input, 'replace_all', ['replaceAll']);
  assignAlias(input, 'max_bytes', ['maxBytes', 'maxbytes']);
  assignAlias(input, 'timeout_ms', ['timeoutMs', 'timeout']);

  if (Array.isArray(input.edits)) {
    input.edits = input.edits.map(normalizeEditAliases);
  }

  if (input.path && !input.directory) input.directory = input.path;
  if ((name === 'read_file' || name === 'write_file' || name === 'edit_file' || name === 'multi_edit') && input.path && !input.file_path) {
    input.file_path = input.path;
  }
  if (name === 'list_directory' && input.path && !input.directory) {
    input.directory = input.path;
  }
  if (name === 'grep_files' && input.query && !input.pattern) {
    input.pattern = input.query;
  }

  // DeepSeek occasionally emits a file-glob request as `search_files` with
  // OpenCode-style `{ path, pattern, recursive }` args. Memda's `search_files`
  // is Spotlight query based, so run the user's intended filesystem glob.
  if (name === 'search_files' && !input.query && input.pattern) {
    name = 'glob';
  }

  if (name === 'glob') {
    if (!input.pattern) input.pattern = input.query || '*';
    delete input.query;
  } else if (name === 'search_files') {
    if (!input.query && input.pattern) input.query = input.pattern;
  }

  if (name === 'run_shell') {
    const shellInput = normalizeRunShellInput(input);
    for (const key of Object.keys(input)) delete input[key];
    Object.assign(input, shellInput);
  }

  delete input.path;
  delete input.recursive;

  return {
    ...call,
    name,
    input,
  };
}

function stripDsmlToolMarkup(content) {
  const eligible = eligibleDsmlToolCallBlocks(content);
  if (!eligible.text) return content;
  let cursor = 0;
  let stripped = '';
  for (const block of eligible.blocks) {
    stripped += eligible.text.slice(cursor, block.start);
    cursor = block.end;
  }
  stripped += eligible.incompleteStart >= 0
    ? eligible.text.slice(cursor, eligible.incompleteStart)
    : eligible.text.slice(cursor);
  return stripped.trim() || null;
}

function hasTextToolCallMarkup(content) {
  const eligible = eligibleDsmlToolCallBlocks(content);
  return eligible.hasMarkup;
}

function extractTextToolCalls(response = {}) {
  const existing = Array.isArray(response.toolCalls) ? response.toolCalls : [];

  const parsed = parseDsmlToolCallBlocks(response.content);
  if (!parsed.toolCalls.length) {
    if (!hasTextToolCallMarkup(response.content)) return response;
    return {
      ...response,
      content: stripDsmlToolMarkup(response.content),
      toolCalls: existing.map(normalizeToolCall),
      textToolCallFormat: 'dsml_incomplete',
      recoveredTextToolCalls: [],
      incompleteTextToolCallMarkup: true,
    };
  }
  const parsedToolCalls = parsed.toolCalls.map(normalizeToolCall);

  return {
    ...response,
    content: parsed.content,
    toolCalls: existing.map(normalizeToolCall).concat(parsedToolCalls),
    stopReason: response.stopReason === 'end_turn' ? 'tool_use' : (response.stopReason || 'tool_use'),
    textToolCallFormat: 'dsml',
    recoveredTextToolCalls: parsedToolCalls,
  };
}

function recoverAllowedTextToolCalls(response = {}, tools = []) {
  const parsed = extractTextToolCalls(response);
  if (!parsed?.textToolCallFormat) return parsed;

  const allowedToolNames = new Set((Array.isArray(tools) ? tools : [])
    .map((tool) => tool?.name)
    .filter(Boolean));
  const recovered = Array.isArray(parsed.recoveredTextToolCalls) ? parsed.recoveredTextToolCalls : [];
  const recoveredIds = new Set(recovered.map((call) => call.id).filter(Boolean));
  const allowedRecovered = recovered.filter((call) => allowedToolNames.has(call.name));
  const droppedRecovered = recovered.filter((call) => !allowedToolNames.has(call.name));
  const recoveredActionTool = allowedRecovered.some((call) => call.name && call.name !== 'think');
  const nativeCalls = (Array.isArray(parsed.toolCalls) ? parsed.toolCalls : [])
    .filter((call) => !call?.id || !recoveredIds.has(call.id))
    .filter((call) => !(recoveredActionTool && call?.name === 'think'));
  const toolCalls = nativeCalls.concat(allowedRecovered);

  return {
    ...parsed,
    content: parsed.content,
    toolCalls,
    recoveredTextToolCalls: allowedRecovered,
    droppedTextToolCalls: droppedRecovered,
    stopReason: toolCalls.length > 0 ? parsed.stopReason : (response.stopReason || 'end_turn'),
  };
}

module.exports = {
  extractAllowedTextToolCalls: recoverAllowedTextToolCalls,
  extractTextToolCalls,
  hasTextToolCallMarkup,
  parseDsmlToolCallBlocks,
  normalizeParsedTextToolCall: normalizeToolCall,
  normalizeToolCall,
  recoverAllowedTextToolCalls,
};
