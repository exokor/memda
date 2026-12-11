/**
 * Table M, `--mix` — what
 * a lead's model calls are FOR.
 *
 * M_mix     (`--mix [--hours N | --since <day|instant>] [--top N]`
 *           `--since` is the window START): what a lead's model calls are
 *           FOR. It is a Mode of its own — `--mix` needs neither `--since` nor `--until` — and it is
 *           a faithful Node port of the reference implementation: the top-N sessions
 *           by `cost_micros` in `usage_calls` whose model contains opus or fable, each priced call
 *           bucketed by purpose (`delegation` > `program` > `messaging` > `waiting` > `worker-class`
 *           > `harness` > `other-tool` > `text-only`), by trigger (the nearest preceding
 *           non-assistant record: `tool_result` / `owner/plain-text` / `inj:<tag>` / `none`) and by
 *           the tool-result characters each tool name returned. Transcripts are read from
 *           `<--projects-dir>/<project>/<session_id>.jsonl` (`--projects-dir` defaults to `--root`'s
 *           default, `~/.claude/projects`). PRIVACY: the document carries tool NAMES, the
 *           opening tag name of an injected text (`[a-zA-Z_-]+` after `<`), counts, sizes and
 *           dollars — never a prompt, a tool input or a tool-result's content.
 *
 * This file exists because `bin/claude-burn-census.js` is at its 1500-line file-size budget;
 * the census `require`s it and `createMixApi` hands over the census's OWN helpers, so table M keeps
 * ONE rate table (`RATES`), ONE rounding rule (`pyRound`/`pyRoundDigits`), ONE line reader
 * (`readLines`), ONE read-only opener (`openReadonly`/`UnreadableError`), ONE canonicalizer and ONE
 * clock (`resolveNow`) — nothing here re-implements them, and the definitions cannot drift apart.
 * Exactly like `bin/claude-burn-census-deferred.js`, which the census requires the same way.
 *
 * READ-ONLY: the only DB handle it touches is a read-only usage.db (`openReadonly`), the only
 * statements it prepares are SELECTs, and it writes nothing anywhere (no file, no DB write, no port).
 */

const fs = require('node:fs');
const path = require('node:path');

// --- table M (`--mix`) ----------------------------------------------------------------------------
//
// The port follows the
// reference implementation, and keeps its category sets, its precedence
// order, its trigger rule and its result-size rule verbatim. PRIVACY: transcript text is
// read but never printed — tool NAMES, an injected text's opening tag name, counts, sizes and dollars
// only.

