'use strict';
const crypto = require('node:crypto'); const { finalizationRemainingWork } = require('./finalization-receipt');
const {
  isSuccessfulVerificationToolCall,
  isVerificationToolCall,
  normalizeToolCallEvidence,
} = require('./acceptance-contract');
const {
  RequirementStatus,
  parseObjectiveContract,
} = require('./goal/objective-contract');
const { RequirementVerdict } = require('./goal/goal-state');
const { evaluateDurableRequirementEvidence } = require('./goal/completion-evaluator');
const { EVIDENCE_CLASS_TOOL_NAMES } = require('./evidence-class-tools');

const MAX_REQUIREMENTS = 7;
// Quantified/enumerated asks ("all", "both", "every", "each", or
// an explicit "N tabs/files/tables/...") become `kind:'coverage'` requirements
// carrying the noun phrase and quantifier as `set`. Conservative on purpose —
// only these clear shapes are recognized; everything else keeps today's
// plain sentence/bullet shape (additive `kind` field only).
const QUANTIFIER_WORD_RE = /\b(all|both|every|each)\b\s+([a-z][a-z0-9 '/-]{0,60}?)(?=[:.,;!?]|\s+(?:and|or|but)\b|$)/i;
const QUANTIFIER_COUNT_RE = /\b(\d+)\s+(tabs?|files?|tables?|sheets?|items?|rows?|columns?|records?|documents?|pages?|tests?|reports?|accounts?|users?|folders?|scripts?)\b/i;

function detectQuantifiedSet(text = '') {
  const value = String(text || '');
  const wordMatch = value.match(QUANTIFIER_WORD_RE);
  if (wordMatch) {
    const name = wordMatch[2].trim();
    if (name) return { name, quantifier: wordMatch[1].toLowerCase(), size: null };
  }
  const countMatch = value.match(QUANTIFIER_COUNT_RE);
  if (countMatch) {
    const name = countMatch[2].trim();
    const size = parseInt(countMatch[1], 10);
    if (name && Number.isFinite(size)) return { name, quantifier: 'N', size };
  }
  return null;
}

// Evaluated at call time (never module top level) so tests can flip the
// env var in before/after without reloading the module.
function isAskCoverageEnabled() {
  return process.env.MEMDA_ASK_COVERAGE !== '0';
}

// Same flag as the harness-side transient retry — one
// switch turns the whole transient-failure story on/off.
function isTransientRetryEnabled() {
  return process.env.MEMDA_TOOL_TRANSIENT_RETRY !== '0';
}

// Gates the workspace-scope freshness rule inside
// isEvidenceFresh — the ONE narrow, requirement-scoped replacement for the
// blanket-override apparatus a code review rejected (deterministicEvidenceAffirms
// / reconcileAuditWithVerification, both deleted from finalization-service.js).
// Evaluated at call time (never cached at module top level) so tests can flip
// the env var in before()/after() without reloading the module. Default ON —
// never flip the comparison to `=== '1'`.
function isEvidencePrecedenceEnabled() {
  return process.env.MEMDA_EVIDENCE_PRECEDENCE !== '0';
}

// The SAME proximity window explicitlyDeclaresUnresolved already
// scoped a trigger phrase ("blocked", "could not", ...) into — reused here so
// a requirement's unresolved declaration is only read as a transient-shaped
// excuse when the excuse text sits right next to the disclaiming language,
// not merely somewhere in the final answer.
const TRANSIENT_EXCUSE_RE = /sandbox|permission error|token cache|rate.?limit|timed?.?out|temporar/i;

function extractRequirements(taskText = '', { existing = [] } = {}) {
  const text = String(taskText || '').trim();
  if (!text) return existing.length ? existing : [];
  const coverageEnabled = isAskCoverageEnabled();
  const bullets = text
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
    .filter((line) => line.length > 0);
  const usedBullets = bullets.length > 1;
  const source = mergeOrphanMarkers(
    usedBullets ? bullets : splitSentenceRequirements(text)
  ).filter(isAnswerableRequirement);
  const requirements = source.slice(0, MAX_REQUIREMENTS).map((item, index) => {
    const base = {
      id: `req_${hash(`${index}:${item}`).slice(0, 8)}`,
      text: item,
      status: 'open',
      evidenceRefs: [],
    };
    if (!coverageEnabled) return base;
    const set = detectQuantifiedSet(item);
    if (set) return { ...base, kind: 'coverage', set };
    return { ...base, kind: usedBullets ? 'bullet' : 'sentence' };
  });
  if (source.length > MAX_REQUIREMENTS) {
    const tail = source.slice(MAX_REQUIREMENTS);
    if (coverageEnabled) {
      // Never merge the tail into one requirement — a truncation marker
      // forces applicable:true and blocks a clean "all met" verdict instead.
      requirements.push({
        id: `req_${hash(tail.join('\n')).slice(0, 8)}`,
        text: `${tail.length} further requirements (truncated)`,
        status: 'open',
        evidenceRefs: [],
        kind: 'coverage',
        truncatedCount: tail.length,
      });
    } else {
      requirements.push({
        id: `req_${hash(tail.join('\n')).slice(0, 8)}`,
        text: tail.join('; '),
        status: 'open',
        evidenceRefs: [],
      });
    }
  }
  return requirements;
}

// A requirement with zero content tokens can never be matched by any
// evidence (see contentTokens/entriesForRequirement) — it would be
// permanently not_done. Such requirements must never be emitted.
function isAnswerableRequirement(text = '') {
  return contentTokens(text).size > 0 && !isContinuationInstruction(text);
}

// Bare list markers ("1.", "2)", "-", "*") that survive sentence-splitting
// (because the marker's trailing period looks like a sentence end) carry no
// content of their own. Re-join each orphan marker onto the clause that
// follows it instead of dropping it or emitting it as its own requirement.
function mergeOrphanMarkers(parts = []) {
  const cleaned = (parts || []).map((raw) => String(raw || '').trim()).filter(Boolean);
  const result = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const part = cleaned[i];
    if (isOrphanMarker(part) && i + 1 < cleaned.length) {
      result.push(`${part} ${cleaned[i + 1]}`.trim());
      i += 1;
    } else {
      result.push(part);
    }
  }
  return result;
}

function isOrphanMarker(text = '') {
  return /^(?:[-*]|\d+[.)])$/.test(String(text || '').trim());
}

