'use strict';
const { createHash } = require('node:crypto');
// Pure task grouper for per-prompt usage rows (design: usage task grouping, section 6).
// No I/O, no env. The ONLY text rules are hard dividers (/compact, /clear) and a
// typo-tolerant nudge phrase list; everything else becomes an 'own' prompt that an
// external judge (jev) decides later. Never add length/punctuation/time-gap/slash-shape rules.
const { COMMAND_ENVELOPE_RE } = require('@memda/shared/conversation-provenance');

const RULE_VERSION = 1; // bump when NUDGE_PHRASES, thresholds or distance bounds change
const NUDGE_PHRASES = Object.freeze([
  'continue', 'go', 'go ahead', 'ok', 'okay', 'yes', 'y', 'proceed', 'next', 'do it', 'keep going',
  'carry on', 'resume', 'finish', 'done', 'status', 'update', 'updates', 'check update', 'check updates',
  'any update', 'any updates', "what's the status", 'lgtm', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);
const JUDGE_SPLIT_THRESHOLD = 0.60;

function normalizePrompt(text) {
  return String(text == null ? '' : text).toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!?…]+$/, '').trim();
}

// Optimal string alignment distance; returns max+1 as soon as the bound is exceeded.
function damerauLevenshtein(a, b, max = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = a.length; const m = b.length;
  let prev2 = null; let prev = new Array(m + 1); let cur = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i; let rowMin = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v; if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev; prev = cur; cur = new Array(m + 1);
  }
  return prev[m] > max ? max + 1 : prev[m];
}

function bound(len) { return len <= 4 ? 0 : len <= 8 ? 1 : 2; }

function isNudge(text, prevText) {
  const t = normalizePrompt(text);
  let best = { phrase: null, distance: Infinity };
  for (const phrase of NUDGE_PHRASES) {
    const d = damerauLevenshtein(t, phrase, bound(phrase.length));
    if (d <= bound(phrase.length) && d < best.distance) best = { phrase, distance: d };
  }
  if (best.phrase) return { nudge: true, phrase: best.phrase, distance: best.distance, repeat: false };
  const words = t.split(' ');
  if (t && words.length <= 4 && damerauLevenshtein(words[0], 'continue', 1) <= 1) {
    return { nudge: true, phrase: 'continue', distance: damerauLevenshtein(words[0], 'continue', 1), repeat: false };
  }
  if (t && prevText != null && t === normalizePrompt(prevText)) return { nudge: true, phrase: null, distance: 0, repeat: true };
  return { nudge: false, phrase: null, distance: Infinity, repeat: false };
}

const DIVIDER_CMD_RE = /^\/(compact|clear)(\s|$)/;
function isDivider(row) {
  if (!row) return false;
  if (row.kind === 'compact_boundary') return true;
  if (row.kind !== 'user_prompt' && row.kind !== 'local_command') return false;
  const t = normalizePrompt(row.text);
  if (DIVIDER_CMD_RE.test(t)) return true;
  const m = COMMAND_ENVELOPE_RE.exec(String(row.text || ''));
  return !!m && DIVIDER_CMD_RE.test(String(m[1]).trim().toLowerCase());
}

function groupPrompts({ prompts = [], dividers = [] } = {}) {
  const divSet = new Set(dividers.map((d) => d.before_prompt_id));
  const assignments = []; const own = []; const byTask = new Map();
  let open = null; let prevText = null; let seq = 0;
  for (const p of prompts) {
    seq += 1;
    let source; let taskId;
    if (open === null) { taskId = p.prompt_id; source = 'first'; }
    else if (divSet.has(p.prompt_id)) { taskId = p.prompt_id; source = 'divider'; }
    else if (isNudge(p.text, prevText).nudge) { taskId = open; source = 'nudge'; }
    else { taskId = p.prompt_id; source = 'own'; own.push(p.prompt_id); }
    open = taskId; prevText = p.text;
    assignments.push({ prompt_id: p.prompt_id, prompt_seq: p.seq != null ? p.seq : seq, rule_task_id: taskId, rule_source: source, rule_version: RULE_VERSION });
    let t = byTask.get(taskId);
    if (!t) { t = { task_id: taskId, prompt_ids: [], nudge_count: 0 }; byTask.set(taskId, t); }
    t.prompt_ids.push(p.prompt_id); if (source === 'nudge') t.nudge_count += 1;
  }
  return { assignments, own, tasks: [...byTask.values()] };
}

