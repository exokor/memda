'use strict';
// Streaming projection for records too large for raw-history-block's small-record
// classifier.  The index contains addresses and short discriminator scalars only;
// user-visible string bytes are decoded again for the requested logical block.
const fs = require('node:fs');
const {classifyCodexUserText} = require('./session-history');
const { MAX_TYPED_TRANSPORT_CHARS, normalizeVisibleToolOutput } = require('./codex-visible-tool-output');
const { _internal: { normalizeCellOutput, execScript } } = require('./codex-history-terminal-renderer');
const { PREVIEW_ENTRIES, DiffScan, digits, rowText, sortedModels } = require('./codex-file-change');
const CHUNK = 8192;
const MAX_DEPTH = 96;
const MAX_FIELDS = 4096;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 512 * 1024;
const MAX_CHECKPOINTS = 64;
// A rendered (folded) tool output decodes this many bytes of its field for the visible head and scans
// at most FOLD_SCAN_BYTES source bytes of the field to count the lines it hides.
const FOLD_HEAD_BYTES = 16 * 1024;
const FOLD_SCAN_BYTES = 4 * 1024 * 1024;
// An items-lane cell shows the last TAIL_LINES lines of an output. A line is decoded up to TAIL_LINE_BYTES
// of its text (a wider line is clipped to the screen anyway); when the scan bound is hit first, the tail is
// decoded from the last TAIL_WINDOW_BYTES of source.
const TAIL_LINES = 3;
const TAIL_LINE_BYTES = 4096;
const TAIL_WINDOW_BYTES = 16 * 1024;
const CHECKPOINT_BYTES = 24;
const cache = new Map();
// Records that failed to index, by the same key: a block that holds a later part of an unreadable record
// must not scan it again (each scan reads the record up to the failure). Only the code and message are kept.
const MAX_FAILED_ENTRIES = 64;
const failed = new Map();
let cacheBytes = 0;
const checkpointLru = [];
const cachedFields = new WeakSet();
function retryable(code, message) {
  const error = new Error(message);
  error.code = code;
  error.retryable = true;
  return error;
}
function cancelled(shouldCancel) {
  if (shouldCancel?.())
    throw retryable('CTM_READ_POOL_REQUEST_CANCELLED', 'transcript history read cancelled');
}
function readExact(fd, position, length, fileOps) {
  const out = Buffer.alloc(length);
  const n = fileOps.readSync(fd, out, 0, length, position);
  if (n !== length)
    throw retryable('CTM_HISTORY_SOURCE_CHANGED', 'source changed during semantic projection');
  return out;
}
class Reader {
  constructor(fd, start, end, fileOps, shouldCancel) {
    this.fd = fd;
    this.start = start;
    this.end = end;
    this.fileOps = fileOps;
    this.shouldCancel = shouldCancel;
    this.base = -1;
    this.buf = Buffer.alloc(0);
  }
  byte(pos) {
    if (pos < this.start || pos >= this.end)
      return -1;
    if (pos < this.base || pos >= this.base + this.buf.length) {
      cancelled(this.shouldCancel);
      this.base = pos;
      this.buf = readExact(this.fd, pos, Math.min(CHUNK, this.end - pos), this.fileOps);
    }
    return this.buf[pos - this.base];
  }
  slice(pos, length) {
    const out = Buffer.alloc(Math.max(0, Math.min(length, this.end - pos)));
    for (let i = 0; i < out.length; i += 1)
      out[i] = this.byte(pos + i);
    return out;
  }
}
function isSpace(c) {
  return c === 9 || c === 10 || c === 13 || c === 32;
}
// Dots delimit structural segments, never characters inside an object key.
// Escape the escape marker first so literal '~1' and '.' stay distinct.
function pathKey(segments) {
  return segments.map(segment => String(segment).replaceAll('~', '~0').replaceAll('.', '~1')).join('.');
}
function decodeShort(reader, start, end, limit = 4096) {
  if (end - start > limit)
    return null;
  return readExact(reader.fd, start, end - start, reader.fileOps).toString('utf8');
}
function scanString(reader, pos) {
  const contentStart = pos + 1;
  pos += 1;
  while (pos < reader.end) {
    const c = reader.byte(pos);
    if (c === 34)
      return {
        start: contentStart,
        end: pos,
        next: pos + 1
      };
    if (c === 92) {
      const next = reader.byte(pos + 1);
      if (next === 117) {
        for (let i = 2; i < 6; i += 1)
          if (!/[0-9a-fA-F]/.test(String.fromCharCode(reader.byte(pos + i))))
            throw retryable('CTM_CODEX_JSON_INVALID', 'invalid JSON unicode escape');
        pos += 6;
        continue;
      }
      if (![
          34,
          92,
          47,
          98,
          102,
          110,
          114,
          116
        ].includes(next))
        throw retryable('CTM_CODEX_JSON_INVALID', 'invalid JSON escape');
      pos += 2;
      continue;
    }
    if (c < 32)
      throw retryable('CTM_CODEX_JSON_INVALID', 'invalid JSON string');
    pos += 1;
  }
  throw retryable('CTM_CODEX_JSON_INVALID', 'unterminated JSON string');
}
// `admitPath` (a record index: `admission`) names the fields stored; without it every field is stored,
// which is what the typed-transport spool needs when it indexes decoded tool output (not a Codex record).
const ADMIT_ALL = () => ({ store: true, descend: true });
function scanRecord(fd, recordStart, recordEnd, fileOps, shouldCancel, admitPath = ADMIT_ALL) {
  const reader = new Reader(fd, recordStart, recordEnd, fileOps, shouldCancel);
  const fields = [];
  let metadataBytes = 0;
  const admit = bytes => {
    metadataBytes += bytes;
    if (metadataBytes > MAX_METADATA_BYTES)
      throw retryable('CTM_CODEX_METADATA_LIMIT', 'Codex record metadata exceeds limit');
  };
  const stack = [{
      kind: 'root',
      state: 'value',
      path: [],
      index: 0,
      skip: false
    }];
  let pos = recordStart;
  // Only the fields an ADMITTED pattern names are stored and counted (see ADMITTED above selected()).
  // A frame under a path no pattern reaches is `skip`: its subtree is still parsed for validity and depth,
  // but no path is built and nothing is admitted.  `childFor` is the admission of the value now being read.
  const childFor = frame => {
    if (frame.skip) return { path: null, store: false, descend: false };
    const path = frame.kind === 'object' ? [...frame.path, frame.key]
      : frame.kind === 'array' ? [...frame.path, String(frame.index)] : [];
    return { path, ...admitPath(path) };
  };
  const advance = frame => {
    if (frame.kind === 'object')
      frame.state = 'comma';
    else if (frame.kind === 'array') {
      frame.index += 1;
      frame.state = 'comma';
    } else
      frame.state = 'done';
  };
  const add = (path, token) => {
    if (fields.length >= MAX_FIELDS)
      throw retryable('CTM_CODEX_METADATA_LIMIT', 'Codex record has too many fields');
    const joined = pathKey(path);
    admit(32 + Buffer.byteLength(joined));
    const field = {
      path: joined,
      ...token
    };
    fields.push(field);
    return field;
  };
  while (pos < recordEnd) {
    cancelled(shouldCancel);
    let c = reader.byte(pos);
    if (isSpace(c)) {
      pos += 1;
      continue;
    }
    const frame = stack.at(-1);
    if (c === 125 || c === 93) {
      if (c === 125 && frame.kind !== 'object' || c === 93 && frame.kind !== 'array' || !(frame.kind === 'object' && (frame.state === 'keyOrEnd' || frame.state === 'comma') || frame.kind === 'array' && (frame.state === 'valueOrEnd' || frame.state === 'comma')))
        throw retryable('CTM_CODEX_JSON_INVALID', 'unexpected JSON close');
      stack.pop();
      frame.field && (frame.field.end = pos + 1);
      if (!stack.length)
        throw retryable('CTM_CODEX_JSON_INVALID', 'unexpected JSON close');
      advance(stack.at(-1));
      pos += 1;
      continue;
    }
    if (c === 44) {
      if (frame.state !== 'comma')
        throw retryable('CTM_CODEX_JSON_INVALID', 'unexpected JSON comma');
      frame.state = frame.kind === 'object' ? 'key' : 'value';
      pos += 1;
      continue;
    }
    if (c === 58) {
      if (frame.kind !== 'object' || frame.state !== 'colon')
        throw retryable('CTM_CODEX_JSON_INVALID', 'unexpected JSON colon');
      frame.state = 'value';
      pos += 1;
      continue;
    }
    if (c === 34) {
      const token = scanString(reader, pos);
      pos = token.next;
      if (frame.kind === 'object' && (frame.state === 'keyOrEnd' || frame.state === 'key')) {
        if (token.end - token.start > 1024)
          throw retryable('CTM_CODEX_METADATA_LIMIT', 'Codex object key too large');
        const key = reader.slice(token.start, token.end - token.start).toString('utf8');
        try {
          frame.key = JSON.parse(`"${ key }"`);
        } catch {
          throw retryable('CTM_CODEX_JSON_INVALID', 'invalid JSON key');
        }
        frame.keys ||= new Set();
        if (frame.keys.has(frame.key))
          throw retryable('CTM_CODEX_JSON_INVALID', 'duplicate JSON object key');
        frame.keys.add(frame.key);
        frame.state = 'colon';
      } else {
        if (![
            'value',
            'valueOrEnd'
          ].includes(frame.state))
          throw retryable('CTM_CODEX_JSON_INVALID', 'unexpected JSON string');
        const child = childFor(frame);
        if (child.store)
          add(child.path, token);
        advance(frame);
      }
      continue;
    }
    if (c === 123 || c === 91) {
      if (![
          'value',
          'valueOrEnd'
        ].includes(frame.state))
        throw retryable('CTM_CODEX_JSON_INVALID', 'unexpected JSON container');
      const child = childFor(frame);
      let field;
      if (child.store) {
        admit(64 + Buffer.byteLength(pathKey(child.path)));
        field = add(child.path, {
          start: pos,
          end: null,
          container: true
        });
      }
      stack.push({
        kind: c === 123 ? 'object' : 'array',
        state: c === 123 ? 'keyOrEnd' : 'valueOrEnd',
        path: child.path,
        index: 0,
        skip: !child.descend,
        field
      });
      if (stack.length > MAX_DEPTH)
        throw retryable('CTM_CODEX_DEPTH_LIMIT', 'Codex record nesting exceeds limit');
      pos += 1;
      continue;
    }
    if (![
        'value',
        'valueOrEnd'
      ].includes(frame.state))
      throw retryable('CTM_CODEX_JSON_INVALID', 'unexpected JSON scalar');
    const start = pos;
    while (pos < recordEnd && !isSpace(reader.byte(pos)) && ![
        44,
        93,
        125
      ].includes(reader.byte(pos))) {
      pos += 1;
      if (pos - start > 1024)
        throw retryable('CTM_CODEX_METADATA_LIMIT', 'Codex numeric scalar exceeds projection limit');
    }
    const raw = reader.slice(start, pos - start).toString('ascii');
    if (!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(raw))
      throw retryable('CTM_CODEX_JSON_INVALID', 'invalid JSON scalar');
    const child = childFor(frame);
    if (child.store)
      add(child.path, {
        start,
        end: pos,
        scalar: true
      });
    advance(frame);
  }
  if (stack.length !== 1 || stack[0].state !== 'done')
    throw retryable('CTM_CODEX_JSON_INVALID', 'incomplete JSON value');
  return {
    fields,
    bytes: metadataBytes
  };
}
function descriptorValue(reader, field) {
  if (!field || field.scalar || field.container)
    return null;
  const raw = decodeShort(reader, field.start, field.end);
  if (raw == null)
    return null;
  try {
    return JSON.parse(`"${ raw }"`);
  } catch {
    return null;
  }
}
function values(index, reader, path) {
  return index.fields.filter(field => field.path === path).map(field => ({
    field,
    value: descriptorValue(reader, field)
  }));
}
function one(index, reader, path) {
  return values(index, reader, path)[0]?.value;
}
// The command the small path draws is `commandText(item.command || item.parsed_cmd)`: the first of the two
// that is truthy, an array's elements joined by a space, a string as it is. Only a string or an array is
// carried (a number or object command draws nothing here).
function foldedCommandFields(index, reader) {
  for (const name of ['command', 'parsed_cmd']) {
    const field = index.fields.find(f => f.path === `payload.item.${ name }`);
    if (!field) continue;
    if (field.container)
      return reader.byte(field.start) === 91 ? index.fields.filter(f => new RegExp(`^payload\\.item\\.${ name }\\.\\d+$`).test(f.path)) : [];
    if (field.scalar) {
      if (['null', 'false', '0'].includes(decodeShort(reader, field.start, field.end))) continue;
      return [];
    }
    if (field.end > field.start) return [field];
  }
  return [];
}
// The text fields of an array-valued tool output whose elements are exactly {type: 'input_text', text: <string>},
// the shape normalizeVisibleToolOutput unwraps, so the visible output is those texts joined by a newline.
// Any other array stays a container (its raw fragments).
function arrayOutputParts(index, reader, container) {
  if (!container.container || reader.byte(container.start) !== 91) return {};
  const prefix = `${ container.path }.`;
  const below = index.fields.filter(f => f.path.startsWith(prefix));
  const elements = below.filter(f => /^\d+$/.test(f.path.slice(prefix.length)));
  if (!elements.length) return {};
  const parts = [];
  for (const element of elements) {
    const own = `${ element.path }.`;
    const keys = below.filter(f => f.path.startsWith(own));
    const type = keys.find(f => f.path === `${ own }type`);
    const text = keys.find(f => f.path === `${ own }text`);
    if (!element.container || keys.length !== 2 || !type || !text || type.container || type.scalar || text.container || text.scalar
        || descriptorValue(reader, type) !== 'input_text') return {};
    parts.push(text);
  }
  return { parts };
}
// `exit_code` and `duration` of a CommandExecution item as the JSON values the small path reads, so the block
// reader derives the status row with the small path's own conversion.
function jsonScalar(reader, field) {
  if (!field || field.container) return undefined;
  if (!field.scalar) return descriptorValue(reader, field);
  try {
    return JSON.parse(decodeShort(reader, field.start, field.end));
  } catch {
    return undefined; // expected: the grammar scan admitted this scalar; an unreadable one draws no status
  }
}
function commandStatusItem(index, reader) {
  const at = path => index.fields.find(f => f.path === `payload.item.${ path }`);
  const item = { exit_code: jsonScalar(reader, at('exit_code')), status: jsonScalar(reader, at('status')) };
  const duration = at('duration');
  if (duration && !duration.container) item.duration = jsonScalar(reader, duration);
  else if (duration && reader.byte(duration.start) === 123) {
    item.duration = {};
    for (const key of ['secs', 'seconds', 'nanos', 'nanoseconds']) {
      const field = at(`duration.${ key }`);
      if (field) item.duration[key] = jsonScalar(reader, field);
    }
  }
  return item;
}
// The paths the index admits (stores and counts) for ANY record.  Everything selected() below and
// the helpers above (foldedCommandFields, arrayOutputParts, commandStatusItem, firstRecordHeader) read must
// be named here, and nothing else: a record's fields are indexed before its type is known, so the rule
// cannot depend on the type.  '*' is any one segment.  A field that matches a pattern is stored; the
// containers on the way to it are only walked.  selected() and this table must change together.
const ADMITTED = [
  // the discriminators
  'type', 'payload.type', 'payload.role', 'payload.name', 'payload.history_mode', 'payload.item.type',
  // the session's working directory (the first record), a turn's end time and duration (task_complete)
  'payload.cwd', 'payload.completed_at', 'payload.duration_ms',
  // an interrupted turn (turn_aborted) and a turn that ended in an error (task_complete): the red notice row
  'payload.reason', 'payload.error.message',
  // message text (response_item message, UserMessage/AgentMessage items, agent_message events)
  ...['payload.content', 'payload.message.content', 'payload.item.content'].flatMap(prefix => [
    prefix, `${ prefix }.*`, `${ prefix }.*.type`, `${ prefix }.*.text`, `${ prefix }.*.input_text`,
  ]),
  'payload.message',
  // tool calls and their outputs; an array output is read down to its elements' own keys (arrayOutputParts)
  'payload.arguments', 'payload.input', 'payload.action.command', 'payload.action.command.*',
  'payload.summary.*.type', 'payload.summary.*.text',
  ...['payload.output', 'payload.item.output'].flatMap(prefix => [prefix, `${ prefix }.*`, `${ prefix }.*.*`]),
  // completed items
  'payload.item.arguments', 'payload.item.error.message',
  'payload.item.summary_text', 'payload.item.summary_text.*',
  'payload.item.command', 'payload.item.command.*', 'payload.item.parsed_cmd', 'payload.item.parsed_cmd.*',
  'payload.item.formatted_output', 'payload.item.aggregated_output', 'payload.item.stdout', 'payload.item.stderr',
  'payload.item.exit_code', 'payload.item.duration', 'payload.item.duration.secs', 'payload.item.duration.seconds',
  'payload.item.duration.nanos', 'payload.item.duration.nanoseconds',
  // a paginated rollout's McpToolCall: its status, name and the text blocks of its result
  // a FileChange: its files are the keys of `changes`, each admitted down to the fields its preview reads
  'payload.item.changes', 'payload.item.changes.*', 'payload.item.changes.*.type', 'payload.item.changes.*.content',
  'payload.item.changes.*.unified_diff', 'payload.item.changes.*.move_path',
  'payload.item.status', 'payload.item.server', 'payload.item.tool', 'payload.item.result.isError',
  'payload.item.result.content', 'payload.item.result.content.*', 'payload.item.result.content.*.type', 'payload.item.result.content.*.text',
].map(pattern => pattern.split('.'));
const sameSegment = (pattern, segment) => pattern === '*' || pattern === segment;
// `store`: this exact path is admitted.  `descend`: a longer admitted path lies below it.
function admission(segments) {
  let store = false; let descend = false;
  for (const pattern of ADMITTED) {
    if (pattern.length < segments.length || !segments.every((segment, at) => sameSegment(pattern[at], segment))) continue;
    if (pattern.length === segments.length) store = true; else descend = true;
  }
  return { store, descend };
}
// `lane` 'items' (a paginated rollout): only item records are drawn, so a response_item, compacted,
// event_msg user_message / agent_message (and every other record kind) selects nothing, whatever its size.
function selected(index, reader, fold = false, lane = 'legacy') {
  const type = one(index, reader, 'type');
  const payloadType = one(index, reader, 'payload.type');
  if (lane === 'items' && !(type === 'event_msg' && payloadType === 'item_completed'))
    return [];
  const role = one(index, reader, 'payload.role');
  const pickPrefix = (prefix, allowed = null, outRole = 'system') => index.fields.filter(field => new RegExp(`^${ prefix.replaceAll('.', '\\.') }\\.\\d+\\.(?:text|input_text)$`).test(field.path) && (!allowed || allowed.has(one(index, reader, field.path.replace(/\.(?:text|input_text)$/, '.type'))))).map(field => ({
    field,
    role: outRole
  }));
  if (type === 'response_item') {
    if (payloadType === 'message' && (role === 'user' || role === 'assistant'))
      return [...index.fields.filter(field => field.path === 'payload.content' && !field.scalar && !field.container).map(field => ({ field, role })), ...pickPrefix('payload.content', role === 'user' ? new Set([
        'text',
        'input_text'
      ]) : new Set([
        'text',
        'output_text'
      ]), role)];
    if (payloadType === 'function_call')
      return index.fields.filter(field => field.path === 'payload.arguments' && !field.scalar).map(field => ({
        field,
        role: 'system'
      }));
    if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output')
      return index.fields.filter(field => field.path === 'payload.output' && !field.scalar).map(field => ({
        field,
        role: 'system', format: 'tool_output', ...(fold ? arrayOutputParts(index, reader, field) : {})
      }));
    if (payloadType === 'custom_tool_call')
      return index.fields.filter(field => field.path === 'payload.input' && !field.scalar).map(field => ({ field, role: 'system' }));
    if (payloadType === 'reasoning')
      return index.fields.filter(field => !field.container && /^payload\.summary\.\d+\.text$/.test(field.path) && one(index, reader, field.path.replace(/\.text$/, '.type')) === 'summary_text').map(field => ({ field, role: 'system' }));
    if (payloadType === 'local_shell_call')
      return index.fields.filter(field => /^payload\.action\.command\.\d+$/.test(field.path) && !field.scalar).map(field => ({ field, role: 'system' }));
  }
  if (type === 'event_msg' && payloadType === 'item_completed') {
    const itemType = one(index, reader, 'payload.item.type');
    if (itemType === 'UserMessage')
      return pickPrefix('payload.item.content', new Set([
        'text',
        'input_text'
      ]), 'user');
    if (itemType === 'AgentMessage')
      return pickPrefix('payload.item.content', new Set(lane === 'items' ? [
        'Text', 'text', 'output_text'
      ] : [
        'text',
        'output_text'
      ]), 'assistant');
    if (itemType === 'Reasoning')
      return index.fields.filter(f => !f.container && (f.path === 'payload.item.summary_text' || /^payload\.item\.summary_text\.\d+$/.test(f.path))).map(field => ({
        field,
        role: 'system'
      }));
    if (itemType === 'CommandExecution') {
      const output = name => index.fields.find(f => f.path === `payload.item.${ name }` && !f.scalar && !f.container && f.end > f.start);
      const preferred = output('formatted_output') || output('aggregated_output');
      const fallback = preferred ? [preferred] : [output('stdout'), output('stderr')].filter(Boolean);
      const commandFields = fold ? foldedCommandFields(index, reader)
        : index.fields.filter(f => /^payload\.item\.command\.\d+$/.test(f.path));
      // stdout and stderr are ONE tool result (joined by a newline) when the rendered reader folds them.
      const outputs = fold && fallback.length > 1 ? [{ field: fallback[0], role: 'system', toolOutput: true, parts: fallback }]
        : fallback.map(field => ({ field, role: 'system', toolOutput: true }));
      return [
        ...commandFields.map(field => ({ field, role: 'system', commandPart: true })),
        ...outputs
      ];
    }
    if (itemType === 'McpToolCall' && lane === 'items')
      return [
        ...pickPrefix('payload.item.result.content', new Set(['text'])),
        ...index.fields.filter(f => f.path === 'payload.item.error.message').map(field => ({ field, role: 'system' })),
      ];
    if (itemType === 'McpToolCall')
      return index.fields.filter(f => /^(payload\.item\.(arguments|output|error\.message))$/.test(f.path)).map(field => ({
        field,
        role: 'system', ...(field.path.endsWith('.output') ? { format: 'tool_output', ...(fold ? arrayOutputParts(index, reader, field) : {}) } : {})
      }));
  }
  if (type === 'event_msg' && payloadType === 'user_message')
    return index.fields.filter(f => f.path === 'payload.message' && !f.scalar).map(field => ({
      field,
      role: 'user'
    }));
  if (type === 'event_msg' && payloadType === 'agent_message')
    return [
    ...index.fields.filter(f => f.path === 'payload.message' && !f.scalar && !f.container).map(field => ({
        field,
        role: 'assistant'
      })),
      ...pickPrefix('payload.message.content', new Set([
        'text',
        'output_text'
      ]), 'assistant'),
      ...pickPrefix('payload.content', new Set([
        'text',
        'output_text'
      ]), 'assistant')
    ];
  if (type === 'compacted')
    return index.fields.filter(f => f.path === 'payload.message' && !f.scalar && !f.container).map(field => ({ field, role: 'system' }));
  return [];
}
function addCheckpoint(field, pos) {
  if (!cachedFields.has(field)) return;
  if (field.checkpoints?.some(point => point === pos))
    return;
  while (checkpointLru.length >= MAX_CHECKPOINTS) {
    const oldest = checkpointLru.shift();
    oldest.field.checkpoints = oldest.field.checkpoints.filter(point => point !== oldest.pos);
  }
  field.checkpoints ||= [field.start];
  field.checkpoints.push(pos);
  checkpointLru.push({
    field,
    pos
  });
}
function decodeStringToken(reader, field, pos) {
  const c = reader.byte(pos);
  if (c < 0) throw retryable('CTM_HISTORY_SOURCE_CHANGED', 'source ended during string decoding');
  if (c !== 92) {
    const len = Math.min(field.end - pos, c < 128 ? 1 : c >= 240 ? 4 : c >= 224 ? 3 : 2);
    return { value: reader.slice(pos, len).toString('utf8'), next: pos + len };
  }
  const next = reader.byte(pos + 1);
  let len = next === 117 ? 6 : 2;
  let raw = reader.slice(pos, len).toString('ascii');
  if (next === 117 && /^\\u[dD][89aAbB][0-9a-fA-F]{2}$/.test(raw)
      && pos + 12 <= field.end && reader.byte(pos + 6) === 92 && reader.byte(pos + 7) === 117) {
    const pair = reader.slice(pos, 12).toString('ascii');
    if (/^\\u[dD][89aAbB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}$/.test(pair)) { raw = pair; len = 12; }
  }
  try { return { value: JSON.parse(`"${raw}"`), next: pos + len }; }
  catch { throw retryable('CTM_CODEX_JSON_INVALID', 'invalid JSON escape'); }
}