const MIX_DEFAULT_HOURS = 24;
const MIX_DEFAULT_TOP = 15;
// `cat()`'s four sets, in the reference's own mixed order (each is tested in turn; first match wins).
const MIX_DELEGATION = new Set(['memda_delegate_implementation', 'memda_resume_worker', 'memda_stop_worker', 'Agent']);
const MIX_MESSAGING = new Set(['memda_session_ask', 'memda_session_reply', 'SendMessage']);
const MIX_WAITING = new Set([
  'memda_worker_wait', 'memda_worker_status', 'memda_landing_wait', 'memda_landing_status',
  'memda_session_ask_wait', 'Monitor', 'ScheduleWakeup', 'TaskOutput',
]);
const MIX_WORKER_CLASS = new Set(['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'NotebookEdit']);
const MIX_HARNESS = new Set(['ToolSearch', 'Skill', 'TaskStop']);
// `trig()`'s opening-tag pattern for an injected text: `[a-zA-Z_-]+` right after the `<`.
const MIX_TAG_RE = /^<([a-zA-Z_-]+)/;

/** `--mix`'s own lines of the census's `--help` block, so the help cannot drift from the flags this
 *  module parses (`MIX_DEFAULT_HOURS` / `MIX_DEFAULT_TOP` above, and `--since`). */
const MIX_USAGE_LINES = Object.freeze([
  '  node bin/claude-burn-census.js --mix [--hours 24 | --since <YYYY-MM-DD|ISO-8601 instant>] [--top 15]',
  '       [--data-dir ~/.memda/data] [--projects-dir ~/.claude/projects] [--json]',
]);

/** What `--mix` answers, for the census's `--help` block (same composition as MIX_USAGE_LINES). */
const MIX_USAGE_NOTES = Object.freeze([
  '--mix prints table M: the top-N sessions by cost_micros (a model with opus or fable) over the',
  'window, their calls bucketed by purpose, trigger and tool-result size. The window starts --hours',
  'hours before now (default 24), or at --since (a day — midnight UTC — or an ISO-8601 instant such',
  'as 2026-11-17T23:03:27Z); give one of the two, not both. Aggregates only: tool names, injected-text',
  'tag names, counts, sizes and dollars — never prompt or result text.',
]);

/**
 * The table-M API, built once by the census with its own helpers injected (`deps`): the constants the
 * census's `parseArgs`/usage need, the classifiers the mix test drives directly, the document builder
 * and text renderer, and `runMode` — `--mix`'s whole mode, so the census's `main` keeps only the
 * `if (options.mix)` dispatch.
 */
function createMixApi(deps) {
  const { RATES, openReadonly, UnreadableError, UsageError, readLines, numberOrZero, pyRound,
    pyRoundDigits, padRight, canonicalize, resolveNow, sinceMs } = deps;

  /**
   * Table M's own arguments, parsed by table M: `--mix` itself and its two knobs `--hours
   * <n>` / `--top <n>`. Returns the number of argv entries consumed (0 for the bare flag), or null
   * when `arg` is not table M's — the census's loop then tries the next mode and then its own flags.
   * The validation and the messages are the ones the census's `parseArgs` threw before the split.
   * `--since` is NOT consumed here — it is the census's own flag (one parser for every
   * mode); `--mix` only records that `--hours` was named explicitly, so the census can refuse
   * `--since` + `--hours` together (its `parseArgs` owns that rule and both flag names).
   * @param {string[]} argv @param {number} index @param {object} options  mutated in place
   * @returns {number|null}
   */
  function parseArg(argv, index, options) {
    const arg = argv[index];
    if (arg === '--mix') {
      options.mix = true;
      return 0;
    }
    if (arg !== '--hours' && arg !== '--top') return null;
    const value = argv[index + 1];
    if (value === undefined) throw new UsageError(`${arg} needs a value`);
    const number = Number(value);
    if (arg === '--hours') {
      if (!Number.isFinite(number) || number <= 0) throw new UsageError(`--hours needs a positive number, got ${value}`);
      options.hours = number;
      options.hoursGiven = true;
    } else {
      if (!Number.isInteger(number) || number <= 0) throw new UsageError(`--top needs a positive integer, got ${value}`);
      options.top = number;
    }
    return 1;
  }

  /** The reference `cat()`: the purpose bucket of one call's tool names (order IS the precedence). */
  function mixCategory(names, bashSleep) {
    const set = new Set(names.map((name) => String(name).replaceAll('mcp__memda__', '')));
    if (set.size === 0) return 'text-only';
    for (const name of set) if (MIX_DELEGATION.has(name)) return 'delegation';
    for (const name of set) if (name.startsWith('memda_program_')) return 'program';
    for (const name of set) if (MIX_MESSAGING.has(name)) return 'messaging';
    if (bashSleep) return 'waiting';
    for (const name of set) if (MIX_WAITING.has(name)) return 'waiting';
    for (const name of set) if (MIX_WORKER_CLASS.has(name)) return 'worker-class';
    for (const name of set) if (MIX_HARNESS.has(name)) return 'harness';
    return 'other-tool';
  }

  /**
   * The reference `trig()`: the trigger of a call, read from the nearest preceding non-assistant record —
   * `tool_result`, `owner/plain-text`, `inj:<tag>` (the injected text's opening tag name only) or
   * `none` (no preceding record at all). No text is returned, so none can be printed.
   */
  function mixTrigger(entry) {
    const message = entry && entry.message && typeof entry.message === 'object' ? entry.message : {};
    const content = message.content;
    let text = '';
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && block.type === 'tool_result') return 'tool_result';
      }
      text = content
        .filter((block) => block && typeof block === 'object' && block.type === 'text')
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .join('');
    } else if (typeof content === 'string') {
      text = content;
    }
    const trimmed = text.replace(/^\s+/, '');
    if (!trimmed.startsWith('<')) return 'owner/plain-text';
    const match = MIX_TAG_RE.exec(trimmed);
    return `inj:${match ? match[1] : '?'}`;
  }

  /** The reference `pts()`: ISO-8601 seconds, or null when the record carries no parseable timestamp. */
  function mixSeconds(text) {
    if (typeof text !== 'string' || text === '') return null;
    const ms = Date.parse(text);
    return Number.isNaN(ms) ? null : ms / 1000;
  }

  /**
   * The reference measures a non-string tool_result with `len(json.dumps(cc))`, so its size is reproduced
   * here with Python's default separators (', ' / ': ') and its `ensure_ascii` escaping. (A string
   * result is measured by `String.length`, as the reference measures it.)
   */
  function mixJsonDumps(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'string') {
      return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
    }
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NaN';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (Array.isArray(value)) return `[${value.map(mixJsonDumps).join(', ')}]`;
    if (typeof value === 'object') {
      return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${mixJsonDumps(item)}`).join(', ')}}`;
    }
    return 'null';
  }

  /** The character count the reference attributes to one tool_result's content. */
  function mixResultChars(content) {
    if (typeof content === 'string') return content.length;
    try {
      return mixJsonDumps(content).length;
    } catch {
      /* expected: a cyclic tool_result payload has no measurable size (json.dumps would raise) */
      return 0;
    }
  }

  /**
   * The reference's token-class rule for one call: `cache_read_input_tokens`, the
   * `cache_creation.ephemeral_1h/5m_input_tokens` pair, and — when `cache_creation` is absent OR an
   * empty object — the flat `cache_creation_input_tokens` counted as the 1h class (5m stays 0).
   */
  function mixTokenClasses(usage) {
    const us = usage && typeof usage === 'object' ? usage : {};
    const cc = us.cache_creation && typeof us.cache_creation === 'object' ? us.cache_creation : null;
    const cr = numberOrZero(us.cache_read_input_tokens);
    let w1 = cc ? numberOrZero(cc.ephemeral_1h_input_tokens) : 0;
    const w5 = cc ? numberOrZero(cc.ephemeral_5m_input_tokens) : 0;
    if (!cc || Object.keys(cc).length === 0) w1 = numberOrZero(us.cache_creation_input_tokens);
    return { cr, w1, w5, out: numberOrZero(us.output_tokens), inp: numberOrZero(us.input_tokens) };
  }

  /** One call's dollars, at RATES (`:103`), exactly the reference's expression. */
  function mixCallUsd(usage) {
    const t = mixTokenClasses(usage);
    return (t.cr * RATES.cr + t.w1 * RATES.w1 + t.w5 * RATES.w5 + t.out * RATES.out + t.inp * RATES.inp) / 1e6;
  }

  /** A zeroed accumulator for one category (or one session × category). */
  function mixBucket(map, key) {
    let bucket = map.get(key);
    if (bucket === undefined) {
      bucket = { calls: 0, usd_micros: 0, ctx: 0, out: 0, tools: 0, one: 0 };
      map.set(key, bucket);
    }
    return bucket;
  }

  /** The reference's glob: `<projectsDir>/*\/<session_id>.jsonl`, first match in name order. */
  function mixTranscriptFile(projectsDir, sessionId) {
    if (!sessionId) return null;
    let names;
    try {
      names = fs.readdirSync(projectsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      throw new UnreadableError(`cannot read ${projectsDir}: ${(error && error.message) || error}`);
    }
    for (const name of names) {
      const file = path.join(projectsDir, name, `${sessionId}.jsonl`);
      if (fs.existsSync(file)) return file;
    }
    return null;
  }

  /** One transcript, line by line (a malformed line is skipped, exactly as the reference skips it). */
  async function mixEachLine(file, onLine) {
    await readLines(file, (line) => {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        /* expected: a malformed transcript line is skipped, exactly as the reference skips it */
        return;
      }
      if (record && typeof record === 'object') onLine(record);
    });
  }

  /**
   * One session's assistant calls, de-duplicated by `message.id` the reference's way: a call's trigger
   * and tool names are fixed by the FIRST record of that id, its usage by the LAST. Returns the calls
   * in insertion order, and folds each tool_result's size into the shared `resultChars` counter.
   */
  async function mixScanSession(file, since, resultChars) {
    const calls = new Map();
    const toolNames = new Map();
    let lastNonAssistant = null;
    try {
      await mixEachLine(file, (record) => {
        const ts = mixSeconds(record.timestamp);
        const message = record.message && typeof record.message === 'object' ? record.message : {};
        if (record.type === 'assistant') {
          if (ts === null || ts < since) return;
          const mid = message.id || record.uuid;
          let call = calls.get(mid);
          if (call === undefined) {
            call = {
              names: [],
              sleep: false,
              usage: message.usage && typeof message.usage === 'object' ? message.usage : {},
              trig: lastNonAssistant ? mixTrigger(lastNonAssistant) : 'none',
            };
            calls.set(mid, call);
          } else if (message.usage && typeof message.usage === 'object') {
            call.usage = message.usage;
          }
          const content = Array.isArray(message.content) ? message.content : [];
          for (const block of content) {
            if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue;
            const name = typeof block.name === 'string' ? block.name : '';
            call.names.push(name);
            if (typeof block.id === 'string') toolNames.set(block.id, name);
            const input = block.input && typeof block.input === 'object' ? block.input : {};
            const command = typeof input.command === 'string' ? input.command : '';
            if (name === 'Bash' && command.replace(/^\s+/, '').startsWith('sleep')) call.sleep = true;
          }
          return;
        }
        if (record.type !== 'user') return;
        lastNonAssistant = record;
        if (ts === null || ts < since || !Array.isArray(message.content)) return;
        for (const block of message.content) {
          if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
          const name = String(toolNames.get(block.tool_use_id) ?? '?').replaceAll('mcp__memda__', '');
          const entry = resultChars.get(name) || { n: 0, chars: 0 };
          entry.n += 1;
          entry.chars += mixResultChars(block.content);
          resultChars.set(name, entry);
        }
      });
    } catch (error) {
      if (error instanceof UnreadableError) throw error;
      throw new UnreadableError(`cannot read ${file}: ${(error && error.message) || error}`);
    }
    return [...calls.values()];
  }

  /** One per-session row of the reference's `S` line: its calls, $, turns, worker share and hand-offs. */
  function mixSessionRow(sessionId, sess, turns) {
    const buckets = [...sess.values()];
    const calls = buckets.reduce((sum, bucket) => sum + bucket.calls, 0);
    const usdMicros = buckets.reduce((sum, bucket) => sum + bucket.usd_micros, 0);
    const count = (category) => {
      const bucket = sess.get(category);
      return bucket ? bucket.calls : 0;
    };
    return {
      session: sessionId.slice(0, 8),
      calls,
      usd: pyRoundDigits(usdMicros / 1e6, 1),
      turns,
      calls_per_turn: pyRoundDigits(calls / Math.max(turns, 1), 1),
      worker_pct: pyRound((100 * count('worker-class')) / Math.max(calls, 1)),
      deleg: count('delegation'),
      wait: count('waiting'),
    };
  }

  /**
   * Table M: the top-N Claude sessions of the window — `--hours` hours before now, or from `--since`
   * (a day, midnight UTC, or an ISO-8601 instant, so a run can be read from its CTM boot)
   * — their calls bucketed by purpose, trigger and tool-result size. READ-ONLY: usage.db is opened
   * `readonly` and the transcripts are only read; nothing is written.
   */
  async function buildMixDocument(options) {
    const since = options.since
      ? sinceMs(options.since) / 1000
      : resolveNow(options) / 1000 - options.hours * 3600;
    const usage = openReadonly(path.join(options.dataDir, 'usage.db'));
    try {
      // The reference's selection: `cost_micros` over the window, a model containing opus or fable.
      const top = usage.prepare(
        "select session_id, sum(cost_micros) c, count(*) n from usage_calls where ts >= ?"
        + " and (model like '%opus%' or model like '%fable%') group by session_id order by c desc limit ?",
      ).all(Math.trunc(since * 1000), options.top);

      const totals = new Map();
      const triggers = new Map();
      const turnOpeners = new Map();
      const resultChars = new Map();
      const sessions = [];

      for (const row of top) {
        const sessionId = String(row.session_id == null ? '' : row.session_id);
        const file = mixTranscriptFile(options.projectsDir, sessionId);
        if (file === null) {
          sessions.push({ session: sessionId.slice(0, 8), note: 'no-transcript' });
          continue;
        }
        const calls = await mixScanSession(file, since, resultChars);
        const sess = new Map();
        let turns = 0;
        for (const call of calls) {
          const category = mixCategory(call.names, call.sleep);
          // The reference updates the grand total and the session's own counters in one pass.
          for (const bucket of [mixBucket(totals, category), mixBucket(sess, category)]) {
            const t = mixTokenClasses(call.usage);
            bucket.calls += 1;
            bucket.usd_micros += Math.trunc(mixCallUsd(call.usage) * 1e6);
            bucket.ctx += t.cr + t.w1 + t.w5 + t.inp;
            bucket.out += t.out;
            bucket.tools += call.names.length;
            bucket.one += call.names.length === 1 ? 1 : 0;
          }
          const trigger = call.trig;
          const injected = trigger.startsWith('inj:');
          triggers.set(injected ? 'injected' : trigger, (triggers.get(injected ? 'injected' : trigger) || 0) + 1);
          if (injected || trigger === 'owner/plain-text') {
            turns += 1;
            turnOpeners.set(trigger, (turnOpeners.get(trigger) || 0) + 1);
          }
        }
        sessions.push(mixSessionRow(sessionId, sess, turns));
      }

      const categories = [...totals.entries()]
        .sort((a, b) => b[1].usd_micros - a[1].usd_micros)
        .map(([category, v]) => ({
          category,
          calls: v.calls,
          usd: pyRoundDigits(v.usd_micros / 1e6, 1),
          ctx_k: Math.trunc(v.ctx / Math.max(v.calls, 1) / 1000),
          // Both of these are PER-CALL means in the reference (`%4d` / `%5d` truncate them).
          out: Math.trunc(v.out / Math.max(v.calls, 1)),
          tools_per_call: pyRoundDigits(v.tools / Math.max(v.calls, 1), 2),
          one_tool_pct: Math.trunc((100 * v.one) / Math.max(v.calls, 1)),
        }));
      // The reference ranks this table by TOTAL characters — `RES.most_common(10)` orders by the
      // Counter's VALUE (the char sum), not by the result count it prints beside it — with ties in
      // first-appearance order (CPython's nlargest/sorted is stable).
      const results = [...resultChars.entries()]
        .sort((a, b) => b[1].chars - a[1].chars)
        .slice(0, 10)
        .map(([name, v]) => [name, v.n, Math.floor(v.chars / Math.max(v.n, 1))]);
      const totalChars = [...resultChars.values()].reduce((sum, v) => sum + v.chars, 0);
      return {
        // The window's own name — `--since` when it was given, else the `--hours` span —
        // so a `--hours` run's document is byte for byte what it was before the flag existed.
        ...(options.since ? { since: options.since } : { hours: options.hours }),
        top: options.top,
        sessions,
        categories,
        triggers: Object.fromEntries(triggers),
        turn_openers: [...turnOpeners.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
        result_chars: { top: results, total_chars: totalChars },
      };
    } finally {
      usage.close();
    }
  }

  function padLeft(value, width) {
    const text = String(value);
    return text.length >= width ? text : ' '.repeat(width - text.length) + text;
  }

  /** Table M's text form: the reference's three tables, then one row per session. */
  function renderMixText(mix) {
    const lines = [];
    // The header names the window the run actually used — `--since`, or the `--hours` span.
    lines.push(`M_mix  ${mix.since ? `since=${mix.since}` : `hours=${mix.hours}`}  top=${mix.top}  sessions=${mix.sessions.length}`);
    for (const row of mix.categories) {
      lines.push(`CAT ${padRight(row.category, 13)} calls ${padLeft(row.calls, 6)} usd ${padLeft(row.usd.toFixed(1), 8)} `
        + `ctx_k ${padLeft(row.ctx_k, 4)} out ${padLeft(row.out, 5)} tools/call ${row.tools_per_call.toFixed(2)} `
        + `one-tool% ${row.one_tool_pct}`);
    }
    lines.push(`TRIGGER ${JSON.stringify(mix.triggers)}`);
    lines.push(`TURN-OPENERS ${JSON.stringify(mix.turn_openers)}`);
    lines.push(`RESULT_CHARS top ${JSON.stringify(mix.result_chars.top)} total_chars ${mix.result_chars.total_chars}`);
    for (const row of mix.sessions) {
      if (row.note) {
        lines.push(`S ${row.session} ${row.note}`);
        continue;
      }
      lines.push(`S ${row.session} calls ${row.calls} usd ${row.usd.toFixed(1)} turns ${row.turns} `
        + `calls/turn ${row.calls_per_turn.toFixed(1)} worker% ${row.worker_pct} deleg ${row.deleg} wait ${row.wait}`);
    }
    return `${lines.join('\n')}\n`;
  }

  /**
   * `--mix`'s whole mode: validate `--projects-dir`, build table M under it, print the document (or
   * `--json`) and return the exit code — 2 for an unreadable `--projects-dir`, a DB or a transcript
   * (the message names the path), 0 when printed. It was an inline block in the census's `main` until
   * the split; the codes and the messages are unchanged.
   */
  async function runMode(options, io) {
    const stdout = io.stdout || process.stdout;
    const stderr = io.stderr || process.stderr;
    let stat;
    try {
      fs.accessSync(options.projectsDir, fs.constants.R_OK);
      stat = fs.statSync(options.projectsDir);
    } catch (error) {
      stderr.write(`--projects-dir is unreadable: ${options.projectsDir} (${error.code || error.message})\n`);
      return 2;
    }
    if (!stat.isDirectory()) {
      stderr.write(`--projects-dir is not a directory: ${options.projectsDir}\n`);
      return 2;
    }
    let mix;
    try {
      mix = await buildMixDocument(options);
    } catch (error) {
      if (error instanceof UnreadableError) {
        stderr.write(`${error.message}\n`);
        return 2;
      }
      throw error;
    }
    stdout.write(options.json ? `${JSON.stringify(canonicalize({ M_mix: mix }), null, 2)}\n` : renderMixText(mix));
    return 0;
  }

  return {
    MIX_DEFAULT_HOURS,
    MIX_DEFAULT_TOP,
    parseArg,
    mixCategory,
    mixTrigger,
    mixSeconds,
    mixResultChars,
    mixTokenClasses,
    mixCallUsd,
    mixSessionRow,
    mixTranscriptFile,
    mixScanSession,
    buildMixDocument,
    renderMixText,
    runMode,
  };
}