// Canonical visible turns are already ordered and page bounded. Carry stores only the
// open task head plus the immediately preceding turn needed by nudge/repeat rules.
function groupTurns({ turns = [], carry = null } = {}) {
  const assignments = [];
  let openHead = carry?.open_task_turn_id ?? null;
  let previousTurnId = carry?.previous_turn_id ?? null;
  let previousText = carry?.previous_text ?? null;

  for (const row of turns) {
    const turnId = row.turn_id;
    const text = row.text == null ? null : String(row.text);
    let kind = row.kind;
    const normalized = normalizePrompt(text);
    if (kind === 'human' && DIVIDER_CMD_RE.test(normalized)) {
      kind = /^\/compact(?:\s|$)/.test(normalized) ? 'compaction' : 'clear';
    }

    const predecessorTurnId = previousTurnId;
    let source;
    let taskHead = null;
    if (kind === 'compaction' || kind === 'clear') {
      source = 'divider';
      openHead = null;
      previousText = null;
    } else if (text == null) {
      source = 'pending_text';
      taskHead = turnId;
      openHead = turnId;
      previousText = null;
    } else if (openHead == null) {
      source = 'first';
      taskHead = turnId;
      openHead = turnId;
      previousText = text;
    } else if (isNudge(text, previousText).nudge) {
      source = 'nudge';
      taskHead = openHead;
      previousText = text;
    } else {
      source = 'own';
      taskHead = turnId;
      openHead = turnId;
      previousText = text;
    }

    assignments.push({
      turn_id: turnId,
      position_key: row.first_position_key,
      rule_task_turn_id: taskHead,
      judge_task_turn_id: null,
      user_task_turn_id: null,
      rule_source: source,
      rule_version: RULE_VERSION,
      predecessor_turn_id: predecessorTurnId,
      turn_kind: kind,
    });
    previousTurnId = turnId;
  }

  return {
    assignments,
    carry: { open_task_turn_id: openHead, previous_turn_id: previousTurnId, previous_text: previousText },
  };
}


const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
const JUDGE_STATE_MAX = 2400;
function buildJudgeState({ taskHead, prev, prev2, lastAssistantText, prompt, next, gapMinutes, wordCount } = {}) {
  const meta = 'WORD COUNT: ' + (Number.isFinite(wordCount) ? wordCount : 0)
    + '\n\nMINUTES SINCE PREVIOUS PROMPT: ' + (Number.isFinite(gapMinutes) ? Math.round(gapMinutes) : 0);
  const hasNext = next != null && next !== '';
  // Shrink every per-field cap together until the whole state fits, so the trailing numbers always survive.
  for (let scale = 1; ; scale *= 0.9) {
    const c = (n) => Math.max(0, Math.floor(n * scale));
    const parts = ['CURRENT TASK:\n' + clip(taskHead, c(600)),
      'PREVIOUS PROMPTS:\n' + clip(prev2, c(300)) + '\n' + clip(prev, c(300)),
      'LAST ASSISTANT LINE:\n' + clip(lastAssistantText, c(300)),
      'NEW PROMPT:\n' + clip(prompt, c(600))];
    if (hasNext) parts.push('NEXT PROMPT:\n' + clip(next, c(300)));
    parts.push(meta);
    const out = parts.join('\n\n');
    if (out.length <= JUDGE_STATE_MAX || scale < 0.01) return out.slice(0, JUDGE_STATE_MAX);
  }
}

const JUDGE_QUESTIONS = Object.freeze({
  relation: {
    type: 'choice',
    instructions: 'Does the NEW PROMPT continue the CURRENT TASK (same goal, follow-up, correction, approval, or asking to proceed) or does it start a different task?',
    criteria: Object.freeze({
      continues_current_task: 'Same goal: a follow-up, correction, approval, or asking to proceed.',
      starts_new_task: 'A different goal from the current task.',
    }),
  },
});

function applyJudgeAnswer(answer) {
  const a = answer || {};
  const labels = ['starts_new_task', 'continues_current_task'];
  const probs = a.probabilities;
  if (!labels.includes(a.choice) || !probs ||
      !labels.every((key) => Number.isFinite(probs[key]) && probs[key] >= 0 && probs[key] <= 1) ||
      Math.abs(probs.starts_new_task + probs.continues_current_task - 1) > 0.001) {
    return { valid: false, pending: true, judge_label: null, judge_probability: null, split: null };
  }
  const p = probs.starts_new_task;
  const split = p >= JUDGE_SPLIT_THRESHOLD;
  return { valid: true, pending: false, judge_label: split ? 'starts_new_task' : 'continues_current_task', judge_probability: p, split };
}