// Sequential callers start at field.start, then only at the returned token
// boundary. Unlike random-access decodeFragment, this never rescans a prefix.
function decodeStringChunk(reader, field, start, maxBytes = CHUNK) {
  if (!Number.isSafeInteger(start) || start < field.start || start > field.end
      || !Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > 65536) {
    throw new TypeError('invalid sequential JSON string range');
  }
  let pos = start; let bytes = 0; let text = '';
  while (pos < field.end) {
    cancelled(reader.shouldCancel);
    const token = decodeStringToken(reader, field, pos);
    const size = Buffer.byteLength(token.value, 'utf8');
    if (bytes + size > maxBytes) break;
    text += token.value; bytes += size; pos = token.next;
  }
  return { text, nextSourceOffset: pos };
}

function decodeFragment(reader, field, start, end) {
  const points = field.checkpoints || [field.start];
  let pos = field.start;
  for (const point of points)
    if (point <= start && point > pos)
      pos = point;
  // Before the visible window, identify only token widths.  In particular do
  // not allocate a Buffer/string or update the checkpoint LRU for each byte of
  // a cold deep seek into a giant field.
  let lastTokenStart = pos;
  while (pos < start && pos < field.end) {
    lastTokenStart = pos;
    const c = reader.byte(pos);
    let length = c === 92 ? (reader.byte(pos + 1) === 117 ? 6 : 2) : (c < 128 ? 1 : c >= 240 ? 4 : c >= 224 ? 3 : 2);
    // The grammar scan already validated hex digits; avoid per-escape arrays
    // while checking whether two valid escapes form one surrogate pair.
    if (c === 92 && reader.byte(pos + 1) === 117 && reader.byte(pos + 6) === 92 && reader.byte(pos + 7) === 117) {
      const high = reader.byte(pos + 2);
      const low = reader.byte(pos + 8);
      if ((high === 68 || high === 100) && (reader.byte(pos + 3) === 56 || reader.byte(pos + 3) === 57 || reader.byte(pos + 3) === 65 || reader.byte(pos + 3) === 66 || reader.byte(pos + 3) === 97 || reader.byte(pos + 3) === 98)
          && (low === 68 || low === 100) && ((reader.byte(pos + 9) >= 67 && reader.byte(pos + 9) <= 70) || (reader.byte(pos + 9) >= 99 && reader.byte(pos + 9) <= 102))) length = 12;
    }
    pos += length;
  }
  if (lastTokenStart < start)
    addCheckpoint(field, lastTokenStart);
  let text = '';
  while (pos < field.end) {
    const owner = pos;
    const token = decodeStringToken(reader, field, pos);
    const value = token.value;
    pos = token.next;
    if (owner >= start && owner < end)
      text += value;
    // Retain token starts, never arbitrary byte lookbehinds: a following span
    // can resume before its seam without splitting an escape or surrogate pair.
    if (owner <= end)
      addCheckpoint(field, owner);
    if (owner < end && pos >= end)
      break;
  }
  return text;
}
function findBoundary(fd, at, floor, ceiling, direction, fileOps, shouldCancel) {
  let pos = at;
  while (direction < 0 ? pos > floor : pos < ceiling) {
    cancelled(shouldCancel);
    const begin = direction < 0 ? Math.max(floor, pos - CHUNK) : pos;
    const length = direction < 0 ? pos - begin : Math.min(CHUNK, ceiling - pos);
    const b = readExact(fd, begin, length, fileOps);
    const i = direction < 0 ? b.lastIndexOf(10) : b.indexOf(10);
    if (i >= 0)
      return begin + i + 1;
    pos = direction < 0 ? begin : pos + length;
  }
  return direction < 0 ? floor : ceiling;
}
function sourceIdentity(fd, fileOps) {
  const s = fileOps.fstatSync?.(fd);
  return s ? `${ s.dev }:${ s.ino }:${ s.size }:${ Math.floor(s.mtimeMs) }:${ Math.floor(s.ctimeMs) }` : null;
}
function keyFor(identity, start, end) {
  return identity && `${ identity }:${ start }:${ end }`;
}
function getIndex(fd, start, end, fileOps, shouldCancel, identity = sourceIdentity(fd, fileOps)) {
  const key = keyFor(identity, start, end);
  const old = key && cache.get(key);
  if (old) {
    cache.delete(key);
    cache.set(key, old);
    return old.index;
  }
  const known = key && failed.get(key);
  if (known) throw retryable(known.code, known.message);
  let index;
  try {
    index = scanRecord(fd, start, end, fileOps, shouldCancel, admission);
  } catch (error) {
    if (key && error?.code?.startsWith('CTM_CODEX_')) { // RETHROW below; remembered so the next block of this record does not rescan it
      if (failed.size >= MAX_FAILED_ENTRIES) failed.delete(failed.keys().next().value);
      failed.set(key, { code: error.code, message: error.message });
    }
    throw error;
  }
  const cost = index.bytes + index.fields.length * 16;
  if (!key || cost > MAX_CACHE_BYTES - MAX_CHECKPOINTS * CHECKPOINT_BYTES)
    return index;
  while (cache.size && (cache.size >= MAX_CACHE_ENTRIES || cacheBytes + cost > MAX_CACHE_BYTES - MAX_CHECKPOINTS * CHECKPOINT_BYTES)) {
    const [dropKey, drop] = cache.entries().next().value;
    cache.delete(dropKey);
    cacheBytes -= drop.bytes;
    const fields = new Set(drop.index.fields);
    for (const field of fields) cachedFields.delete(field);
    for (let i = checkpointLru.length - 1; i >= 0; i -= 1) {
      if (fields.has(checkpointLru[i].field)) checkpointLru.splice(i, 1);
    }
  }
  for (const field of index.fields) cachedFields.add(field);
  cache.set(key, {
    index,
    bytes: cost,
    source: identity,
    start,
    end
  });
  cacheBytes += cost;
  return index;
}
// The visible head of an oversized tool output and the count of lines it hides, as a pure function of
// the output's bytes (never of a block seam). The output is one string field, or several fields the small
// path joins with a newline. The head is decoded from the start, up to FOLD_HEAD_BYTES, cut at its last
// line break; `elidedLines` is every newline after the head, found by scanning source bytes (a JSON string
// holds a newline only as the escape \\n or \\u000a) up to FOLD_SCAN_BYTES of source, then `more`.
function foldedToolOutput(reader, fields, normalizeIt) {
  let head = ''; let rest = 0; let more = false; let truncated = false; let scanned = 0;
  const countNewlines = (text, from) => {
    let n = 0;
    for (let i = text.indexOf('\n', from); i >= 0; i = text.indexOf('\n', i + 1)) n += 1;
    return n;
  };
  for (let at = 0; at < fields.length; at += 1) {
    const field = fields[at];
    if (scanned >= FOLD_SCAN_BYTES) { more = true; break; }
    if (at > 0) {
      if (!truncated && head.length < FOLD_HEAD_BYTES) head += '\n';
      else { truncated = true; rest += 1; }
    }
    const whole = normalizeIt && field.end - field.start <= MAX_TYPED_TRANSPORT_CHARS
      ? normalizeVisibleToolOutput(decodeFragment(reader, field, field.start, field.end)) : null;
    if (whole?.changed) {
      scanned += field.end - field.start;
      let taken = 0;
      if (!truncated) {
        let part = whole.text.slice(0, FOLD_HEAD_BYTES - head.length);
        if (/[\uD800-\uDBFF]$/.test(part)) part = part.slice(0, -1);
        head += part;
        taken = part.length;
        truncated = taken < whole.text.length;
      }
      rest += countNewlines(whole.text, taken);
      continue;
    }
    let pos = field.start;
    if (!truncated) {
      const room = FOLD_HEAD_BYTES - head.length;
      if (room >= 4) {
        const chunk = decodeStringChunk(reader, field, field.start, room);
        head += chunk.text;
        pos = chunk.nextSourceOffset;
      }
      truncated = pos < field.end;
      scanned += pos - field.start;
    }
    while (pos < field.end && scanned < FOLD_SCAN_BYTES) {
      const c = reader.byte(pos);
      if (c !== 92) { pos += 1; scanned += 1; continue; }
      const next = reader.byte(pos + 1);
      if (next === 110 || (next === 117 && /^000[aA]$/.test(reader.slice(pos + 2, 4).toString('ascii')))) rest += 1;
      const step = next === 117 ? 6 : 2;
      pos += step; scanned += step;
    }
    if (pos < field.end) { more = true; break; }
  }
  const cut = truncated ? head.lastIndexOf('\n') : -1;
  if (cut >= 0) {
    rest += countNewlines(head, cut);
    head = head.slice(0, cut);
  }
  return { head, elidedLines: rest, ...(more ? { elidedLinesOpen: true } : {}) };
}
// The command elements joined as raw-history-block's commandText joins them (a space between), decoded
// from the elements' starts and cut at FOLD_HEAD_BYTES.
function foldedCommand(reader, fields) {
  let text = '';
  for (const field of fields) {
    if (text.length >= FOLD_HEAD_BYTES) break;
    const part = decodeFragment(reader, field, field.start, Math.min(field.end, field.start + FOLD_HEAD_BYTES));
    text += (text ? ' ' : '') + part;
  }
  return text.slice(0, FOLD_HEAD_BYTES);
}
// The text of source bytes [from, to) of a JSON string, at most `maxBytes` of it.
function decodeSourceRange(reader, from, to, maxBytes) {
  const bound = { end: to };
  let text = '';
  let bytes = 0;
  for (let pos = from; pos < to && bytes < maxBytes;) {
    cancelled(reader.shouldCancel);
    const token = decodeStringToken(reader, bound, pos);
    text += token.value;
    bytes += Buffer.byteLength(token.value, 'utf8');
    pos = token.next;
  }
  return text;
}

