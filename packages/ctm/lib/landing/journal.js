'use strict';
// Durable integration journal.
//
// The journal is the artifact that decides replay after an interrupted integration: a git ref alone
// cannot tell "the move never started" from "the move committed and the acknowledgement was lost".
// One immutable record per file under `<root>/journal/<sequence>.json`, zero-padded to
// SEQUENCE_WIDTH digits, `<root>` being a landing root (`state.landingDir(cwd)`), so the journal
// lives beside `publication-control/` and shares the root `.mutex` with the rest of the landing
// state. Every record stores the SHA-256 of its canonical predecessor (`previousDigest`) and its own
// canonical digest over `{contract, sequence, previousDigest, kind, intentId, event}`, so an edit, a
// reorder, a tampered digest and a DELETED INTERIOR record are all detectable at read time. A hash
// chain cannot detect the loss of its own TAIL — deleting the last valid record leaves a shorter
// chain that still verifies — so tail loss is explicitly NOT this module's guarantee: comparing the
// tail against a projection/checkpoint the controller recorded elsewhere is what makes it visible,
// and until such a checkpoint exists "the tail is all there is" is the honest reading.
//
// There is no shared mutable "latest" pointer: the tail is discovered by scanning the directory, so
// a stale process cannot append past a record it never saw.
//
// TRUSTED ROOT: `root` is the landing root the caller owns (`state.landingDir(cwd)`). This module
// lstats the journal directory and every record file it touches (a symlinked directory or record is
// refused), but it does NOT — and cannot — prove that an ancestor of `root` is not itself a symlink.
// These checks are about corruption and concurrent writers, never about the provenance of `root`: a
// caller that hands this module an attacker-controlled root has already lost.
//
// API (every `root` is a landing root; `options` is `{fsImpl}` for fault injection):
//
//   appendIntent(root, event, options?) -> record
//     `event` is EXACTLY {intentId, installationId, engineRevision, generation, revision, ref,
//     oldOid, newOid, jobPins, debtBatchIds}; appendIntent moves `intentId` into the record
//     envelope, so the stored record is
//       {contract:1, sequence, previousDigest, digest, kind:'intent', intentId,
//        event:{installationId, engineRevision, generation, revision, ref, oldOid, newOid,
//               jobPins, debtBatchIds}}
//     with jobPins = [{jobId, tip}]. Same intentId + same canonical event is an idempotent replay
//     (the ORIGINAL record is returned, no new file) — and the replay re-establishes that record's
//     file and directory durability before returning it, so a record whose earlier write failed
//     after its rename is never silently handed back as usable. The same intentId with different
//     content is refused `journal_intent_conflict`.
//
//   appendOutcome(root, intentId, event, options?) -> record
//     `event` is EXACTLY {status, actualOid}, status one of committed|retry|external_move. The
//     outcome inherits the intent's identity (`intentId` in its own envelope) and cannot exist
//     before it.
//
//   readJournal(root, options?) -> {records, latestDigest, nextSequence}
//   readIntent(root, intentId, options?) -> {intent, outcomes, latestOutcome} | null
//   recoverIntent(root, intentId, actualOid, options?) ->
//     {intentId, disposition, actualOid, outcome, replayed, pinned, intent}
//     `disposition` is committed|retry|external_move, decided ONLY by comparing the caller's observed
//     actualOid with the recorded intent (new -> committed, old -> retry, neither -> external_move).
//     This module never runs git, never moves or resets a ref, and never invents a completion.
//
//   appendIntentLocked / appendOutcomeLocked / recoverIntentLocked
//     the same operations with the caller ALREADY holding `state.withMutex(root, ...)`; they never
//     acquire the mutex themselves, so a future composed transaction (journal + progress under one
//     root mutex) can call them without a nested acquire. The public functions acquire it.
//
// Runtime: this module is the landing CLI/runner's synchronous durable store, exactly like
// publication-store — its fs calls run in the `land` process (or a worker the controller owns),
// never on the CTM request path, and it never holds the root mutex across anything but these fs
// calls.
//
// Durability: every record file is committed through publication-store.writeDurableJson (exclusive
// 0600 temp, file fsync, rename, directory fsync) and the journal directory is created, and its
// parent fsynced, before the first record. A write failure is NOT presumed to be a rollback, and it
// is NOT promoted to a commit either: the failure is re-read, and the thrown error carries
// `.writeVisible` (whether the re-read can SEE the record — visibility, never durability) and
// `.record` (the re-read record, or null), while `.durability` stays `'unknown'`. Only a call whose
// own file AND directory fsyncs both succeeded may claim durability.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const state = require('./state');
const { writeDurableJson, syncDirectory } = require('./publication-store');

