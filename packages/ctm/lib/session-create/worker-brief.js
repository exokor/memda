'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
// The generation's absolute expiry has ONE owner -- the budget module already
// exports it (request-budget.js: ABSOLUTE_LIFETIME_MS, the 24 h session lifetime delegate-worker.js
// mints a generation's token for). worker-brief only RENDERS that number, so it never becomes a
// second hardcoded 24 h that could drift. The import stays acyclic: request-budget's closure is
// worker-failure-classify/output-cap/worker-clock/model-pricing, none of which reaches session-create,
// and worker-clock loads its native binding (koffi) lazily inside createWorkerClock, so importing
// this module loads no native clock binding at module load; the dependency closure may still read
// the static pricing seed.
const { ABSOLUTE_LIFETIME_MS, LEASE_CEILING } = require('../model-proxy/request-budget');

const DEFAULT_MAX_BYTES = 262144;
const READ_CHUNK_BYTES = 64 * 1024;
const REPORT_SECTION_HEADING = /^##[ \t]+Report path[ \t]*#*[ \t]*$/i;
const OWNED_FILES_HEADING = /^##[ \t]+Files owned\b.*$/i;
const ANY_HEADING = /^#{1,6}[ \t]+/;
const LAUNCHER_PATH_NOTE = /^(?:the[ \t]+)?launcher[ \t]+supplies[ \t]+(?:(?:the|this)[ \t]+)?(?:canonical[ \t]+)?(?:report[ \t]+)?path\.?$/i;
// A labeled/Write-report line is a sentence, so its path may carry the sentence's own final
// punctuation (`Write your report to /tmp/report.md.`, `Report path: /tmp/report.md;`).
const REPORT_PATH_SENTENCE_PUNCTUATION = /[.,;]$/;

class WorkerBriefError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'WorkerBriefError';
    this.code = code;
    if (details && typeof details === 'object') this.details = details;
  }
}

const REFERENCE_EXTENSIONS = /\.(?:js|mjs|cjs|ts|json|md|sh|html|yml|yaml|toml|py)$/;
const OUT_OF_SCOPE_HEADING = /^##[ \t]+Out of scope[ \t]*#*[ \t]*$/i;

function referenceCandidate(token) {
  let t = token.replace(/^["'(]+/, '').replace(/["')]+$/, '').replace(/[.,;:]+$/, '').replace(/["']+$/, '');
  if (!t || !t.includes('/') || !REFERENCE_EXTENSIONS.test(t)) return null;
  if (t.includes('://') || t.includes('{{') || /[*?[\]<>]/.test(t)) return null;
  if (/^[-~$]/.test(t) || t.includes('=')) return null;
  return t;
}

const RUNNABLE_COMMANDS = new Set(['node', 'bash', 'sh', 'zsh', 'npm', 'npx', 'cat', 'sed', 'ls', 'git', 'python3', 'python']);

// First command word of a fenced line, skipping `$ `, NAME=value assignments, `env` and `-u NAME`.
function commandOf(line) {
  const words = line.replace(/^\$\s+/, '').split(/\s+/);
  let i = 0;
  while (i < words.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || words[i] === 'env') i += 1;
    else if (words[i] === '-u') i += 2;
    else break;
  }
  return words[i] || '';
}

// Rule A: tokens in an OUTPUT position name a path the command WRITES (a scratch output), so a
// missing one is never refused. Three shapes: the operand of a redirection (`>`, `>>`, `2>`, `&>`,
// `1>`, space- or glued-form), an argument of `tee` (with or without `-a`), and the value of an
// output-shaped flag (`-o`, or a long flag whose name contains out/report/write/dest/receipt/log/save).
// A `--flag=value` token carries `=` and is never a path candidate at all (referenceCandidate rejects
// it), so only the space-separated flag form needs the next-token rule.
const REDIRECT_OP = /^(?:>>|&>|1>|2>|>)$/;
const GLUED_REDIRECT = /^(?:>>|&>|1>|2>|>)(.+)$/;
const OUTPUT_FLAG = /^--[^=\s]*(?:out|report|write|dest|receipt|log|save)/i;

// Indexes of the tokens on a fenced line that sit in an output position (Rule A).
function outputTokenIndexes(words) {
  const out = new Set();
  let tee = false;
  let next = false;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!w) continue;
    if (next) { out.add(i); next = false; continue; }
    if (tee) {
      // `tee`'s arguments end at the next control operator; the following command's tokens are inputs.
      if (/^(?:&&|\|\||;|\||&)$/.test(w)) { tee = false; continue; }
      if (!w.startsWith('-')) out.add(i);
      continue;
    }
    if (REDIRECT_OP.test(w)) { next = true; continue; }
    if (GLUED_REDIRECT.test(w)) { out.add(i); continue; }
    if (w === 'tee') { tee = true; continue; }
    if (w === '-o' || OUTPUT_FLAG.test(w)) { next = true; continue; }
  }
  return out;
}

