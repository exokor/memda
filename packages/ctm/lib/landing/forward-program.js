'use strict';

// The ONE
// place a FORWARDED job's program identity is moved from the mirror's queue record, through the packet
// metadata, into the integrator's imported job record.
//
// WHY THIS EXISTS AT ALL. A mirror's job is an ordinary lane job; on the mirror its hold is read from the
// lane MARKER. The integrator that imports it has no access to that worktree — the packet is the only
// thing that crosses the boundary — so the program id must travel IN the packet. This module keeps that
// three-line round trip (record → `meta.program` → record) in one file instead of repeating the
// normalize/spread dance in `forward.js`, whose line budget is frozen (`lint/file-size-freeze.json`).
//
// SHAPE. Every function answers with `{id, ticketId}` (the same shape `job.program` carries,
// lib/landing/submit.js#buildJobRecord) or `null`, and the packet stamp is ABSENT when there is no
// program — so a non-program forward's packet, and the job the integrator writes from it, stay
// byte-identical to what a pre-change forward produced.

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The program shape a job record and a packet both carry — `{id, ticketId}` — or `null` when `value`
 * names no program id. `ticketId` is `''` when it is absent (a batch row names only the program).
 *
 * @param {unknown} value a `job.program` / `meta.program` value
 * @returns {{id:string, ticketId:string}|null}
 */
function normalizeProgram(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = nonEmptyString(value.id) ? String(value.id).trim() : '';
  if (!id) return null;
  return { id, ticketId: nonEmptyString(value.ticketId) ? String(value.ticketId).trim() : '' };
}

/** The program a queue record is stamped with, or `null`. */
function programOfJob(job) {
  return job && typeof job === 'object' ? normalizeProgram(job.program) : null;
}

/** The program a packet's `meta` carries, or `null`. */
function programFromMeta(meta) {
  return meta && typeof meta === 'object' ? normalizeProgram(meta.program) : null;
}

/** `{}` or `{program}` — the spread that stamps a record/meta, ABSENT for a non-program job. */
function jobStamp(program) {
  const normalized = normalizeProgram(program);
  return normalized ? { program: normalized } : {};
}

/**
 * The program to stamp a freshly-built packet with: the caller's own `override` when it named one (the
 * submit-time forward path already holds the record), else the queue record for `jobId` (the mirror's
 * sweep, lib/landing/sync-cli.js#forwardOrphanActive, builds its packet through the same `buildPacket`
 * without the record in hand). `null` when neither resolves — a packet with no program is exactly a
 * pre-change packet.
 *
 * @param {string} root the landing root whose queue holds the job
 * @param {string} jobId the forwarding job's id
 * @param {{id:string, ticketId?:string}|null} [override]
 * @returns {{id:string, ticketId:string}|null}
 */
function programForJob(root, jobId, override) {
  if (override !== undefined && override !== null) return normalizeProgram(override);
  if (!nonEmptyString(root) || !nonEmptyString(jobId)) return null;
  let jobs = [];
  try {
    jobs = require('./queue').listJobs(String(root));
  } catch {
    /* REPORT: an unreadable queue cannot name the program — the packet simply carries none, which the
       integrator reads as a plain, unstamped forward (never held). The caller's own forward is unaffected. */
    return null;
  }
  const job = (Array.isArray(jobs) ? jobs : []).find((candidate) => candidate && candidate.id === jobId);
  return programOfJob(job);
}

module.exports = {
  normalizeProgram,
  programOfJob,
  programFromMeta,
  jobStamp,
  programForJob,
};
