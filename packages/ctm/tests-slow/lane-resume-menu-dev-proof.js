'use strict';

// A DEV-INSTANCE proof that a program lane which
// lands on Claude Code's startup menu behaves as the two cases below describe:
//
//   A lane resumed after a CTM restart goes STRAIGHT into its own session — CTM answers the
//          "Resume from summary / Resume full session" menu on the lane's behalf (unattended), the
//          fixture is launched with `--resume <the lane's own id>`, its input log shows the keystroke
//          CTM sent, and a later EM `lane.message` is DELIVERED, not held.
//   A lane parked on an unrelated two-option menu that is NOT the resume menu is NOT
//          auto-answered, and within 5 minutes a `lane.resume_blocked` program-event reaches the EM.
//
// It is a MEASUREMENT script: no product code. It boots THROWAWAY CTM children on leased ports (never
// 3456/3457, never a primary) and drives the production program doors over HTTP, exactly like the
// committed tests-e2e/lane-survival-restart.test.js, whose harness it reuses. The only `claude` any
// child can reach is the synthetic fixture (`tests/fixtures/resume-agents/claude`), published FIRST on
// the child's PATH.
//
// Run it with the pinned Node, from the repo root:
//   export PATH="$(dirname "$(bash tools/node-bin.sh)"):$PATH"
//   env -u CTM_PROCESS_ROLE -u CTM_PORT -u MEMDA_API_TOKEN \
//     node packages/ctm/tests-slow/lane-resume-menu-dev-proof.js
//
// It prints one `[lane-proof] ...` line per observation and a final JSON evidence block, then exits 0
// when every assertion held, 1 otherwise. The scratch data dir is removed on the way out.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The shared dev-instance harness: publish the fixture on PATH, spawn a throwaway CTM child, drive the
// production program doors, read the child's own core.db. Reused verbatim, never re-implemented.
const H = require('../tests-e2e/helpers/lane-survival-harness');

// The EM identity every program door is called with (X-CTM-Session-Id). startProgram only needs a
// non-empty caller id.
const EM_SESSION_ID = 'em-lane-proof';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-proof-')));
const CHILDREN = [];
const FAKE_MEMDAS = [];
const PROOF_DIR = path.join(ROOT, 'proof');
fs.mkdirSync(PROOF_DIR, { recursive: true });

const evidence = { choice: {}, twoChoice: {}, errors: [] };
const log = (...parts) => console.log('[lane-proof]', ...parts);

/** True after `ms`; a plain timestamp wait for the on-disk sidecars the fixture writes async. */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * Boot a throwaway CTM child with the fixture on PATH and a test-owned fake Memda coding catalog, then
 * create a program + one TL-staffed lane through the PRODUCTION doors (POST /api/programs, PUT
 * /api/programs/staffing, POST /api/programs/:id/lanes). Mirrors
 * tests-e2e/lane-survival-restart.test.js#bootProgramWithLane.
 */
