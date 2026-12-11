'use strict';

// The bounded `--settings` / `--setting-sources` span adapter that lets a launcher
// point an ALREADY-CONFIGURED Claude launch at one generated private settings file WITHOUT
// regenerating argv and WITHOUT guessing how the installed CLI parses it.
//
// The installed 2.1.301 CLI has TWO parsers that matter here and they do not agree by
// construction:
//
//   1. an eager scanner that walks the raw token list, recognises a set of exact option tokens whose
//      operand it skips, handles `--name=value` and `--name value`, is LAST-WINS for a repeated flag,
//      and stops at a real `--`. It does not expand short clusters.
//   2. Commander's `parseOptions`, where a required operand is consumed unconditionally, an optional
//      operand is consumed only when the next token does not look like an option (a lone `-` is an
//      operand, `--` is the terminator), a variadic operand takes its first value plus every
//      following non-option token, a short BOOLEAN splits a cluster, and a short required/optional
//      option consumes its whole attached remainder because `combineFlagAndOptionalValue` defaults to
//      true.
//
// Consequence this module encodes: `-dn --settings {}` is
// accepted (both parsers agree the settings option is the one after the cluster — Commander reads
// `-d` as an optional option whose value is `n`), while `-cn --settings {}` is REFUSED (Commander
// splits `-c` as a boolean and lets the required `-n` swallow the literal `--settings`, so the two
// parsers disagree about whether there is a settings option at all).
//
// This module therefore never "repairs" argv. It locates the option under BOTH models, refuses with
// `native_settings_argv_ambiguous` unless the two agree on the final settings occurrence AND value
// span (and on the final `--setting-sources` span), and only then replaces exactly the agreed
// tokens. Earlier inert occurrences and every unrelated argument are preserved byte-for-byte, and
// no input array is mutated.
//
// Pure: no fs, no child process, no clock, no logging — in particular it never logs raw argument
// text, because an argument can carry a credential.

const NATIVE_SETTINGS_ARGV_CODES = Object.freeze({
  INPUT_INVALID: 'native_settings_argv_input_invalid',
  AMBIGUOUS: 'native_settings_argv_ambiguous',
  SOURCE_CHANGED: 'native_settings_argv_source_changed',
  SETTING_SOURCES_INVALID: 'native_settings_sources_invalid',
});

class NativeSettingsArgvError extends Error {
  constructor(code) {
    super(`native settings argv operation failed: ${code}`);
    this.name = 'NativeSettingsArgvError';
    this.code = code;
  }
}

function _fail(code) {
  throw new NativeSettingsArgvError(code);
}

// --- the public option table ------------------------------------------------------------------