// Rule B: the script a `node <script>` command runs, as written, or null. A runner that
// resolves its own relative arguments (run-test-suite.js, run-hermetic.js) reads them against its OWN
// package root, not cwd, so a missing argument is also accepted when it exists under that root.
function scriptOf(rest) {
  const words = rest.split(/\s+/);
  let i = 0;
  while (i < words.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || words[i] === 'env') i += 1;
    else if (words[i] === '-u') i += 2;
    else break;
  }
  if (words[i] !== 'node') return null;
  const script = words[i + 1];
  if (!script || script.startsWith('-')) return null;
  const t = script.replace(/^["']+/, '').replace(/["']+$/, '');
  return t || null;
}

// (`cd`): a fenced line whose command is `cd <dir>` -- exactly, or followed by `&& <command>` --
// moves the block into <dir>, so the RELATIVE paths after it resolve against that directory, not cwd.
// The move is per-block and resets at the closing fence. A quoted/escaped dir is not a shape a brief
// is asked to use; only a bare word is read.
const CD_PREFIX = /^cd[ \t]+(\S+)[ \t]*(?:&&[ \t]*([\s\S]*))?$/;

// The base directory a `cd` moved into, kept as written when absolute and cwd-relative otherwise.
// A relative `cd ..` that would climb above cwd's root is clamped to cwd: the check may narrow inside
// cwd, never wander outside it.
function cdBase(base, dir) {
  if (path.isAbsolute(dir)) return path.normalize(dir);
  const joined = path.join(base || '.', dir);
  const absolute = path.isAbsolute(joined);
  const segments = [];
  for (const segment of joined.split(/[\\/]+/)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (segments.length) segments.pop(); continue; }
    segments.push(segment);
  }
  return absolute ? path.sep + segments.join('/') : segments.join('/');
}

// Paths a brief passes as arguments to a command inside a fenced block (the shape that aborts a
// runner), and placeholders it uses. Prose/inline-backtick paths may be files to create: not checked.
// Out-of-scope sections are exempt: they name things deliberately NOT to be touched.
//
// `paths` stays the flat, as-written list (unchanged shape); `entries` pairs each written path with
// the base directory in force on that line AND the 1-based line it appears on, so loadWorkerBrief can
// resolve a path inside a `cd` block while still REPORTING it exactly as the brief wrote it, and name
// the line a missing path came from (Rule D). An entry also carries `output` (Rule A: an
// output-position token, created by the command) and `script` (Rule B: the `node <script>` script, so
// a missing argument can be re-tried against the script's package root). `placeholderLines` mirrors
// `placeholders` with the first line each unknown placeholder appears on.
function collectBriefReferences(text) {
  const paths = new Set();
  const entries = [];
  const seen = new Set();
  const placeholders = new Set();
  const placeholderLines = [];
  const lines = text.split(/\r?\n/);
  for (let li = 0; li < lines.length; li += 1) {
    for (const m of lines[li].matchAll(/\{\{\s*([^{}\s]+)\s*\}\}/g)) {
      if (m[1] === 'report_path' || placeholders.has(m[1])) continue;
      placeholders.add(m[1]);
      placeholderLines.push({ name: m[1], line: li + 1 });
    }
  }
  let inFence = false;
  let outOfScope = false;
  let base = '';
  for (let li = 0; li < lines.length; li += 1) {
    const trimmed = lines[li].trim();
    if (/^```|^~~~/.test(trimmed)) { inFence = !inFence; base = ''; continue; }
    if (!inFence && /^##[ \t]+/.test(trimmed)) outOfScope = OUT_OF_SCOPE_HEADING.test(trimmed);
    if (outOfScope || !inFence) continue;
    // `cd <dir>` leads a line: a `cd <dir> && <cmd>` line scopes ITS OWN paths to <dir> relative to
    // the block's current base and does NOT move the base (each such line is an independent
    // copy-paste one-liner, Rule E); a bare `cd <dir>` line moves the base for the rest of the block.
    let rest = trimmed.replace(/^\$\s+/, '');
    let lineBase = base;
    let sawCd = false;
    for (let cd = CD_PREFIX.exec(rest); cd; cd = CD_PREFIX.exec(rest)) {
      sawCd = true;
      lineBase = cdBase(lineBase, cd[1]);
      rest = (cd[2] || '').trim();
      if (!rest) break;
    }
    if (sawCd && !rest) { base = lineBase; continue; }
    if (!rest || !RUNNABLE_COMMANDS.has(commandOf(rest))) continue;
    const script = scriptOf(rest);
    const words = rest.split(/\s+/);
    const outputs = outputTokenIndexes(words);
    for (let i = 0; i < words.length; i += 1) {
      const token = words[i];
      if (!token) continue;
      const glued = GLUED_REDIRECT.exec(token);
      const candidate = referenceCandidate(glued ? glued[1] : token);
      if (!candidate) continue;
      const output = outputs.has(i) || Boolean(glued);
      paths.add(candidate);
      const key = `${lineBase}\u0000${candidate}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ path: candidate, base: lineBase, line: li + 1, output, script });
    }
  }
  return { paths: [...paths], entries, placeholders: [...placeholders], placeholderLines };
}

function renderedBriefPathForSession(reportPath, ctmSessionId, invalidPathError) {
  const reportsDir = path.dirname(path.resolve(reportPath));
  const resolved = path.resolve(reportsDir, `${ctmSessionId}.brief.md`);
  if (resolved !== reportsDir && !resolved.startsWith(reportsDir + path.sep)) {
    const message = 'ctm_session_id resolves outside the worker-reports directory';
    throw typeof invalidPathError === 'function'
      ? invalidPathError(message)
      : new WorkerBriefError('session_invalid', message);
  }
  return resolved;
}

async function validateWorkerCwd(cwd) {
  if (!cwd || typeof cwd !== 'string') throw new WorkerBriefError('cwd_invalid', 'cwd is required');
  let stat;
  try { stat = await fs.stat(cwd); } catch { throw new WorkerBriefError('cwd_invalid', `cwd does not exist: ${cwd}`); }
  if (!stat.isDirectory()) throw new WorkerBriefError('cwd_invalid', `cwd is not a directory: ${cwd}`);
}

