'use strict';

/*
 * The CTM producer that turns ONE controlled Root delivery into at most ONE sealed
 * prompt-origin observation.
 *
 * WHAT THIS MODULE IS TRUSTED FOR, AND WHAT IT IS NOT.
 *   * A prompt is delivered exactly as before: `deliverRoot(input, deliver)` invokes the caller's own
 *     controlled delivery and returns ITS value (or propagates ITS error). Memory observation is wholly
 *     subordinate -- a failure anywhere in it can never turn a delivered prompt into a failure, add an
 *     acknowledgement wait, or retry anything.
 *   * Authority is never read from a request. Actor/source come from the LEXICAL transport (`ws`/`http`)
 *     plus the FRESH auth context, and the fixed pairs are validated against the shared closed contract.
 *     Every actor/source/origin field a caller may have supplied is ignored by construction: this module
 *     never reads `options.source`, request JSON, a route body or a submission status.
 *   * A journal row requires POSITIVE physical evidence: the two exact frames the controlled deliverer
 *     posts (the exact payload, then one Enter) observed at the owned-input boundary, each with its own
 *     positive inputSeq and a matching `written` ACK of the exact byte length. Posted-only, failed,
 *     missing, foreign, stale-epoch or length-mismatched acknowledgements, a replaced target, a changed
 *     identity, or any interleaving/duplicate frame stay UNKNOWN. Nothing is written before the bytes
 *     are physically confirmed, because a pre-write intent could later match a different machine prompt.
 *   * The row carries ids, a content hash and a source fence -- NEVER prompt text. Owner-write failures
 *     are reported as a fixed reason only and are never retried or propagated.
 */

const crypto = require('node:crypto');
const {
  isBoundedId, isOptionalBoundedId, validateActorSource,
} = require('@memda/shared/agent-memory-contract');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { encodeSourceFence } = require('@memda/shared/agent-memory-source-binding');
const { transcriptCursorSourceId, v2SourceFingerprint } = require('./transcript-source-identity');
const { observeOwnedInput: defaultObserveOwnedInput, MAX_INPUT_OBSERVERS } = require('./host-input-ack');

// A hang guard, not a verdict: the identity/source snapshot is bounded by ONE deadline (never one per
// await), and this mirrors lib/agent-memory-bootstrap.js#SOURCE_AUTHORITY_TIMEOUT_MS (injected, so the
// two can never drift silently).
const DEFAULT_SOURCE_TIMEOUT_MS = 300;
// The provider ids whose transcript layout this codec actually knows. A provider outside this set has
// no source recipe, so its source stays unknown rather than being guessed.
const KNOWN_PROVIDERS = Object.freeze(['claude', 'codex']);
const ENTER_FRAME = '\r';
// The runtime never holds more active observations per adapter than the owned-input boundary itself
// admits; beyond the cap a new observation is REFUSED (never a partial grant, never an eviction of a
// proof already in progress).
const MAX_ACTIVE_OBSERVATIONS = MAX_INPUT_OBSERVERS;

function fixedReporter(report) {
  return function reportFixed(phase, code) {
    if (typeof report !== 'function') return;
    try {
      report(Object.freeze({ component: 'prompt-origin-runtime', phase, code }));
    } catch {
      // expected: a throwing diagnostic sink is contained here -- a diagnostic never changes an outcome
    }
  };
}

// The owner door is decided by the FRESH auth context, exactly as lib/remote-command-context.js and
// lib/remote-command-runtime.js already decide it. A request-supplied label is never consulted.
function isOwnerDoor(auth) {
  if (!auth || typeof auth !== 'object') return false;
  if (auth.source === 'microsoft-owner-session' || auth.principal?.kind === 'owner') return true;
  return auth.source === 'loopback' && auth.authenticated === true && auth.isLoopback === true;
}

