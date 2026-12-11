'use strict';

// Thin re-export of the shared env-flags core (tools/lib-env-flags-core.js is
// shared by both CTM and Memda — see packages/agent/lib/env-flags.js
// for the sibling copy).
//
// The two
// auto-mode-notice flags are REGISTERED here — on the module every CTM flag reader already
// requires — so the launch-env reader (lib/session-create/auto-mode-launch-env.js) and
// the server reader resolve one registered spec, and neither needs a raw process.env read
// (tools/flag-lint.js). Both are default ON: boolFlag's falsy set makes `'0'` (and
// false/no/off) the only off tokens, i.e. the `value !== '0'` polarity.
const flags = require('../../../tools/lib-env-flags-core');
const fs = require('node:fs');

// A Claude launch whose CTM route transport is chat-translate gets
// CLAUDE_CODE_AUTO_MODE_SERVER=0 + CLAUDE_CODE_AUTO_MODE_MODEL=<route model>; '0' restores
// today's launch env byte-for-byte.
flags.registerFlag('CTM_ROUTED_AUTO_MODE_SERVER_OFF', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Translated (chat-translate) routed Claude launches carry CLAUDE_CODE_AUTO_MODE_SERVER=0 and CLAUDE_CODE_AUTO_MODE_MODEL=<route model> so Claude Code cannot ask for a server review the proxy must refuse; 0 keeps today\'s env',
});

// CTM answers Claude Code's auto-mode billing notice with one checked
// Enter per process generation. Registered here with its sibling; the server wiring reads
// it through this module.
flags.registerFlag('CTM_AUTO_MODE_NOTICE_CONTINUE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'CTM answers the Claude Code auto-mode billing notice ("Enter to continue") with exactly one checked Enter per process generation, after revalidating the same fingerprint on a fresh screen read; 0 never writes',
});

// The ONE blocking-screen policy table
// (lib/blocking-screen-policy.js). When ON, a blocking screen is classified into a kind and the
// owner-tier kinds (login, settings trust, a foreign folder trust, a failed folder-trust answer)
// open their owner question at first detection instead of after the EM's 15-min window; 0 restores
// today's behaviour exactly (the generic `dialog` kind and 15 min for every screen)
flags.registerFlag('CTM_BLOCKING_SCREEN_POLICY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Every blocking screen is classified into a kind with its own owner-question threshold (login / settings trust / a foreign or failed folder-trust screen ask the owner at first detection; the usage-limit menu keeps its own flow and is never keyed); 0 restores the generic 15-min fallback for every screen',
});

// CTM answers its OWN Claude Code folder-trust decision ("Accessing
// workspace:" → "Yes, I trust this folder") for a session whose path CTM already tried to trust.
// The write sequence is one checked Down off CANCEL, then one Enter only after a fresh read proves
// the caret is on the confirm row; 0 never writes and restores today's wait-for-owner behaviour
flags.registerFlag('CTM_CLAUDE_TRUST_DIALOG_ANSWER', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'CTM answers the Claude Code folder-trust dialog for a session it already decided to trust: exactly one Down (off CANCEL) then one Enter, each after a fresh 700 ms screen read that re-checks the caret, at most once per process generation and dialog fingerprint, then verifies the dialog is gone; 0 never writes',
});

// The GENERIC blocking-dialog
// wait. The idle prober (the one viewport reader with no approval-ownership gate) classifies a quiet
// live session whose viewport shows a widget footer ("Enter to continue", "(y/n)" …) with no ready
// composer and no recognised approval/choice/plan/notice as a `dialog` blocking wait, so the status
// becomes needs_you and the lane's stage becomes `blocked` with `block_code:'dialog'` and the excerpt.
// '0' restores today's behaviour byte-for-byte (no dialog classification anywhere).
flags.registerFlag('CTM_BLOCKING_DIALOG_WAIT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A quiet live session whose viewport shows a blocking-dialog footer with no ready composer and no recognised approval/choice/plan/notice is classified as a `dialog` blocking wait (needs_you, lane stage blocked/block_code dialog, excerpt on the session); 0 never classifies a dialog',
});

// The MIRROR-side
// reconciliation sweep's kill switch. Default ON in source — a job whose outcome lives on the
// integrator being read back on the mirror's own tick is the guarantee, so only an explicit falsy
// token turns it off. Registered here because this is the one file allowed to read `CTM_*`
// (tools/flag-lint.js); callers take the predicate below.
//
// MERGE NOTE: the landing-reconcile work and the auto-mode-notice work each rewrote this file's tail, and the conflict was
// resolved as BOTH additions. The two flag families are independent. `module.exports = flags` — the
// auto-mode form, which keeps the shared core's identity — is kept over `{ ...core }` spread
// copy, so nothing that compares this module against the core object changes behaviour.
flags.registerFlag('CTM_LANDING_FORWARD_RECONCILE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Mirror-side reconciliation: the follower tick reads a handed-off job\'s integrator state (terminal OR held) back onto the local record instead of leaving it `forwarded` for ever; 0 restores the previous push-only mirror',
});

/** True unless `CTM_LANDING_FORWARD_RECONCILE` is a falsy token. Default ON. */
flags.landingForwardReconcileEnabled = () => flags.boolFlag('CTM_LANDING_FORWARD_RECONCILE', true);

// The
// worker-attention wake switch, DEFAULT ON in source. When on, the first refusal of a generation
// (the observer's `denied` event) becomes one fact that wakes a parked `memda_worker_wait` and
// reaches a hook-mode lead through the per-session inbox watcher. '0' restores today's behaviour
// exactly -- denials are still recorded, and nothing is sent or woken.
flags.registerFlag('CTM_WORKER_ATTENTION_WAKE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The first permission denial of a worker generation becomes one attention fact: it wakes a parked memda_worker_wait and reaches a hook-mode lead through the existing inbox watcher, once per (worker, generation, kind); 0 records denials but sends and wakes nothing',
});

// CTM delivers a worker terminal
// notice still undelivered 30 s after its receipt to a live, idle, unparked lead. '0' restores the
// hook-only delivery (the notice then waits for the lead's next hook).
flags.registerFlag('CTM_WORKER_TERMINAL_BACKSTOP', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A worker terminal notice still undelivered 30 s after its receipt is typed into its live, idle, unparked lead by CTM (the worker-watch hook dies with a parked/relaunched CLI); 0 leaves delivery to the lead hooks',
});

// The level-triggered
// lane-resume step — every watchdog tick resumes each non-ended local lane whose session is
// absent/parked/deferred, capped at LANE_AUTO_RESUME_MAX (3) per LANE_AUTO_RESUME_WINDOW_MS (60 min).
// '0' disables the automatic resume entirely (nothing is woken; the EM's own door still works).
flags.registerFlag('CTM_LANE_AUTO_RESUME', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The 60 s watchdog tick resumes each non-ended, local, un-adopted lane whose session reads absent/parked/deferred, as actor system:lane-survival (≤3 resumes per lane per 60 min); 0 disables the automatic resume',
});

// The restart-strand step —
// a delegated worker from before this boot that is gone or has stalled since the boot is settled or
// nudged so its waiting lead is never stranded. '0' disables the step.
flags.registerFlag('CTM_WORKER_RESTART_STRAND', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The 60 s watchdog tick settles a pre-boot delegated worker whose session is absent/exited as failed/restart_lost (waking its lead) and nudges one that has made no progress for WORKER_RESTART_STALL_MS; 0 disables the step',
});

// The three test-facing
// timing knobs the lane-survival e2e needs to reach the level-triggered steps inside its budget.
// Registered here — the ONE file allowed to read `CTM_*` (tools/flag-lint.js) — and read through the
// typed parsers below, so no module outside this file holds a raw accessor call. Every default is the
// production value, so an unset env leaves behaviour byte-for-byte unchanged.
//
//   CTM_PROGRAM_WATCHDOG_MS      the program watchdog tick period, floored at 200 ms so a test never
//                                spins the tick faster than one pass can drain.
//   CTM_PROGRAM_BOOT_LEDGER_MS   the one-shot boot ledger pass delay after the boot restore settles.
//   CTM_WORKER_RESTART_STALL_MS the worker-restart-stall window (the source constant's value).
flags.registerFlag('CTM_PROGRAM_WATCHDOG_MS', {
  kind: 'int',
  default: 60_000,
  expires: null,
  desc: 'The program watchdog tick period in ms (default 60000, floored at 200); a test sets it low to reach the level-triggered lane-resume/worker-strand steps inside its budget. Unset keeps the production 60 s tick.',
});
flags.registerFlag('CTM_PROGRAM_BOOT_LEDGER_MS', {
  kind: 'int',
  default: 60_000,
  expires: null,
  desc: 'The one-shot boot ledger pass delay in ms after the boot restore settles (default 60000); a test sets it low to observe the `machine_restarted` row inside its budget. Unset keeps the production 60 s delay.',
});
flags.registerFlag('CTM_WORKER_RESTART_STALL_MS', {
  kind: 'int',
  default: 600_000,
  expires: null,
  desc: 'The worker-restart-stall window in ms (default 600000); a test sets it low to observe the lead wake (nudge + notice) inside its budget. Unset keeps the production 600 s window.',
});

// Each takes an optional `env` map through the module's ONE two-shape reader (`_flagReader`), so a
// test can prove the DEFAULT on an EMPTY map without mutating `process.env`. A production
// caller passes nothing and gets `process.env`, unchanged.
/** The program watchdog tick period, floored at 200 ms (never 0/negative). */
flags.programWatchdogMs = (env) => Math.max(200, _flagReader(env).intFlag('CTM_PROGRAM_WATCHDOG_MS', 60_000));
/** The one-shot boot ledger pass delay in ms (0 fires on the next settle poll). */
flags.programBootLedgerMs = (env) => _flagReader(env).intFlag('CTM_PROGRAM_BOOT_LEDGER_MS', 60_000);
/** The worker-restart-stall window in ms (the step's own guard keeps a bad value sane). */
flags.workerRestartStallMs = (env) => _flagReader(env).intFlag('CTM_WORKER_RESTART_STALL_MS', 600_000);