// The last lines of an output, and how many lines it has, as a pure function of the output's bytes (never of
// a block seam). The output is one string field, or several the small path joins with a newline; its lines
// are split on LF after one trailing LF is dropped. One scan of the source (at most FOLD_SCAN_BYTES) finds
// where each line starts and keeps the last TAIL_LINES; they are then decoded alone. When the scan bound
// is hit first the count is unknown (`open`) and the tail comes from the end of the last field.
function outputTail(reader, fields) {
  const last = [];
  let total = 0;
  let scanned = 0;
  let open = false;
  let current = null;
  const close = (to) => {
    last.push({ from: current.from, to });
    if (last.length > TAIL_LINES) last.shift();
    total += 1;
  };
  for (let at = 0; at < fields.length && !open; at += 1) {
    const field = fields[at];
    if (current) close(fields[at - 1].end); // the newline the join adds
    current = { from: field.start };
    for (let pos = field.start; pos < field.end;) {
      if (scanned >= FOLD_SCAN_BYTES) { open = true; break; }
      if (reader.byte(pos) !== 92) { pos += 1; scanned += 1; continue; }
      const next = reader.byte(pos + 1);
      const step = next === 117 ? 6 : 2;
      if (next === 110 || (next === 117 && /^000[aA]$/.test(reader.slice(pos + 2, 4).toString('ascii')))) {
        close(pos);
        current = { from: pos + step };
      }
      pos += step; scanned += step;
    }
  }
  if (!open) {
    if (current && current.from !== fields.at(-1).end) close(fields.at(-1).end); // an empty last line is the dropped trailing LF
    return { text: tailText(last.map(line => decodeSourceRange(reader, line.from, line.to, TAIL_LINE_BYTES))), total, open };
  }
  const field = fields.at(-1);
  let from = Math.max(field.start, field.end - TAIL_WINDOW_BYTES);
  if (from > field.start) {
    // A position right after an escaped LF whose backslash run starts inside the window is a token boundary.
    let run = 0; let bounded = false; let sync = -1;
    for (let pos = from; pos < field.end && sync < 0; pos += 1) {
      const c = reader.byte(pos);
      if (c === 92) { run += 1; continue; }
      if (c === 110 && bounded && run % 2 === 1) sync = pos + 1;
      bounded = true; run = 0;
    }
    from = sync;
  }
  if (from < 0) return { text: '', total: undefined, open };
  const lines = outputLinesOf(decodeSourceRange(reader, from, field.end, TAIL_WINDOW_BYTES * 4));
  return { text: tailText(lines.slice(-TAIL_LINES)), total: undefined, open };
}
// Lines as the text whose lines they are: joined, plus the one trailing newline the line split drops (so a
// last blank line survives).
const tailText = (lines) => (lines.length ? lines.join('\n') + '\n' : '');
const outputLinesOf = (text) => (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');

// Streams the lines of a string field the way a cell counts them (split on LF, the trailing LF dropped) from
// the escaped source, never decoding the whole value: onLine(from, to, terminated) gets each line's source range.
// `budget` bounds the source bytes scanned; -> { scanned, open } (open: the bound ended the scan).
function scanFieldLines(reader, field, budget, onLine) {
  let from = field.start;
  let scanned = 0;
  for (let pos = field.start; pos < field.end;) {
    if (scanned >= budget) return { scanned, open: true };
    if (reader.byte(pos) !== 92) { pos += 1; scanned += 1; continue; }
    const next = reader.byte(pos + 1);
    const step = next === 117 ? 6 : 2;
    if (next === 110 || (next === 117 && /^000[aA]$/.test(reader.slice(pos + 2, 4).toString('ascii')))) {
      onLine(from, pos, true);
      from = pos + step;
    }
    pos += step; scanned += step;
  }
  if (from < field.end) onLine(from, field.end, false);
  return { scanned, open: false };
}

// One line of an oversized string field as text: the decoded source range, a CR before the LF dropped.
function fieldLineText(reader, from, to, terminated) {
  const text = decodeSourceRange(reader, from, to, TAIL_LINE_BYTES * 4);
  return terminated && text.endsWith('\r') ? text.slice(0, -1) : text;
}

// The model (codex-file-change) of one file of an oversized FileChange, scanning at most `budget` source bytes.
// -> { model, scanned }. A scan the bound ended leaves `open`: the counts are unknown and the cell shows none.
function oversizedFileModel(index, reader, byPath, container, budget) {
  const key = container.path.slice('payload.item.changes.'.length).replaceAll('~1', '.').replaceAll('~0', '~');
  const type = descriptorValue(reader, byPath.get(`${ container.path }.type`));
  const string = path => { const field = byPath.get(`${ container.path }.${ path }`); return field && !field.scalar && !field.container ? field : null; };
  if (type === 'add' || type === 'delete') {
    const sign = type === 'add' ? '+' : '-';
    const field = string('content');
    const entries = [];
    let count = 0;
    const scan = field ? scanFieldLines(reader, field, budget, (from, to, terminated) => {
      count += 1;
      if (count <= PREVIEW_ENTRIES) entries.push({ ln: count, sign, text: rowText(fieldLineText(reader, from, to, terminated)) });
    }) : { scanned: 0, open: false };
    return { scanned: scan.scanned, model: { path: key, kind: type, added: sign === '+' ? count : 0, removed: sign === '-' ? count : 0,
      lnWidth: digits(count), entries, ...(scan.open ? { open: true } : {}) } };
  }
  if (type !== 'update') return { scanned: 0, model: null };
  const diff = new DiffScan();
  const field = string('unified_diff');
  const scan = field ? scanFieldLines(reader, field, budget, (from, to, terminated) => {
    const c = from < to ? reader.byte(from) : -1;
    diff.line(c < 0 ? '' : (c === 92 || c >= 128 ? '\\' : String.fromCharCode(c)), () => fieldLineText(reader, from, to, terminated));
  }) : { scanned: 0, open: false };
  const move = descriptorValue(reader, byPath.get(`${ container.path }.move_path`));
  return { scanned: scan.scanned, model: { path: key, kind: 'update', ...(typeof move === 'string' && move ? { movePath: move } : {}),
    ...diff.result(), ...(scan.open ? { open: true } : {}) } };
}

// An items-lane FileChange too large for a block is ONE unit, owned by the span holding the record's first byte:
// its files are the keys of `changes`, enumerated through the index (the admitted `changes.*` paths), and the
// counts and the first rows of each file come from one bounded scan of its content / unified_diff (FOLD_SCAN_BYTES
// for the whole record). A status other than 'completed', or no file, draws nothing.
function fileChangeUnits(index, reader, { recordStart, recordEnd, start, end }) {
  if (recordStart < start || recordStart >= end || one(index, reader, 'payload.item.status') !== 'completed') return [];
  const byPath = new Map(index.fields.map(field => [field.path, field]));
  const prefix = 'payload.item.changes.';
  const containers = index.fields.filter(field => field.container && field.path.startsWith(prefix) && !field.path.slice(prefix.length).includes('.'));
  let budget = FOLD_SCAN_BYTES;
  const models = containers.map((container) => {
    const { model, scanned } = oversizedFileModel(index, reader, byPath, container, Math.max(0, budget));
    budget -= scanned;
    return model;
  });
  const files = sortedModels(models);
  if (!files.length) return [];
  return [{
    start: recordStart, end: recordEnd, text: '[Patch]', representation: 'semantic', role: 'system', ordinal: recordStart,
    metadata: { kind: 'file_change', files }, fold: { recordEnd },
  }];
}

// An items-lane task_complete (its last_agent_message can make it too large for a block) or turn_aborted is one cell.
function turnSeparatorUnits(index, reader, { recordStart, recordEnd, start, end }) {
  if (recordStart < start || recordStart >= end) return [];
  // a turn_aborted (interrupted) or a task_complete with an error message is the red notice row, not the separator
  const error = one(index, reader, 'payload.error.message');
  const interrupted = one(index, reader, 'payload.type') === 'turn_aborted';
  if (interrupted && one(index, reader, 'payload.reason') !== 'interrupted') return [];
  if (interrupted || (typeof error === 'string' && error)) {
    return [{ start: recordStart, end: recordEnd, text: '[Turn notice]', representation: 'semantic', role: 'system', ordinal: recordStart,
      metadata: { kind: 'turn_notice', ...(interrupted ? {} : { error }) }, fold: { recordEnd } }];
  }
  const number = path => { const value = jsonScalar(reader, index.fields.find(f => f.path === path)); return typeof value === 'number' && Number.isFinite(value) ? value : undefined; };
  return [{
    start: recordStart, end: recordEnd, text: '[Turn complete]', representation: 'semantic', role: 'system', ordinal: recordStart,
    metadata: { kind: 'turn_separator', completedAt: number('payload.completed_at'), durationMs: number('payload.duration_ms') }, fold: { recordEnd },
  }];
}

// An items-lane CommandExecution or McpToolCall too large for a block is ONE unit for the owned renderer: the
// header fields, the tail of the output (outputTail) and its line count, owned by the span holding the
// first byte of its first field (no other span reads the output). Returns the units of the span
// [start, end) ([] for a span that does not own it), or null: this record is not one of those cells.
function ownedCellUnits(index, reader, picks, span) {
  const { recordStart, recordEnd, start, end } = span;
  if (one(index, reader, 'type') === 'event_msg' && one(index, reader, 'payload.type') === 'task_complete') return turnSeparatorUnits(index, reader, span);
  if (one(index, reader, 'type') === 'event_msg' && one(index, reader, 'payload.type') === 'turn_aborted') return turnSeparatorUnits(index, reader, span);
  if (one(index, reader, 'type') !== 'event_msg' || one(index, reader, 'payload.type') !== 'item_completed') return null;
  const itemType = one(index, reader, 'payload.item.type');
  if (itemType === 'FileChange') return fileChangeUnits(index, reader, span);
  if (itemType !== 'CommandExecution' && itemType !== 'McpToolCall') return null;
  const at = path => index.fields.find(f => f.path === `payload.item.${ path }`);
  const exec = itemType === 'CommandExecution';
  let head = []; let fields;
  if (exec) {
    head = picks.filter(pick => pick.commandPart).map(pick => pick.field).filter(f => f.path === 'payload.item.command' || /^payload\.item\.command\.\d+$/.test(f.path));
    const output = picks.find(pick => pick.toolOutput);
    fields = output ? output.parts || [output.field] : [];
  }
  const failed = !exec && (one(index, reader, 'payload.item.status') === 'failed' || jsonScalar(reader, at('result.isError')) === true);
  const error = exec ? undefined : picks.map(pick => pick.field).find(f => f.path === 'payload.item.error.message' && f.end > f.start);
  if (!exec) fields = failed && error ? [error] : picks.map(pick => pick.field).filter(f => f.path !== 'payload.item.error.message');
  const anchor = head[0]?.start ?? fields[0]?.start ?? recordStart;
  if (anchor < start || anchor >= end) return [];
  const tail = fields.length ? outputTail(reader, fields) : { text: '', total: 0, open: false };
  const output = normalizeCellOutput(tail.text);
  const metadata = exec
    ? { kind: 'exec', command: execScript(head[0]?.path === 'payload.item.command'
      ? decodeFragment(reader, head[0], head[0].start, Math.min(head[0].end, head[0].start + FOLD_HEAD_BYTES))
      : head.map(field => decodeFragment(reader, field, field.start, Math.min(field.end, field.start + FOLD_HEAD_BYTES)))) }
    : { kind: 'mcp', server: one(index, reader, 'payload.item.server'), tool: one(index, reader, 'payload.item.tool'), failed, fromError: !!error && fields[0] === error };
  return [{
    start: anchor,
    end: Math.max(anchor + 1, ...head.map(f => f.end), ...fields.map(f => f.end)),
    text: output,
    representation: 'semantic',
    role: 'system',
    ordinal: anchor,
    metadata: { ...metadata, output, ...(tail.total !== undefined ? { outputLines: tail.total } : {}), ...(tail.open ? { outputLinesOpen: true } : {}) },
    fold: { recordEnd, ...(exec ? { item: commandStatusItem(index, reader) } : {}) },
  }];
}
function projectRecordSpan(fd, {start, end, recordStart, recordEnd, known, identity, fileOps, shouldCancel, fold, lane}) {
  cancelled(shouldCancel);
  if (recordStart === recordEnd)
    return {
      units: [],
      bytesRead: 0
    };
  const probe = new Reader(fd, recordStart, recordEnd, fileOps, shouldCancel);
  let firstAt = recordStart;
  while (firstAt < recordEnd && isSpace(probe.byte(firstAt))) firstAt += 1;
  const first = probe.byte(firstAt);
  if (first !== 123 && first !== 91)
    return {
      units: [],
      bytesRead: 1,
      raw: true
    };
  let index;
  try {
    index = known?.index || getIndex(fd, recordStart, recordEnd, fileOps, shouldCancel, identity);
  } catch (error) {
    if (error?.code === 'CTM_CODEX_METADATA_LIMIT' || error?.code === 'CTM_CODEX_DEPTH_LIMIT')
      throw error;
    if (error?.code?.startsWith('CTM_CODEX_'))
      return {
        units: [],
        bytesRead: 0,
        malformed: true,
        errorCode: error.code
      };
    throw error;
  }
  const reader = new Reader(fd, recordStart, recordEnd, fileOps, shouldCancel);
  const picks = selected(index, reader, fold, lane);
  if (fold && lane === 'items') {
    const cells = ownedCellUnits(index, reader, picks, { recordStart, recordEnd, start, end });
    if (cells) return { units: cells, bytesRead: 0, recordStart, recordEnd, parsed: true };
  }
  const commandFields = picks.filter(pick => pick.commandPart).map(pick => pick.field);
  const units = picks.filter(({field}) => field.end > start && field.start < end).filter(({field, role}) => {
    if (role !== 'user')
      return true;
    if (typeof field.userAdmission === 'boolean') return field.userAdmission;
    const prefix = decodeFragment(reader, field, field.start, Math.min(field.end, field.start + 16 * 1024));
    field.userAdmission = classifyCodexUserText(prefix) === 'human_prompt';
    return field.userAdmission;
  }).map(({field, role, format, toolOutput, commandPart, parts}) => {
    let from = Math.max(start, field.start);
    let to = Math.min(end, field.end);
    if (field.container) {
      // Raw JSON subtrees are UTF-8 source bytes.  Give a split codepoint to
      // the block containing its lead byte, exactly as raw-history-block does.
      while (from < to && (reader.byte(from) & 192) === 128)
        from += 1;
      while (to < field.end && (reader.byte(to) & 192) === 128)
        to += 1;
    }
    if (fold && commandPart) {
      // The elements form ONE command, owned by the span holding the first element's first byte.
      if (field !== commandFields[0] || field.start < start) return null;
      const command = foldedCommand(reader, commandFields);
      return command ? {
        start: field.start,
        end: commandFields.at(-1).end,
        text: command,
        representation: 'semantic',
        role,
        ordinal: field.start,
        metadata: { kind: 'shell', command },
        fold: { recordEnd },
      } : null;
    }
    if (fold && (parts || !field.container) && (format === 'tool_output' || toolOutput)) {
      // The output's one owner is the span holding its first byte; every other span emits nothing for it.
      if (field.start < start) return null;
      const folded = foldedToolOutput(reader, parts || [field], format === 'tool_output');
      return folded.head || folded.elidedLines ? {
        start: field.start,
        end: Math.max(field.end, ...(parts || []).map(part => part.end)),
        text: folded.head,
        representation: 'semantic',
        role,
        ordinal: field.start,
        metadata: { kind: 'tool_result', elidedLines: folded.elidedLines, ...(folded.elidedLinesOpen ? { elidedLinesOpen: true } : {}) },
        fold: { recordEnd, ...(toolOutput ? { item: commandStatusItem(index, reader) } : {}) },
      } : null;
    }
    let text = field.container ? reader.slice(from, Math.max(0, to - from)).toString('utf8') : decodeFragment(reader, field, start, end);
    if (format === 'tool_output' && !field.container && field.end - field.start <= MAX_TYPED_TRANSPORT_CHARS) {
      const normalized = normalizeVisibleToolOutput(decodeFragment(reader, field, field.start, field.end));
      if (normalized.changed) {
        const width = field.end - field.start;
        let textStart = Math.floor((from - field.start) * normalized.text.length / width);
        let textEnd = Math.floor((to - field.start) * normalized.text.length / width);
        while (textStart > 0 && /[\uDC00-\uDFFF]/.test(normalized.text[textStart])) textStart -= 1;
        while (textEnd < normalized.text.length && /[\uDC00-\uDFFF]/.test(normalized.text[textEnd])) textEnd += 1;
        text = normalized.text.slice(textStart, textEnd);
      }
    }
    return text ? {
      start: from,
      end: to,
      text,
      representation: 'semantic',
      role,
      ordinal: field.start,
      ...(format === 'tool_output' ? { metadata: {
        kind: 'tool_result',
        ...(field.end - field.start > MAX_TYPED_TRANSPORT_CHARS ? { typedField: { start: field.start, end: field.end }, recordStart, recordEnd } : {}),
      } } : {})
    } : null;
  }).filter(Boolean);
  return {
    units,
    bytesRead: 0,
    recordStart,
    recordEnd,
    parsed: true
  };
}

// A record whose index or projection fails with one of these codes cannot be drawn.
const UNREADABLE_CODES = new Set(['CTM_CODEX_METADATA_LIMIT', 'CTM_CODEX_DEPTH_LIMIT', 'CTM_CODEX_JSON_INVALID']);

// `fold` (the rendered history reader only): an oversized record's tool output comes back as ONE unit at
// the span owning the field's first byte (head text + `elidedLines`), not as a fragment per span.
// `absorb` (readRawHistoryBlock only): a record that fails with an UNREADABLE code does not throw. The span
// holding the record's first byte lists it in `unreadable` ({recordStart, recordEnd}); a span holding only
// later bytes of it says nothing. Without `absorb` the error propagates, as it always has.
function projectCodexSpan(fd, {start, end, snapshotEnd, fileOps = fs, shouldCancel, fold = false, lane = 'legacy', absorb = false} = {}) {
  if (![start, end, snapshotEnd].every(Number.isSafeInteger) || start < 0 || end < start || end > snapshotEnd || end - start > 32772)
    throw new TypeError('semantic span must be a bounded range within the pinned snapshot');
  cancelled(shouldCancel);
  const original = fileOps;
  let bytesRead = 0;
  fileOps = {...fileOps, readSync(...args) { const n = original.readSync(...args); bytesRead += n; return n; }};
  const identity = sourceIdentity(fd, fileOps);
  const units = [];
  const unreadable = [];
  let position = start, records = 0, malformed = false;
  while (position < end) {
    cancelled(shouldCancel);
    if (++records > 64) throw retryable('CTM_CODEX_METADATA_LIMIT', 'Too many records in semantic projection span');
    // A cache built for a newer snapshot cannot complete an older partial line.
    const known = identity && [...cache.values()].find(entry => entry.source === identity && entry.start <= position && entry.end > position && entry.end <= snapshotEnd);
    const recordStart = known ? known.start : findBoundary(fd, position, 0, snapshotEnd, -1, fileOps, shouldCancel);
    // Find the end of THIS record, not the first newline after the whole span.
    const recordEnd = known ? known.end : findBoundary(fd, recordStart, 0, snapshotEnd, 1, fileOps, shouldCancel);
    if (recordEnd <= position) throw retryable('CTM_CODEX_JSON_INVALID', 'Semantic record cursor did not advance');
    const limit = Math.min(end, recordEnd);
    let result;
    try {
      result = projectRecordSpan(fd, {start: position, end: limit, recordStart, recordEnd, known, identity, fileOps, shouldCancel, fold, lane});
    } catch (error) {
      if (!absorb || !UNREADABLE_CODES.has(error?.code)) throw error; // RETHROW: not an unreadable record (cancel, source change), or the caller wants the error
      // HANDLE: one record the reader cannot read; the caller draws one placeholder for it
      if (recordStart >= start) unreadable.push({recordStart, recordEnd});
      position = limit;
      continue;
    }
    if (result.raw) units.push({start: position, end: limit, ordinal: position, role: 'system', representation: 'raw-provider-record', text: readExact(fd, position, limit - position, fileOps).toString('utf8')});
    else units.push(...result.units);
    malformed ||= result.malformed === true;
    position = limit;
  }
  return {units, bytesRead, ...(unreadable.length ? {unreadable} : {}), ...(malformed ? {malformed: true} : {})};
}
// The `type`, `payload.history_mode` and `payload.cwd` of the rollout's first record, answered through that one record's
// index so a record larger than a block is never loaded whole. `from` is a byte at or before the first
// newline from which the record end is searched (the caller has already read the bytes before it).
function firstRecordHeader(fd, { from = 0, snapshotEnd, fileOps = fs, shouldCancel } = {}) {
  const recordEnd = findBoundary(fd, from, 0, snapshotEnd, 1, fileOps, shouldCancel);
  if (recordEnd <= 0) return {};
  const index = getIndex(fd, 0, recordEnd, fileOps, shouldCancel);
  const reader = new Reader(fd, 0, recordEnd, fileOps, shouldCancel);
  return { type: one(index, reader, 'type'), historyMode: one(index, reader, 'payload.history_mode'), cwd: one(index, reader, 'payload.cwd') };
}
function projectRecordFields(fd, { recordStart, recordEnd, fileOps = fs, shouldCancel } = {}) {
  if (![recordStart, recordEnd].every(Number.isSafeInteger) || recordStart < 0 || recordEnd < recordStart) throw new TypeError('record bounds must be safe integers');
  const identity = sourceIdentity(fd, fileOps);
  const index = getIndex(fd, recordStart, recordEnd, fileOps, shouldCancel, identity);
  const reader = new Reader(fd, recordStart, recordEnd, fileOps, shouldCancel);
  return selected(index, reader).filter(({ field, role }) => {
    if (role !== 'user') return true;
    return classifyCodexUserText(decodeFragment(reader, field, field.start, Math.min(field.end, field.start + 16 * 1024))) === 'human_prompt';
  }).map(({ field, role, format }) => ({
    role, format, field: { start: field.start, end: field.end, container: field.container === true, scalar: field.scalar === true },
    metadata: format === 'tool_output' ? { kind: 'tool_result', ...(field.end - field.start > MAX_TYPED_TRANSPORT_CHARS ? { typedField: { start: field.start, end: field.end }, recordStart, recordEnd } : {}) } : undefined,
  }));
}
module.exports = {
  projectCodexSpan,
  firstRecordHeader,
  UNREADABLE_CODES,
  _internal: {
    Reader,
    scanRecord,
    ADMITTED,
    admission,
    decodeFragment,
    decodeStringChunk,
    one,
    projectRecordFields,
    cacheStats: () => ({
      entries: cache.size,
      bytes: cacheBytes + checkpointLru.length * CHECKPOINT_BYTES,
      entryCap: MAX_CACHE_ENTRIES,
      byteCap: MAX_CACHE_BYTES,
      checkpoints: checkpointLru.length,
      checkpointCap: MAX_CHECKPOINTS
    })
  }
};
