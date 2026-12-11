'use strict';

// Launch a program lane (TL) session.
//
// ONE way to launch a program lane (TL) session on the LOCAL machine. The load-bearing property is
// that the model is ALWAYS explicit and comes ONLY from the caller's `model`/`route` arguments —
// never from a session's current model, never from the CLI's saved default. The box relay lives elsewhere;
// this module owns the local path.
//
// Why the model rides the CREATE argv (not the lead-model switch's one-shot restore override):
// that override is applied only when `msg._isRestore === true`
// (lib/session-create/provider-process.js). A lane launch is a FRESH create, so the override would be
// ignored. The caller argv IS honoured (`one-shot switch override > caller argv / ANTHROPIC_MODEL >
// pin > native`) and is stored with the session, so a later restore keeps the staffing model.
//
// Routed model (`route != null`): the route rides the CREATE MESSAGE as `_launchLeadRoute`, the ONE
// one-shot target the lead-model switch already uses, and the launch path honours it directly for a
// non-worker claude/codex/opencode lead
// (lib/session-create/provider-process/parts/01-read-codex.js — `Object.hasOwn(msg, '_launchLeadRoute')`
// wins over the stored row) so the spawn rides CTM's model proxy on that wire model.
//
// WHY THE ROW IS NOT WRITTEN BEFORE THE CREATE (the FK failure this file used to hit): the durable row
// `session_lead_route` carries `ctm_session_id ... REFERENCES ctm_sessions(id)`, and a BRAND-NEW session
// has NO `ctm_sessions` row until the create path's own transaction inserts it — which happens AFTER the
// PTY spawn. So a pre-create write
// can only fail `SQLITE_CONSTRAINT_FOREIGNKEY`. The same row is therefore written AFTER the create
// resolves (the `writeLeadRoute` dep), and only once the create's own detached persistence promise
// (`session._startupPersistence`) has settled — the point where the row its FK needs exists.
//
// I/O only through injected deps: createSession / recordBriefSubmission / writeLeadRoute /
// newSessionId, plus resolveGitCommonDir (an async git read; the caller may inject its own) and the
// optional dataDir / writeFile pair the over-cap brief file rides.
// The module never reads the calling session's model state; its only model input is its arguments.
//
// The brief is NOT typed into
// the PTY any more. It rides the CREATE argv as the CLI's positional launch prompt (both claude-code
// and codex-cli accept one; the same path lib/fleet-resolver-effects.js and lib/landing-fix-sessions.js
// already use via lib/agent-capabilities.js#launchPromptArgv). The old path — create, wait, then
// bracketed-paste + Enter — raced the TUI's boot (a lane got its Enter before the alt screen drew),
// so the brief could sit unsent for a long time. Two consequences the code below
// carries: (1) a brief larger than LANE_BRIEF_ARGV_MAX_BYTES is written to `<dataDir>/lane-briefs/` and
// the positional becomes a short pointer to that file; (2) the `lane-brief-<ticket>` submission
// row is still written — by `deps.recordBriefSubmission`, status `launched_with_prompt` — because every
// existing reader (lib/root-prompt-flow.js, the lane board, the fleet census) finds the brief by that id.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { execFile } = require('../process-launch');
const { getDataDir } = require('../data-dir');
const { launchPromptArgv } = require('../agent-capabilities');

// ASYNC, and promisified into a variable: main-thread-lint forbids a SYNC spawn anywhere in lib/** and
// a bare `execFile(` call site, so the promisified reference is what the git read below calls — the
// same shape lib/program/batch.js#gitRead and lib/program/batch-integrate.js#runProcess use.
const execFileAsync = promisify(execFile);

const {
  applyLaunchModelOverride, applyLaunchEffortOverride,
} = require('../launch-model-override');
const { injectCodexSandboxArgs } = require('../codex-sandbox-args');

