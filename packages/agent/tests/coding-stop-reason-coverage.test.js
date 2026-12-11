'use strict';

// Reason/phrase coverage lint.
//
// Three regressions in this chain all drifted the same way: toward the
// completion audit (and its sibling stopped-early reasons) not being
// adjudicated/explained at all — a reason value existed in production code
// but had no plain-English translation somewhere downstream, so a user saw
// either a generic "the run ended before every requested item was complete"
// message or a wrong classification (e.g. a cap-type stop mis-sourced as a
// gate failure). This test is the backstop: it PARSES the actual source of
// the two files that mint stopped-early reason values (coding-orchestrator.js
// and coding/finalization-service.js) instead of hardcoding what those
// reasons are, then asserts every one of them is covered by the three
// downstream lookup tables. If a refactor adds/renames a reason and forgets
// to wire up one of the tables, this test fails BY NAME — not silently.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MEMDA_ROOT = path.join(__dirname, '..');
const CTM_ROOT = path.join(MEMDA_ROOT, '..', 'ctm');

const orchestratorPath = path.join(MEMDA_ROOT, 'coding-orchestrator.js');
const finalizationPath = path.join(MEMDA_ROOT, 'coding', 'finalization-service.js');
const memdaSessionPath = path.join(CTM_ROOT, 'public', 'js', 'memda-session.js');
// A refactor moved runAgentLoopInternal's legacy
// completion/finalization closure verbatim out of coding-orchestrator.js —
// `genuineCapStopReasons`/`mechanismStopReasons`/the blocker-name ternary all
// moved with it. Per this file's own contract (see extractOrchestratorReasons
// below), the extractor is updated in this same change to parse BOTH files
// and union their members — the set of reachable reason VALUES is unchanged.
const finalizePhasePath = path.join(MEMDA_ROOT, 'coding', 'loop', 'finalize-legacy-exchange.js');

const orchestratorSrc = fs.readFileSync(orchestratorPath, 'utf8')
  + '\n' + fs.readFileSync(finalizePhasePath, 'utf8');
const finalizationSrc = fs.readFileSync(finalizationPath, 'utf8');
const memdaSessionSrc = fs.readFileSync(memdaSessionPath, 'utf8');

const { plainBlocker } = require('../coding/finalization-service');
const { STOPPED_EARLY_SOURCE_BY_REASON, sourceForStoppedEarly } = require(
  path.join(CTM_ROOT, 'lib', 'memda-turn-terminal.js'),
);

// ─── Generic source-parsing primitives (no hardcoded reason list) ──────────

// Returns the text of a balanced bracket run starting at `openIdx`, which
// must point at the opening bracket character itself.
function findBalanced(source, openIdx, openCh = '{', closeCh = '}') {
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    if (source[i] === openCh) depth += 1;
    else if (source[i] === closeCh) {
      depth -= 1;
      if (depth === 0) return source.slice(openIdx, i + 1);
    }
  }
  return null;
}

