#!/usr/bin/env node
'use strict';

// Every GATE / TEST / LINT / LANDING / BACKGROUND-JOB process tree lowers its OWN OS priority at
// its root, so the CTM server's main thread wins the CPU on a loaded box.
//
// Where nice applies: nice ranks THREADS only within one cgroup (one scheduling scope). Two process
// trees in DIFFERENT scopes are ranked by their scopes' cgroup v2 `cpu.weight`, not by nice, so this
// module's target is a WITHIN-SCOPE hint and never the whole ranking. `--explain` (below) reads a
// pid's scope, the scope's `cpu.weight` and whether the cpu controller is delegated there, so a
// host's ranking is OBSERVED in the kernel rather than asserted here. Raising nice can never starve
// the gate outright (SCHED_IDLE could, which is rejected), and an unprivileged user may always lower
// its own priority. The repo idiom is `nice -n 10` ("a canary never competes with the lane it is
// judging"); this module generalises it.
//
// The test trees that are main's critical path -- the post-merge VERIFIER and the landing
// TRAIN/admission gates -- keep today's target, and every OTHER test root yields BELOW it, so the
// verifier stops competing one-for-one with pre-commit hooks, deflakes, lane tests, the nightly
// and session gates. The classification is NOT re-derived here: the landing runner already stamps
// the identity env, and `landingRoleOf` (tools/test-broker-context.js) reads it -- `LAND_JOB_KIND`
// is `verifier` (a verify job) or `train` (the train gate), `LAND_JOB` is any other landing child
// (`landing`) and `LAND_TRIAGE` is the admission/base lint (`admission-lint`). Any of those
// landing identities is on main's path and keeps the target; only a tree with NO landing identity
// (a session pre-commit gate, a deflake, a lane test, the nightly, an unknown root) yields. This
// module imports that exact classifier rather than duplicating the mapping.
//
// Why a LOWER nice still helps: on the same runqueue Linux CFS shares CPU by nice weight, so inside
// ONE scope a verifier thread at nice 10 outweighs a competing thread at nice 15. Nothing here
// RAISES a priority: every other root moves to a *lower* share than the verifier, and an
// already-lower tree is left untouched, so no privilege is needed and CTM never outranked. BETWEEN
// scopes the scopes' `cpu.weight` decides -- which is why `--explain` reads those weights rather
// than deriving a ratio that only holds inside one scope.
//
// CTM's own processes (server, Memda, session hosts, broker, workers) are NEVER reniced --
// they are the interactive work this exists to protect. Nothing under packages/ctm/server|lib|
// workers or packages/agent/ server code may call this (tests/background-priority.test.js pins that).
//
//   const { lowerOwnPriority } = require('./background-priority');
//   lowerOwnPriority();                                  // CLI wrappers (js roots)
//   node tools/background-priority.js --pid $$             // bash roots (test-gate.sh, pre-commit-hook.sh)
//
// Contract: `lowerOwnPriority` NEVER throws and NEVER raises a priority -- it only ever
// lowers the calling tree (or the pid it is asked about). `CTM_BACKGROUND_NICE=0` disables it;
// any positive integer overrides the default 10 and is clamped to 19 (the POSIX maximum). A tree
// the landing runner identifies as on main's path (verifier / train / landing / admission-lint)
// keeps that target; only a tree with no landing identity targets `CTM_BACKGROUND_NICE_YIELD`
// (default 15), never more important than the kept target.

const { landingRoleOf } = require('./test-broker-context');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_BACKGROUND_NICE = 10;
// The lower share every test root NOT on main's path (no landing identity) yields to
// (nice 15 = weight 36, ≈1/3 of the main-path nice-10 weight 110). `CTM_BACKGROUND_NICE_YIELD=10`
// restores the earlier "everyone at 10" behaviour.
const DEFAULT_BACKGROUND_NICE_YIELD = 15;
// The POSIX range's maximum: the lowest priority a process can have.
const MAX_NICE = 19;

/**
 * Parse one nice target with the shared rules: an unset/empty value takes `fallback`; a positive
 * integer is clamped to 19; an explicit `0`, a negative value or a non-integer reads as `0` --
 * "leave priority alone". Pure and non-throwing.
 *
 * @param {string|undefined|null} raw
 * @param {number} fallback
 * @returns {number} 0 disables the mechanism; otherwise a value in 1..19
 */
function parseNice(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(String(raw).trim());
  if (!Number.isInteger(parsed) || parsed <= 0) return 0;
  return Math.min(MAX_NICE, parsed);
}