// The installed CLI's 2.1.301 `--help` public surface, transcribed as an explicit arity table.
// `boolean` takes no operand, `optional`
// takes `[value]`, `required` takes exactly one `<value>`, `variadic` takes `<value...>`.
const CLAUDE_OPTION_SIGNATURES = Object.freeze([
  ['--add-dir', 'variadic'],
  ['--agent', 'required'],
  ['--agents', 'required'],
  ['--allow-dangerously-skip-permissions', 'boolean'],
  ['--allowedTools', 'variadic'],
  ['--allowed-tools', 'variadic'],
  ['--append-system-prompt', 'required'],
  ['--autocompact', 'required'],
  ['--ax-screen-reader', 'boolean'],
  ['--bg', 'boolean'],
  ['--background', 'boolean'],
  ['--bare', 'boolean'],
  ['--betas', 'variadic'],
  ['--brief', 'boolean'],
  ['--chrome', 'boolean'],
  ['--cloud', 'optional'],
  ['--continue', 'boolean'],
  ['--dangerously-skip-permissions', 'boolean'],
  ['--debug', 'optional'],
  ['--debug-file', 'required'],
  ['--desktop', 'boolean'],
  ['--disable-slash-commands', 'boolean'],
  ['--disallowedTools', 'variadic'],
  ['--disallowed-tools', 'variadic'],
  ['--effort', 'required'],
  ['--environment', 'required'],
  ['--exclude-dynamic-system-prompt-sections', 'boolean'],
  ['--fallback-model', 'required'],
  ['--file', 'variadic'],
  ['--fork-session', 'boolean'],
  ['--forward-subagent-text', 'boolean'],
  ['--from-pr', 'optional'],
  ['--help', 'boolean'],
  ['--ide', 'boolean'],
  ['--include-hook-events', 'boolean'],
  ['--include-partial-messages', 'boolean'],
  ['--input-format', 'required'],
  ['--json-schema', 'required'],
  ['--max-budget-usd', 'required'],
  ['--mcp-config', 'variadic'],
  ['--model', 'required'],
  ['--name', 'required'],
  ['--no-chrome', 'boolean'],
  ['--no-session-persistence', 'boolean'],
  ['--output-format', 'required'],
  ['--permission-mode', 'required'],
  ['--permission-prompts', 'required'],
  ['--plugin-dir', 'required'],
  ['--plugin-url', 'required'],
  ['--print', 'boolean'],
  ['--prompt-suggestions', 'optional'],
  ['--remote-control', 'optional'],
  ['--remote-control-session-name-prefix', 'required'],
  ['--replay-user-messages', 'boolean'],
  ['--restricted', 'boolean'],
  ['--resume', 'optional'],
  ['--safe-mode', 'boolean'],
  ['--session-id', 'required'],
  ['--setting-sources', 'required'],
  ['--settings', 'required'],
  ['--strict-mcp-config', 'boolean'],
  ['--system-prompt', 'required'],
  ['--system-prompt-snapshot', 'required'],
  ['--teleport', 'optional'],
  ['--tmux', 'boolean'],
  ['--tools', 'variadic'],
  ['--verbose', 'boolean'],
  ['--version', 'boolean'],
  ['--worktree', 'optional'],
]);

// The short-option contract: booleans split a cluster (`c`/`h`/`p`/`v`), `d`/`r`/`w` are
// optional and consume their whole attached remainder, `n` is required and behaves the same way.
const CLAUDE_SHORT_OPTIONS = Object.freeze({
  c: ['continue', 'boolean'],
  h: ['help', 'boolean'],
  p: ['print', 'boolean'],
  v: ['version', 'boolean'],
  d: ['debug', 'optional'],
  r: ['resume', 'optional'],
  w: ['worktree', 'optional'],
  n: ['name', 'required'],
});

// Subcommands the CLI recognises. A launch whose FIRST positional token is one of these is not an
// ordinary interactive/print launch of the shape this adapter understands, so it declines rather
// than treating that token as a prompt.
//
// This is the pinned top-level inventory of the INSTALLED CLI (2.1.301), read from the root
// `program.command(...)` registrations in the shipped bundle (the block that also registers `auth`
// with its `login`/`status`/`logout` subcommands, `gateway`, `setup-token`, `agents`, `auto-mode`,
// `remote-control`, `doctor`, `sandbox`, `update`, `install` and `import`) plus the previously
// listed commands registered through the same root. Knowing the name is what lets this adapter REFUSE
// to inject a settings operand into an invocation of one of them; nothing here ever executes a
// subcommand, and no runtime version/help probe is performed.
const CLAUDE_SUBCOMMANDS = Object.freeze([
  'mcp', 'config', 'update', 'upgrade', 'doctor', 'install', 'migrate-installer',
  'setup-token', 'agents', 'plugin', 'ultrareview',
  'auth', 'gateway', 'auto-mode', 'remote-control', 'rc', 'sandbox', 'import', 'import-conversations',
]);

// The eager scanner's "skip known required values" set: exact tokens whose operand it skips. It is
// deliberately built from the REQUIRED signatures only — an optional operand is not skipped by the
// eager scanner, which is precisely why an arity disagreement shows up as one scanner seeing a
// settings flag the other does not (see the module header).
const EAGER_REQUIRED_OPERAND_TOKENS = new Set(
  CLAUDE_OPTION_SIGNATURES
    .filter(([, arity]) => arity === 'required' || arity === 'variadic')
    .map(([token]) => token)
    .concat(['-n']),
);
Object.freeze(EAGER_REQUIRED_OPERAND_TOKENS);

const LONG_ARITY = new Map(CLAUDE_OPTION_SIGNATURES);

