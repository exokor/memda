'use strict';
/*
 * The PURE native-model launch leaf — native argument projection.
 *
 * I/O-FREE BY CONSTRUCTION: no fs, database, process-environment, clock, logging, network or
 * provider work. The module never reads `process.env`, never launches a process and never mints or
 * confers approval: the projection is a mechanical read of an argv the caller already holds, and it
 * returns a detached, bounded descriptor and nothing else.
 *
 * PROJECTION IS NOT A STRING SCAN: the installed Claude CLI has two parsers that disagree by
 * construction. The eager scanner skips an operand only for the exact tokens in
 * EAGER_REQUIRED_OPERAND_TOKENS and never expands a
 * short cluster; Commander splits boolean short clusters and lets a required/optional short option
 * consume its attached remainder. `['-cn','--model','sonnet']` is therefore a REAL disagreement —
 * the eager path sees a `--model` option, Commander reads `-c` as a boolean and `-n` as required
 * with the literal `--model` as its operand, so `sonnet` is a positional. Locating model/effort
 * spans under only one model, or trusting the settings guard alone, would turn that argv into an
 * approval. This module collects model/effort spans locally under BOTH consumption rules and
 * refuses `consumption-disagreement` unless the two paths agree on the full span set, the
 * effective subcommand and the real terminator — and additionally requires the EXISTING public
 * settings/source/restriction guard to accept the same argv.
 *
 * Arity/subcommand data is imported read-only from ./native-lead-settings-argv and copied
 * into local lookups; no exported table, nested array or Set is mutated. Model spellings are
 * validated with the existing `isValidOverrideModel`, effort levels with the existing
 * `isValidEffort`, and the leaf never grows a second spelling/effort validator of its own.
 *
 * GENERATION-2 BOUNDARY: the Codex command inventory is the installed set
 * (helpers, aliases `e`/`a`, `exec-server`, …) so a known command can never be a fresh prompt,
 * while no new flag/execution grammar is added; `-i`/`--image` is variadic (`<FILE>...`) so a
 * command-looking filename is an operand; Claude `--help`/`--version`/`-h`/`-v` make a launch
 * noninteractive; a CR/LF-bearing model/effort assignment is refused BEFORE trimming and bare TOML
 * date/time literals are not strings; and the exported API validates its top-level argument inside
 * the guarded body, so a non-record argument is a bounded refusal instead of a thrown destructuring
 * error.
 *
 * On failure the function returns `{status:'invalid', code:'native_model_arguments_invalid', reason}` with a
 * bounded static reason: no raw argv, prompt, environment or credential text is ever echoed, logged
 * or embedded in a descriptor.
 */

const {
  CLAUDE_OPTION_SIGNATURES,
  CLAUDE_SHORT_OPTIONS,
  CLAUDE_SUBCOMMANDS,
  EAGER_REQUIRED_OPERAND_TOKENS,
  locateClaudeSettingsArg,
  projectClaudeSettingsArg,
} = require('./native-lead-settings-argv');
const { isValidOverrideModel, isValidEffort } = require('./launch-model-override');

const INVALID_CODE = 'native_model_arguments_invalid';
const MAX_ARG_TOKENS = 1024;
const MAX_ARGV_BYTES = 1024 * 1024;
const MAX_DESCRIPTOR_BYTES = 4096;
const NATIVE_AGENT_TYPES = Object.freeze(['claude', 'codex']);

// The closed form vocabulary of a recognised model/effort span. `short-attached` exists only for
// Codex `-cASSIGNMENT`, which is one of the assignment spellings root enumerated; no other short
// value flag is given an attached form.
const FORM_LONG_SEPARATE = 'long-separate';
const FORM_LONG_EQUALS = 'long-equals';
const FORM_SHORT_SEPARATE = 'short-separate';
const FORM_SHORT_EQUALS = 'short-equals';
const FORM_SHORT_ATTACHED = 'short-attached';

