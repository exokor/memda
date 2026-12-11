// lib/landing/publication-hooks.js
'use strict';

const policy = require('./publication-policy');
const store = require('./publication-store');
const admission = require('./publication-admission');
const lease = require('./lease');
const integrationHookPolicy = require('./integration-hook-policy');
// Only for `isControlV2`: the protected set a symbolic row is judged against is always
// integration-hook-policy's own derivation, never this module's.
const v2Policy = require('./publication-policy-v2');

const HOOK_INPUT_INVALID = 'hook_input_invalid';
const EPOCH_NOT_INITIALIZED = 'epoch_not_initialized';
const PUBLICATION_TARGET_MISMATCH = 'publication_target_mismatch';
// The code this layer refuses an update with when the row names no moving commit: the same code both
// policy modules already use for a main/ref update that carries no valid commit id.
const PUBLICATION_REQUEST_INVALID = 'publication_request_invalid';
const PROMOTION_STALE = 'promotion_stale';
const MAIN_WRITER_REQUIRED = 'main_writer_required';
const LEASE_UNVERIFIABLE = 'lease_unverifiable';
const HOOK_DEPENDENCY_MISSING = 'hook_dependency_missing';
const HOOK_VERSION_REQUIRED = 'hook_version_required';

const AUTH_KEYS = ['epochId', 'generation', 'certificateDigest', 'promotionToken'];
// The installed hook wrapper's own contract version. 1 is the legacy wrapper (target branch only);
// 2 is the v2 wrapper, which is what makes this module consult the control's whole protected set.
// It comes from the installed hook's own code — never from the environment — and it can only WIDEN
// what is checked, never authorize a move.
//
// A v2 control may not be served by the legacy wrapper at all: once the legacy path has read the
// control and sees controlVersion 2, it refuses `hook_version_required` instead of falling through
// to the v1 freeze/promotion rules, so an unversioned main movement can never take the v1 route
// past the v2 certificate/journal authorization. That check needs the control, so it can only fire
// on a transaction that names the configured target branch — the legacy path stays READ-FREE for a
// transaction that names no such row, which is exactly why protecting the alternate refs
// (integration.ref, validatedRef) requires the INSTALLED wrapper's version proof: the installer must
// hard-code `hookVersion: 2` in the wrapper's own bytes and verify those bytes before enrollment.
const HOOK_VERSION_LEGACY = 1;
const HOOK_VERSION_INTEGRATION = 2;
const HEX = /^[0-9a-f]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ZERO_OID = /^0+$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f]/;

function hookError(code, message) {
  const error = new Error(`[${code}] ${message || code}`);
  error.code = code;
  return error;
}

function dependency(deps, name, fallback) {
  if (deps && Object.prototype.hasOwnProperty.call(deps, name)) {
    if (typeof deps[name] !== 'function') throw hookError(HOOK_DEPENDENCY_MISSING, `publication hook dependency ${name} must be a function`);
    return deps[name];
  }
  if (typeof fallback !== 'function') throw hookError(HOOK_DEPENDENCY_MISSING, `publication hook dependency is missing: ${name}`);
  return fallback;
}

function isOid(value) {
  return typeof value === 'string' && (value.length === 40 || value.length === 64) && HEX.test(value);
}

function isZeroOid(value) {
  return typeof value === 'string' && value.length > 0 && ZERO_OID.test(value);
}

function nullAuth() {
  return { epochId: null, generation: null, certificateDigest: null, promotionToken: null };
}

function requireOid(value, what) {
  if (!isOid(value)) throw hookError(HOOK_INPUT_INVALID, `${what} must be 40 or 64 lowercase hex`);
  return value;
}

// git >= 2.46 hands the reference-transaction hook SYMBOLIC reference updates too: either value may
// denote a ref target instead of an object id, spelled `ref:<ref-target>` (githooks(5),
// "reference-transaction": "For symbolic reference updates the <old_value> and <new-value> fields
// could denote references instead of objects. A reference will be denoted with a ref: prefix, like
// ref:<ref-target>."). An ordinary `git checkout -b <branch>` emits exactly one such row for HEAD
// (`<zero-oid> ref:refs/heads/<branch> HEAD`), which is why every branch switch used to be refused.
//
// The target is the WHOLE value after the prefix, and it must look like a ref name: non-empty, and
// free of whitespace, control characters and ':' (git-check-ref-format forbids all three, and a
// second `ref:` prefix could only ever be an ambiguous or malformed spelling).
const SYMBOLIC_PREFIX = 'ref:';
const REF_TARGET_FORBIDDEN = /[\u0000- \u007f:]/;

function isRefTarget(value) {
  return typeof value === 'string' && value.length > 0 && !REF_TARGET_FORBIDDEN.test(value);
}