// The canonical vendor order the SDK receives after de-duplication.
const CLAUDE_SETTING_SOURCES_ORDER = Object.freeze(['user', 'project', 'local']);
const CLAUDE_SETTING_SOURCES_SET = new Set(CLAUDE_SETTING_SOURCES_ORDER);

// --- pure helpers -----------------------------------------------------------------------------

function _isOptionLike(token) {
  // Commander: a lone `-` is an OPERAND, `--` is the terminator, anything else starting with `-`
  // looks like an option.
  return typeof token === 'string' && token.length > 1 && token[0] === '-';
}

function _assertArgv(args) {
  if (!Array.isArray(args)) _fail(NATIVE_SETTINGS_ARGV_CODES.INPUT_INVALID);
  for (const token of args) if (typeof token !== 'string') _fail(NATIVE_SETTINGS_ARGV_CODES.INPUT_INVALID);
  return args;
}

/**
 * Parse one `--setting-sources` operand.
 *
 * The exact empty string means `[]`. Otherwise the operand is comma-split and each entry is
 * trimmed; every trimmed entry must be exactly `user`, `project` or `local`. A whitespace-only
 * operand, an empty comma item, a case variant (`User`) or any unknown value is REFUSED — a
 * silently-widened source list would change which settings the CLI honours, so this is a refusal
 * and not a repair.
 *
 * @returns {string[]} the de-duplicated canonical `user/project/local` order
 * @throws {NativeSettingsArgvError} `native_settings_sources_invalid`
 */
function parseClaudeSettingSources(rawValue) {
  if (typeof rawValue !== 'string') _fail(NATIVE_SETTINGS_ARGV_CODES.SETTING_SOURCES_INVALID);
  if (rawValue === '') return [];
  if (rawValue.trim() === '') _fail(NATIVE_SETTINGS_ARGV_CODES.SETTING_SOURCES_INVALID);
  const declared = [];
  for (const entry of rawValue.split(',')) {
    const trimmed = entry.trim();
    if (!CLAUDE_SETTING_SOURCES_SET.has(trimmed)) _fail(NATIVE_SETTINGS_ARGV_CODES.SETTING_SOURCES_INVALID);
    declared.push(trimmed);
  }
  return CLAUDE_SETTING_SOURCES_ORDER.filter((source) => declared.includes(source));
}

/**
 * `--restricted`, or `CLAUDE_CODE_RESTRICTED` with a trimmed case-insensitive value in
 * `1/true/yes/on`, forces the vendor's lower-source set.
 * Anything else — including an unset variable — is not a restriction.
 */