// --- local read-only lookups over the imported grammar -----------------------------------------

const CLAUDE_LONG_ARITY = new Map(CLAUDE_OPTION_SIGNATURES);
const CLAUDE_SHORT_ARITY = new Map(Object.entries(CLAUDE_SHORT_OPTIONS));
const CLAUDE_SUBCOMMAND_SET = new Set(CLAUDE_SUBCOMMANDS);
// A recognised print/continue/resume/fork/help/version mode is not a fresh interactive action,
// exactly like a recognised subcommand: the spans stay available to a later caller, but such a
// launch is reported noninteractive rather than read as a fresh action. `--help`/`--version`/`-h`/`-v` are
// long since part of the imported option grammar — this corrects only their ELIGIBILITY, and a
// help-looking token that is another option's operand was never inspected as a flag.
const CLAUDE_MODE_LONG = new Map([
  ['--print', 'print'], ['--continue', 'continue'], ['--resume', 'resume'], ['--fork-session', 'fork'],
  ['--help', 'help'], ['--version', 'version'],
]);
const CLAUDE_MODE_SHORT = new Map([
  ['p', 'print'], ['c', 'continue'], ['r', 'resume'], ['h', 'help'], ['v', 'version'],
]);

// Codex: an explicit, bounded supported grammar — deliberately NOT a claim to the vendor's full
// surface, and deliberately not the existing raw indexOf/strip helpers. Anything outside it is
// unqualified and refused rather than given a guessed arity, so a legacy recipe stays intact
// instead of being reinterpreted here.
const CODEX_LONG_VALUE_FLAGS = new Set([
  '--config', '--model', '--cd', '--profile', '--sandbox', '--ask-for-approval',
  '--local-provider', '--enable', '--disable', '--add-dir', '--image',
]);
const CODEX_LONG_FLAGS = new Set([
  '--search', '--full-auto', '--dangerously-bypass-approvals-and-sandbox', '--no-alt-screen',
  '--oss', '--help', '--version',
]);
const CODEX_SHORT_VALUE_FLAGS = new Set(['c', 'm', 'C', 'p', 's', 'a', 'i']);
const CODEX_SHORT_FLAGS = new Set(['h', 'V']);
// Measured from the installed help (`-i, --image <FILE>...`): the first image value is required and
// every following non-option token is another image operand until the next actual option or the real
// terminator. A filename such as `resume` is therefore an operand, not a command.
const CODEX_VARIADIC_LONG_FLAGS = new Set(['--image']);
const CODEX_VARIADIC_SHORT_FLAGS = new Set(['i']);
// The measured installed command inventory plus the brief's conservative legacy extras. Every entry
// is ineligible for fresh model-action capture and is not a model rewrite target; this is an
// ELIGIBILITY inventory, not new flag/execution grammar for the commands themselves.
const CODEX_SUBCOMMANDS = Object.freeze([
  'resume', 'fork', 'exec', 'e', 'review', 'login', 'logout', 'mcp', 'mcp-server', 'app-server',
  'app', 'completion', 'sandbox', 'debug', 'apply', 'a', 'features', 'cloud', 'help',
  'agents', 'plugin', 'remote-control', 'update', 'doctor', 'queue', 'archive', 'delete',
  'migrate-rollouts', 'unarchive', 'exec-server',
]);
const CODEX_SUBCOMMAND_SET = new Set(CODEX_SUBCOMMANDS);