// Turn the model's own update_todos plan into completion requirements. Only
// pending/in_progress items are unfinished work — completed/blocked items are
// dropped (blocked is the model's own explicit "not doing this now" signal,
// same as explicitlyDeclaresUnresolved for prompt-derived requirements).
function todosToRequirements(todos = []) {
  return (todos || [])
    .filter((todo) => todo && (todo.status === 'pending' || todo.status === 'in_progress'))
    .map((todo, index) => ({
      id: `todo_${hash(`${index}:${todo.id || ''}:${todo.content || todo.text || ''}`).slice(0, 8)}`,
      text: String(todo.content || todo.text || '').trim(),
      status: 'open',
      evidenceRefs: [],
      fromTodo: true,
    }))
    .filter((requirement) => requirement.text);
}

function splitSentenceRequirements(text) {
  const parts = String(text || '')
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : [String(text || '').trim()].filter(Boolean);
}

class EvidenceLedger {
  constructor({ now = () => new Date().toISOString() } = {}) {
    this.now = now;
    this.entries = [];
    this.editTimes = new Map();
    // Run-local monotonic workspace revision. Starts at 0;
    // incremented ONLY when a successful edit-kind entry is recorded (see
    // recordTool below). MAIN already has a git-derived revision concept
    // (goal/workspace-revision.js, goal/goal-state.js's
    // createVerificationResult.workspaceRevision) but that path shells out to
    // git per capture and is wired to the durable-goal subsystem, not this
    // ledger — reusing it here would mean an async git snapshot on every
    // synchronous recordTool() call in the hot per-tool-call loop. A
    // ledger-local counter gives the SAME "did a successful edit happen
    // since this evidence was observed" answer at zero cost, so it is used
    // here instead; the field is still named `observedRevision` to keep the
    // vocabulary aligned with the goal subsystem's field.
    this.revision = 0;
  }

  recordTool(call = {}, result = {}, metadata = {}) {
    const normalized = normalizeToolCallEvidence(call, result);
    const entry = classifyToolEvidence(normalized, {
      ...metadata,
      timestamp: metadata.timestamp || this.now(),
      index: this.entries.length,
    });
    // Bump the revision BEFORE stamping this entry so a successful edit's
    // own entry carries the NEW revision it just created — later freshness
    // checks (isEvidenceFresh) compare an entry's observedRevision against
    // ledger.revision AT READ TIME, so any evidence recorded before this edit
    // (observedRevision < the edit's revision) reads as stale, and this edit
    // (and anything recorded after it, until the next successful edit) reads
    // as fresh. Only a PASSING edit-kind entry counts — a failed edit_file
    // call changed nothing.
    if (entry.kind === 'edit' && entry.pass === true) this.revision += 1;
    entry.observedRevision = this.revision;
    this.entries.push(entry);
    if (entry.kind === 'edit') {
      for (const file of entry.files) this.editTimes.set(file, entry.timestamp);
    }
    return entry;
  }

  entriesForRequirement(requirement = {}, { authoritativeOnly = true } = {}) {
    const requirementTokens = contentTokens(requirement.text);
    return this.entries.filter((entry) => {
      if (!entry.pass || (authoritativeOnly && !entry.authoritative)) return false;
      if (isEvidenceStale(entry, this)) return false;
      if (entry.files.length > 0) {
        const text = String(requirement.text || '').toLowerCase();
        return entry.files.some((file) => text.includes(file.toLowerCase()));
      }
      const evidenceTokens = contentTokens([
        entry.tool,
        entry.detail?.command,
        entry.detail?.artifactRef,
        entry.detail?.summary,
      ].filter(Boolean).join(' '));
      return [...requirementTokens].some((token) => evidenceTokens.has(token));
    });
  }

  snapshot() {
    return this.entries.map((entry) => ({ ...entry, files: [...entry.files] }));
  }

  // Ground truth for coverage requirements is harvested from tool
  // results, never from the model's prose. `source` should be the most
  // stable identifier available (e.g. a spreadsheet id) — see coveredVerdict.
  recordInventory(source, items = [], at) {
    const cleanItems = (items || []).map((item) => String(item)).filter(Boolean);
    const entry = {
      id: `inv_${hash(`${this.entries.length}:${source}:${cleanItems.join(',')}`).slice(0, 10)}`,
      kind: 'inventory',
      source: String(source || ''),
      items: cleanItems,
      at: at || this.now(),
      observedRevision: this.revision,
    };
    this.entries.push(entry);
    return entry;
  }

  recordRead(tool, target, { range, at } = {}) {
    const entry = {
      id: `read_${hash(`${this.entries.length}:${tool}:${target}:${range || ''}`).slice(0, 10)}`,
      kind: 'read',
      tool: String(tool || ''),
      target: String(target || ''),
      ...(range ? { range: String(range) } : {}),
      at: at || this.now(),
      observedRevision: this.revision,
    };
    this.entries.push(entry);
    return entry;
  }

  // Smallest-viable attempt-count evidence for "Blocked" discipline —
  // the orchestrator's existing recordCompletionEvidence hook calls this for
  // every FAILED tool result. `targetHash` should distinguish materially
  // different attempt shapes (e.g. a hash of the call's input) so retrying
  // the identical call twice doesn't masquerade as two distinct attempts.
  recordToolFailure(tool, targetHash, transient, at) {
    const entry = {
      id: `fail_${hash(`${this.entries.length}:${tool}:${targetHash}:${transient}`).slice(0, 10)}`,
      kind: 'tool_failure',
      tool: String(tool || ''),
      targetHash: String(targetHash || ''),
      transient: Boolean(transient),
      at: at || this.now(),
      observedRevision: this.revision,
    };
    this.entries.push(entry);
    return entry;
  }
}