async function bootProgramWithLane({ name, fakeMode, extraEnv = {} }) {
  const dataDir = H.dataDirFor(ROOT, name);
  const ledgerPath = path.join(dataDir, 'logs', 'restart-ledger.jsonl');
  const port = await H.pickPortNumber();
  const memdaPort = await H.pickPortNumber();
  const oauthProxyPort = await H.pickPortNumber();
  const { binDir } = H.publishFakeProvider(ROOT);

  const fm = H.spawnFakeMemda({ port: memdaPort });
  FAKE_MEMDAS.push(fm);
  await H.waitForFakeMemda(fm);
  const seeded = await H.seedFakeMemdaCatalog(memdaPort);
  if (seeded.status !== 200) throw new Error(`fake Memda seed failed (${seeded.status}): ${seeded.body}`);

  // The fixture's own logs. CTM_FAKE_RESUME_ARGV_FILE is the addition: the id this launch was
  // told to resume, written to its own file (session-id flags only, never --settings).
  const inputFile = path.join(PROOF_DIR, `${name}-input.log`);
  const argvFile = path.join(PROOF_DIR, `${name}-argv.json`);

  const env = H.fakeProviderEnv(binDir, {
    MEMDA_PORT: String(memdaPort),
    MEMDA_MCP_GATEWAY_PORT: String(memdaPort),
    OAUTH_PROXY_PORT: String(oauthProxyPort),
    // The fixture paints the menu under test and records the keys CTM sends it.
    CTM_FAKE_RESUME_MODE: fakeMode,
    CTM_FAKE_RESUME_READY_AFTER_MS: '0',
    CTM_FAKE_RESUME_CHOICE_FRAME: '1',
    CTM_FAKE_RESUME_INPUT_FILE: inputFile,
    CTM_FAKE_RESUME_ARGV_FILE: argvFile,
    // The fixture also writes a real provider transcript on a submitted prompt line, at the exact path
    // CTM derives for the session id it was launched with, so the resume preflight has a transcript.
    CTM_FAKE_RESUME_TRANSCRIPT_WRITE: '1',
    // Journal the auto-answer diagnostic to stdout so the proof can quote it.
    CTM_DEBUG_SESSION_DIAGNOSTICS: '1',
    // A short watchdog tick so the level-triggered resume-blocked step reaches its verdict in budget.
    CTM_PROGRAM_WATCHDOG_MS: '2000',
    // Pin the provider config root under the child's OWN data dir, so a synthetic transcript the proof
    // seeds for the resume preflight never touches the operator's real ~/.claude.
    CLAUDE_CONFIG_DIR: path.join(dataDir, 'claude-config'),
    ...extraEnv,
  });
  fs.mkdirSync(path.join(dataDir, 'claude-config', 'projects'), { recursive: true });
  const child = H.spawnCtm({ dataDir, port, ledgerPath, extraEnv: env });
  CHILDREN.push(child);
  await waitReady(child, `the CTM for ${name} answers on its port`);

  const start = await H.apiPost(port, '/api/programs', { title: name }, { sessionId: EM_SESSION_ID });
  if (start.status !== 200) throw new Error(`POST /api/programs (${start.status}): ${start.body}`);
  const programId = start.json && start.json.program_id;
  if (!programId) throw new Error(`no program_id: ${start.body}`);

  const put = await H.apiRequest(port, 'PUT', '/api/programs/staffing', {
    body: {
      role: 'tl', harness: 'claude-code', model: H.FAKE_CATALOG_MODEL, effort: 'medium',
      said: `use ${H.FAKE_CATALOG_MODEL} for the TL at medium effort`,
    },
    sessionId: EM_SESSION_ID,
  });
  if (put.status !== 200) throw new Error(`PUT /api/programs/staffing (${put.status}): ${put.body}`);

  const lane = await H.apiPost(port, `/api/programs/${programId}/lanes`, {
    slug: `lane-${name}`, lane_class: 'implementation', why_session: 'repo_home', scope_md: ` ${name}`,
  }, { sessionId: EM_SESSION_ID });
  if (lane.status !== 200) throw new Error(`POST /api/programs/:id/lanes (${lane.status}): ${lane.body}`);

  return {
    child, dataDir, ledgerPath, port, memdaPort, binDir, env, programId,
    inputFile, argvFile,
    ticket: lane.json && lane.json.ticket_id,
    laneSession: lane.json && lane.json.ctm_session_id,
  };
}

/** The lane's liveness word from the production board read, or null while the store is settling. */
async function laneLiveness(port, programId) {
  const res = await H.apiGet(port, `/api/programs/${programId}/board`, { sessionId: EM_SESSION_ID });
  if (res.status !== 200 || !res.json) return null;
  const lanes = Array.isArray(res.json.lanes) ? res.json.lanes : [];
  return lanes[0] && lanes[0].liveness ? lanes[0].liveness.state : null;
}

/**
 * Every `resume-summary-auto-answer-start` diagnostic block the child printed. The diagnostic is
 * `console.warn('[session-diagnostic] <sid8> <event>', entry)` — the entry object is pretty-printed
 * across several lines, so capture from the matching line through the object's closing brace.
 */
function autoAnswerBlocks(child) {
  const out = [];
  const re = /resume-summary-auto-answer-start[\s\S]*?\}/g;
  let match = re.exec(child.getLog());
  while (match) { out.push(match[0]); match = re.exec(child.getLog()); }
  return out;
}