// --- table M-lanes (`--lanes`) --------------------------------------------------------------------
//
// The router readout the TL-lane
// model rules are judged on, before `lane_tier_policy.eligible_classes` is widened any further.
//
// Design rule: after at least ten economy implementation lanes have ENDED, the census reports
// $/landed job, the escalation rate and reopen counts per tier. If more than 30% of
// economy implementation lanes escalate, `lane_tier_policy.eligible_classes` is narrowed back with no
// code change. Below that, the rule stands.
//
// So: one row per `lane_class` x `tier`, and one verdict LINE for the economy `implementation` row —
// `insufficient` while fewer than ten such lanes have ENDED (the floor: a rate off four lanes is
// not evidence), then `keep` at or below 30% and `narrow` above it. It lives in THIS file, beside
// table M, because the census is at its 1500-line file-size budget; the two tables share one
// factory convention and one injected-helper surface.
//
// The three inputs, all read-only:
//   * core.db `program_lanes` — the lanes created on/after `--since`: class, `model_choice_json` TIER
//     (`economy` / `default`, the two-tier split) and SOURCE (`rule` / `em_override` /
//     `escalation` / `adopted`), `ctm_session_id`, whether the lane has ENDED (`ended_json`) and its
//     slug;
//   * usage.db `usage_calls` — the lanes' calls and dollars in the window, matched on the lane's
//     `ctm_session_id` through the census's own provider-id map (`maps.a2c`), exactly as tables A/B/C
//     and L match a session;
//   * core.db `program_events` — `landing.settled` (`{job_id,state,verdict,reason,slug}`) for the
//     landed jobs per lane slug, and `lane.stage` for an escalation the router recorded.
//
// PRIVACY: a row carries a lane CLASS, a TIER, counts and dollars — never a slug, a brief, a prompt or
// a report (the census's `--mix` rule applies here too).