// The
// FOUR new ledger reasons in ONE switch — `lane_gone` (a lane whose resume was capped/failed),
// `unlanded_work` (a branch ahead of its target with no carrying job), `lane_machine_unknown`
// (supplies the signal) and the one-shot `machine_restarted` boot row. '0' restores the
// prior ledger exactly: not one of the four is produced.
flags.registerFlag('CTM_LEDGER_LANE_GONE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The progress ledger emits its four reasons — lane_gone (a local lane whose resume was capped/failed after boot settle), unlanded_work (a branch ahead of its target with no carrying job), lane_machine_unknown and the one-shot machine_restarted boot row; 0 produces none of them',
});

/** True unless `CTM_LEDGER_LANE_GONE` is a falsy token. Default ON. */
flags.ledgerLaneGoneEnabled = (env) => _flagReader(env).boolFlag('CTM_LEDGER_LANE_GONE', true);

// The ONE egress-proxy setting is
// read HERE (strFlag) and nowhere as a raw `process.env.CTM_EGRESS_PROXY` (tools/flag-lint.js). Its
// value is '' (unset) | 'direct' | 'http(s)://[user:pass@]host:port'; lib/api/egress.js owns the
// parsing, the transport write and the routes. Registered as `string` because `parseProxyUrl`, not a
// truthiness parser, decides what is valid.
flags.registerFlag('CTM_EGRESS_PROXY', {
  kind: 'string',
  default: '',
  expires: null,
  desc: "The one egress-proxy setting: '' (unset) | 'direct' | 'http(s)://[user:pass@]host:port'. Expanded by the service renderers into the 7-key env block at process start, and written/read by Setup -> Network (lib/api/egress.js); the renderers never emit it for a user with no proxy",
});

// The boot egress check's kill switch, DEFAULT ON in source. '0' means no boot check runs at
// all (the owner requirement: the boot check must never run when the user has turned it off); the
// on-demand POST /api/egress/check route is unaffected. The check is INFORMATION ONLY — it never
// blocks, refuses or delays a launch either way.
flags.registerFlag('CTM_EGRESS_CHECK', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'ONE non-blocking, unref-deferred verifyEgress at boot (after the listener is up) so the exit IP/country is known without a manual check; 0 runs no boot check at all (the on-demand check route still works). Information only — never blocks or refuses anything',
});

/** True unless `CTM_EGRESS_CHECK` is a falsy token. Default ON. */
flags.egressCheckEnabled = () => flags.boolFlag('CTM_EGRESS_CHECK', true);

// The plugin-parity reconcile's
// kill switch, DEFAULT ON in source. '0' stops the two AUTOMATIC triggers — the boot pass and the
// register-change pass no longer install the pool's expected plugin set on a drifted box — but the
// owner's Fix action still reconciles, because an explicit action asks for it (the flag guards only what the
// box does on its own). Read at CALL time through the predicate, so a per-process flip is honoured.
flags.registerFlag('CTM_PLUGIN_PARITY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The boot and register-change plugin-parity reconciles install the pool\'s expected plugin set on a drifted box; 0 disables both automatic triggers and the owner\'s Fix action still reconciles',
});

/** True unless `CTM_PLUGIN_PARITY` is a falsy token. Default ON. */
flags.pluginParityEnabled = () => flags.boolFlag('CTM_PLUGIN_PARITY', true);

// The conflict
// resolution pass's kill switch — its own flag, separate from mirror-side reconcile. When ON, the
// CTM sweep ATTEMPTS a conflict hold itself before parking it (clean merge → a `kind:"resolve"` job; every
// path owned by `landing.regenerate[]`/`refresh[]` → the existing regenerate path; else exactly one
// `conflict` fix request), and escalates the job at `LAND_CONFLICT_ESCALATE_MS`. Default ON in source
// (`boolFlag`'s falsy set is `'0'`/false/no/off), because the point is that a job does not sit
// silently on a conflict hold until the 24 h park. `0` restores TODAY'S behaviour byte-for-byte — the
// hold, exactly as it was left — so the change is reversible without a revert.
flags.registerFlag('CTM_LANDING_CONFLICT_RESOLVE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The CTM landing sweep attempts a conflict hold itself (clean merge against the imported tip → a kind:"resolve" job; every conflicting path owned by landing.regenerate[]/refresh[] → the existing regenerate path; otherwise one `conflict` fix request) and escalates at LAND_CONFLICT_ESCALATE_MS; 0 keeps today\'s hold for ever.',
});

// The WRITE half of the resolution — whether the pass may open a `conflict` fix
// request. It is a separate switch from the attempt above so a box can resolve its decidable conflicts
// without spawning a fixer session for the hand ones (the escalation still happens, so the
// job is never silent). Default ON, same polarity.
flags.registerFlag('CTM_LANDING_CONFLICT_FIX', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The landing conflict pass may open exactly one `conflict` fix request for a conflict whose paths no landing.regenerate[]/refresh[] entry owns; 0 disables this pass and escalates instead of writing the request',
});

// The two predicates callers take, so no module outside this file reads a raw CTM_* flag.
/** True unless `CTM_LANDING_CONFLICT_RESOLVE` is a falsy token. Default ON. */
flags.landingConflictResolveEnabled = () => flags.boolFlag('CTM_LANDING_CONFLICT_RESOLVE', true);
/** True unless `CTM_LANDING_CONFLICT_FIX` is a falsy token. Default ON. */
flags.landingConflictFixEnabled = () => flags.boolFlag('CTM_LANDING_CONFLICT_FIX', true);

// The stranded-work alarm's
// kill switch, DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off) and registered here
// because this is the one file allowed to read `CTM_*` (tools/flag-lint.js). Armed on EVERY box, mirror
// included — the requirement is explicit that the count is present on every box and the mirror is where the
// stranded jobs were — so '0' is the only way to stop a box alarming. The alarm fires on
// `severity:'structural'` unaccounted rows and on a non-empty `order` with no live runner, never on
// residual rows however many. `CTM_LANDING_UNACCOUNTED_TICK_MS` sets the timer's period.
flags.registerFlag('CTM_LANDING_UNACCOUNTED_ALARM', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The box-local stranded-work alarm ticks (default every CTM_LANDING_UNACCOUNTED_TICK_MS, 5 min) and pushes once per (signature, interval): it fires on one or more `severity:structural` rows in this box\'s census and on a non-empty `order` with no live runner, and never on `severity:residual` rows however many; armed on every box, integrator or mirror; 0 leaves the timer off',
});

/** True unless `CTM_LANDING_UNACCOUNTED_ALARM` is a falsy token. Default ON. */
flags.landingUnaccountedAlarmEnabled = () => flags.boolFlag('CTM_LANDING_UNACCOUNTED_ALARM', true);

// The lane-landing producer's kill
// switch, DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off). When ON, the 2 s
// program sweep raises ONE `lane.landing` row to a program's EM per (job, terminal state) its lanes'
// session landing views show — the SAME view the sidebar chip renders — needing no TL report and no
// `waiting_on`. '0' makes the sweep return `[]` and changes nothing else: byte-for-byte today's
// behaviour. Read at CALL time through `laneLandingEmEnabled`, so a per-process flip is honoured.
flags.registerFlag('CTM_LANE_LANDING_EM', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The 2 s program sweep raises ONE lane.landing row to a program\'s EM per (job, terminal state) its lanes\' session landing views show (the SAME view the sidebar chip renders), needing no TL report and no waiting_on; 0 writes no such row and restores today\'s behaviour exactly',
});

/**
 * True unless `CTM_LANE_LANDING_EM` is a falsy token. Default ON. `env` is the caller's own
 * map (a test's), parsed by the same core `process.env` is, never a second parser — the same shape
 * `lib/program/delivery-class.js#wakeBudgetEnabled` uses.
 */
flags.laneLandingEmEnabled = (env) => {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return flags.boolFlag('CTM_LANE_LANDING_EM', true);
  return flags.createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_LANE_LANDING_EM', true);
};

// The alarm's two periods — the timer's own period and the re-fire interval — are READ
// HERE, beside the switch above and for the same reason: this is the module that owns flag reads, so
// `lib/landing/unaccounted-alarm.js` holds no raw accessor call and the two siblings (ALARM and its
// periods) resolve through one module. `default` is the caller's own constant, passed in, so the
// module's numbers stay in the module; a non-finite/absent value reads as that default, and a
// non-positive period is the alarm's other off switch (see the timer's `start`).
flags.landingUnaccountedTickMs = (def = 0) => flags.intFlag('CTM_LANDING_UNACCOUNTED_TICK_MS', def);
flags.landingUnaccountedAlarmIntervalMs = (def = 0) => flags.intFlag('CTM_LANDING_UNACCOUNTED_ALARM_INTERVAL_MS', def);

// The HOLD PROBE's whole-probe
// wall-clock budget, in SECONDS. Registered here — the one module that owns flag reads — so
// `lib/landing/verifier-hold-probe.js` takes the value through `intFlag` and never holds a raw accessor
// call. Default 1800 and DEFAULT ON in source: the predicate is `value !== '0'` (a falsy token disables
// only the *cap*, not the probe). When the budget IS exhausted, the identities it did not reach are
// reported `unprobed` and are never called passing or failing.
flags.registerFlag('LAND_VERIFY_PROBE_TOTAL_S', {
  kind: 'int', default: 1800, expires: null,
  desc: 'Whole-probe wall-clock budget for the hold probe, in seconds. Identities not reached are reported unprobed and are NEVER called passing or failing.',
});

// The two flags the probe's ADVANCE
// arm reads (registered here — the one module that owns flag reads — so `verifier-hold-probe.js` takes
// them through `boolFlag`/`intFlag` and never holds a raw accessor call).
//
// LAND_PROBE_ADVANCE is the kill switch. Default ON in source (`boolFlag`'s falsy set is
// `'0'`/false/no/off): a probe that measured EVERY held identity green advances
// `refs/landing/validated/<target>` to the tip it probed with NO full gate. `0` restores today's
// behaviour EXACTLY — a cleared probe falls through and the full gate runs.
flags.registerFlag('LAND_PROBE_ADVANCE', {
  kind: 'bool', default: true, expires: null,
  desc: 'A hold probe that measured every held identity green advances the validated fence to the probed tip with no full gate; 0 restores today\'s behaviour exactly — a clear probe falls through to the full gate.',
});

