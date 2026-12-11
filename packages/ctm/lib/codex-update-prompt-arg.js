'use strict';

// Every
// interactive Codex launch CTM builds carries `-c check_for_update_on_startup=false`, so Codex never
// paints the "Update now / Skip / Skip until next version" picker — whose default choice runs
// `npm install -g @openai/codex` and then exits 0, killing the session (no screen detector, no
// keystroke, no version.json write; never written into the user's ~/.codex/config.toml, so
// terminal Codex outside CTM keeps vendor behaviour).
//
// NO VERSION GATE, unlike the sibling --no-daemon switch (lib/codex-no-daemon-arg.js): this is a
// `-c` config override, and the CLI tolerates unknown `-c` keys (probed on codex-cli 0.167.0:
// `-c zz_unknown_key_probe=1` exits 0, while an unknown FLAG exits 1), so an older binary cannot
// fail to launch on it. `-c check_for_update_on_startup=false` is the vendor's documented switch —
// upstream `updates.rs` returns before any UI when the value is false.
//
// Modelled exactly on lib/codex-no-daemon-arg.js#applyCodexNoDaemonArg (its helpers are required, not
// copied). Leaf module: it requires ./codex-no-daemon-arg and never codex-launch-health (which
// re-exports this).

const {
  CODEX_INTERACTIVE_COMMANDS,
  firstCodexPositional,
  flagsFor,
  isCodexCommand,
} = require('./codex-no-daemon-arg');

// Default ON: only an explicit falsy token (`0`, `false`, `no`, `off`) disables the suppression.
const SUPPRESS_ENV = 'CTM_CODEX_SUPPRESS_UPDATE_PROMPT';
const UPDATE_CHECK_KEY = 'check_for_update_on_startup';
const UPDATE_CHECK_ARG = `${UPDATE_CHECK_KEY}=false`;

// Does argv already configure the update-check key in any of the forms `-c` accepts?
//   -c <key>=<value>   |   --config <key>=<value>   |   --config=<key>=<value>   |   -c<key>=<value>
// The key is the part before the first '=', trimmed (Codex itself trims the key).
function argvConfiguresUpdateCheck(args) {
  const list = Array.isArray(args) ? args : [];
  for (let index = 0; index < list.length; index += 1) {
    const token = String(list[index] ?? '');
    if (token === '-c' || token === '--config') {
      if (String(list[index + 1] ?? '').split('=')[0].trim() === UPDATE_CHECK_KEY) return true;
      continue;
    }
    if (token.startsWith('--config=')) {
      if (token.slice('--config='.length).split('=')[0].trim() === UPDATE_CHECK_KEY) return true;
      continue;
    }
    // An attached short form (`-c<key>=<value>`); bare `-c` is handled above, and `--`-prefixed
    // tokens never match because their second character is '-'.
    if (token.startsWith('-c') && token.length > 2) {
      if (token.slice(2).split('=')[0].trim() === UPDATE_CHECK_KEY) return true;
    }
  }
  return false;
}

// `skipped` precedence is fixed and documented here so callers can assert it:
// not_codex > disabled_by_env > non_interactive > already_present.
// The pair is PREPENDED — clap accepts a root `-c` before `resume`/`fork` and with no subcommand,
// and CTM's own `-c` overrides read best first. The input array is never mutated.
function applyCodexUpdatePromptSuppression(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  if (!isCodexCommand(options.cmd)) {
    return { args: originalArgs, added: false, skipped: 'not_codex' };
  }
  if (!flagsFor(options.env).boolFlag(SUPPRESS_ENV, true)) {
    return { args: originalArgs, added: false, skipped: 'disabled_by_env' };
  }
  const positional = firstCodexPositional(originalArgs);
  if (positional && !CODEX_INTERACTIVE_COMMANDS.has(positional)) {
    return { args: originalArgs, added: false, skipped: 'non_interactive' };
  }
  if (argvConfiguresUpdateCheck(originalArgs)) {
    return { args: originalArgs, added: false, skipped: 'already_present' };
  }
  return { args: ['-c', UPDATE_CHECK_ARG, ...originalArgs], added: true };
}

module.exports = {
  SUPPRESS_ENV,
  UPDATE_CHECK_KEY,
  UPDATE_CHECK_ARG,
  applyCodexUpdatePromptSuppression,
};