/** `--lanes`' own lines of the census's `--help` block (same composition as MIX_USAGE_LINES). */
const LANES_USAGE_LINES = Object.freeze([
  '  node bin/claude-burn-census.js --lanes [--since <YYYY-MM-DD|ISO-8601 instant>] [--json]',
]);

/** What `--lanes` answers, for the census's `--help` block. */
const LANES_USAGE_NOTES = Object.freeze([
  '--lanes prints table M-lanes: one row per lane_class x tier — lanes, open, ended, never_launched,',
  "usd, usd_per_lane, calls_per_lane, landed_jobs, usd_per_landed_job, escalated and the escalation",
  "rate — plus the verdict line for the economy implementation row. A lane with no ctm_session_id",
  'never launched: it is counted in never_launched, and usd_per_lane / calls_per_lane divide by the',
  'lanes that DID launch (they read `-` when none did). The verdict line counts only launched, ended',
  'lanes. Slugs, counts and dollars only.',
]);

/** The default scope: lanes created in the last seven days. */
const LANES_DEFAULT_DAYS = 7;
/** The two thresholds in one place: at least this many ENDED economy implementation lanes before a
 *  rate is evidence at all, and the escalation rate above which the EM/owner narrows the class list. */
const LANES_MIN_ENDED = 10;
const LANES_NARROW_ABOVE_PCT = 30;
/** The row the verdict line judges ("the economy implementation row"). */
const LANES_VERDICT_ROW = Object.freeze({ lane_class: 'implementation', tier: 'economy' });
/** The verdict tokens, so the rule's own sentence and the printed line cannot drift apart. */
const LANES_VERDICTS = Object.freeze({ insufficient: 'insufficient', keep: 'keep', narrow: 'narrow' });

