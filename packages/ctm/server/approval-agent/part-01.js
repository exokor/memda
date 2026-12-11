// @a4-section server/approval-agent/part-01 -- moved verbatim from ../../approval-agent.js (V lines 57-1080) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
let approvalAiRefinement, approvalEvidenceFingerprint, computeDeliveryBudget, createApprovalAdmissionEvent,
  createApprovalBreaker, createApprovalPolicyRevision, crypto, dbModule, getProvider,
  getProviderInteractionContext, isApprovalReason, isTempRootPrefix, learnedPatternUsable,
  validateProviderInteraction;
srv.$mirrors({
  approvalAiRefinement: (v) => { approvalAiRefinement = v; },
  approvalEvidenceFingerprint: (v) => { approvalEvidenceFingerprint = v; },
  computeDeliveryBudget: (v) => { computeDeliveryBudget = v; },
  createApprovalAdmissionEvent: (v) => { createApprovalAdmissionEvent = v; },
  createApprovalBreaker: (v) => { createApprovalBreaker = v; },
  createApprovalPolicyRevision: (v) => { createApprovalPolicyRevision = v; }, crypto: (v) => { crypto = v; },
  dbModule: (v) => { dbModule = v; }, getProvider: (v) => { getProvider = v; },
  getProviderInteractionContext: (v) => { getProviderInteractionContext = v; },
  isApprovalReason: (v) => { isApprovalReason = v; }, isTempRootPrefix: (v) => { isTempRootPrefix = v; },
  learnedPatternUsable: (v) => { learnedPatternUsable = v; },
  validateProviderInteraction: (v) => { validateProviderInteraction = v; },
});
// @a4-prelude-end

let _approvalAdmissionRecorder = null;
let _approvalRuleAuditRecorder = null;
// Every approval
// auto-answer write goes through server.js's _writeLifecyclePty (never a direct
// session.ptyProcess.write) so it gets an inputSeq, the device-reply firewall, the frozen-
// session queue, and (once the host acks) the same typing-trace/durable-phase truth every
// other write gets. Wired by setLifecyclePtyWriter below; bin/pty-input-path-lint.js
// enforces that no other direct write survives in this file.
let _lifecyclePtyWriter = null;
function setLifecyclePtyWriter(fn) {
  srv.$set('_lifecyclePtyWriter', typeof fn === 'function' ? fn : null);
}

function setApprovalAdmissionRecorder(fn) {
  _approvalAdmissionRecorder = typeof fn === 'function' ? fn : null;
}

function setApprovalRuleAuditRecorder(fn) {
  _approvalRuleAuditRecorder = typeof fn === 'function' ? fn : null;
}

function _recordRuleAudit(sessionId, observation) {
  if (!observation || !_approvalRuleAuditRecorder) return;
  try {
    _approvalRuleAuditRecorder(sessionId, observation);
  } catch (error) {
    console.warn('[approval-agent] rule-audit recorder failed:', error?.message || 'unknown');
  }
}

function _recordAdmission(input) {
  const event = createApprovalAdmissionEvent(input);
  if (!event || !_approvalAdmissionRecorder) return event;
  try { _approvalAdmissionRecorder(event); } catch {}
  return event;
}

// One capability-safe semantic policy entry point for normal, rescue, and
// structured bridge callers. Provider/user JSON cannot mint trusted evidence.
let _approvalPolicy; srv.$step(() => { (_approvalPolicy = createApprovalPolicyRevision({ dbModule })); }, 'const');
const evaluateApprovalBlocklist = async (context, session, options) => (
  (await _approvalPolicy.evaluateWithSnapshot(context, session, options)).block
);
let getApprovalBlocklistPolicyRevision; srv.$step(() => { (getApprovalBlocklistPolicyRevision = _approvalPolicy.current); }, 'const');
let setPermissionPolicySnapshotReader; srv.$step(() => { (setPermissionPolicySnapshotReader = _approvalPolicy.setSnapshotReader); }, 'const');
// Legacy patterns kept for backward compatibility with tests
const PROCEED_PATTERN = /Do you want to (proceed|make this edit to .+|create .+|overwrite .+)\??/;
const BROAD_PROCEED_PATTERN = /Do you want to .+\?/;
const CLAUDE_DURABLE_YES_OPTION_RE = /^\s*(?:[❯›▶▸>]\s*)?2\.\s*Yes,\s*(allow all|allow\b.*\b(?:for|from) this project\b|(?:and\s+)?allow\s+access\s+to\b.*\b(?:and\s+similar\s+commands|for\s+this\s+session)\b|and\s+allow\s+Claude\b.*\bthis\s+session\b|and don't ask again|and always allow)/i;
const CLAUDE_SCOPED_DURABLE_YES_OPTION_RE = /^\s*(?:[❯›▶▸>]\s*)?2\.\s*Yes,\s*(allow\b.*\b(?:for|from) this project\b|(?:and\s+)?allow\s+access\s+to\b.*\b(?:and\s+similar\s+commands|for\s+this\s+session)\b|and\s+allow\s+Claude\b.*\bthis\s+session\b)/i;

// Delay (ms) before sending the auto-approve keystroke. Lower = faster response.
const APPROVE_DELAY_MS = 100;

// Durable-rule Network(host) prompts stop repeating the one-time
// keystroke forever. Flags default ON in source; '0' restores exact current
// behavior for its half (see handleApprovalCheck's durable-answer branch).
let APPROVAL_DURABLE_ANSWER_ENABLED; srv.$step(() => { (APPROVAL_DURABLE_ANSWER_ENABLED = process.env.CTM_APPROVAL_DURABLE_ANSWER !== '0'); }, 'const');
// Codex Bash-command prompts get their own durable-answer flag,
// independent of the Network lane's flag above — see lib/approval-temp-root.js
// and the isDurableCodexCommandLane block below.
let APPROVAL_DURABLE_COMMAND_ENABLED; srv.$step(() => { (APPROVAL_DURABLE_COMMAND_ENABLED = process.env.CTM_APPROVAL_DURABLE_COMMAND !== '0'); }, 'const');
let APPROVAL_REPEAT_ESCALATE_ENABLED; srv.$step(() => { (APPROVAL_REPEAT_ESCALATE_ENABLED = process.env.CTM_APPROVAL_REPEAT_ESCALATE !== '0'); }, 'const');
let APPROVAL_REPEAT_MAX; srv.$step(() => { (APPROVAL_REPEAT_MAX = Math.max(1, Number(process.env.CTM_APPROVAL_REPEAT_MAX) || 3)); }, 'const');
let APPROVAL_REPEAT_WINDOW_MS; srv.$step(() => { (APPROVAL_REPEAT_WINDOW_MS = Math.max(1000, Number(process.env.CTM_APPROVAL_REPEAT_WINDOW_MS) || 600000)); }, 'const');

let _approvalExecutionSettingReader = null;

function setApprovalExecutionSettingReader(fn) {
  _approvalExecutionSettingReader = typeof fn === 'function' ? fn : null;
}

// server.js registers the Pending-escalation surfacing function here
// (mirrors setApprovalAdmissionRecorder/setApprovalExecutionSettingReader —
// approval-agent.js has no direct require on server.js's broadcast/session
// machinery, so this is the DI seam). Receives one aggregate payload per
// repeat-escalation event; returns truthy if a Pending entry was (or already
// is) surfaced. No-op (never escalates, keeps answering) when unregistered.
let _approvalRepeatEscalationHandler = null;

function setApprovalRepeatEscalationHandler(fn) {
  srv.$set('_approvalRepeatEscalationHandler', typeof fn === 'function' ? fn : null);
}

// A
// durable rule that keeps auto-answering forever needs a volume signal, not just
// the repeat-escalation withhold (which only fires inside one time window). This
// reuses the SAME escalate-to-Pending channel wired below — no new notification
// machinery — but fires on lifetime count thresholds instead of a per-window repeat cap, so
// it surfaces even for a rule that never triggers the withhold (one match per session,
// but thousands of sessions/days). Same DI seam shape as setApprovalRepeatEscalationHandler.
let _approvalVolumeNoticeHandler = null;

function setApprovalVolumeNoticeHandler(fn) {
  srv.$set('_approvalVolumeNoticeHandler', typeof fn === 'function' ? fn : null);
}

// Flag default ON in source per project convention (never '0' only in plist/.env).
let APPROVAL_VOLUME_NOTICE_ENABLED; srv.$step(() => { (APPROVAL_VOLUME_NOTICE_ENABLED = process.env.CTM_APPROVAL_VOLUME_NOTICE !== '0'); }, 'const');

// Thresholds: first notice at 50 matches, then every 10x thereafter (500, 5000, 50000, ...)
// — the doc's "50 then every ×10" reading. Crossing is derived purely from
// (oldCount, newCount) so no new storage is needed: the times_matched counter itself is the
// state. For a plain +1 increment (the only way this column is ever written) at most one
// threshold can be crossed per call, since thresholds are spaced >1 apart — so this always
// returns at most one crossed threshold, giving exactly one notice per crossing.
function _volumeNoticeThresholdCrossed(oldCount, newCount) {
  let t = 50;
  while (t <= newCount) {
    if (oldCount < t) return t;
    t *= 10;
  }
  return null;
}

// Reads the existing approval_decisions ledger (see db.js getRepeatApprovalState)
// for how many times this exact (session, fingerprint) pair was auto-approved
// inside the trailing window. Fails safe to "no repeats seen" so a DB hiccup
// degrades to today's behavior (answer 'once') rather than blocking approval.
function getRepeatApprovalState(sessionId, fingerprint, { windowMs = APPROVAL_REPEAT_WINDOW_MS, decisions } = {}) {
  try {
    if (typeof dbModule.getRepeatApprovalState !== 'function') return { countWindow: 0, total: 0 };
    return dbModule.getRepeatApprovalState(sessionId, fingerprint, { windowMs, ...(decisions ? { decisions } : {}) }) || { countWindow: 0, total: 0 };
  } catch {
    return { countWindow: 0, total: 0 };
  }
}

function _settingBoolean(key, defaultValue) {
  let value;
  try {
    value = _approvalExecutionSettingReader
      ? _approvalExecutionSettingReader(key, defaultValue)
      : dbModule.getSetting?.(key, defaultValue);
  } catch {
    return false;
  }
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === 'on' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === 'off' || normalized === 'no' || normalized === '') return false;
  }
  return value == null ? !!defaultValue : false;
}