async function validateBriefPath(briefPath) {
  if (!briefPath || typeof briefPath !== 'string') throw new WorkerBriefError('brief_missing', 'brief_path is required');
  if (!path.isAbsolute(briefPath)) throw new WorkerBriefError('brief_missing', 'brief_path must be absolute');
  let stat;
  try { stat = await fs.stat(briefPath); } catch { throw new WorkerBriefError('brief_missing', `brief_path does not exist: ${briefPath}`); }
  if (!stat.isFile()) throw new WorkerBriefError('brief_missing', `brief_path is not a file: ${briefPath}`);
}

async function validateBriefRealpathInsideCwd(briefPath, cwd) {
  let realCwd;
  let realBrief;
  try { [realCwd, realBrief] = await Promise.all([fs.realpath(cwd), fs.realpath(briefPath)]); }
  catch { throw new WorkerBriefError('brief_missing', 'brief_path or cwd could not be resolved'); }
  const relative = path.relative(realCwd, realBrief);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new WorkerBriefError('brief_path_outside_cwd', 'brief_path must resolve inside cwd');
  }
  return { realCwd, realBrief };
}

function reportDeclarations(text) {
  const lines = text.split(/\r?\n/);
  const declarations = [];
  let inReportSection = false;
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (REPORT_SECTION_HEADING.test(trimmed)) {
      inReportSection = true;
      continue;
    }
    if (inReportSection && ANY_HEADING.test(trimmed)) inReportSection = false;
    if (!inReportSection || LAUNCHER_PATH_NOTE.test(trimmed)) continue;

    // Supported declarations are a labeled `Report path: ...` line, a
    // `Write [the|your] report to ...` line, or a standalone absolute/backticked
    // path. Optional list markers are accepted; backticked relatives are based
    // on the brief file's directory. No other prose is treated as a path.
    const labeled = /^(?:[-*][ \t]+)?Report path:[ \t]*(.+?)[ \t]*$/i.exec(trimmed);
    const writeLine = /^(?:[-*][ \t]+)?Write[ \t]+(?:(?:the|your)[ \t]+)?report[ \t]+to[ \t]+(.+?)[ \t]*$/i.exec(trimmed);
    const standalone = /^`([^`]+)`[:.]?$/.exec(trimmed);
    let value = labeled ? labeled[1] : writeLine ? writeLine[1] : standalone ? `\`${standalone[1]}\`` : path.isAbsolute(trimmed) ? trimmed : null;
    // The labeled and Write-report forms are prose sentences, so the declared path may end with the
    // sentence's own `.`, `,` or `;`. Drop exactly one such character when what remains is an
    // absolute path; the standalone and backticked forms keep their own punctuation handling.
    if (value && (labeled || writeLine)) {
      const candidate = value.trim();
      if (REPORT_PATH_SENTENCE_PUNCTUATION.test(candidate) && path.isAbsolute(candidate.slice(0, -1))) {
        value = candidate.slice(0, -1);
      }
    }
    if (!value) continue;
    const backticked = /^`([^`]+)`[:.]?$/.exec(value.trim());
    const declaredPath = backticked ? backticked[1] : value.trim();
    if (path.isAbsolute(declaredPath)) {
      declarations.push(path.resolve(declaredPath));
    } else if (backticked) {
      // Relative declarations are defined relative to the brief file's directory.
      declarations.push({ relative: declaredPath });
    }
  }
  return declarations;
}

// The worker's own budget, stated once in the brief (generation 1) and again in the resume prompt (generation 2+).
// The proxied sentence names the TASK numbers -- the task's request cap (base x
// ceiling) and the task's used/remaining request carry -- while a proxyless one has a plain turn cap.
//
// the worker's own budget, stated once in the brief (generation 1) and again in the resume prompt (generation 2+).
// The proxied sentence names the TASK numbers -- the task's request cap (base x
// ceiling) and the task's used/remaining request carry -- while a proxyless one has a plain turn cap.
//
// in that sentence has
// TWO independent dimensions and never conflates them.
//   (1) Work time is host-AWAKE time, not wall time: one base allowance per lease, so the current
//       lease's allowance is base x lease.
//   (2) The absolute expiry is per GENERATION and runs from that generation's mint -- "24 hours
//       from generation mint, never extended by lease" -- so the sentence must never describe it as a
//       task-wide clock, and never as task elapsed/remaining time. It is read from the budget
//       module (ABSOLUTE_LIFETIME_MS above), not restated here; a renewal, a resume or the request
//       carry never extends it, and a read-only review generation has the same independent expiry
//       even though its own lease renews only on report growth .
// sentence also states the one bounded final response CTM may request near the allowance, so
// a worker asked for it adds no new tools or work. The request numbers, the no-charge resume and the
// proxyless turn-cap sentence are unchanged.
const ABSOLUTE_LIFETIME_HOURS = ABSOLUTE_LIFETIME_MS / (60 * 60 * 1000);

// The review worker's shell sentence. The decision is the caller's -- `reviewShell` is
// `{ granted, reason, pathPrefix? } | null`, the same object the launch takes, plus an optional
// `testCommand` (a single-file test form; its clause is advertised only once one is MEASURED to run
// under the review sandbox). Under the review sandbox the broker-compliant single-file forms
// ones (tools/with-test-slots.js, bin/run-test-suite.js) both die with EROFS, because each creates its
// run root under a host /tmp that the sandbox block leaves read-only, while a bare `node --test
// <file>` is the form AGENTS.md §Test hygiene forbids on the gate's path. So no form is both
// measured-good and broker-compliant and the sentence carries `lints` alone. `undefined`/`null`
// keeps today's sentence exactly, so a codex/dsh review worker and any caller that does not thread
// the decision render the unchanged brief byte for byte.
function reviewShellSentence(reviewShell) {
  if (reviewShell === undefined || reviewShell === null) return ' You have no shell on this machine; say what you could not verify.';
  if (!reviewShell.granted) {
    const reason = typeof reviewShell.reason === 'string' && reviewShell.reason ? reviewShell.reason : 'probe_unavailable';
    return ` You have no shell on this machine (${reason}); say what you could not verify.`;
  }
  const testCommand = typeof reviewShell.testCommand === 'string' && reviewShell.testCommand ? ` and ${reviewShell.testCommand}` : '';
  return ` You have a read-only shell: git log/show/diff (use \`git show main:<path>\` to read main), lints${testCommand} run; any write outside $TMPDIR and any network access fail.`;
}