// Count of DISTINCT transient tool_failure attempts recorded so far
// (by targetHash) — "distinct" so a raw retry of the identical call never
// counts as two attempts of a different shape.
function countDistinctTransientFailures(ledger) {
  const entries = (ledger && ledger.entries) || [];
  const hashes = new Set();
  for (const entry of entries) {
    if (entry.kind === 'tool_failure' && entry.transient) hashes.add(entry.targetHash || entry.id);
  }
  return hashes.size;
}

// Binds each recorded `inventory` entry to at most one coverage
// requirement, using the SAME normalized-substring-match convention already
// used by entriesForRequirement's file-evidence path (line ~186-188): lower-
// case the requirement text, check `.includes(source)`. An inventory's
// `source` is the identifier passed to recordInventory (e.g. a spreadsheet
// id/url token) — when that token appears in exactly one coverage
// requirement's text, the inventory is scoped to that requirement only. Zero
// matches (nothing names it) or more than one match (ambiguous — could be
// any of several requirements) both fall back to the legacy behavior: the
// inventory stays in the global pool, in-scope for every coverage
// requirement. This never removes coverage that would have counted before
// (no fabricated coverage risk) — it only narrows an inventory's scope when
// the binding is unambiguous.
function resolveInventoryBindings(coverageRequirements, ledger) {
  const entries = (ledger && ledger.entries) || [];
  const inventories = entries.filter((entry) => entry.kind === 'inventory');
  const bindings = new Map();
  for (const inv of inventories) {
    const source = String(inv.source || '').trim().toLowerCase();
    if (!source) {
      bindings.set(inv.id, null);
      continue;
    }
    const matches = coverageRequirements.filter((requirement) => (
      String(requirement.text || '').toLowerCase().includes(source)
    ));
    bindings.set(inv.id, matches.length === 1 ? matches[0] : null);
  }
  return bindings;
}

// Resolves a coverage requirement's item set from whatever
// `inventory` entries have been observed so far, and marks each item covered
// when a `read` entry names it (bare item name, or `SOURCE:ITEM`). No
// resolvable inventory at all ⇒ unknown:true — the requirement stays
// unproven-but-not-failed (cannot_verify), never a false failure.
// `bindings` (optional, from resolveInventoryBindings) narrows which
// inventory entries are in-scope for THIS requirement: an inventory bound to
// a *different* requirement is excluded; an unbound (global, value `null`)
// or unmapped inventory stays in-scope for every requirement — the legacy
// behavior this preserves when no bindings map is supplied at all (direct
// callers/tests that predate it keep working unchanged).
function coverageVerdict(requirement, ledger, bindings = null) {
  const entries = (ledger && ledger.entries) || [];
  const inventories = entries.filter((entry) => {
    if (entry.kind !== 'inventory') return false;
    if (!bindings) return true;
    const bound = bindings.has(entry.id) ? bindings.get(entry.id) : null;
    return bound === null || bound === requirement;
  });
  if (!inventories.length) return { covered: [], missing: [], unknown: true };
  const reads = entries.filter((entry) => entry.kind === 'read');
  const covered = [];
  const missing = [];
  for (const inv of inventories) {
    for (const rawItem of inv.items || []) {
      const item = String(rawItem);
      const scoped = `${inv.source}:${item}`;
      const isRead = reads.some((read) => {
        const target = String(read.target || '');
        return target === item || target === scoped || target.endsWith(`:${item}`);
      });
      (isRead ? covered : missing).push(item);
    }
  }
  return { covered, missing, unknown: false };
}

// Summarizes an auditCompletion() result's coverage-kind requirements for the
// completion_audit journal event payload. Returns null when the requirement
// set had no coverage-kind entries at all (the common case — most turns
// carry no enumerated ask).
function summarizeCoverage(auditResult) {
  if (!auditResult) return null;
  const all = [...(auditResult.met || []), ...(auditResult.unproven || [])];
  const coverageEntries = all.filter((entry) => entry.requirement && entry.requirement.kind === 'coverage');
  if (!coverageEntries.length) return null;
  let covered = 0;
  let unknown = 0;
  let truncatedCount = 0;
  const missing = [];
  for (const entry of coverageEntries) {
    if (entry.requirement.truncatedCount != null) {
      truncatedCount += entry.requirement.truncatedCount;
      continue;
    }
    if (entry.verdict === 'cannot_verify') { unknown += 1; continue; }
    if (entry.verdict === 'not_done') { missing.push(...(entry.missing || [])); continue; }
    if (entry.verdict === 'met') covered += (entry.evidence || []).length;
  }
  return {
    requirements: all.length,
    coverageReqs: coverageEntries.length,
    covered,
    missing,
    unknown,
    truncatedCount,
  };
}

function classifyToolEvidence(call = {}, metadata = {}) {
  const name = String(call.name || call.tool || '');
  const input = call.input || call.args || {};
  const result = call.result || {};
  const files = extractFiles(name, input, result);
  const pass = call.ok === true || isSuccessfulVerificationToolCall(call);
  let kind = 'shell_output';
  let authoritative = false;
  if (['edit_file', 'write_file', 'multi_edit', 'apply_patch'].includes(name)) {
    kind = 'edit';
  } else if (isVerificationToolCall(call)) {
    kind = verificationKind(name, input);
    authoritative = pass;
  }
  const artifactRef = extractArtifactRef(result);
  if (pass && isExternalAction(name, input, result) && artifactRef) {
    kind = 'external_action';
    authoritative = true;
  }
  if (Array.isArray(result?.diagnostics) || result?._lsp || Array.isArray(result?._diagnostics)) {
    kind = 'lsp_clean';
    authoritative = pass && !diagnosticsHaveErrors(result);
  }
  return {
    id: `ev_${hash(`${metadata.index || 0}:${name}:${JSON.stringify(input).slice(0, 1000)}`).slice(0, 10)}`,
    kind,
    tool: name,
    pass,
    authoritative,
    files,
    timestamp: metadata.timestamp || new Date().toISOString(),
    transcriptRef: metadata.transcriptRef || metadata.pointer || '',
    detail: {
      command: input.command || '',
      exitCode: result.exitCode ?? result.exit_code ?? null,
      error: result.error || call.error || '',
      artifactRef,
      summary: result.summary || result.message || '',
    },
  };
}