function _removeWorkerListener(worker, handler) {
  if (typeof worker.off === 'function') worker.off('message', handler);
  else if (typeof worker.removeListener === 'function') worker.removeListener('message', handler);
}

// Required getViewportText contractVersion; an old-build host
// omitting/under-reporting it fails closed as 'host_contract_mismatch'.
const REQUIRED_HEADLESS_CONTRACT_VERSION = 2;

// Throttle the [approval-host] log to once per session per 60s.
const _hostContractMismatchLoggedAt = new Map();
const HOST_CONTRACT_MISMATCH_LOG_THROTTLE_MS = 60000;
// Log approval_block_unscoped once per (sessionId, promptId) only — never the widget text.
const _approvalBlockUnscopedLogged = new Set();
const _logApprovalBlockUnscoped = (sessionId, promptId) => { const key = `${sessionId}:${promptId}`; if (_approvalBlockUnscopedLogged.has(key)) return; _approvalBlockUnscopedLogged.add(key); console.warn(`[approval-agent] approval_block_unscoped session=${String(sessionId || '').slice(0, 8)} prompt=${String(promptId || '').slice(0, 8)}`); };

function _logHostContractMismatch(sessionId, contractVersion) {
  const now = Date.now();
  const last = _hostContractMismatchLoggedAt.get(sessionId) || 0;
  if (now - last < HOST_CONTRACT_MISMATCH_LOG_THROTTLE_MS) return;
  _hostContractMismatchLoggedAt.set(sessionId, now);
  console.warn(`[approval-host] session=${String(sessionId || '').slice(0, 8)} evidenceCode=host_contract_mismatch contractVersion=${contractVersion == null ? 'undefined' : contractVersion} required=${REQUIRED_HEADLESS_CONTRACT_VERSION}`);
}