/** The two `program_events.kind`s this table reads (`lib/program/escalation.js`, `lib/program/batch-*`). */
const LANDING_SETTLED = 'landing.settled';
const LANE_STAGE = 'lane.stage';

/** A JSON column, parsed; a corrupt, empty or non-object one reads as null (never as a guessed object). */
function parseJsonColumn(text) {
  if (typeof text !== 'string' || text === '') return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    /* expected: a JSON column mid-write or not JSON — the row reads as carrying no payload */
    return null;
  }
}

/**
 * True when a `lane.stage` payload records an escalation as a FACT — a structural field carrying the
 * word, which is what `lib/program/escalation.js` writes (`reason: 'economy_escalation'`). The lane's
 * own free text (`report.summary` / `report.question`) is dropped first: a lane writing the word
 * "escalation" in a progress report is not an escalation, and counting it would inflate exactly the
 * rate the rule decides on.
 */
function payloadEscalates(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const facts = { ...payload };
  delete facts.report;
  return /escalat/i.test(JSON.stringify(facts));
}

/** The lane slug an event points at: `payload.slug` (the landing event's key) or `payload.lane` (the
 *  escalation event's own key), else ''. */
function slugOf(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.slug === 'string') return payload.slug;
  if (typeof payload.lane === 'string') return payload.lane;
  return '';
}