function isClaudeRestrictedEnvironment(env) {
  if (!env || typeof env !== 'object') return false;
  const raw = env.CLAUDE_CODE_RESTRICTED;
  if (typeof raw !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

// --- eager scanner ----------------------------------------------------------------------------

// Walks the raw token list the way the installed eager scanner does: exact-token operand skipping,
// `--name=value` handled in one token, last-wins, stop at a real `--`, no short-cluster expansion.
//
// The operand rules below are the vendor's own — `required` consumes its next operand
// UNCONDITIONALLY, `optional` consumes a following NON-OPTION token (a lone `-` is an operand), and
// `variadic` consumes its first operand unconditionally and then every following non-option token.
// Reproducing them is what keeps `--debug doctor --settings {}` and `--tools Read doctor --settings
// {}` from being misread as subcommand invocations: those tokens are OPERANDS, never positionals.
function _scanEager(args) {
  let settings = null;
  let settingSources = null;
  let restricted = false;
  let terminatorIndex = args.length;
  let subcommand = '';
  // Command detection considers ONLY the first positional token: once one has been seen, no later
  // token can become the command (a positional after a prompt is part of the prompt's own argv).
  let sawPositional = false;
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      terminatorIndex = index;
      break;
    }
    if (token.startsWith('--') && token.length > 2) {
      const equalsAt = token.indexOf('=');
      const name = equalsAt === -1 ? token : token.slice(0, equalsAt);
      const hasInlineValue = equalsAt !== -1;
      const arity = LONG_ARITY.get(name);
      if (name === '--settings') {
        if (hasInlineValue) settings = { index, valueIndex: index, inlineValue: true, value: token.slice(equalsAt + 1) };
        else if (index + 1 < args.length) settings = { index, valueIndex: index + 1, inlineValue: false, value: args[index + 1] };
        else _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
      } else if (name === '--setting-sources') {
        if (hasInlineValue) settingSources = { index, valueIndex: index, inlineValue: true, value: token.slice(equalsAt + 1) };
        else if (index + 1 < args.length) settingSources = { index, valueIndex: index + 1, inlineValue: false, value: args[index + 1] };
        else _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
      } else if (name === '--restricted') {
        restricted = true;
      }
      if (hasInlineValue) { index += 1; continue; }
      if (arity === 'required' || arity === 'variadic') {
        if (index + 1 >= args.length) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
        index += 2;
        if (arity === 'variadic') {
          while (index < args.length && args[index] !== '--' && !_isOptionLike(args[index])) index += 1;
        }
        continue;
      }
      if (arity === 'optional') {
        const next = args[index + 1];
        index += next !== undefined && !_isOptionLike(next) ? 2 : 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      // Exact-token operand set only: `-cn` is not a token the eager scanner expands.
      index += EAGER_REQUIRED_OPERAND_TOKENS.has(token) ? 2 : 1;
      continue;
    }
    if (!sawPositional) {
      sawPositional = true;
      if (CLAUDE_SUBCOMMANDS.includes(token)) subcommand = token;
    }
    index += 1;
  }
  return { settings, settingSources, restricted, terminatorIndex, subcommand };
}

// --- Commander scanner ------------------------------------------------------------------------

// Models Commander's operand consumption exactly, including the two cluster rules the whole module
// exists to reconcile (see the module header). An unknown or mis-arity'd option is never guessed
// at: it is ambiguity, because the real CLI would reject the launch outright.
function _scanCommander(args) {
  let settings = null;
  let settingSources = null;
  let restricted = false;
  let terminatorIndex = args.length;
  let subcommand = '';
  // Same rule as the eager scanner: only the FIRST positional token may be a command.
  let sawPositional = false;

  const recordLong = (name, value, index, inlineValue) => {
    if (name === 'settings') settings = { index, valueIndex: inlineValue ? index : index + 1, inlineValue, value };
    else if (name === 'setting-sources') settingSources = { index, valueIndex: inlineValue ? index : index + 1, inlineValue, value };
  };

  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      terminatorIndex = index;
      break;
    }
    if (token.startsWith('--')) {
      const equalsAt = token.indexOf('=');
      const name = equalsAt === -1 ? token.slice(2) : token.slice(2, equalsAt);
      const inline = equalsAt === -1 ? null : token.slice(equalsAt + 1);
      const arity = LONG_ARITY.get(`--${name}`);
      if (arity === undefined) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
      if (arity === 'boolean') {
        // A boolean flag spelled with a value is not a shape this adapter understands.
        if (inline !== null) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
        if (name === 'restricted') restricted = true;
        index += 1;
        continue;
      }
      if (arity === 'required') {
        if (inline !== null) {
          recordLong(name, inline, index, true);
          index += 1;
          continue;
        }
        if (index + 1 >= args.length) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
        // Required consumes its next operand UNCONDITIONALLY, even when that token spells an option.
        recordLong(name, args[index + 1], index, false);
        index += 2;
        continue;
      }
      if (arity === 'optional') {
        if (inline !== null) {
          recordLong(name, inline, index, true);
          index += 1;
          continue;
        }
        const next = args[index + 1];
        if (next !== undefined && !_isOptionLike(next)) {
          recordLong(name, next, index, false);
          index += 2;
          continue;
        }
        recordLong(name, null, index, false);
        index += 1;
        continue;
      }
      // variadic: a first required value, then every following non-option token.
      if (inline !== null) {
        recordLong(name, inline, index, true);
        index += 1;
        continue;
      }
      if (index + 1 >= args.length) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
      recordLong(name, args[index + 1], index, false);
      index += 2;
      while (index < args.length && args[index] !== '--' && !_isOptionLike(args[index])) index += 1;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const cluster = token.slice(1);
      let position = 0;
      let tokensConsumed = 1;
      while (position < cluster.length) {
        const spec = CLAUDE_SHORT_OPTIONS[cluster[position]];
        if (!spec) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
        const arity = spec[1];
        if (arity === 'boolean') {
          position += 1;
          continue;
        }
        // `optional` or `required`: the whole attached remainder is the value
        // (`combineFlagAndOptionalValue` = true). An EMPTY remainder makes a required short option
        // take the next token unconditionally and an optional one take it only when it is not
        // option-like. No short option maps to `--settings`, so a cluster can only ever swallow the
        // settings token as a VALUE — which is exactly the disagreement case.
        if (cluster.slice(position + 1)) {
          tokensConsumed = 1;
          break;
        }
        if (arity === 'required') {
          if (index + 1 >= args.length) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
          tokensConsumed = 2;
          break;
        }
        const next = args[index + 1];
        tokensConsumed = (next !== undefined && !_isOptionLike(next)) ? 2 : 1;
        break;
      }
      index += tokensConsumed;
      continue;
    }
    if (!sawPositional) {
      sawPositional = true;
      if (CLAUDE_SUBCOMMANDS.includes(token)) subcommand = token;
    }
    index += 1;
  }
  return { settings, settingSources, restricted, terminatorIndex, subcommand };
}