// The AUTOMATION half of
// the per-agent enable switch. `CTM_DISABLED_AGENTS` is a comma list of agent CLI names ("codex,gemini")
// that are neither offered by the new-session picker nor launchable anywhere; read HERE — the one file
// allowed to read `CTM_*` (tools/flag-lint.js) — by lib/agent-cli-prefs.js. Default '' (the ON state)
// disables NOTHING; an absent, empty or whitespace-only value is the same as unset. The canonical
// switch is the persisted preference file (`<dataDir>/agent-cli-prefs.json`); this env var is the
// automation hook, and both are unioned by lib/agent-cli-prefs.js#getDisabledAgents.
flags.registerFlag('CTM_DISABLED_AGENTS', {
  kind: 'string', default: '', expires: null,
  desc: "Comma-separated agent CLI names (e.g. 'codex,gemini') that CTM neither offers in the new-session picker nor launches: both are refused with code `agent_disabled`. '' (the default) disables nothing; the persisted `<dataDir>/agent-cli-prefs.json` is the canonical switch and this env var is unioned with it.",
});

/** The names `CTM_DISABLED_AGENTS` lists, trimmed + de-duplicated; [] when unset (nothing disabled). */
flags.disabledAgentsList = () => {
  const raw = flags.strFlag('CTM_DISABLED_AGENTS', '');
  const seen = new Set();
  const out = [];
  for (const entry of String(raw).split(',')) {
    const name = entry.trim().toLowerCase();
    if (name && !seen.has(name)) { seen.add(name); out.push(name); }
  }
  return out;
};

// LAND_FENCE_REUSE_COMMITS is a FRESHNESS WINDOW, counted in COMMITS, never minutes: this repo runs
// a handful of full runs per day, so a wall-clock TTL would silently drop a hold that was simply never
// re-run. 1300 is Chromium CQ's own reuse window. An ADVANCE requires the
// probed tip to be at most this many commits from the tip the hold was raised on.
flags.registerFlag('LAND_FENCE_REUSE_COMMITS', {
  kind: 'int', default: 1300, expires: null,
  desc: 'How far main may move (in commits) before a probe result is too stale to advance the validated fence on — Chromium CQ\'s 1300-commit reuse window. A probed tip more than this many commits from the held tip does not advance.',
});

// The DEV-INSTANCE
// predicate. A CTM dev instance is built from a primary snapshot (tools/oss-instance.sh via tools/dev.sh,
// which exports CTM_DEV_INSTANCE=1), so it carries the primary's MACHINE CATALOG and would otherwise
// join the pool as a hub and sweep the live peers. This flag makes such an instance a non-participant:
// no capture tick, no sweep, and 409 `pool_dev_instance` on both pool-config routes. Read HERE — the
// one file allowed to read `CTM_*` (tools/flag-lint.js) — and exposed as a predicate, so
// server/init/09.js and lib/api/pool-config.js hold no raw accessor call. Polarity is `=== '1'` (a
// registered `bool`), never `isDevOrTestProcess`: that is also true under NODE_ENV=test, and the
// booted route test needs a PARTICIPATING pool.
flags.registerFlag('CTM_DEV_INSTANCE', {
  kind: 'bool', default: false, expires: null,
  desc: 'This process is a CTM dev instance (tools/dev.sh exports CTM_DEV_INSTANCE=1): it never captures, sweeps, serves or accepts pool registers — no tick, no sweep, and 409 pool_dev_instance on GET/PUT /api/pool/config.',
});

/** True only when `CTM_DEV_INSTANCE === '1'` (a dev instance does not participate in the pool). */
flags.ctmDevInstance = () => process.env.CTM_DEV_INSTANCE === '1';

// The DEV-INSTANCE
// SANDBOX POOL switch. This flag makes a dev instance a non-participant so a snapshot catalog can never reach
// a live peer. The proof still needs TWO dev instances to pool — safely — so it adds
// exactly one exception: a dev instance may join a pool only when this flag is set AND every machine
// row's dial origin is loopback (server/init/09.js composes the guard; lib/pool-config.js owns
// `createPoolSandboxGuard`/`allRowsLoopback`). Default OFF: unset keeps non-participant behaviour
// byte-for-byte. Registered here — the ONE file allowed to read `CTM_*` (tools/flag-lint.js) — and read
// through the predicate below, so no raw accessor call leaves this module.
flags.registerFlag('CTM_DEV_POOL_SANDBOX', {
  kind: 'bool', default: false, expires: null,
  desc: 'A CTM dev instance may join a pool ONLY when this is on AND every machine row\'s dial origin is loopback (127.0.0.1 / ::1 / localhost); one non-loopback row logs pool_sandbox_refused once and keeps the instance a non-participant. Off/unset keeps the previous behaviour.',
});

/** True only when `CTM_DEV_POOL_SANDBOX` is a truthy token. Default OFF. */
flags.devPoolSandbox = () => flags.boolFlag('CTM_DEV_POOL_SANDBOX', false);

// The DEV/TEST-ONLY capture
// fixture. On a dev or test instance a readable PNG named here is copied to the capture tmp file
// instead of running `screencapture`, and the Screen Recording preflight is skipped — so the capture
// path can be walked end to end (overlay, a held-socket load, the waiting card) with no Screen
// Recording grant, no hotkey daemon, and on Linux. Read HERE — the one file allowed to read `CTM_*`
// (tools/flag-lint.js) — and handed out as a value, so no raw `process.env` read leaves this module.
flags.registerFlag('CTM_SCREENSHOT_CAPTURE_FIXTURE', {
  kind: 'string', default: '', expires: null,
  desc: 'Dev/test only: absolute path to a readable PNG that screenshotCaptureCommand copies to the capture tmp file instead of running screencapture, and that skips the Screen Recording preflight. Ignored on every non-dev/test role (primary, installed, unknown), so an owner or a paired box can never be pointed at it.',
});

/**
 * The capture-fixture path, or '' when the fixture does not apply. The role gate is the kernel's
 * dev/test predicate (`isDevOrTestProcess`: `CTM_DEV_INSTANCE==='1' || NODE_ENV==='test'`), spelled out
 * here rather than imported: dependency-lint forbids `lib/** -> lib/kernel/*.js` (and the allowed seam,
 * `lib/kernel/index.js`, requires `kernel/diag-log`, which requires this file back — a cycle), which is
 * the same reason `ctmDevInstance` above reads the env directly. This file is the one `CTM_*` reader
 * (tools/flag-lint.js), so a non-dev/test role — an owner's primary, an installed box, an unknown
 * instance — ignores the env entirely. A blank value or a path that is not a readable regular file also
 * answers '', and the capture then runs the real `screencapture` and the real preflight.
 */
flags.screenshotCaptureFixture = (env = process.env) => {
  if (!(env.CTM_DEV_INSTANCE === '1' || env.NODE_ENV === 'test')) return '';
  const candidate = String(env.CTM_SCREENSHOT_CAPTURE_FIXTURE || '').trim();
  if (!candidate) return '';
  try {
    if (!fs.statSync(candidate).isFile()) return '';
    fs.accessSync(candidate, fs.constants.R_OK);
    return candidate;
  } catch { return ''; }
};

// The
// owner-PRESENCE local-capture kill switch. DEFAULT ON in source (`boolFlag`'s falsy set is
// `'0'`/false/no/off, i.e. the `value !== '0'` polarity). Read HERE — the one file allowed to
// read `CTM_*` (tools/flag-lint.js) — so lib/owner-presence-runtime.js holds no raw accessor call. With
// it off, no surface is created from any socket and no beat is accepted; nothing else changes.
flags.registerFlag('CTM_OWNER_PRESENCE', {
  kind: 'bool', default: true, expires: null,
  desc: 'Owner-presence capture: this machine tracks the owner surfaces (desktop/phone/tablet sockets) whose door is the owner\'s, feeding the in-memory presence model. 0 restores today\'s behaviour exactly — no surface is created and no presence-beat is accepted.',
});

/** True unless `CTM_OWNER_PRESENCE` is a falsy token. Default ON. */
flags.ownerPresenceEnabled = () => flags.boolFlag('CTM_OWNER_PRESENCE', true);

// The signed-prompt-
// provenance kill switch. DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off, i.e. the
// `value !== '0'` polarity). Read HERE — the one file allowed to read `CTM_*`
// (tools/flag-lint.js) — so lib/prompt-origin-sign.js holds no raw accessor call. With it OFF, the
// origin mints NO signature and no forwarder countersigns, and the receiver runs no verify: the
// provenance row is exactly today's `direct`/`relayed` (record-only) and nothing about delivery
// changes (a failed or absent sign/verify is never authority and never blocks a prompt).
flags.registerFlag('CTM_PROVENANCE_SIGN', {
  kind: 'bool', default: true, expires: null,
  desc: 'Signed prompt provenance: the origin signs the relayed prompt-provenance stamp with this machine\'s Ed25519 member key, each forwarder countersigns ARC-style and the receiver verifies the chain against the pinned member keys before recording the row; 0 mints no signature, countersigns nothing and verifies nothing — today\'s direct/relayed record-only behaviour.',
});

/** True unless `CTM_PROVENANCE_SIGN` is a falsy token. Default ON. */
flags.provenanceSignEnabled = () => flags.boolFlag('CTM_PROVENANCE_SIGN', true);

