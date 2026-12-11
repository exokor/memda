'use strict';

// The DEBUGGER BRIEF, the pure half of agent escalation: incident in, launch prompt out.
//
// WHY IT IS ITS OWN MODULE. `lib/self-restart-agent.js` owns the caps, the pick and the spawn; this
// file owns the TEXT, and nothing else. No fs, no clock, no network — every value it renders is
// handed in, so the exact bytes of a brief (the evidence JSON, the machine block, the hard-limit
// sentence, the synthetic dry-run line) are testable without a process to run them in.
//
// THE HARD LIMITS ARE DATA, NOT PROSE. They are stated once; `HARD_LIMITS_TEXT`
// is that sentence byte-for-byte, and the rendered brief embeds it verbatim. An agent
// session never restarts, kills or deploys anything itself — it lands a fix through the queue like
// every other automatic session, and asks before anything owner-tier.
//
// A SYNTHETIC INCIDENT gets the DRY-RUN brief: diagnose from
// the evidence and WRITE A REPORT, change nothing. A live fault is never described as a dry run, and
// a dry run never looks like a live one — the flag is carried by the incident, never re-derived.

/**
 * Verbatim. One sentence, kept as one string so a test can assert it is present exactly.
 * @type {string}
 */
const HARD_LIMITS_TEXT = 'no restarts or kills of any CTM or Memda; no mutating launchctl; no ssh; '
  + 'no push or publish; no fly or relay changes; never trigger the watchdog; ask before any owner-tier action.';

/** The dry-run line a synthetic incident's brief carries. */
const DRY_RUN_TEXT = 'write a report confirming you received the evidence; change nothing';

/**
 * The read-only line a HUB-side launch carries. When the hub launches on a box's
 * behalf the fault is on ANOTHER machine, and the debugger must never reach across to it directly —
 * it reads that machine's state through the hub's own read-only tools. Named verbatim so a test can
 * assert the sentence is present exactly.
 * @type {string}
 */
const HUB_READONLY_TEXT = 'never ssh to a pool member; read it with hub_machine_state / hub_exec read-only.';