function extractNameLiterals(text) {
  const out = [];
  const re = /\bname\s*:\s*'([a-zA-Z_]+)'/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

// Resolves an identifier that was passed to `gates.push(<identifier>)` back
// to the gate-name literal(s) it can produce, by following it to either (a)
// a function declaration of that name (collecting every `name: '...'`
// literal in every return path), (b) a direct `identifier = { ... }` object
// literal assignment (there may be more than one, e.g. an if/else), or (c)
// another call it was itself assigned from, recursively.
function resolveIdentifierGateNames(source, identifier, visited = new Set()) {
  if (visited.has(identifier)) return [];
  visited.add(identifier);
  const names = [];

  const fnRe = new RegExp(`function\\s+${identifier}\\s*\\(`, 'g');
  let fm;
  while ((fm = fnRe.exec(source))) {
    const parenIdx = source.indexOf('(', fm.index);
    const paramsText = findBalanced(source, parenIdx, '(', ')');
    if (!paramsText) continue;
    const braceIdx = source.indexOf('{', parenIdx + paramsText.length);
    const body = findBalanced(source, braceIdx);
    if (body) names.push(...extractNameLiterals(body));
  }
  if (names.length) return names;

  const assignObjRe = new RegExp(`\\b${identifier}\\s*=\\s*\\{`, 'g');
  let am;
  while ((am = assignObjRe.exec(source))) {
    const braceIdx = source.indexOf('{', am.index);
    const body = findBalanced(source, braceIdx);
    if (body) names.push(...extractNameLiterals(body));
  }
  if (names.length) return names;

  const assignCallRe = new RegExp(`\\b${identifier}\\s*=\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\(`, 'g');
  let cm;
  while ((cm = assignCallRe.exec(source))) {
    names.push(...resolveIdentifierGateNames(source, cm[1], visited));
  }
  return names;
}

// Every gate-name literal that can end up inside finalization-service.js's
// `gates` array, discovered by walking every `gates.push(...)` call site.
function extractFinalizationGateNames(source) {
  const names = new Set();
  const pushRe = /gates\.push\(/g;
  let m;
  while ((m = pushRe.exec(source))) {
    const parenIdx = m.index + m[0].length - 1;
    const argText = findBalanced(source, parenIdx, '(', ')');
    if (!argText) continue;
    const inner = argText.slice(1, -1).trim();
    if (inner.startsWith('{')) {
      for (const n of extractNameLiterals(inner)) names.add(n);
    } else {
      const idMatch = inner.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
      if (idMatch) {
        for (const n of resolveIdentifierGateNames(source, idMatch[1])) names.add(n);
      }
    }
  }
  return [...names];
}

// Every literal string coding-orchestrator.js can assign to
// `stoppedEarlyReason`: (1) the members of the `genuineCapStopReasons` and
// `mechanismStopReasons` Set literals (loopOutcome.stopReason takes on these
// values verbatim), (2) direct `stoppedEarlyReason = '...'` literal
// assignments, and (3) the two literal fallbacks in the
// `blocker?.name === 'verification' ? (blocker.reason || 'X') : (blocker?.name || 'Y')`
// ternary that turns a finalization blocker into a reason — X is the
// fallback for 'verification' blockers whose own `.reason` is unset
// (evidenceUnusable() always sets reason: 'verification_evidence_unusable',
// so X is the value actually produced), Y is the fallback when blocker.name
// is unset.
//
// The single `capStopReasons` Set literal
// this extractor used to parse was deliberately SPLIT in coding-orchestrator.js
// into `genuineCapStopReasons` (max_turns/deadline/deadline_wrapup/
// step_ceiling/timeout/output_cap — a resource budget actually ran out) and
// `mechanismStopReasons` (no_progress_guard/no_progress_redrive — this run's
// own doom-loop breakers) so stop-reason precedence can rank a finalization
// blocker above a genuine cap above a bare mechanism reason. The extractor
// is updated in the SAME change (this file's own contract, see the comment
// at the top of this file) to parse BOTH literals and union their members —
// the set of reason VALUES that can reach `stoppedEarlyReason` is unchanged
// by the split, only which literal each value now lives in.
function extractOrchestratorReasons(source) {
  const reasons = new Set();

  const genuineCapSetMatch = source.match(/genuineCapStopReasons\s*=\s*new Set\(\[([^\]]*)\]\)/);
  if (!genuineCapSetMatch) throw new Error('genuineCapStopReasons Set literal not found — extractor is out of sync with coding-orchestrator.js');
  for (const m of genuineCapSetMatch[1].matchAll(/'([^']+)'/g)) reasons.add(m[1]);

  const mechanismSetMatch = source.match(/mechanismStopReasons\s*=\s*new Set\(\[([^\]]*)\]\)/);
  if (!mechanismSetMatch) throw new Error('mechanismStopReasons Set literal not found — extractor is out of sync with coding-orchestrator.js');
  for (const m of mechanismSetMatch[1].matchAll(/'([^']+)'/g)) reasons.add(m[1]);

  for (const m of source.matchAll(/\bstoppedEarlyReason\s*=\s*'([a-zA-Z_]+)'/g)) reasons.add(m[1]);

  const ternaryMatch = source.match(
    /blocker\?\.name\s*===\s*'([a-zA-Z_]+)'\s*\?\s*\(blocker\.reason\s*\|\|\s*'([a-zA-Z_]+)'\)\s*:\s*\(blocker\?\.name\s*\|\|\s*'([a-zA-Z_]+)'\)/,
  );
  if (!ternaryMatch) throw new Error('blocker-name-to-reason ternary not found — extractor is out of sync with coding-orchestrator.js');
  const [, excludedGateName, translatedReason, fallbackReason] = ternaryMatch;
  reasons.add(translatedReason);
  reasons.add(fallbackReason);

  return { reasons, excludedGateName };
}