function auditCompletion(requirements = [], ledger = new EvidenceLedger(), {
  finalAnswer = '',
  maxUnproven = 0,
  todos = [],
} = {}) {
  const unresolvedText = String(finalAnswer || '').toLowerCase();
  const effectiveRequirements = [...(requirements || []), ...todosToRequirements(todos)];
  const triggerOffsets = findTriggerOffsets(unresolvedText);
  const distinctiveTokenSets = computeDistinctiveTokenSets(effectiveRequirements);
  // Bind inventories to a single coverage requirement where the
  // requirement's own text unambiguously names the inventory's source.
  const coverageRequirements = effectiveRequirements.filter((requirement) => (
    requirement.kind === 'coverage' && requirement.set && requirement.truncatedCount == null
  ));
  const inventoryBindings = resolveInventoryBindings(coverageRequirements, ledger);
  const unproven = [];
  const met = [];
  for (let i = 0; i < effectiveRequirements.length; i += 1) {
    const requirement = effectiveRequirements[i];
    if (requirement.status === 'blocked') {
      unproven.push({ requirement, verdict: 'not_done', why: 'requirement is blocked' });
      continue;
    }
    const unresolvedWindow = findUnresolvedDeclarationWindow(requirement, unresolvedText, {
      distinctiveTokens: distinctiveTokenSets[i],
      triggerOffsets,
    });
    if (unresolvedWindow !== null) {
      // A first-strike surrender is not yet earned "Blocked". When the
      // disclaiming text itself is transient-shaped (sandbox/auth/rate-limit/
      // timeout-looking) AND the ledger shows fewer than 2 distinct failed
      // attempts, the requirement is still not_done — but labeled
      // premature_surrender so redrive can treat it as model-actionable
      // (existing winnability caps; no new redrive trigger added here).
      // Degrade rule: anything short of BOTH conditions leaves
      // the legacy why text untouched.
      if (
        isTransientRetryEnabled()
        && TRANSIENT_EXCUSE_RE.test(unresolvedWindow)
        && countDistinctTransientFailures(ledger) < 2
      ) {
        unproven.push({
          requirement,
          verdict: 'not_done',
          why: 'premature_surrender: the final answer declares this requirement unresolved citing a transient-looking failure with fewer than 2 recorded attempts',
        });
      } else {
        unproven.push({ requirement, verdict: 'not_done', why: 'the final answer declares this requirement unresolved' });
      }
      continue;
    }
    if (requirement.kind === 'coverage') {
      if (requirement.truncatedCount != null) {
        // The truncation marker itself is never "met" — it exists to
        // block a clean, fully-verified verdict whenever MAX_REQUIREMENTS
        // dropped real content.
        unproven.push({
          requirement,
          verdict: 'not_done',
          why: `${requirement.truncatedCount} further requirements were truncated and cannot be confirmed met`,
        });
        continue;
      }
      if (requirement.set) {
        const cv = coverageVerdict(requirement, ledger, inventoryBindings);
        if (cv.unknown) {
          // No resolvable inventory ⇒ cannot_verify, NOT not_done — but
          // cannot_verify belongs in `unproven` (matching the verdict-truth
          // chain's convention: finalization-service's onlyCannotVerify door
          // reads from `unproven`, never `met`). This is what makes an
          // unresolved coverage ask degrade to notApplicable/
          // delivered_unverified instead of either a false failure (blocking
          // ok:false) OR a false pass (ok:true with nothing actually proven).
          unproven.push({
            requirement,
            verdict: 'cannot_verify',
            why: "No observed inventory resolves this coverage requirement's item set.",
          });
        } else if (cv.missing.length > 0) {
          unproven.push({
            requirement,
            verdict: 'not_done',
            why: `missing coverage: ${cv.missing.join(', ')}`,
            missing: cv.missing,
          });
        } else {
          met.push({ requirement, verdict: 'met', evidence: cv.covered });
        }
        continue;
      }
    }
    if (requirement.fromTodo) {
      // A todo-derived requirement is the model's own open plan item — it is
      // only proven by completion (dropped from currentTodos) or by an
      // explicit blocked/unresolved declaration above. There is no evidence
      // substitute: unlike prompt-derived requirements, "a test passed" does
      // not tell us the model actually finished this specific plan item.
      unproven.push({ requirement, verdict: 'not_done', why: 'plan item is still pending/in_progress' });
      continue;
    }
    const evidence = typeof ledger.entriesForRequirement === 'function'
      ? ledger.entriesForRequirement(requirement)
      : (ledger.entries || []).filter((entry) => entry.pass && entry.authoritative);
    if (evidence.length > 0) {
      const external = evidence.find((entry) => entry.kind === 'external_action');
      met.push({
        requirement,
        verdict: external ? 'evidence_cited' : 'proven',
        evidence: evidence.map((entry) => entry.id),
        ...(external ? { artifactRef: external.detail?.artifactRef || '' } : {}),
      });
    } else {
      const attempted = typeof ledger.entriesForRequirement === 'function'
        ? ledger.entriesForRequirement(requirement, { authoritativeOnly: false })
        : [];
      if (attempted.length > 0) {
        met.push({
          requirement,
          verdict: 'cannot_verify',
          evidence: attempted.map((entry) => entry.id),
          caveat: 'Memda recorded an attempt but has no authoritative verification class for it.',
        });
      } else {
        unproven.push({ requirement, verdict: 'not_done', why: 'no matching work or evidence was recorded' });
      }
    }
  }
  return {
    ok: unproven.length === 0 || unproven.length <= maxUnproven,
    met,
    unproven,
    // False only when there was nothing to check at all — no prompt-derived
    // requirements survived extraction AND no todos were supplied. Callers
    // (finalization-service's gate) use this to distinguish "nothing to
    // adjudicate" from "adjudicated and passed".
    applicable: effectiveRequirements.length > 0,
  };
}