// `-c KEY=VALUE`: only the two exact top-level model keys are model-relevant. A dotted key whose
// first segment is one of them is an ambiguous model key (refused); every other key/value stays
// opaque and is preserved byte-for-byte. Leading whitespace is matched with `\s` (not just spaces)
// so a line break BEFORE a model/effort key is still recognised as that assignment — and then
// refused — instead of being hidden as opaque config.
const CODEX_CONFIG_KEY_RE = /^\s*([A-Za-z0-9_-]+(?:[ \t]*\.[ \t]*[A-Za-z0-9_-]+)*)\s*=([\s\S]*)$/;
// A QUOTED (or bare) first key segment plus an optional dotted continuation, bounded to the KEY
// region because the match stops at the `=` that ends the key — so a quoted literal inside the VALUE
// is never read as a key. It exists only to recognise, and refuse, an unsupported quoted spelling of
// a model-relevant key: a quoted or escaped model path must not bypass selected-model verification.
const CODEX_KEY_PATH_RE = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\\r\n]*)'|[A-Za-z0-9_-]+)((?:[ \t]*\.[ \t]*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\\r\n]*)'|[A-Za-z0-9_-]+))*)\s*=/;
const CODEX_MODEL_KEYS = new Map([['model', 'model'], ['model_reasoning_effort', 'effort']]);
const BARE_SCALAR_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-[\]]*$/;
// TOML scalar literals that are emphatically not a bounded string: numbers (dec/hex/oct/bin/float),
// booleans, inf/nan. `true`/`12` would otherwise satisfy the bare-identifier shape.
const TOML_LITERAL_RE = /^(?:true|false|inf|nan|[+-]?(?:0[xX][0-9A-Fa-f_]+|0[oO][0-7_]+|0[bB][01_]+|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9]+)?|\.[0-9][0-9_]*(?:[eE][+-]?[0-9]+)?))$/;
// The four TOML date/time types (offset date-time, local date-time, local date, local time) that can
// also satisfy BARE_SCALAR_RE. A bare `2026-10-16`, `1979-05-27T07:32:00Z` or `07:32:00` is NOT a
// string; its QUOTED equivalent is, and stays valid under the model grammar.
const TOML_DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$|^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

// --- bounds, errors and small pure helpers -----------------------------------------------------

class InvalidNativeModelArguments extends Error {
  constructor(reason) {
    super(`native model arguments invalid: ${reason}`);
    this.name = 'InvalidNativeModelArguments';
    this.reason = reason;
  }
}

function _assert(condition, reason) {
  if (!condition) throw new InvalidNativeModelArguments(reason);
}

function _invalid(reason) {
  return Object.freeze({ status: 'invalid', code: INVALID_CODE, reason });
}

// Every bounded static failure becomes the invalid result; an unexpected (non-contract) error is an
// internal bug and is NOT silently converted into a refusal.
function _fromError(error) {
  if (error instanceof InvalidNativeModelArguments) return _invalid(error.reason);
  if (error instanceof TypeError) return _invalid('classifier-invalid');
  throw error;
}

function _isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// The exported-API boundary. Destructuring a null/array/class/primitive argument would throw a raw
// TypeError OUTSIDE the guarded body, so every API resolves its top-level argument through this
// check FIRST, inside the try: an unsupported top-level shape becomes the bounded static refusal.
// `null` is therefore never an empty successful environment merge. Individual ENV records keep the
// brief's optional null/undefined contract — this governs only the top-level argument.
function _requireInputRecord(input) {
  _assert(_isPlainRecord(input), 'input-invalid');
  return input;
}

function _isOptionLike(token) {
  return typeof token === 'string' && token.length > 1 && token[0] === '-';
}

function _assertArgv(args) {
  _assert(Array.isArray(args), 'arguments-invalid');
  _assert(args.length <= MAX_ARG_TOKENS, 'arguments-invalid');
  let bytes = 0;
  for (const token of args) {
    _assert(typeof token === 'string', 'arguments-invalid');
    bytes += Buffer.byteLength(token, 'utf8');
  }
  _assert(bytes <= MAX_ARGV_BYTES, 'arguments-invalid');
}

function _span(kind, start, end, value, form) {
  return Object.freeze({ kind, start, end, value, form });
}

function _assertSpansValid(spans) {
  for (const span of spans) {
    if (span.kind === 'model') _assert(isValidOverrideModel(span.value), 'model-operand-invalid');
    else _assert(isValidEffort(span.value), 'effort-operand-invalid');
  }
}

