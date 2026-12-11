// lib/landing/integration-hook-policy.js
'use strict';

// v2 hook authorization seam: ref-driven recovery, enrollment before activation,
// ControlV2 and its two separate permissions, and the rule that the installed reference-transaction
// hook must invoke v2 local-integration policy; the pre-push hook is an admission guard only, and runs
// no tests.
//
// What this module answers, and only this: given a v2 publication control, the rows a git hook was
// handed, and the state it may READ (writer lease, journal intent, proof-verified runtime pin,
// certificate verdict), may this transaction proceed? It never moves a ref, never installs a hook,
// never writes state and never runs git: publication-hooks.js owns the input protocol, the
// environment and the lease check (reused there rather than reimplemented here), so the require
// edge is one-way (hooks -> this module -> journal/runtime-pin) and no cycle can form.
//
// Two permissions stay separate, exactly as publication-policy-v2.js defines them:
//   * a movement of the control's integration ref is LOCAL integration — the exact recorded intent
//     (control + fsynced journal) bound to the proof-verified engine pin, plus a live writer;
//   * a movement of the target branch or of the validated ref is CERTIFIED — the exact held
//     promotion, plus a certificate CONTENT verdict from an injected verifier.
//
// CALLER CONTRACT (the installed wrapper, from the installer): the v2 branch of
// `handleReferenceTransaction` is entered only when that wrapper passes `opts.hookVersion: 2` — its
// OWN version, taken from the installed hook's own code, never from the environment and never as a
// ref list. It only WIDENS what is checked: the rows are matched against the CONTROL's protected
// refs, derived here from `control`, so a caller can neither name nor narrow that set — an
// unversioned call keeps v1 behavior byte for byte, and `opts.targetRef` still has to be the
// configured target branch. Installing v2 hooks is itself one element of the enrollment proof,
// so the "not enrolled" interpretation stays in the caller/installer layer, never here.
//
// FAIL CLOSED, deliberately incomplete: certificate content validation is not implemented. Until a real
// verifier is injected, `verifyCertification` refuses with `certificate_verifier_unavailable` —
// there is NO default verifier, no placeholder success, and a matching certificateDigest alone is
// never accepted as evidence that anything passed. Nothing in this module installs, enrolls or
// activates anything.

const policy = require('./publication-policy');
const v2 = require('./publication-policy-v2');

const INTEGRATION_AUTH_ENV = 'LAND_INTEGRATION_AUTH';
const INTEGRATION_AUTH_KEYS = ['intentId', 'generation'];
// Mirrors journal.js's safe-id rule (non-empty, bounded, printable, never a path fragment) so an
// intent id accepted here is one journal.readIntent will accept too.
const ID_MAX = 200;
const HEX = /^[0-9a-f]+$/;
const ZERO_OID = /^0+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const INTEGRATION_AUTH_INVALID = 'integration_auth_invalid';
const INTEGRATION_INTENT_REQUIRED = 'integration_intent_required';
const JOURNAL_INTENT_MISSING = 'journal_intent_missing';
const JOURNAL_STALE = 'journal_stale';
const JOURNAL_TERMINAL = 'journal_terminal';
const ENGINE_REVISION_UNKNOWN = 'engine_revision_unknown';
const CERTIFICATE_VERIFIER_UNAVAILABLE = 'certificate_verifier_unavailable';
const CERTIFICATE_REFUSED = 'certificate_refused';
const HOOK_INPUT_INVALID = 'hook_input_invalid';
const HOOK_DEPENDENCY_MISSING = 'hook_dependency_missing';
const PUBLICATION_TARGET_MISMATCH = 'publication_target_mismatch';

function refusal(code, message) {
  const error = new Error(`[${code}] ${message || code}`);
  error.code = code;
  return error;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOid(value) {
  return typeof value === 'string' && (value.length === 40 || value.length === 64) && HEX.test(value);
}

function isZeroOid(value) {
  return typeof value === 'string' && value.length > 0 && ZERO_OID.test(value);
}

function isSafeId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > ID_MAX) return false;
  if (CONTROL_CHARS.test(value)) return false;
  return !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