const CONTRACT = 1;
const JOURNAL_DIRNAME = 'journal';
// Zero-padded so a directory listing sorts in append order; the width is part of the on-disk
// contract (see isRecordName) and never changes without a new contract.
const SEQUENCE_WIDTH = 8;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID = /^0+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// git-check-ref-format's forbidden characters; the structural rules are applied per component by
// isBranchRef below.
const REF_FORBIDDEN = /[\u0000-\u0020\u007f~^:?*\[\\]/;
const BRANCH_PREFIX = 'refs/heads/';
const MAX_ID_LENGTH = 200;
// Structural sanity bounds, NOT policy: the debt-batch cap (2) is the controller's, and
// an oversized record must still be readable after a recovery.
const MAX_PINS = 512;
const MAX_DEBT_IDS = 64;

const RECORD_KEYS = ['contract', 'sequence', 'previousDigest', 'digest', 'kind', 'intentId', 'event'];
const INTENT_EVENT_KEYS = ['installationId', 'engineRevision', 'generation', 'revision', 'ref', 'oldOid',
  'newOid', 'jobPins', 'debtBatchIds'];
const INTENT_INPUT_KEYS = ['intentId'].concat(INTENT_EVENT_KEYS);
const OUTCOME_EVENT_KEYS = ['status', 'actualOid'];
const PIN_KEYS = ['jobId', 'tip'];
const KINDS = ['intent', 'outcome'];
const STATUSES = ['committed', 'retry', 'external_move'];
// Only the temp names writeDurableJson itself generates for a record file in this directory are
// ignored while listing: `.` + `<record name>` + `.` + 12 hex + `.tmp`.
const RECORD_NAME_PATTERN = new RegExp(`^[0-9]{${SEQUENCE_WIDTH}}\\.json$`);
const OWNED_TEMP_PATTERN = new RegExp(`^\\.[0-9]{${SEQUENCE_WIDTH}}\\.json\\.[0-9a-f]{12}\\.tmp$`);

class JournalError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'JournalError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function journalError(code, message, cause) {
  return new JournalError(code, message, cause);
}

// --- canonical form and digests ----------------------------------------------------------------

// Canonical JSON: object keys sorted recursively, so two structurally equal values always produce
// one byte sequence (and therefore one digest) whatever order their keys were built in.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function digest(value) {
  return crypto.createHash('sha256').update(canonical(value), 'utf8').digest('hex');
}

// The digest of a record is taken over every other envelope key (never over itself).
function recordDigest(record) {
  const body = {};
  for (const key of RECORD_KEYS) {
    if (key !== 'digest') body[key] = record[key];
  }
  return digest(body);
}

function copyJson(value) {
  return JSON.parse(JSON.stringify(value));
}

// --- small validators --------------------------------------------------------------------------

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// A safe portable id: non-empty, bounded, printable, and never a path fragment (no separator, no
// `..`), so an id can be used in a file name, a ref or a log line without escaping.
function isSafeId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) return false;
  if (CONTROL_CHARS.test(value)) return false;
  return !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

function isOid(value) {
  return typeof value === 'string' && OID_PATTERN.test(value) && !ZERO_OID.test(value);
}