// The SIGNED-CHAIN OWNER-AUTHORITY switch. DEFAULT ON in
// source (`boolFlag`'s falsy set is `'0'`/false/no/off, i.e. the `value !== '0'` polarity).
// Read HERE — the one file allowed to read `CTM_*` (tools/flag-lint.js) — so lib/owner-evidence-rows.js
// holds no raw accessor call. When ON, a submission whose ctm_prompt_provenance row is a fully verified
// owner chain (`chain_verified = 1` + the claimed actor is the owner + the authenticated delivering
// peer is the last signer) is the owner's own relayed prompt and is marked `ownerDevice:true`, exactly
// like a passkey-bound paired device (this is the ONE exception). `0` restores today's
// behaviour EXACTLY: no submission gains authority from a signed chain.
flags.registerFlag('CTM_PROVENANCE_AUTHORITY', {
  kind: 'bool', default: true, expires: null,
  desc: 'A submission whose provenance row is a fully verified owner signature chain (chain_verified=1, the claimed actor is the owner, the authenticated delivering peer is the last signer) counts as the owner\'s own prompt; 0 restores today\'s behaviour exactly — no submission gains authority from a signed chain.',
});

/** True unless `CTM_PROVENANCE_AUTHORITY` is a falsy token. Default ON. */
flags.provenanceAuthorityEnabled = () => flags.boolFlag('CTM_PROVENANCE_AUTHORITY', true);

// The PUSH-SUPPRESSION switch. DEFAULT ON in source
// (`boolFlag`'s falsy set is
// `'0'`/false/no/off, i.e. the `value !== '0'` polarity). With it on, while the owner is
// actively on a web/tablet surface a LOW/NORMAL phone push is deferred by `owner-route.DELAYED_PUSH_MS`
// (120 s) and sent only if the item is still unseen; approvals and `high` severity always push at once.
// Registered here — the one file allowed to read `CTM_*` (tools/flag-lint.js) — so
// lib/mobile-notification-dispatcher.js holds no raw accessor call. `0` restores today's push timing
// exactly (owner-route ORDERING still applies; there is no deferral).
flags.registerFlag('CTM_PRESENCE_PUSH_SUPPRESS', {
  kind: 'bool', default: true, expires: null,
  desc: 'Owner-active push suppression: while the owner is actively on a web/tablet surface, a low/normal-severity phone push is deferred by 120 s and sent at that time only if the item is still unseen; approvals and high severity always push at once. 0 restores today\'s immediate push timing.',
});

/** True unless `CTM_PRESENCE_PUSH_SUPPRESS` is a falsy token. Default ON. */
flags.presencePushSuppressEnabled = () => flags.boolFlag('CTM_PRESENCE_PUSH_SUPPRESS', true);

// The structured
// AskUserQuestion channel's kill switch, DEFAULT ON in source (`!== '0'`
// is the ON polarity), REGISTERED here so the flag is declared on the module every CTM flag reader already
// requires. The read itself lives in `lib/approval-hook.js#questionHookEnabled(env)`, which takes
// the env object resolve-launch-params.js hands it — exactly how `CTM_APPROVAL_HOOK` is read
// (`hookEnabled(env)`), so this file needs no raw `process.env.CTM_*` member for it and the flag
// adds no unregistered feature-flag surface to the ownership inventory. `0` leaves the injected
// `--settings` without the PermissionRequest AskUserQuestion entry; the fallback screen card and
// Claude's own native dialog are unaffected.
flags.registerFlag('CTM_QUESTION_HOOK', {
  kind: 'bool', default: true, expires: null,
  desc: "Inject a PermissionRequest hook scoped to AskUserQuestion into every Claude session CTM spawns, so CTM can answer Claude's question dialogs structurally (updatedInput.answers) and ship them to the phone as tail.choice.form; 0 omits the entry and leaves the native dialog and the screen-scraped card.",
});

// The hub PIN for door
// box-lane calls. An instance id or display name; empty (the default) means "choose the hub whose
// chrome.status says chromeHost+listening, or refuse chrome_host_ambiguous". Registered here — the one
// module that owns flag reads (tools/flag-lint.js) — and exposed as a predicate so lib/chrome-door/
// hub-choice.js takes the value through `strFlag` and holds no raw accessor call.
flags.registerFlag('CTM_CHROME_HUB', {
  kind: 'string', default: '', expires: null,
  desc: "Pins which connected hub a chrome-door box-lane call is forwarded to: an instance id or display name ('' = choose the hub whose chrome.status reports chromeHost+listening; none/several -> chrome_host_ambiguous naming every hub and the fix 'set CTM_CHROME_HUB=<name> on this machine, or disconnect one hub').",
});

/** The hub pin for door box-lane calls; '' means "auto-choose or refuse". */
flags.chromeHubPin = () => flags.strFlag('CTM_CHROME_HUB', '');

// The
// standby box (pool coordinatorIds[1]) registers itself with the relay as the phone name's
// standby, pre-holds its certificate, mirrors phone sign-in and serves the name while the
// coordinator is away. Default OFF: unset keeps today's behaviour exactly (the standby makes no
// relay call at all). The relay side is a second, independent opt-in (admin standby grace).
flags.registerFlag('CTM_RELAY_STANDBY_TAKEOVER', {
  kind: 'bool',
  default: false,
  expires: null,
  desc: 'The pool standby (coordinatorIds[1]) registers as the relay standby for the phone name, pre-holds its certificate and mirrors phone sign-in, so the relay edge can serve the phone URL from it while the coordinator is offline past the relay grace; unset/0 keeps today (no standby relay call)',
});

/** True only when `CTM_RELAY_STANDBY_TAKEOVER` is a truthy token. Default OFF. */
flags.relayStandbyTakeoverEnabled = () => flags.boolFlag('CTM_RELAY_STANDBY_TAKEOVER', false);

// The
// relayed LINK-STATE push. Default ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off), so
// '0' is the only way to stop the hub telling a page that its link to a box is silent or closed and
// how many keys are held / were refused. Registered here — the one file allowed to read `CTM_*`
// (tools/flag-lint.js) — with the predicate the caller (lib/relay-link-state.js) takes, so no module
// outside this file holds a raw accessor call.
flags.registerFlag('CTM_RELAY_LINK_STATE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The hub pushes `relay-link-state {machine, state, silentForMs, heldKeys, refusedKeys, refusedReason}` to every page socket viewing a session on a relayed machine\'s link (silent past the 4 s probe deadline, closed when the link is destroyed); with CTM_RELAY_HELD_KEYS on the frame also carries `replayedKeys`, `heldExpiresInMs` and `discardedKeys`; the composer chrome shows the count and a sentence, never a typed character; 0 stops the push',
});

/** True unless `CTM_RELAY_LINK_STATE` is a falsy token. Default ON. */
flags.relayLinkStateEnabled = () => flags.boolFlag('CTM_RELAY_LINK_STATE', true);
flags.linkQualityAdaptEnabled = () => flags.boolFlag('CTM_LINK_QUALITY_ADAPT', true); // Default ON; '0' restores the fixed 4 s probe, the hello backoff reset and the fixed 3 s sweep timeout
flags.peerKeepAliveEnabled = () => flags.boolFlag('CTM_PEER_KEEPALIVE', true); // Default ON; '0' restores one pinned connection per request (no keep-alive agent)

// The HELD-KEYS text. WITH this ON, the hub's `relay-link-state` frame carries the held keys' own
// characters (`held`) and any refused keys' text (`refused`) for the session the receiving page
// socket views, and the composer renders "Link to <machine> lost Ns · held: <glyphs>" plus a
// "N keys not delivered — retype: <glyphs>" list. OFF is exactly: `held`/`refused` are absent
// and the page shows the count-only sentence ("M keys held"). Default ON in source (the falsy
// set is `'0'`/false/no/off); registered here — the one file allowed to read `CTM_*`
// (tools/flag-lint.js) — so no module outside this file holds a raw accessor call.
flags.registerFlag('CTM_RELAY_HELD_KEYS', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The hub carries the held keys\' own characters in the `relay-link-state` frame (DOM text only, outside .xterm-screen, never term.write) so the composer can show "Link to <machine> lost Ns · held: <glyphs>" and a "N keys not delivered — retype: <glyphs>" list for agent-composer sessions; the frame also carries `replayedKeys` (delivered on the frame that closes a held run), `heldExpiresInMs` (the 60 s replay window left for the session\'s oldest held key) and `discardedKeys` (the count the frame answering a `relay-held-discard` deleted); a plain shell session keeps the count-only sentence; 0 keeps the count-only banner and ignores `relay-held-discard`',
});

/** True unless `CTM_RELAY_HELD_KEYS` is a falsy token. Default ON. */
flags.relayHeldKeysEnabled = () => flags.boolFlag('CTM_RELAY_HELD_KEYS', true);

