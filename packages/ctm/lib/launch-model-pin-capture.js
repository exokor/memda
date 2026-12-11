'use strict';

/*
 * Extracted from
 * coding-session-model-runtime.js. These are the RULES that turn one accepted native switch
 * into a durable LEAD MODEL PIN write.
 *
 * The session's "lead model pin" is the model the USER explicitly chose, replayed on a later cold
 * resume. Exactly two events may write it and this is writer (a) — a native `PostModelSwitch`.
 * EVERY user-requested switch pins, whichever surface it arrived from — `providerSource` in
 * LAUNCH_PIN_ACCEPTED_SOURCES, i.e. a typed /model command, a /model picker pick or an SDK caller —
 * because the picker is the most common way a user switches. The CLI's OWN switches
 * (`'auto'` fallback/plan-mode, `'resume'`, an absent source, anything else) are not choices and pin
 * nothing; they stay NAMED in the existing `launch-pin-source-ignored` diagnostic. A transcript
 * identity, a SessionStart, a compatibility row or a `db:restore` never writes it either: those
 * describe what RAN, not what was chosen — the drift is exactly how CTM's own selection went
 * wrong. Another reader of a transcript is the CLI's own `/model` *echo*, which
 * records what the user CHOSE, is read by the restore-time insert-if-absent backfill
 * (lib/launch-model-pin-backfill.js); identity rows are still never consulted for a pin.
 *
 * `'default'` is a VALUE the CLI resolves, not the absence of one. On a host whose managed
 * policy names a model, "no override" (opusplan → Sonnet) and "default" (the account default,
 * opus-5-5 here) are DIFFERENT models, so `requested_model === null` stores the
 * literal LAUNCH_PIN_DEFAULT and a later resume replays it as `--model default`. Nothing in this
 * module deletes the pin any more.
 *
 * A ROUTED lead never writes. The route row is that session's model authority, and a Claude CLI
 * under a route maps every /model alias onto the route's wire model, so a pin written there
 * would be a stray second authority replayed after the route is dropped. A non-null `owner.routeId`
 * persists nothing and names the requested target in `launch-pin-routed-ignored`.
 *
 * `record()` is called ONCE, from the runtime's `recordSwitchEvent` after its 'after-apply' fence.
 * That caller's existing fences already guarantee a trusted server receipt, a current owner, a current
 * generation and a non-child agent payload, so this function re-proves NONE of them — a second set of
 * fences here would be a second authority surface that could disagree with the real one.
 *
 * The two collaborators are INJECTED, not imported: `diagnostic(reason, sessionId, detail)` is the
 * runtime's own bounded de-duplicating sink and `persist(pin)` is its `writeLaunchModelPin` seam. This
 * module therefore requires nothing from the runtime (no cycle).
 *
 * This module adds the READ side: `observeServed(owner, observation)`
 * compares the pin's model FAMILY with the family of the model a durably committed turn was served
 * by, and reports at most one `lead-model-pin-mismatch` per (session, process generation). It is
 * REPORT-ONLY — it never writes the pin, never relaunches, and never throws to its caller — and it
 * uses its own `reportMismatch` sink rather than `diagnostic`, whose (reason, sessionId) key is
 * deduped for the whole PROCESS lifetime and would swallow the next generation's report.
 */

const { HOOK_POST_MODEL_SWITCH } = require('./model-switch-event');
// The ONE existing pure spelling validator for an override model id. `launch-model-override` requires
// nothing from this tree, so importing it here introduces no cycle.
const { isValidOverrideModel } = require('./launch-model-override');

// The pin's own source value. The native `/model` write is writer (a) of the pin; the CTM lead-model
// transition is the other writer and writes 'ctm-switch' through its own transaction.
const LAUNCH_PIN_SOURCE_NATIVE_COMMAND = 'native-command';
// The provider sources that ARE a user's explicit request, verbatim from the CLI's own hook
// contract for PostModelSwitch — 'command' (/model <name>, /config, fast mode), 'picker' (a picker
// row) and 'sdk'. The sources the CLI adds and makes itself — 'auto' (a fallback or a plan-mode
// toggle) and 'resume' — are NOT here: the CLI switched, the user did not.
const LAUNCH_PIN_ACCEPTED_SOURCES = Object.freeze(['command', 'picker', 'sdk']);
// The literal "Default" the CLI resolves through its account/runtime default. It is stored like
// any other choice and replayed as `--model default`, so it is NOT the "no pin" state.
const LAUNCH_PIN_DEFAULT = 'default';
// The diagnostic sink already bounds `detail` to 200; these keep the VALUES short enough to stay
// legible in the receipt (the source counter is read by eye, not parsed).
const LAUNCH_PIN_SOURCE_DETAIL_MAX = 40;
// The detail is `to=` + the requested target, so the whole string stays inside 63 characters.
const LAUNCH_PIN_ROUTED_TARGET_MAX = 60;
const LAUNCH_PIN_MODEL_MAX_LENGTH = 200;
// The mismatch sink's own FIFO bound. It is NOT `DIAGNOSTIC_LIMIT` (256 in the runtime)
// by coincidence — one report per (session, generation) over a process lifetime is a small set, and a
// bounded one keeps a long-lived process from growing an unbounded key set.
const LAUNCH_PIN_MISMATCH_LIMIT = 256;
// Each side of `pin=…;served=…` is bounded so the whole detail stays inside the sink's own 200.
const LAUNCH_PIN_MISMATCH_VALUE_MAX = 60;

