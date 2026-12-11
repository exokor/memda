'use strict';
// The PURE certification layer — the target POLICY, the immutable CANDIDATE record, and the
// CERTIFICATE built from the durable final gate receipts tools/test-gate-final-receipt.js writes.
//
// Why this is its own module and not part of a controller. A certificate is the ONE thing that may
// later authorize a publish, so the decision it encodes has to be reproducible from bytes: same
// policy, same candidate, same receipts ⇒ same certificate, on any host, with no I/O, no clock, no
// subprocess and no network. The record itself is written by the gate and read back
// through a reader the CALLER injects, so this module never touches a filesystem and a unit test can
// drive every refusal with in-memory synthetic records; the bin/ reader is never imported from lib/.
//
// Fail closed, in three separate places, deliberately:
//   * validatePolicy refuses a policy the target did not really state (no default profiles, no
//     omitted requiredPhases/allowedFileVerdicts) — a policy is authoritative TARGET input, never
//     inferred from a submitted receipt;
//   * the pure layer re-checks every certificate-ESSENTIAL receipt fact itself, so a permissive or
//     buggy trusted reader cannot weaken certification by returning a record it did not verify;
//   * buildCertificate returns a certificate only after EVERY profile's receipt validated, and
//     verifyCertificate rebuilds the expected certificate and compares canonical bytes exactly.
//
// What this module is NOT: it grants no publication, no ref movement and no push authorization, and
// it changes no integration hook. Authorization is the hook's policy layer, which
// is why a valid certificate alone authorizes nothing here.
//
// Verification contract (the one consistent rule): malformed or unproven INPUT throws a typed
// CertificationError (its `code` is the machine-readable refusal); a WELL-FORMED certificate whose
// content is not exactly the rebuilt one makes verifyCertificate return `false`. It never returns a
// truthy placeholder, and it never returns `true` for anything but exact canonical equality.

const crypto = require('node:crypto');
const path = require('node:path');

const CONTRACT = 1;
const KIND = 'gate-final';
const MODE = 'baseline';

const POLICY_KEYS = ['contract', 'profiles'];
const PROFILE_KEYS = ['id', 'platform', 'arch', 'nodeVersion', 'gateSha256', 'summarySha256',
  'plannerSha256', 'requiredPhases', 'allowedFileVerdicts'];
const PROOF_KEYS = ['id', 'path', 'receiptDigest'];
const PIN_KEYS = ['jobId', 'tip'];
const CANDIDATE_KEYS = ['contract', 'id', 'generation', 'baseCertifiedOid', 'oid', 'tree',
  'policyDigest', 'toolchainDigest', 'planDigest', 'requiredProfiles', 'jobPins', 'debtBatchIds',
  'engineRevision', 'runIds', 'state'];
const CANDIDATE_STATES = ['queued', 'running', 'repairing', 'certified', 'superseded'];
const CERTIFICATE_KEYS = ['contract', 'candidateId', 'oid', 'tree', 'policyDigest', 'toolchainDigest',
  'planDigest', 'profiles', 'missingObligations', 'debtBatchIds', 'digest'];
const CERTIFICATE_ROW_KEYS = ['id', 'receiptDigest', 'verdict'];
// The file-verdict vocabulary is owned by tools/task-verdict.js (its VERDICTS). lib/ never imports bin/,
// so the KEY SET is reproduced here — one list, one place in this module — and every byVerdict map is
// validated against exactly these keys. cacheDecisions is a DIAGNOSTIC map, never coverage authority.
const FILE_VERDICTS = Object.freeze(['PASS', 'FAIL', 'FLAKY', 'QUARANTINED', 'SKIPPED', 'CANCELLED', 'CACHED', 'INCONCLUSIVE']);
const SORTED_FILE_VERDICTS = Object.freeze([...FILE_VERDICTS].sort());
// A policy may permit only verdicts that can be part of a certified prefix: the per-file outcomes of a
// PASSING gate. FAIL, CANCELLED and INCONCLUSIVE are never certifiable, whatever a policy file says,
// so they are not in this list at all — there is no policy that makes them acceptable.
const PERMITTED_FILE_VERDICTS = Object.freeze(['PASS', 'CACHED', 'SKIPPED', 'QUARANTINED', 'FLAKY']);
// Producer identity keys, compared against the profile that the receipt is supposed to prove.
const PRODUCER_KEYS = ['platform', 'arch', 'nodeVersion', 'gateSha256', 'summarySha256', 'plannerSha256'];
const PHASE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const HASH_RE = /^[0-9a-f]{64}$/;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID_RE = /^0+$/;
const MAX_ID_LENGTH = 128;

