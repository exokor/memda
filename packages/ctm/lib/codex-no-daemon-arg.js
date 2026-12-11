'use strict';

// The version-gated
// `--no-daemon` switch for interactive Codex lead launches. Split out of lib/codex-launch-health.js
// (which re-exports applyCodexNoDaemonArg) to keep that file under its size ceiling. Leaf: it never
// requires codex-launch-health.

const { compareSemver } = require('./semver-compare');
const { CODEX_NO_DAEMON_MIN_VERSION } = require('./codex-harness-qualification');
const envFlags = require('./env-flags');
const { commandStem } = require('./sanitize-openai-auth');

// One executable-stem rule, so a resolved win32 `codex.CMD` is still codex.
function isCodexCommand(cmd) {
  return commandStem(cmd) === 'codex';
}

// The `--no-daemon` opt-out.
// Read through lib/env-flags.js (the one sanctioned parser for this flag family, tools/flag-lint.js)
// so `CTM_CODEX_NO_DAEMON=off`/`false`/`no` all mean OFF, not just '0'.
const NO_DAEMON_ENV = 'CTM_CODEX_NO_DAEMON';
const NO_DAEMON_FLAG = '--no-daemon';
// The Codex subcommands that open a fresh interactive TUI ("continue this conversation"), i.e. the
// launch shapes that print the embedded-mode notice. Everything else the CLI knows (`exec`,
// `review`, `mcp`, `login`, …) is non-interactive and never shows it (smallest blast radius),
// so an unrecognised subcommand is treated as non-interactive — omitting the flag is always safe,
// passing an unknown flag to a CLI that does not accept it is not.
const CODEX_INTERACTIVE_COMMANDS = new Set(['resume', 'fork']);
// The Codex options that consume the NEXT argv token as their value, so that token is never read as
// a subcommand. MUST EQUAL lib/launch-model-override.js#CODEX_VALUE_FLAGS -- the exact `codex --help`
// (0.172.0) value-taking set, minus nothing: -c/--config, --enable, --disable, --remote,
// --remote-auth-token-env, -i/--image, -m/--model, --local-provider, -p/--profile, -s/--sandbox,
// -C/--cd, --add-dir, -a/--ask-for-approval. Two independent scanners (this one and
// launch-model-override.js's codexOptionBlockEnd) must agree about the same CLI grammar; a test in
// tests/native-agent-model-args.test pins the two sets to identical membership so they cannot drift.
const CODEX_VALUE_FLAGS = new Set([
  '-c', '--config',
  '--enable',
  '--disable',
  '--remote',
  '--remote-auth-token-env',
  '-i', '--image',
  '-m', '--model',
  '--local-provider',
  '-p', '--profile',
  '-s', '--sandbox',
  '-C', '--cd',
  '--add-dir',
  '-a', '--ask-for-approval',
]);
const CODEX_SHORT_VALUE_LETTERS = new Set(['c', 'm', 'C', 'p', 's', 'a', 'i']);

const NOOP_WARN = () => {};
const boundFlagReaders = new WeakMap();

// One reader per supplied env object (lib/env-flags.js#createEnvFlags) so a caller that passes its
// own env gets flags bound to THAT object instead of the process singleton, and the launch path
// does not rebuild a registry per call. `undefined` and the real process.env keep the singleton.
function flagsFor(env) {
  if (!env || typeof env !== 'object' || env === process.env) return envFlags;
  let reader = boundFlagReaders.get(env);
  if (!reader) {
    reader = envFlags.createEnvFlags({ env, warn: NOOP_WARN });
    boundFlagReaders.set(env, reader);
  }
  return reader;
}