// Durable-goal audit is deliberately a one-way proposal surface. It can
// identify that evaluation should continue or that a no-progress policy may
// block, but it can never pronounce a goal complete. Completion authority
// remains solely in goal/completion-evaluator after finalization and
// verification facts have been collected at the current workspace revision.
function auditDurableCompletion({
  goalId,
  contract: rawContract,
  durableEvidence,
  workspaceRevision,
  noProgress = false,
} = {}) {
  const contract = parseObjectiveContract(rawContract);
  if (!Number.isSafeInteger(workspaceRevision) || workspaceRevision < 0) {
    throw new TypeError('workspaceRevision must be a non-negative safe integer');
  }
  if (typeof noProgress !== 'boolean') throw new TypeError('noProgress must be boolean');

  const currentRequirements = contract.requirements.filter((requirement) => (
    requirement.status === RequirementStatus.CURRENT
  ));
  const requirementResults = evaluateDurableRequirementEvidence({
    goalId,
    contract,
    durableEvidence,
    revision: workspaceRevision,
    verification: null,
  });
  const unsatisfiedRequirementIds = requirementResults
    .filter((item) => item.verdict !== RequirementVerdict.SATISFIED)
    .map((item) => item.requirementId);
  const currentIds = new Set(currentRequirements.map((requirement) => requirement.requirementId));
  const evidenceIds = new Set(requirementResults
    .filter((item) => currentIds.has(item.requirementId))
    .flatMap((item) => item.evidenceIds));

  let reason = 'requires_completion_evaluator';
  if (noProgress) reason = 'no_progress';
  else if (contract.residualText.length > 0) reason = 'residual_objective_text';
  else if (unsatisfiedRequirementIds.length > 0) reason = 'requirements_unsatisfied';
  return Object.freeze({
    action: noProgress ? 'block' : 'continue',
    reason,
    contractVersion: contract.contractVersion,
    workspaceRevision,
    unsatisfiedRequirementIds: Object.freeze(unsatisfiedRequirementIds),
    evidenceIds: Object.freeze([...evidenceIds].sort()),
  });
}

function buildCompletionAuditNudge(audit = {}) {
  const first = (audit.unproven || [])[0];
  if (!first) return '';
  if (first.requirement?.fromTodo) {
    const todoTexts = (audit.unproven || [])
      .filter((item) => item.requirement?.fromTodo)
      .slice(0, 5)
      .map((item) => item.requirement.text);
    return `<system-reminder>Your plan still has unfinished items: ${todoTexts.join('; ')}. Continue with the next item using tools; call update_todos to mark items completed as you finish. Do not hand back while items remain unless genuinely blocked — if blocked, say so explicitly and name the blocker.</system-reminder>`;
  }
  return `<system-reminder>Completion audit: treat completion as unproven. Requirement "${first.requirement?.text || 'unknown'}" lacks evidence: ${first.why}. Provide authoritative evidence or mark it explicitly blocked/unresolved in your final answer.</system-reminder>`;
}

// `ledger` is any object exposing `.editTimes` (Map<file,
// isoTimestamp>) and `.revision` (the run-local monotonic counter from
// EvidenceLedger) — in practice the EvidenceLedger instance itself.
//
// Two freshness regimes:
//   - FILE-scoped (entry.files non-empty): unchanged logic — stale
//     if any named file has a later edit than this entry's timestamp.
//   - WORKSPACE-scoped (entry.files empty, kind test_run/build_run): this was
//     the hole a code review flagged as a false-success path — an entry with
//     no files list "vacuously" returned not-stale forever, so a test that
//     passed on turn 2 kept "affirming" a run through 6 more turns of edits.
//     A fileless authoritative test/build run observed the WHOLE workspace at
//     record time, so it is fresh only while the ledger's revision has not
//     advanced past what this entry observed (i.e. no successful edit has
//     landed since). Gated by MEMDA_EVIDENCE_PRECEDENCE: default ON applies
//     the revision check; flag OFF restores the LEGACY pre-fix reading
//     (fileless == never stale — the known hole). The flag is a rollout
//     escape hatch: flipping it off must land on the behaviour that shipped
//     before this change, never on a third, stricter mode that has run nowhere —
//     an incident rollback that REMOVED the only mitigation for the measured
//     false-failure mode would make the incident worse, not safer.
//     The flag-off test in coding-evidence-precedence.test.js doubles as the
//     negative control: with the flag off, the stale-test scenario must
//     re-reproduce the original defect.
//   - Every other fileless kind (verification/screenshot/url_check/etc.) is
//     out of the scope and keeps the pre-existing "never stale" reading.
function isEvidenceFresh(entry = {}, ledger = {}) {
  const editTimes = ledger.editTimes instanceof Map ? ledger.editTimes : new Map();
  if (entry.files && entry.files.length > 0) {
    const ts = Date.parse(entry.timestamp) || 0;
    return !entry.files.some((file) => (Date.parse(editTimes.get(file)) || 0) > ts);
  }
  if (entry.kind === 'test_run' || entry.kind === 'build_run') {
    if (!isEvidencePrecedenceEnabled()) return true;
    const ledgerRevision = Number.isInteger(ledger.revision) ? ledger.revision : 0;
    return Number(entry.observedRevision || 0) === ledgerRevision;
  }
  return true;
}

function isEvidenceStale(entry = {}, ledger = {}) {
  return !isEvidenceFresh(entry, ledger);
}

function extractFiles(name, input = {}, result = {}) {
  const files = new Set();
  for (const key of ['file_path', 'path', 'file']) {
    if (input[key]) files.add(String(input[key]));
    if (result[key]) files.add(String(result[key]));
  }
  for (const key of ['files', 'modified', 'added', 'changedFiles']) {
    const value = result[key] || input[key];
    if (Array.isArray(value)) value.forEach((file) => file && files.add(String(file)));
  }
  return [...files];
}