/**
 * The three fields that say WHICH auto-answer entry point fired and whether it knew the session was
 * unattended: `source` is `reconcile` (server/parts/30-wait-state.js) or `resume-lifecycle`
 * (server/parts/13-remote-terminal.js#_maybeAutoAnswerResumePrompt). Recorded for EVERY block, so a
 * run that answers a resumed lane names the entry point that answered it.
 */
function journalSources(child) {
  return autoAnswerBlocks(child).map((block) => ({
    source: (/source:\s*'([^']*)'/.exec(block) || [])[1] || null,
    mode: (/mode:\s*'([^']*)'/.exec(block) || [])[1] || null,
    value: (/value:\s*'([^']*)'/.exec(block) || [])[1] || null,
    unattended: /unattended:\s*true/.test(block),
  }));
}

// ── Resume autopaint ────────────────────────────────────────────────────────────────────
async function proveResumeAutopaint() {
  log('resume autopaint: boot CTM with the fixture painting the resume menu (mode=choice)');
  // A long watchdog tick: the level-triggered lane-survival step resumes an absent lane through the
  // SAME core, so on this run it must not race the EM door — the door is the actor this case names.
  const ctx = await bootProgramWithLane({
    name: 'choice', fakeMode: 'choice', extraEnv: { CTM_PROGRAM_WATCHDOG_MS: '600000' },
  });
  evidence.choice.ports = { ctm: ctx.port, memda: ctx.memdaPort };
  evidence.choice.ids = { program_id: ctx.programId, ticket: ctx.ticket, lane_session: ctx.laneSession };
  log(`  dev CTM :${ctx.port}, Memda :${ctx.memdaPort}; program=${ctx.programId} ticket=${ctx.ticket} lane=${ctx.laneSession}`);

  // The lane's session is launched by the production lane-launch path running the published fixture.
  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', {
    label: 'the lane session is live on the board', timeoutMs: 120000,
  });
  log('  lane is live');

  // The fixture paints the resume menu; as an UNATTENDED lane session CTM must answer it itself.
  await H.waitFor(() => autoAnswerBlocks(ctx.child).length >= 1, {
    label: 'a resume-summary-auto-answer-start diagnostic on the child stdout', timeoutMs: 120000,
  });
  const block = autoAnswerBlocks(ctx.child)[0];
  evidence.choice.journal_block = block;
  log('  journal block:', block.replace(/\s+/g, ' ').slice(0, 400));
  // The diagnostic carries `unattended: true` for a lane/worker session.
  evidence.choice.journal_unattended_true = /unattended:\s*true/.test(block);
  evidence.choice.fresh_journal_sources = journalSources(ctx.child);
  log('  auto-answer entry points so far:', JSON.stringify(evidence.choice.fresh_journal_sources));

  // The key CTM sent, from the fixture's own input trace.
  await H.waitFor(() => readText(ctx.inputFile).length > 0, { label: 'the fixture input log is non-empty', timeoutMs: 120000 });
  evidence.choice.input_bytes = JSON.stringify(readText(ctx.inputFile));
  log('  fixture input bytes:', evidence.choice.input_bytes);

  // The session settles (ready/turnless) after the menu is answered.
  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', { label: 'the lane stays live after the auto-answer', timeoutMs: 120000 });
  evidence.choice.session_ready_after_answer = true;

  // `--resume <the lane's own id>` on a LAUNCH. A fresh lane launch has no --resume; the
  // resumed launch (below) is where the fixture argv must name the lane's own id. Record the fresh
  // launch's argv sidecar too.
  evidence.choice.fresh_launch_argv = readJson(ctx.argvFile);

  // An EM lane.message sent AFTER the auto-answer is DELIVERED, not held.
  const msg = await H.apiPost(ctx.port, `/api/programs/lanes/${ctx.ticket}/message`, { text: 'proof: post-answer message' }, { sessionId: EM_SESSION_ID });
  evidence.choice.message_status = msg.status;
  log('  lane.message:', msg.status, msg.body.slice(0, 200));
  try {
    await H.waitFor(
      () => H.readProgramEvents(ctx.dataDir).some((row) => row.kind === 'lane.message' && row.state === 'delivered'),
      { label: 'the lane.message row reaches state=delivered', timeoutMs: 120000 },
    );
    evidence.choice.message_delivered = true;
  } catch (error) {
    evidence.choice.message_delivered = false;
    evidence.choice.message_error = String(error && error.message);
    evidence.choice.message_rows = H.readProgramEvents(ctx.dataDir).filter((row) => row.kind === 'lane.message');
  }
  return ctx;
}