function _requestHeadlessSnapshot(headlessWorker, sessionId, thirdArg = {}) {
  const timeoutMs = typeof thirdArg === 'number' ? thirdArg : Number(thirdArg?.timeoutMs ?? 1000);
  if (!headlessWorker
      || typeof headlessWorker.postMessage !== 'function'
      || typeof headlessWorker.on !== 'function') {
    return Promise.resolve({
      contractVersion: 0, state: 'missing', text: '', fp: '', writesPending: false,
      frameGeneration: 0, queueWaitMs: 0, evidenceCode: 'headless_mirror_missing',
    });
  }

  const requestId = `stale-approval-${sessionId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise(resolve => {
    let done = false;
    let timer;
    const startedAtMs = Date.now();

    const finish = (snapshot) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      _removeWorkerListener(headlessWorker, onMessage);
      resolve(snapshot);
    };

    const onMessage = (msg) => {
      if (!msg || msg.type !== 'viewport-text' || msg.requestId !== requestId) return;
      const missing = msg.missing === true; // writesPending never sets state.
      finish({
        contractVersion: Number(msg.contractVersion) || 0,
        state: missing ? 'missing' : 'present',
        text: String(msg.text || ''),
        fp: String(msg.fp || ''),
        writesPending: msg.writesPending === true,
        frameGeneration: Math.max(0, Number(msg.frameGeneration || msg.mutationSeq) || 0),
        queueWaitMs: Math.max(0, Number(msg.queueWaitMs) || (Date.now() - startedAtMs)),
        evidenceCode: missing ? 'headless_mirror_missing' : 'headless_current_frame',
      });
    };

    timer = setTimeout(() => finish({
      contractVersion: 0, state: 'missing', text: '', fp: '', writesPending: false,
      frameGeneration: 0, queueWaitMs: Date.now() - startedAtMs, evidenceCode: 'headless_snapshot_timeout',
    }), timeoutMs + 50);
    headlessWorker.on('message', onMessage);
    try {
      headlessWorker.postMessage({
        type: 'getViewportText', sessionId, requestId, queueWaitTimeoutMs: timeoutMs,
      });
    } catch {
      // Resolution (d): maps to reasonCode 'headless_mirror_missing' one layer up.
      finish({
        contractVersion: 0, state: 'missing', text: '', fp: '', writesPending: false,
        frameGeneration: 0, queueWaitMs: Date.now() - startedAtMs, evidenceCode: 'headless_snapshot_post_failed',
      });
    }
  });
}

// Deliverable iff present AND samePrompt AND (if requireStable)
// stable. Every not-deliverable return carries an evidenceCode from the enum.
async function _currentProviderInteraction(sessionId, admittedInteraction, headlessWorker, snapshotProvider, {
  requireStable = true,
  stabilityGapMs = Number(process.env.CTM_APPROVAL_STABILITY_GAP_MS ?? 150),
  priorFp = '',
  priorApprovalFp = '',
} = {}) {
  void stabilityGapMs; // the scheduler owns sample spacing; this fn only judges them.
  const raw = typeof snapshotProvider === 'function'
    ? await snapshotProvider(sessionId)
    : await _requestHeadlessSnapshot(headlessWorker, sessionId);

  // Legacy: a plain string/null snapshotProvider result is still accepted.
  // Derive a stable fp from the text itself (a legacy caller has
  // no real viewport fp) so two-sample stability still works below.
  const legacy = raw == null || typeof raw === 'string';
  const snapshot = legacy
    ? {
      contractVersion: REQUIRED_HEADLESS_CONTRACT_VERSION,
      state: raw == null ? 'missing' : 'present',
      text: String(raw || ''),
      fp: raw == null ? '' : crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 16),
      writesPending: false,
      evidenceCode: raw == null ? 'headless_mirror_missing' : 'headless_current_frame',
    }
    : (raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...raw }
      : { contractVersion: 0, state: 'missing', text: '', fp: '', writesPending: false, evidenceCode: 'headless_mirror_missing' });

  // Only a reply claiming presence needs a contract check.
  const contractVersion = Number(snapshot.contractVersion) || 0;
  if (snapshot.state === 'present' && contractVersion < REQUIRED_HEADLESS_CONTRACT_VERSION) {
    _logHostContractMismatch(sessionId, snapshot.contractVersion);
    return {
      samePrompt: false, stable: false, unavailable: true, terminal: true,
      snapshot, evidenceCode: 'host_contract_mismatch',
    };
  }

  if (snapshot.state !== 'present') {
    const evidenceCode = isApprovalReason(snapshot.evidenceCode) ? snapshot.evidenceCode : 'headless_mirror_missing';
    return { samePrompt: false, stable: false, unavailable: true, snapshot, evidenceCode };
  }

  const provider = getProvider(admittedInteraction?.providerId);
  const fpResult = approvalEvidenceFingerprint(snapshot, admittedInteraction?.providerId, provider);
  snapshot.approvalFp = fpResult.fp; snapshot.approvalScoped = fpResult.scoped;
  if (fpResult.reason === 'approval_block_unscoped' && admittedInteraction && typeof provider?.detect === 'function' && provider.detect(snapshot.text)) _logApprovalBlockUnscoped(sessionId, admittedInteraction.promptId);
  const stable = priorApprovalFp ? snapshot.approvalFp === priorApprovalFp : priorFp !== '' && snapshot.fp === priorFp;
  if (requireStable && !stable) return { samePrompt: false, stable: false, unavailable: true, evidenceCode: 'prompt_not_stable', snapshot };
  if (!provider || typeof provider.revalidateInteraction !== 'function') return { samePrompt: false, stable, unavailable: true, snapshot, evidenceCode: 'provider_parse_failed' };
  try {
    const revalidated = provider.revalidateInteraction(snapshot.text, admittedInteraction, { observedAtMs: Date.now() });
    return {
      ...revalidated,
      stable,
      snapshot,
      evidenceCode: revalidated?.samePrompt ? 'same_prompt' : 'revalidation_mismatch',
    };
  } catch (err) {
    // Never let the prompt text reach a log line — only the error's name.
    console.warn('[approval-agent] revalidate failed', err?.name || 'Error');
    return { samePrompt: false, stable, unavailable: true, snapshot, evidenceCode: 'provider_parse_failed' };
  }
}

function classifyProviderInteraction(rawText, providerId) {
  const provider = providerId ? getProvider(providerId) : null;
  if (!provider || typeof provider.classifyInteraction !== 'function') {
    return { valid: false, reasonCode: 'provider_unregistered', interaction: null, context: null };
  }
  let interaction;
  try { interaction = provider.classifyInteraction(rawText, { observedAtMs: Date.now() }); }
  catch { return { valid: false, reasonCode: 'provider_classifier_failed', interaction: null, context: null }; }
  const validation = validateProviderInteraction(interaction);
  if (!validation.valid) return { ...validation, interaction, context: null };
  if (interaction.providerId !== providerId) {
    return { valid: false, reasonCode: 'provider_mismatch', interaction, context: null };
  }
  return {
    valid: interaction.kind === 'approval' && interaction.confidence === 'exact',
    reasonCode: interaction.kind === 'approval' ? 'provider_partial' : `provider_${interaction.kind}`,
    interaction,
    context: getProviderInteractionContext(interaction),
  };
}

function _recordClassifiedAdmission(classified, providerId, source) {
  const interaction = classified?.interaction;
  if (!interaction) return;
  _recordAdmission({
    event: classified.valid ? 'admitted' : 'classified',
    providerId,
    interactionKind: interaction.kind,
    reasonCode: classified.valid ? 'provider_admitted' : classified.reasonCode,
    promptId: interaction.promptId,
    frameChanged: false,
    userActive: false,
    source,
    outcome: classified.valid ? 'admitted' : 'rejected',
    latencyMs: 0,
  });
}

function _optionIndexForScope(interaction, optionScope = 'once') {
  if (!interaction?.approval?.options) return -1;
  return interaction.approval.options.findIndex(option => option.scope === optionScope);
}

// The isDurableCodexCommandLane predicate is pure,
// extracted so its exact boolean shape — in particular decidedBy===
// 'user-allow' EXCLUSIVELY, never 'auto'/'rule'/'heuristic'/'verifier'/
// 'ai-rescue'/any rescue decidedBy — is table-testable directly, independent
// of whether the full decideApproval() kernel can naturally reach every one
// of those decidedBy values while also returning decision:'allow'.
function _isDurableCodexCommandLane(providerId, context, decidedBy, interaction) {
  return APPROVAL_DURABLE_COMMAND_ENABLED
    && (providerId === 'codex' || context?.providerId === 'codex')
    && context?.toolName === 'Bash command'
    && decidedBy === 'user-allow'
    && !!interaction?.approval?.options?.some((o) => o.scope === 'future')
    && !isTempRootPrefix(context?.command);
}

// Maps THIS lane's interaction-option-scope
// vocabulary ('once'/'future') onto db.js's real `_APPROVAL_OPTION_BITS`
// vocabulary so the stamp on the decision row actually encodes to a
// non-zero, distinct bit — the array literally named `[optionScope]` used
// to be silently dropped by db.js's encoder (neither 'once' nor 'future' is
// a key of `_APPROVAL_OPTION_BITS`), which only the mocked-db unit tests
// masked. 'future' maps to `allow_persist_provider` (db.js), a NEW bit
// distinct from CTM's own always-user/always-project grants — Codex's own
// persist option is provider-owned, not a CTM-issued durable grant.
function _approvalOptionFlagNameForScope(optionScope) {
  return optionScope === 'future' ? 'allow_persist_provider' : 'allow_once';
}

// Guarded setTimeout: schedules sendApprovalKeystroke after APPROVE_DELAY_MS,
// but first revalidates the currently rendered headless-terminal prompt when
// the worker is available. This prevents low-byte stale transitions from
// leaking approval shortcuts into the next Codex/Claude input box. If the
// worker cannot answer and output advanced significantly, skip as before.
const _lastApproval = new Map(); // sessionId -> { fingerprint, ts }
const DEDUP_WINDOW_MS = 3000;
// Replaces the old per-session latch (`_rememberFailedTransition`/
// `_failedProviderTransitions`, deleted — no TTL/log/bucket/reset, so one bad
// transition silently disabled auto-approval for the rest of the session)
// with a logged, TTL-bounded, token-bucketed breaker (lib/approval-breaker.js).
let _approvalBreaker; srv.$step(() => { (_approvalBreaker = createApprovalBreaker({
  log: (...args) => console.warn(...args),
  record: (evt) => _recordAdmission({
    event: 'breaker', providerId: 'unknown', interactionKind: 'approval',
    reasonCode: evt?.reasonCode || 'breaker_open', promptId: evt?.promptId || '',
    frameChanged: false, userActive: false, source: 'fast_path',
    outcome: evt?.reasonCode || 'breaker_open', latencyMs: 0,
  }),
})); }, 'const');
// The budget must be priced with the SAME stability gap
// the scheduler actually sleeps for, or a tuned CTM_APPROVAL_STABILITY_GAP_MS
// silently makes the deadline too small for its own attempts again.
let _approvalDeliveryBudget; srv.$step(() => { (_approvalDeliveryBudget = computeDeliveryBudget({
  stabilityGapMs: Number(process.env.CTM_APPROVAL_STABILITY_GAP_MS ?? 150),
})); }, 'const');

// User-input priority: when the human is actively driving a session (typing/arrowing at a
// prompt), the auto-approver must NOT inject keystrokes — its `y`/Enter/backspace would
// interleave with the user's arrow sequences and steal/garble navigation. handleInput marks
const _userActiveAt = new Map(); // sessionId -> ts (ms) of last manual keystroke
const _userInputGenerations = new Map();
let USER_BACKOFF_MS; srv.$step(() => { (USER_BACKOFF_MS = Math.max(0, Number(process.env.CTM_APPROVER_USER_BACKOFF_MS ?? 1500))); }, 'const');
function _userIsDriving(sessionId) {
  if (!sessionId || USER_BACKOFF_MS <= 0) return false;
  const at = _userActiveAt.get(sessionId);
  return !!at && (Date.now() - at) < USER_BACKOFF_MS;
}

function _humanInputGeneration(sessionId) {
  return sessionId ? Number(_userInputGenerations.get(sessionId) || 0) : 0;
}

// Fallback tool-name derivation when no tool header is recognized above the
// prompt: read it from the durable grant option ("Yes, and don't ask again for
// <X> commands in <dir>" / "Yes, allow reading from <dir>") so an unrecognized
// tool is still targetable by a heuristic/learned rule instead of collapsing to
// 'Unknown'. `lines` is the trimmed, non-empty line array; `proceedIdx` the
// "Do you want to…?" line. Pure.
function _toolNameFromDurableOption(lines, proceedIdx) {
  for (let i = proceedIdx + 1; i < Math.min(proceedIdx + 8, lines.length); i++) {
    const l = String(lines[i] || '');
    const m = l.match(/don'?t ask again for\s+(.+?)\s+commands?\b/i);
    if (m && m[1]) return m[1].trim();
    if (/allow\s+reading\s+from\b/i.test(l)) return 'Read';
    const a = l.match(/allow\s+all\s+(\w+)\b/i);
    if (a && a[1]) return a[1].trim();
  }
  return '';
}

function _parseGenericApprovalContext(cleanText, providerId) {
  const lines = String(cleanText || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return null;

  let proceedIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/(do you want|would you like|approve|allow|permission|proceed|run this command).*\?/i.test(lines[i])) {
      proceedIdx = i;
      break;
    }
  }
  if (proceedIdx < 0) return null;

  let approveShortcut = '';
  let hasYesNo = false;
  let hasAllowAll = false;
  let scopedAllowShortcut = '';
  for (let i = proceedIdx + 1; i < Math.min(proceedIdx + 12, lines.length); i++) {
    const line = lines[i];
    const numbered = line.match(/^\D*([1-9])\.\s*(Yes|Allow|Approve|Proceed)\b/i);
    const single = line.match(/^\D*([yY])\s*[-.)]?\s*(Yes|Allow|Approve|Proceed)\b/i);
    if (!hasYesNo && (numbered || single)) {
      approveShortcut = numbered ? numbered[1] : single[1].toLowerCase();
      hasYesNo = true;
    }
    if (/always|allow all|don't ask again|for this project|for this session|similar commands/i.test(line)) {
      hasAllowAll = true;
      if (CLAUDE_SCOPED_DURABLE_YES_OPTION_RE.test(line)) scopedAllowShortcut = '2';
    }
  }
  if (!hasYesNo) return null;

  let toolName = 'Generic approval';
  const contextLines = [];
  for (let i = proceedIdx - 1; i >= Math.max(0, proceedIdx - 30); i--) {
    const line = lines[i];
    if (/^[⏺●]?\s*(Bash command|Bash|Edit|Write|Read|Glob|Grep|Fetch|WebFetch|Web ?Search|NotebookEdit|TodoWrite|Agent|MCP)\b/i.test(line)) {
      toolName = line.trim();
      break;
    }
    contextLines.unshift(line);
  }
  if (toolName === 'Generic approval') {
    const durable = _toolNameFromDurableOption(lines, proceedIdx);
    if (durable) toolName = durable;
  }

  const fullContext = lines.slice(Math.max(0, proceedIdx - 20), Math.min(lines.length, proceedIdx + 12)).join('\n');
  return {
    providerId: providerId || 'generic',
    toolName,
    command: contextLines.join('\n').slice(0, 2000),
    warning: '',
    fullContext: fullContext.slice(0, 2000),
    hasAllowAll,
    hasScopedAllowAll: !!scopedAllowShortcut,
    scopedAllowShortcut,
    approveShortcut,
  };
}

// Parse the terminal buffer to extract the approval context.
// If providerId is given and a matching provider exists, delegates to it.
// Defaults to Claude Code parsing for backward compatibility.
function parseApprovalContext(cleanText, providerId) {
  const provider = providerId ? getProvider(providerId) : null;
  if (provider) {
    let ctx = null;
    try { ctx = provider.parse(cleanText); } catch { ctx = null; }
    if (ctx && !ctx.providerId) ctx.providerId = providerId;
    if (ctx) return ctx;
    return approvalAiRefinement.parseWithActiveRules(cleanText, providerId, { dbModule }) || null;
  }
  // Fall through to legacy Claude Code parsing below
  const lines = cleanText.split('\n').map(l => l.trim()).filter(Boolean);

  // Find the "Do you want to ...?" line (narrow first, broad fallback)
  let proceedIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROCEED_PATTERN.test(lines[i])) { proceedIdx = i; break; }
  }
  if (proceedIdx < 0) {
    // Broad fallback: "Do you want to allow Claude to fetch...?", "Do you want to run this agent?", etc.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (BROAD_PROCEED_PATTERN.test(lines[i])) { proceedIdx = i; break; }
    }
  }
  if (proceedIdx < 0) {
    return _parseGenericApprovalContext(cleanText, providerId)
      || approvalAiRefinement.parseWithActiveRules(cleanText, providerId, { dbModule });
  }

  // Find "1. Yes" after it (Edit prompts may have more options so search further)
  let hasYesNo = false;
  for (let i = proceedIdx + 1; i < Math.min(proceedIdx + 6, lines.length); i++) {
    if (/^\D*1\.\s*Yes\b/.test(lines[i])) { hasYesNo = true; break; }
  }
  if (!hasYesNo) {
    return _parseGenericApprovalContext(cleanText, providerId)
      || approvalAiRefinement.parseWithActiveRules(cleanText, providerId, { dbModule });
  }

  // Extract warning (line before "Do you want to proceed?")
  let warning = '';
  for (let i = proceedIdx - 1; i >= Math.max(proceedIdx - 3, 0); i--) {
    const line = lines[i];
    if (!line) continue;
    // Warning lines typically describe the risk
    if (/command contains|could write|could modify|could delete|could overwrite|which can|permission|dangerous|destructive|overwrite|will modify|will delete|will overwrite|execute arbitrary|executes commands|modifies files|cannot be auto-allowed|shell command substitution/i.test(line)) {
      warning = line;
      break;
    }
  }

  // Find the warning line index (if any)
  let warningIdx = -1;
  if (warning) {
    for (let i = proceedIdx - 1; i >= Math.max(proceedIdx - 3, 0); i--) {
      if (lines[i] === warning) { warningIdx = i; break; }
    }
  }

  // Extract the tool/command block above the warning
  // Look for tool header like "Bash command", "Edit", "Write", etc.
  let toolName = '';
  const contextLines = [];
  const endIdx = warningIdx > 0 ? warningIdx : proceedIdx;

  for (let i = endIdx - 1; i >= Math.max(0, endIdx - 30); i--) {
    const line = lines[i];
    // Detect tool headers (Claude Code shows "Bash command", "⏺ Bash(...)", "Edit", etc.)
    if (/^[⏺●]?\s*(Bash command|Bash|Edit|Write|Read|Glob|Grep|Fetch|WebFetch|Web ?Search|NotebookEdit|TodoWrite|Agent)\b/.test(line)) {
      toolName = line.trim();
      break;
    }
    // MCP tool-use prompt: capture the real tool name (line ending in "(MCP)" or
    // a raw mcp__/plugin: tool id) so it doesn't collapse to "Unknown".
    if (/\(MCP\)\s*$/i.test(line) || /^(?:[⏺●]\s*)?(?:plugin:|mcp__)/i.test(line)) {
      let name = line.trim().replace(/^[⏺●]\s*/, '').replace(/\s*\(MCP\)\s*$/i, '');
      const argIdx = name.indexOf('(');
      if (argIdx > 0) name = name.slice(0, argIdx).trim();
      toolName = name || 'MCP tool';
      contextLines.unshift(line.trim());
      break;
    }
    contextLines.unshift(line);
  }

  // No tool header above the diff → Claude's file-operation prompt
  // ("overwrite/create/make this edit to <file>?"). Derive Edit/Write + target
  // file so it auto-approves as a normal edit instead of an Unknown command that
  // risk-scores the file's code. (Mirror of the claude-code provider parse path,
  // for the no-detected-provider fallback.)
  let fileOpCommand = '';
  if (!toolName) {
    const ccProvider = getProvider('claude-code');
    const fileOp = ccProvider && typeof ccProvider.deriveFileOpTool === 'function'
      ? ccProvider.deriveFileOpTool(lines[proceedIdx]) : null;
    if (fileOp) { toolName = fileOp.toolName; fileOpCommand = fileOp.command; }
  }

  // Still no header → derive a name from the durable grant option so the tool is
  // targetable instead of 'Unknown' (mirror of the claude-code provider path).
  if (!toolName) toolName = _toolNameFromDurableOption(lines, proceedIdx);

  // Bash approvals render the command followed by one dimmed prose description
  // line; drop it from the command so titles/signatures stay command-shaped
  // (mirror of the claude-code provider parse path).
  let cmdLines = contextLines;
  if (/^[⏺●]?\s*Bash\b/.test(toolName)) {
    const cc = getProvider('claude-code');
    if (cc && typeof cc.stripBashDescriptionTail === 'function') cmdLines = cc.stripBashDescriptionTail(contextLines);
  }
  const command = (fileOpCommand || cmdLines.join('\n')).trim();

  // Build focused context: tool header + command + warning + prompt (not the whole screen)
  const ctxStart = Math.max(0, endIdx - (contextLines.length + 1));
  const ctxEnd = Math.min(lines.length, proceedIdx + 5); // include Yes/No options
  const fullContext = lines.slice(ctxStart, ctxEnd).join('\n');

  // Detect if option 2 is a "don't ask again" variant (auto-allow for future matches)
  // - Edit/Write: "2. Yes, allow all edits in foo/ during this session"
  // - Bash: "2. Yes, and don't ask again for: sqlite3 $BRAIN_DB:*"
  // - Claude Code 2.x: "2. Yes, allow reading from foo/ from this project"
  // - Claude Code path groups: "2. Yes, and allow access to tmp/ and similar commands"
  let hasAllowAll = false;
  let scopedAllowShortcut = '';
  for (let i = proceedIdx + 1; i < Math.min(proceedIdx + 8, lines.length); i++) {
    if (CLAUDE_DURABLE_YES_OPTION_RE.test(lines[i])) {
      hasAllowAll = true;
      if (CLAUDE_SCOPED_DURABLE_YES_OPTION_RE.test(lines[i])) scopedAllowShortcut = '2';
      break;
    }
  }

  return {
    // Preserve the legacy no-provider path. Provider-specific keystroke
    // behavior should only activate when detection supplied a provider id.
    providerId: providerId || '',
    toolName: toolName || 'Unknown',
    command: command.slice(0, 2000),
    warning: warning || '',
    fullContext: fullContext.slice(0, 2000),
    hasAllowAll,
    hasScopedAllowAll: !!scopedAllowShortcut,
    scopedAllowShortcut,
  };
}

// Distinguish a GENUINELY LIVE approval prompt (the agent is blocked, waiting at an
// interactive selection at the bottom of the screen) from mere approval-shaped
// PROSE that happens to contain "Do you want to proceed?" / "1. Yes" — e.g. a
// coding agent, docs, or this very tool discussing approval prompts. parseApproval-
// Context matches the structure; this adds the "it's actually live" gate the auto-
// approver needs so it never fires on prompt-shaped output and injects stray
// keystrokes (the spurious "y" bug). A real TUI prompt renders a selection cursor on
// the active option and/or an interactive footer (Esc to cancel, ctrl+e to explain,
// ↑/↓ to select); prose has neither. We scan only the TAIL because the live prompt
// always renders at the bottom of the screen. Erring toward "not live" is the safe
// direction: a missed real prompt just falls back to manual approval, whereas a
// false positive auto-types into the session.
const LIVE_PROMPT_TAIL_LINES = 18;
// Fancy selection cursors only (NOT a bare ">", which appears in quoted prose like
// "> 2. Yes") immediately before an approval option. "→" is Cursor Agent's cursor
// (e.g. "→ Run (once) (y)").
const LIVE_SELECTION_CURSOR_RE = /^\s*[▸❯›▶➤◆→]\s*(?:\d+[.)]\s*)?(?:yes|allow|approve|proceed|accept|run\b|make edits|don'?t ask|always)/i;
// Interactive footers a real TUI renders while waiting at a prompt; very unlikely in prose.
// Cursor Agent's hotkey footer: "Run (once) (y)" / "Skip (esc or n)" / "Auto-run
// everything (shift+tab)" / "… to allowlist? (tab)".
// NOTE: "esc to interrupt" and the generic "(shift+)tab to cycle/toggle/switch"
// (plus "← for agents" / "↓ to manage") were intentionally REMOVED — those are the
// agent's WORKING / mode-cycle composer footers, NOT approval footers, and matching
// them made every idle/working session look like a live approval. They are now the
// decisive NEGATIVE gate below (COMPOSER_STATUS_FOOTER_RE).
const LIVE_PROMPT_FOOTER_RE = /\besc to (?:cancel|reject|go back)\b|\bctrl\+e to explain\b|\bpress enter to (?:confirm|continue|select|submit)\b|\benter to confirm\b|[↑↓]\s*(?:\/\s*[↑↓]\s*)?(?:to\s+)?(?:select|navigate|choose)\b|\bup\/down (?:arrows? )?to (?:select|navigate)\b|\(esc or n\)|Run \(once\) \(y\)|Auto-run everything[^\n]*\(shift\+tab\)|to allowlist\?\s*\(tab\)/i;
// Footers/hints that belong to the agent's READY COMPOSER or WORKING status. A
// live approval widget REPLACES the composer, so when one of these is on screen the
// agent is idle or generating, NOT blocked at an approval. Decisive negative gate:
// a session merely DISPLAYING approval-shaped text (this tool discussing prompts, a
// coding agent's output) still renders its composer at the bottom, so it can never
// be mistaken for a live prompt. None of these appear in a real Claude/Codex/Cursor
// approval widget.
const COMPOSER_STATUS_FOOTER_RE = /\besc to interrupt\b|\b(?:shift\+tab|tab) to (?:cycle|toggle|switch)\b|\bauto[- ]?mode on\b|\baccept edits on\b|\bplan mode on\b|\bbypass(?:ing)? permissions\b|\?\s*for shortcuts\b|(?:⏵⏵?|\*)\s*for agents\b|\bctrl\+t to (?:show|hide|toggle)\b/i;
// True when the agent's READY-COMPOSER or WORKING status footer is visible in the
// last few lines. A live approval/choice widget REPLACES the composer, so a
// composer footer at the bottom is decisive proof the agent is idle/generating at
// its prompt, NOT blocked at a live approval or selection menu. Shared by the
// auto-approver (isLiveApprovalPrompt) and the idle waiting-input detector
// (server.js _idlePromptDetections) so both surfaces agree on "composer present ⇒
// not a live prompt" instead of duplicating the heuristic.
function hasComposerStatusFooter(cleanText) {
  const lines = String(cleanText || '').split('\n');
  const tail = lines.slice(-LIVE_PROMPT_TAIL_LINES);
  for (const raw of tail) {
    if (COMPOSER_STATUS_FOOTER_RE.test(String(raw || ''))) return true;
  }
  return false;
}

function isLiveApprovalPrompt(cleanText) {
  const lines = String(cleanText || '').split('\n');
  const tail = lines.slice(-LIVE_PROMPT_TAIL_LINES);
  // Negative gate first: the agent's composer/working footer at the bottom means
  // it is NOT waiting at an approval, regardless of approval-shaped text above.
  if (hasComposerStatusFooter(cleanText)) return false;
  for (const raw of tail) {
    const line = String(raw || '');
    if (LIVE_SELECTION_CURSOR_RE.test(line)) return true;
    if (LIVE_PROMPT_FOOTER_RE.test(line)) return true;
  }
  return false;
}

// A Claude ExitPlanMode plan-approval ("…written up a plan and is ready to
// proceed?" with the plan-flow options) is the USER's deliberate plan decision,
// NOT a tool permission. CTM must stay fully hands-off: never auto-press a key
// (pressing "1" = "Yes, and use auto mode" auto-runs the WHOLE plan) and never
// raise the approval banner. The session still surfaces via the normal Needs-You
// signal. The generic wait-state classifier already tags these as a `choice`,
// but plan approvals are high-stakes, so this dedicated guard is applied on the
// main + rescue paths as defense-in-depth.
//
// Tight on purpose — requires BOTH a plan-flavored proceed question AND a
// plan-specific option/footer tell — so a genuine "Do you want to proceed?" Bash
// approval (a real permission, with plain "1. Yes / 2. No") is NOT swallowed.
const PLAN_APPROVAL_QUESTION_RE = /\b(?:written up a plan|ready to proceed|(?:would you like|do you want|like) to proceed)\b/i;
const PLAN_APPROVAL_OPTION_RE = /\byes,?\s*and\s*(?:use\s*)?auto[- ]?(?:mode|accept)|manually approve edits|(?:no,?\s*(?:and\s*)?)?keep planning|refine with\b|approve with this feedback|shift\+tab to approve\b/i;
function isPlanApprovalPrompt(cleanText) {
  const text = String(cleanText || '');
  if (!text.trim()) return false;
  return PLAN_APPROVAL_QUESTION_RE.test(text) && PLAN_APPROVAL_OPTION_RE.test(text);
}

// Content-addressed fingerprint of a visible ExitPlanMode plan card, used to
// drive the server's convergence render ("keep pushing a clean snapshot until a
// frame carrying THIS card has reached the clients"). It must be:
//   - DISTINCT per plan (so a new plan re-renders, never deduped against an old
//     one) → we hash the whole card region, including the plan body text, not
//     just the static option labels (which collide across plans); and
//   - STABLE across the live spinner / token counter / elapsed-time churn (so a
//     settled card is not re-pushed every frame) → we mask those volatile bits
//     before hashing.
// Expects ANSI-stripped text. Returns null when no plan card is present.
const PLAN_FP_VOLATILE_RES = [
  /\(\s*\d+\s*m\s*\d+\s*s\s*\)/g,            // elapsed "(5m 50s)"
  /\b[\d.,]+\s*k?\s*tokens?\b/gi,             // "22.7k tokens"
  /\besc to interrupt\b/gi,                   // composer footer churn
  /[⠀-⣿◐◓◑◒·✢✳✻✽∗⋆]/g,             // braille + asterisk spinner glyphs
  /\b\d{1,2}:\d{2}(?::\d{2})?\b/g,            // clocks
];
// Shared volatile-masked djb2 hash of a card region (cheap, collision-safe enough for
// frame identity). Masks the spinner / token counter / elapsed-time / clock churn so a
// settled card is not re-pushed every frame.
function _maskedCardHash(cleanText) {
  let norm = String(cleanText || '');
  for (const re of PLAN_FP_VOLATILE_RES) norm = norm.replace(re, ' ');
  norm = norm.replace(/\s+/g, ' ').trim().toLowerCase();
  let h = 5381;
  for (let i = 0; i < norm.length; i++) h = (((h << 5) + h) ^ norm.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

function planCardFingerprint(cleanText) {
  const text = String(cleanText || '');
  if (!isPlanApprovalPrompt(text)) return null;
  return 'plan-' + _maskedCardHash(text);
}

// General selection-card identity for the convergence render: AskUserQuestion menus,
// permission prompts, and any other interactive card. UNLIKE planCardFingerprint, this
// does NOT decide whether a card is present — the CALLER establishes that via the proven
// structural classifier (lib/wait-state.js evaluateWaitState → kind 'choice'/'approval',
// which is position-based and footer-agnostic, so it fires even when an 'esc to interrupt'
// composer footer is co-painted). This just produces the stable, volatile-masked frame
// identity the convergence render dedups on (distinct per card, stable across spinner churn).
// Returns null only for empty text. Expects ANSI-stripped text.
function cardTextFingerprint(cleanText) {
  const text = String(cleanText || '');
  if (!text.trim()) return null;
  return 'card-' + _maskedCardHash(text);
}

// Normalize a command into a stable "signature" by extracting the command structure
// and replacing variable parts (paths, strings, numbers) with placeholders.
// Examples:
//   "node -e 'console.log(1+2)'"         → "node -e <arg>"
//   "git commit -m 'fix typo'"           → "git commit -m <arg>"
//   "cat ~/projects/foo/bar.js"          → "cat <path>"
//   "python3 -c 'import json; ...'"      → "python3 -c <arg>"
//   "ls -la /some/dir"                   → "ls -la <path>"
//   "kill -9 12345"                      → "kill -9 <num>"
//   "curl http://localhost:3000/api"     → "curl <url>"
function normalizeCommandSignature(toolName, command) {
  const tool = (toolName || '').replace(/^[⏺●\s]+/, '').trim();
  const cmd = (command || '').trim();

  // Network-access approvals: the HOST is the meaningful, granular unit, so keep it
  // in the signature ("network <host>"). Otherwise the non-Bash branch below would
  // collapse every host to the bare tool name 'network' → one all-hosts group and a
  // dangerously broad Network(*) rule. Runs before the empty-cmd guard so a host that
  // only survives in the synthesized command is still captured.
  if (/^network\b/i.test(tool)) {
    const host = (cmd.match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/i) || [])[0];
    return host ? `network ${host.toLowerCase()}` : 'network';
  }

  if (!cmd) return tool.toLowerCase();

  // For non-Bash tools (Edit, Write, Read, etc.), signature is just the tool name
  if (!/bash/i.test(tool)) return tool.toLowerCase();

  // Extract the shell command — skip variable assignments (VAR="...") to find the
  // actual command. e.g. BRAIN_DB="/path/to/db" \n sqlite3 "$BRAIN_DB" "SELECT ..."
  // should produce a signature based on "sqlite3", not "BRAIN_DB=<arg>".
  const cmdLines = cmd.split('\n').map(l => l.trim()).filter(Boolean);
  // Find the first non-assignment line, then join all remaining lines so multiline
  // quoted strings (e.g. sqlite3 "..." "SELECT ...\n...\n...") are handled as one unit.
  let startIdx = 0;
  for (let i = 0; i < cmdLines.length; i++) {
    if (/^(export\s+)?[A-Za-z_]\w*=/.test(cmdLines[i]) && !/;\s*\S/.test(cmdLines[i])) { startIdx = i + 1; continue; }
    startIdx = i;
    break;
  }
  const fullCmd = cmdLines.slice(startIdx).join(' ');

  let sig = fullCmd
    // Replace quoted strings (single/double/backtick) with <arg>
    .replace(/(["'`])(?:(?!\1).)*\1/g, '<arg>')
    // Replace URLs with <url>
    .replace(/https?:\/\/\S+/g, '<url>')
    // Replace UUIDs (session SIDs etc.) with <id> BEFORE <num>, so a per-session
    // id doesn't fragment the signature (the digit runs inside a UUID aren't
    // \b-bounded, so <num> would leave it mostly literal and unique per run).
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    // Replace absolute paths with <path>
    .replace(/(?:\/[\w._-]+){2,}/g, '<path>')
    // Replace standalone numbers (PIDs, ports, line numbers) with <num>
    .replace(/\b\d{2,}\b/g, '<num>')
    // Collapse multiple spaces
    .replace(/\s+/g, ' ')
    .trim();

  // Limit length to prevent bloated signatures
  if (sig.length > 150) sig = sig.slice(0, 150);

  return sig.toLowerCase();
}