const HARNESS_AGENT = Object.freeze({ 'claude-code': 'claude', 'codex-cli': 'codex' });
// The INVERSE of HARNESS_AGENT. A lane row
// can carry no harness at all (the adopt door, lib/program/program-ops.js#adoptLocalSession, writes one
// without it), and its relaunch then has only the resolved transcript's agent type to go on
// (`launch.agentType`: 'claude' | 'codex'). Exported so that derivation reads the ONE table below
// rather than a second literal that could drift from it.
const AGENT_HARNESS = Object.freeze({ claude: 'claude-code', codex: 'codex-cli' });
const HARNESS_CMD = Object.freeze({ 'claude-code': 'claude', 'codex-cli': 'codex' });
const LANE_BRIEF_CLIENT_MESSAGE_ID_PREFIX = 'lane-brief-';
// half of Linux MAX_ARG_STRLEN (131,072 = 32 × PAGE_SIZE, the per-ARGUMENT limit; macOS only has
// the total ARG_MAX). A brief at or under this rides argv verbatim; a bigger one rides a file.
const LANE_BRIEF_ARGV_MAX_BYTES = 65536;
const LANE_BRIEF_DIR_NAME = 'lane-briefs';
const LANE_BRIEF_FILE_MODE = 0o600;
const LANE_BRIEF_DIR_MODE = 0o700;
// The `reason` launchPromptArgv reports when a prompt cannot be an operand (leading `-`, a single bare
// word, empty). launchLaneSession turns it into the named launch failure `brief_not_argv_safe`.
const PROMPT_NOT_ARGV_SAFE = 'prompt_not_argv_safe';

// The Codex lane's explicit, config-independent posture.
//   - `features.default_mode_request_user_input=false` — Codex's `request_user_input` is a Plan-mode
//     feature upstream; pinning it OFF makes "a lane never asks the owner" independent of the owner's
//     personal ~.codex/config.toml, which lanes otherwise inherit.
//   - the sandbox + approval flags come from the SAME injector CTM already uses for CTM_CODEX_SANDBOX
//     (`--sandbox workspace-write --ask-for-approval on-request`), so there is one definition of the
//     posture; the injector is a no-op when the argv already carries one.
//   - `--add-dir <git common dir>` lets a lane working in a WORKTREE commit (the git dir lives outside
//     the workspace root) without escalating out of its sandbox.
const CODEX_ASK_USER_INPUT_OFF = Object.freeze(['-c', 'features.default_mode_request_user_input=false']);

/**
 * The git COMMON dir of `cwd` — absolute, '' when `cwd` is not a repository (or git is missing).
 *
 * ASYNC: CTM's server main thread must never block on a child process, so the read rides `execFile`
 * and `launchLaneSession` awaits this resolver (Codex lanes only). Never rejects: an unresolvable
 * directory must cost the lane its `--add-dir`, never its launch.
 * @param {string} cwd
 * @returns {Promise<string>}
 */
async function gitCommonDirOf(cwd) {
  const dir = String(cwd || '').trim();
  if (!dir) return '';
  try {
    const result = await execFileAsync('git', ['rev-parse', '--git-common-dir'], {
      cwd: dir, encoding: 'utf8', timeout: 5000,
    });
    // `promisify(execFile)` resolves `{stdout, stderr}` natively, but lib/hermetic-agent-child-process-
    // preload.js keeps the callback and drops `util.promisify.custom` — under the test suite the same
    // call resolves the bare stdout string, so both shapes are read.
    const stdout = result && typeof result === 'object' ? result.stdout : result;
    const raw = String(stdout == null ? '' : stdout).trim();
    return raw ? path.resolve(dir, raw) : '';
  } catch {
    // HANDLE: not a repository / no git / unusable cwd — `--add-dir` is skipped  and nothing else
    // about the launch changes.
    return '';
  }
}

function laneBriefClientMessageId(ticketId) {
  return `${LANE_BRIEF_CLIENT_MESSAGE_ID_PREFIX}${String(ticketId == null ? '' : ticketId)}`;
}

/**
 * The FIRST NON-EMPTY LINE of the text
 * actually delivered — the acknowledgement watch's own needle beside the ticket id. In file mode the
 * delivered text IS the pointer sentence, so the needle names the pointer, which is exactly what
 * the TL's first turn carries. Lives here (not in lib/program/lane-brief-ack.js) because the caller
 * that computes it is the launch, and lane-brief-ack already imports this module — one definition, no
 * require cycle. PURE.
 * @param {string} text
 * @returns {string}
 */