// A branch ref this journal is willing to record: fully qualified under refs/heads/ and safe per
// git-check-ref-format, so it can never be read as a revspec operator, a path or an option.
function isBranchRef(value) {
  if (typeof value !== 'string' || !value.startsWith(BRANCH_PREFIX)) return false;
  const name = value.slice(BRANCH_PREFIX.length);
  if (name === '' || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name === '@') return false;
  if (name.includes('//') || name.includes('..') || name.includes('@{')) return false;
  if (REF_FORBIDDEN.test(name)) return false;
  return name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

function lstatOrNull(fsImpl, target) {
  try {
    return fsImpl.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw journalError('journal_unreadable', `cannot stat ${target}: ${error.message}`, error);
  }
}

function padSequence(sequence) {
  return String(sequence).padStart(SEQUENCE_WIDTH, '0');
}

function journalDir(root) {
  return path.join(root, JOURNAL_DIRNAME);
}

function recordPath(root, sequence) {
  return path.join(journalDir(root), `${padSequence(sequence)}.json`);
}

function isRecordName(name) {
  return RECORD_NAME_PATTERN.test(name);
}

function isOwnedTempName(name) {
  return OWNED_TEMP_PATTERN.test(name);
}

// --- event schemas -----------------------------------------------------------------------------

function validatePins(pins, width, fail) {
  if (!Array.isArray(pins) || pins.length > MAX_PINS) fail(`jobPins must be an array of at most ${MAX_PINS} pins`);
  const seen = new Set();
  for (const pin of pins) {
    if (!hasExactKeys(pin, PIN_KEYS)) fail('each job pin is exactly {jobId, tip}');
    if (!isSafeId(pin.jobId)) fail('a job pin jobId must be a safe non-empty id');
    if (!isOid(pin.tip) || pin.tip.length !== width) {
      fail('a job pin tip must be a non-zero Git OID of the intent object width');
    }
    if (seen.has(pin.jobId)) fail('job pins must carry distinct jobIds');
    seen.add(pin.jobId);
  }
}

function validateDebt(debtBatchIds, fail) {
  if (!Array.isArray(debtBatchIds) || debtBatchIds.length > MAX_DEBT_IDS) {
    fail(`debtBatchIds must be an array of at most ${MAX_DEBT_IDS} ids`);
  }
  const seen = new Set();
  for (const id of debtBatchIds) {
    if (!isSafeId(id)) fail('a debt batch id must be a safe non-empty id');
    if (seen.has(id)) fail('debtBatchIds must be distinct');
    seen.add(id);
  }
}

// The validation messages are the contract; `fail` decides the code, so the SAME schema validates a
// fresh caller event (`journal_invalid`) and a record read back from disk (`journal_corrupt`).
function validateIntentEvent(event, fail) {
  if (!hasExactKeys(event, INTENT_EVENT_KEYS)) {
    fail(`an intent event is exactly {${INTENT_EVENT_KEYS.join(', ')}}`);
  }
  if (!isSafeId(event.installationId)) fail('installationId must be a safe non-empty id');
  if (!isSafeId(event.engineRevision)) fail('engineRevision must be a safe non-empty id');
  if (!isPositiveSafeInteger(event.generation)) fail('generation must be a positive safe integer');
  if (!isPositiveSafeInteger(event.revision)) fail('revision must be a positive safe integer');
  if (!isBranchRef(event.ref)) fail('ref must be a safe fully-qualified refs/heads/ ref');
  if (!isOid(event.oldOid) || !isOid(event.newOid)) fail('oldOid and newOid must be non-zero Git OIDs');
  if (event.oldOid.length !== event.newOid.length) fail('oldOid and newOid must have the same width');
  validatePins(event.jobPins, event.oldOid.length, fail);
  validateDebt(event.debtBatchIds, fail);
  return event;
}

function validateOutcomeEvent(event, fail) {
  if (!hasExactKeys(event, OUTCOME_EVENT_KEYS)) fail(`an outcome event is exactly {${OUTCOME_EVENT_KEYS.join(', ')}}`);
  if (!STATUSES.includes(event.status)) fail(`status must be one of ${STATUSES.join('|')}`);
  if (!isOid(event.actualOid)) fail('actualOid must be a non-zero Git OID');
  return event;
}

// `appendIntent` takes intentId ON TOP of the event fields and moves it into the envelope.
function splitIntentInput(input, fail) {
  if (!hasExactKeys(input, INTENT_INPUT_KEYS)) {
    fail(`appendIntent takes exactly {${INTENT_INPUT_KEYS.join(', ')}}`);
  }
  if (!isSafeId(input.intentId)) fail('intentId must be a safe non-empty id');
  const event = {};
  for (const key of INTENT_EVENT_KEYS) event[key] = input[key];
  validateIntentEvent(event, fail);
  return { intentId: input.intentId, event };
}

// --- record validation -------------------------------------------------------------------------

function validateRecord(record, expectedSequence, expectedPreviousDigest, where, fail) {
  if (!hasExactKeys(record, RECORD_KEYS)) {
    fail(`${where}: a record is exactly {${RECORD_KEYS.join(', ')}}`);
  }
  if (record.contract !== CONTRACT) fail(`${where}: unsupported contract`);
  if (record.sequence !== expectedSequence) fail(`${where}: expected sequence ${expectedSequence}, found ${record.sequence}`);
  if (record.previousDigest !== expectedPreviousDigest) fail(`${where}: broken hash chain`);
  if (!isSafeId(record.intentId)) fail(`${where}: intentId must be a safe non-empty id`);
  if (!KINDS.includes(record.kind)) fail(`${where}: unknown record kind`);
  if (typeof record.digest !== 'string' || !DIGEST_PATTERN.test(record.digest)) fail(`${where}: malformed digest`);
  if (record.digest !== recordDigest(record)) fail(`${where}: record digest does not match its contents`);
  if (record.kind === 'intent') validateIntentEvent(record.event, fail);
  else validateOutcomeEvent(record.event, fail);
  return record;
}

// The relation between an outcome and the intent it belongs to: a status is only ever an observation
// of the ref the intent named, and `external_move` must not be readable as either intent OID.
function assertOutcomeMatchesIntent(intentEvent, event, fail) {
  if (event.actualOid.length !== intentEvent.newOid.length) fail('an outcome OID must match the intent object width');
  if (event.status === 'committed' && event.actualOid !== intentEvent.newOid) {
    fail('a committed outcome must observe the intent newOid');
  }
  if (event.status === 'retry' && event.actualOid !== intentEvent.oldOid) {
    fail('a retry outcome must observe the intent oldOid');
  }
  if (event.status === 'external_move' && (event.actualOid === intentEvent.oldOid || event.actualOid === intentEvent.newOid)) {
    fail('an external_move outcome must observe neither intent OID');
  }
}

// How a new outcome relates to the LATEST outcome recorded for its intent — never to an arbitrary
// earlier one. Order matters:
//   * an outcome identical to the latest is an idempotent replay of the SAME observation;
//   * a terminal `committed` latest admits nothing else — a later observation of an older ref is a
//     reversal (or a rewind), which the caller must see, not a replay of some historical record;
//   * otherwise every newly OBSERVED transition is allowed, because the ref may genuinely move
//     again (`retry -> external_move`, `external_move -> retry`, `external_move A -> external_move
//     B`); only `committed` is terminal.
function outcomeDisposition(latest, event) {
  if (latest === null) return 'append';
  if (latest.event.status === event.status && latest.event.actualOid === event.actualOid) return 'replay';
  if (latest.event.status === 'committed') return 'terminal';
  return 'append';
}

// Cross-record semantics, applied to every read: an outcome cannot appear before its intent, cannot
// repeat an identity, and cannot follow a terminal committed record.
function validateJournalSemantics(records, fail) {
  const intents = new Map();
  for (const record of records) {
    if (record.kind === 'intent') {
      if (intents.has(record.intentId)) fail(`${record.intentId}: intentId is used by two intents`);
      intents.set(record.intentId, { intent: record, latest: null });
      continue;
    }
    const bucket = intents.get(record.intentId);
    if (!bucket) fail(`${record.intentId}: an outcome cannot appear before its intent`);
    assertOutcomeMatchesIntent(bucket.intent.event, record.event, fail);
    const disposition = outcomeDisposition(bucket.latest, record.event);
    if (disposition === 'replay') fail(`${record.intentId}: the same outcome is recorded twice in a row`);
    if (disposition === 'terminal') fail(`${record.intentId}: no outcome may follow a committed one`);
    bucket.latest = record;
  }
}

// --- reading -----------------------------------------------------------------------------------

function readRecordFile(file, expectedSequence, expectedPreviousDigest, fsImpl) {
  const stat = lstatOrNull(fsImpl, file);
  if (stat === null) throw journalError('journal_corrupt', `${file} is missing`);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw journalError('journal_corrupt', `${file} is not a regular file`);
  }
  let raw;
  try {
    raw = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    throw journalError('journal_unreadable', `cannot read ${file}: ${error.message}`, error);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw journalError('journal_corrupt', `${file} is not valid JSON`, error);
  }
  const fail = (message) => { throw journalError('journal_corrupt', message); };
  return validateRecord(parsed, expectedSequence, expectedPreviousDigest, file, fail);
}