function _sameSpans(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a.kind !== b.kind || a.start !== b.start || a.end !== b.end
      || a.value !== b.value || a.form !== b.form) return false;
  }
  return true;
}

// --- Claude: two local consumption paths -------------------------------------------------------

// The EAGER path: exact-token operand skipping (EAGER_REQUIRED_OPERAND_TOKENS), `--name=value`
// handled inside one token, no short-cluster expansion, stop at a real `--`. Mirrors the imported
// scanner's token stream exactly so the two paths can be compared.
function _claudeScanEager(args) {
  const spans = [];
  const modes = new Set();
  let subcommand = null;
  let commandIndex = null;
  let terminatorIndex = args.length;
  let sawPositional = false;
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      terminatorIndex = index;
      break;
    }
    if (token.startsWith('--') && token.length > 2) {
      const optionIndex = index;
      const equalsAt = token.indexOf('=');
      const name = equalsAt === -1 ? token : token.slice(0, equalsAt);
      const inline = equalsAt !== -1;
      if (CLAUDE_MODE_LONG.has(name)) modes.add(CLAUDE_MODE_LONG.get(name));
      if (name === '--model' || name === '--effort') {
        const kind = name === '--model' ? 'model' : 'effort';
        if (inline) spans.push(_span(kind, optionIndex, optionIndex + 1, token.slice(equalsAt + 1), FORM_LONG_EQUALS));
        else {
          _assert(optionIndex + 1 < args.length, 'missing-operand');
          spans.push(_span(kind, optionIndex, optionIndex + 2, args[optionIndex + 1], FORM_LONG_SEPARATE));
        }
      }
      if (inline) {
        index = optionIndex + 1;
        continue;
      }
      const arity = CLAUDE_LONG_ARITY.get(name);
      if (arity === 'required' || arity === 'variadic') {
        _assert(optionIndex + 1 < args.length, 'missing-operand');
        index = optionIndex + 2;
        if (arity === 'variadic') {
          while (index < args.length && args[index] !== '--' && !_isOptionLike(args[index])) {
            index += 1;
          }
        }
        continue;
      }
      if (arity === 'optional') {
        const next = args[optionIndex + 1];
        if (next !== undefined && !_isOptionLike(next)) {
          index = optionIndex + 2;
        } else {
          index = optionIndex + 1;
        }
        continue;
      }
      index = optionIndex + 1;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const optionIndex = index;
      if (EAGER_REQUIRED_OPERAND_TOKENS.has(token)) {
        index = optionIndex + 2;
      } else {
        index = optionIndex + 1;
      }
      continue;
    }
    if (!sawPositional) {
      sawPositional = true;
      if (CLAUDE_SUBCOMMAND_SET.has(token)) {
        subcommand = token;
        commandIndex = index;
      }
    }
    index += 1;
  }
  return { spans, modes, subcommand, commandIndex, terminatorIndex };
}