function verificationKind(name, input = {}) {
  if (name === 'browser_screenshot') return 'screenshot';
  if (name === 'check_url' || name === 'url_check') return 'url_check';
  if (name === 'run_shell') {
    const command = String(input.command || '');
    if (/\b(test|jest|vitest|pytest|node --test)\b/i.test(command)) return 'test_run';
    if (/\b(build|tsc|lint|check)\b/i.test(command)) return 'build_run';
  }
  return 'verification';
}

function diagnosticsHaveErrors(result = {}) {
  const diagnostics = [
    ...(Array.isArray(result.diagnostics) ? result.diagnostics : []),
    ...(Array.isArray(result._diagnostics) ? result._diagnostics : []),
  ];
  return diagnostics.some((d) => Number(d.severity || 0) === 1 || /error/i.test(String(d.severity || d.level || '')));
}

const CONTENT_TOKEN_STOPWORDS = new Set(['about', 'after', 'before', 'could', 'from', 'have', 'into', 'should', 'that', 'their', 'there', 'these', 'this', 'using', 'with', 'would']);

// A prompt that only tells the agent to KEEP GOING names no deliverable of its
// own, so it must never become a checkable requirement.
//
// A bare "keep going" instruction was extracted as a requirement, judged
// `not_done` (nothing can ever
// prove it — there is no artifact that demonstrates "continue"), and stamped
// the turn stopped_early/completion_audit with ZERO unfinished todos. That is
// the same defect as the verification gate's, one gate later: an absence of
// checkable content rendered as a failure the model cannot act on.
//
// The test is deliberately narrow — it fires only when NOTHING substantive
// survives tokenization. "finish the auth refactor" still carries `refactor`,
// so it remains a requirement and is still audited.
const CONTINUATION_TOKENS = new Set([
  'again', 'ahead', 'carry', 'carrying', 'complete', 'completing', 'continue', 'continuing',
  'everything', 'finish', 'finished', 'finishing', 'going', 'item', 'items', 'keep', 'keeping',
  'left', 'onward', 'onwards', 'outstanding', 'pending', 'please', 'proceed', 'proceeding',
  'remainder', 'remaining', 'rest', 'resume', 'resuming', 'start', 'started', 'stuff',
  'task', 'tasks', 'thing', 'things', 'unfinished', 'where', 'work', 'working', 'works', 'your', 'yours',
]);

function isContinuationInstruction(text = '') {
  const tokens = contentTokens(text);
  // An empty token set is "no content at all", which isAnswerableRequirement
  // already rejects on its own — don't claim it here too.
  if (tokens.size === 0) return false;
  for (const token of tokens) {
    if (!CONTINUATION_TOKENS.has(token)) return false;
  }
  return true;
}

