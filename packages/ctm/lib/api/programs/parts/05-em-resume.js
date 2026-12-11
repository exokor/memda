'use strict';

// The
// program-scoped "resume the EM" door — extracted from parts/02-handle-post.js, which is at its
// 1 500-line ceiling (the same reason parts/04-board-deps.js exists).
//
// WHAT IT IS. `POST /api/programs/:id/em/resume`, the OWNER's door from the program head, not an EM
// tool: there is no runtime bearer, no `X-CTM-Session-Id` and no `requireEm`. The auth rule
// (lib/auth-rules/init/02.js) admits it as admin/remote/peerControl/reach-drive, the same tier as the
// owner-driven `POST /api/sessions/cleanup/close` a hub proxies to a box, and the route row
// (lib/api/programs/init/01.js) wraps the handler in `machineRouted` so a `?machine=` request runs on
// the machine that OWNS the program — the hub never resolves a box program itself.
//
// WHY IT IS HONEST ABOUT REFUSALS. `lib/program/program-ops.js#emResume` does the state machine and
// raises a typed `S.ProgramError` for each refusal. This module turns a code into a status:
// its OWN map for the four codes it maps, and the shared `opsRefusalStatus` for everything
// else (notably `program_not_found`, which is a 404 there already). The body shape is exactly what
// `respondOpsRefusal` emits, so a caller cannot tell which path answered.

const S = require('../state');
const superAgent = require('./01-super-agent');
const {
  respond, readJsonOr400, decodeParam, programOpsDeps, respondOpsRefusal,
} = require('./02-handle-post');

// The EM-resume door's own refusal→status map, kept here rather than in
// parts/02-handle-post.js#opsRefusalStatus so that file's diff against its ceiling stays zero. An ended
// program and a program with no EM membership row are conflicts with the world's state the caller
// resolves by looking at the board (409); a resume already running for this program is the same class
// (Single flight). An unwired relauncher is a 503 — a wiring gap, retryable after the box is
// upgraded, never a lie about the program.
const EM_RESUME_REFUSAL_STATUS = Object.freeze({
  program_ended: 409,
  em_membership_missing: 409,
  em_resume_in_progress: 409,
  em_resume_unwired: 503,
});

// The program-scoped
// "resume the EM" door, `POST /api/programs/:id/em/resume`, modelled on the lane-resume door in
// parts/02-handle-post.js for body handling (read and DISCARD, bounded — the program id is the whole
// request) and refusal mapping.
//
// It is the OWNER's door from the program head, not an EM tool: there is no runtime bearer, no
// `X-CTM-Session-Id` and no `requireEm` — the auth rule (lib/auth-rules/init/02.js) admits it as
// admin/remote/peerControl/reach-drive, the same tier as the owner-driven `POST /api/sessions/cleanup/
// close` a hub proxies to a box. The proxy itself is the route row's `machineRouted` wrapper.
async function handlePostEmResume(req, res, rawProgramId) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  const programId = decodeParam(rawProgramId);
  // The body is irrelevant (the program id is the request) but must still be drained inside the
  // bounded reader, or a client that sent one would leave the socket half-read.
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  try {
    const out = await S.emResume({ programId }, programOpsDeps());
    return respond(res, S._deps, out.status, out.body);
  } catch (error) {
    // HANDLE: a typed refusal is the caller's own answer, with its machine-readable code. The four
    // EM-resume codes keep their own status (EM_RESUME_REFUSAL_STATUS above) — an ended program, a
    // missing EM membership row, a resume already in flight and an unwired relauncher; every other
    // ProgramError (program_not_found, …) is answered by the shared `respondOpsRefusal` mapper.
    if (error instanceof S.ProgramError) {
      const status = EM_RESUME_REFUSAL_STATUS[error.code];
      if (status) {
        return respond(res, S._deps, status, {
          ok: false, code: error.code, message: error.message,
          ...(Array.isArray(error.lanes) ? { lanes: error.lanes } : {}),
        });
      }
      return respondOpsRefusal(res, error);
    }
    throw error; // RETHROW: an unexpected failure is a server fault, never a silent 4xx
  }
}

module.exports = { handlePostEmResume, EM_RESUME_REFUSAL_STATUS };