// Resolve relations afresh in chronological order. A durable override is a relation to the
// predecessor, never a stale generated head. Dividers remain hard boundaries in both modes.
function resolveTasks(turns = [], { grouping = 'heuristics' } = {}) {
  let head = null;
  let previous = null;
  const resolved = [];
  for (const input of turns) {
    const command = normalizePrompt(input.text);
    const turn = input.kind === 'human' && /^\/(compact|clear)(?:\s|$)/.test(command)
      ? { ...input, kind: /^\/compact(?:\s|$)/.test(command) ? 'compaction' : 'clear' } : input;
    const divider = turn.kind === 'clear' || turn.kind === 'compaction';
    let source;
    let rule;
    if (divider) { source = 'divider'; rule = null; }
    else if (head != null && turn.content_fingerprint && turn.content_fingerprint === previous?.content_fingerprint) { source = 'nudge'; rule = 'continues_current_task'; }
    else if (turn.text == null || turn.text_omitted === true) { source = 'pending_text'; rule = 'starts_new_task'; }
    else if (head == null) { source = 'first'; rule = 'starts_new_task'; }
    else if (!turn.text_truncated && isNudge(turn.text, previous?.text_truncated ? null : previous?.text).nudge) { source = 'nudge'; rule = 'continues_current_task'; }
    else { source = 'own'; rule = 'starts_new_task'; }
    const validRelation = (r) => r === 'starts_new_task' || r === 'continues_current_task';
    if (!divider && (turn.purged || turn.redaction_unresolved) && validRelation(turn.rule_relation)) { rule = turn.rule_relation; source = turn.rule_source || 'own'; }
    let relation = rule;
    let relationSource = 'rule';
    if (!divider && validRelation(turn.user_relation)) { relation = turn.user_relation; relationSource = 'user'; }
    else if (!divider && grouping === 'jev' && validRelation(turn.judge_relation)
      && Number.isFinite(turn.judge_probability) && turn.judge_probability >= 0 && turn.judge_probability <= 1
      && turn.judge_context_fingerprint != null && turn.judge_fingerprint === turn.judge_context_fingerprint) {
      relation = turn.judge_relation; relationSource = 'judge';
    }
    if (divider) head = null;
    else if (head == null || relation === 'starts_new_task') head = turn.turn_key;
    resolved.push({ ...turn, rule_relation: rule, rule_source: source,
      predecessor_turn_key: previous?.turn_key ?? null, relation, relation_source: relationSource,
      task_head_key: divider ? null : head, task_key: divider ? null : head });
    previous = divider ? { ...turn, text: null } : turn;
  }
  return resolved;
}

// The writer and read model share this exact context identity. Keys and original content
// hashes protect the judgment against late insertion/correction outside the displayed prefix.
function buildJudgeContexts(turns) {
  const rules = resolveTasks(turns.map((t) => ({ ...t, user_relation: null, judge_relation: null })), { grouping: 'heuristics' });
  const byKey = new Map(turns.map((t) => [t.turn_key, t]));
  const stamp = (t) => t ? [t.turn_key, t.content_fingerprint ?? null, t.kind, t.ts ?? null] : null;
  return turns.map((current, index) => {
    const headKey = rules[index - 1]?.task_head_key ?? null;
    const head = byKey.get(headKey);
    const prev = turns[index - 1]; const prev2 = turns[index - 2]; const next = turns[index + 1];
    const inputs = { taskHead: head?.text ?? null, prev: prev?.text ?? null, prev2: prev2?.text ?? null,
      prompt: current.text ?? null, next: next?.text ?? null,
      gapMinutes: prev && Number.isFinite(Number(current.ts)) && Number.isFinite(Number(prev.ts)) ? (Number(current.ts) - Number(prev.ts)) / 60000 : 0,
      wordCount: current.text ? current.text.trim().split(/\s+/).length : 0 };
    const identityInputs = [stamp(current), stamp(prev), stamp(prev2), stamp(next), stamp(head)];
    const complete = [current, prev, prev2, next, head].every((turn) => !turn || turn.kind === 'clear' || turn.kind === 'compaction'
      || (turn.text != null && !turn.text_omitted && Boolean(turn.content_fingerprint)));
    const state = buildJudgeState(inputs);
    const fingerprint = complete && current.content_fingerprint
      ? createHash('sha256').update(JSON.stringify([RULE_VERSION, identityInputs, headKey, state])).digest('hex') : null;
    return { ...inputs, task_head_turn_key: headKey, state, identity_inputs: identityInputs, fingerprint, complete };
  });
}
function buildJudgeContext(turns, index) { return buildJudgeContexts(turns)[index] ?? null; }
function judgeFingerprint(turns, index) { return buildJudgeContext(turns, index)?.fingerprint ?? null; }

module.exports = {
  RULE_VERSION, NUDGE_PHRASES, JUDGE_SPLIT_THRESHOLD, JUDGE_QUESTIONS, JUDGE_STATE_MAX,
  normalizePrompt, damerauLevenshtein, isNudge, isDivider, groupPrompts, groupTurns,
  buildJudgeState, applyJudgeAnswer, resolveTasks, judgeFingerprint, buildJudgeContext, buildJudgeContexts,
};
