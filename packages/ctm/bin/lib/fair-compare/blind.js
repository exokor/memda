'use strict';

// The
// BLIND identity and export layer. Grading and judging never see an arm label, a model id, a commit
// message or a trailer — only an opaque `h_<10 hex>` id derived from (seed, taskId, head). The map
// that turns a blind id back into its (arm, which) is written separately and sealed with a sha256,
// so the report can open it while the graders and judges cannot.
//
// Everything that touches git is injectable (`git(args, opts) -> stdout`), so the unit tests drive a
// real temp repository without any network, CTM or model.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BLIND_ID_PREFIX = 'h_';
const BLIND_ID_HEX = 10;
// `first` (the first draft / DL's H1) sorts before `final` (the ready head) so a sealed map reads
// in phase order rather than alphabetically. DL segment labels carry no fixed rank (they fall back to
// 0), so equal-rank entries keep their insertion order — the record's own segment order.
const WHICH_ORDER = Object.freeze({ first: 0, final: 1 });

/** The default git runner: `git(args, {cwd, encoding, ...})` -> stdout. */
function defaultGit(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * The blind id for one distinct (taskId, head): `h_` + the first 10 hex of sha256(`${seed}:${taskId}:${head}`).
 * It must not reveal the arm — the arm is never part of the hash input.
 */
function blindIdFor(seed, taskId, head) {
  return BLIND_ID_PREFIX + sha256Hex(`${seed}:${taskId}:${head}`).slice(0, BLIND_ID_HEX);
}

/** The plain directory a blind id owns under the hidden root. */
function blindDirFor(hiddenRoot, blindId) {
  return path.join(hiddenRoot, 'blind', blindId);
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The first forbidden word that appears in `text` as a WHOLE word, or null. Whole-word matching is
 * what keeps a two-letter arm code (`DD`) from firing on an unrelated token (`ADDRESS`), while still
 * catching it when the code itself spells it out.
 */
function findForbiddenWord(text, forbiddenWords) {
  for (const word of forbiddenWords || []) {
    if (typeof word !== 'string' || word.length === 0) continue;
    const re = new RegExp(`\\b${escapeRegExp(word)}\\b`);
    if (re.test(text)) return word;
  }
  return null;
}

function assertNoLeak(diff, forbiddenWords) {
  const word = findForbiddenWord(diff, forbiddenWords);
  if (!word) return;
  const error = new Error(`blind_leak: exported diff.patch contains the forbidden token ${JSON.stringify(word)}`);
  error.code = 'blind_leak';
  error.word = word;
  throw error;
}

/**
 * Replace every WHOLE-WORD occurrence of each forbidden word with the literal `[redacted]`, and
 * return the scrubbed text plus the words that were actually replaced (in `forbiddenWords` order).
 * The safer-than-throwing path: a diff whose CODE spells an arm code is de-identified rather than
 * left ungraded.
 */
function redactForbiddenWords(diff, forbiddenWords) {
  let out = String(diff);
  const redacted = [];
  for (const word of forbiddenWords || []) {
    if (typeof word !== 'string' || word.length === 0) continue;
    const re = new RegExp(`\\b${escapeRegExp(word)}\\b`, 'g');
    let hit = false;
    out = out.replace(re, () => { hit = true; return '[redacted]'; });
    if (hit) redacted.push(word);
  }
  return { text: out, redacted };
}

function isReady(record) {
  return Boolean(record) && record.status === 'ready' && typeof record.head === 'string' && record.head.length > 0;
}

function byKeyOrder(a, b) {
  const ka = `${a.taskId}\u0000${a.arm}`;
  const kb = `${b.taskId}\u0000${b.arm}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * The `[which, head]` phases one record stands for: the first draft (`first`), the ready head
 * (`final`), and — for a record that carries DL stages — one entry per `segments[].head`
 * labelled by the segment. `which` is therefore `'first'`, `'final'` or a segment label. A head can
 * legitimately stand for more than one phase (DL's `deepseek_first_draft` head IS DD's ready head),
 * and every distinct head still collapses to ONE blind id. Segments with no head are skipped.
 */
function recordPhases(record) {
  const phases = [['first', record.firstDraftHead || record.head], ['final', record.head]];
  const segments = Array.isArray(record.segments) ? record.segments : [];
  for (const [index, segment] of segments.entries()) {
    if (!segment || typeof segment.head !== 'string' || segment.head.length === 0) continue;
    phases.push([segment.label || `segment_${index + 1}`, segment.head]);
  }
  return phases;
}

/**
 * `{records, seed} -> {map, heads}`.
 *
 * One entry per DISTINCT (taskId, head): DD's ready head and DL's first draft are the same commit and
 * share ONE blind id; OO/OL/DD have first === final. A DL record may carry `segments` (each DL
 * stage reported as its own row), so its `deepseek_first_draft`, `post_review` and `post_takeover`
 * heads each get an entry too — but only the DISTINCT heads. `map[blindId]` is the array of every
 * `{taskId, arm, which}` that head stands for. `heads` is one row per distinct head, carrying the
 * clone, base and head a grader/export needs. Records whose status is not 'ready' (or that carry no
 * head) are skipped — they have no head to grade.
 */
function assignBlindIds({ records, seed }) {
  const map = {};
  const byHead = new Map();
  const heads = [];

  for (const record of [...(records || [])].sort(byKeyOrder)) {
    if (!isReady(record)) continue;
    const taskId = record.taskId;
    for (const [which, head] of recordPhases(record)) {
      if (typeof head !== 'string' || head.length === 0) continue;
      const key = `${taskId}\u0000${head}`;
      let entry = byHead.get(key);
      if (!entry) {
        const blindId = blindIdFor(seed, taskId, head);
        entry = { blindId, taskId, head, base: record.base, clone: record.clone };
        byHead.set(key, entry);
        map[blindId] = [];
        heads.push({ blindId, taskId, clone: record.clone, base: record.base, head });
      }
      map[entry.blindId].push({ taskId, arm: record.arm, which });
    }
  }

  for (const list of Object.values(map)) {
    list.sort((a, b) => (a.arm === b.arm
      ? (WHICH_ORDER[a.which] || 0) - (WHICH_ORDER[b.which] || 0)
      : (a.arm < b.arm ? -1 : 1)));
  }
  heads.sort((a, b) => (a.blindId < b.blindId ? -1 : a.blindId > b.blindId ? 1 : 0));
  return { map, heads };
}

/**
 * `dest/diff.patch` = `git diff --no-color --no-ext-diff <base> <head>` (diff only — no commit
 * messages, no trailers, no author) and `dest/tree/` = the tree at `<head>` (no `.git`). Then scrub
 * every caller-given forbidden word (arm codes as whole words, configured model ids, `fair-compare`
 * author lines, `Co-Authored-By`) as `onLeak` directs:
 *   'throw'  (default) — throw code `blind_leak` naming the first forbidden word found;
 *   'redact' — replace every whole-word occurrence with `[redacted]` and report which words were
 *              replaced, so a diff whose CODE spells an arm code is de-identified, not left ungraded.
 *
 * @returns {{diffPath:string, treePath:string, redacted:string[]}}
 */
function exportBlindHead({ clone, base, head, dest, git = defaultGit, forbiddenWords = [], onLeak = 'throw' }) {
  fs.mkdirSync(dest, { recursive: true });
  const raw = git(['diff', '--no-color', '--no-ext-diff', base, head], { cwd: clone, encoding: 'utf8' });
  let diff = raw;
  let redacted = [];
  if (onLeak === 'redact') {
    const scrubbed = redactForbiddenWords(raw, forbiddenWords);
    diff = scrubbed.text;
    redacted = scrubbed.redacted;
  } else {
    assertNoLeak(raw, forbiddenWords);
  }
  fs.writeFileSync(path.join(dest, 'diff.patch'), diff);

  const treeDir = path.join(dest, 'tree');
  fs.mkdirSync(treeDir, { recursive: true });
  const tarPath = path.join(dest, `.tree-${process.pid}.tar`);
  try {
    git(['archive', '--format=tar', `--output=${tarPath}`, head], { cwd: clone, encoding: 'utf8' });
    execFileSync('tar', ['-x', '-f', tarPath, '-C', treeDir]);
  } finally {
    fs.rmSync(tarPath, { force: true });
  }
  return { diffPath: path.join(dest, 'diff.patch'), treePath: treeDir, redacted };
}

function mapPaths(hiddenRoot) {
  const dir = path.join(hiddenRoot, 'blind');
  return { dir, json: path.join(dir, 'map.json'), sha: path.join(dir, 'map.sha256') };
}

/** Write `blind/map.json` and `blind/map.sha256` (the sha256 of the exact json bytes). */
function sealMap({ hiddenRoot, map }) {
  const { dir, json: jsonPath, sha: shaPath } = mapPaths(hiddenRoot);
  fs.mkdirSync(dir, { recursive: true });
  const text = `${JSON.stringify(map, null, 2)}\n`;
  fs.writeFileSync(jsonPath, text);
  const digest = sha256Hex(text);
  fs.writeFileSync(shaPath, `${digest}\n`);
  return { path: jsonPath, sha256: digest };
}

/** Read `blind/map.json`, verifying it against `blind/map.sha256`; throw code `map_tampered` on mismatch. */
function openMap({ hiddenRoot }) {
  const { json: jsonPath, sha: shaPath } = mapPaths(hiddenRoot);
  const text = fs.readFileSync(jsonPath, 'utf8');
  const expected = fs.readFileSync(shaPath, 'utf8').trim();
  const actual = sha256Hex(text);
  if (actual !== expected) {
    const error = new Error(`map_tampered: ${jsonPath} sha256 ${actual} != sealed ${expected}`);
    error.code = 'map_tampered';
    throw error;
  }
  return JSON.parse(text);
}

module.exports = {
  BLIND_ID_PREFIX,
  BLIND_ID_HEX,
  blindIdFor,
  blindDirFor,
  assignBlindIds,
  exportBlindHead,
  sealMap,
  openMap,
  findForbiddenWord,
  redactForbiddenWords,
};