// One error type, one `code` per refusal, so a caller switches on `code` and never on a message.
class CertificationError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'CertificationError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function fail(code, message, cause) {
  throw new CertificationError(code, message, cause);
}

// --- primitives ---------------------------------------------------------------------------------

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Exact schemas: a record missing a field and a record carrying a field this build does not know are
// the same refusal, because both mean the caller and this module disagree about the format.
function exactKeys(value, keys, code, label) {
  if (!isRecord(value)) fail(code, `${label} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail(code, `${label} must be exactly {${expected.join(', ')}}`);
  }
  return value;
}

// One serialization, one digest: recursively sorted object keys and compact separators, so two
// readers that agree on a record agree on its digest regardless of key order.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonicalDigest(value) {
  return sha256(canonicalJson(value));
}

function isHash(value) {
  return typeof value === 'string' && HASH_RE.test(value);
}

function isOid(value) {
  return typeof value === 'string' && OID_RE.test(value) && !ZERO_OID_RE.test(value);
}

// A safe id is a single path-free token: no separator, no traversal segment, no control character and
// bounded — an id that can address another file or a parent directory is never a name this layer
// accepts.
function isSafeId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) return false;
  if (CONTROL_RE.test(value)) return false;
  return !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function sameStringSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function byIdOrder(left, right) {
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

// An id list is distinct and every entry a safe id. Non-empty is the default; `allowEmpty` is for the
// one list where empty is a real state (a debt-free candidate — the debt cap is a ceiling,
// never a quota). The list is COPIED, never aliased.
function idList(value, code, label, allowEmpty = false) {
  if (!Array.isArray(value) || (value.length === 0 && !allowEmpty)) {
    fail(code, `${label} must be a ${allowEmpty ? 'possibly empty' : 'non-empty'} array`);
  }
  const seen = new Set();
  for (const id of value) {
    if (!isSafeId(id)) fail(code, `${label} entries must be safe non-empty ids`);
    if (seen.has(id)) fail(code, `${label} must not repeat an id`);
    seen.add(id);
  }
  return [...value];
}

function textField(value, code, label) {
  if (typeof value !== 'string' || value.length === 0 || CONTROL_RE.test(value)) {
    fail(code, `${label} must be a non-empty control-free string`);
  }
  return value;
}

// --- policy (authoritative TARGET input) ---------------------------------------------------------

// Pure and total: every shape this build did not write is refused, so no caller can supply a policy
// that quietly means something else. Returns the SAME object — validation is not normalization, and a
// digest is taken over the caller's canonical bytes.
function validatePolicy(policy) {
  exactKeys(policy, POLICY_KEYS, 'policy-shape', 'a policy record');
  if (policy.contract !== CONTRACT) fail('policy-contract', `policy contract must be ${CONTRACT}`);
  if (!Array.isArray(policy.profiles) || policy.profiles.length === 0) {
    fail('policy-profiles', 'a policy must name at least one platform profile');
  }
  const ids = new Set();
  for (const profile of policy.profiles) {
    exactKeys(profile, PROFILE_KEYS, 'policy-profile-shape', 'a policy profile');
    if (!isSafeId(profile.id)) fail('policy-profile-id', 'a profile id must be a safe non-empty id');
    if (ids.has(profile.id)) fail('policy-profile-duplicate', `profile ${profile.id} is declared twice`);
    ids.add(profile.id);
    for (const key of ['platform', 'arch', 'nodeVersion']) {
      textField(profile[key], 'policy-profile-text', `profile ${profile.id}: ${key}`);
    }
    for (const key of ['gateSha256', 'summarySha256', 'plannerSha256']) {
      if (!isHash(profile[key])) fail('policy-profile-hash', `profile ${profile.id}: ${key} must be a lowercase sha256`);
    }
    const phases = profile.requiredPhases;
    if (!Array.isArray(phases) || phases.length === 0) {
      fail('policy-phases', `profile ${profile.id}: requiredPhases must be a non-empty array`);
    }
    const required = new Set();
    for (const phase of phases) {
      if (typeof phase !== 'string' || !PHASE_NAME_RE.test(phase)) {
        fail('policy-phase-name', `profile ${profile.id}: ${String(phase)} is not a phase name`);
      }
      if (required.has(phase)) fail('policy-phase-duplicate', `profile ${profile.id}: phase ${phase} is required twice`);
      required.add(phase);
    }
    const verdicts = profile.allowedFileVerdicts;
    if (!Array.isArray(verdicts) || verdicts.length === 0) {
      fail('policy-verdicts', `profile ${profile.id}: allowedFileVerdicts must be a non-empty array`);
    }
    const permitted = new Set();
    for (const verdict of verdicts) {
      if (!PERMITTED_FILE_VERDICTS.includes(verdict)) {
        fail('policy-verdict-unpermitted', `profile ${profile.id}: ${String(verdict)} can never be certified`);
      }
      if (permitted.has(verdict)) fail('policy-verdict-duplicate', `profile ${profile.id}: ${verdict} is allowed twice`);
      permitted.add(verdict);
    }
  }
  return policy;
}

// Binds the ENTIRE canonical policy: adding, removing or changing any profile, phase or permitted
// verdict moves the digest. This is what a candidate records and what a certificate re-states.
function policyDigest(policy) {
  return canonicalDigest(validatePolicy(policy));
}

// Binds the TOOLCHAIN only — the machine/toolchain identity of each profile (`platform`, `arch`,
// `nodeVersion`). Profiles are sorted by id, so a reordered (but identical) profile list has one
// digest. `requiredPhases`, `allowedFileVerdicts` AND the three gate source hashes are deliberately
// absent: the hashes are bound by policyDigest, not here, so a toolchain digest never claims to have
// pinned the gate bytes the run executed.
function toolchainDigest(policy) {
  const validated = validatePolicy(policy);
  const toolchain = [...validated.profiles]
    .sort(byIdOrder)
    .map((profile) => ({ id: profile.id, platform: profile.platform, arch: profile.arch, nodeVersion: profile.nodeVersion }));
  return canonicalDigest(toolchain);
}

// --- candidate (immutable integration snapshot) --------------------------------------------------

// Pure and total, and it never transitions `state`: freezing a candidate is the controller's write,
// not this reader's. Returns the SAME object; nothing here (or in buildCertificate) mutates a record.
function validateCandidate(candidate) {
  exactKeys(candidate, CANDIDATE_KEYS, 'candidate-shape', 'a candidate record');
  if (candidate.contract !== CONTRACT) fail('candidate-contract', `candidate contract must be ${CONTRACT}`);
  if (!isSafeId(candidate.id)) fail('candidate-id', 'a candidate id must be a safe non-empty id');
  if (!Number.isSafeInteger(candidate.generation) || candidate.generation <= 0) {
    fail('candidate-generation', 'generation must be a positive safe integer');
  }
  if (!isOid(candidate.oid)) fail('candidate-oid', 'oid must be a non-zero 40- or 64-character lowercase hex id');
  if (!isOid(candidate.tree)) fail('candidate-tree', 'tree must be a non-zero 40- or 64-character lowercase hex id');
  if (candidate.tree.length !== candidate.oid.length) fail('candidate-width', 'oid and tree must be the same object format');
  if (candidate.baseCertifiedOid !== null) {
    if (!isOid(candidate.baseCertifiedOid)) fail('candidate-base', 'baseCertifiedOid must be null or a non-zero Git OID');
    if (candidate.baseCertifiedOid.length !== candidate.oid.length) {
      fail('candidate-width', 'baseCertifiedOid must be the same object format as oid');
    }
  }
  for (const key of ['policyDigest', 'toolchainDigest', 'planDigest']) {
    if (!isHash(candidate[key])) fail('candidate-digest', `${key} must be a lowercase sha256`);
  }
  idList(candidate.requiredProfiles, 'candidate-required-profiles', 'requiredProfiles');
  idList(candidate.runIds, 'candidate-run-ids', 'runIds');
  // Debt-free is a valid qualification: an empty list is the ordinary case and every id supplied is
  // still required to be safe and unique.
  idList(candidate.debtBatchIds, 'candidate-debt-batches', 'debtBatchIds', true);
  if (!isSafeId(candidate.engineRevision)) fail('candidate-engine-revision', 'engineRevision must be a safe non-empty id');
  if (!Array.isArray(candidate.jobPins) || candidate.jobPins.length === 0) {
    fail('candidate-job-pins', 'jobPins must be a non-empty array');
  }
  const pinned = new Set();
  for (const pin of candidate.jobPins) {
    exactKeys(pin, PIN_KEYS, 'candidate-job-pin-shape', 'a job pin');
    if (!isSafeId(pin.jobId)) fail('candidate-job-pin-id', 'a pinned jobId must be a safe non-empty id');
    if (pinned.has(pin.jobId)) fail('candidate-job-pin-duplicate', `job ${pin.jobId} is pinned twice`);
    pinned.add(pin.jobId);
    if (!isOid(pin.tip)) fail('candidate-job-pin-tip', `job ${pin.jobId}: tip is not a non-zero Git OID`);
    if (pin.tip.length !== candidate.oid.length) {
      fail('candidate-job-pin-width', `job ${pin.jobId}: tip and oid must be the same object format`);
    }
  }
  if (!CANDIDATE_STATES.includes(candidate.state)) {
    fail('candidate-state', `state must be one of ${CANDIDATE_STATES.join('|')}`);
  }
  return candidate;
}

// --- receipt facts -------------------------------------------------------------------------------

// The record's digest is over everything EXCEPT the digest field itself — the same rule the gate's
// writer uses, so a re-hashed record cannot be passed off as the receipt it claims to be.
function digestExcludingDigest(record) {
  const rest = {};
  for (const key of Object.keys(record)) {
    if (key !== 'digest') rest[key] = record[key];
  }
  return canonicalDigest(rest);
}

// Synchronous by contract: a hook's `prepared` phase cannot wait for a promise, so a reader that
// answers with one is refused rather than awaited. A reader's own typed refusal propagates unchanged;
// anything else is re-typed here (never swallowed, never turned into a truthy placeholder).
function readRecord(readFinalReceipt, proof) {
  let record;
  try {
    record = readFinalReceipt(proof.path, proof.receiptDigest);
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.length > 0) throw error;
    fail('receipt-unreadable', `reading the final record for ${proof.path} failed`, error);
  }
  if (record !== null && typeof record === 'object' && typeof record.then === 'function') {
    fail('receipt-async', `the trusted reader must answer synchronously for ${proof.path}`);
  }
  if (!isRecord(record)) fail('receipt-missing', `no durable final record was returned for ${proof.path}`);
  return record;
}

// The certificate-essential facts, checked HERE and not delegated: a permissive reader (a test double,
// or a reader that validated a different revision) can never widen what a receipt proves.
function assertReceiptFacts(record, proof, profile, candidate) {
  const where = `receipt ${proof.id}`;
  if (record.contract !== CONTRACT) fail('receipt-contract', `${where}: contract is not ${CONTRACT}`);
  if (record.kind !== KIND) fail('receipt-kind', `${where}: kind is not ${KIND}`);
  if (record.mode !== MODE) fail('receipt-mode', `${where}: mode is not ${MODE}`);
  if (record.verdict !== 'PASS') fail('receipt-verdict', `${where}: verdict is ${String(record.verdict)}, not PASS`);
  if (!isHash(record.digest) || record.digest !== proof.receiptDigest) {
    fail('receipt-digest', `${where}: the record digest is not the digest the proof named`);
  }
  if (digestExcludingDigest(record) !== record.digest) {
    fail('receipt-digest-tampered', `${where}: the record digest does not match its own canonical bytes`);
  }
  if (!isSafeId(record.runId) || !candidate.runIds.includes(record.runId)) {
    fail('receipt-run-id', `${where}: runId is not one of the runs this candidate recorded`);
  }
  if (record.oid !== candidate.oid) fail('receipt-oid', `${where}: the receipt is for another commit`);
  if (record.tree !== candidate.tree) fail('receipt-tree', `${where}: the receipt is for another tree`);
  if (record.planDigest !== candidate.planDigest) fail('receipt-plan-digest', `${where}: the receipt is for another plan`);
  // The producer fields ARE the profile: a receipt relabeled to another profile's id cannot pass this,
  // which is why one receipt can never certify more profiles than it really ran for.
  if (!isRecord(record.producer)) fail('receipt-producer', `${where}: producer must be an object`);
  for (const key of PRODUCER_KEYS) {
    if (record.producer[key] !== profile[key]) {
      fail('receipt-producer-mismatch', `${where}: producer.${key} is not profile ${profile.id}'s ${key}`);
    }
  }
  if (!Array.isArray(record.phases) || record.phases.length === 0) {
    fail('receipt-phases', `${where}: a run that recorded no phase proves nothing`);
  }
  const names = new Set();
  for (const phase of record.phases) {
    const name = isRecord(phase) ? phase.name : undefined;
    if (typeof name !== 'string' || !PHASE_NAME_RE.test(name)) fail('receipt-phase-name', `${where}: invalid phase name ${String(name)}`);
    // The current baseline allows no repeated phase: a repeated phase name needs an explicit policy
    // statement, which this contract version does not have.
    if (names.has(name)) fail('receipt-phase-duplicate', `${where}: phase ${name} appears twice`);
    names.add(name);
    if (phase.status !== 0) fail('receipt-phase-status', `${where}: phase ${name} did not finish cleanly`);
    if (!Array.isArray(phase.occurrences) || phase.occurrences.length === 0) {
      fail('receipt-occurrences', `${where}: phase ${name} recorded no occurrence`);
    }
    for (const occurrence of phase.occurrences) {
      if (!isRecord(occurrence) || occurrence.verdict !== 'PASS') {
        fail('receipt-occurrence-verdict', `${where}: phase ${name} recorded a non-PASS occurrence`);
      }
      // An overridden command is legal EVIDENCE (fixtures, repair lanes) but never certifiable: the
      // bytes that ran were not the bytes the gate resolved, so no occurrence may say otherwise.
      if (occurrence.overridden !== false) {
        fail('receipt-occurrence-override', `${where}: phase ${name} was produced by an overridden command`);
      }
      for (const key of ['resolvedCommandSha256', 'defaultCommandSha256', 'executedCommandSha256']) {
        if (!isHash(occurrence[key])) fail('receipt-occurrence-hash', `${where}: phase ${name}: ${key} is not a sha256`);
      }
      if (occurrence.resolvedCommandSha256 !== occurrence.defaultCommandSha256
        || occurrence.resolvedCommandSha256 !== occurrence.executedCommandSha256) {
        fail('receipt-occurrence-drift', `${where}: phase ${name}: the command that ran was not the command resolved`);
      }
    }
  }
  for (const required of profile.requiredPhases) {
    if (!names.has(required)) fail('receipt-required-phase', `${where}: required phase ${required} did not run`);
  }
  assertCoverage(record.coverage, where, profile);
  return record;
}

