'use strict';

// The remedy table for a landing-transport refusal.
//
// A refusal an operator must resolve names the exact repair. Every CONFIGURATION refusal in this
// lane already spells its repair in its message (`lib/landing/forward.js:163,172,177`); the TRANSPORT
// refusals did not, so an operator read a mechanism and no instruction. This module is the
// PRESENTATION layer `bin/land.js`'s `reportFailure` resolves that instruction from — the refusal
// itself is untouched (the transient/permanent classification stays closed, and this file is not
// it).
//
// It is a LEAF: it requires nothing, and in particular NOT `lib/landing/forward.js` (the dependency
// runs forward.js -> forward-pool-transport.js; reaching back would cross a lane boundary and close a
// cycle). `TRANSIENT_REMEDY_CODES` below is therefore a local copy of forward.js:95's
// `TRANSIENT_DETAIL_CODES`, and `tests/landing-forward-message.test.js` asserts the two are equal by
// reading the real set out of forward.js's source, so a code added there fails that test until it is
// given a remedy HERE.
//
// Two classes, and the difference is exactly what the operator is owed:
//   transient — the job PARKS and replays by itself; nothing is owed but following it.
//   terminal  — no waiting helps; the repair is a command.
const PROBE = 'land integrator status --check';
const MIRROR_INIT = 'land mirror init --integrator-repo <path>';
const MANUAL_CARRY = 'land import --repo <path> --bundle <file> --proofs <file> --from <box>';

// Mirrors `lib/landing/forward.js:95` TRANSIENT_DETAIL_CODES (11 codes; `peer_restarting` included; the member's uplink-down wait adds `forward_link_down`; a busy hub, `hub_busy`, is a wait too).
const TRANSIENT_REMEDY_CODES = Object.freeze([
  'hub_unreachable',
  'machine_unreachable',
  'timed_out',
  'deadline',
  'socket_closed',
  'op_unknown',
  'relay_op_not_allowed',
  'relay_unsupported',
  'peer_restarting',
  'forward_link_down',
  'hub_busy',
]);

const TRANSIENT_REMEDY = Object.freeze({
  summary: 'this job is parked in the mirror outbox and replays automatically once the integrator is reachable; no action is needed here',
  commands: Object.freeze(['land wait <jobId>', 'land sync']),
});

const TERMINAL_REMEDIES = Object.freeze({
  // A wrong-plane link does not heal by waiting — it heals by reconfiguration, so this one is
  // TERMINAL even though the link exists. The carrier is wrong, and `land import` is the manual carry
  // that works today (the receive verb, bin/land.js:2018 / lib/landing/forward.js:423).
  hub_bridge_not_on_reach: Object.freeze({
    summary: 'this peer is reachable only on a session-plane reach link, so the hub bridge is not the carrier — probe the integrator, then carry the packet over by hand',
    commands: Object.freeze([PROBE, MIRROR_INIT, MANUAL_CARRY]),
  }),
  // Transport selection with no target configured (`lib/landing/forward.js:163`): nothing left this
  // box, so nothing parks — the configuration has to name a carrier first.
  integrator_unreachable: Object.freeze({
    summary: 'this mirror has no forward carrier; name the pool member (or the ssh remote) that receives its landings, then probe it',
    commands: Object.freeze([
      'git config landing.integratorMachine <pool member>',
      'git config landing.integratorRepo <tools checkout on the integrator>',
      PROBE,
    ]),
  }),
});

// The remedy a
// `conflict_at_submit` refusal carries hands the submitter the base oid it must merge. That ref is
// HONESTLY UNFETCHABLE on the submitter's box at this base, and the remedy says so instead of naming
// a command that cannot work (a wrong command burns the author's time and teaches them to distrust
// the queue). Measured, not guessed: `lib/landing/forward-op.js:82` has NO integrator→mirror stage
// (`probe|chunk|commit|import|inspect|abort` all travel mirror→integrator), and a mirror's
// `land sync` is pull-only from origin (`lib/landing/sync-cli.js:131`), which the fence holds at an
// older tip while main is red. When the forward op gains an integrator→mirror `answer` stage that
// delivers `base`, this becomes `{ fetch: 'land forward answer <jobId>', ... }` and nothing else moves.
const CONFLICT_BASE_UNFETCHABLE_WHY = 'the base oid cannot be fetched on this box — `land sync` pulls origin only and the forward op has no integrator-to-mirror stage to deliver it';