// Reject regex patterns that could cause catastrophic backtracking (ReDoS).
// Looks for nested quantifiers like (a+)+, (a*)*,  (a+|b+)+ etc.
function isSafeRegex(pattern) {
  // Reject patterns with nested quantifiers — the main ReDoS vector
  if (/(\+|\*|\{)\)?(\+|\*|\?)/.test(pattern)) return false;
  // Reject patterns with excessive alternation groups
  if ((pattern.match(/\|/g) || []).length > 20) return false;
  // Reject empty alternation (|| or leading/trailing |) — matches everything
  if (/\|\||^\||\|$/.test(pattern)) return false;
  // Quick compile test — reject if it takes too long conceptually
  try { new RegExp(pattern); } catch { return false; }
  return true;
}

// Check if a learned rule already covers this situation.
// Two-tier matching: (1) exact signature lookup in DB (fast, O(1)),
// then (2) regex scan over all rules (slower, backwards-compatible).
function findMatchingRule(context) {
  // Tier 1: Signature-based lookup (indexed, instant)
  const signature = normalizeCommandSignature(context.toolName, context.command);
  if (signature) {
    try {
      const sigRule = dbModule.findApprovalRuleBySignature(signature);
      if (sigRule && learnedPatternUsable(sigRule.pattern, isSafeRegex)) return sigRule; // tier-1 clears the same specificity gate as tier 2
    } catch {}
  }

  // Tier 2: Regex-based scan (backwards-compatible with existing rules)
  let rules;
  try {
    rules = dbModule.listApprovalRules();
  } catch { return null; }

  if (!rules || rules.length === 0) return null;

  const searchText = `${context.toolName} ${context.command} ${context.warning}`.slice(0, 500).toLowerCase();
  const cmdText = (context.command || '').slice(0, 500);
  const warnText = (context.warning || '').slice(0, 500);

  for (const rule of rules) {
    if (!rule.enabled) continue;
    try {
      if (!rule.pattern || rule.pattern.length > 200) continue;
      if (!isSafeRegex(rule.pattern) || !learnedPatternUsable(rule.pattern, isSafeRegex)) continue;
      const re = new RegExp(rule.pattern, 'i');
      if (re.test(searchText) || re.test(cmdText) || re.test(warnText)) {
        return rule;
      }
    } catch {}
  }
  return null;
}