// --- agreement ---------------------------------------------------------------------------------

function _sameSpan(left, right) {
  if (left === null && right === null) return true;
  if (!left || !right) return false;
  return left.index === right.index
    && left.valueIndex === right.valueIndex
    && left.inlineValue === right.inlineValue
    && left.value === right.value;
}

/**
 * Locate the effective `--settings` option of an installed-CLI launch, plus the projected
 * `--setting-sources` selection and the `--restricted` flag, under BOTH installed parsers.
 *
 * @param {string[]} args the raw launch arguments (never mutated, never logged)
 * @returns {{source:null|{index:number,valueIndex:number,inlineValue:boolean,value:string},
 *            terminatorIndex:number,
 *            settingSources:undefined|string[],
 *            settingSourcesDeclared:boolean,
 *            restricted:boolean}}
 * @throws {NativeSettingsArgvError} `native_settings_argv_ambiguous` when the two parsers disagree
 *   about the settings span, the setting-sources span, the terminator, or when an option's arity is
 *   unknown; `native_settings_sources_invalid` when a declared source list is not exactly
 *   `user`/`project`/`local`.
 */
function locateClaudeSettingsArg(args) {
  _assertArgv(args);
  const eager = _scanEager(args);
  const commander = _scanCommander(args);
  if (eager.subcommand || commander.subcommand) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
  if (eager.terminatorIndex !== commander.terminatorIndex) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
  if (!_sameSpan(eager.settings, commander.settings)) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
  if (!_sameSpan(eager.settingSources, commander.settingSources)) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);
  if (eager.restricted !== commander.restricted) _fail(NATIVE_SETTINGS_ARGV_CODES.AMBIGUOUS);

  // Parse/refuse any DECLARED source list BEFORE the restriction override shortens it (an
  // invalid declaration is a refusal even when the launcher would have restricted it to []).
  const declared = eager.settingSources ? parseClaudeSettingSources(eager.settingSources.value) : undefined;
  const restricted = eager.restricted;
  const settingSources = declared === undefined ? undefined : (restricted ? [] : declared);

  return {
    source: eager.settings ? Object.freeze({ ...eager.settings }) : null,
    terminatorIndex: eager.terminatorIndex,
    settingSources,
    settingSourcesDeclared: declared !== undefined,
    restricted,
  };
}

/**
 * The comparison projection `replaceClaudeSettingsArg` verifies before it edits anything. It is
 * deliberately NOT positional: model/effort edits made between preparation and spawn can move an
 * option to a different index without changing what the CLI would load, so only presence, the exact
 * untrimmed effective value and the enabled-source/restriction projection are compared.
 *
 * @param {string[]} args
 * @param {{env?:object}} [options] `env` only supplies the `CLAUDE_CODE_RESTRICTED` override
 * @returns {{present:boolean,value:string|null,settingSources:undefined|string[],restricted:boolean}}
 */