function extractAllReasons() {
  const { reasons: orchestratorReasons, excludedGateName } = extractOrchestratorReasons(orchestratorSrc);
  const finalizationGateNames = extractFinalizationGateNames(finalizationSrc);
  const all = new Set(orchestratorReasons);
  // A gate name that the orchestrator's ternary translates away from (today,
  // 'verification' -> 'verification_failed') never itself becomes a
  // stoppedEarlyReason value — it is folded into the translated literal
  // already added above. Every OTHER gate name flows through untranslated.
  for (const name of finalizationGateNames) {
    if (name !== excludedGateName) all.add(name);
  }
  return all;
}

// Parses the browser-JS object literal `var TERMINAL_STOPPED_EARLY_PHRASES = { ... };`
// out of memda-session.js as text (it is not a requireable module).
function extractClientPhraseKeys(source) {
  const marker = 'TERMINAL_STOPPED_EARLY_PHRASES = {';
  const startIdx = source.indexOf(marker);
  if (startIdx === -1) throw new Error('TERMINAL_STOPPED_EARLY_PHRASES not found in memda-session.js');
  const braceIdx = startIdx + marker.length - 1;
  const body = findBalanced(source, braceIdx);
  if (!body) throw new Error('could not find balanced object literal for TERMINAL_STOPPED_EARLY_PHRASES');
  const keys = new Set();
  const re = /(?:^|[,{\s])([a-zA-Z_]+)\s*:/g;
  let m;
  while ((m = re.exec(body))) keys.add(m[1]);
  return keys;
}

// output_cap is a real cap: an output-token limit truncated the response —
// not a gate rejection and not an internal harness failure.
const CAP_REASONS = new Set(['max_turns', 'step_ceiling', 'deadline', 'deadline_wrapup', 'timeout', 'output_cap']);

// ─── The extractor itself, and the anti-vacuity floor ───────────────

test('extracts at least 12 stopped-early reasons from source (anti-vacuity floor)', () => {
  const reasons = extractAllReasons();
  assert.ok(
    reasons.size >= 12,
    `expected >=12 extracted reasons, got ${reasons.size}: ${[...reasons].sort().join(', ')}`,
  );
  // Printed for the report — state the extracted list.
  console.log('extracted reasons:', [...reasons].sort().join(', '));
});

// ─── Coverage assertions, one sub-test per table ────────

test('every extracted reason has a non-generic entry in PLAIN_BLOCKERS (server plain-English text)', () => {
  // PLAIN_BLOCKERS itself is not exported (module-private), so this drives
  // the same check the brief specifies directly through the public
  // plainBlocker(reason) function: a reason with no PLAIN_BLOCKERS entry and
  // no `detail` text falls all the way to the generic fallback string.
  const reasons = extractAllReasons();
  const GENERIC = 'the run ended before every requested item was complete';
  const missing = [...reasons].filter((reason) => plainBlocker(reason, '') === GENERIC);
  assert.deepEqual(
    missing,
    [],
    `reason(s) missing a specific PLAIN_BLOCKERS entry (fall to the generic message): ${missing.join(', ')}`,
  );
});

test('every extracted reason has an entry in the client TERMINAL_STOPPED_EARLY_PHRASES table', () => {
  const reasons = extractAllReasons();
  const clientKeys = extractClientPhraseKeys(memdaSessionSrc);
  const missing = [...reasons].filter((reason) => !clientKeys.has(reason));
  assert.deepEqual(
    missing,
    [],
    `reason(s) missing from packages/ctm/public/js/memda-session.js TERMINAL_STOPPED_EARLY_PHRASES: ${missing.join(', ')}`,
  );
});

test('every extracted reason has an entry in STOPPED_EARLY_SOURCE_BY_REASON, and non-caps are never sourced as "cap"', () => {
  const reasons = extractAllReasons();
  const missing = [];
  const misclassifiedAsCap = [];
  for (const reason of reasons) {
    if (!(reason in STOPPED_EARLY_SOURCE_BY_REASON)) {
      missing.push(reason);
      continue;
    }
    const source = sourceForStoppedEarly(reason);
    if (source === 'cap' && !CAP_REASONS.has(reason)) misclassifiedAsCap.push(reason);
  }
  assert.deepEqual(
    missing,
    [],
    `reason(s) missing from packages/ctm/lib/memda-turn-terminal.js STOPPED_EARLY_SOURCE_BY_REASON: ${missing.join(', ')}`,
  );
  assert.deepEqual(
    misclassifiedAsCap,
    [],
    `reason(s) sourced as 'cap' despite not being a genuine cap: ${misclassifiedAsCap.join(', ')}`,
  );
});