function budgetSentence({ proxied, values, task = { lease: 1, ceiling: LEASE_CEILING, used: 0 }, profile = 'implementation', reviewShell, probeDoor } = {}) {
  if (proxied) {
    const base = Number(values && values.maxProviderRequests);
    const minutes = Math.round(Number(values && values.deadlineMs) / 60000);
    if (!(base > 0) || !(minutes > 0)) return '';
 // a read-only review
    // worker's lease DOES renew -- on report growth (worker-progress-guard's report_growth evidence),
    // so the sentence states the renewal truthfully and names the two habits that produce it (a report
    // skeleton early, a finding added as it is confirmed). Same base/minutes validation above.
    // the awake allowance and the generation's own absolute expiry are stated independently --
    // the reviewer's renewal never extends its generation's own mint clock.
    if (profile === 'review') return `Budget: ${base} provider requests per lease; each run stops after ${minutes} minutes of host-awake time. Your lease renews only when your report grows: write a report skeleton within your first 15 tool calls, then add each finding as you confirm it.${reviewShellSentence(reviewShell)}${probeDoorSentence(probeDoor)} Independently, this generation expires ${ABSOLUTE_LIFETIME_HOURS} hours after it was minted and nothing extends that absolute expiry. Near the allowance CTM may ask for one final bounded response; make no new tool calls after it. Your lead can resume you.`;
    const lease = Number(task.lease), ceiling = Number(task.ceiling), used = Number(task.used);
    if (!Number.isInteger(lease) || lease < 1 || !Number.isInteger(ceiling) || ceiling < lease || !Number.isInteger(used) || used < 0) return '';
    const remaining = Math.max(0, base * lease - used);
    return `Budget: ${base} provider requests per lease; this task may use up to ${base * ceiling} (${used} used so far, ${remaining} left at lease ${lease} of ${ceiling}). Work time is host-awake time: ${minutes} minutes per lease, so this lease allows ${minutes * lease} minutes of awake work; independently, this generation expires ${ABSOLUTE_LIFETIME_HOURS} hours after it was minted, and a renewal never extends that absolute expiry.${probeDoorSentence(probeDoor)} A lease renews in place while you make verifiable progress (file writes), and a resume by your lead never costs one. Near the allowance CTM may ask for one final bounded response; make no new tool calls or edits after it. Write your report before you stop making changes; your lead can resume you.`;
  }
  const maxTurns = Number(values && values.maxTurns);
  if (!Number.isInteger(maxTurns) || maxTurns <= 0) return '';
  return `Budget: ${maxTurns} turns. Write your report by turn ${Math.ceil(0.8 * maxTurns)}; your lead can resume you.`;
}

function appendBudget(text, budget) {
  const sentence = budgetSentence(budget);
  return sentence ? `${text.trimEnd()}\n\n## Budget\n${sentence}\n` : text;
}

// ONE
// model-agnostic sentence naming the probe tool, for BOTH worker profiles.
//
// The caller's decision object is `{ mounted: boolean, reason?: string }`; `undefined`/`null` renders
// NOTHING, so a caller that does not thread it -- and every launch with `CTM_PROBE_DOOR=0`, which
// threads nothing -- is byte-identical to the unchanged brief. A session whose harness cannot
// mount MCP reads the second sentence instead. The text is a constant, never interpolated with a
// model, harness or route name: every model must receive the same bytes.
//
// `reviewShellSentence`: that sentence is also the pinned `reviewShell` object on
// the worker recipe (delegate-worker/parts/01-read-worker.js writes it into `launch_json`, and the
// warm resume compares it -- `review_shell_changed`). Threading a second decision through that object
// would change a pinned byte string; the probe sentence instead rides the same Budget section for both
// profiles, which is where `reviewShellSentence`'s own output already lands.
const PROBE_DOOR_TOOL_SENTENCE = ' You can settle a belief by running code: call `probe_run` (an existing test at head, or a short probe at merge_base and head); each call returns a receipt id to cite.';
const PROBE_DOOR_UNAVAILABLE_SENTENCE = ' The probe door is unavailable in this session.';

function probeDoorSentence(probeDoor) {
  if (probeDoor === undefined || probeDoor === null) return '';
  return probeDoor.mounted === true ? PROBE_DOOR_TOOL_SENTENCE : PROBE_DOOR_UNAVAILABLE_SENTENCE;
}

