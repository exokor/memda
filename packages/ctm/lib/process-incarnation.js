'use strict';

// This PROCESS's incarnation — a random 8-hex id minted ONCE per process — and the HOST boot instant it is
// running on. Both ride, ADDITIVE, on every hello the process sends (the HUB's `hub-bridge-hello` and
// the BOX's machine-link `hello`) and in `machine.diagnostics.process`, so a peer that comes back can
// tell a REBOOT (hostBootAt moved by more than HOST_BOOT_SKEW_MS) from an UNANNOUNCED process RESTART
// (same hostBootAt, new incarnation).
//
// Why this exists: a peer can really reboot and its peers show it `unreachable` for
// the outage but cannot say AFTERWARDS that it had been a reboot; nor is an unannounced CTM crash/kill
// distinguishable from a network drop. Without a process incarnation and the host boot time on the
// hello, "it is back" and "it REBOOTED" are the same sentence. This module is the one place that fact
// is minted.
//
// LEAF: node builtins only (crypto, os) — no project require, so nothing on the hot hello path pulls a
// module graph in. `hostBootAt()` derives the boot instant from `os.uptime()` (built in on Linux and
// macOS; no shell-out) and rounds DOWN to a whole second: the ±1 s jitter between two
// observers' readings is absorbed by HOST_BOOT_SKEW_MS, so the same boot never reads as two.

const os = require('node:os');
const crypto = require('node:crypto');

/** 8 lowercase hex chars, minted once per process; a fresh value on every CTM start. */
const INCARNATION = crypto.randomBytes(4).toString('hex');

/**
 * The host's boot instant (ms since epoch), rounded down to a whole second. `Date.now()` minus
 * the host's uptime — the same instant on every process on this host, and a DIFFERENT instant after a
 * reboot. A process restart on the same boot leaves it unchanged, which is the whole point.
 */
function hostBootAt() {
  return Math.floor((Date.now() - os.uptime() * 1000) / 1000) * 1000;
}

/**
 * Two readings of the same boot are within this window (the ±1 s rounding jitter plus clock
 * slack). A hello whose hostBootAt differs from the last one recorded for a machine by MORE than this
 * is a reboot; by ≤ this with a changed incarnation, a process restart.
 */
const HOST_BOOT_SKEW_MS = 60_000;

module.exports = { INCARNATION, hostBootAt, HOST_BOOT_SKEW_MS };