// One field of a reference row: an object id, or `ref:<refname>` for a symbolic update. A symbolic
// field carries no oid at all — never a placeholder — so a consumer can never mistake it for one.
function parseRefField(value, what) {
  if (typeof value === 'string' && value.startsWith(SYMBOLIC_PREFIX)) {
    const target = value.slice(SYMBOLIC_PREFIX.length);
    if (!isRefTarget(target)) throw hookError(HOOK_INPUT_INVALID, `${what} must be 40 or 64 lowercase hex, or ref:<refname>`);
    return { oid: null, target };
  }
  return { oid: requireOid(value, what), target: null };
}

function parseRows(text, width, what, build) {
  if (typeof text !== 'string') throw hookError(HOOK_INPUT_INVALID, `${what} input must be a string`);
  const rows = [];
  for (const rawLine of text.split('\n')) {
    if (CONTROL_CHARS.test(rawLine)) throw hookError(HOOK_INPUT_INVALID, `${what} input line contains a control character`);
    const line = rawLine.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
    if (line === '') continue;
    const fields = line.split(/[ \t]+/);
    if (fields.length !== width) throw hookError(HOOK_INPUT_INVALID, `${what} input line must have exactly ${width} fields, got ${fields.length}`);
    if (fields.some((field) => /\s/.test(field))) throw hookError(HOOK_INPUT_INVALID, `${what} input fields must not contain whitespace`);
    rows.push(build(fields));
  }
  return rows;
}

function parsePushInput(text) {
  return parseRows(text, 4, 'push', (fields) => {
    const localOid = requireOid(fields[1], 'local oid');
    const remoteOid = requireOid(fields[3], 'remote oid');
    if (localOid.length !== remoteOid.length) throw hookError(HOOK_INPUT_INVALID, 'push oids on one line must have the same width');
    return { localRef: fields[0], localOid, remoteRef: fields[2], remoteOid };
  });
}

function parseRefInput(text) {
  return parseRows(text, 3, 'reference', (fields) => {
    const oldValue = parseRefField(fields[0], 'old oid');
    const newValue = parseRefField(fields[1], 'new oid');
    // The same-width rule is a rule about two OBJECTS on one row; a symbolic field has no width.
    if (oldValue.oid !== null && newValue.oid !== null && oldValue.oid.length !== newValue.oid.length) {
      throw hookError(HOOK_INPUT_INVALID, 'reference oids on one line must have the same width');
    }
    // An oid/oid row keeps its v1 shape byte for byte, so nothing that already reads a row changes.
    if (oldValue.target === null && newValue.target === null) {
      return { oldOid: oldValue.oid, newOid: newValue.oid, ref: fields[2] };
    }
    return {
      oldOid: oldValue.oid,
      newOid: newValue.oid,
      oldTarget: oldValue.target,
      newTarget: newValue.target,
      ref: fields[2],
      symbolic: true,
    };
  });
}