function firstNonEmptyLine(text) {
  for (const line of String(text === null || text === undefined ? '' : text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/** The positional a lane gets when its brief is too big for argv. Deliberately one sentence and
 *  no brief content: the file is the brief, and the pointer must stay small whatever the brief weighs. */
function laneBriefPointerText(filePath) {
  return 'Your lane brief is in ' + String(filePath) + '. Read the whole file first and follow it as your brief.';
}

/** The ticket id as a FILE NAME: a lane ticket is `[a-z0-9_]`, but a caller may hand anything, and a
 *  `/` or `..` must never be able to name a path outside `<dataDir>/lane-briefs`. */
function laneBriefFileName(ticketId) {
  return String(ticketId == null ? '' : ticketId).replace(/[^A-Za-z0-9_-]/g, '_');
}

// The rendered lane brief's FIRST LINE — lib/program/lane-create.js#renderLaneBrief opens with it, and
// lib/program/lane-brief-ack.js matches it as the delivery needle. Exported so a RELAUNCH prompt can
// open with the same line (the brief is already in the transcript, so that line is what identifies it)
// rather than spell the header a second time.
const LANE_BRIEF_HEADER_LINE = '# Program lane brief';

/**
 * The positional prompt a RELAUNCHED lane gets on its resume argv.
 *
 * WHY IT EXISTS. `resumeLaneRuntime` re-runs a provider in the lane's OWN session, and without a prompt
 * the fresh process sits at an empty composer: the status ledger reads `unknown:no-close-evidence`, the
 * event drain refuses to type into a non-idle session, and the queued EM message is never delivered.
 * This prompt wakes the process, tells it the brief above is unchanged, and asks for the one report that
 * clears the board's launch failure.
 *
 * The FIRST LINE is the brief's own first line (or `LANE_BRIEF_HEADER_LINE`), so the transcript turn it
 * produces is the turn lib/program/lane-brief-ack.js's watch matches on (first line + ticket id). It
 * opens with `#`, so `lib/agent-capabilities.js#launchPromptArgv` accepts it — no leading `-`, and it is
 * more than one bare word.
 * @param {{ticketId:string, briefFirstLine?:string|null, relaunchedAt?:string|null}} input
 * @returns {string}
 */
function laneResumePrompt({ ticketId, briefFirstLine, relaunchedAt } = {}) {
  const firstLine = String(briefFirstLine === null || briefFirstLine === undefined ? '' : briefFirstLine).trim()
    || LANE_BRIEF_HEADER_LINE;
  const ticket = String(ticketId === null || ticketId === undefined ? '' : ticketId).trim();
  const when = String(relaunchedAt === null || relaunchedAt === undefined ? '' : relaunchedAt).trim() || 'this moment';
  return [
    firstLine,
    '',
    `CTM relaunched this program lane (${ticket}) at ${when}. The lane brief earlier in this conversation is unchanged.`,
    'Pending messages from the program\'s manager follow this one.',
    'File a program_report now (state: progress) so the board sees this lane is alive again.',
  ].join('\n');
}

/** The one default writer: `mkdir -p` (0700) then tmp + rename (0600), so a reader never sees a
 *  half-written brief and the file is never group- or world-readable. Async only — CTM's server main
 *  thread must not block on disk (bin/main-thread-lint.js forbids the sync forms in lib/**). */
async function writeLaneBriefFile({ dir, filePath, text }) {
  await fs.promises.mkdir(dir, { recursive: true, mode: LANE_BRIEF_DIR_MODE });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmp, text, { mode: LANE_BRIEF_FILE_MODE });
  await fs.promises.rename(tmp, filePath);
}

/**
 * The launch prompt for one lane brief, and the mode it rides in.
 *   - at or under LANE_BRIEF_ARGV_MAX_BYTES → the brief itself, `mode: 'argv'`, no file;
 *   - bigger → the brief is written to `<dataDir>/lane-briefs/<ticketId>.md` (0600, atomic) and the
 *     prompt is the short pointer to it, `mode: 'file'`.
 * @param {{ticketId:string, briefText:string, dataDir?:string, writeFile?:Function}} input
 *   `dataDir` defaults to lib/data-dir.js#getDataDir(); `writeFile` defaults to the atomic writer above.
 * @returns {Promise<{prompt:string, mode:'argv'|'file', filePath:string|null}>}
 */
async function laneBriefLaunchPrompt({ ticketId, briefText, dataDir, writeFile } = {}) {
  const text = typeof briefText === 'string' ? briefText : '';
  // BYTES, not characters: the limit it guards is the kernel's byte limit.
  if (Buffer.byteLength(text, 'utf8') <= LANE_BRIEF_ARGV_MAX_BYTES) {
    return { prompt: text, mode: 'argv', filePath: null };
  }
  const dir = path.join(String(dataDir || getDataDir()), LANE_BRIEF_DIR_NAME);
  const filePath = path.join(dir, `${laneBriefFileName(ticketId)}.md`);
  const write = typeof writeFile === 'function' ? writeFile : writeLaneBriefFile;
  await write({ dir, filePath, text });
  return { prompt: laneBriefPointerText(filePath), mode: 'file', filePath };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function requireDep(deps, name) {
  const fn = deps && deps[name];
  if (typeof fn !== 'function') throw new TypeError(`program/lane-launch: deps.${name} is required`);
  return fn;
}

/**
 * Pure: the create argv for one lane launch. `args` is the caller's base argv (a fresh interactive
 * launch is `[]`); the model flag is placed by the SAME helper the lead-model switch uses, so Claude
 * gets `--model <m>` and Codex `-m <m>` in the CLI's own global position.
 *
 * The Codex branch additionally carries the lane posture (+): the `-c` feature pin, the
 * shared sandbox/approval flags, and `--add-dir <gitCommonDir>` when the caller resolved one, plus the
 * compaction limit — `-c model_auto_compact_token_limit=<n>` for the lane's arm
 * window. The compaction pair is emitted only for a LANE (a `ticketId` is supplied), which every
 * `launchLaneSession` call has and a bare argv-builder call does not. Claude's argv is untouched —
 * byte-identical to before this change.
 *
 * Adds `keepLaunchModel`: a RELAUNCH of a lane whose row recorded no model choice (an
 * ADOPTED lane) skips the model step entirely, so the resolved resume argv keeps whatever model its
 * transcript launch already carries, and the rest (effort, Codex posture, arm window / ticket
 * handling) still applies. `applied` is then true with `model` empty, instead of the `none` refusal.
 * Lane CREATE (`launchLaneSession`) never passes it: it still requires an explicit model.
 *
 * Adds `launchPrompt`: the lane brief as the CLI's positional initial prompt, appended LAST
 * — after every flag this builder places (the Codex feature pin, the sandbox/approval pair, the model
 * and effort flags, the compaction cap, `--add-dir`) — so no flag can ever be read as prompt text or
 * vice versa. Never a `--` terminator: lib/create/resolve-launch-params.js declines its approval-hook
 * injection for an argv whose terminator is not last. A prompt launchPromptArgv refuses (`prompt_not_
 * argv_safe`) is reported, not thrown: `{ applied:false, reason:'prompt_not_argv_safe' }`.
 * @param {{harness:string, model:string, effort?:string|null, args?:string[], gitCommonDir?:string,
 *          ticketId?:string, env?:NodeJS.ProcessEnv, keepLaunchModel?:boolean,
 *          launchPrompt?:string|null}} input
 *   `ticketId` selects the arm; `env` is the injectable flag source (defaults to process.env).
 * @returns {{args:string[], applied:boolean, reason:string}}
 */
function buildLaneArgv({
  harness, model, effort = null, args = [], gitCommonDir = '', ticketId = '', env,
  keepLaunchModel = false, launchPrompt = null,
} = {}) {
  const agent = HARNESS_AGENT[harness];
  if (!agent) return { args: Array.isArray(args) ? args.slice() : [], applied: false, reason: 'unsupported_harness' };
  const base = Array.isArray(args) ? args.slice() : [];
  // The feature pin is a global Codex option, so it must precede the model flag the shared helper lands.
  const prepared = agent === 'codex' ? [...CODEX_ASK_USER_INPUT_OFF, ...base] : base;
  // A relaunch that was told to keep the launch's model skips the step when no model was
  // recorded. An explicit `model` still goes through the helper (an invalid one is still refused).
  let out = prepared;
  if (!(keepLaunchModel && !model)) {
    const withModel = applyLaunchModelOverride({ agentType: agent, args: prepared, model });
    if (!withModel.applied) return withModel;
    out = withModel.args;
  }
  if (effort != null) {
    const withEffort = applyLaunchEffortOverride(out, agent, effort);
    if (withEffort.applied) out = withEffort.args;
  }
  if (agent === 'codex') {
    // The injector prepends `--sandbox <mode> --ask-for-approval <policy>`; `--add-dir` goes last so the
    // model/effort helpers above still see a plain interactive option block (both anchor on it).
    out = injectCodexSandboxArgs(out, { enabled: true }).args;
    // The codex twin of the lane's CLAUDE_CODE_AUTO_COMPACT_WINDOW, for this ticket's arm.
    const ticket = String(ticketId == null ? '' : ticketId).trim();
    if (ticket) out = [...out, ...require('../lead-session-policy').codexLaneCompactArgs({ ticketId: ticket }, env)];
    const commonDir = String(gitCommonDir || '').trim();
    if (commonDir) out = [...out, '--add-dir', commonDir];
  }
  // the brief is the LAST operand, after every flag above. `''`/null means "no launch prompt"
  // (a caller that only wants the flag composition); anything else is refused here, by the ONE rule
  // that knows which operand shapes a CLI can misread.
  if (launchPrompt != null && launchPrompt !== '') {
    let promptArgs;
    try {
      promptArgs = launchPromptArgv(agent, launchPrompt);
    } catch (error) {
      // REPORT: the caller names the refusal (`brief_not_argv_safe`); the argv is not built.
      const reason = String((error && error.code) || PROMPT_NOT_ARGV_SAFE);
      return { args: [], applied: false, reason };
    }
    out = [...out, ...promptArgs];
  }
  return { args: out, applied: true, reason: '' };
}

/**
 * Launch one program lane session locally.
 * @param {{ticketId:string, title:string, cwd:string, harness:string, model:string,
 *          effort?:string|null, route?:string|null, briefText:string}} input
 * @param {{createSession:Function, recordBriefSubmission?:Function, watchBriefDelivery?:Function,
 *          briefAckTimeoutMs?:number, writeLeadRoute?:Function, newSessionId?:Function,
 *          resolveGitCommonDir?:Function, dataDir?:string, writeFile?:Function}} deps
 *   `recordBriefSubmission({sessionId, ticketId, text, mode, messageId})` writes the
 *   `lane-brief-<ticket>` row (kept for existing readers; the brief itself is no longer typed).
 *   A failure to record is REPORTED (`brief_record_error`), never thrown: the session is already
 *   running with its brief.
 *   `watchBriefDelivery({sessionId, ticketId, firstLine, startedAt, timeoutMs})` starts the
 *   delivery acknowledgement (lib/program/lane-brief-ack.js) — fire-and-forget; a synchronous throw is
 *   REPORTED (`brief_watch_error`) and never fails the launch.
 * @returns {Promise<{ok:true, ctm_session_id:string, cwd:string, argv_model:string,
 *                    brief_delivery:{mode:string, message_id:string}, brief_record_error?:string,
 *                    brief_watch_error?:string}
 *                    | {ok:false, code:string, message:string}>}
 */
async function launchLaneSession(input = {}, deps = {}) {
  const ticketId = String(input.ticketId || '').trim();
  const title = String(input.title || '').trim();
  const cwd = String(input.cwd || '').trim();
  const harness = String(input.harness || '').trim();
  const model = String(input.model || '').trim();
  const effort = input.effort == null || input.effort === '' ? null : input.effort;
  const route = input.route == null || input.route === '' ? null : String(input.route).trim();
  const briefText = typeof input.briefText === 'string' ? input.briefText : '';
  const createSession = requireDep(deps, 'createSession');
  // NO `submitPrompt` dep any more — the brief is never typed. `recordBriefSubmission` is the
  // one submission-shaped dep left, and it only writes the row (no PTY write, no Enter).
  const recordBriefSubmission = typeof deps.recordBriefSubmission === 'function' ? deps.recordBriefSubmission : null;
  const newSessionId = typeof deps.newSessionId === 'function' ? deps.newSessionId : () => crypto.randomUUID();
  // the lane's git common dir, read through the injected seam (the real sync git read by default).
  const resolveGitCommonDir = typeof deps.resolveGitCommonDir === 'function' ? deps.resolveGitCommonDir : gitCommonDirOf;

  if (!ticketId) return fail('invalid_ticket', 'ticketId is required');
  if (!title) return fail('invalid_title', 'title is required');
  if (!cwd) return fail('invalid_cwd', 'cwd is required');
  const agent = HARNESS_AGENT[harness];
  if (!agent) return fail('invalid_harness', `Unsupported lane harness: ${harness}`);
  if (!model) return fail('invalid_model', 'model is required');
  if (!briefText) return fail('invalid_brief', 'briefText is required');

  // The launch prompt is computed BEFORE the create — an over-cap brief is on disk (0600)
  // before any process is spawned, so the positional the CLI receives always names a readable file.
  const launchPrompt = await laneBriefLaunchPrompt({
    ticketId, briefText, dataDir: deps.dataDir, writeFile: deps.writeFile,
  });

  // Resolving the git COMMON dir is a CODEX-only concern, so only a codex lane pays for the git read (a Claude lane's argv is
  // byte-identical to before, and its launch spawns nothing extra). The resolver is awaited: it is
  // async so the git spawn never blocks CTM's server main thread.
  const built = buildLaneArgv({
    harness, model, effort, args: [], ticketId, launchPrompt: launchPrompt.prompt,
    gitCommonDir: agent === 'codex' ? await resolveGitCommonDir(cwd) : '',
  });
  // a brief the CLI could misread as a flag/subcommand is a NAMED refusal with no session created
  // (the lane row then ends `launch_failed`/`brief_not_argv_safe`, never a session with no brief).
  if (!built.applied && built.reason === PROMPT_NOT_ARGV_SAFE) {
    return fail('brief_not_argv_safe', `The lane brief cannot ride the launch argv: ${built.reason}`);
  }
  if (!built.applied) return fail('model_override_not_applied', `Could not place the model flag: ${built.reason}`);

  // The id is allocated BEFORE the create so a routed launch can ride it on the create message
  // (`_launchLeadRoute`) — the id is the create's own idempotency key, so the spawn path and the
  // session it spawns are the same session.
  const id = String(newSessionId());
  // Remember this id as a program LANE, with the ticket its experimental
  // arm is derived from, before its createSession — so the spawn path gives it this lane's arm window
  // (A = 400000, B = 250000) instead of the 400000 every other lead gets.
  const leadPolicy = require('../lead-session-policy');
  const arm = leadPolicy.laneArm(ticketId);
  console.log(`[lead-policy] lane ${ticketId} arm ${arm.arm} window ${arm.window}`);
  leadPolicy.markProgramLaneSpawn(id, { ticketId });

  // A routed lane still requires the durability writer, but it is CALLED after the create (below):
  // `session_lead_route` FK needs the `ctm_sessions` row the create path inserts after the spawn.
  const writeLeadRoute = route && typeof deps.writeLeadRoute === 'function' ? deps.writeLeadRoute : null;
  if (route && !writeLeadRoute) return fail('lead_route_writer_missing', 'A routed lane requires deps.writeLeadRoute');

  let created = null;
  try {
    created = await createSession({
      id,
      cmd: HARNESS_CMD[harness],
      args: built.args,
      cwd,
      // A lane's name is a PROGRAM name — titleIntent:'program' stores source 'program'
      // (rank 40), status 'program_named', user_renamed 0. (Deliberately NOT titleIntent:'default',
      // which would demote it to rank 10.)
      title,
      titleIntent: 'program',
      model_id: model,
      createCwd: false,
      _isRestore: false,
      // Routed lane: the ONE one-shot target the lead-model switch already carries, read by the
      // spawn path BEFORE it consults the stored row — so a brand-new session's route needs no row yet.
      ...(route ? { _launchLeadRoute: { routeId: route, model, display: model } } : {}),
      // No `agentRole` and no worker-row field — a lane is a LEAD session, and no `_launch*` control keys ride it.
    });
  } catch (error) {
    return fail('session_create_failed', String((error && error.message) || error));
  }
  if (!created) return fail('session_create_failed', 'session create did not complete');

  // The route's DURABLE row, written now that its FK target exists (`ctm_sessions`). The create path
  // sends its `created` frame optimistically — its startup_tasks/ctm_sessions write is detached — so
  // wait on the SAME persistence promise the live session carries (the seam
  // lib/session-create/delegate-worker/parts/01-read-worker.js and lib/hub-bridge-box.js also await)
  // before writing a row the FK binds to that session. A failure here is a NAMED launch failure, never
  // an uncaught throw: the caller records `launch_failed` on the lane row, so the same slug can be
  // re-created on the SAME lane.
  if (route) {
    const pendingCreateRow = created && typeof created === 'object' ? created._startupPersistence : null;
    if (pendingCreateRow && typeof pendingCreateRow.then === 'function') {
      try {
        await pendingCreateRow;
      } catch (error) {
        // expected: the create path reports its own startup-record failure (its own error frame); the
        // write below then fails the FK and reports `lead_route_write_failed` — never silently nothing.
        void error;
      }
    }
    try {
      // The create transaction already wrote this row's full
      // binding (profile_fingerprint / facts_revision / process_generation); this post-create write
      // carries only route+model, so it must not upsert the binding fields away. `preserveBinding`
      // keeps the existing row untouched when it names the same route and model.
      await writeLeadRoute({ ctmSessionId: id, agent, routeId: route, model, display: model, preserveBinding: true });
    } catch (error) {
      return fail('lead_route_write_failed', String((error && error.message) || error), { ctm_session_id: id });
    }
  }

  // NOTHING is typed. The brief rode the argv above; what remains is the RECORD every existing
  // reader looks for — the `lane-brief-<ticket>` row, under the same idempotent id, now status
  // `launched_with_prompt`. A record failure is REPORTED, never fatal: the session is already running
  // with its brief, and failing the whole launch would orphan a live session over a bookkeeping row.
  const messageId = laneBriefClientMessageId(ticketId);
  // The instant the row is written — the acknowledgement watch's transcript-freshness floor.
  const recordedAt = Date.now();
  let briefRecordError = '';
  if (!recordBriefSubmission) {
    briefRecordError = 'deps.recordBriefSubmission is not configured';
  } else {
    try {
      const row = await recordBriefSubmission({
        sessionId: id, ticketId, text: briefText, mode: launchPrompt.mode, messageId,
      });
      if (!row) briefRecordError = 'the submission record was not created';
    } catch (error) {
      // REPORT: named in the return value (`brief_record_error`), never a throw — see above.
      briefRecordError = String((error && error.message) || error);
    }
  }

  // Start the DELIVERY WATCH over the row just written — "does the provider transcript
  // hold this brief as a user turn?". Fire-and-forget: `deps.watchBriefDelivery` returns immediately (it
  // schedules its own reads) and a synchronous throw is REPORTED (`brief_watch_error`), never fatal — the
  // session is already running with its brief, and the watch is an observation, not the delivery itself.
  const watchBriefDelivery = typeof deps.watchBriefDelivery === 'function' ? deps.watchBriefDelivery : null;
  let briefWatchError = '';
  if (!watchBriefDelivery) {
    briefWatchError = 'deps.watchBriefDelivery is not configured';
  } else {
    try {
      const watching = watchBriefDelivery({
        sessionId: id,
        ticketId,
        firstLine: firstNonEmptyLine(launchPrompt.prompt),
        // The transcript-freshness floor: a turn older than this launch is not this brief.
        startedAt: recordedAt,
        // The LAUNCH STAMP: this spawn's own instant and kind, written onto the lane row by the watch
        // (lib/program/lane-brief-ack.js#markLaneBrief) so lib/program/lane-launch-failure.js measures
        // THIS launch — a later relaunch must not inherit this process's reports.
        launchedAt: recordedAt,
        epoch: 'create',
        // Optional seam (a caller may shorten/lengthen the 60 s bound); undefined → the watch's own
        // LANE_BRIEF_ACK_TIMEOUT_MS default.
        timeoutMs: deps.briefAckTimeoutMs,
      });
      // An async rejection is REPORTED to the log; nothing awaits the watch, so it must not become an
      // unhandled rejection.
      if (watching && typeof watching.catch === 'function') {
        watching.catch((error) => {
          console.warn('[lane-brief-ack] delivery watch failed:', (error && error.message) || error);
        });
      }
    } catch (error) {
      // REPORT: named in the return value (`brief_watch_error`), never a throw — see above.
      briefWatchError = String((error && error.message) || error);
    }
  }

  return {
    ok: true,
    ctm_session_id: id,
    cwd,
    argv_model: model,
    brief_delivery: { mode: launchPrompt.mode, message_id: messageId },
    ...(briefRecordError ? { brief_record_error: briefRecordError } : {}),
    ...(briefWatchError ? { brief_watch_error: briefWatchError } : {}),
  };
}

module.exports = {
  HARNESS_AGENT, AGENT_HARNESS, HARNESS_CMD, LANE_BRIEF_CLIENT_MESSAGE_ID_PREFIX,
  LANE_BRIEF_ARGV_MAX_BYTES, LANE_BRIEF_HEADER_LINE, PROMPT_NOT_ARGV_SAFE,
  laneBriefClientMessageId, laneBriefPointerText, laneBriefLaunchPrompt, firstNonEmptyLine,
  laneResumePrompt,
  buildLaneArgv, launchLaneSession, gitCommonDirOf,
  CODEX_ASK_USER_INPUT_OFF,
};