// Coverage is obligation identity, so every count has to be KNOWN: an unknown count (null) is a
// refusal here rather than a silent 0, and the accounting walk has to agree with the counts it came
// from. cacheDecisions travels along for diagnosis but is never an authority.
function assertCoverage(coverage, where, profile) {
  if (!isRecord(coverage)) fail('receipt-coverage', `${where}: coverage must be an object`);
  const required = coverage.requiredFiles;
  const covered = coverage.coveredFiles;
  const missing = coverage.missingFiles;
  for (const [key, value] of [['requiredFiles', required], ['coveredFiles', covered], ['missingFiles', missing]]) {
    if (!isCount(value)) fail('receipt-coverage-count', `${where}: coverage.${key} must be a known non-negative count`);
  }
  // An empty obligation inventory proves nothing, however many phases the run recorded and however
  // many files it happened to cover: `requiredFiles([])` is not full-baseline coverage, so
  // a run that required no file can never certify one.
  if (required === 0) fail('receipt-coverage-empty', `${where}: an empty obligation inventory proves nothing`);
  if (missing !== 0) fail('receipt-coverage-missing', `${where}: a certification run cannot leave ${missing} file(s) uncovered`);
  if (covered < required) fail('receipt-coverage-covered', `${where}: ${covered} covered file(s) is fewer than the ${required} required`);
  const accounting = coverage.accounting;
  if (!isRecord(accounting)) fail('receipt-accounting', `${where}: coverage.accounting must be an object`);
  if (accounting.contract !== 2) fail('receipt-accounting-contract', `${where}: accounting contract is not 2`);
  if (accounting.unit !== 'logical-file') fail('receipt-accounting-unit', `${where}: accounting unit is not logical-file`);
  if (accounting.evidence !== 'validated') fail('receipt-accounting-evidence', `${where}: accounting evidence is not validated`);
  if (accounting.required !== required || accounting.covered !== covered || accounting.missing !== missing) {
    fail('receipt-accounting-counts', `${where}: the accounting walk does not agree with the coverage counts`);
  }
  const byVerdict = accounting.byVerdict;
  if (!isRecord(byVerdict)) fail('receipt-by-verdict', `${where}: accounting.byVerdict must be an object`);
  const keys = Object.keys(byVerdict).sort();
  if (keys.length !== SORTED_FILE_VERDICTS.length || keys.some((key, index) => key !== SORTED_FILE_VERDICTS[index])) {
    fail('receipt-by-verdict-keys', `${where}: accounting.byVerdict must carry exactly the ${SORTED_FILE_VERDICTS.length} known verdicts`);
  }
  let total = 0;
  for (const verdict of FILE_VERDICTS) {
    const count = byVerdict[verdict];
    if (!isCount(count)) fail('receipt-by-verdict-count', `${where}: byVerdict.${verdict} must be a non-negative count`);
    total += count;
    // No implicit flaky or quarantine policy: a non-zero verdict has to be one the TARGET policy
    // named in advance, and FAIL/CANCELLED/INCONCLUSIVE can never be named at all.
    if (count > 0 && !profile.allowedFileVerdicts.includes(verdict)) {
      fail('receipt-verdict-unpermitted', `${where}: ${count} ${verdict} file(s), which this profile's policy does not permit`);
    }
  }
  if (total !== covered) fail('receipt-by-verdict-total', `${where}: byVerdict counts ${total}, not the ${covered} covered file(s)`);
  const cacheDecisions = accounting.cacheDecisions;
  if (!isRecord(cacheDecisions)) fail('receipt-cache-decisions', `${where}: accounting.cacheDecisions must be an object`);
  for (const [name, count] of Object.entries(cacheDecisions)) {
    if (!isCount(count)) fail('receipt-cache-decisions', `${where}: cacheDecisions.${name} must be a non-negative count`);
  }
}