function contentTokens(value) {
  return new Set(String(value || '').toLowerCase().match(/[a-z0-9][a-z0-9._/-]{2,}/g)
    ?.map((token) => token.replace(/^.*\//, ''))
    // A token that lands at the end of a sentence carries a trailing '.'
    // (the char class below intentionally includes '.' for filenames like
    // "server.js"). Left untrimmed, the SAME word tokenizes differently
    // depending on whether it happens to end a sentence in this particular
    // mention ("pexqu." vs "pexqu") — which breaks the shared/distinctive
    // token comparison in computeDistinctiveTokenSets: two occurrences of
    // one word are treated as unrelated tokens, so a genuinely shared topic
    // word survives as "distinctive" in whichever requirement's mention
    // happened not to end a sentence. Trim trailing sentence punctuation
    // (but not interior dots, which still distinguish "server.js" from
    // "server") so repeated mentions of the same word always collapse to
    // the same token.
    .map((token) => token.replace(/[.,;:!?]+$/, ''))
    .filter((token) => token.length >= 4 && !CONTENT_TOKEN_STOPWORDS.has(token)) || []);
}

function extractArtifactRef(result = {}) {
  for (const key of ['url', 'uri', 'webUrl', 'web_url', 'documentUrl', 'document_url', 'artifactId', 'artifact_id', 'id']) {
    if (result?.[key]) return String(result[key]);
  }
  const text = typeof result === 'string' ? result : JSON.stringify(result || {});
  return text.match(/https?:\/\/[^\s"'<>]+/)?.[0] || '';
}

function isExternalAction(name, input = {}, result = {}) {
  if (result.external_action === true || result.created === true || result.sent === true || result.executed === true) return true;
  if (['mail_send', 'mail_reply', 'slack_send_message', 'calendar_create', 'reminder_create'].includes(name)) return true;
  if (name !== 'run_shell') return false;
  return /\b(?:gws|gh|fly|slack|gmail|calendar)\b.*\b(?:create|send|post|upload|deploy|publish|reply)\b/i
    .test(String(input.command || ''));
}

const UNRESOLVED_TRIGGER_RE = /\b(blocked|unresolved|could not|couldn't|not able|unable)\b/g;

// Precompute every trigger-phrase occurrence in the final answer once. Callers
// that audit multiple requirements against the same final answer should
// compute this once (see auditCompletion) and pass it through via
// options.triggerOffsets so the scan stays O(triggers + requirements) instead
// of O(triggers x requirements x answer length).
function findTriggerOffsets(finalAnswerLower = '') {
  if (!finalAnswerLower) return [];
  const offsets = [];
  const re = new RegExp(UNRESOLVED_TRIGGER_RE.source, 'g');
  let match;
  while ((match = re.exec(finalAnswerLower))) {
    offsets.push({ start: match.index, end: match.index + match[0].length });
  }
  return offsets;
}

const SENTENCE_BOUNDARY_RE = /[.!?\n]/;

// Expand outward from a trigger match to the nearest sentence boundary on
// each side (`.`, `!`, `?`, newline, or start/end of text). windowChars is a
// hard cap on how far the scan may run, so a pathological run-on sentence
// (or a stripped-punctuation blob) cannot degrade back to a raw character
// window — but the sentence boundary wins whenever it is closer than the cap.
function findSentenceBounds(text, start, end, windowChars) {
  const capStart = Math.max(0, start - windowChars);
  const capEnd = Math.min(text.length, end + windowChars);
  let sentenceStart = capStart;
  for (let i = start - 1; i >= capStart; i -= 1) {
    if (SENTENCE_BOUNDARY_RE.test(text[i])) {
      sentenceStart = i + 1;
      break;
    }
  }
  let sentenceEnd = capEnd;
  for (let i = end; i < capEnd; i += 1) {
    if (SENTENCE_BOUNDARY_RE.test(text[i])) {
      sentenceEnd = i;
      break;
    }
  }
  return { sentenceStart, sentenceEnd };
}

// A trigger phrase ("blocked", "could not", ...) only disclaims a
// requirement when it is BOTH (1) proximate — inside the sentence containing
// the trigger (capped at windowChars either side, see findSentenceBounds) —
// and (2) the matched token is distinctive: not a stopword, and not shared by
// half or more of the requirements in the current audit set (topic nouns
// like the task's own subject otherwise "match" every requirement in a long
// answer). Sentence scoping (not a raw character window) is what keeps a
// summary paragraph that namedrops every requirement from disclaiming all of
// them just because one trigger phrase sits inside it.
function explicitlyDeclaresUnresolved(
  requirement = {},
  finalAnswerLower = '',
  opts = {}
) {
  return findUnresolvedDeclarationWindow(requirement, finalAnswerLower, opts) !== null;
}

// Same scan as explicitlyDeclaresUnresolved, but returns the matched
// sentence-bounded window text (or null) instead of a bare boolean, so a
// caller can additionally test the SAME proximity window against the
// transient-excuse shape (TRANSIENT_EXCUSE_RE) without re-deriving sentence
// bounds a second time.
function findUnresolvedDeclarationWindow(
  requirement = {},
  finalAnswerLower = '',
  {
    windowChars = 400,
    distinctiveTokens = null,
    triggerOffsets = null,
  } = {}
) {
  if (!finalAnswerLower) return null;
  const tokens = distinctiveTokens || contentTokens(requirement.text);
  if (!tokens || tokens.size === 0) return null;
  const offsets = triggerOffsets || findTriggerOffsets(finalAnswerLower);
  if (offsets.length === 0) return null;
  for (const { start, end } of offsets) {
    const { sentenceStart, sentenceEnd } = findSentenceBounds(finalAnswerLower, start, end, windowChars);
    const window = finalAnswerLower.slice(sentenceStart, sentenceEnd);
    for (const token of tokens) {
      if (window.includes(token)) return window;
    }
  }
  return null;
}

// Tokens shared by half or more of the requirements in an audit set are not
// distinctive enough to anchor a proximity match (e.g. the task's own
// subject noun, repeated in every requirement). Computed once per audit.
function computeDistinctiveTokenSets(effectiveRequirements = []) {
  const tokenSets = effectiveRequirements.map((requirement) => contentTokens(requirement.text));
  const total = tokenSets.length;
  const counts = new Map();
  for (const tokens of tokenSets) {
    for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
  }
  const shared = new Set();
  for (const [token, count] of counts) {
    if (total > 0 && count > 1 && count * 2 >= total) shared.add(token);
  }
  return tokenSets.map((tokens) => new Set([...tokens].filter((token) => !shared.has(token))));
}

// Coarse evidence-class → tool-name map used by BOTH
// computeAvailableToolClasses (what THIS run's registered tools can prove)
// and evidenceClassForRequirement (what a given unproven item conceptually
// needs). Deliberately coarse — we cannot know exactly which evidence a
// free-text requirement needs, only whether the run has ANY tool capable of
// producing authoritative evidence of that rough shape. Kept as ONE exported
// const so tests can pin it instead of re-deriving the mapping.
// Which coarse evidence class a given unproven audit item needs. Only
// two classes exist today (see EVIDENCE_CLASS_TOOL_NAMES) — coverage-kind
// requirements need coverage evidence, everything else falls into the
// generic 'verification' bucket that the bug is scoped to (a plain
// "confirm it works" sentence/bullet requirement).
function evidenceClassForRequirement(item = {}) {
  return item?.requirement?.kind === 'coverage' ? 'coverage' : 'verification';
}

// Derives the set of evidence classes THIS run's registered
// tools can actually produce, from the tool definitions the loop already
// holds (each `{ name, ... }`). Reuses EVIDENCE_CLASS_TOOL_NAMES so the
// mapping lives in exactly one place.
function computeAvailableToolClasses(toolNames = []) {
  const names = new Set((toolNames || []).filter(Boolean));
  const classes = new Set();
  for (const [cls, toolList] of Object.entries(EVIDENCE_CLASS_TOOL_NAMES)) {
    if (toolList.some((name) => names.has(name))) classes.add(cls);
  }
  return classes;
}

// Registered !== runnable. computeAvailableToolClasses() above only
// looks at whether a tool is REGISTERED (present in toolNames), never at
// whether the host can actually run it (e.g. browser_screenshot registered
// but browser.headless capability unavailable). That mismatch makes an
// impossible requirement look 'provable' to assessRedriveWinnability, which
// then redrives for evidence that can never arrive — burning provider turns
// on exactly the bug class computeAvailableToolClasses was written to fix.
//
// This is the capability-aware sibling: same output shape (a Set of evidence
// classes), but delegates to host-capabilities.js's availableEvidenceClasses()
// so a tool gated by an unavailable capability contributes nothing. Async
// because capability verdicts may require a probe. computeAvailableToolClasses
// itself stays synchronous and unchanged so existing callers/tests are
// unaffected — this is an addition, not a replacement.
async function computeAvailableToolClassesWithCapabilities(toolNames = []) {
  // eslint-disable-next-line global-require
  const { availableEvidenceClasses } = require('./host-capabilities');
  return availableEvidenceClasses(toolNames);
}

// The completion audit
// redrives for evidence the loop CANNOT produce whenever verification hooks
// run exactly once, POST-loop (finalization-service.js's runVerificationHooks
// invocation). Removed the blanket non-todo rescue this comment used to
// name (reconcileAuditWithVerification, a code review found it a
// false-success door — see the comment block near isEvidencePrecedenceEnabled
// above); the underlying reason this function still exists is unchanged
// either way: a "verify it" requirement can only be satisfied by evidence
// this run's OWN tools can produce mid-loop, or by the run finishing so
// finalization's post-loop verification can run — never by a second,
// independently-timed redrive racing that same post-loop check.
//
// Returns { winnable, provable, unprovable, reason }. `reason` is one of
// 'no_tool_for_evidence' | 'finalization_supplies' | 'no_new_evidence_last_redrive' | ''.
//
// TODO-derived items are EXEMPT from this assessment entirely — they are
// never counted unprovable, never suppressed, and never appear in either
// output array. The todo gate (much higher, progress-resetting redrive cap)
// keeps its own teeth; this function does not touch it.
/**
 * Closed loop — is the "post-loop finalization will supply verification"
 * promise actually keepable RIGHT NOW?
 *
 * assessRedriveWinnability treats a verification-class requirement as
 * unprovable-by-redrive whenever finalization is configured to run
 * verification hooks (`finalizationSupplied`). That is a PREDICTION, and the
 * loop ends the turn on it. When the prediction is wrong nothing ever
 * re-enters the loop: the run finishes with the requirement unproven and the
 * model never learns. SHIELDA (arxiv 2508.07935) names this premature
 * termination on "shallow outcome checks", and prescribes closing the loop by
 * having the downstream step signal back instead of being trusted blind.
 *
 * Memda cannot signal back after the fact -- finalization runs post-loop --
 * so the promise is tested against evidence the loop ALREADY holds, before it
 * is relied on:
 *
 *   - no verifier configured  -> finalization will run nothing. Promise empty.
 *   - the ledger already holds a FRESH FAILING test/build run -> finalization
 *     does not turn a failure into a pass. The model has work to do, and it is
 *     the only actor that can do it. The agent can turn the suite red by its own
 *     change, diagnose the one-line
 *     fix, and the harness ended the turn believing finalization would settle
 *     it.
 *
 * Returns { canSupply, reason, command } -- `command` names the failing
 * verification when there is one, so the redrive nudge can be specific.
 */
function finalizationCanSupplyVerification({ hooksConfigured = false, evidenceLedger = null } = {}) {
  if (!hooksConfigured) return { canSupply: false, reason: 'no_verifier_configured', command: '' };
  const entries = Array.isArray(evidenceLedger?.entries) ? evidenceLedger.entries : [];
  const failing = entries.find((entry) => (entry.kind === 'test_run' || entry.kind === 'build_run')
    && entry.pass === false
    && isEvidenceFresh(entry, evidenceLedger));
  if (failing) {
    return {
      canSupply: false,
      reason: 'ledger_shows_failing_verification',
      command: String(failing.detail?.command || ''),
    };
  }
  return { canSupply: true, reason: '', command: '' };
}

function assessRedriveWinnability({
  unproven = [],
  ledger = null,
  priorRedriveLedgerCount = 0,
  availableToolClasses = new Set(),
  finalizationSupplied = new Set(),
} = {}) {
  const provable = [];
  const unprovable = [];
  let reason = '';
  const setReason = (value) => { if (!reason) reason = value; };

  for (const item of unproven || []) {
    if (item?.requirement?.fromTodo) continue; // exempt — todo gate's own job
    const evidenceClass = evidenceClassForRequirement(item);
    if (finalizationSupplied.has(evidenceClass)) {
      unprovable.push(item);
      setReason('finalization_supplies');
      continue;
    }
    if (!availableToolClasses.has(evidenceClass)) {
      unprovable.push(item);
      setReason('no_tool_for_evidence');
      continue;
    }
    provable.push(item);
  }

  // (iii): a prior redrive happened (signaled by a positive
  // priorRedriveLedgerCount — the ledger always has at least one entry by
  // the time a first redrive could have occurred) AND the ledger has not
  // grown since ⇒ nothing is provable this round, regardless of per-item
  // classification above. Demoting provable→unprovable here (rather than
  // skipping the loop above) keeps the per-item bookkeeping honest: an item
  // really was structurally provable, it just has no new evidence to show
  // for it yet.
  if (provable.length > 0 && ledger && priorRedriveLedgerCount > 0) {
    const grew = (ledger.entries || []).length > priorRedriveLedgerCount;
    if (!grew) {
      unprovable.push(...provable);
      provable.length = 0;
      reason = 'no_new_evidence_last_redrive';
    }
  }

  return { winnable: provable.length > 0, provable, unprovable, reason };
}

function hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

module.exports = {
  EvidenceLedger,
  extractRequirements,
  todosToRequirements,
  classifyToolEvidence,
  auditCompletion,
  auditDurableCompletion,
  buildCompletionAuditNudge,
  isEvidenceStale,
  isEvidenceFresh,
  finalizationCanSupplyVerification,
  isEvidencePrecedenceEnabled,
  contentTokens,
  extractArtifactRef,
  isAnswerableRequirement,
  mergeOrphanMarkers,
  explicitlyDeclaresUnresolved,
  findTriggerOffsets,
  computeDistinctiveTokenSets,
  MAX_REQUIREMENTS,
  detectQuantifiedSet,
  isAskCoverageEnabled,
  coverageVerdict,
  resolveInventoryBindings,
  summarizeCoverage,
  isTransientRetryEnabled,
  findUnresolvedDeclarationWindow,
  countDistinctTransientFailures,
  TRANSIENT_EXCUSE_RE,
  assessRedriveWinnability,
  computeAvailableToolClasses,
  computeAvailableToolClassesWithCapabilities,
  evidenceClassForRequirement,
  EVIDENCE_CLASS_TOOL_NAMES,
  finalizationRemainingWork,
};