// The COMMANDER path: required operands consume the next token unconditionally (including a literal
// `--`, which is then NOT the terminator), optional operands consume a non-option token (a lone `-`
// is a value), variadic operands take a first value plus every following non-option token, a short
// boolean splits a cluster and a short required/optional option consumes its whole attached
// remainder. Unknown long options and unknown short characters are refused, never guessed.
function _claudeScanCommander(args) {
  const spans = [];
  const modes = new Set();
  let subcommand = null;
  let commandIndex = null;
  let terminatorIndex = args.length;
  let sawPositional = false;
  const record = (name, start, end, value, form) => {
    if (name === 'model' || name === 'effort') spans.push(_span(name, start, end, value, form));
  };
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      terminatorIndex = index;
      break;
    }
    if (token.startsWith('--')) {
      const optionIndex = index;
      const equalsAt = token.indexOf('=');
      const name = equalsAt === -1 ? token.slice(2) : token.slice(2, equalsAt);
      const inline = equalsAt === -1 ? null : token.slice(equalsAt + 1);
      const arity = CLAUDE_LONG_ARITY.get(`--${name}`);
      _assert(arity !== undefined, 'unsupported-option');
      if (CLAUDE_MODE_LONG.has(`--${name}`)) modes.add(CLAUDE_MODE_LONG.get(`--${name}`));
      if (arity === 'boolean') {
        _assert(inline === null, 'unsupported-option');
        index = optionIndex + 1;
        continue;
      }
      if (arity === 'required') {
        if (inline !== null) {
          record(name, optionIndex, optionIndex + 1, inline, FORM_LONG_EQUALS);
          index = optionIndex + 1;
          continue;
        }
        _assert(optionIndex + 1 < args.length, 'missing-operand');
        record(name, optionIndex, optionIndex + 2, args[optionIndex + 1], FORM_LONG_SEPARATE);
        index = optionIndex + 2;
        continue;
      }
      if (arity === 'optional') {
        if (inline !== null) {
          record(name, optionIndex, optionIndex + 1, inline, FORM_LONG_EQUALS);
          index = optionIndex + 1;
          continue;
        }
        const next = args[optionIndex + 1];
        if (next !== undefined && !_isOptionLike(next)) {
          record(name, optionIndex, optionIndex + 2, next, FORM_LONG_SEPARATE);
          index = optionIndex + 2;
          continue;
        }
        record(name, optionIndex, optionIndex + 1, null, FORM_LONG_SEPARATE);
        index = optionIndex + 1;
        continue;
      }
      if (inline !== null) {
        record(name, optionIndex, optionIndex + 1, inline, FORM_LONG_EQUALS);
        index = optionIndex + 1;
        continue;
      }
      _assert(optionIndex + 1 < args.length, 'missing-operand');
      record(name, optionIndex, optionIndex + 2, args[optionIndex + 1], FORM_LONG_SEPARATE);
      index = optionIndex + 2;
      while (index < args.length && args[index] !== '--' && !_isOptionLike(args[index])) {
        index += 1;
      }
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const optionIndex = index;
      const cluster = token.slice(1);
      let position = 0;
      let consumed = 1;
      while (position < cluster.length) {
        const character = cluster[position];
        const spec = CLAUDE_SHORT_ARITY.get(character);
        _assert(spec !== undefined, 'unsupported-option');
        const arity = spec[1];
        if (CLAUDE_MODE_SHORT.has(character)) modes.add(CLAUDE_MODE_SHORT.get(character));
        if (arity === 'boolean') {
          position += 1;
          continue;
        }
        // `optional`/`required`: the whole attached remainder is the value, so a cluster can only
        // ever swallow a model-ish token as a VALUE — the disagreement case this module exists for.
        // No Claude short option maps to `--model`/`--effort` (there is no `-m` shorthand), so a
        // cluster never contributes a span of its own.
        if (cluster.slice(position + 1)) {
          consumed = 1;
          break;
        }
        if (arity === 'required') {
          _assert(index + 1 < args.length, 'missing-operand');
          consumed = 2;
          break;
        }
        const next = args[index + 1];
        consumed = next !== undefined && !_isOptionLike(next) ? 2 : 1;
        break;
      }
      index = optionIndex + consumed;
      continue;
    }
    if (!sawPositional) {
      sawPositional = true;
      if (CLAUDE_SUBCOMMAND_SET.has(token)) {
        subcommand = token;
        commandIndex = index;
      }
    }
    index += 1;
  }
  return { spans, modes, subcommand, commandIndex, terminatorIndex };
}