/**
 * The priority this tree should run at, by ROLE. A tree the landing runner identifies as on
 * main's critical path -- the post-merge VERIFIER (`LAND_JOB_KIND='verifier'`), the landing
 * TRAIN gate (`LAND_JOB_KIND='train'`), any other landing child (`LAND_JOB`) or the admission/
 * base lint (`LAND_TRIAGE`) -- keeps the target: `CTM_BACKGROUND_NICE` when set to a positive
 * integer (clamped to 19), else the default 10. A tree with NO landing identity (a session
 * pre-commit gate, a deflake, a lane test, the nightly, an unknown root) yields to
 * `CTM_BACKGROUND_NICE_YIELD` (default 15), clamped UP to the kept target so a mis-set or too-low
 * yield can never make the yielding work outrank main's. `CTM_BACKGROUND_NICE=0` (or a negative/
 * non-integer value) still disables the whole mechanism for every role. Read here ONCE so the JS
 * roots and the systemd `-p Nice=` spelling (tools/durable-job.js) can never disagree about the
 * target. Pure and non-throwing.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {number} 0 disables the mechanism; otherwise a value in 1..19
 */
function resolveTarget(env = process.env) {
  const mainPathTarget = parseNice(env.CTM_BACKGROUND_NICE, DEFAULT_BACKGROUND_NICE);
  // The opt-out is the main-path target: an explicit `0`, a negative value or a non-integer for
  // CTM_BACKGROUND_NICE disables the whole mechanism (the opt-out), every role included, as today.
  if (mainPathTarget <= 0) return 0;
  // A landing identity means this tree is on main's path (verifier / train / landing /
  // admission-lint): it keeps the target. `landingRoleOf` returns null only when NONE of the
  // landing identity vars is set -- a session pre-commit gate, a deflake, a lane test, the nightly
  // or an unknown root -- and only those yield.
  if (landingRoleOf(env) !== null) return mainPathTarget;
  // `Math.max` enforces "never more important than main's path".
  return Math.max(parseNice(env.CTM_BACKGROUND_NICE_YIELD, DEFAULT_BACKGROUND_NICE_YIELD), mainPathTarget);
}

/**
 * Lower one process's OS scheduling priority. Never throws, never raises a priority.
 *
 * @param {{pid?: number, env?: Record<string, string|undefined>, os?: typeof import('node:os')}} [options]
 *   `pid`  the process to lower (0 = this process); bash roots pass the pid they want via the CLI.
 *   `env`  the environment the opt-out/target is read from (injectable so it is testable).
 *   `os`   the `node:os` flavour used for getPriority/setPriority/platform (injectable likewise;
 *          `platform()` is read through it so the win32 branch is reachable in a unit test).
 * @returns {{applied: boolean, from: number|null, to: number|null, reason: string}}
 *   reason is one of: 'lowered' | 'already-lower' | 'disabled' | 'unsupported-platform' |
 *   'error:<code>'. `from`/`to` are null where no reading was taken.
 */
function lowerOwnPriority({ pid = 0, env = process.env, os = require('node:os') } = {}) {
  try {
    if (os.platform() === 'win32') return { applied: false, from: null, to: null, reason: 'unsupported-platform' };
    const target = resolveTarget(env);
    if (target <= 0) return { applied: false, from: null, to: null, reason: 'disabled' };
    const current = os.getPriority(pid);
    // Nice is a "lower is more important" scale, so a tree already at or below the target is
    // left alone: this never raises priority (an agent that deliberately ran at nice 15 keeps it).
    if (typeof current === 'number' && current >= target) {
      return { applied: false, from: current, to: current, reason: 'already-lower' };
    }
    os.setPriority(pid, target);
    return { applied: true, from: current, to: target, reason: 'lowered' };
  } catch (error) {
    // expected: EPERM/EACCES (another user's process), ESRCH (it exited) -- a priority hint must
    // never turn into a failed gate, so every failure is REPORTED in the result, never thrown.
    return { applied: false, from: null, to: null, reason: `error:${(error && error.code) || 'unknown'}` };
  }
}