// The IMMUTABLE source projection of ONE argv. It is created HERE — the module that owns both the
// source scan and the projection comparison — so no caller has to re-derive or re-freeze it: `present`,
// the exact untrimmed raw `value`, the normalized `settingSources`, and `restricted`.
//
// `settingSources` precedence regression: a RESTRICTION ALWAYS projects the empty lower-source set,
// with or without an explicit `--setting-sources` flag, because a restricted launch must never fall back
// to the vendor default-all. `undefined` is reserved for the UNRESTRICTED no-flag case — "this option
// selected no explicit set" — and any real declared list is canonicalized, copied and frozen.
//
// A real source list is COPIED and frozen, so a later mutation of the argv array — or a caller that kept
// the located array — cannot reach back into a capture that `replaceClaudeSettingsArg` and a prepared
// lease both compare against.
function projectClaudeSettingsArg(args, options = {}) {
  const located = locateClaudeSettingsArg(args);
  const restricted = located.restricted || isClaudeRestrictedEnvironment(options.env);
  // Restriction FIRST, declaration second: testing `located.settingSources === undefined` before the
  // restriction made a restricted launch with no `--setting-sources` flag project `undefined` (i.e.
  // vendor default-all) instead of the empty lower set.
  const settingSources = restricted
    ? Object.freeze([])
    : (located.settingSources === undefined ? undefined : Object.freeze(located.settingSources.slice()));
  return Object.freeze({
    present: !!located.source,
    value: located.source ? located.source.value : null,
    settingSources,
    restricted,
  });
}

function _sameProjection(left, right) {
  if (!left || !right) return false;
  if (left.present !== right.present) return false;
  if ((left.value ?? null) !== (right.value ?? null)) return false;
  if (!!left.restricted !== !!right.restricted) return false;
  const leftSources = left.settingSources === undefined ? null : left.settingSources;
  const rightSources = right.settingSources === undefined ? null : right.settingSources;
  if (leftSources === null || rightSources === null) return leftSources === rightSources;
  if (leftSources.length !== rightSources.length) return false;
  return leftSources.every((source, index) => source === rightSources[index]);
}

/**
 * Replace exactly the agreed effective `--settings` tokens with `--settings <settingsPath>`.
 *
 * Non-mutating: the input array and every token in it are untouched. `expectedSource` (the output
 * of {@link projectClaudeSettingsArg}, captured at preparation time) must still describe the argv
 * being edited — a late model/effort rewrite that moved or removed the effective settings source
 * refuses with `native_settings_argv_source_changed` instead of silently spawning a different
 * configuration.
 *
 * When neither parser selects a settings option, the pair is inserted at the agreed real option
 * terminator, otherwise at the end.
 *
 * @param {string[]} args
 * @param {{settingsPath:string, expectedSource?:object|null, env?:object}} input
 * @returns {{args:string[], inserted:boolean}}
 */
function replaceClaudeSettingsArg(args, input = {}) {
  _assertArgv(args);
  const settingsPath = input.settingsPath;
  if (typeof settingsPath !== 'string' || !settingsPath) _fail(NATIVE_SETTINGS_ARGV_CODES.INPUT_INVALID);
  if (/[\u0000-\u001f\u007f]/.test(settingsPath)) _fail(NATIVE_SETTINGS_ARGV_CODES.INPUT_INVALID);
  const located = locateClaudeSettingsArg(args);
  if (input.expectedSource) {
    const current = projectClaudeSettingsArg(args, { env: input.env });
    if (!_sameProjection(input.expectedSource, current)) _fail(NATIVE_SETTINGS_ARGV_CODES.SOURCE_CHANGED);
  }
  const next = args.slice();
  if (located.source) {
    if (located.source.inlineValue) next[located.source.index] = `--settings=${settingsPath}`;
    else next[located.source.valueIndex] = settingsPath;
    return { args: next, inserted: false };
  }
  next.splice(located.terminatorIndex, 0, '--settings', settingsPath);
  return { args: next, inserted: true };
}

module.exports = {
  NATIVE_SETTINGS_ARGV_CODES,
  NativeSettingsArgvError,
  CLAUDE_OPTION_SIGNATURES,
  CLAUDE_SHORT_OPTIONS,
  CLAUDE_SUBCOMMANDS,
  CLAUDE_SETTING_SOURCES_ORDER,
  EAGER_REQUIRED_OPERAND_TOKENS,
  parseClaudeSettingSources,
  isClaudeRestrictedEnvironment,
  locateClaudeSettingsArg,
  projectClaudeSettingsArg,
  replaceClaudeSettingsArg,
};