function _shellTokens(segment) {
  const matches = String(segment || '').match(/"[^"]*"|'[^']*'|[^\s]+/g) || [];
  return matches.map(token => token.replace(/^(['"])([\s\S]*)\1$/, '$2'));
}

function _extractFindExecSegments(command) {
  const text = String(command || '');
  const segments = [];
  let idx = 0;
  while ((idx = text.indexOf('-exec', idx)) >= 0) {
    const after = text.slice(idx + 5).trim();
    const endMatch = after.match(/(?:\\;|\s;\s|\s\+(?:\s|$))/);
    const end = endMatch ? endMatch.index : Math.min(after.length, 240);
    const segment = after.slice(0, end).trim();
    if (segment) segments.push(segment);
    idx += 5;
  }
  return segments;
}

function _isReadOnlyFindExecSegment(segment) {
  const tokens = _shellTokens(segment).filter(Boolean);
  if (!tokens.length) return false;
  const tool = tokens[0].split('/').pop().toLowerCase();
  const unsafeTokens = /(^|[\s;&|])(?:sh|bash|zsh|fish|python|python3|node|ruby|perl|osascript|rm|mv|cp|chmod|chown|touch|mkdir|rmdir|truncate|tee|dd|curl|wget)\b/i;
  if (unsafeTokens.test(segment)) return false;
  if (/[<>]/.test(segment)) return false;

  const readOnlyTools = new Set(['cat', 'head', 'tail', 'grep', 'rg', 'wc', 'stat', 'file', 'ls']);
  if (readOnlyTools.has(tool)) return true;

  if (tool === 'sed') {
    if (tokens.some(t => /^-.*i/.test(t) || t === '--in-place')) return false;
    if (!tokens.some(t => t === '-n' || /^-n[a-zA-Z]*$/.test(t))) return false;
    const expressions = tokens.slice(1).filter(t =>
      t !== '-n'
      && !/^-n[a-zA-Z]*$/.test(t)
      && t !== '{}'
      && !/^\{\}\+?$/.test(t)
      && !/^--/.test(t)
    );
    return expressions.length > 0
      && expressions.every(expr => /^(\d+|\$)?(,(\d+|\$))?[pP]$/.test(expr));
  }

  return false;
}

function classifyFindExecPolicy(command) {
  const cmd = String(command || '');
  if (!/\bfind\b[\s\S]*\s-exec\s/.test(cmd)) return null;
  const segments = _extractFindExecSegments(cmd);
  if (!segments.length) {
    return {
      decision: 'escalate',
      reasoning: 'find -exec could not be parsed safely (heuristic)',
      riskLevel: 'high',
      policyFinal: true,
      ruleLabel: 'find -exec needs review',
      ruleDescription: 'find -exec must expose a read-only nested command before one-shot approval',
    };
  }
  if (segments.every(_isReadOnlyFindExecSegment)) {
    return {
      decision: 'approve',
      reasoning: 'find -exec only runs read-only file inspection commands (heuristic)',
      riskLevel: 'low',
      policyFinal: true,
      ruleLabel: 'find -exec read-only inspection',
      rulePattern: String.raw`\bfind\b[\s\S]*\s-exec\s+(sed\s+-n|cat|head|tail|grep|rg|wc|stat|file|ls)\b`,
      ruleDescription: 'One-shot approve find -exec only when every nested command is read-only file inspection',
    };
  }
  return {
    decision: 'escalate',
    reasoning: 'find -exec can run arbitrary commands; nested command is not proven read-only (heuristic)',
    riskLevel: 'high',
    policyFinal: true,
    ruleLabel: 'find -exec needs review',
    ruleDescription: 'Do not auto-approve find -exec unless every nested command is read-only',
  };
}

// Build a readable TITLE + grouping SIGNATURE for an escalation from its command
// context. Escalations were being stored as "Bash command" with an empty signature,
// so the Permission UI couldn't tell them apart or group them. We strip a leading
// run of `export VAR=… &&` / `VAR=…` env assignments (they carry credentials and
// aren't the operation being judged) so the title shows the ACTUAL command
// (`aws eks update-kubeconfig …`), and we normalize args to placeholders for a
// stable group key.
function _escalationCommandText(context) {
  let cmd = String((context && context.command) || '').trim();
  if (!cmd) {
    const lines = String((context && context.fullContext) || '')
      .split('\n').map((l) => l.trim()).filter(Boolean);
    cmd = lines.find((l) => !/^(do you want|would you like|❯|›|>|\d+\.\s|esc to|ctrl\+e|bash command|warning|this command|⏺|●)/i.test(l)) || '';
  }
  return cmd;
}
// Leading FRAMING segments are not the operation being judged — strip a leading run
// of them so the title/signature show the ACTUAL command. Three kinds, separated by
// `&&` / `;` / newline:
//   - env assignments (`export VAR=…` / `VAR=…`) — carry credentials, fragment groups.
//   - `cd <path>` — navigation; the long worktree path otherwise eats the 120-char
//     title budget AND collapses every `cd …` escalation into one group keyed "cd"
//     with a dangerously broad `Bash(cd:*)` suggested rule.
//   - pure `echo "…"` banners — section labels the agent prints, not actions.
// Guarded against stripping to empty (a bare `cd x` / `echo x` keeps itself).
const _FRAMING_PREFIX_RES = [
  /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s&;|]+)\s*(?:&&|;|\n)+\s*/,
  /^cd\s+(?:"[^"]*"|'[^']*'|[^\s&;|]+)\s*(?:&&|;|\n)+\s*/,
  /^echo\s+(?:"[^"]*"|'[^']*'|[^&;|\n]+?)\s*(?:&&|;|\n)+\s*/,
];
function _stripFramingPrefix(cmd) {
  let out = String(cmd || '').trim();
  for (let i = 0; i < 16; i++) {
    let matched = false;
    for (const re of _FRAMING_PREFIX_RES) {
      const m = out.match(re);
      if (m) { out = out.slice(m[0].length).trim(); matched = true; break; }
    }
    if (!matched) break;
  }
  return out || String(cmd || '').trim();
}
function escalationCommandParts(context) {
  const raw = _escalationCommandText(context);
  const op = _stripFramingPrefix(raw);
  const title = op.replace(/\s+/g, ' ').slice(0, 120).trim();
  const signature = normalizeCommandSignature(context && context.toolName, op)
    || normalizeCommandSignature(context && context.toolName, raw);
  return { title, signature };
}
// @a4-epilogue-begin
srv.$provide({
  get _lifecyclePtyWriter() { return _lifecyclePtyWriter; }, set _lifecyclePtyWriter(v) { _lifecyclePtyWriter = v; },
  get setLifecyclePtyWriter() { return setLifecyclePtyWriter; },
  get setApprovalAdmissionRecorder() { return setApprovalAdmissionRecorder; },
  get setApprovalRuleAuditRecorder() { return setApprovalRuleAuditRecorder; },
  get _recordRuleAudit() { return _recordRuleAudit; }, get _recordAdmission() { return _recordAdmission; },
  get _approvalPolicy() { return _approvalPolicy; },
  get evaluateApprovalBlocklist() { return evaluateApprovalBlocklist; },
  get getApprovalBlocklistPolicyRevision() { return getApprovalBlocklistPolicyRevision; },
  get setPermissionPolicySnapshotReader() { return setPermissionPolicySnapshotReader; },
  get APPROVE_DELAY_MS() { return APPROVE_DELAY_MS; },
  get APPROVAL_DURABLE_ANSWER_ENABLED() { return APPROVAL_DURABLE_ANSWER_ENABLED; },
  get APPROVAL_REPEAT_ESCALATE_ENABLED() { return APPROVAL_REPEAT_ESCALATE_ENABLED; },
  get APPROVAL_REPEAT_MAX() { return APPROVAL_REPEAT_MAX; },
  get APPROVAL_REPEAT_WINDOW_MS() { return APPROVAL_REPEAT_WINDOW_MS; },
  get setApprovalExecutionSettingReader() { return setApprovalExecutionSettingReader; },
  get _approvalRepeatEscalationHandler() { return _approvalRepeatEscalationHandler; }, set _approvalRepeatEscalationHandler(v) { _approvalRepeatEscalationHandler = v; },
  get setApprovalRepeatEscalationHandler() { return setApprovalRepeatEscalationHandler; },
  get _approvalVolumeNoticeHandler() { return _approvalVolumeNoticeHandler; }, set _approvalVolumeNoticeHandler(v) { _approvalVolumeNoticeHandler = v; },
  get setApprovalVolumeNoticeHandler() { return setApprovalVolumeNoticeHandler; },
  get APPROVAL_VOLUME_NOTICE_ENABLED() { return APPROVAL_VOLUME_NOTICE_ENABLED; },
  get _volumeNoticeThresholdCrossed() { return _volumeNoticeThresholdCrossed; },
  get getRepeatApprovalState() { return getRepeatApprovalState; },
  get _settingBoolean() { return _settingBoolean; },
  get _hostContractMismatchLoggedAt() { return _hostContractMismatchLoggedAt; },
  get _requestHeadlessSnapshot() { return _requestHeadlessSnapshot; },
  get _currentProviderInteraction() { return _currentProviderInteraction; },
  get classifyProviderInteraction() { return classifyProviderInteraction; },
  get _recordClassifiedAdmission() { return _recordClassifiedAdmission; },
  get _optionIndexForScope() { return _optionIndexForScope; },
  get _isDurableCodexCommandLane() { return _isDurableCodexCommandLane; },
  get _approvalOptionFlagNameForScope() { return _approvalOptionFlagNameForScope; },
  get _lastApproval() { return _lastApproval; }, get DEDUP_WINDOW_MS() { return DEDUP_WINDOW_MS; },
  get _approvalBreaker() { return _approvalBreaker; },
  get _approvalDeliveryBudget() { return _approvalDeliveryBudget; },
  get _userActiveAt() { return _userActiveAt; }, get _userInputGenerations() { return _userInputGenerations; },
  get USER_BACKOFF_MS() { return USER_BACKOFF_MS; }, get _userIsDriving() { return _userIsDriving; },
  get _humanInputGeneration() { return _humanInputGeneration; },
  get parseApprovalContext() { return parseApprovalContext; },
  get hasComposerStatusFooter() { return hasComposerStatusFooter; },
  get isLiveApprovalPrompt() { return isLiveApprovalPrompt; },
  get isPlanApprovalPrompt() { return isPlanApprovalPrompt; },
  get planCardFingerprint() { return planCardFingerprint; },
  get cardTextFingerprint() { return cardTextFingerprint; },
  get normalizeCommandSignature() { return normalizeCommandSignature; },
  get isSafeRegex() { return isSafeRegex; }, get findMatchingRule() { return findMatchingRule; },
  get classifyFindExecPolicy() { return classifyFindExecPolicy; },
  get escalationCommandParts() { return escalationCommandParts; },
}, 'lfffffcccccccccflflfcfffcfffffffcccccccfffffffffffff');
}; // @a4-epilogue-end