// The self-restart
// watchdog flags. The watchdog itself (lib/self-restart-watchdog.js) takes its switches through an
// injected `flags`/`deps` object and reads NO env of its own, so every switch is declared here — the
// ONE module allowed to read `CTM_*` (tools/flag-lint.js) — and handed over by the boot wiring
// (server/init/06.js). Registered here so the ownership inventory (`listFlags()`) and the manifest
// see one spec per name, with the `!== '0'` polarity.
//
// `CTM_SELF_RESTART_WATCH` (default ON): the whole watchdog. `0` opens no timer and probes nothing
// `CTM_SELF_RESTART` (default ON): detection and evidence stay, but a verdict never restarts
// (mode `detect_only`). `CTM_SELF_RESTART_DEV` (default OFF): roles `dev`/`test` are OFF unless this
// is `1`, so a test/dev instance is never restarted on its own.
flags.registerFlag('CTM_SELF_RESTART_WATCH', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The box self-restart watchdog: a 30 s active probe of the main loopback port, every bound LAN TLS address, fd availability and outbound-link errno; 0 opens no timer and probes nothing. Default ON in source.',
});
flags.registerFlag('CTM_SELF_RESTART', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The box self-restart watchdog\'s RESTART action: 0 keeps detection, evidence and the diagnostics surface but never restarts (mode detect_only). Default ON in source.',
});
flags.registerFlag('CTM_SELF_RESTART_DEV', {
  kind: 'bool',
  default: false,
  expires: null,
  desc: 'Run the self-restart watchdog on dev and test roles. Default OFF: a dev or test instance never runs the watchdog, and never restarts itself, unless this is 1.',
});
// Dev/test-only compression tunables. A box can never be talked into a 1 s probe: the wiring
// passes these ONLY when resolveInstanceRole() is 'dev' or 'test', and the watchdog's policy defaults
// (lib/self-restart-policy.js DEFAULTS) hold everywhere else.
flags.registerFlag('CTM_SELF_RESTART_PROBE_MS', {
  kind: 'int',
  default: 30000,
  expires: null,
  desc: 'Dev/test only: the watchdog probe interval; ignored unless the instance role is dev or test.',
});
flags.registerFlag('CTM_SELF_RESTART_BOOT_GRACE_MS', {
  kind: 'int',
  default: 600000,
  expires: null,
  desc: 'Dev/test only: the watchdog boot grace; ignored unless the instance role is dev or test.',
});
flags.registerFlag('CTM_SELF_RESTART_MIN_INTERVAL_MS', {
  kind: 'int',
  default: 1800000,
  expires: null,
  desc: 'Dev/test only: the minimum spacing between self-restarts; ignored unless the instance role is dev or test.',
});
// The dev/test fault seam. '' is off; the other two values inject an EMFILE into a dev/test
// process on purpose (proving detection and restart recovery). Refused on roles primary/installed by lib/self-restart-fault.js.
flags.registerFlag('CTM_SELF_RESTART_FAULT', {
  kind: 'string',
  default: '',
  expires: null,
  desc: "Dev/test fault seam: '' off, 'emfile-once' injects EMFILE once then writes a marker so a relaunch skips it, 'emfile-always' injects on every boot. Refused on roles primary/installed.",
});
// The agent-escalation off switch. Detection, restarts and incident recording all
// keep working with it off — only the debugger LAUNCH stops. Default ON in source, like every flag here.
flags.registerFlag('CTM_SELF_RESTART_AGENT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Run the self-restart debugger escalation (launch a one-off agent session on an incident). Default ON; 0 disables the launch only — detection, restarts and incidents still record.',
});

/** True unless `CTM_SELF_RESTART_WATCH` is a falsy token. Default ON. */
flags.selfRestartWatchEnabled = () => flags.boolFlag('CTM_SELF_RESTART_WATCH', true);

/** True unless `CTM_SELF_RESTART` is a falsy token. Default ON (0 = detect-only). */
flags.selfRestartEnabled = () => flags.boolFlag('CTM_SELF_RESTART', true);

/** True only when `CTM_SELF_RESTART_DEV` is a truthy token. Default OFF (roles dev/test). */
flags.selfRestartDevEnabled = () => flags.boolFlag('CTM_SELF_RESTART_DEV', false);

/** Dev/test-only probe interval. Caller applies it only when the instance role is dev/test. */
flags.selfRestartProbeMs = () => flags.intFlag('CTM_SELF_RESTART_PROBE_MS', 30000);

/** Dev/test-only boot grace. Caller applies it only when the instance role is dev/test. */
flags.selfRestartBootGraceMs = () => flags.intFlag('CTM_SELF_RESTART_BOOT_GRACE_MS', 600000);

/** Dev/test-only minimum self-restart spacing. Caller applies it only when role is dev/test. */
flags.selfRestartMinIntervalMs = () => flags.intFlag('CTM_SELF_RESTART_MIN_INTERVAL_MS', 1800000);

/** The dev/test fault seam mode: '' | 'emfile-once' | 'emfile-always'. */
flags.selfRestartFault = () => flags.strFlag('CTM_SELF_RESTART_FAULT', '');

/** The agent-escalation off switch. True unless `CTM_SELF_RESTART_AGENT` is falsy. */
flags.selfRestartAgentEnabled = () => flags.boolFlag('CTM_SELF_RESTART_AGENT', true);

// The usage-limit
// resume surface. All three are DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off).
// Registered here — the ONE file allowed to read `CTM_*` (tools/flag-lint.js) — and read through the
// predicates below.
//
//   CTM_USAGE_LIMIT             the WHOLE surface: the adapter claim in the wait path, the hook
//                               routing, the episode store, the identity poll and the HTTP API.
//                               '0' restores today's generic dialog path byte-for-byte.
//   CTM_USAGE_LIMIT_AUTO_RESET  auto-resume on the `reset` clear signal. It spends nothing, so it is
//                               default ON. '0' leaves the episode waiting for the owner's "Resume all".
//   CTM_USAGE_LIMIT_AUTO_ACCOUNT auto-resume on the `account_changed` clear signal (the user's own
//                               action, seen by the identity re-probe). Default ON; its own off flag.
flags.registerFlag('CTM_USAGE_LIMIT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The usage-limit resume surface: a provider adapter claims a limit screen in the wait path (dialog_kind usage_limit), hooks feed the adapter, episodes group the sessions, the identity poll runs while an episode is open, and the HTTP API serves/acts on the episodes; 0 restores today\'s generic dialog path',
});
flags.registerFlag('CTM_USAGE_LIMIT_AUTO_RESET', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Auto-resume a usage-limit episode on the `reset` clear signal (now >= resetsAtMs + 60 s); it spends nothing, so it is default ON. 0 leaves the episode for the owner\'s "Resume all"',
});
flags.registerFlag('CTM_USAGE_LIMIT_AUTO_ACCOUNT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Auto-resume a usage-limit episode on the `account_changed` clear signal (the identity re-probe saw a different account — the user\'s own switch); default ON, its own off flag. 0 leaves the episode for the owner\'s "Resume all"',
});
flags.registerFlag('CTM_USAGE_LIMIT_SERVED_DISPROVES', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A successful Claude turn end (a `Stop` hook, never a `StopFailure`) is evidence the provider works here now, so a later success disproves a stale usage-limit episode for lane PLACEMENT: the served row carries `disprovedAtMs` and placement no longer filters that box+provider. The episode itself stays listed for its member. 0 restores today\'s filter',
});

/** True unless `CTM_USAGE_LIMIT` is a falsy token. Default ON. */
flags.usageLimitEnabled = () => flags.boolFlag('CTM_USAGE_LIMIT', true);
/** True unless `CTM_USAGE_LIMIT_AUTO_RESET` is a falsy token. Default ON. */
flags.usageLimitAutoResetEnabled = () => flags.boolFlag('CTM_USAGE_LIMIT_AUTO_RESET', true);
/** True unless `CTM_USAGE_LIMIT_AUTO_ACCOUNT` is a falsy token. Default ON. */
flags.usageLimitAutoAccountEnabled = () => flags.boolFlag('CTM_USAGE_LIMIT_AUTO_ACCOUNT', true);
/** True unless `CTM_USAGE_LIMIT_SERVED_DISPROVES` is a falsy token. Default ON. */
flags.usageLimitServedDisprovesEnabled = () => flags.boolFlag('CTM_USAGE_LIMIT_SERVED_DISPROVES', true);

// The phone prompt view's Interrupt
// control (the `interrupt` key = one Ctrl-C). DEFAULT ON in source (`boolFlag`'s falsy set is
// `'0'`/false/no/off, i.e. the `!== '0'` polarity), never a plist/.env flag. `0` refuses the
// key with `invalid_screen_key` and writes nothing. Registered here — the ONE module allowed to read
// `CTM_*` (tools/flag-lint.js) — and read through `boolFlag` in lib/api/remote-screen-input.js, so no
// raw process.env read enters the tree.
flags.registerFlag('CTM_PHONE_PROMPT_INTERRUPT_ENABLED', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The phone prompt view\'s Interrupt control sends exactly one Ctrl-C (\\x03) through session.screen_keys, as a lone key, never twice inside PHONE_PROMPT_INTERRUPT_REPEAT_MS. 0 refuses `interrupt` with invalid_screen_key and writes nothing',
});

// The create-time LEAD policy
// switch. When ON (the default — `boolFlag`'s falsy set is `'0'`/false/no/off, i.e. the
// `!== '0'` polarity), `resolveLaneReview` builds a lane's cell + role pair and the model recommender
// lets the policy decide the lane's LEAD (strong or economy) instead of the class gate alone. `'0'`
// restores today's model-choice path byte-for-byte.
flags.registerFlag('CTM_LEAD_POLICY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The create-time lead policy decides a lane\'s lead (strong or economy) from its cell (work_type/nature/risk), the pair\'s calibration record and the probation concurrency cap, on the auto model path only; 0 restores today\'s class-gate model choice byte-for-byte',
});

/** True unless `CTM_LEAD_POLICY` is a falsy token. Default ON. */
flags.leadPolicyEnabled = () => flags.boolFlag('CTM_LEAD_POLICY', true);

// A tools/flag-lint.js census: lib/session-jobs.js read these 18 CTM_*/MEMDA_* flags as raw
// `process.env.NAME` members. They are routed through here — the ONE file allowed to read them — as
// RAW-string accessors, so every call site keeps its exact surrounding parser
// (`Number(...) || d`, `positiveInteger(...)`, `!== '0'`, `!== '1'`) and its exact evaluation time
// (a read inside a function/closure stays call time; the module-load read stays module load).
// Deliberately NOT boolFlag/intFlag/strFlag: those trim and normalise tokens (''-aware, TRUTHY/FALSY
// sets), which would change behaviour for '', ' 0', 'abc', negative and fractional values. One named
// function per flag, each a LITERAL member read — never `process.env[name]`, which would only hide
// the read from the lint instead of routing it.
flags.sessionJobsEnv = Object.freeze({
  relinkReaddirTtlMs: () => process.env.CTM_RELINK_READDIR_TTL_MS, // lib/session-jobs.js:81 (module load)
  startupMaintenanceGraceMs: () => process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS, // :183, :1245
  maintInteractiveDeferMs: () => process.env.CTM_MAINT_INTERACTIVE_DEFER_MS, // :231
  maintInteractiveMaxDeferMs: () => process.env.CTM_MAINT_INTERACTIVE_MAX_DEFER_MS, // :232
  sessionCountTruth: () => process.env.CTM_SESSION_COUNT_TRUTH, // :262 (`!== '0'`)
  jsonlReconOffload: () => process.env.CTM_JSONL_RECON_OFFLOAD, // :300 (`!== '0'`)
  jsonlReconParseBatch: () => process.env.CTM_JSONL_RECON_PARSE_BATCH, // :564
  ghostReaperRowsPerRun: () => process.env.CTM_GHOST_REAPER_ROWS_PER_RUN, // :616
  metadataSyncRowsPerRun: () => process.env.CTM_METADATA_SYNC_ROWS_PER_RUN, // :693
  metadataSyncColdSweepTicks: () => process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS, // :694
  metadataSyncWriteOffload: () => process.env.CTM_METADATA_SYNC_WRITE_OFFLOAD, // :778 (`!== '0'`)
  memdaRepairDisabled: () => process.env.MEMDA_REPAIR_DISABLED, // :908 (`!== '1'`)
  relinkStatReadpoolTimeoutMs: () => process.env.CTM_RELINK_STAT_READPOOL_TIMEOUT_MS, // :963
  modelSyncIntervalMs: () => process.env.CTM_MODEL_SYNC_INTERVAL_MS, // :1062
  modelSyncOffload: () => process.env.CTM_MODEL_SYNC_OFFLOAD, // :1073 (`!== '0'`)
  cursorImportIntervalMs: () => process.env.CTM_CURSOR_IMPORT_INTERVAL_MS, // :1109
  opencodeImportIntervalMs: () => process.env.CTM_OPENCODE_IMPORT_INTERVAL_MS, // :1128
  startupScanOffmain: () => process.env.CTM_STARTUP_SCAN_OFFMAIN, // :1192 (`!== '0'`)
});