// Did THIS call's record really land? Asked by byte-comparison of the canonical record, so the
// re-read needs no chain position and stays valid for a failure thrown after the rename.
function tryReadRecord(root, record, fsImpl) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(recordPath(root, record.sequence), 'utf8'));
    return canonical(parsed) === canonical(record) ? parsed : null;
  } catch (error) {
    /* expected: the re-read classifies a failed durable write; a record that is not readable is not
       committed, and the caller still sees the original write failure */
    return null;
  }
}

// Sequence numbers found in the directory, ascending. Only writeDurableJson's own temp names are
// skipped; any other entry (a stray name, a `.bak`, a subdirectory, a symlink) is refused rather
// than silently ignored, because "one record per sequence" is what makes the chain verifiable.
function listSequences(dir, fsImpl) {
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch (error) {
    throw journalError('journal_unreadable', `cannot read ${dir}: ${error.message}`, error);
  }
  const sequences = [];
  for (const name of names.slice().sort()) {
    if (isOwnedTempName(name)) continue;
    if (!isRecordName(name)) throw journalError('journal_unexpected_entry', `${path.join(dir, name)} is not a journal record`);
    sequences.push(Number(name.slice(0, SEQUENCE_WIDTH)));
  }
  return sequences.sort((left, right) => left - right);
}