// An absent/blank source reads 'none' — never the string 'undefined' — so the counter is exact.
function launchPinSourceDetail(source) {
  const value = typeof source === 'string' ? source : '';
  return value ? value.slice(0, LAUNCH_PIN_SOURCE_DETAIL_MAX) : 'none';
}

// The bounded REASON only; the rejected value itself is never echoed into a diagnostic.
function launchPinInvalidReason(value) {
  if (typeof value !== 'string') return 'not_a_string';
  if (!value) return 'empty';
  if (value.length > LAUNCH_PIN_MODEL_MAX_LENGTH) return 'too_long';
  return 'invalid_spelling';
}

/*
 * The pure, TOTAL family fold both sides of the mismatch compare go
 * through. A pin is normally an ALIAS (`opus`) and the served evidence is a CONCRETE id
 * (`claude-sonnet-5-5`), so an exact-id compare would report every alias pin; the family is the
 * coarsest fold that still names the Opus→Sonnet class this diagnostic exists for.
 *
 * Exactly ONE trailing bracketed suffix is stripped: `[1m]` (and any other `[...]` the CLI appends)
 * is a context marker, not part of the family. The fold is deliberately conservative — `opusplan`,
 * `default`, a bare vendor wire model (`deepseek-v4-flash`) and every non-string/empty value name NO
 * family, so an unrecognized value can never be reported as a mismatch.
 */
function claudeModelFamily(model) {
  if (typeof model !== 'string' || !model) return null;
  const match = /^(?:claude-)?(fable|opus|sonnet|haiku)(?:$|-)/.exec(model.toLowerCase().replace(/\[[^\]]*\]$/, ''));
  return match ? match[1] : null;
}

// The mismatch sink envelope over the runtime's raw `reportDiagnostic`. It fails soft — a sink
// that throws is logged, never propagated into the apply loop.
function mismatchSink(reportDiagnostic) {
  return (sessionId, detail) => {
    try {
      reportDiagnostic({
        reason: 'lead-model-pin-mismatch',
        sessionId: String(sessionId || '').slice(0, 64),
        detail: String(detail || '').slice(0, 200),
      });
    } catch (error) { console.error(`[coding-session-model] mismatch sink failed: ${error && error.message}`); }
  };
}