// A tools/flag-lint.js census: lib/read-pool-client.js read these 12 CTM_* flags as raw
// `process.env.NAME` members. They are routed through here — the ONE file allowed to read them — as
// RAW-string accessors, so every call site keeps its exact surrounding parser
// (`Number(...) || d`, `Math.max(floor, ...)`, `!== '0'`) and its exact evaluation time (the
// module-load read at read-pool-client.js:156 stays module load; the constructor reads stay
// constructor reads). Deliberately NOT boolFlag/intFlag/strFlag: those trim and normalise tokens
// (''-aware, TRUTHY/FALSY sets), which would change behaviour for '', ' 0', 'abc', negative and
// fractional values. One named function per flag, each a LITERAL member read — never
// `process.env[name]`, which would only hide the read from the lint instead of routing it.
flags.readPoolClientEnv = Object.freeze({
  isolateInteractive: () => process.env.CTM_READPOOL_ISOLATE_INTERACTIVE, // lib/read-pool-client.js:156 (module load, `!== '0'`)
  readPoolSize: () => process.env.CTM_READ_POOL_SIZE, // :233
  readWorkerOldMb: () => process.env.CTM_READ_WORKER_OLD_MB, // :262
  readWorkerYoungMb: () => process.env.CTM_READ_WORKER_YOUNG_MB, // :263
  readWorkerStackMb: () => process.env.CTM_READ_WORKER_STACK_MB, // :264
  bulkReadProcess: () => process.env.CTM_BULK_READ_PROCESS, // :266 (`!== '0'`)
  opQuarantine: () => process.env.CTM_READPOOL_OP_QUARANTINE, // :313 (`!== '0'`)
  opQuarantineThreshold: () => process.env.CTM_READPOOL_OP_QUARANTINE_THRESHOLD, // :314
  opQuarantineCooldownMs: () => process.env.CTM_READPOOL_OP_QUARANTINE_COOLDOWN_MS, // :315
  loadShed: () => process.env.CTM_LOAD_SHED, // :372 (`!== '0'`)
  // The two CTM_READPOOL_IDLE_* names are memory guards (lint/memory-guard-default.config.json): that
  // lint requires each guard's default to sit beside its read (`Number(process.env.X) || d`, or
  // `!== '0'`), so these three accessors carry the call site's parser verbatim instead of returning
  // the raw string. Same expressions, same evaluation time (the client's constructor), same values.
  idleRetireEnabled: () => process.env.CTM_READPOOL_IDLE_RETIRE_MS !== '0', // :376
  idleRetireMs: () => Math.max(10_000, Number(process.env.CTM_READPOOL_IDLE_RETIRE_MS) || 10 * 60_000), // :377
  idleRetireKeep: () => Math.max(1, Number(process.env.CTM_READPOOL_IDLE_KEEP) || 2), // :381
  // Did the operator set the knob at all? The
  // profile default (small 1 / standard 2) is applied by the reader (lib/read-pool-client.js) when
  // this is false. Kept here, beside the flag's other reads, so `tools/flag-lint.js` still sees one
  // owner for CTM_READPOOL_IDLE_KEEP -- and so this 50 %-reach module does NOT import
  // packages/shared/memory-profile.js, which alone would push that module over the hubFilesOver25Pct ratchet
  // in tools/test-reach-lint.js. Everything else below is unchanged.
  idleRetireKeepIsSet: () => process.env.CTM_READPOOL_IDLE_KEEP !== undefined, // :381
  // (read-pool isolate OOM containment): the fatal-path breadcrumb switch, default
  // ON in source (`!== '0'`), and the test-only abort-op token. Read by lib/read-pool-breadcrumb.js.
  breadcrumbs: () => process.env.CTM_READPOOL_BREADCRUMBS, // lib/read-pool-breadcrumb.js resolveBreadcrumbDir (`!== '0'`)
  testOps: () => process.env.CTM_READ_POOL_TEST_OPS, // lib/read-pool-breadcrumb.js testOpsEnabled (=== '1')
  // (read-pool isolate OOM containment): runs an op declaring `isolation:'process'` in
  // the bulk-read child instead of a worker thread. Default ON in source (`!== '0'`).
  processIsolation: () => process.env.CTM_READPOOL_PROCESS_ISOLATION, // lib/read-pool-isolation.js isolationEnabled (`!== '0'`)
  // (read-pool isolate OOM containment): runs the usage-ledger and transcript-archive
  // workers inside a forked host process instead of a CTM-process worker thread, so a V8 fatal OOM
  // kills only the host. Default ON in source (`!== '0'`); '0' restores the plain thread route.
  workerProcessHost: () => process.env.CTM_WORKER_PROCESS_HOST, // lib/process-hosted-worker.js workerProcessHostEnabled (`!== '0'`)
});

// The TWO-CLOCK switch. ON (the default — `boolFlag`'s falsy set is `'0'`/false/no/off
// (`!== '0'` polarity), a grant keeps its own 24 h PENDING window (`pending_until`) and every
// activation sets `expires_at = now + ttl_ms`, so waiting for the owner can never produce a row
// that expires before it is used. OFF restores today's single clock: the TTL starts at request and an
// activation writes no expiry of its own.
flags.registerFlag('CTM_GRANT_TTL_FROM_APPROVAL', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A pending grant keeps its own 24 h pending window (pending_until) and every activation sets expires_at = now + ttl_ms, so the owner\'s wait never eats the granted duration; 0 keeps today\'s single TTL clock started at request',
});

/** True unless `CTM_GRANT_TTL_FROM_APPROVAL` is a falsy token. Default ON. */
flags.grantTtlFromApprovalEnabled = () => flags.boolFlag('CTM_GRANT_TTL_FROM_APPROVAL', true);

// READ-YOUR-WRITES. ON (the default — `boolFlag`'s falsy set is `'0'`/false/no/off
// (`!== '0'` polarity), the owner-words evidence reader first asks CTM to import the bytes a session's
// provider log holds and the v2 store has not admitted, bounded by 4 s and only while the store is
// behind — so a grant request or an owner-question close never judges a transcript CTM knows is stale.
// OFF skips the check entirely (no store touched) and answers the same 'unavailable' freshness every
// broken seam answers; the pure matcher is unchanged either way.
flags.registerFlag('CTM_GRANT_EVIDENCE_FRESH', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Before reading owner-words evidence, a targeted high-priority conversation import catches the store up to the session\'s provider log (bounded by 4 s); 0 skips the catch-up and answers freshness unavailable',
});

/** True unless `CTM_GRANT_EVIDENCE_FRESH` is a falsy token. Default ON. */
flags.grantEvidenceFreshEnabled = () => flags.boolFlag('CTM_GRANT_EVIDENCE_FRESH', true);

// A pool-bearer caller's identity must come
// from its Ed25519 RFC 9421 signature, not a caller-supplied header/body field. Default ON in source,
// so an upgraded box enforces the proven identity everywhere authority is decided (peerOwner rows, the
// roster push source, the relay actor). '0' (or false/no/off — boolFlag's falsy set) restores today's
// behaviour exactly: nothing new is refused, only the audit fields are still recorded and an unsigned
// owner-row call logs a one-line warning. The mixed-version rollout needs this: members upgrade one at a
// time, so a new box may still receive an unsigned peer-control call from an old box.
flags.registerFlag('CTM_PEER_PROVEN_IDENTITY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A pool-bearer peer-control caller\'s identity is taken from its verified Ed25519 signature (RFC 9421), never a caller-supplied x-ctm-sync-peer header/body field; 0 restores today\'s behaviour',
});

/** True unless `CTM_PEER_PROVEN_IDENTITY` is a falsy token. Default ON. */
flags.peerProvenIdentityEnabled = () => flags.boolFlag('CTM_PEER_PROVEN_IDENTITY', true);

// RE-ATTEST WHEN THE WORDS ARRIVE. ON (the default — `boolFlag`'s falsy set is `'0'`/false/no/off, the
// `!== '0'` polarity), a pending grant stamped `pending_reason` is re-attested with its stored
// quote when an import admits owner rows or the 15 s backstop tick runs, so it activates with no EM
// call and no click. OFF skips the stamp-driven tick AND the import trigger entirely — nothing
// re-attests, and a request answers exactly as it was left. The pure matcher is unchanged either way.
flags.registerFlag('CTM_GRANT_REATTEST', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A pending grant stamped pending_reason is re-attested with its stored quote on an import commit or a 15 s backstop tick (armed only while such a row exists), so it activates with no EM call or click; 0 runs neither trigger',
});

/** True unless `CTM_GRANT_REATTEST` is a falsy token. Default ON. */
flags.grantReattestEnabled = () => flags.boolFlag('CTM_GRANT_REATTEST', true);

