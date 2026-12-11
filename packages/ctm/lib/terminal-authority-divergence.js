'use strict';

// A terminal-input freeze has a characteristic shape: the server and the client each hold a
// state machine for the SAME facts — who owns the geometry lease, at which generation and
// measurement, what grid the PTY is on, what phase the activation is in — and they silently
// diverge. Nothing detects the divergence. It surfaces only when a human notices typing is
// dead, and every diagnosis has to be reverse-engineered from whatever telemetry happens to exist.
//
// This is the missing probe. The client periodically reports what it BELIEVES; the server diffs
// that against what it KNOWS and names every mismatched field. Two consequences worth the code:
//
//   1. A wedge stops being a mystery: 'terminal-authority-divergence' says exactly which fact the
//      two sides disagree about, with both values, at the moment it happens.
//   2. Divergence is reported even while input still works — so the drift that PRECEDES a freeze
//      is visible, instead of only the freeze itself. That is the difference between fixing a
//      cause and patching the symptom.
//
// Pure and total: no I/O, no clock, no session objects. The caller collects both snapshots.

// The activation record is per-client, so these are always comparable for whoever reports.
const ACTIVATION_FIELDS = Object.freeze(['activationEpoch', 'activationPhase']);

// These describe the LEASE and the PTY it drives, so they are only comparable for the client that
// holds the lease. A secondary viewer legitimately runs at its own measurement and its own grid —
// CTM renders secondaries at their own width via a pushed snapshot precisely so their resizes do
// NOT move the shared PTY. Comparing a secondary's numbers against the lease reports a divergence
// on every healthy multi-viewer session, which is worse than no probe: it is a probe that cries
// wolf, and the next person debugging a real freeze would learn to ignore it.
const OWNER_ONLY_FIELDS = Object.freeze(['ownerGeneration', 'measurementId', 'cols', 'rows']);

const COMPARED_FIELDS = Object.freeze([...OWNER_ONLY_FIELDS, ...ACTIVATION_FIELDS]);

// The two sides spell the same activation phase differently: the server record uses
// 'awaiting-live' while the client controller's PHASES.AWAITING_LIVE is 'awaiting-live-frame'.
// Reporting that as a divergence is noise — it would dominate the findings and bury the one
// that matters.
const PHASE_ALIASES = Object.freeze({ 'awaiting-live-frame': 'awaiting-live' });

function normalize(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value);
  return PHASE_ALIASES[text] || text;
}

function diffTerminalAuthority(server = {}, client = {}) {
  const divergences = [];
  const note = (field, serverValue, clientValue) => {
    const s = normalize(serverValue);
    const c = normalize(clientValue);
    if (s === null || c === null) return;
    if (s === c) return;
    divergences.push({ field, server: s, client: c });
  };

  // Ownership is not a value comparison but an agreement question: does the server agree that the
  // client reporting this actually holds the lease? A client that believes it owns a lease the
  // server has given to someone else — or to NOBODY — is precisely the state that fences every
  // claim on a session until input was refused for good.
  const serverOwner = normalize(server.leaseOwnerClientId);
  const reporter = normalize(client.clientId);
  const serverThinksOwned = serverOwner !== null;
  const clientClaimsOwnership = client.believesOwnsLease === true;
  const serverAgreesThisClientOwns = serverThinksOwned && serverOwner === reporter;

  for (const field of ACTIVATION_FIELDS) note(field, server[field], client[field]);
  // Lease/PTY facts only mean something for the client that actually drives them, or for one that
  // wrongly believes it does — which is itself the interesting case.
  if (serverAgreesThisClientOwns || clientClaimsOwnership) {
    for (const field of OWNER_ONLY_FIELDS) note(field, server[field], client[field]);
  }
  if (clientClaimsOwnership && !serverAgreesThisClientOwns) {
    divergences.push({
      field: 'leaseOwner',
      server: serverThinksOwned ? 'other-client' : 'no-owner',
      client: 'believes-owner',
    });
  }

  const inputLocked = client.inputEnabled === false;
  const ptyAlive = server.ptyAlive === true;
  return {
    divergences,
    fields: divergences.map((entry) => entry.field),
    // The signature of a real wedge, as opposed to a benign mid-handshake disagreement: input is
    // closed, the PTY is alive so there IS something to type into, and the two sides disagree
    // about who or what is authoritative. This is the condition worth alerting on.
    wedged: inputLocked && ptyAlive && divergences.length > 0,
    // Input closed with NO divergence is a different bug: both sides agree, and the gate is
    // simply refusing. Distinguishing the two is what tells us whether to look at reconciliation
    // or at the admission rules.
    lockedWithoutDivergence: inputLocked && ptyAlive && divergences.length === 0,
  };
}

module.exports = { diffTerminalAuthority, COMPARED_FIELDS };