// ── --explain: the CPU record, read from the kernel ─────────────────────────────────────────────
//
// `explainPriority` reports WHERE a pid sits and HOW it is ranked, so the nice target above can be
// read beside the scope's real cgroup weight instead of assumed:
//
//   { pid, nice, cgroup, scopeCpuWeight, cpuControllerEnabled, landingRole, note }
//
//   * cgroup                 the pid's cgroup v2 path (the `0::<path>` line of its cgroup file), or
//                            null when unreadable.
//   * scopeCpuWeight         the scope's `cpu.weight` (cgroup v2 default 100), or null.
//   * cpuControllerEnabled   whether the PARENT scope's `cgroup.subtree_control` lists `cpu` -- i.e.
//                            whether cpu is delegated below it -- or null when unreadable.
//
// On darwin (and win32) there is no cgroup v2, so scopeCpuWeight and cpuControllerEnabled are BOTH
// null. The proc root and the cgroup v2 MOUNT root are injectable so a test reads a fixture tree and
// never the host. Read-only and non-throwing: an unreadable file is null, never an exception.
//
// The two roots are NOT symmetric: a pid's process map names the scope RELATIVE TO THE CGROUP MOUNT
// (`0::/user.slice/...`), so the weight is read under the mount point `/sys/fs/cgroup`, never under
// bare `/sys` -- joining `/sys` would look for `/sys/user.slice/...` and find nothing.
const DEFAULT_PROC_ROOT = '/proc';
const DEFAULT_SYS_ROOT = '/sys/fs/cgroup';

function readTrimmed(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* expected: an absent/unreadable file reads as null */ return null; }
}

// The cgroup v2 path of `pid` under `procRoot`: the `0::<path>` line of its cgroup file, else null.
function cgroupPathOf(pid, procRoot) {
  const text = readTrimmed(path.join(procRoot, String(pid), 'cgroup'));
  if (text === null) return null;
  for (const raw of text.split('\n')) {
    const match = /^0::(\S*)$/.exec(raw.trim());
    if (match) return match[1] || '/';
  }
  return null;
}

// Whether the scope holding `cgroup` has `cpu` in its PARENT's `cgroup.subtree_control`, or null
// when that file cannot be read (an unknown, never a guessed false).
function cpuDelegatedBelow(sysRoot, cgroup) {
  const line = readTrimmed(path.join(sysRoot, path.dirname(cgroup), 'cgroup.subtree_control'));
  if (line === null) return null;
  return line.split(/\s+/).includes('cpu');
}

function explainPriority({ pid = process.pid, env = process.env, os = require('node:os'), procRoot = DEFAULT_PROC_ROOT, sysRoot = DEFAULT_SYS_ROOT } = {}) {
  let nice = null;
  try { nice = os.getPriority(pid); } catch { /* expected: an exited/foreign pid has no readable niceness */ nice = null; }
  let cgroup = null;
  let scopeCpuWeight = null;
  let cpuControllerEnabled = null;
  const platform = os.platform();
  if (platform !== 'darwin' && platform !== 'win32') {
    cgroup = cgroupPathOf(pid, procRoot);
    if (cgroup !== null) {
      const parsed = Number.parseInt(readTrimmed(path.join(sysRoot, cgroup, 'cpu.weight')) ?? '', 10);
      scopeCpuWeight = Number.isSafeInteger(parsed) ? parsed : null;
      cpuControllerEnabled = cpuDelegatedBelow(sysRoot, cgroup);
    }
  }
  return {
    pid,
    nice,
    cgroup,
    scopeCpuWeight,
    cpuControllerEnabled,
    landingRole: landingRoleOf(env),
    note: 'nice ranks threads only within one cgroup; between scopes the scopes’ cpu.weight decides',
  };
}

// The CLI, for the bash roots (tools/test-gate.sh, tools/pre-commit-hook.sh): lowers the pid named by
// --pid, or THIS process's parent (the shell that spawned it) when none is given; with `--explain`
// it instead prints the JSON CPU record for the pid (default: this process) and changes nothing.
// Prints nothing on the lowering path and always exits 0 -- a renicing that could not happen must
// never fail a gate. `env`/`os`/`procRoot`/`sysRoot` are threaded through so a unit test can drive
// it without touching a real tree.
function main(argv = process.argv.slice(2), { env = process.env, os = require('node:os'), procRoot = DEFAULT_PROC_ROOT, sysRoot = DEFAULT_SYS_ROOT } = {}) {
  const index = argv.indexOf('--pid');
  const explain = argv.includes('--explain');
  let pid = explain ? process.pid : process.ppid;
  if (index >= 0) {
    const parsed = Number.parseInt(String(argv[index + 1]), 10);
    if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
  }
  if (explain) {
    process.stdout.write(`${JSON.stringify(explainPriority({ pid, env, os, procRoot, sysRoot }))}\n`);
    return 0;
  }
  lowerOwnPriority({ pid, env, os });
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { lowerOwnPriority, resolveTarget, parseNice, main, explainPriority, DEFAULT_PROC_ROOT, DEFAULT_SYS_ROOT, DEFAULT_BACKGROUND_NICE, DEFAULT_BACKGROUND_NICE_YIELD, MAX_NICE };