// --- certificate ---------------------------------------------------------------------------------

// Canonical content excluding the digest field — the ONE definition of "the certificate's bytes".
function certificateDigest(certificate) {
  if (!isRecord(certificate)) fail('certificate-shape', 'a certificate must be an object');
  return digestExcludingDigest(certificate);
}

function assertCertificate(certificate) {
  exactKeys(certificate, CERTIFICATE_KEYS, 'certificate-shape', 'a certificate');
  if (certificate.contract !== CONTRACT) fail('certificate-contract', `certificate contract must be ${CONTRACT}`);
  if (!isSafeId(certificate.candidateId)) fail('certificate-candidate-id', 'candidateId must be a safe non-empty id');
  if (!isOid(certificate.oid)) fail('certificate-oid', 'oid must be a non-zero Git OID');
  if (!isOid(certificate.tree)) fail('certificate-tree', 'tree must be a non-zero Git OID');
  for (const key of ['policyDigest', 'toolchainDigest', 'planDigest']) {
    if (!isHash(certificate[key])) fail('certificate-digest-field', `${key} must be a lowercase sha256`);
  }
  if (!Array.isArray(certificate.profiles) || certificate.profiles.length === 0) {
    fail('certificate-profiles', 'a certificate must carry at least one profile result');
  }
  const ids = new Set();
  for (const row of certificate.profiles) {
    exactKeys(row, CERTIFICATE_ROW_KEYS, 'certificate-row-shape', 'a certificate profile row');
    if (!isSafeId(row.id)) fail('certificate-row-id', 'a certificate profile id must be a safe non-empty id');
    if (ids.has(row.id)) fail('certificate-row-duplicate', `profile ${row.id} appears twice in one certificate`);
    ids.add(row.id);
    if (!isHash(row.receiptDigest)) fail('certificate-row-digest', `profile ${row.id}: receiptDigest must be a lowercase sha256`);
    if (row.verdict !== 'PASS') fail('certificate-row-verdict', `profile ${row.id}: a certificate row can only be PASS`);
  }
  if (!Array.isArray(certificate.missingObligations) || certificate.missingObligations.length !== 0) {
    fail('certificate-missing-obligations', 'a certificate is only issued with no missing obligation');
  }
  if (!Array.isArray(certificate.debtBatchIds)) fail('certificate-debt-batches', 'debtBatchIds must be an array');
  const debtIds = new Set();
  for (const id of certificate.debtBatchIds) {
    if (!isSafeId(id)) fail('certificate-debt-batches', 'debtBatchIds entries must be safe non-empty ids');
    if (debtIds.has(id)) fail('certificate-debt-duplicate', `debt batch ${id} appears twice in one certificate`);
    debtIds.add(id);
  }
  if (!isHash(certificate.digest)) fail('certificate-digest-missing', 'a certificate must carry its own digest');
  if (certificateDigest(certificate) !== certificate.digest) {
    fail('certificate-digest-tampered', 'the certificate digest does not match its own canonical bytes');
  }
  return certificate;
}

