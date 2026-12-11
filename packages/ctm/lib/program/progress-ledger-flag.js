'use strict';

// The
// ONE read of CTM_PROGRAM_LEDGER and CTM_PROGRAM_LEDGER_MS.
//
// CTM_PROGRAM_LEDGER is "the ledger tick + the five retired rows" and
// CTM_PROGRAM_LEDGER_MS is "integer, default 900000, clamped to >= 300000", both "default ON in
// source via boolFlag(name, true)/registerFlag".
//
// WHY A MODULE RATHER THAN A READ AT EACH DOOR. Two surfaces ask the same question in the same release
// and "off" must mean ONE thing in both: lib/program/events.js#enqueue (the five retired `watchdog.alert`
// reasons write no row while the ledger carries them) and lib/program/watchdog-wiring.js
// #startProgressLedgerLoop (the tick itself, and its period). This is the same argument
// lib/program/lane-evidence-flag.js and lib/program/lane-criteria-flag.js make for their
// own switches.
//
// WHAT OFF MEANS. With CTM_PROGRAM_LEDGER=0: no `program.ledger` row is ever written, the loop is not
// started at all, and `stall` / `wait_resolved_no_report` / `idle_done` / `unacted_lane_message` /
// `lane_ready_open` keep their reviewed RIDE verdict — i.e. the five alerts behave exactly as they did
// before this change, byte for byte (the counter-case).
//
// The MS flag is an INTEGER: `intFlag` answers the caller's default for an unset or empty value and for
// a value that is not a number at all, and the CLAMP ("values below 300000 are clamped up to
// it") is applied HERE, once, so the reader can never see a period the rule does not allow. A literal
// '0' therefore reads 0 from the parser and 300000 from this reader — the same "unset/empty/'0' ⇒ the
// parser's own semantics, then the clamp" holds per token.
//
// Both reads go through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*` read
// outside it) and are taken at CALL time — never memoized at module load — so a test can flip them
// per-process and a long-lived server picks up what the operator set before boot. `env` is injectable
// for the same reason lib/program/delivery-class.js#wakeBudgetEnabled takes one: the router passes
// `deps.env` (a test's own object) and the same parser reads it, never a second one.

const { boolFlag, intFlag, createEnvFlags, registerFlag } = require('../env-flags');

/** The integer default and its floor ("default 900000, clamped to >= 300000"). */
const LEDGER_MS_DEFAULT = 900_000;
/** @type {number} */
const LEDGER_MS_MIN = 300_000;

registerFlag('CTM_PROGRAM_LEDGER', {
  kind: 'bool',
  default: true,
  desc: 'CTM computes ONE '
    + 'program.ledger row per program per tick — per open lane {progressing, looping, waiting_on, '
    + 'needs_em, reason} from rows it already has — pushes it to the EM only when a lane needs them, and '
    + 'retires the five scattered RIDE alerts (watchdog.alert stall / wait_resolved_no_report / '
    + 'idle_done / unacted_lane_message / lane_ready_open) to drop. 0 restores the pre-change behaviour '
    + 'exactly: no ledger row, no tick, and the five alerts keep their reviewed verdicts.',
});

registerFlag('CTM_PROGRAM_LEDGER_MS', {
  kind: 'int',
  default: LEDGER_MS_DEFAULT,
  desc: 'The progress-ledger tick period in milliseconds. Default 900000 (15 min); '
    + 'values below 300000 are clamped up to 300000. Unset or empty reads the default; a value that is '
    + 'not a number also reads the default.',
});

/**
 * The flag read, with the same injected-env discipline as
 * lib/program/delivery-class.js#wakeBudgetEnabled: an injected env is parsed by its OWN flags instance
 * (the same parser, never a second reading of the same name), and no argument reads the process env.
 * @param {object} [env]
 * @returns {boolean} true (the source default) = the ledger tick and the five retired rows are ON
 */
function progressLedgerEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_PROGRAM_LEDGER', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_PROGRAM_LEDGER', true);
}

/**
 * The period, clamped: never below LEDGER_MS_MIN, and the parser's own default for an unset,
 * empty or unparsable value.
 * @param {object} [env]
 * @returns {number} epoch ms
 */
function progressLedgerIntervalMs(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const raw = source === process.env
    ? intFlag('CTM_PROGRAM_LEDGER_MS', LEDGER_MS_DEFAULT)
    : createEnvFlags({ env: source, warn: () => {} }).intFlag('CTM_PROGRAM_LEDGER_MS', LEDGER_MS_DEFAULT);
  const value = Number(raw);
  if (!Number.isFinite(value)) return LEDGER_MS_DEFAULT;
  return Math.max(Math.trunc(value), LEDGER_MS_MIN);
}

module.exports = { progressLedgerEnabled, progressLedgerIntervalMs, LEDGER_MS_DEFAULT, LEDGER_MS_MIN };