/**
 * The remedy for a `conflict_at_submit` refusal (the refusal payload's `remedy` field): an honest negative —
 * `{ fetch: null, why }` — never a command the submitter cannot run. A fresh object each call, so no
 * caller can mutate the shared one.
 */
function conflictRemedy() {
  return { fetch: null, why: CONFLICT_BASE_UNFETCHABLE_WHY };
}

/**
 * The object a `conflict_at_submit` refusal CARRIES: the paths the precheck found
 * and the base/targetRef/remedy the author needs. ONE builder, so the integrator's throw site
 * (`lib/landing/submit.js`) and the mirror's relay (`lib/landing/forward.js#relayRefusal`) produce the
 * SAME payload. `paths`/`uncovered`/`covered` are always present (they were before); `base`,
 * `targetRef` and `remedy` are written ONLY when the source supplies them, so a payload from an older
 * integrator (or a caller that names no base) stays byte-identical to what it was.
 */
function refusalCarry(fields) {
  const src = fields && typeof fields === 'object' ? fields : {};
  const carried = {
    paths: Array.isArray(src.paths) ? src.paths : [],
    uncovered: Array.isArray(src.uncovered) ? src.uncovered : [],
    covered: Array.isArray(src.covered) ? src.covered : [],
  };
  if (typeof src.base === 'string' && src.base) carried.base = src.base;
  if (typeof src.targetRef === 'string' && src.targetRef) carried.targetRef = src.targetRef;
  if (src.remedy && typeof src.remedy === 'object') carried.remedy = src.remedy;
  return carried;
}

/** `'transient'` | `'terminal'` | `null` — the classification behind the remedy, for readers/tests. */
function remedyClass(detailCode) {
  const code = String(detailCode == null ? '' : detailCode);
  if (TRANSIENT_REMEDY_CODES.includes(code)) return 'transient';
  return Object.prototype.hasOwnProperty.call(TERMINAL_REMEDIES, code) ? 'terminal' : null;
}

/** The remedy for one detail code, or `null` when this code is not one an operator can be told to fix. */
function remedyFor(detailCode) {
  const code = String(detailCode == null ? '' : detailCode);
  if (!code) return null;
  if (TRANSIENT_REMEDY_CODES.includes(code)) return TRANSIENT_REMEDY;
  return TERMINAL_REMEDIES[code] || null;
}

/** A genuine `{summary, commands[]}`, or `null` — anything malformed is simply not rendered. */
function normalize(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const summary = typeof candidate.summary === 'string' ? candidate.summary : '';
  const commands = Array.isArray(candidate.commands) ? candidate.commands.filter((c) => typeof c === 'string' && c) : [];
  return summary || commands.length ? { summary, commands } : null;
}

/** The human block one remedy renders as — its summary line, then one indented line per command. */
function formatRemedy(remedy) {
  const node = normalize(remedy);
  if (!node) return '';
  const lines = node.summary ? [`next step: ${node.summary}`] : [];
  return `${lines.concat(node.commands.map((command) => `  ${command}`)).join('\n')}\n`;
}

/**
 * The remedy for a thrown refusal: the error's OWN `nextStep` (the hub supplied one) wins, else the
 * table lookup on the lane's `detail.code` — the refusal's own reason — or, with none, the error code.
 * `reportFailure` calls exactly this, so the render path holds no policy of its own.
 */
function remedyForError(error, code = '') {
  const node = error && typeof error === 'object' ? error : {};
  const detail = node.detail && typeof node.detail === 'object' ? node.detail : {};
  return normalize(node.nextStep) || normalize(detail.nextStep) || remedyFor(detail.code || code);
}

module.exports = {
  remedyFor,
  remedyClass,
  remedyForError,
  formatRemedy,
  conflictRemedy,
  refusalCarry,
  TRANSIENT_REMEDY_CODES,
  TERMINAL_REMEDY_CODES: Object.freeze(Object.keys(TERMINAL_REMEDIES)),
};