/** Reject an anything→string coercion that would print `[object Object]` as a value. */
function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A JSON block, pretty-printed and bounded: a brief is a prompt, not a data dump. */
function jsonBlock(value, maxChars = 32 * 1024) {
  let text;
  try {
    text = JSON.stringify(value === undefined ? null : value, null, 2);
  } catch {
    text = '(unserialisable)'; /* expected: a cyclic or hostile value is a named gap, never a throw */
  }
  if (text == null) text = 'null';
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated)` : text;
}

/** One `key: value` line, skipping empty values so the block stays readable. */
function line(key, value) {
  const text = stringOf(value).trim();
  return text ? `${key}: ${text}` : null;
}

/** The `Machine:` block. Never throws on a partial or missing machine object. */
function machineBlock(machine = {}) {
  const m = machine && typeof machine === 'object' ? machine : {};
  const rows = [
    line('name', m.name),
    line('role', m.role),
    line('roleClass', m.roleClass),
    line('platform', m.platform),
    line('node', m.node),
    line('build', m.build),
    line('supervisor', m.supervisor),
  ].filter(Boolean);
  return rows.length ? rows.join('\n') : '(unknown machine)';
}

/** The self-watchdog restart ledger rows, bounded to the newest few. */
function ledgerSection(ledgerRows) {
  const rows = (Array.isArray(ledgerRows) ? ledgerRows : []).filter((row) => row && typeof row === 'object');
  if (!rows.length) return '(no self-watchdog restarts recorded)';
  return rows.slice(-10).map((row) => {
    const at = num(row.at);
    const when = at == null ? 'unknown time' : new Date(at).toISOString();
    return `- ${when} cause=${stringOf(row.cause) || '?'} restartId=${stringOf(row.restartId) || '-'} evidenceId=${stringOf(row.evidenceId) || '-'}`;
  }).join('\n');
}

/** The judged outcomes, bounded to the newest few, newest first. */
function outcomesSection(outcomes) {
  const rows = (Array.isArray(outcomes) ? outcomes : []).filter((row) => row && typeof row === 'object');
  if (!rows.length) return '(no judged outcomes yet)';
  return rows.slice(-10).reverse().map((row) => {
    const at = num(row.at);
    const when = at == null ? 'unknown time' : new Date(at).toISOString();
    return `- ${when} cause=${stringOf(row.cause) || '?'} kind=${stringOf(row.kind) || '?'} outcome=${stringOf(row.outcome) || '?'}`;
  }).join('\n');
}

/** The incident's own timeline: the trigger, the opening, and any agent record already kept. */
function incidentSection(incident) {
  const inc = incident && typeof incident === 'object' ? incident : {};
  const openedAt = num(inc.openedAt);
  const rows = [
    line('key', inc.key),
    line('trigger', inc.trigger),
    line('cause', inc.cause),
    line('openedAt', openedAt == null ? '' : new Date(openedAt).toISOString()),
    line('evidenceId', inc.evidenceId),
    line('local', inc.local === false ? 'no (spawn from the hub)' : 'yes'),
    // A hub-side launch names the machine the incident came from, so the debugger
    // knows whose fault it is fixing.
    line('sourceMachine', inc.sourceMachineId),
    line('synthetic', inc.synthetic === true ? 'yes (dev fault seam)' : 'no'),
  ].filter(Boolean);
  const timeline = Array.isArray(inc.timeline) ? inc.timeline : [];
  for (const event of timeline) {
    const row = line('-', typeof event === 'string' ? event : jsonBlock(event, 512));
    if (row) rows.push(row);
  }
  return rows.join('\n');
}

/**
 * briefFor(input) → string — the launch prompt for one debugger session.
 *
 * @param {object} input
 *   incident   the incident handed to the sink (`{key, trigger, cause, openedAt, evidenceId, local, synthetic}`)
 *   evidence   the newest capture's parsed JSON (or null when it could not be read) — rendered inline
 *   outcomes   the state.json `outcomes[]` rows
 *   ledgerRows the state.json `restarts[]` rows (the self-watchdog ledger)
 *   machine    `{name, role, roleClass, platform, node, build, supervisor}`
 *   paths      `{state, journal, evidence}` — where the raw files live (optional)
 *   reportPath where the session must write its report (optional; derived from the key)
 *   docPath    path to a document to embed (optional; the brief has no document section without it)
 *   synthetic  force the dry-run brief (otherwise the incident's own `synthetic` flag decides)
 * @returns {string}
 */
function briefFor(input = {}) {
  const args = input && typeof input === 'object' ? input : {};
  const incident = args.incident && typeof args.incident === 'object' ? args.incident : {};
  const synthetic = args.synthetic === true || incident.synthetic === true;
  const docPath = stringOf(args.docPath);
  const paths = args.paths && typeof args.paths === 'object' ? args.paths : {};
  const reportPath = stringOf(args.reportPath) || `self-restart/incident-${stringOf(incident.key).replace(/[^A-Za-z0-9._-]/g, '_')}.md`;
  // A hub-side launch (the box sent the incident over the link) names the source
  // machine and is told to read it read-only, never to dial it directly.
  const hub = incident.where === 'hub' || !!stringOf(incident.sourceMachineId);

  const head = synthetic
    ? [
      'You are the CTM self-restart DEBUGGER, launched from a SYNTHETIC (dev fault-seam) incident.',
      '',
      `DRY RUN — ${DRY_RUN_TEXT}.`,
      'This incident was produced by the dev/test fault seam. The fault is not real: do not investigate',
      'the machine, do not open a worktree, do not change any file. Read the evidence below, confirm you',
      'received it, and write that confirmation to the report path.',
    ]
    : [
      'You are the CTM self-restart DEBUGGER. CTM is watching itself for the fault below; its own',
      'restarts did not fix it, so you have been launched on the resolved default pick to find',
      'the root cause and fix it.',
    ];

  const sections = [
    ...head,
    '',
    '## Objective',
    'Find the root cause of the incident below and fix it: make the fix in a git worktree, with a test,',
    'and land it through memda_landing_submit (the merge queue). Do not merge, push or publish anything',
    'yourself — memda_landing_submit is the only door.',
    '',
    '## Incident',
    incidentSection(incident),
    '',
    ...(hub ? [
      '## Source machine (hub hand-off)',
      `The incident came from another machine over the hub link: sourceMachine ${stringOf(incident.sourceMachineId) || '(unknown)'}.`,
      HUB_READONLY_TEXT,
      '',
    ] : []),
    '## Evidence',
    'Newest capture (JSON):',
    '```json',
    jsonBlock(args.evidence),
    '```',
    `Raw files: state=${stringOf(paths.state) || '(unknown)'} journal=${stringOf(paths.journal) || '(unknown)'} evidence=${stringOf(paths.evidence) || stringOf(incident.evidenceId) || '(unknown)'}`,
    '',
    '## Restart ledger (self-watchdog)',
    ledgerSection(args.ledgerRows),
    '',
    '## Judged outcomes',
    outcomesSection(args.outcomes),
    '',
    '## Machine',
    machineBlock(args.machine),
    '',
    ...(docPath ? ['## Design doc', docPath, ''] : []),
    '## Hard limits',
    HARD_LIMITS_TEXT,
    '',
    '## Report',
    `Write your report to: ${reportPath}`,
    '',
  ];
  return sections.join('\n');
}

module.exports = {
  briefFor,
  HARD_LIMITS_TEXT,
  DRY_RUN_TEXT,
  HUB_READONLY_TEXT,
  machineBlock,
  ledgerSection,
  outcomesSection,
  incidentSection,
};