/** `YYYY-MM-DD` for `now - days`, in UTC — the calendar-day rule `--since` itself uses. */
function sinceDaysBefore(nowMs, days) {
  return new Date(nowMs - days * 86400000).toISOString().slice(0, 10);
}

/** One value as text, `-` when it has no value (a lane group with no landed job has no $/job). */
function show(value) {
  return value === null || value === undefined ? '-' : String(value);
}

/**
 * The table-M-lanes API, built once by the census with its own helpers injected (`deps`): its
 * read-only opener, its `UnreadableError` (so exit 2 keeps naming the file), its `UsageError`, its
 * rounding rule, its clock, its session-id maps and its canonicalizer.
 */
function createLanesApi(deps) {
  const { openReadonly, UnreadableError, tableExists, numberOrZero, pyRoundDigits, resolveNow,
    loadRoleMaps, canonicalize, sinceMs } = deps;

  /**
   * `--lanes` itself, parsed by table M-lanes. Returns the number of argv entries consumed
   * (0 — the flag takes no value), or null when `arg` is not this mode's, so the census's loop can try
   * the next mode and then its own flags. `--since` / `--data-dir` / `--json` are the census's.
   */
  function parseArg(argv, index, options) {
    if (argv[index] !== '--lanes') return null;
    options.lanes = true;
    return 0;
  }

  /** The window: `--since` (a day — midnight UTC — or an ISO-8601 instant), else
   *  `now - LANES_DEFAULT_DAYS` days. `since` is the printed name of the window, `ms` its instant. */
  function windowOf(options) {
    const since = typeof options.since === 'string' && options.since !== ''
      ? options.since
      : sinceDaysBefore(resolveNow(options), LANES_DEFAULT_DAYS);
    return { since, ms: sinceMs(since) };
  }

  /** The lanes created on/after `sinceMs`: one entry per `program_lanes` row, `ended_json` as the
   *  flag. `created_at` is written as `toIso()` (`...Z`, milliseconds), so comparing instants is the
   *  calendar-day comparison the window had before, and it also holds for an instant `--since`. */
  function readLanes(core, sinceMs) {
    if (!tableExists(core, 'program_lanes')) return [];
    const lanes = [];
    for (const row of core.prepare('select ticket_id, slug, lane_class, ctm_session_id, model_choice_json,'
      + ' ended_json, created_at from program_lanes').iterate()) {
      const created = typeof row.created_at === 'string' ? Date.parse(row.created_at) : Number.NaN;
      if (Number.isNaN(created) || created < sinceMs) continue;
      const choice = parseJsonColumn(row.model_choice_json);
      lanes.push({
        ticketId: String(row.ticket_id),
        slug: typeof row.slug === 'string' ? row.slug : '',
        laneClass: typeof row.lane_class === 'string' ? row.lane_class : '',
        tier: choice && typeof choice.tier === 'string' ? choice.tier : 'unknown',
        source: choice && typeof choice.source === 'string' ? choice.source : '',
        ctmSessionId: row.ctm_session_id === null || row.ctm_session_id === undefined
          ? '' : String(row.ctm_session_id),
        ended: typeof row.ended_json === 'string' && row.ended_json !== '',
      });
    }
    return lanes;
  }

  /**
   * The window's calls per CTM session id, `{micros, calls}`. `usage_calls` is keyed by the PROVIDER
   * session id, so a row is folded onto its CTM id the census's way (`maps.a2c`); a lane that never
   * got a session simply has no entry (and no dollars).
   */
  function readSpend(usage, maps, sinceMs) {
    const spend = new Map();
    const stmt = usage.prepare('select session_id, cost_micros from usage_calls where ts >= ?');
    for (const row of stmt.iterate(sinceMs)) {
      const session = row.session_id;
      const ctm = maps.a2c.has(session) ? maps.a2c.get(session) : session;
      const entry = spend.get(ctm) || { micros: 0, calls: 0 };
      entry.micros += numberOrZero(row.cost_micros);
      entry.calls += 1;
      spend.set(ctm, entry);
    }
    return spend;
  }

  /** Landed jobs per lane slug: `landing.settled` rows whose payload `state` is `landed` (a `failed`
   *  or `canceled` settlement is not a landed job, whatever its `verdict` says). */
  function readLandedBySlug(core, sinceMs) {
    const landed = new Map();
    if (!tableExists(core, 'program_events')) return landed;
    const stmt = core.prepare('select payload_json from program_events where kind = ? and created_at_ms >= ?');
    for (const row of stmt.iterate(LANDING_SETTLED, sinceMs)) {
      const payload = parseJsonColumn(row.payload_json);
      if (!payload || payload.state !== 'landed') continue;
      const slug = slugOf(payload);
      if (slug) landed.set(slug, (landed.get(slug) || 0) + 1);
    }
    return landed;
  }

  /** The window's escalation facts (`lane.stage` payloads that record one), as two key sets:
   *  `slug:<slug>` and `session:<ctm id>` — the two handles an event carries for its lane. */
  function readEscalations(core, sinceMs) {
    const keys = new Set();
    if (!tableExists(core, 'program_events')) return keys;
    const stmt = core.prepare('select payload_json, target_ctm_session_id from program_events'
      + ' where kind = ? and created_at_ms >= ?');
    for (const row of stmt.iterate(LANE_STAGE, sinceMs)) {
      const payload = parseJsonColumn(row.payload_json);
      if (!payloadEscalates(payload)) continue;
      const slug = slugOf(payload);
      if (slug) keys.add(`slug:${slug}`);
      if (row.target_ctm_session_id) keys.add(`session:${row.target_ctm_session_id}`);
    }
    return keys;
  }

  /** A lane's escalation: recorded on its own `model_choice`, or by a `lane.stage` event it is on. */
  function isEscalated(lane, keys) {
    if (lane.source === 'escalation') return true;
    return (lane.slug !== '' && keys.has(`slug:${lane.slug}`))
      || (lane.ctmSessionId !== '' && keys.has(`session:${lane.ctmSessionId}`));
  }

  /**
   * One row per `lane_class` x `tier` over the lanes in scope. Sorted by class then tier, so the
   * document — and `--json` after the census's `canonicalize()` — is byte-stable run to run.
   *
   * A lane whose launch never produced a session (`ctm_session_id IS NULL`) is NOT a $0
   * lane — nothing ran — so the group counts it in `never_launched` and divides `usd_per_lane` /
   * `calls_per_lane` by the lanes that LAUNCHED (`-`, i.e. null, when none did). Returns both the
   * printed rows and the group accumulators the verdict reads (they carry the launched subsets).
   */
  function assembleRows(lanes, spend, landed, escalations) {
    const groups = new Map();
    for (const lane of lanes) {
      const key = `${lane.laneClass}\u0000${lane.tier}`;
      let group = groups.get(key);
      if (group === undefined) {
        group = {
          lane_class: lane.laneClass, tier: lane.tier, lanes: 0, open: 0, ended: 0, never_launched: 0,
          launched: 0, launched_ended: 0, launched_escalated: 0,
          micros: 0, calls: 0, landed_jobs: 0, escalated: 0,
        };
        groups.set(key, group);
      }
      const launched = lane.ctmSessionId !== '';
      group.lanes += 1;
      if (launched) group.launched += 1;
      else group.never_launched += 1;
      if (lane.ended) {
        group.ended += 1;
        if (launched) group.launched_ended += 1;
      } else group.open += 1;
      const paid = spend.get(lane.ctmSessionId);
      if (paid) {
        group.micros += paid.micros;
        group.calls += paid.calls;
      }
      group.landed_jobs += landed.get(lane.slug) || 0;
      if (isEscalated(lane, escalations)) {
        group.escalated += 1;
        if (launched) group.launched_escalated += 1;
      }
    }
    const rows = [];
    for (const group of groups.values()) {
      const usd = group.micros / 1e6;
      rows.push({
        lane_class: group.lane_class,
        tier: group.tier,
        lanes: group.lanes,
        open: group.open,
        ended: group.ended,
        never_launched: group.never_launched,
        usd: pyRoundDigits(usd, 2),
        usd_per_lane: group.launched > 0 ? pyRoundDigits(usd / group.launched, 2) : null,
        calls_per_lane: group.launched > 0 ? pyRoundDigits(group.calls / group.launched, 1) : null,
        landed_jobs: group.landed_jobs,
        usd_per_landed_job: group.landed_jobs > 0 ? pyRoundDigits(usd / group.landed_jobs, 2) : null,
        escalated: group.escalated,
        escalation_rate: group.lanes > 0 ? pyRoundDigits((100 * group.escalated) / group.lanes, 1) : 0,
      });
    }
    rows.sort((a, b) => (a.lane_class < b.lane_class ? -1 : a.lane_class > b.lane_class ? 1 : 0)
      || (a.tier < b.tier ? -1 : a.tier > b.tier ? 1 : 0));
    return { rows, groups: [...groups.values()] };
  }

  /**
   * The verdict for the economy `implementation` row. `insufficient` is the FLOOR, not a failure:
   * fewer than LANES_MIN_ENDED ended lanes is not evidence, so no verdict is earned yet — and a class
   * with no row at all (no such lane has run) is insufficient for exactly the same reason.
   *
   * The verdict reads only the lanes that LAUNCHED and ENDED. A lane whose launch failed
   * never ran, so it is not evidence in either direction — its `$` and its non-escalation are
   * not facts about the router rule. `lanes` is therefore the launched population and `ended` the
   * launched lanes that ended (that table's own floor), with the escalation rate taken over that same
   * population (the printed line's `lanes=` and its rate must describe one set of lanes).
   */
  function verdictFor(groups) {
    const group = groups.find((candidate) => candidate.lane_class === LANES_VERDICT_ROW.lane_class
      && candidate.tier === LANES_VERDICT_ROW.tier);
    const lanes = group ? group.launched : 0;
    const ended = group ? group.launched_ended : 0;
    const rate = group && lanes > 0 ? pyRoundDigits((100 * group.launched_escalated) / lanes, 1) : 0;
    const verdict = ended < LANES_MIN_ENDED
      ? LANES_VERDICTS.insufficient
      : (rate > LANES_NARROW_ABOVE_PCT ? LANES_VERDICTS.narrow : LANES_VERDICTS.keep);
    return { row: 'economy_implementation', lanes, ended, escalation_rate: rate, verdict };
  }

  /** Table M-lanes: the rows and the verdict, over `--since` (default: seven days before now). */
  async function buildDocument(options) {
    const { since, ms } = windowOf(options);
    const core = openReadonly(path.join(options.dataDir, 'core.db'));
    let usage;
    try {
      usage = openReadonly(path.join(options.dataDir, 'usage.db'));
    } catch (error) {
      core.close();
      throw error;
    }
    try {
      const maps = loadRoleMaps(core);
      const { rows, groups } = assembleRows(readLanes(core, ms), readSpend(usage, maps, ms),
        readLandedBySlug(core, ms), readEscalations(core, ms));
      return { since, rows, verdict: verdictFor(groups) };
    } finally {
      usage.close();
      core.close();
    }
  }

  /** Table M-lanes' text form: a header, one `LANE` row per class x tier, then the verdict line. */
  function renderText(doc) {
    const total = doc.rows.reduce((sum, row) => sum + row.lanes, 0);
    const lines = [`M_lanes  since=${doc.since}  lanes=${total}`];
    for (const row of doc.rows) {
      lines.push(`LANE ${row.lane_class} ${row.tier} lanes=${row.lanes} open=${row.open} ended=${row.ended} `
        + `never_launched=${row.never_launched} usd=${show(row.usd)} usd_per_lane=${show(row.usd_per_lane)} `
        + `calls_per_lane=${show(row.calls_per_lane)} `
        + `landed_jobs=${row.landed_jobs} usd_per_landed_job=${show(row.usd_per_landed_job)} `
        + `escalated=${row.escalated} escalation_rate=${row.escalation_rate}%`);
    }
    const verdict = doc.verdict;
    lines.push(`${verdict.row} lanes=${verdict.lanes} escalation_rate=${verdict.escalation_rate}% `
      + `verdict=${verdict.verdict}`);
    return `${lines.join('\n')}\n`;
  }

  /** `--lanes`' whole mode: build table M-lanes, print it (or `--json`), return the exit code — 2
   *  when a DB is unreadable (the message names the file), 0 when printed. */
  async function runMode(options, io) {
    const stdout = io.stdout || process.stdout;
    const stderr = io.stderr || process.stderr;
    let doc;
    try {
      doc = await buildDocument(options);
    } catch (error) {
      if (error instanceof UnreadableError) {
        stderr.write(`${error.message}\n`);
        return 2;
      }
      throw error;
    }
    stdout.write(options.json
      ? `${JSON.stringify(canonicalize({ L_lanes: doc }), null, 2)}\n`
      : renderText(doc));
    return 0;
  }

  return {
    LANES_DEFAULT_DAYS,
    LANES_MIN_ENDED,
    LANES_NARROW_ABOVE_PCT,
    parseArg,
    buildDocument,
    renderText,
    runMode,
  };
}

module.exports = {
  createMixApi,
  MIX_USAGE_LINES,
  MIX_USAGE_NOTES,
  createLanesApi,
  LANES_USAGE_LINES,
  LANES_USAGE_NOTES,
};