// THE IMPLICIT GO. ON (the
// default — `boolFlag`'s falsy set is `'0'`/false/no/off, the `!== '0'` polarity), an owner's
// plain go word ("approved", "go", "ship it", "push" …) binds ONE pending git_push grant when exactly
// one READY push target exists, the EM restated it in the message right before the go, exactly one push
// is pending, and the target is not a force push. OFF restores every pre-change answer byte-for-byte
// (lib/program/implicit-go.js#implicitGoEnabled).
flags.registerFlag('CTM_GRANT_IMPLICIT_GO', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A plain owner go word binds one pending git_push grant when exactly one READY push target exists, the EM restated it just before the go, exactly one push is pending, and the target is not a force push; 0 restores every pre-change answer',
});

// A CTM program,
// lane or session-ask notice typed into a CODEX lead's PTY is wrapped whole as a Codex contextual
// fragment (`<codex_internal_context source="ctm_program">…</codex_internal_context>`), so Codex's
// remote compaction drops it instead of retaining it verbatim in the 64k user-message budget. ON by
// default in source (`boolFlag`'s falsy set is `'0'`/false/no/off — the `!== '0'` polarity),
// and read at CALL time so a flip needs no restart. Claude leads, inbox-watch delivery and the
// board are unchanged; the owner's own prompts and `/compact` never reach the wrapped sink.
flags.registerFlag('CTM_CODEX_NOTICE_CONTEXT_FRAGMENT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A program/lane/session-ask notice delivered to a Codex lead through the local PTY sink is wrapped as a Codex contextual fragment (<codex_internal_context source="ctm_program">) so remote compaction drops it; 0 leaves every notice byte-identical to today',
});

/** True unless `CTM_CODEX_NOTICE_CONTEXT_FRAGMENT` is a falsy token. Default ON. */
flags.codexNoticeContextFragmentEnabled = () => flags.boolFlag('CTM_CODEX_NOTICE_CONTEXT_FRAGMENT', true);

// The daily
// disk reaper's seven flags. They are REGISTERED here — the one module every CTM flag reader already
// requires — so `lib/disk-reaper/job.js` holds no raw `process.env.CTM_*` read (tools/flag-lint.js) and
// every value comes through the same typed parser `'0'`/false/no/off share. CTM_DISK_REAPER and
// CTM_DISK_ALARM default ON in source (`boolFlag`'s falsy set is the `!== '0'` polarity).
flags.registerFlag('CTM_DISK_REAPER', {
  kind: 'bool', default: true, expires: null,
  desc: 'The daily worktree+scratch disk reaper job runs on the primary instance; 0 disables the scheduled run entirely (the hourly alarm is CTM_DISK_ALARM and is unaffected).',
});
flags.registerFlag('CTM_DISK_ALARM', {
  kind: 'bool', default: true, expires: null,
  desc: 'The hourly free-space alarm (statfs on $HOME and each scanned repo; min(CTM_DISK_ALARM_FREE_BYTES, CTM_DISK_ALARM_FREE_PCT%) threshold) dispatches disk_low + a toast + (darwin) a desktop notice; runs even when the reaper is disabled.',
});
flags.registerFlag('CTM_DISK_REAPER_HOUR', {
  kind: 'int', default: 5, expires: null,
  desc: 'Local hour at or after which the daily reaper run is due, once no successful run_end is within 20 h.',
});
flags.registerFlag('CTM_DISK_REAPER_IDLE_HOURS', {
  kind: 'int', default: 72, expires: null,
  desc: 'Passed to the reaper CLI as --idle-hours: a worktree younger than this is never removed.',
});
flags.registerFlag('CTM_DISK_ALARM_FREE_BYTES', {
  kind: 'int', default: 250000000000, expires: null,
  desc: 'Absolute free-space floor for the disk_low alarm, in DECIMAL bytes (250 GB = 250e9); the alarm threshold is the lower of this and CTM_DISK_ALARM_FREE_PCT% of the filesystem.',
});
flags.registerFlag('CTM_DISK_ALARM_FREE_PCT', {
  kind: 'int', default: 10, expires: null,
  desc: 'Percentage free-space floor for the disk_low alarm; the lower of this and CTM_DISK_ALARM_FREE_BYTES applies.',
});
flags.registerFlag('CTM_DISK_REAPER_REPOS', {
  kind: 'string', default: '', expires: null,
  desc: 'Dev/test only: a comma list of fixture repo roots. When set on a dev/test instance it both arms the scheduled run (otherwise off there) and is passed as --repo for each entry.',
});

// The dev-instance sync-I/O
// COST INJECTOR. Registered here so lib/sync-io-census.js reads it through this one parser
// instead of a raw process.env read (tools/flag-lint.js). Clamped 0..50 by the reader; the
// default 0 leaves the census free of injected cost.
flags.registerFlag('CTM_FS_CENSUS_INJECT_MS', {
  kind: 'int', default: 0, expires: null,
  desc: 'Dev-instance sync-I/O cost injector: each wrapped fs/child_process sync call busy-waits this many ms on the calling thread so an idle development machine reproduces the primary host\'s per-syscall cost; inert unless the full dev census is armed (DEV_CTM_PORT + CTM_FS_CENSUS=1). Clamped 0..50 in lib/sync-io-census.js.',
});

// The trusted-root facts
// stale-while-revalidate memo. ON by default in source — `=0` restores today's behaviour EXACTLY
// (the origin remote read uncached; the repo-root memo on its own 60 s TTL). Registered here so
// lib/trusted-repos.js reads it through this one parser and never touches process.env itself
// (tools/flag-lint.js). This is a behaviour flag, not a knob: it exists only to A/B the fix against
// the pre-change path on a live host.
flags.registerFlag('CTM_TRUSTED_REPO_SWR', {
  kind: 'bool', default: true, expires: null,
  desc: 'The two fs-derived facts of a trusted root (its repo root + its `origin` remote) are served from a per-root stale-while-revalidate memo: a warm call does zero sync fs, a stale entry is served AND exactly one refresh is dispatched on the read pool (at most one in flight per root), and only a never-seen root is computed once on the main thread; the trust LIST itself stays uncached, so a revocation is immediate. 0 restores today\'s behaviour exactly (uncached origin read; the 60 s repo-root memo).',
});

/** True unless `CTM_TRUSTED_REPO_SWR` is a falsy token. Default ON in source. */
flags.trustedRepoSwrEnabled = () => flags.boolFlag('CTM_TRUSTED_REPO_SWR', true);

/**
 * A flag reader for `env`, or this module's own registry when `env` IS `process.env` — the same
 * two-shape pattern `laneLandingEmEnabled` uses, so a caller's own map is parsed by the one core
 * parser and never by a second one.
 */
function _flagReader(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return flags;
  return flags.createEnvFlags({ env: source, warn: () => {} });
}

/** True unless `CTM_DISK_REAPER` is a falsy token. Default ON. */
flags.diskReaperEnabled = (env) => _flagReader(env).boolFlag('CTM_DISK_REAPER', true);

/** True unless `CTM_DISK_ALARM` is a falsy token. Default ON. */
flags.diskAlarmEnabled = (env) => _flagReader(env).boolFlag('CTM_DISK_ALARM', true);

/** The local hour the daily run becomes due. */
flags.diskReaperHour = (env) => _flagReader(env).intFlag('CTM_DISK_REAPER_HOUR', 5);

/** The `--idle-hours` value passed to the reaper CLI. */
flags.diskReaperIdleHours = (env) => _flagReader(env).intFlag('CTM_DISK_REAPER_IDLE_HOURS', 72);

/** The absolute alarm floor in decimal bytes. */
flags.diskAlarmFreeBytes = (env) => _flagReader(env).intFlag('CTM_DISK_ALARM_FREE_BYTES', 250000000000);

/** The percentage alarm floor. */
flags.diskAlarmFreePct = (env) => _flagReader(env).intFlag('CTM_DISK_ALARM_FREE_PCT', 10);

/** The dev/test fixture repo roots: `CTM_DISK_REAPER_REPOS` split on ',', trimmed, blanks dropped. */
flags.diskReaperRepos = (env) => _flagReader(env)
  .strFlag('CTM_DISK_REAPER_REPOS', '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

// The machine
// successor RE-KEY switch, DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off, the
// `!== '0'` polarity). When ON, a probe that proves the row's own member key under a NEW
// instance id the manifest names as this row's prior/lineage id re-keys the row (plus its pool
// membership and hub-bridge trust entry) instead of answering `machine_identity_mismatch` for ever;
// `0` restores today's behaviour exactly — the mismatch verdict stands and nothing is rewritten.
flags.registerFlag('CTM_MACHINE_SUCCESSOR_REKEY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A probed manifest that carries the row\'s own member key under a successor instance id the manifest names as priorInstanceId/lineage re-keys the row (and its pool membership + hub-bridge trust entry) instead of answering machine_identity_mismatch for ever; 0 restores today\'s behaviour exactly',
});

/** True unless `CTM_MACHINE_SUCCESSOR_REKEY` is a falsy token. Default ON. */
flags.machineSuccessorRekeyEnabled = (env) => _flagReader(env).boolFlag('CTM_MACHINE_SUCCESSOR_REKEY', true);

// The RECEIVE-side
// successor PROOF switch, DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off, the
// `!== '0'` polarity). When ON, an inbound signed peer request whose `keyid` this machine
// cannot resolve (its roster still pins the caller under the caller's OLD instance id) is checked
// against every current, enabled pool member's stored key: exactly one member proving the same
// request re-keys that member's row to the signed id — the SAME request then proceeds as that
// caller instead of being refused `unknown_key`. `0` restores today's behaviour exactly (the
// refusal stands and nothing is rewritten).
flags.registerFlag('CTM_PEER_RECEIVE_SUCCESSOR', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'An inbound signed peer request whose keyid resolves to no known member is proved against the stored member keys of the current, enabled pool members; exactly one proving member is re-keyed to the signed id so the same request proceeds instead of being refused unknown_key; 0 restores today\'s behaviour exactly',
});