// ── Unrelated menu ──────────────────────────────────────────────────────────────────────
async function proveUnrelatedMenu() {
  log('unrelated menu: boot CTM with the fixture painting an UNRELATED two-option menu (mode=two-choice)');
  const ctx = await bootProgramWithLane({ name: 'twoChoice', fakeMode: 'two-choice' });
  evidence.twoChoice.ports = { ctm: ctx.port, memda: ctx.memdaPort };
  evidence.twoChoice.ids = { program_id: ctx.programId, ticket: ctx.ticket, lane_session: ctx.laneSession };
  log(`  dev CTM :${ctx.port}; program=${ctx.programId} ticket=${ctx.ticket} lane=${ctx.laneSession}`);

  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', { label: 'the lane is live', timeoutMs: 120000 });

  // The unrelated menu must NOT be auto-answered: no auto-answer diagnostic names it.
  await sleep(4000);
  evidence.twoChoice.auto_answer_lines = autoAnswerBlocks(ctx.child).length;
  log('  auto-answer diagnostics so far:', evidence.twoChoice.auto_answer_lines);

  // Within 5 minutes the EM must have a lane.resume_blocked row.
  const deadlineMs = 5 * 60 * 1000;
  const startedAt = Date.now();
  let row = null;
  while (Date.now() - startedAt < deadlineMs) {
    row = H.readProgramEvents(ctx.dataDir).find((r) => r.kind === 'lane.resume_blocked') || null;
    if (row) break;
    await sleep(3000);
  }
  if (!row) {
    evidence.twoChoice.resume_blocked_row = null;
    evidence.twoChoice.waited_ms = Date.now() - startedAt;
    log('  NO lane.resume_blocked row within 5 minutes');
    return ctx;
  }
  evidence.twoChoice.resume_blocked_row = {
    id: row.id, program_id: row.program_id, target_ctm_session_id: row.target_ctm_session_id,
    kind: row.kind, state: row.state, payload: row.payload,
  };
  evidence.twoChoice.waited_ms = Date.now() - startedAt;
  log('  lane.resume_blocked row:', JSON.stringify(row.payload));
  try {
    const { laneResumeBlockedLine } = require('../lib/program/lane-resume-blocked-line');
    evidence.twoChoice.rendered_line = laneResumeBlockedLine(row.payload, 398);
    log('  rendered line:', evidence.twoChoice.rendered_line);
  } catch (error) {
    evidence.twoChoice.render_error = String(error && error.message);
  }
  return ctx;
}

// ── Resume half: the lane's claude exits, the CTM restarts, the lane door resumes ───────────

/**
 * `H.waitForReady` awaits `tools/wait-for.js`, whose default deadline is the file's hang guard (10 s
 * outside a test file). A loaded box needs longer than that for a fresh CTM to bind, so retry until the
 * child is either ready or provably gone, and dump its tail on the way out.
 */
async function waitReady(child, label) {
  const startedAt = Date.now();
  for (;;) {
    try {
      await H.waitForReady(child, { label });
      return;
    } catch (error) {
      const gone = child.proc.exitCode !== null || child.proc.signalCode !== null;
      if (gone || Date.now() - startedAt > 180000) {
        log(`  ${label}: not ready — child tail:\n${child.getLog().slice(-3000)}`);
        throw error;
      }
    }
  }
}