function _claudeProjection(args) {
  const eager = _claudeScanEager(args);
  const commander = _claudeScanCommander(args);
  _assert(eager.terminatorIndex === commander.terminatorIndex, 'consumption-disagreement');
  _assert(eager.subcommand === commander.subcommand, 'consumption-disagreement');
  _assert(_sameSpans(eager.spans, commander.spans), 'consumption-disagreement');
  const modes = new Set([...eager.modes, ...commander.modes]);
  if (eager.subcommand === null) {
    // The EXISTING public guard must accept the same argv (settings/source/restriction), and its own
    // agreed terminator must be the one these two local paths agreed on. A genuine subcommand launch
    // is exactly the argv the guard declines to project, and it is never a fresh interactive action.
    let located;
    try {
      located = locateClaudeSettingsArg(args);
      // The guard's own projection is exercised too: a settings/source/restriction refusal must
      // refuse this argv here rather than be silently ignored.
      projectClaudeSettingsArg(args);
    } catch {
      throw new InvalidNativeModelArguments('settings-guard-failed');
    }
    _assert(located.terminatorIndex === eager.terminatorIndex, 'consumption-disagreement');
  }
  _assertSpansValid(eager.spans);
  return {
    agentType: 'claude',
    interactive: eager.subcommand === null && modes.size === 0,
    command: eager.subcommand,
    commandIndex: eager.commandIndex,
    terminatorIndex: eager.terminatorIndex,
    spans: eager.spans,
  };
}

// --- Codex: one bounded supported grammar ------------------------------------------------------

// `-c KEY=VALUE`: returns null for an unrelated assignment (opaque, preserved), throws for an
// ambiguous dotted model key, a line-break-bearing model/effort assignment or an unsupported
// model/effort value, and otherwise returns the recognised kind plus its validated scalar.
// Decode the FIRST key segment of an assignment, so an escaped or quoted model spelling cannot hide
// behind its raw text. Returns {head, quoted} or null when the text does not begin with a plausible
// key assignment. `match[0]` is exactly the key region (it ends at the key's `=`), so quoting is
// detected on the KEY only.
function _codexKeyHead(text) {
  const match = CODEX_KEY_PATH_RE.exec(text);
  if (!match) return null;
  const rawHead = match[1];
  let head;
  if (rawHead.startsWith('"')) {
    try {
      head = JSON.parse(rawHead);
    } catch {
      return null;
    }
    if (typeof head !== 'string') return null;
  } else if (rawHead.startsWith("'")) {
    head = rawHead.slice(1, -1);
  } else {
    head = rawHead;
  }
  return { head, quoted: /["']/.test(match[0]) };
}

function _parseCodexConfigAssignment(text) {
  const match = CODEX_CONFIG_KEY_RE.exec(text);
  if (!match) {
    // Conservative refusal for an unqualified quoted/mixed-quoted MODEL-relevant key spelling: it
    // must not be hidden as unrelated configuration, because the installed CLI's quoted-key
    // semantics were never measured here. Unrelated quoted keys and quoted values stay opaque.
    const key = _codexKeyHead(text);
    if (key && CODEX_MODEL_KEYS.has(key.head)) {
      throw new InvalidNativeModelArguments(key.quoted ? 'quoted-model-key' : 'ambiguous-model-key');
    }
    return null;
  }
  const keyPath = match[1].replace(/[ \t]/g, '');
  if (keyPath.includes('.')) {
    const head = keyPath.split('.')[0];
    _assert(head !== 'model' && head !== 'model_reasoning_effort', 'ambiguous-model-key');
    return null;
  }
  const kind = CODEX_MODEL_KEYS.get(keyPath);
  if (!kind) return null;
  // A raw CR/LF anywhere in a MODEL/EFFORT assignment is refused BEFORE any trim: a line break
  // before the key or after `=` must neither hide the assignment as opaque config nor disappear
  // into a valid scalar. Unrelated keys keep their own (opaque, untouched) bytes.
  _assert(!/[\r\n]/.test(text), 'config-multiline');
  const value = _parseCodexConfigScalar(match[2]);
  if (kind === 'model') _assert(isValidOverrideModel(value), 'model-operand-invalid');
  else _assert(isValidEffort(value), 'effort-operand-invalid');
  return { kind, value };
}

// One bounded scalar string: a JSON-compatible double-quoted string, a single-quoted literal with
// no newlines or escapes, or a bare identifier. Numbers/booleans/arrays/tables and multi-line
// statements are refused rather than coerced.
function _parseCodexConfigScalar(raw) {
  const text = raw.trim();
  _assert(text !== '', 'config-value-invalid');
  if (text.startsWith('"')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new InvalidNativeModelArguments('config-value-invalid');
    }
    _assert(typeof parsed === 'string', 'config-value-invalid');
    return parsed;
  }
  if (text.startsWith("'")) {
    const single = /^'([^'\\\r\n]*)'$/.exec(text);
    _assert(single !== null, 'config-value-invalid');
    return single[1];
  }
  _assert(!TOML_LITERAL_RE.test(text) && !TOML_DATETIME_RE.test(text), 'config-value-invalid');
  _assert(BARE_SCALAR_RE.test(text), 'config-value-invalid');
  return text;
}