// Synchronous and trusted: the caller injects the reader this process is allowed to trust. Everything
// the certificate asserts is re-derived from the receipts here, and nothing is written anywhere.
function buildCertificate(candidate, policy, proofs, deps) {
  const readFinalReceipt = isRecord(deps) ? deps.readFinalReceipt : null;
  if (typeof readFinalReceipt !== 'function') {
    fail('reader-missing', 'buildCertificate needs a trusted synchronous readFinalReceipt reader');
  }
  validatePolicy(policy);
  validateCandidate(candidate);
  // Settlement checks may run while a candidate is queued, running or repairing, and a certified
  // candidate may be revalidated deterministically — but a superseded snapshot can never certify.
  if (candidate.state === 'superseded') fail('candidate-superseded', 'a superseded candidate can never be certified');
  if (candidate.policyDigest !== policyDigest(policy)) fail('candidate-policy-digest', 'the candidate was frozen under another policy');
  if (candidate.toolchainDigest !== toolchainDigest(policy)) fail('candidate-toolchain-digest', 'the candidate was frozen for another toolchain');
  const profileIds = policy.profiles.map((profile) => profile.id);
  // Profile ORDER in requiredProfiles is not a permission: compare as a set, digest canonically.
  if (!sameStringSet(candidate.requiredProfiles, profileIds)) {
    fail('candidate-required-profiles', 'requiredProfiles must name exactly the policy profiles');
  }
  if (!Array.isArray(proofs)) fail('proofs-shape', 'proofs must be an array');
  const profiles = new Map(policy.profiles.map((profile) => [profile.id, profile]));
  const provedIds = new Set();
  const provedDigests = new Set();
  const provedRuns = new Set();
  const rows = [];
  for (const proof of proofs) {
    exactKeys(proof, PROOF_KEYS, 'proof-shape', 'a proof');
    const profile = profiles.get(proof.id);
    if (profile === undefined) fail('proof-profile-unknown', `proof ${String(proof.id)} does not name a policy profile`);
    if (provedIds.has(proof.id)) fail('proof-duplicate', `profile ${proof.id} was proved more than once`);
    provedIds.add(proof.id);
    if (typeof proof.path !== 'string' || !path.isAbsolute(proof.path) || CONTROL_RE.test(proof.path)) {
      fail('proof-path', `proof ${proof.id}: path must be an absolute control-free path`);
    }
    if (!isHash(proof.receiptDigest)) fail('proof-digest', `proof ${proof.id}: receiptDigest must be a lowercase sha256`);
    // One record, one profile: a shared digest (or run) would let a single passing run certify two.
    if (provedDigests.has(proof.receiptDigest)) {
      fail('proof-digest-duplicate', `two profiles cannot share the receipt ${proof.receiptDigest}`);
    }
    provedDigests.add(proof.receiptDigest);
    const record = assertReceiptFacts(readRecord(readFinalReceipt, proof), proof, profile, candidate);
    if (provedRuns.has(record.runId)) fail('proof-run-duplicate', `run ${record.runId} cannot certify two profiles`);
    provedRuns.add(record.runId);
    rows.push({ id: proof.id, receiptDigest: proof.receiptDigest, verdict: 'PASS' });
  }
  if (provedIds.size !== profileIds.length) {
    fail('proof-missing-profile', `every policy profile needs exactly one proof; ${profileIds.length - provedIds.size} missing`);
  }
  rows.sort(byIdOrder);
  const certificate = {
    contract: CONTRACT,
    candidateId: candidate.id,
    oid: candidate.oid,
    tree: candidate.tree,
    policyDigest: candidate.policyDigest,
    toolchainDigest: candidate.toolchainDigest,
    planDigest: candidate.planDigest,
    profiles: rows,
    missingObligations: [],
    debtBatchIds: [...candidate.debtBatchIds],
    digest: '',
  };
  certificate.digest = certificateDigest(certificate);
  return certificate;
}

// TRUE only for exact canonical equality with the certificate this evidence rebuilds, and FALSE for a
// well-formed certificate that does not match. Malformed certificate/candidate/policy/proofs/reader
// input throws a typed CertificationError instead. Rebuilding (rather than trusting the certificate's
// own fields) is the point: a certificate cannot vote for its own validity.
function verifyCertificate(certificate, candidate, policy, proofs, deps) {
  assertCertificate(certificate);
  const expected = buildCertificate(candidate, policy, proofs, deps);
  return canonicalJson(expected) === canonicalJson(certificate);
}

module.exports = {
  CertificationError,
  validatePolicy,
  policyDigest,
  toolchainDigest,
  validateCandidate,
  buildCertificate,
  verifyCertificate,
  certificateDigest,
};