// Absent journal directory => an empty, never-enrolled journal (a read never creates it). An
// EXISTING directory is never silently empty OF DAMAGE: an entry that is not one of this writer's
// record files, a gap in the sequence, and any record whose chain or digest does not verify are all
// refused. A directory that is genuinely empty (the mkdir happened, then a crash before the first
// record) reads as an empty journal — nothing about it is unknown, and refusing it would wedge
// recovery for a state the caller can see through.
function readJournal(root, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const dir = journalDir(root);
  const dirStat = lstatOrNull(fsImpl, dir);
  if (dirStat === null) return { records: [], latestDigest: null, nextSequence: 1 };
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw journalError('journal_unreadable', `${dir} is not a real directory`);
  }
  const sequences = listSequences(dir, fsImpl);
  const records = [];
  let previousDigest = null;
  for (let index = 0; index < sequences.length; index += 1) {
    const expected = index + 1;
    if (sequences[index] !== expected) throw journalError('journal_corrupt', `expected sequence ${expected}, found ${sequences[index]}`);
    const record = readRecordFile(recordPath(root, expected), expected, previousDigest, fsImpl);
    records.push(record);
    previousDigest = record.digest;
  }
  validateJournalSemantics(records, (message) => { throw journalError('journal_corrupt', message); });
  return { records, latestDigest: previousDigest, nextSequence: records.length + 1 };
}

function selectIntent(journal, intentId) {
  const intent = journal.records.find((record) => record.kind === 'intent' && record.intentId === intentId) || null;
  if (intent === null) return null;
  const outcomes = journal.records.filter((record) => record.kind === 'outcome' && record.intentId === intentId);
  return { intent, outcomes, latestOutcome: outcomes.length ? outcomes[outcomes.length - 1] : null };
}

function readIntent(root, intentId, options = {}) {
  const fsImpl = options.fsImpl || fs;
  if (!isSafeId(intentId)) throw journalError('journal_invalid', 'intentId must be a safe non-empty id');
  const found = selectIntent(readJournal(root, { fsImpl }), intentId);
  if (found === null) return null;
  return { intent: copyJson(found.intent), outcomes: copyJson(found.outcomes), latestOutcome: copyJson(found.latestOutcome) };
}

// --- appending ---------------------------------------------------------------------------------