function createLaunchModelPinRecorder({
  diagnostic, persist, readPin = () => null, reportDiagnostic = () => {}, reportMismatch = mismatchSink(reportDiagnostic),
}) {
  async function record(owner, event, canonical) {
    const sessionId = owner.ctmSessionId;
    if (owner.agentType !== 'claude' || event.hook !== HOOK_POST_MODEL_SWITCH) return;
    // Counter: the sources that ARE a user's explicit choice are the three
    // in LAUNCH_PIN_ACCEPTED_SOURCES. Every other source (plan-mode switches, fallback, restore,
    // legacy wrappers) is an unknown that must be NAMED rather than silently dropped, so a week of
    // production traffic answers the counter with data. The value is bounded before it reaches the
    // diagnostic sink; an absent source reads `'none'` and never the string `'undefined'`.
    if (!LAUNCH_PIN_ACCEPTED_SOURCES.includes(event.providerSource)) {
      diagnostic('launch-pin-source-ignored', sessionId, launchPinSourceDetail(event.providerSource));
      return;
    }
    // A routed lead owns its model through the route row, and the CLI there maps every /model
    // alias onto the route's wire model, so anything pinned here would be a second authority
    // replayed after the route is dropped. Nothing is persisted; the requested target is named
    // instead, bounded, so the counter is legible.
    if (owner.routeId) {
      diagnostic('launch-pin-routed-ignored', sessionId,
        `to=${String(event.toModel || 'none').slice(0, LAUNCH_PIN_ROUTED_TARGET_MAX)}`);
      return;
    }
    // `requested_model === null` is the user choosing Default, and Default is a model the
    // CLI RESOLVES — the runtime default for the account — not the absence of a pin. It is stored as
    // the literal LAUNCH_PIN_DEFAULT so the next cold resume replays `--model default` and lands on
    // the model the CLI displayed as "(default)"; clearing instead would silently follow the managed
    // policy (opusplan → Sonnet) and reintroduce the drift this pin exists to stop.
    if (event.requestedModel === null) {
      await persist({
        op: 'set',
        ctmSessionId: sessionId,
        model: LAUNCH_PIN_DEFAULT,
        source: LAUNCH_PIN_SOURCE_NATIVE_COMMAND,
        // The canonical receipt row id as a string: the durable evidence this choice came from.
        evidenceId: String(canonical.id),
        processGeneration: owner.processGeneration,
      });
      return;
    }
    // The value is stored VERBATIM after the existing pure spelling validator: an
    // alias stays an alias so it keeps following new defaults, and a concrete id pins. `[1m]` — and
    // the literal `'default'`, which the one validator also admits — is part of the choice.
    if (isValidOverrideModel(event.requestedModel)) {
      await persist({
        op: 'set',
        ctmSessionId: sessionId,
        model: event.requestedModel.trim(),
        source: LAUNCH_PIN_SOURCE_NATIVE_COMMAND,
        // The canonical receipt row id as a string: the durable evidence this choice came from.
        evidenceId: String(canonical.id),
        processGeneration: owner.processGeneration,
      });
      return;
    }
    diagnostic('launch-pin-invalid', sessionId, launchPinInvalidReason(event.requestedModel));
  }

  // The recorder's OWN bounded FIFO of reported `sessionId:processGeneration` keys. It
  // cannot be the runtime's `diagnostic()` set: that one is keyed (reason, sessionId) for the whole
  // process, so the mismatch of generation N+1 would be silently swallowed by generation N's report.
  const reportedMismatches = new Set();

  /*
   * The REPORT-ONLY comparison of the stored pin against the model a
   * durably committed turn was SERVED by. Every skip below is silent on purpose — this is an
   * observational diagnostic about an unusual state, not an error path, and turning a missing pin or
   * an unreadable pin store into a diagnostic would make a normal condition look like a failure.
   *
   * Synchronous and never throwing: it runs inside the apply loop's commit branch, where an exception
   * would abort the page. `readPin` is the caller's seam — a throw from it is a silent skip.
   */
  function observeServed(owner, observation) {
    try { observeServedUnsafe(owner, observation); }
    catch (error) { diagnostic('launch-pin-observe-failed', owner && owner.ctmSessionId, String(error && error.message).slice(0, 120)); }
  }

  function observeServedUnsafe(owner, observation) {
    // A routed lead's authority is the route row, so its pin is not the model authority there.
    if (!owner || owner.agentType !== 'claude' || owner.routeId) return;
    if (!observation || observation.kind !== 'completed-turn') return;
    let pin = null;
    try { pin = readPin(owner.ctmSessionId); } catch { /* expected: an unreadable pin store is a silent skip */ return; }
    // A pin written by a NEWER process generation than the turn describes a different process lifetime.
    if (!pin || pin.processGeneration > owner.processGeneration) return;
    // The pin row's `updatedAt` is an ISO string in production and a number in the recorder's own
    // tests; an unparseable value is not evidence that the pin predates the turn, so it does not skip.
    const pinAt = typeof pin.updatedAt === 'number' ? pin.updatedAt : Date.parse(pin.updatedAt);
    if (Number.isFinite(pinAt) && observation.observedAtMs < pinAt) return;
    // The FAMILY compare, not an exact id: a pin is normally an alias (`opus`) and the served
    // evidence is a concrete id (`claude-sonnet-5-5`), and `default`/`opusplan`/a non-Claude wire
    // model name no family at all (null) — those pins are outside this diagnostic's scope.
    const pinFamily = claudeModelFamily(pin.model);
    const servedFamily = claudeModelFamily(observation.value);
    if (!pinFamily || !servedFamily || pinFamily === servedFamily) return;
    const key = `${owner.ctmSessionId}:${owner.processGeneration}`;
    if (reportedMismatches.has(key)) return;
    reportedMismatches.add(key);
    while (reportedMismatches.size > LAUNCH_PIN_MISMATCH_LIMIT) reportedMismatches.delete(reportedMismatches.keys().next().value);
    reportMismatch(owner.ctmSessionId,
      `pin=${pin.model.slice(0, LAUNCH_PIN_MISMATCH_VALUE_MAX)};served=${String(observation.value).slice(0, LAUNCH_PIN_MISMATCH_VALUE_MAX)};gen=${owner.processGeneration}`);
  }

  return { record, observeServed };
}

module.exports = {
  createLaunchModelPinRecorder,
  // These are part of the module's contract, not private detail: the accepted source set is what
  // the caller's own hook contract has to match, and the default literal is what a resume replays.
  LAUNCH_PIN_ACCEPTED_SOURCES,
  LAUNCH_PIN_DEFAULT,
  // The pure family fold is exported for its own table test — it is the comparison's
  // whole semantics, so a change to it is a change to what counts as a mismatch.
  claudeModelFamily,
};