function _codexRecordValueFlag(name, start, end, value, form, spans) {
  _assert(value !== '' && value !== undefined, 'missing-operand');
  if (name === '--model') {
    _assert(isValidOverrideModel(value), 'model-operand-invalid');
    spans.push(_span('model', start, end, value, form));
    return;
  }
  if (name === '--config') {
    const parsed = _parseCodexConfigAssignment(value);
    if (parsed) spans.push(_span(parsed.kind, start, end, parsed.value, form));
    return;
  }
  // --cd/--profile/--sandbox/--ask-for-approval/--local-provider/--enable/--disable/--add-dir/--image
  // are provenance or unrelated configuration, never a literal model selection.
}

// The variadic continuation of `-i`/`--image <FILE>...`: every following non-option token is
// another image operand until the next actual option or the real terminator. A command-looking
// filename is an OPERAND here, never a subcommand.
function _codexVariadicTail(args, from) {
  let index = from;
  while (index < args.length && args[index] !== '--' && !_isOptionLike(args[index])) {
    index += 1;
  }
  return index;
}

function _codexProjection(args) {
  const spans = [];
  let sawHelpOrVersion = false;
  let subcommand = null;
  let commandIndex = null;
  let terminatorIndex = args.length;
  let sawPositional = false;
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      terminatorIndex = index;
      break;
    }
    if (token.startsWith('--')) {
      const optionIndex = index;
      const equalsAt = token.indexOf('=');
      const name = equalsAt === -1 ? token : token.slice(0, equalsAt);
      const inline = equalsAt === -1 ? null : token.slice(equalsAt + 1);
      if (CODEX_LONG_VALUE_FLAGS.has(name)) {
        const variadic = CODEX_VARIADIC_LONG_FLAGS.has(name);
        if (inline !== null) {
          _codexRecordValueFlag(name, optionIndex, optionIndex + 1, inline, FORM_LONG_EQUALS, spans);
          index = variadic ? _codexVariadicTail(args, optionIndex + 1) : optionIndex + 1;
          continue;
        }
        _assert(optionIndex + 1 < args.length && !_isOptionLike(args[optionIndex + 1]), 'missing-operand');
        _codexRecordValueFlag(name, optionIndex, optionIndex + 2, args[optionIndex + 1], FORM_LONG_SEPARATE, spans);
        index = variadic ? _codexVariadicTail(args, optionIndex + 2) : optionIndex + 2;
        continue;
      }
      _assert(CODEX_LONG_FLAGS.has(name), 'unsupported-option');
      _assert(inline === null, 'unsupported-option');
      if (name === '--help' || name === '--version') sawHelpOrVersion = true;
      index = optionIndex + 1;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const optionIndex = index;
      const cluster = token.slice(1);
      let position = 0;
      let nextIndex = optionIndex + 1;
      while (position < cluster.length) {
        const character = cluster[position];
        if (CODEX_SHORT_FLAGS.has(character)) {
          if (character === 'h' || character === 'V') sawHelpOrVersion = true;
          position += 1;
          continue;
        }
        _assert(CODEX_SHORT_VALUE_FLAGS.has(character), 'unsupported-option');
        const remainder = cluster.slice(position + 1);
        const longName = character === 'c' ? '--config' : (character === 'm' ? '--model' : '');
        const variadic = CODEX_VARIADIC_SHORT_FLAGS.has(character);
        if (remainder.startsWith('=')) {
          _codexRecordValueFlag(longName, optionIndex, optionIndex + 1, remainder.slice(1), FORM_SHORT_EQUALS, spans);
          nextIndex = variadic ? _codexVariadicTail(args, optionIndex + 1) : optionIndex + 1;
          break;
        }
        if (remainder !== '') {
          // Only `-cASSIGNMENT` has an attached form; `-mVALUE` is not a spelling this grammar has.
          _assert(character === 'c', 'unsupported-option');
          _codexRecordValueFlag('--config', optionIndex, optionIndex + 1, remainder, FORM_SHORT_ATTACHED, spans);
          nextIndex = optionIndex + 1;
          break;
        }
        _assert(optionIndex + 1 < args.length && !_isOptionLike(args[optionIndex + 1]), 'missing-operand');
        _codexRecordValueFlag(longName, optionIndex, optionIndex + 2, args[optionIndex + 1], FORM_SHORT_SEPARATE, spans);
        nextIndex = variadic ? _codexVariadicTail(args, optionIndex + 2) : optionIndex + 2;
        break;
      }
      index = nextIndex;
      continue;
    }
    if (!sawPositional) {
      sawPositional = true;
      if (CODEX_SUBCOMMAND_SET.has(token)) {
        subcommand = token;
        commandIndex = index;
      }
    }
    index += 1;
  }
  _assertSpansValid(spans);
  return {
    agentType: 'codex',
    interactive: subcommand === null && !sawHelpOrVersion,
    command: subcommand,
    commandIndex,
    terminatorIndex,
    spans,
  };
}