// The execution profile resolves after the brief is first validated; this re-renders the same brief with its Budget section.
// `reviewShell` -- the caller's granted/reason decision -- rides through to
// the review budget sentence; absent, the text is unchanged. `probeDoor` rides the same way.
function renderedBriefWithBudget(rendered, values, { proxied, profile, reviewShell, probeDoor } = {}) {
  const text = appendBudget(rendered.renderedText, { proxied: !!proxied, values, profile, reviewShell, probeDoor });
  if (text === rendered.renderedText) return rendered;
  return { ...rendered, renderedText: text, renderedSha256: crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex') };
}

const pathExists = (target) => fs.stat(target).then(() => true, () => false);

// Rule B: the nearest ancestor directory of `scriptAbs`, at or below cwd, that holds a `package.json`
// -- the root a `node <script>` runner resolves its own relative arguments against. null when the
// script does not exist, sits outside cwd, or no ancestor holds a package.json.
async function packageRootForScript(scriptAbs, cwd) {
  if (!(await pathExists(scriptAbs))) return null;
  const root = path.resolve(cwd);
  let dir = path.dirname(path.resolve(scriptAbs));
  for (;;) {
    const rel = path.relative(root, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (await pathExists(path.join(dir, 'package.json'))) return dir;
    if (dir === root) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// What the brief OWNS, read by the manifest's own parser (never re-parsed here). A manifest this
// parser refuses contributes nothing to the existence check -- that refusal belongs to the launch door
// (parseOwnedPaths in delegate-worker/parts/01-read-worker.js), so this reader must not turn one
// brief error into a different one.
function ownedPathSet(text, cwd) {
  try {
    return new Set(ownedPaths(text, cwd));
  } catch {
    // HANDLE: an absent/invalid `## Files owned` section owns nothing here; its own refusal is the
    // launch door's, so the existence check below simply has no owned paths to exempt.
    return new Set();
  }
}

async function loadWorkerBrief(briefPath, { reportPath, maxBytes = DEFAULT_MAX_BYTES, cwd, budget } = {}) {
  if (typeof reportPath !== 'string' || !path.isAbsolute(reportPath)) {
    throw new WorkerBriefError('brief_report_path_invalid', 'reportPath must be an absolute path');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new WorkerBriefError('brief_max_bytes_invalid', 'maxBytes must be a nonnegative safe integer');
  }
  if (typeof briefPath !== 'string' || !briefPath) {
    throw new WorkerBriefError('brief_unreadable', 'brief file could not be read');
  }

  const canonicalReportPath = path.resolve(reportPath);
  const readLimit = maxBytes + 1;
  const readBuffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, readLimit || 1));
  let handle;
  try {
    handle = await fs.open(briefPath, 'r');
  } catch {
    throw new WorkerBriefError('brief_unreadable', 'brief file could not be read');
  }

  const chunks = [];
  let totalBytes = 0;
  let readError = null;
  try {
    while (totalBytes < readLimit) {
      const requested = Math.min(readBuffer.length, readLimit - totalBytes);
      const { bytesRead } = await handle.read(readBuffer, 0, requested, totalBytes);
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(readBuffer.subarray(0, bytesRead)));
      totalBytes += bytesRead;
    }
  } catch {
    readError = new WorkerBriefError('brief_unreadable', 'brief file could not be read');
  }

  let closeError = null;
  try {
    await handle.close();
  } catch {
    closeError = new WorkerBriefError('brief_unreadable', 'brief file could not be closed');
  }
  if (readError) throw readError;
  if (closeError) throw closeError;
  if (totalBytes > maxBytes) {
    throw new WorkerBriefError('brief_too_large', `brief exceeds the ${maxBytes} byte limit`);
  }

  const originalBytes = Buffer.concat(chunks, totalBytes);
  const originalText = originalBytes.toString('utf8');
  const renderedText = originalText.replaceAll('{{report_path}}', canonicalReportPath);
  let hasCanonicalDeclaration = false;
  for (const declaration of reportDeclarations(renderedText)) {
    const declaredPath = typeof declaration === 'string'
      ? declaration
      : path.resolve(path.dirname(briefPath), declaration.relative);
    if (declaredPath !== canonicalReportPath) {
      throw new WorkerBriefError('brief_report_path_conflict', `brief declares a different report path: ${declaredPath}`, { declared: declaredPath });
    }
    hasCanonicalDeclaration = true;
  }
  const refs = collectBriefReferences(renderedText);
  if (refs.placeholders.length) {
    const detail = refs.placeholderLines.map((p) => `line ${p.line}: \`{{${p.name}}}\``).join('; ');
    throw new WorkerBriefError(
      'brief_placeholder_unknown',
      `brief uses unknown placeholder(s): ${detail}. Fix: only \`{{report_path}}\` is rendered -- write any other double-brace text differently.`,
      { placeholders: refs.placeholders },
    );
  }
  if (typeof cwd === 'string' && cwd) {
    const resolvedCwd = path.resolve(cwd);
    const checked = refs.entries
      .map((entry) => ({ entry, refPath: entry.path, resolved: path.resolve(cwd, entry.base || '', entry.path) }))
      .filter((entry) => entry.resolved !== canonicalReportPath);
    const exists = await Promise.all(checked.map((entry) => pathExists(entry.resolved)));
    const missing = [];
    const missingLines = [];
    let owned = null;
    for (let i = 0; i < checked.length; i += 1) {
      if (exists[i]) continue;
      const { entry } = checked[i];
      // Rule A1/A2: a token in an output position (a redirection target, a `tee` argument, or the
      // value of an output-shaped flag) names a path the command CREATES -- never required to exist.
      if (entry.output) continue;
      // Rule A3: an ABSOLUTE path outside cwd is a scratch/output dir; the door polices cwd only,
      // so it must not refuse what is not under cwd.
      if (path.isAbsolute(entry.path)) {
        const rel = path.relative(resolvedCwd, checked[i].resolved);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
      }
      // Rule B: a `node <script>` runner resolves its own relative arguments against the
      // script's package root, so a missing argument is accepted when it exists under that root.
      if (entry.script) {
        const scriptAbs = path.resolve(cwd, entry.base || '', entry.script);
        const pkgRoot = await packageRootForScript(scriptAbs, resolvedCwd);
        if (pkgRoot && await pathExists(path.resolve(pkgRoot, entry.path))) continue;
      }
      // A file the brief owns (its `## Files owned` manifest) and that the fenced commands pass as
      // an argument is one the worker is meant to CREATE -- not required to exist yet, as long as the
      // directory it lands in does. Every other missing path is still refused. The manifest is read
      // only once some path is actually missing, so an all-present brief never pays for the parse.
      if (owned === null) owned = ownedPathSet(renderedText, cwd);
      const normalised = path.relative(resolvedCwd, checked[i].resolved).split(path.sep).join('/');
      if (owned.has(normalised) && await pathExists(path.dirname(checked[i].resolved))) continue;
      if (!missing.includes(checked[i].refPath)) {
        missing.push(checked[i].refPath);
        missingLines.push(entry.line);
      }
    }
    if (missing.length) {
      // Rule D: every refusal names the brief line and the fix (single-line message).
      const detail = missing.map((p, idx) => `line ${missingLines[idx]}: \`${p}\``).join('; ');
      throw new WorkerBriefError(
        'brief_references_missing_paths',
        `brief names ${missing.length} path(s) that do not exist under cwd: ${detail}. Fix: correct the path (cwd-relative, or relative to a \`cd <dir> &&\` on that line); if the command creates it, pass it after an output flag or redirection, or list it under "## Files owned" with an existing directory.`,
        { missing, lines: missingLines },
      );
    }
  }
  const finalText = hasCanonicalDeclaration
    ? renderedText
    : `${renderedText.trimEnd()}\n\n## Final result\nWrite the final result report to \`${canonicalReportPath}\`.\n`;
  const withBudget = appendBudget(finalText, budget);
  const renderedBytes = Buffer.from(withBudget, 'utf8');
  if (renderedBytes.length > maxBytes) {
    throw new WorkerBriefError('brief_too_large', `rendered brief exceeds the ${maxBytes} byte limit`);
  }
  return {
    originalSha256: crypto.createHash('sha256').update(originalBytes).digest('hex'),
    renderedSha256: crypto.createHash('sha256').update(renderedBytes).digest('hex'),
    renderedText: withBudget,
  };
}

// the brief's `## Files owned`
// section is THE work manifest -- one backticked file path per bullet, nothing else. A path
// declared inside it in any other shape is REFUSED rather than silently ignored: a brief
// that declares a new file in prose (rather than as a bullet) has it dropped, no `Edit(//<abs>)`
// rule was minted for it, and the worker's write was denied. Objective / read-reference sections
// are deliberately NOT consulted -- a path named there is a file to inspect, never a permission.
//
// The section is DATA, and the grammar judges FORM only -- never a source-extension list. Deciding
// "is this a declaration?" from a whitelist of known source extensions is what dropped
// `…/location.js`, a `Dockerfile` or a `lib/component.vue` on the floor, so every backticked span
// inside the section is a declaration: a well-formed list item that backticks one path declares it,
// and any span that is NOT part of such an item is refused with its line and the fix. A declaration
// the parser cannot read is a denied write, and only the lead can move the text out of the section.
const OWNED_ITEM = /^[-*][ \t]+`([^`]+)`/;
// A `##`/`#` heading at or above the manifest's own level ends the section; a `###` subsection
// stays inside it. Fence handling is deliberate: a fenced example declares nothing.
const OWNED_SECTION_END = /^#{1,2}[ \t]/;
const OWNED_BULLET = /^[-*][ \t]+/;
// Permission-rule metacharacters -- globs (`* ? [ ] { } <>`), extglob parentheses (`@(a|b)`) and
// alternation -- plus EVERY control character (tab, NUL, CR, LF) would widen, split or break the
// exact `Edit(//<abs>)` rule minted for the declared path, so such a declaration is refused.
const OWNED_PATH_UNSAFE = /[*?[\]{}()<>|]|[\u0000-\u001f\u007f]/;