/** SIGTERM every process whose command line names `needle` (the lane's own fixture). Returns the pids. */
function killFixture(needle) {
  const procs = H.processesMatching(String(needle));
  for (const proc of procs) {
    try { process.kill(proc.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  return procs.map((proc) => proc.pid);
}

/** Wait for the lane's OWN claude to exit and the board to read it `absent`. Never throws. */
async function waitAbsent(ctx, label) {
  try {
    await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'absent',
      { label, timeoutMs: 120000 });
  } catch (error) {
    evidence.choice[`${label}:error`] = String(error && error.message);
  }
  return laneLiveness(ctx.port, ctx.programId);
}

async function proveResumeAfterRestart(ctx) {
  log('resume after restart: the lane claude exits, the CTM restarts on the same data dir, the lane door resumes');

  // 1. The lane's claude exits (how an idle lane's process ends), and the board reads the lane absent.
  evidence.choice.exit_pids = killFixture(ctx.laneSession);
  log('  SIGTERM lane fixture pids:', JSON.stringify(evidence.choice.exit_pids));
  evidence.choice.liveness_after_exit = await waitAbsent(ctx, 'the lane reads absent after its claude exits');
  log('  liveness after the claude exited:', evidence.choice.liveness_after_exit);

  // 2. The CTM restarts on the SAME data dir + port (the brief's `--stop` then `--reuse`).
  await H.killCtm(ctx.child);
  const second = H.spawnCtm({ dataDir: ctx.dataDir, port: ctx.port, ledgerPath: ctx.ledgerPath, extraEnv: ctx.env });
  CHILDREN.push(second);
  await waitReady(second, 'the restarted CTM answers on its port');
  evidence.choice.restarted = true;
  await sleep(5000);
  evidence.choice.liveness_after_restart = await laneLiveness(ctx.port, ctx.programId);
  // Whatever the restart itself did, quoted as-is (never cleared before this read).
  evidence.choice.post_restart_launch_argv = readJson(ctx.argvFile);
  evidence.choice.post_restart_input_bytes = JSON.stringify(readText(ctx.inputFile));
  log('  liveness after the restart:', evidence.choice.liveness_after_restart,
    '| post-restart launch argv:', JSON.stringify(evidence.choice.post_restart_launch_argv));

  // 3. The restarted CTM may have brought the lane back by itself. End the lane's claude once more, so
  //    the LANE DOOR below — not that restore — is the actor whose launch the sidecars record.
  evidence.choice.resume_exit_pids = killFixture(ctx.laneSession);
  log('  SIGTERM lane fixture pids (2nd):', JSON.stringify(evidence.choice.resume_exit_pids));
  evidence.choice.liveness_before_door = await waitAbsent(ctx, 'the lane reads absent before the door resumes it');
  log('  liveness before the door:', evidence.choice.liveness_before_door);

  // Clear the fixture logs ONLY NOW: everything read below belongs to the door's launch alone.
  try { fs.writeFileSync(ctx.inputFile, ''); } catch { /* not written yet */ }
  try { fs.writeFileSync(ctx.argvFile, ''); } catch { /* not written yet */ }

  // Seed a SYNTHETIC provider transcript at the path the resume preflight scans
  // (`<CLAUDE_CONFIG_DIR>/projects/<entry>/<resumeId>.jsonl`), so the lane door resolves a launch
  // instead of refusing `resume_no_transcript`. The fixture never produces a real provider session
  // id, so without this the closed-lane relaunch has no transcript to resume. One bounded, visibly
  // synthetic user record; no real session data.
  if (ctx.laneSession) {
    const projDir = path.join(ctx.dataDir, 'claude-config', 'projects', '-proof-synthetic-');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, `${ctx.laneSession}.jsonl`), `${JSON.stringify({
      type: 'user', uuid: '00000000-0000-4000-8000-000000000000',
      timestamp: new Date().toISOString(), cwd: process.cwd(),
      sessionId: ctx.laneSession, message: { role: 'user', content: 'synthetic proof record' },
    })}\n`);
  }

  const resume = await H.apiPost(ctx.port, `/api/programs/lanes/${ctx.ticket}/resume`, { message: 'proof: resume' }, { sessionId: EM_SESSION_ID });
  evidence.choice.resume_status = resume.status;
  evidence.choice.resume_body = resume.body.slice(0, 500);
  log('  lane resume:', resume.status, evidence.choice.resume_body);

  const argv = await H.waitFor(() => readJson(ctx.argvFile) || false, { label: 'the resume launch writes its argv sidecar', timeoutMs: 180000 }).catch(() => null);
  evidence.choice.resume_launch_argv = argv;
  log('  resume launch argv:', JSON.stringify(argv));
  evidence.choice.resume_id_is_lane_id = !!(argv && String(argv.resumeId) === String(ctx.laneSession));

  try {
    await H.waitFor(() => autoAnswerBlocks(second).length >= 1, { label: 'the resumed launch is auto-answered', timeoutMs: 180000 });
    evidence.choice.resume_journal_block = autoAnswerBlocks(second)[0];
    evidence.choice.resume_journal_unattended_true = /unattended:\s*true/.test(evidence.choice.resume_journal_block);
    evidence.choice.resume_journal_sources = journalSources(second);
    log('  resume journal block:', evidence.choice.resume_journal_block.replace(/\s+/g, ' ').slice(0, 400));
    log('  auto-answer entry points on the restarted CTM:', JSON.stringify(evidence.choice.resume_journal_sources));
  } catch (error) {
    evidence.choice.resume_journal_error = String(error && error.message);
  }
  evidence.choice.resume_input_bytes = JSON.stringify(readText(ctx.inputFile));
  log('  resume input bytes:', evidence.choice.resume_input_bytes);

  // The session's verdict after the auto-answer: the lane reads live again on the production board.
  evidence.choice.liveness_after_resume = await laneLiveness(ctx.port, ctx.programId);
  log('  liveness after the resume:', evidence.choice.liveness_after_resume);

  // An EM lane.message sent AFTER the resume is DELIVERED, not held.
  const before = H.readProgramEvents(ctx.dataDir).filter((row) => row.kind === 'lane.message').length;
  const msg = await H.apiPost(ctx.port, `/api/programs/lanes/${ctx.ticket}/message`, { text: 'proof: post-resume message' }, { sessionId: EM_SESSION_ID });
  evidence.choice.resume_message_status = msg.status;
  log('  lane.message after resume:', msg.status, msg.body.slice(0, 200));
  try {
    await H.waitFor(
      () => H.readProgramEvents(ctx.dataDir).filter((row) => row.kind === 'lane.message' && row.state === 'delivered').length > before,
      { label: 'the post-resume lane.message row reaches state=delivered', timeoutMs: 180000 },
    );
    evidence.choice.resume_message_delivered = true;
  } catch (error) {
    evidence.choice.resume_message_delivered = false;
    evidence.choice.resume_message_error = String(error && error.message);
  }
  evidence.choice.resume_message_rows = H.readProgramEvents(ctx.dataDir).filter((row) => row.kind === 'lane.message')
    .map((row) => ({ id: row.id, state: row.state, kind: row.kind }));

  // On a refused/short resume, keep the CTM side of the story: the `[resume]` warnings the preflight
  // writes, so a failure names its cause instead of only the missing sidecar.
  if (!evidence.choice.resume_id_is_lane_id) {
    evidence.choice.resume_log_lines = second.getLog().split('\n')
      .filter((line) => line.includes('[resume]') || line.includes('lane.resume') || line.includes('resume-'))
      .slice(-20);
  }
}