function ensureJournalDir(root, fsImpl) {
  const dir = journalDir(root);
  const stat = lstatOrNull(fsImpl, dir);
  if (stat !== null) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw journalError('journal_unreadable', `${dir} is not a real directory`);
    return;
  }
  // The directory is the enrollment sentinel: from here on a missing record inside it is damage.
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncDirectory(root, fsImpl);
}

function buildRecord(sequence, previousDigest, kind, intentId, event) {
  const body = { contract: CONTRACT, sequence, previousDigest, kind, intentId, event: copyJson(event) };
  return {
    contract: body.contract,
    sequence,
    previousDigest,
    digest: digest(body),
    kind,
    intentId,
    event: copyJson(event),
  };
}

// A write failure is classified by re-reading, never assumed to be a rollback and never promoted to
// a commit: the injected failure is rethrown unchanged (identity matters to callers and tests) with
// `.writeVisible` (visibility through the directory, not durability), `.record` and
// `.durability: 'unknown'` set.
function commitRecord(root, record, fsImpl) {
  ensureJournalDir(root, fsImpl);
  const file = recordPath(root, record.sequence);
  if (lstatOrNull(fsImpl, file) !== null) throw journalError('journal_conflict', `${file} already exists`);
  try {
    writeDurableJson(file, record, { fsImpl });
    return record;
  } catch (failure) {
    const landed = tryReadRecord(root, record, fsImpl);
    const visible = landed !== null;
    try {
      // Visibility is not durability: the re-read proves the bytes are reachable through the
      // directory, never that they survived a crash, so `durability` stays 'unknown' here.
      failure.writeVisible = visible;
      failure.record = visible ? landed : null;
      failure.durability = 'unknown';
    } catch (ignored) {
      /* expected: a frozen or sealed failure object cannot accept the classification; the original
         write failure is still thrown unchanged */
    }
    throw failure;
  }
}

// Refsync one already-committed record file, then its directory: the whole of what writeDurableJson
// guarantees, re-established for a record THIS call did not write. A failure propagates — a caller
// that cannot fsync gets a refusal, never a record it may treat as durable.
function refreshRecordDurability(root, record, fsImpl) {
  const file = recordPath(root, record.sequence);
  // Re-read first: the fsync below must bless the bytes that were validated, not whatever the path
  // happens to hold now.
  if (tryReadRecord(root, record, fsImpl) === null) {
    throw journalError('journal_conflict', `${file} no longer holds the record it held a moment ago`);
  }
  const fd = fsImpl.openSync(file, 'r');
  let primary = null;
  try {
    fsImpl.fsyncSync(fd);
  } catch (error) {
    primary = error;
  }
  try {
    fsImpl.closeSync(fd);
  } catch (error) {
    if (primary === null) primary = error;
  }
  if (primary !== null) throw primary;
  syncDirectory(journalDir(root), fsImpl);
  return record;
}

function appendIntentLocked(root, event, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const fail = (message) => { throw journalError('journal_invalid', message); };
  const input = splitIntentInput(event, fail);
  const journal = readJournal(root, { fsImpl });
  const existing = journal.records.find((record) => record.kind === 'intent' && record.intentId === input.intentId);
  if (existing !== undefined) {
    if (canonical(existing.event) !== canonical(input.event)) {
      throw journalError('journal_intent_conflict', `${input.intentId} is already recorded with different content`);
    }
    // A replay must not hand back a record whose write may have failed after its rename: an
    // idempotent retry would otherwise turn a failed write into authorized intent.
    refreshRecordDurability(root, existing, fsImpl);
    return copyJson(existing);
  }
  const record = buildRecord(journal.nextSequence, journal.latestDigest, 'intent', input.intentId, input.event);
  return copyJson(commitRecord(root, record, fsImpl));
}

function appendIntent(root, event, options = {}) {
  return state.withMutex(root, () => appendIntentLocked(root, event, options));
}