// `LAND_INTEGRATION_AUTH` is a SEPARATE, two-key intent — never `LAND_PUBLICATION_AUTH`, and never
// a bare token: it names the local integration transaction and its generation, and it authorizes
// nothing on its own (the control, the journal and the lease must agree with it). A missing or
// malformed value is a typed refusal, and no message ever echoes the caller's bytes.
function parseIntegrationAuth(raw) {
  if (raw === undefined) {
    throw refusal(INTEGRATION_INTENT_REQUIRED, `${INTEGRATION_AUTH_ENV} is required for a local integration move`);
  }
  if (typeof raw !== 'string' || raw === '') {
    throw refusal(INTEGRATION_AUTH_INVALID, `${INTEGRATION_AUTH_ENV} must be a non-empty JSON string`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw refusal(INTEGRATION_AUTH_INVALID, `${INTEGRATION_AUTH_ENV} is not valid JSON`);
  }
  if (!isRecord(parsed)) {
    throw refusal(INTEGRATION_AUTH_INVALID, `${INTEGRATION_AUTH_ENV} must be a JSON object`);
  }
  const keys = Object.keys(parsed);
  if (keys.length !== INTEGRATION_AUTH_KEYS.length
    || !INTEGRATION_AUTH_KEYS.every((key) => Object.prototype.hasOwnProperty.call(parsed, key))) {
    throw refusal(INTEGRATION_AUTH_INVALID, `${INTEGRATION_AUTH_ENV} must carry exactly ${INTEGRATION_AUTH_KEYS.join(', ')}`);
  }
  if (!isSafeId(parsed.intentId)) {
    throw refusal(INTEGRATION_AUTH_INVALID, 'integration intentId must be a non-empty printable id');
  }
  if (!Number.isSafeInteger(parsed.generation) || parsed.generation <= 0) {
    throw refusal(INTEGRATION_AUTH_INVALID, 'integration generation must be a positive safe integer');
  }
  return { intentId: parsed.intentId, generation: parsed.generation };
}

// The refs a v2 control protects — DERIVED FROM THE CONTROL: the target branch (main), the local
// integration ref and the validated (certified-prefix) ref. In optimistic-main mode the first two
// are the same ref, so the set is deduped rather than checked twice.
function protectedRefs(control) {
  const refs = [`refs/heads/${control.target}`, control.integration.ref, control.integration.validatedRef];
  return refs.filter((ref, index) => refs.indexOf(ref) === index);
}

// The caller's `resolveOid` is the only way this module may look at a ref, and a resolved value is
// trusted no further than v1 trusts it: a valid non-zero oid, or null for "the ref does not exist".
function readActualOid(ref, resolveOid) {
  const actual = resolveOid(ref);
  if (actual === null) return null;
  if (!isOid(actual)) throw refusal(HOOK_INPUT_INVALID, 'resolveOid must return a valid oid or null for a genuine creation');
  if (isZeroOid(actual)) throw refusal(HOOK_INPUT_INVALID, 'resolveOid must not return a zero oid');
  return actual;
}

// Pure (given `resolveOid`): classify a reference transaction against the control's protected refs.
// Every protected row is checked — duplicates, deletions and width mismatches are refused, and a row
// whose ref the control does not protect is left alone. A "non-movement" is only accepted when the
// ACTUAL ref already holds newOid: the caller's `old == new` claim is not proof.
function planTransaction(input) {
  const { control, rows, targetRef, resolveOid } = input || {};
  if (!v2.isControlV2(control)) {
    throw refusal(INTEGRATION_INTENT_REQUIRED, 'a v2 publication control is required to plan a protected transaction');
  }
  v2.validateIntegration(control);
  // The caller names the configured target branch and nothing else — the protected set is the
  // control's, so pointing `targetRef` at another ref cannot move the fence.
  if (targetRef !== `refs/heads/${control.target}`) {
    throw refusal(PUBLICATION_TARGET_MISMATCH, 'reference transaction target is not the publication target');
  }
  if (!Array.isArray(rows)) throw refusal(HOOK_INPUT_INVALID, 'reference transaction rows must be an array');
  const protectedSet = new Set(protectedRefs(control));
  const protectedRows = rows.filter((row) => protectedSet.has(row.ref));
  // A transaction that names no protected ref is left exactly as it is: no refusal, no read, no
  // resolution — the fence is about these refs only.
  if (protectedRows.length === 0) return { protected: false, movements: [] };
  if (typeof resolveOid !== 'function') {
    throw refusal(HOOK_INPUT_INVALID, 'resolveOid is required for a v2 protected reference transaction');
  }
  const seen = new Set();
  for (const row of protectedRows) {
    if (seen.has(row.ref)) throw refusal(HOOK_INPUT_INVALID, 'more than one row updates the same protected ref');
    seen.add(row.ref);
  }
  const movements = [];
  for (const row of protectedRows) {
    if (isZeroOid(row.newOid)) throw refusal(HOOK_INPUT_INVALID, 'refusing to publish a deletion of a protected ref');
    const actual = readActualOid(row.ref, resolveOid);
    // Identity: the ref already holds newOid, so nothing moves (pack-refs --no-prune is the honest
    // case). Proven against the actual ref — a caller's `old == new` claim proves nothing.
    if (actual !== null && actual === row.newOid) continue;
    let oldOid = row.oldOid;
    // Zero old oids resolve against the real ref, exactly as v1 does: a bare `git update-ref <ref>
    // <new>` is handed a null old even for an existing ref, so resolution is what keeps a rewind
    // from being read as a creation. null survives only for a genuine creation.
    if (isZeroOid(oldOid)) oldOid = actual;
    if (oldOid !== null && oldOid.length !== row.newOid.length) {
      throw refusal(HOOK_INPUT_INVALID, 'the resolved oid width must match the new oid');
    }
    if (oldOid !== null && actual !== oldOid) {
      throw refusal(HOOK_INPUT_INVALID, 'the transaction old oid does not match the actual ref');
    }
    movements.push({ ref: row.ref, oldOid, newOid: row.newOid });
  }
  return { protected: true, movements };
}

function dependency(deps, name, fallback) {
  if (deps && Object.prototype.hasOwnProperty.call(deps, name)) {
    if (typeof deps[name] !== 'function') throw refusal(HOOK_DEPENDENCY_MISSING, `integration hook dependency ${name} must be a function`);
    return deps[name];
  }
  if (typeof fallback !== 'function') throw refusal(HOOK_DEPENDENCY_MISSING, `integration hook dependency is missing: ${name}`);
  return fallback;
}

// Production defaults are the real modules, loaded lazily so a v1-only process (and every v1 test)
// never pays for the gate/queue closure runtime-pin.js pulls in.
function defaultReadIntent(root, intentId) {
  return require('./journal').readIntent(root, intentId);
}

function defaultResolveRuntimePin(ctx) {
  return require('./runtime-pin').resolveRuntimePin(ctx);
}

function callProvider(provider, name) {
  if (typeof provider !== 'function') throw refusal(HOOK_DEPENDENCY_MISSING, `integration hook ${name} must be a function`);
  return provider();
}

// LOCAL integration movement. The env intent is only an assertion: the control's recorded intent
// must match it, the fsynced journal must record the same transaction for the same installation
// generation and ref, and the engine revision must be the one a PROOF-VERIFIED runtime pin names —
// never a revision read from the environment. A settled journal (committed or external_move) refuses
// the movement; a retry must be the exact old -> new re-observation.
function authorizeIntegration(input) {
  const { root, control, movement, readIntegrationAuth, deps } = input;
  const auth = callProvider(readIntegrationAuth, 'readIntegrationAuth');
  policy.assertIntegrationAllowed(control, {
    ref: movement.ref,
    oldOid: movement.oldOid,
    newOid: movement.newOid,
    intentId: auth.intentId,
    generation: auth.generation,
  });
  const readIntent = dependency(deps, 'readIntent', defaultReadIntent);
  const journal = readIntent(root, auth.intentId);
  const intent = journal && isRecord(journal) ? journal.intent : null;
  if (!isRecord(intent) || !isRecord(intent.event)) {
    throw refusal(JOURNAL_INTENT_MISSING, 'no journal intent is recorded for this integration');
  }
  const event = intent.event;
  const matches = intent.intentId === auth.intentId
    && event.installationId === control.installationId
    && event.generation === auth.generation
    && event.ref === movement.ref
    && event.oldOid === movement.oldOid
    && event.newOid === movement.newOid;
  if (!matches) throw refusal(JOURNAL_STALE, 'the journal intent does not match this integration transaction');
  const resolveRuntimePin = dependency(deps, 'resolveRuntimePin', defaultResolveRuntimePin);
  const pinned = resolveRuntimePin({ root });
  const engineRevision = isRecord(pinned) && isRecord(pinned.pin) ? pinned.pin.engineRevision : null;
  // Non-empty on BOTH sides, never equality alone: two malformed providers (or `undefined ===
  // undefined`) must refuse rather than agree on "nothing".
  if (typeof engineRevision !== 'string' || engineRevision === '') {
    throw refusal(ENGINE_REVISION_UNKNOWN, 'the proof-verified runtime pin records no engine revision');
  }
  if (typeof event.engineRevision !== 'string' || event.engineRevision === '') {
    throw refusal(ENGINE_REVISION_UNKNOWN, 'the journal intent records no engine revision');
  }
  if (engineRevision !== event.engineRevision) {
    throw refusal(ENGINE_REVISION_UNKNOWN, 'the proof-verified engine pin does not match the journal intent');
  }
  const outcome = journal.latestOutcome;
  if (outcome !== null && outcome !== undefined) {
    const status = isRecord(outcome) && isRecord(outcome.event) ? outcome.event.status : null;
    const actualOid = isRecord(outcome) && isRecord(outcome.event) ? outcome.event.actualOid : null;
    if (status === 'committed' || status === 'external_move') {
      throw refusal(JOURNAL_TERMINAL, 'this integration intent is already settled and may not move the ref again');
    }
    if (status !== 'retry' || actualOid !== movement.oldOid) {
      throw refusal(JOURNAL_STALE, 'the journal outcome does not permit this integration movement');
    }
  }
  return { legacy: false };
}

// CERTIFIED movement (target branch or validated ref): the exact held promotion under the full v1
// publication auth, then the certificate CONTENT verdict. Ordering matters — the content check is
// the point of the seam, so it always runs after, never instead of, the promotion binding.
function authorizeCertified(input) {
  const { root, control, movement, readPublicationAuth, deps } = input;
  const auth = callProvider(readPublicationAuth, 'readPublicationAuth');
  policy.assertMainUpdateAllowed(control, {
    ref: movement.ref,
    oldOid: movement.oldOid,
    newOid: movement.newOid,
    epochId: auth.epochId,
    generation: auth.generation,
    certificateDigest: auth.certificateDigest,
    promotionToken: auth.promotionToken,
  });
  verifyCertification({
    root,
    control,
    sha: movement.newOid,
    certificateDigest: auth.certificateDigest,
    generation: auth.generation,
    deps,
  });
  return { legacy: false };
}

// The certificate CONTENT seam. Until a real validator is supplied this refuses for every call:
// there is no default verifier, a digest match is not a verdict, and a verifier that answers with a
// promise is refused outright because a hook's `prepared` phase cannot wait for one. The verdict is
// compared to `true` EXACTLY — `{ok:false}`, `'false'`, `[]` and `1` are all truthy and would
// otherwise authorize a publication, so every non-boolean-`true` answer refuses.
function verifyCertification(input) {
  const { root, control, sha, certificateDigest, generation, deps } = input;
  const verify = deps && typeof deps.verifyCertificate === 'function' ? deps.verifyCertificate : null;
  if (verify === null) {
    throw refusal(CERTIFICATE_VERIFIER_UNAVAILABLE, 'no certificate content verifier is installed');
  }
  const verdict = verify({ root, control, sha, certificateDigest, generation });
  if (verdict !== null && typeof verdict === 'object' && typeof verdict.then === 'function') {
    throw refusal(CERTIFICATE_VERIFIER_UNAVAILABLE, 'the certificate content verifier must answer synchronously');
  }
  if (verdict !== true) {
    throw refusal(CERTIFICATE_REFUSED, 'the certificate content verifier did not return true for this promotion');
  }
  return verdict;
}

// The v2 reference-transaction entry point. `checkWriter` is the caller's existing live-writer check
// (publication-hooks.assertLiveWriter), called once and only when something actually moves, so an
// identity-only transaction needs no lease and no intent — but no movement is ever authorized
// without one.
function referenceTransaction(input) {
  const { root, control, rows, targetRef, resolveOid, checkWriter, readIntegrationAuth, readPublicationAuth, deps = {} } = input || {};
  if (!v2.isControlV2(control)) {
    throw refusal(INTEGRATION_INTENT_REQUIRED, 'the installed v2 hook requires a v2 publication control');
  }
  const plan = planTransaction({ control, rows, targetRef, resolveOid });
  if (!plan.protected) return { protected: false };
  if (plan.movements.length === 0) return { protected: true };
  if (typeof checkWriter !== 'function') {
    throw refusal(HOOK_DEPENDENCY_MISSING, 'integration hook checkWriter must be a function');
  }
  checkWriter();
  for (const movement of plan.movements) {
    if (movement.ref === control.integration.ref) {
      authorizeIntegration({ root, control, movement, readIntegrationAuth, deps });
    } else {
      authorizeCertified({ root, control, movement, readPublicationAuth, deps });
    }
  }
  return { protected: true };
}

module.exports = {
  INTEGRATION_AUTH_ENV,
  INTEGRATION_AUTH_KEYS,
  INTEGRATION_AUTH_INVALID,
  INTEGRATION_INTENT_REQUIRED,
  JOURNAL_INTENT_MISSING,
  JOURNAL_STALE,
  JOURNAL_TERMINAL,
  ENGINE_REVISION_UNKNOWN,
  CERTIFICATE_VERIFIER_UNAVAILABLE,
  CERTIFICATE_REFUSED,
  parseIntegrationAuth,
  protectedRefs,
  planTransaction,
  referenceTransaction,
  verifyCertification,
};