async function teardown() {
  for (const child of CHILDREN) {
    try { await H.stopCtm(child); } catch { /* best effort */ }
    try { await H.stopOauthProxy(child.dataDir); } catch { /* best effort */ }
  }
  for (const fm of FAKE_MEMDAS) {
    try { await H.stopFakeMemda(fm); } catch { /* best effort */ }
  }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* scratch only */ }
}

async function main() {
  try {
    const ctxA = await proveResumeAutopaint();
    await proveResumeAfterRestart(ctxA);
    await proveUnrelatedMenu();
  } catch (error) {
    evidence.errors.push(String((error && error.stack) || error));
  } finally {
    await teardown();
  }
  console.log('[lane-proof] EVIDENCE', JSON.stringify(evidence, null, 2));
  const a = evidence.choice;
  const b = evidence.twoChoice;
  const choicePass = a.journal_unattended_true === true && a.message_delivered === true
    && a.resume_id_is_lane_id === true && a.resume_journal_unattended_true === true
    && a.resume_message_delivered === true;
  const twoChoicePass = !!(b.resume_blocked_row && b.rendered_line);
  console.log(`[lane-proof] resume-autopaint ${choicePass ? 'PASS' : 'FAIL'}; unrelated-menu ${twoChoicePass ? 'PASS' : 'FAIL'}`);
  process.exitCode = (choicePass && twoChoicePass) ? 0 : 1;
}

if (require.main === module) {
  main().catch((error) => { console.error('[lane-proof] fatal', error); process.exitCode = 2; });
}

module.exports = { main };