// A token READS as a path from its SHAPE alone -- a path separator or a dotted suffix -- never from
// a list of accepted source extensions. It is used only for bare, unbackticked text. Every inline
// backticked span is explicit data, including an extensionless filename such as Dockerfile.
function readsAsPath(token) {
  const t = String(token == null ? '' : token).trim();
  if (!t || /\s/.test(t) || t.includes('://')) return false;
  if (/^[-~$]/.test(t)) return false; // a flag or a shell expansion, not a path
  return t.includes('/') || /\.[A-Za-z0-9_-]+$/.test(t);
}

// Path-shaped words OUTSIDE backticks. The manifest's notation is backticks, so a bare `lib/x.js`
// is a declaration the parser cannot read unambiguously
// and must not silently drop. The stated boundary: a bare token with neither a separator nor a
// dotted suffix (`Makefile`) is a WORD -- indistinguishable from prose -- so the backticks, not the
// word, are what makes it a declaration. Backticked, that same name is always a declaration.
function barePathTokens(line) {
  const prose = line.replace(/`[^`]*`/g, ' ');
  const found = [];
  for (const raw of prose.split(/\s+/)) {
    const token = raw.replace(/^[("'[\]]+/, '').replace(/[)"'\],.;:]+$/, '');
    if (!token || /\s/.test(token)) continue;
    if (readsAsPath(token)) found.push(token);
  }
  return found;
}

const inlineSpans = (line) => [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());

// The text a line declares, for the refusal message: the bullet marker is not part of a path.
function declarationFragment(line) {
  return line.replace(OWNED_BULLET, '').replace(/`/g, '').trim() || line;
}