function parseAuth(raw) {
  if (raw === undefined) return nullAuth();
  if (typeof raw !== 'string' || raw === '') throw hookError(PROMOTION_STALE, 'LAND_PUBLICATION_AUTH must be a non-empty JSON string');
  let parsed;
  try { parsed = JSON.parse(raw); } catch (error) { throw hookError(PROMOTION_STALE, 'LAND_PUBLICATION_AUTH is not valid JSON'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw hookError(PROMOTION_STALE, 'LAND_PUBLICATION_AUTH must be a JSON object');
  const keys = Object.keys(parsed);
  if (keys.length !== AUTH_KEYS.length || !AUTH_KEYS.every((key) => Object.prototype.hasOwnProperty.call(parsed, key))) {
    throw hookError(PROMOTION_STALE, `LAND_PUBLICATION_AUTH must carry exactly ${AUTH_KEYS.join(', ')}`);
  }
  const auth = { epochId: parsed.epochId, generation: parsed.generation, certificateDigest: parsed.certificateDigest, promotionToken: parsed.promotionToken };
  if (auth.epochId === null && auth.generation === null && auth.certificateDigest === null && auth.promotionToken === null) return nullAuth();
  if (typeof auth.epochId !== 'string' || auth.epochId === '' || /[\u0000-\u001f\u007f]/.test(auth.epochId)) throw hookError(PROMOTION_STALE, 'auth epochId must be a non-empty string without control characters');
  if (!Number.isSafeInteger(auth.generation) || auth.generation <= 0) throw hookError(PROMOTION_STALE, 'auth generation must be a positive safe integer');
  if (typeof auth.certificateDigest !== 'string' || !HEX64.test(auth.certificateDigest)) throw hookError(PROMOTION_STALE, 'auth certificateDigest must be 64 lowercase hex');
  if (typeof auth.promotionToken !== 'string' || !HEX64.test(auth.promotionToken)) throw hookError(PROMOTION_STALE, 'auth promotionToken must be 64 lowercase hex');
  return auth;
}



function handlePrePush(root, options, deps = {}) {
  const opts = options || {};
  const env = opts.env || {};
  const rows = parsePushInput(opts.input);
  const control = readControl(root, deps);
  const targetRef = `refs/heads/${control.remoteBranch}`;
  const targets = rows.filter((row) => row.remoteRef === targetRef);
  if (targets.length === 0) return { protected: false };
  if (targets.length > 1) throw hookError(HOOK_INPUT_INVALID, 'more than one row targets the protected ref');
  const row = targets[0];
  if (opts.remoteUrl !== control.remoteUrl) throw hookError(PUBLICATION_TARGET_MISMATCH, 'push target is not the publication target');
  if (isZeroOid(row.localOid)) throw hookError(HOOK_INPUT_INVALID, 'refusing to publish a deletion of the protected ref');
  const parentPid = opts.parentPid === undefined ? process.ppid : opts.parentPid;
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) throw hookError(HOOK_INPUT_INVALID, 'parentPid must be a positive safe integer');
  const auth = parseAuth(env.LAND_PUBLICATION_AUTH);
  const request = { remote: control.remote, remoteUrl: control.remoteUrl, remoteBranch: control.remoteBranch, sha: row.localOid, ...auth };
  // v2: an installed v2 hook publishes only the certified prefix. The promotion binding is checked
  // BEFORE anything is admitted, and the certificate CONTENT verdict is a separate, fail-closed
  // seam — a matching digest alone never admits a push.
  if (control.controlVersion === 2) {
    policy.assertCertifiedPublishAllowed(control, request);
    integrationHookPolicy.verifyCertification({
      root,
      control,
      sha: row.localOid,
      certificateDigest: auth.certificateDigest,
      generation: auth.generation,
      deps,
    });
  }
  const token = env.LAND_PUBLICATION_TOKEN;
  if (token === undefined) {
    const admitPublish = dependency(deps, 'admitPublish', admission.admitPublish);
    return { protected: true, admission: admitPublish(root, request, { pid: parentPid }) };
  }
  if (typeof token !== 'string' || !HEX64.test(token)) throw hookError(PROMOTION_STALE, 'LAND_PUBLICATION_TOKEN must be 64 lowercase hex');
  const joinPublish = dependency(deps, 'joinPublish', admission.joinPublish);
  return { protected: true, admission: joinPublish(root, token, request, { pid: parentPid }) };
}

function assertLiveWriter(root, env, deps) {
  const writerLease = dependency(deps, 'readLease', lease.read)(root);
  const kill = dependency(deps, 'kill', process.kill.bind(process));
  if (writerLease === null || typeof writerLease !== 'object') throw hookError(MAIN_WRITER_REQUIRED, 'no main writer lease is held');
  if (typeof writerLease.token !== 'string' || writerLease.token === '') throw hookError(MAIN_WRITER_REQUIRED, 'the main writer lease has no token');
  if (env.LAND_TOKEN !== writerLease.token) throw hookError(MAIN_WRITER_REQUIRED, 'LAND_TOKEN does not match the main writer lease');
  if (!Number.isSafeInteger(writerLease.pid) || writerLease.pid <= 0) throw hookError(MAIN_WRITER_REQUIRED, 'the main writer lease has no live pid');
  try {
    kill(writerLease.pid, 0);
  } catch (error) {
    if (error && error.code === 'ESRCH') throw hookError(MAIN_WRITER_REQUIRED, 'the main writer is not running');
    if (!error || error.code !== 'EPERM') throw hookError(LEASE_UNVERIFIABLE, 'the main writer lease is unverifiable');
  }
  return writerLease;
}

function handleReferenceTransaction(root, options, deps = {}) {
  const opts = options || {};
  const env = opts.env || {};
  if (opts.phase !== 'prepared') return { protected: false };
  const targetRef = opts.targetRef;
  if (typeof targetRef !== 'string' || !targetRef.startsWith('refs/heads/') || targetRef === 'refs/heads/' || /[\s\u0000-\u001f\u007f]/.test(targetRef)) {
    throw hookError(HOOK_INPUT_INVALID, 'targetRef must be a branch under refs/heads/');
  }
  const parsedRows = parseRefInput(opts.input);
  if (opts.hookVersion === HOOK_VERSION_INTEGRATION) {
    return integrationReferenceTransaction(root, opts, env, deps, parsedRows, targetRef);
  }
  if (opts.hookVersion !== undefined && opts.hookVersion !== HOOK_VERSION_LEGACY) {
    throw hookError(HOOK_INPUT_INVALID, 'hookVersion must be 1 or 2');
  }
  const rows = parsedRows.filter((row) => row.ref === targetRef);
  if (rows.length === 0) return { protected: false };
  if (rows.length > 1) throw hookError(HOOK_INPUT_INVALID, 'more than one row updates the protected ref');
  const row = rows[0];
  // A symbolic update OF the protected ref would turn the guarded branch into a symref: the ref stops
  // being a commit ref, no lease token, intent or held certificate can name it, and the ref's real
  // content would then follow whatever the target is. Refused before any state is read.
  if (row.symbolic === true) throw protectedSymbolicUpdate();
  const newOid = row.newOid;
  if (isZeroOid(newOid)) throw hookError(HOOK_INPUT_INVALID, 'refusing to publish a deletion of the protected ref');
  const control = readControl(root, deps);
  // Legacy wrapper, v2 control: refuse rather than apply the v1 rules to an enrolled installation.
  // (Reached only for a row naming the configured target branch — see the version note above.)
  if (control.controlVersion === 2) {
    throw hookError(HOOK_VERSION_REQUIRED, 'this installation is enrolled at controlVersion 2; the v2 hook wrapper is required');
  }
  if (targetRef !== `refs/heads/${control.target}`) throw hookError(PUBLICATION_TARGET_MISMATCH, 'reference transaction target is not the publication target');
  assertLiveWriter(root, env, deps);
  const auth = parseAuth(env.LAND_PUBLICATION_AUTH);
  let oldOid = row.oldOid;
  if (isZeroOid(oldOid)) {
    if (typeof opts.resolveOid !== 'function') throw hookError(HOOK_INPUT_INVALID, 'resolveOid is required for a zero old oid');
    oldOid = opts.resolveOid(targetRef);
    if (oldOid !== null && !isOid(oldOid)) throw hookError(HOOK_INPUT_INVALID, 'resolveOid must return a valid oid or null for a genuine creation');
    if (oldOid !== null && isZeroOid(oldOid)) throw hookError(HOOK_INPUT_INVALID, 'resolveOid must not return a zero oid');
    if (oldOid !== null && oldOid.length !== newOid.length) throw hookError(HOOK_INPUT_INVALID, 'the resolved oid width must match the new oid');
  }
  policy.assertMainUpdateAllowed(control, {
    ref: targetRef,
    oldOid,
    newOid,
    epochId: auth.epochId,
    generation: auth.generation,
    certificateDigest: auth.certificateDigest,
    promotionToken: auth.promotionToken,
  });
  return { protected: true };
}

// A symbolic update of a PROTECTED ref is refused with the code this layer already answers an update
// that names no commit with — never a silent pass, and never a crash in a planning loop that expects an
// oid. A symbolic row the control does not protect is not this guard's business at all: it falls out
// of the protected set below (or the v1 target filter) and is left to git and the chained hook.
function protectedSymbolicUpdate() {
  return hookError(PUBLICATION_REQUEST_INVALID, 'a protected ref may not be retargeted as a symbolic ref');
}

// The installed v2 wrapper's branch: the control decides which refs are protected (never the
// caller), the v2 module decides whether each movement is authorized, and the lease check and both
// env parsers are the v1 ones, reused rather than duplicated. The auth values are read lazily — a
// transaction that only integrates locally never parses publication auth, and one that only
// publishes never parses integration auth.
function integrationReferenceTransaction(root, opts, env, deps, rows, targetRef) {
  const control = readControl(root, deps);
  // Symbolic rows are judged against integrationHookPolicy's OWN derivation of the protected set — the
  // caller can neither name nor narrow it — and only a protected one is refused; every other row,
  // symbolic or not, is passed through unchanged for the v2 module to plan.
  if (v2Policy.isControlV2(control)) {
    const protectedSet = new Set(integrationHookPolicy.protectedRefs(control));
    for (const row of rows) {
      if (row.symbolic === true && protectedSet.has(row.ref)) throw protectedSymbolicUpdate();
    }
  }
  return integrationHookPolicy.referenceTransaction({
    root,
    control,
    rows,
    targetRef,
    resolveOid: opts.resolveOid,
    checkWriter: () => assertLiveWriter(root, env, deps),
    readIntegrationAuth: () => integrationHookPolicy.parseIntegrationAuth(env.LAND_INTEGRATION_AUTH),
    readPublicationAuth: () => parseAuth(env.LAND_PUBLICATION_AUTH),
    deps,
  });
}

function readControl(root, deps) {
  const control = dependency(deps, 'readControl', store.readControl)(root);
  if (control === null) throw hookError(EPOCH_NOT_INITIALIZED, 'publication control is not initialized');
  policy.validateControl(control);
  return control;
}

module.exports = { parsePushInput, parseRefInput, handlePrePush, handleReferenceTransaction };