/** The fixed actor/source pair for one door. Never from request JSON -- only the lexical transport. */
function classifyDoor(transportKind, auth) {
  if (transportKind === 'ws') {
    if (isOwnerDoor(auth)) return { actor: 'owner', source: 'owner_ui' };
    if (auth?.source === 'device-token' && auth.authenticated === true && auth.isLoopback === false) {
      return { actor: 'owner', source: 'owner_phone' };
    }
    // narrow: this ws peer DOOR admits the env sync-peer-token ONLY (no scope/principal test);
    // tests-integration/helpers/prompt-origin-runtime-contracts.js pins it — widening = behaviour change.
    if (auth?.source === 'sync-peer-token') return { actor: 'peer', source: 'session_peer' };
  }
  // Every other door -- including CTM's OWN runtime HTTP route -- is an application door.
  return { actor: 'application', source: 'runtime_api' };
}

function createPromptOriginRuntime(deps = {}) {
  const {
    getIdentity, readSourceIdentity, statSource, writeOrigin, buildWritePayload,
    clock, report, resolveAdapter, observeOwnedInput = defaultObserveOwnedInput,
    sourceTimeoutMs = DEFAULT_SOURCE_TIMEOUT_MS,
  } = deps;
  const reportFixed = fixedReporter(report);
  const timeoutMs = Number.isSafeInteger(sourceTimeoutMs) && sourceTimeoutMs > 0
    ? sourceTimeoutMs : DEFAULT_SOURCE_TIMEOUT_MS;
  // adapter -> Map(token -> observation). WEAK by adapter, so a destroyed incarnation's observations
  // are collected with it and no live-set of adapters is ever retained by this module.
  const activeObservations = new WeakMap();

  function registryFor(adapter) {
    let registry = activeObservations.get(adapter);
    if (!registry) {
      registry = new Map();
      activeObservations.set(adapter, registry);
    }
    return registry;
  }

  function currentTargetLive(input) {
    try {
      if (typeof input?.isCurrent === 'function' && input.isCurrent() !== true) return false;
    } catch {
      return false;
    }
    const target = input?.target;
    if (target && typeof target.isCurrent === 'function') {
      try {
        if (target.isCurrent() !== true) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  // The identity snapshot: bounded ids only, and no fallback -- an unknown provider or generation is a
  // refusal, never `0`, never the current generation, never the CTM root standing in for a provider.
  function readSnapshot(input) {
    if (typeof getIdentity !== 'function') return { ok: false, reason: 'identity_deps_missing' };
    if (!isBoundedId(input?.sessionId)) return { ok: false, reason: 'session_invalid' };
    let raw;
    try {
      raw = getIdentity(input.session || null);
    } catch {
      return { ok: false, reason: 'identity_read_failed' };
    }
    if (!raw || typeof raw !== 'object') return { ok: false, reason: 'identity_unavailable' };
    if (!isBoundedId(raw.providerSessionId)) return { ok: false, reason: 'provider_unknown' };
    if (!Number.isSafeInteger(raw.processGeneration) || raw.processGeneration < 0) {
      return { ok: false, reason: 'generation_unknown' };
    }
    const repositoryId = raw.repositoryId === undefined ? null : raw.repositoryId;
    const memoryRepositoryId = raw.memoryRepositoryId === undefined ? null : raw.memoryRepositoryId;
    if (!isOptionalBoundedId(repositoryId)) return { ok: false, reason: 'repository_invalid' };
    if (!isOptionalBoundedId(memoryRepositoryId)) return { ok: false, reason: 'memory_repository_invalid' };
    return {
      ok: true,
      snapshot: Object.freeze({
        session_id: input.sessionId,
        provider_session_id: raw.providerSessionId,
        process_generation: raw.processGeneration,
        repository_id: repositoryId,
        memory_repository_id: memoryRepositoryId,
      }),
    };
  }

  function sameSnapshot(left, right) {
    return left.session_id === right.session_id
      && left.provider_session_id === right.provider_session_id
      && left.process_generation === right.process_generation
      && left.repository_id === right.repository_id
      && left.memory_repository_id === right.memory_repository_id;
  }

  // Recheck the exact captured scope after EVERY await: a changed live identity, a replaced target or a
  // different canonical repository is NOT the identity this observation may be journaled against.
  function stillCurrent(input, snapshot) {
    if (!currentTargetLive(input)) return false;
    const reread = readSnapshot(input);
    return reread.ok === true && sameSnapshot(reread.snapshot, snapshot);
  }

  function createDeadline() {
    const injected = clock
      && typeof clock.setTimeout === 'function'
      && typeof clock.clearTimeout === 'function'
      && typeof clock.now === 'function';
    let expired = false;
    let release = null;
    const wait = new Promise((resolve) => { release = resolve; });
    const timer = (injected ? clock.setTimeout : setTimeout)(() => {
      expired = true;
      release();
    }, timeoutMs);
    return {
      expired: () => expired,
      wait,
      clear() {
        if (expired) return;
        (injected ? clock.clearTimeout : clearTimeout)(timer);
      },
    };
  }

  // The source lookup runs OFF the serving thread (injected read-pool call) and the stat is async; both
  // share ONE deadline. After it, a late lookup/stat is ignored -- it can neither arm this observation
  // nor reach the journal.
  async function captureSource(input, snapshot) {
    if (typeof readSourceIdentity !== 'function' || typeof statSource !== 'function') return null;
    const deadline = createDeadline();
    const work = (async () => {
      const identity = await readSourceIdentity(snapshot.provider_session_id);
      if (deadline.expired()) return null;
      if (!identity || typeof identity !== 'object') return null;
      // The provider identity must be the CAPTURED one, under the CAPTURED CTM root: no root/latest
      // fallback, no alias resolution, no "primary row happens to exist" substitution.
      if (identity.ctmSessionId !== snapshot.session_id) return null;
      if (identity.primaryAgentSessionId !== snapshot.provider_session_id) return null;
      if (!isBoundedId(identity.primaryJsonlPath)) return null;
      if (!KNOWN_PROVIDERS.includes(identity.primaryProvider)) return null;
      if (!stillCurrent(input, snapshot)) return null;
      const stat = await statSource(identity.primaryJsonlPath);
      if (deadline.expired()) return null;
      if (!stillCurrent(input, snapshot)) return null;
      if (!stat || typeof stat.isFile !== 'function' || stat.isFile() !== true) return null;
      const size = Number(stat.size);
      const ino = Number(stat.ino);
      if (!Number.isSafeInteger(size) || size < 0) return null;
      if (!Number.isSafeInteger(ino) || ino < 0) return null;
      const provider = identity.primaryProvider;
      // The EXISTING ingest recipe (lib/transcript-store.js): codex transcripts are fingerprinted under
      // their durable provider name. This module reuses the production codec rather than re-deriving it.
      const durableProvider = provider === 'codex' ? 'openai' : provider;
      const sourceId = transcriptCursorSourceId(provider, snapshot.provider_session_id, identity.primaryJsonlPath);
      const fingerprint = v2SourceFingerprint(durableProvider, sourceId, { ino });
      const fence = encodeSourceFence({
        v: 1, unit: 'byte', source_id: sourceId, source_fingerprint: fingerprint, position: size,
      });
      return Object.freeze({ fence });
    })();
    // Containment: a rejection that lands AFTER the deadline must never surface as an unhandled
    // rejection, and must never be observed as a result.
    work.catch(() => { /* expected: a late rejection after the deadline is contained, never observed */ });
    let raced;
    try {
      raced = await Promise.race([
        work.then((value) => ({ timedOut: false, value }), () => ({ timedOut: false, value: null })),
        deadline.wait.then(() => ({ timedOut: true, value: null })),
      ]);
    } catch {
      raced = { timedOut: false, value: null };
    }
    deadline.clear();
    if (raced.timedOut || deadline.expired()) return null;
    return raced.value;
  }

  function refuse(observation, reason) {
    if (observation.done || observation.refused) return;
    observation.refused = true;
    observation.release();
    reportFixed('observation_refused', reason);
  }

  function handleFrame(observation, frame, expectedPayload) {
    const data = typeof frame?.data === 'string' ? frame.data : '';
    const seq = frame?.inputSeq;
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      refuse(observation, 'seq_invalid');
      return;
    }
    if (observation.textSeq === null) {
      // The FIRST outbound frame must BE the controlled payload -- not "contains", not "starts with".
      if (data !== expectedPayload) {
        refuse(observation, 'payload_mismatch');
        return;
      }
      observation.textSeq = seq;
      observation.textBytes = Buffer.byteLength(data, 'utf8');
      return;
    }
    if (observation.enterSeq === null) {
      if (data !== ENTER_FRAME) {
        refuse(observation, 'unexpected_frame');
        return;
      }
      if (seq === observation.textSeq) {
        refuse(observation, 'duplicate_seq');
        return;
      }
      observation.enterSeq = seq;
      observation.enterBytes = Buffer.byteLength(data, 'utf8');
      maybeFinalize(observation);
      return;
    }
    // A third frame while this observation is active is interference (real typing included): two frames
    // only, in this exact order, with distinct sequences -- convenience is never created for a lookalike.
    refuse(observation, 'extra_frame');
  }

  function handleAck(observation, ack) {
    const seq = ack?.inputSeq;
    if (!Number.isSafeInteger(seq) || seq <= 0) return; // unattributable -> never proof, never refusal
    if (seq !== observation.textSeq && seq !== observation.enterSeq) {
      // An ACK for a sequence this observation never posted as one of its two frames: another write is
      // in flight on this adapter, so these two ACKs cannot be attributed uniquely.
      refuse(observation, 'foreign_ack');
      return;
    }
    const expectedBytes = seq === observation.textSeq ? observation.textBytes : observation.enterBytes;
    if (ack.outcome !== 'written') {
      refuse(observation, 'ack_failed');
      return;
    }
    if (!Number.isSafeInteger(ack.bytes) || ack.bytes !== expectedBytes) {
      refuse(observation, 'ack_length_mismatch');
      return;
    }
    const prior = observation.acks.get(seq);
    if (prior && (prior.bytes !== ack.bytes || prior.outcome !== ack.outcome)) {
      refuse(observation, 'ack_conflict');
      return;
    }
    observation.acks.set(seq, { bytes: ack.bytes, outcome: ack.outcome });
    maybeFinalize(observation);
  }

  function observe(observation, event) {
    if (observation.done || observation.refused) return;
    try {
      if (event?.kind === 'frame') handleFrame(observation, event.frame, observation.expectedPayload);
      else if (event?.kind === 'ack') handleAck(observation, event.ack);
    } catch {
      refuse(observation, 'observer_failed');
    }
  }

  function maybeFinalize(observation) {
    if (observation.done || observation.refused) return;
    if (!observation.callbackOk) return;
    if (observation.textSeq === null || observation.enterSeq === null) return;
    if (!observation.acks.has(observation.textSeq) || !observation.acks.has(observation.enterSeq)) return;
    observation.done = true;
    observation.release();
    // Finalization is deliberately NOT awaited by the delivery path: the prompt is already delivered and
    // its result must not depend on the journal write (and ACKs may arrive after the callback returned).
    void finalizeOrigin(observation);
  }

  // Deterministic, namespaced id over the CAPTURED facts only (never the fresh coverage epoch), so a
  // replay of the same observation is idempotent at the store instead of writing a second row.
  function originIdFor(observation) {
    const tuple = JSON.stringify([
      'ctm-prompt-origin/v1',
      observation.snapshot.session_id,
      observation.snapshot.provider_session_id,
      observation.snapshot.process_generation,
      observation.input.submissionId ?? '',
      observation.door.actor,
      observation.door.source,
      observation.textSha256,
      observation.source.fence,
    ]);
    return `ctm-origin:${crypto.createHash('sha256').update(tuple, 'utf8').digest('hex')}`;
  }

  async function finalizeOrigin(observation) {
    try {
      if (typeof writeOrigin !== 'function') {
        reportFixed('origin_skipped', 'writer_missing');
        return;
      }
      // Recheck the exact target/session/identity/current scope AT the write, not at capture time.
      if (!stillCurrent(observation.input, observation.snapshot)) {
        reportFixed('origin_skipped', 'identity_changed');
        return;
      }
      // No prompt text, no path, no hash and no id ever enters a diagnostic; the payload below is the
      // only place these values appear, and the store computes authority_revision itself.
      const payload = Object.freeze({
        origin_id: originIdFor(observation),
        ctm_session_id: observation.snapshot.session_id,
        provider_session_id: observation.snapshot.provider_session_id,
        process_generation: observation.snapshot.process_generation,
        actor: observation.door.actor,
        source: observation.door.source,
        submission_id: observation.input.submissionId ?? null,
        text_sha256: observation.textSha256,
        source_cursor: observation.source.fence,
        coverage_epoch: crypto.randomUUID(),
        source_repository_id: observation.snapshot.repository_id,
        source_memory_repository_id: observation.snapshot.memory_repository_id,
        matched_stable_key: null,
      });
      await writeOrigin(payload);
      reportFixed('origin_written', 'ok');
    } catch {
      // REPORT: a refused/failed owner write is a FIXED reason only -- never the row, never the error
      // text, and never a reason to fail or retry the prompt the user already had delivered.
      reportFixed('origin_write_failed', 'write_refused');
    }
  }

  function resolveAdapterSafely(input) {
    if (typeof resolveAdapter !== 'function') return null;
    try {
      const adapter = resolveAdapter(input);
      return adapter && (typeof adapter === 'object' || typeof adapter === 'function') ? adapter : null;
    } catch {
      return null;
    }
  }

  function expectedPayloadFor(input) {
    // The Root wrapper hands its OWN controlled payload builder in with the input (the brief's "callback
    // capture"), so the expected payload is the deliverer's own -- never a second implementation and
    // never anything read out of request JSON. `deps.buildWritePayload` remains a supported fallback.
    const builder = typeof input.buildWritePayload === 'function' ? input.buildWritePayload : buildWritePayload;
    if (typeof builder !== 'function') return null;
    try {
      const payload = builder(input.session || null, input.text);
      return typeof payload === 'string' && payload.length > 0 ? payload : null;
    } catch {
      return null;
    }
  }

  // ── The TYPED TUI LINE producer seam ─────────────────────────────────────────────────────────────
  // A SECOND producer for the
  // SAME journal: the bytes the owner types at a local TUI line. It feeds the SAME
  // `finalizeOrigin`/`writeOrigin` sink — no second writer, no second store. This module owns only the
  // shared observation SETUP (owner door, identity snapshot, source capture, adapter); the line reducer
  // and the keystroke/ACK correlation live in lib/prompt-origin-typed-line.js.
  //
  // Fail closed: a non-owner door, an invalid actor/source pair, an unknown identity, a failed source
  // capture or an unavailable adapter all yield NO observation (a typed line with no proof is never
  // written). Every reason is a fixed code and never content.
  function resolveAdapterForSession(sessionId) {
    return resolveAdapterSafely({ sessionId });
  }

  async function beginTypedObservation(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const door = classifyDoor(input.transportKind, input.auth);
    // Requirement 1: owner door ONLY. A peer or application transport never opens a typed-line
    // observation, so its keystrokes can never become owner evidence.
    if (door.actor !== 'owner') {
      reportFixed('typed_line_skipped', 'door_not_owner');
      return { ok: false, reason: 'door_not_owner' };
    }
    if (!validateActorSource(door).ok) {
      reportFixed('typed_line_skipped', 'actor_source_invalid');
      return { ok: false, reason: 'actor_source_invalid' };
    }
    const snapshotResult = readSnapshot(input);
    if (!snapshotResult.ok) {
      reportFixed('typed_line_skipped', snapshotResult.reason);
      return { ok: false, reason: snapshotResult.reason };
    }
    if (!currentTargetLive(input)) {
      reportFixed('typed_line_skipped', 'scope_changed');
      return { ok: false, reason: 'scope_changed' };
    }
    // Capture starts at the FIRST byte of the line (the caller opens this observation then), so the
    // single ~300 ms source deadline is not hit on a fresh session by the time `\r` arrives.
    const source = await captureSource(input, snapshotResult.snapshot);
    if (!source) {
      reportFixed('typed_line_skipped', 'source_unknown');
      return { ok: false, reason: 'source_unknown' };
    }
    if (!stillCurrent(input, snapshotResult.snapshot)) {
      reportFixed('typed_line_skipped', 'identity_changed');
      return { ok: false, reason: 'identity_changed' };
    }
    const adapter = resolveAdapterSafely(input);
    if (!adapter) {
      reportFixed('typed_line_skipped', 'adapter_unavailable');
      return { ok: false, reason: 'adapter_unavailable' };
    }
    return {
      ok: true,
      observation: { input, door, snapshot: snapshotResult.snapshot, source, adapter, textSha256: null },
    };
  }

  // Requirement 6: a distinct, fixed phase/code per typed-line outcome, ALONGSIDE the shared
  // `origin_written` / `observation_skipped` diagnostics `finalizeOrigin` already emits. Never content.
  function reportTyped(kind, reason) {
    reportFixed(`typed_line_${kind}`, reason);
  }

  function completeTypedObservation(observation, text) {
    if (!observation || typeof text !== 'string') {
      reportTyped('skipped', 'text_invalid');
      return;
    }
    let textSha256;
    try {
      // The SAME digest the whole-prompt producer uses (packages/shared/agent-memory-source.js#sourceTextSha256,
      // the production evidence revision `packages/agent/brain/agent-memory-evidence.js#hashSourceContent`), so
      // a typed line binds to its transcript `user_prompt` item (packages/shared/agent-memory-source-binding.js
      // matches `row.text_sha256 === sourceTextSha256(item.text)`).
      textSha256 = sourceTextSha256(text);
    } catch {
      reportTyped('skipped', 'text_invalid');
      return;
    }
    observation.textSha256 = textSha256;
    // TELEMETRY HONESTY: this fires as the line is HANDED to the writer, before `finalizeOrigin` has
    // written anything — so the phase says `completed`, not `written`. The write truth is
    // `finalizeOrigin` own `origin_written`/`observation_skipped` diagnostics, which stay the
    // authority on whether a row landed.
    reportTyped('completed', 'ok');
    // Fire-and-forget: the write is NOT awaited by the keystroke path (the line was already delivered
    // by the caller's own input path). finalizeOrigin rechecks scope and never throws to the caller.
    void finalizeOrigin(observation);
  }

  // The snapshot runs BEFORE delivery; nothing here may throw into the delivery path.
  async function beginObservation(input) {
    if (!input || typeof input !== 'object') return null;
    if (typeof input.text !== 'string') {
      reportFixed('observation_skipped', 'text_invalid');
      return null;
    }
    const door = classifyDoor(input.transportKind, input.auth);
    if (!validateActorSource(door).ok) {
      reportFixed('observation_skipped', 'actor_source_invalid');
      return null;
    }
    const snapshotResult = readSnapshot(input);
    if (!snapshotResult.ok) {
      reportFixed('observation_skipped', snapshotResult.reason);
      return null;
    }
    if (!currentTargetLive(input)) {
      reportFixed('observation_skipped', 'scope_changed');
      return null;
    }
    const source = await captureSource(input, snapshotResult.snapshot);
    if (!source) {
      reportFixed('observation_skipped', 'source_unknown');
      return null;
    }
    if (!stillCurrent(input, snapshotResult.snapshot)) {
      reportFixed('observation_skipped', 'identity_changed');
      return null;
    }
    const adapter = resolveAdapterSafely(input);
    if (!adapter) {
      reportFixed('observation_skipped', 'adapter_unavailable');
      return null;
    }
    const expectedPayload = expectedPayloadFor(input);
    if (expectedPayload === null) {
      reportFixed('observation_skipped', 'payload_builder_unavailable');
      return null;
    }
    const registry = registryFor(adapter);
    if (registry.size >= MAX_ACTIVE_OBSERVATIONS) {
      reportFixed('observation_skipped', 'observation_capacity');
      return null;
    }
    let textSha256;
    try {
      textSha256 = sourceTextSha256(input.text);
    } catch {
      reportFixed('observation_skipped', 'text_invalid');
      return null;
    }
    const token = {};
    const observation = {
      input, door, snapshot: snapshotResult.snapshot, source, textSha256, expectedPayload,
      textSeq: null, textBytes: null, enterSeq: null, enterBytes: null,
      acks: new Map(), refused: false, done: false, callbackOk: false,
      release: null,
    };
    registry.set(token, observation);
    // Cleanup is idempotent by contract; this wrapper also drops the observation from the runtime's own
    // weak registry, so a proof, a failure or interference leaves nothing behind.
    observation.release = () => {
      registry.delete(token);
      try {
        cleanup();
      } catch {
        // expected: the boundary's cleanup is idempotent, so a throw here has nothing left to undo
      }
    };
    const cleanup = observeOwnedInput(adapter, (event) => observe(observation, event));
    if (typeof cleanup !== 'function') {
      registry.delete(token);
      reportFixed('observation_skipped', 'observer_refused');
      return null;
    }
    return observation;
  }

  async function deliverRoot(input, deliver) {
    if (typeof deliver !== 'function') throw new TypeError('prompt origin runtime requires a deliver callback');
    let observation = null;
    try {
      observation = await beginObservation(input);
    } catch {
      // REPORT: an observation-setup failure is a fixed reason and never a delivery failure.
      observation = null;
      reportFixed('observation_skipped', 'observer_setup_failed');
    }
    let result;
    try {
      result = await deliver();
    } catch (error) {
      if (observation) refuse(observation, 'delivery_threw');
      throw error;
    }
    if (observation) {
      if (result && typeof result === 'object' && result.ok === true) {
        observation.callbackOk = true;
        maybeFinalize(observation);
      } else {
        refuse(observation, 'delivery_not_ok');
      }
    }
    return result;
  }

  return Object.freeze({
    deliverRoot,
    // The typed-line producer seam (see above). resolveAdapterForSession is synchronous by contract:
    // the keystroke path may never block on observation setup.
    resolveAdapterForSession,
    beginTypedObservation,
    completeTypedObservation,
    reportTyped,
  });
}

// The production singleton. UNCONFIGURED it is a pass-through: the caller's own controlled delivery runs
// unchanged, so a process that never configures this module keeps exactly its previous behaviour.
let runtimeSingleton = null;

function configure(deps) {
  runtimeSingleton = createPromptOriginRuntime(deps);
  return runtimeSingleton;
}

// The configured singleton for a SECOND producer (the typed TUI line, lib/prompt-origin-typed-line.js).
// Null until boot configures this module (lib/agent-memory-bootstrap.js#configurePromptOriginRuntime),
// so an unconfigured process journals nothing — exactly the pass-through contract above.
function getRuntime() {
  return runtimeSingleton;
}

function deliverRoot(input, deliver) {
  if (!runtimeSingleton) {
    if (typeof deliver !== 'function') throw new TypeError('deliver is required');
    return deliver();
  }
  return runtimeSingleton.deliverRoot(input, deliver);
}

function _resetForTest() {
  runtimeSingleton = null;
}

module.exports = {
  createPromptOriginRuntime, configure, deliverRoot, classifyDoor,
  getRuntime,
  DEFAULT_SOURCE_TIMEOUT_MS, MAX_ACTIVE_OBSERVATIONS, _resetForTest,
};