function appendOutcomeLocked(root, intentId, event, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const fail = (message) => { throw journalError('journal_invalid', message); };
  if (!isSafeId(intentId)) fail('intentId must be a safe non-empty id');
  validateOutcomeEvent(event, fail);
  const journal = readJournal(root, { fsImpl });
  const found = selectIntent(journal, intentId);
  if (found === null) throw journalError('journal_intent_unknown', `${intentId} has no intent in this journal`);
  assertOutcomeMatchesIntent(found.intent.event, event, fail);
  const disposition = outcomeDisposition(found.latestOutcome, event);
  if (disposition === 'replay') {
    refreshRecordDurability(root, found.latestOutcome, fsImpl);
    return copyJson(found.latestOutcome);
  }
  if (disposition === 'terminal') throw journalError('journal_terminal_conflict', `${intentId} is already committed`);
  const record = buildRecord(journal.nextSequence, journal.latestDigest, 'outcome', intentId, event);
  return copyJson(commitRecord(root, record, fsImpl));
}

function appendOutcome(root, intentId, event, options = {}) {
  return state.withMutex(root, () => appendOutcomeLocked(root, intentId, event, options));
}

// --- recovery ----------------------------------------------------------------------------------

function pinsOf(intent) {
  return copyJson({
    ref: intent.event.ref,
    oldOid: intent.event.oldOid,
    newOid: intent.event.newOid,
    generation: intent.event.generation,
    revision: intent.event.revision,
    installationId: intent.event.installationId,
    engineRevision: intent.event.engineRevision,
    jobPins: intent.event.jobPins,
    debtBatchIds: intent.event.debtBatchIds,
  });
}

// The caller's expected installation/generation are a fence: when supplied and stale, nothing is
// appended and nothing is returned as a verdict.
function assertNotStale(intent, options) {
  if (options.installationId !== undefined && options.installationId !== intent.event.installationId) {
    throw journalError('journal_stale_intent', `${intent.intentId} belongs to installation ${intent.event.installationId}`);
  }
  if (options.generation !== undefined && options.generation !== intent.event.generation) {
    throw journalError('journal_stale_intent', `${intent.intentId} belongs to generation ${intent.event.generation}`);
  }
}

function recoverIntentLocked(root, intentId, actualOid, options = {}) {
  const fsImpl = options.fsImpl || fs;
  if (!isSafeId(intentId)) throw journalError('journal_invalid', 'intentId must be a safe non-empty id');
  if (!isOid(actualOid)) throw journalError('journal_invalid', 'actualOid must be a non-zero Git OID');
  const found = selectIntent(readJournal(root, { fsImpl }), intentId);
  if (found === null) throw journalError('journal_intent_unknown', `${intentId} has no intent in this journal`);
  assertNotStale(found.intent, options);
  const { oldOid, newOid } = found.intent.event;
  // The disposition is a comparison of the OBSERVED ref with the recorded intent, nothing else.
  const disposition = actualOid === newOid ? 'committed' : actualOid === oldOid ? 'retry' : 'external_move';
  // Only the LATEST outcome may be replayed: an identical record further back is a different
  // observation of the same ref, and a terminal outcome is precisely what must not be bypassed.
  const latest = found.latestOutcome;
  const replay = latest !== null && latest.event.status === disposition && latest.event.actualOid === actualOid
    ? latest : null;
  const base = { intentId, disposition, actualOid, replayed: replay !== null, pinned: pinsOf(found.intent), intent: copyJson(found.intent) };
  if (replay !== null) {
    refreshRecordDurability(root, replay, fsImpl);
    return { ...base, outcome: copyJson(replay) };
  }
  const outcome = appendOutcomeLocked(root, intentId, { status: disposition, actualOid }, { fsImpl });
  return { ...base, outcome };
}

function recoverIntent(root, intentId, actualOid, options = {}) {
  return state.withMutex(root, () => recoverIntentLocked(root, intentId, actualOid, options));
}

module.exports = {
  CONTRACT,
  JOURNAL_DIRNAME,
  SEQUENCE_WIDTH,
  RECORD_KEYS,
  INTENT_EVENT_KEYS,
  INTENT_INPUT_KEYS,
  OUTCOME_EVENT_KEYS,
  JournalError,
  canonical,
  digest,
  recordDigest,
  journalDir,
  recordPath,
  appendIntent,
  appendOutcome,
  readJournal,
  readIntent,
  recoverIntent,
  appendIntentLocked,
  appendOutcomeLocked,
  recoverIntentLocked,
};