/** True unless `CTM_PEER_RECEIVE_SUCCESSOR` is a falsy token. Default ON. */
flags.peerReceiveSuccessorEnabled = (env) => _flagReader(env).boolFlag('CTM_PEER_RECEIVE_SUCCESSOR', true);

flags.registerFlag('CTM_SUCCESSOR_POINTER_REKEY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A proven machine-id alias (recordAlias / the boot self-heal) re-keys every current-owner pointer that still names the prior id: machine_responsibilities.assignee_instance_id and the hub_role / population_assignment coordinator id lists; 0 records the durable alias but rewrites no pointer',
});
/** True unless `CTM_SUCCESSOR_POINTER_REKEY` is a falsy token. Default ON. */
flags.successorPointerRekeyEnabled = (env) => _flagReader(env).boolFlag('CTM_SUCCESSOR_POINTER_REKEY', true);

// The STORED-REFERENCE re-own switch,
// DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off, the `!== '0'` polarity).
// `successorRekey` only moves the three CURRENT-OWNER pointer columns; the stored `machines`-keyed
// columns (`ctm_sessions.current_owner_instance_id`/`execution_host_instance_id`,
// `resource_leases.holder_instance_id`, `session_asks.to_machine_instance_id`, …) kept naming the dead
// id, so a machine proven live under a new id still read as a second, unreachable machine. When ON, a
// proven alias whose successor is a well-formed instance id rewrites every RE-OWN column from prior to
// successor (batched, idempotent; HISTORY columns — sync cursors/hwm, write origins, lineage, audit —
// are never rewritten); `0` restores today exactly, changing nothing.
flags.registerFlag('CTM_MACHINE_ALIAS_REOWN', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A proven machine-id alias (prior -> successor) rewrites every STORED ownership/reference column that still names the prior id to the successor (owner, execution host, lease holder, target machine, group membership), batched and idempotent, and folds the prior id in the last-good/trust caches; HISTORY columns (sync cursors/hwm, write origins, lineage) are never rewritten; 0 changes nothing',
});
/** True unless `CTM_MACHINE_ALIAS_REOWN` is a falsy token. Default ON. */
flags.machineAliasReownEnabled = (env) => _flagReader(env).boolFlag('CTM_MACHINE_ALIAS_REOWN', true);

// The outbound-only
// listener-policy KILL SWITCH, DEFAULT ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off —
// the `!== '0'` polarity). When ON, a machine whose owner-set machine-self outbound-only fact
// is 1 binds TCP on loopback only, opens no LAN listener, advertises nothing by mDNS, and refuses
// to start a managed tunnel; `0` restores today's behaviour EXACTLY — the fact then only suppresses the
// relay, as before. Registered here (the one parser every CTM flag reader requires) so lib/outbound-only.js
// reads it through this module and never touches process.env itself (tools/flag-lint.js).
//
// NB: neither this comment nor `desc` below spells the machine-self DB column's own snake_case name —
// tests/machine-self-outbound-only.test/init/01.js asserts that ONLY an allow-list of files
// names that identifier, and this module is not one of them (it holds the policy flag, not the marker).
flags.registerFlag('CTM_OUTBOUND_ONLY_POLICY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A machine whose owner-set outbound-only fact is 1 accepts no inbound connection: the CTM process binds TCP on loopback only, opens no LAN listener, advertises nothing by mDNS, and refuses to start a managed tunnel; 0 restores today\'s behaviour exactly',
});

/** True unless `CTM_OUTBOUND_ONLY_POLICY` is a falsy token. Default ON. */
flags.outboundOnlyPolicyEnabled = (env) => _flagReader(env).boolFlag('CTM_OUTBOUND_ONLY_POLICY', true);

// The Secure Enclave presence key
// that lets the owner's own Mac approve its pairing with Touch ID / the login password instead of the
// phone tap. Default ON in source (the core parser's falsy set is `0`/false/no/off, case-insensitive);
// macOS only (the wrapper also gates on process.platform).
flags.registerFlag('CTM_DESKTOP_PRESENCE', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'The owner\'s own Mac builds a Secure Enclave presence key and approves its browser pairing with Touch ID / the login password instead of the phone tap; 0 turns the presence path off (start sends no key, presence-approve answers 503)',
});
/** True unless `CTM_DESKTOP_PRESENCE` is a falsy token. Default ON. */
flags.desktopPresenceEnabled = (env) => _flagReader(env).boolFlag('CTM_DESKTOP_PRESENCE', true);

flags.registerFlag('CTM_DESKTOP_PAIRING_PUSH', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A desktop pairing that is not yet presence-enrolled sends ONE Web Push to the owner\'s phone so the one-time enrolment approval is not missed; 0 sends none',
});
/** True unless `CTM_DESKTOP_PAIRING_PUSH` is a falsy token. Default ON. */
flags.desktopPairingPushEnabled = (env) => _flagReader(env).boolFlag('CTM_DESKTOP_PAIRING_PUSH', true);

// The LIVE-DB WRITE GUARD (defence in depth against deleted WAL/SHM sidecars): a read-write `sqlite3`
// (or a `node -e` / `python -c` one-liner) opening a `*.db`/`*.sqlite` (or its `-wal`/`-shm`) UNDER
// the live CTM/Memda data directory is refused at Claude's PreToolUse Bash path (and the Codex
// approval proxy), pointing at a read-only reopen — a read-write connection checkpoints and unlinks
// the WAL/SHM sidecars on close, and a read-only one cannot. DEFAULT ON in source (`boolFlag`'s falsy
// set is `'0'`/false/no/off); `0` restores today's behaviour exactly (no refusal, every command runs
// the normal cascade). Registered here — the one file allowed to name a CTM_* flag — so the guard
// module stays pure.
flags.registerFlag('CTM_LIVE_DB_WRITE_GUARD', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A read-write `sqlite3` (or a node -e / python -c one-liner that opens a SQLite database) whose target is a *.db/*.sqlite file — or its -wal/-shm sidecar — under the live CTM/Memda data directory is refused at the PreToolUse Bash path with a read-only-reopen hint; 0 restores today\'s behaviour exactly',
});
/** True unless `CTM_LIVE_DB_WRITE_GUARD` is a falsy token. Default ON. */
flags.liveDbWriteGuardEnabled = (env) => _flagReader(env).boolFlag('CTM_LIVE_DB_WRITE_GUARD', true);

// The box-replica
// PAGE-TRAFFIC BYTE BUDGET — a safety net ON TOP of the LAN-only transport
// (lib/box-replica-transport.js `replicaDialCandidates`), not a metering policy: the replica dials only
// the coordinator's LAN path and a pass is GBs, so the cap exists so that a mis-sized or thrashing pass
// loop cannot push unbounded bytes across the LAN before anyone notices. lib/box-replica-client.js keeps
// a rolling 60-minute window of the bytes its passes reported and skips the NEXT pass (`skipped`, reason
// `byte_budget`) once the window is at or over this value; a pass already under way is never aborted.
// Registered here so the client reads it through this one parser and never touches process.env itself
// (tools/flag-lint.js).
flags.registerFlag('MEMDA_BOX_DB_REPLICA_MAX_BYTES_PER_HOUR', {
  kind: 'int',
  default: 2147483648,
  expires: null,
  desc: 'The box-replica byte budget over a rolling 60-minute window, in bytes (default 2147483648 = 2 GiB). lib/box-replica-client.js skips the next pass (`skipped`, reason `byte_budget`) once the bytes its passes actually sent in the last hour reach this value, and never aborts a pass under way; 0 or a negative value turns the cap off.',
});

/** The box-replica hourly byte budget in bytes; <= 0 means "no cap". */
flags.boxReplicaMaxBytesPerHour = (env) => _flagReader(env).intFlag('MEMDA_BOX_DB_REPLICA_MAX_BYTES_PER_HOUR', 2147483648);

module.exports = flags;

// The RELAY BYTE BUDGET switch. The budget refuses a
// relay leg whose feature may never relay (`relay_policy_never`), whose UTC day is spent
// (`relay_budget_exhausted`), on a dev instance (`relay_policy_dev_instance`) or to this box's own relay
// host (`relay_self_dial`). It is an ENFORCEMENT switch, never a metering one: with it off every relay
// leg is admitted and lib/peer-traffic-accounting.js still counts every byte exactly as before.
// Default ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off). Read HERE — the one file allowed
// to read `CTM_*` (tools/flag-lint.js) — so lib/relay-budget.js holds no raw accessor call.
flags.registerFlag('CTM_RELAY_BUDGET', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Enforce the per-feature per-UTC-day relay byte budget on both sides — the sender refuses a relay dial (lib/peer-relay-count.js), the receiver answers 403 relay_policy_refused (lib/plugin-ingress.js). 0 admits every relay leg and leaves byte counting unchanged.',
});
/** True unless `CTM_RELAY_BUDGET` is a falsy token. Default ON. */
flags.relayBudgetEnabled = (env) => _flagReader(env).boolFlag('CTM_RELAY_BUDGET', true);

// The relay-traffic ALERT switch. When ON the v2
// runner raises the dismissable `traffic` owner-asks (a sharp relay rise and the pre-cap pace steps) and
// `lib/owner-asks-traffic.js#trafficAsks` lists them; `0` raises none of them (the legacy connection-health
// card and the byte ledger are untouched). Default ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off).
// Read HERE — the one file allowed to read `CTM_*` (tools/flag-lint.js) — through the predicate below, so
// no module outside this file holds a raw accessor call. This is the previously-INERT `enabled` option
// `createDismissalStore` was handed but never read.
flags.registerFlag('CTM_RELAY_TRAFFIC_ALERT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Raise the dismissable `traffic` owner-asks — the sharp relay rise, the 80%/90% pre-cap pace steps and the exhaustion projection — and list them through lib/owner-asks-traffic.js; 0 raises no traffic ask (the legacy relay_traffic health card and byte counting are unchanged).',
});

/** True unless `CTM_RELAY_TRAFFIC_ALERT` is a falsy token. Default ON. */
flags.relayTrafficAlertEnabled = (env) => _flagReader(env).boolFlag('CTM_RELAY_TRAFFIC_ALERT', true);