// The FIRST positional token of a Codex argv: a non-flag token that is not the operand of a
// value-taking option (`codex -c a=1 exec …` -> `exec`; `codex -c resume=1` -> ''). Tokens after a
// `--` terminator are positionals. Deliberately LENIENT — an unrecognised option is assumed to take
// no operand — because this runs on the launch path, where a refusal is worse than a missed flag.
function firstCodexPositional(args) {
  const list = Array.isArray(args) ? args : [];
  let optionsEnded = false;
  for (let index = 0; index < list.length; index += 1) {
    const token = String(list[index] ?? '');
    if (!optionsEnded) {
      if (token === '--') { optionsEnded = true; continue; }
      if (token.length > 1 && token.startsWith('-')) {
        if (token.startsWith('--')) {
          // `--name=value` carries its own operand; `--name value` consumes the next token.
          if (!token.includes('=') && CODEX_VALUE_FLAGS.has(token)) index += 1;
          continue;
        }
        // A short cluster (`-c`, `-cASSIGNMENT`, `-cm=1`): the first value-taking letter decides
        // whether the next token is that option's operand.
        const cluster = token.slice(1);
        for (let position = 0; position < cluster.length; position += 1) {
          if (!CODEX_SHORT_VALUE_LETTERS.has(cluster[position])) continue;
          if (cluster.slice(position + 1) === '') index += 1;
          break;
        }
        continue;
      }
    }
    return token;
  }
  return '';
}

// Codex >= 0.156.0 runs a shared
// background server ("daemon"), and ANY `-c` override forces embedded mode — which Codex then
// reports as a startup notice unless the launch asked for `--no-daemon` explicitly. CTM always
// passes `-c` (model provider, MCP and tool overrides), so a CTM lead is already embedded; the flag
// states the mode CTM already has and removes the notice, instead of filtering the notice out of
// the pane (which would hide the fixes for the real defect).
//
// Applied only when ALL of: the command is Codex, the launch is interactive, the flag is not
// already present, the opt-out is not set, and the spawned binary's version is KNOWN and at or
// above CODEX_NO_DAEMON_MIN_VERSION. An unknown version means no flag: an older binary exits 1 on
// an unknown one, so a probe miss must never add it. The flag is PREPENDED — clap accepts a root
// option before `resume`/`fork` and with no subcommand, and an explicit mode request reads best
// first.
//
// `skipped` precedence is fixed and documented here so callers can assert it:
// not_codex > disabled_by_env > non_interactive > already_present > version_unknown/below_floor.
function applyCodexNoDaemonArg(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  if (!isCodexCommand(options.cmd)) {
    return { args: originalArgs, added: false, skipped: 'not_codex' };
  }
  if (!flagsFor(options.env).boolFlag(NO_DAEMON_ENV, true)) {
    return { args: originalArgs, added: false, skipped: 'disabled_by_env' };
  }
  const positional = firstCodexPositional(originalArgs);
  if (positional && !CODEX_INTERACTIVE_COMMANDS.has(positional)) {
    return { args: originalArgs, added: false, skipped: 'non_interactive' };
  }
  if (originalArgs.includes(NO_DAEMON_FLAG)) {
    return { args: originalArgs, added: false, skipped: 'already_present' };
  }
  const version = String(options.codexVersion || '').trim();
  const comparison = version ? compareSemver(version, CODEX_NO_DAEMON_MIN_VERSION) : null;
  // A null comparison is an unparseable version and an empty string is a probe miss — both are
  // "unknown", never "old" (see lib/session-create/subagent-pick.js:768-769 for the same
  // explicit-null handling of compareSemver on a version floor).
  if (comparison === null) return { args: originalArgs, added: false, skipped: 'version_unknown' };
  if (comparison < 0) return { args: originalArgs, added: false, skipped: 'version_below_floor' };
  return { args: [NO_DAEMON_FLAG, ...originalArgs], added: true };
}

module.exports = {
  NO_DAEMON_FLAG, applyCodexNoDaemonArg, firstCodexPositional, flagsFor,
  // lib/codex-update-prompt-arg.js
  // asks the same two questions ("is this Codex?" / "is this interactive?") through these, so the
  // set and the check have exactly one definition.
  isCodexCommand, CODEX_INTERACTIVE_COMMANDS,
  // Exported so a test can pin this scanner's grammar to lib/launch-model-override.js#CODEX_VALUE_FLAGS.
  CODEX_VALUE_FLAGS,
};