// Classify ONE line inside `## Files owned` (outside fences). Rule C: only a `- \`path\`` list
// item is a declaration; a non-bullet line (prose, a `###` subsection) declares NOTHING and is never
// refused. Returns null (nothing declared), { path } for a well-formed list item that backticks one
// path, or { reason, paths } for a bullet whose declaration must be refused.
//
// A trailing plain-text aside is allowed, but a second backticked span is always ambiguous. The
// parser cannot distinguish a code identifier from an extensionless filename; move such explanation
// outside the manifest instead of silently dropping a potential owned file.
function ownedDeclaration(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (!OWNED_BULLET.test(trimmed)) return null; // Rule C: prose/heading declares nothing
  const spans = inlineSpans(trimmed);
  const ticks = (trimmed.match(/`/g) || []).length;
  // An unbalanced backtick cannot be read as one path and must never be ignored: a declaration split
  // across two lines ("- `new" / "file`") is exactly this shape, and silently skipping it is how a
  // real owned file goes missing. Refused on both lines, naming the fragment each one carries.
  if (ticks !== spans.length * 2) return { reason: 'unbalanced', paths: [declarationFragment(trimmed)] };
  const item = OWNED_ITEM.exec(trimmed);
  if (item) {
    const declared = item[1].trim();
    const aside = trimmed.slice(item[0].length);
    const extra = inlineSpans(aside);
    const bare = barePathTokens(aside);
    if (extra.length || bare.length) return { reason: 'ambiguous', paths: [...extra, ...bare] };
    if (!declared) return { reason: 'malformed', paths: [declarationFragment(trimmed)] };
    if (OWNED_PATH_UNSAFE.test(declared)) return { reason: 'unsafe', paths: [declared] };
    return { path: declared };
  }
  // A bullet with no readable declaration: every span it has, and every bare path word, is
  // reported (an item prefixed `- NEW`, or a bare `- src/location.js`).
  const malformed = [...spans, ...barePathTokens(trimmed)];
  return { reason: 'malformed', paths: malformed.length ? malformed : [declarationFragment(trimmed)] };
}

const OWNED_INVALID_REASONS = Object.freeze({
  malformed: 'a list item with no single backticked path',
  ambiguous: 'more than one path in one item',
  unbalanced: 'an unbalanced backtick that cannot be read as one path',
  unsafe: 'a permission-rule metacharacter or control character that would widen its exact Edit rule',
});

// The per-path half of the rule above, shared by the manifest parser and the resume's
// `owned_paths` normaliser so the two can never drift: ONE place decides whether a declared path
// stays inside cwd and how it is spelled. Returns the cwd-relative POSIX path, or
// { outside: true } for a path that escapes cwd (absolute, `..`, or cwd itself).
function resolveOwnedDeclaration(declared, base) {
  const rel = path.relative(base, path.resolve(base, declared));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { outside: true };
  return { rel: rel.split(path.sep).join('/') };
}

// the resume's
// `owned_paths` -- a complete replacement list -- passes exactly the gates a brief's `## Files
// owned` passes, via the SAME helpers (ownedDeclaration judges the form, resolveOwnedDeclaration
// judges cwd), so a re-issued scope can never be laxer or stricter than the manifest notation.
// Each entry is read as one `- `path`` item: a non-string, a blank, a backticked or multi-span
// entry, or a permission-rule metacharacter/control character is refused as brief_owned_files_invalid;
// a path outside cwd (absolute, `..`) is refused as brief_owned_path_outside_cwd -- the parser's own
// codes, so callers report one vocabulary. The result is cwd-relative POSIX, deduped and sorted.
function normalizeOwnedPathList(list, realCwd) {
  const base = path.resolve(String(realCwd || '.'));
  const found = new Set();
  const outside = [];
  const invalid = [];
  const entries = Array.isArray(list) ? list : null;
  if (!entries) {
    throw new WorkerBriefError('brief_owned_files_invalid', 'owned_paths must be an array of cwd-relative paths, one per owned file', { paths: [] });
  }
  for (const raw of entries) {
    if (typeof raw !== 'string') { invalid.push({ path: String(raw), reason: 'malformed' }); continue; }
    // The manifest form is the rule: read the entry exactly as the parser reads a manifest line.
    const declaration = ownedDeclaration(`- \`${raw}\``);
    if (!declaration || declaration.reason) {
      // Echo the caller's own entry, not the parser's re-rendered fragment: the caller has to
      // recognise the string it sent.
      invalid.push({ path: raw, reason: (declaration && declaration.reason) || 'malformed' });
      continue;
    }
    const resolved = resolveOwnedDeclaration(declaration.path, base);
    if (resolved.outside) outside.push(declaration.path);
    else found.add(resolved.rel);
  }
  if (outside.length) throw new WorkerBriefError('brief_owned_path_outside_cwd', `owned_paths names path(s) outside cwd: ${outside.join(', ')}`, { paths: outside });
  if (invalid.length) {
    // JSON.stringify so a control character in the caller's entry cannot break the message apart.
    const detail = invalid.map((d) => `${JSON.stringify(d.path)} (${OWNED_INVALID_REASONS[d.reason] || d.reason})`).join('; ');
    throw new WorkerBriefError(
      'brief_owned_files_invalid',
      'owned_paths declares path(s) outside the "- `path`" list-item form: '
      + `${detail}. Name one cwd-relative file per entry -- the same shape a brief uses under "## Files owned".`,
      { paths: invalid.map((d) => d.path), reasons: invalid.map((d) => d.reason) },
    );
  }
  return [...found].sort();
}

// Rule D: the exact rewrite a refused bullet needs, per reason, so the lead repairs the manifest
// instead of losing the write. A bare or prefixed path-shaped bullet has a single rewrite; a
// multi-path bullet is split one item per file; an unbalanced backtick is closed; a glob/brace/
// control character has no exact-file rewrite (its declaration must change, not just its punctuation).
function ownedRewrite(declaration) {
  const paths = declaration.paths || [];
  if (declaration.reason === 'ambiguous') {
    return `write one "- \`path\`" item per file: ${paths.map((p) => `"- \`${p}\`"`).join(', ')}`;
  }
  if (declaration.reason === 'malformed') {
    return paths.length === 1 ? `write it as "- \`${paths[0]}\`"` : 'write one "- `path`" item per file';
  }
  if (declaration.reason === 'unbalanced') return 'close the backtick so the line reads one "- `path`" item';
  if (declaration.reason === 'unsafe') return 'name one exact file -- no glob, brace, extglob or control character';
  return '';
}

// Paths are cwd-relative and must stay inside cwd; the result is deduped and sorted.
function ownedPaths(text, cwd) {
  const found = new Set();
  const outside = [];
  const invalid = [];
  let inSection = false;
  let sawHeading = false;
  let inFence = false;
  const base = path.resolve(String(cwd || '.'));
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^```|^~~~/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (OWNED_FILES_HEADING.test(trimmed)) { inSection = true; sawHeading = true; continue; }
    if (OWNED_SECTION_END.test(trimmed)) { inSection = false; continue; }
    if (!inSection || !trimmed) continue;
    const declaration = ownedDeclaration(trimmed);
    if (!declaration) continue;
    if (declaration.reason) {
      invalid.push({ path: declaration.paths[0], line: i + 1, reason: declaration.reason, paths: declaration.paths });
      continue;
    }
    const resolved = resolveOwnedDeclaration(declaration.path, base);
    if (resolved.outside) outside.push({ path: declaration.path, line: i + 1 });
    else found.add(resolved.rel);
  }
  if (outside.length) {
    const detail = outside.map((o) => `line ${o.line}: \`${o.path}\``).join('; ');
    throw new WorkerBriefError(
      'brief_owned_path_outside_cwd',
      `brief owns path(s) outside cwd: ${detail}. Fix: name a cwd-relative path inside cwd ("## Files owned" is cwd-relative).`,
      { paths: outside.map((o) => o.path), lines: outside.map((o) => o.line) },
    );
  }
  if (invalid.length) {
    const detail = invalid.map((d) => {
      const rewrite = ownedRewrite(d);
      return `${d.path} (line ${d.line}: ${OWNED_INVALID_REASONS[d.reason]}${rewrite ? `; ${rewrite}` : ''})`;
    }).join('; ');
    throw new WorkerBriefError(
      'brief_owned_files_invalid',
      'brief declares path(s) inside "## Files owned" outside the "- `path`" list-item form: '
      + `${detail}. Fix: list every file the worker must create or edit -- new files and each required `
      + 'integration file included -- as one "- `path`" item under "## Files owned"; only a '
      + '`- `path`` list item counts, and a prose line there is ignored, so move any explanation out of '
      + 'the section rather than relying on it.',
      { paths: invalid.map((d) => d.path), lines: invalid.map((d) => d.line), reasons: invalid.map((d) => d.reason) },
    );
  }
  if (!sawHeading || !found.size) {
    throw new WorkerBriefError(
      'brief_owned_files_missing',
      'brief must list the files the worker owns under a heading spelled exactly "## Files owned", '
      + 'with one "- `path`" item per file. Fix: add a "- `path`" item for each file the worker must '
      + 'create or edit -- a prose line under that heading declares nothing and is ignored.',
      {},
    );
  }
  return [...found].sort();
}

// Refuse a launch whose owned files intersect a live worker's in the same cwd. Pure; liveRows are worker rows.
function findScopeOverlap(owned, realCwd, liveRows) {
  const mine = new Set(owned || []);
  if (!mine.size) return null;
  const cwd = path.resolve(String(realCwd || ''));
  for (const row of liveRows || []) {
    if (!row || row.terminal_at) continue;
    let launch;
    try { launch = JSON.parse(row.launch_json || '{}'); } catch { continue; /* expected: unparseable launch_json owns nothing */ }
    if (!launch || typeof launch.cwd !== 'string' || path.resolve(launch.cwd) !== cwd) continue;
    const shared = (Array.isArray(launch.ownedPaths) ? launch.ownedPaths : []).filter((p) => mine.has(p));
    if (shared.length) return { ctm_session_id: row.ctm_session_id, paths: shared };
  }
  return null;
}

module.exports = { WorkerBriefError, loadWorkerBrief, budgetSentence, reviewShellSentence, probeDoorSentence, PROBE_DOOR_TOOL_SENTENCE, PROBE_DOOR_UNAVAILABLE_SENTENCE, renderedBriefWithBudget, collectBriefReferences, validateWorkerCwd, validateBriefPath, validateBriefRealpathInsideCwd, renderedBriefPathForSession, ownedPaths, normalizeOwnedPathList, resolveOwnedDeclaration, findScopeOverlap, OWNED_FILES_HEADING };