// --- projection API ---------------------------------------------------------------------------

function _publicSpan(span) {
  return Object.freeze({ start: span.start, end: span.end, value: span.value, form: span.form });
}

function _project(agentType, args) {
  _assert(NATIVE_AGENT_TYPES.includes(agentType), 'unsupported-agent');
  _assertArgv(args);
  return agentType === 'claude' ? _claudeProjection(args) : _codexProjection(args);
}

/**
 * Project the ACTUAL recognised model/effort options of a native launch argv.
 *
 * Detached and frozen: no full argv, prompt or credential is retained, and the descriptor itself is
 * bounded (4096 bytes) while an ordinary prompt is not. Records describe real parsed options only —
 * never another option's operand and never a post-terminator prompt token.
 */
function projectNativeModelArguments(input) {
  try {
    const { agentType, args } = _requireInputRecord(input);
    const parsed = _project(agentType, args);
    const models = parsed.spans.filter((span) => span.kind === 'model').map(_publicSpan);
    const efforts = parsed.spans.filter((span) => span.kind === 'effort').map(_publicSpan);
    const descriptor = {
      status: 'ready',
      agentType,
      interactive: parsed.interactive,
      command: parsed.command,
      commandIndex: parsed.commandIndex,
      terminatorIndex: parsed.terminatorIndex,
      models: Object.freeze(models),
      efforts: Object.freeze(efforts),
    };
    _assert(Buffer.byteLength(JSON.stringify(descriptor), 'utf8') <= MAX_DESCRIPTOR_BYTES, 'descriptor-too-large');
    return Object.freeze(descriptor);
  } catch (error) {
    return _fromError(error);
  }
}

module.exports = { projectNativeModelArguments };
