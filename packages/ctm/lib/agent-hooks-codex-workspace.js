'use strict';

// Reuse the existing TOML statement scanner. Ownership is attached to a
// command in one array-table body, never to a filename anywhere in the text.
//
// Three Codex hook events share this scanner — `PostToolUse` (the workspace-status
// bridge, `codex-workspace-hook`), `UserPromptSubmit` (the automatic-memory bridge,
// `agent-memory-hook`) and `PreToolUse` (the lead-work deny, `codex-lead-work-hook`; a later change adds the
// before-edit repo-scope deny, `repo-scope-hook`, as a second CTM-owned group on that event). Each
// event owns one `[[hooks.<Event>]]` / `[[hooks.<Event>.hooks]]` group pair PER BIN, so the event name
// and the bin set are parameters here instead of literals. The PostToolUse bytes are deliberately
// unchanged: its command is a Codex trusted-hook hash input, and the new entry is the only one that
// carries a `timeout` line.
//
// Codex addresses a hook trust entry by POSITION — `source:event:group:child`
// (vendor codex-rs hooks/src/lib.rs:125) — so a refresh must edit CTM's own target where it already
// is and must never move a sibling. The old remove-then-append form rewrote `[ctm, user]` as
// `[user, ctm]`, pointing saved trust at the other definition. `patch()` therefore
// appends a group only for a bin the event has no owned target for, and refuses (`hooks-owned-ambiguous`)
// rather than guessing at a duplicate or nested owned structure. `remove()` is unchanged: it is the
// explicit uninstall path, where renumbering is intended. Values are read with a small quote-aware
// TOML scalar reader (inline comments and `#` inside a quoted value included), so a commented or
// literal-quoted entry is still recognised as CTM's; a value CTM cannot read refuses the patch
// rather than appending a duplicate on a lossy parse.

/** Per-event Codex wiring: the CTM bins the shim runs (in the order CTM writes their groups), and
 *  the entry's extra TOML lines. One bin = one CTM-owned `[[hooks.<event>]]` group. */
const EVENT_SPECS = Object.freeze({
  // No `timeout`: Codex's default applies, exactly as CTM has always written this group.
  PostToolUse: { bins: ['codex-workspace-hook'] },
  // The memory bridge must never hold a turn open: 12 s, above the 8,152 ms client cap and the 10,152 ms hang guard.
  UserPromptSubmit: { bins: ['agent-memory-hook'], timeout: 12 },
  // The lead-work deny (bin/codex-lead-work-hook.js).
  // The SECOND PreToolUse group is conditional: it carries the generic before-edit seam
  // (bin/plugin-hook.js) and is written ONLY while a configured plugin declares a contribution. The
  // lead-work group always comes first, so its positional trust key never moves. The legacy
  // `repo-scope-hook` bin is still RECOGNIZED (so a stale group is removed) but never written.
  // No `timeout`: each bin owns its own budget and answers "no opinion" past it, so a provider-side
  // number would only be a number CTM cannot test.
  PreToolUse: { bins: ['codex-lead-work-hook', 'plugin-hook', 'repo-scope-hook'] },
});

const EVENTS = Object.freeze(Object.keys(EVENT_SPECS));

/** The only group matcher CTM writes; PostToolUse's saved trust was taken under it. */
const GROUP_MATCHER = '.*';

const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

module.exports = function createCodexWorkspaceHooks({ scanTomlStatements, tableBodyStatements, linesWithout }) {
  /** Every bin an event may have OWNED, from its static spec (PreToolUse's set is the union of
   *  the desired and the retired bins, so a stale group is still recognized for removal). The bins a
   *  call WRITES come from the command list; `opts.staleBins` narrows removal to the ones it drops. */
  const binsFor = (event) => (EVENT_SPECS[event] ? EVENT_SPECS[event].bins : []);

  /**
   * One `key = value [# comment]` line, split quote-aware: `{ token, suffix }`, where `suffix` is the
   * trailing whitespace and comment verbatim, so a `#` inside a quoted value is data and never a
   * comment. Returns null when the line is not a shape this patcher can resolve (no `=`, an
   * unterminated string, extra tokens after the value) — callers treat that as ownership unresolved.
   */
  function statementParts(line) {
    const eq = line.indexOf('=');
    if (eq < 0) return null;
    let i = eq + 1;
    while (i < line.length && /\s/.test(line[i])) i += 1;
    const start = i;
    if (line[i] === '"' || line[i] === "'") {
      const quote = line[i];
      i += 1;
      let closed = false;
      while (i < line.length) {
        if (quote === '"' && line[i] === '\\') { i += 2; continue; }
        if (line[i] === quote) { i += 1; closed = true; break; }
        i += 1;
      }
      if (!closed) return null;
    } else {
      while (i < line.length && !/\s/.test(line[i]) && line[i] !== '#') i += 1;
      if (i === start) return null;
    }
    const suffix = line.slice(i);
    if (suffix.trim() !== '' && !suffix.trim().startsWith('#')) return null; // extra tokens after the value
    return { token: line.slice(start, i), suffix };
  }

  /** The string a supported TOML scalar holds, or null for anything else (numbers, arrays, `"""…`). */
  function parseScalar(token) {
    if (token.length > 1 && token.startsWith('"""')) return null; // multi-line string: not a shape CTM writes
    if (token.length > 1 && token.startsWith('"') && token.endsWith('"')) {
      try { return JSON.parse(token); }
      catch { return null; } // not a JSON-compatible basic string: ownership stays unresolved
    }
    if (token.length > 1 && token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1);
    return null;
  }

  /**
   * The string value of a `key = …` statement, or null when CTM cannot resolve one (a multi-line
   * value, or an unsupported scalar). An inline comment and any literal/basic quoting are resolved,
   * so `command = "…"  # note` and `command = '…'` are both readable.
   */
  function stringValue(lines, statement) {
    if (statement.end !== statement.start) return null; // a multi-line value is not a shape we resolve
    const parts = statementParts(lines[statement.start]);
    return parts ? parseScalar(parts.token) : null;
  }

  /**
   * The integer a supported TOML numeric scalar holds, or null for anything else. Deliberately the
   * spec's decimal int production and nothing more — `[+-]? ("0" | [1-9] (DIGIT | "_" DIGIT)*)`
   * — because the only number CTM writes is `timeout`. A leading zero (`0_5`), a trailing or doubled
   * underscore, hex/octal/binary, a float and a date all read as "not a value CTM resolves", never as
   * a value it invents.
   */
  function parseIntegerScalar(token) {
    if (!/^[+-]?(?:0|[1-9](?:_?\d)*)$/.test(token)) return null;
    return Number(token.replace(/_/g, ''));
  }

  /**
   * The numeric value of a `key = …` statement, or null when CTM cannot resolve one. Same shape rule
   * as stringValue — surrounding whitespace and an inline comment are not the value — so an
   * already-correct `timeout<TAB>=<TAB>5   # note` resolves to 5 and keeps its whole raw line.
   */
  function numericValue(lines, statement) {
    if (statement.end !== statement.start) return null; // a multi-line value is not a shape we resolve
    const parts = statementParts(lines[statement.start]);
    return parts ? parseIntegerScalar(parts.token) : null;
  }

  // ── shape refusals ────────────────────────────────────────────────────────────────────────────
  /** Inline or non-array `hooks` shapes: CTM rewrites TOML text, it does not re-serialize a document. */
  function shapedRefusal(scan) {
    const inline = (s) => s.kind === 'key' && ((s.table === null && /^hooks(?:\.|$)/.test(s.key))
      || (s.table === 'hooks' && EVENTS.includes(s.key)));
    if (scan.statements.some(inline)) return 'hooks-inline-shape';
    const tables = EVENTS.flatMap((event) => [`hooks.${event}`, `hooks.${event}.hooks`]);
    if (scan.statements.some((s) => s.kind === 'header' && tables.includes(s.table) && !s.header.isArray)) return 'hooks-table-shape';
    return null;
  }

  /**
   * The `<event>` array groups in file order — one per `[[hooks.<event>]]` header, exactly how Codex
   * counts them into a positional trust key — with the group-level keys and in-order children.
   */
  function indexEvent(scan, event) {
    const groupTable = `hooks.${event}`;
    const childTable = `${groupTable}.hooks`;
    const groups = [];
    let group = null;
    let child = null;
    for (const s of scan.statements) {
      if (s.kind === 'header') {
        if (s.table === groupTable && s.header.isArray) {
          group = { header: s, keys: [], children: [], nested: false };
          groups.push(group);
          child = null;
        } else if (group && s.table === childTable && s.header.isArray) {
          child = { header: s, keys: [] };
          group.children.push(child);
        } else if (group && s.table.startsWith(`${groupTable}.`)) {
          group.nested = true; // a sub-table CTM never writes
          child = null;
        } else {
          group = null;
          child = null;
        }
        continue;
      }
      if (!group) continue;
      if (child && s.table === childTable) child.keys.push(s);
      else if (!child && s.table === groupTable) group.keys.push(s);
    }
    return groups;
  }

  const keyIn = (family, key) => family.keys.find((s) => s.kind === 'key' && s.key === key) || null;

  /** Every child entry of <event> whose command is CTM's target for <port> (legacy or shim form),
   *  each tagged with the CTM bin it names. */
  function ownedEntries(scan, event, port, opts) {
    const found = [];
    for (const group of indexEvent(scan, event)) {
      for (const child of group.children) {
        const command = keyIn(child, 'command');
        const value = command && stringValue(scan.lines, command);
        if (typeof value !== 'string') continue;
        const hit = ownedCommandBinPort(value, event, opts);
        if (hit && hit.port === Number(port)) found.push({ group, child, command, bin: hit.bin });
      }
    }
    return found;
  }

  /**
   * `hooks-owned-ambiguous` when CTM's target cannot be replaced without guessing: an owned command
   * in a structure CTM never wrote (a nested table, a group-level key), TWO owned targets for the same
   * bin and port, more owned targets than the event has bins, or an owned child inside a group CTM
   * shares with someone else when the group-level fields CTM wants would have to move with it.
   */
  function ownedAmbiguity(scan, port, opts) {
    const want = Number(port);
    const managed = (table) => EVENTS.some((e) => table === `hooks.${e}` || (table || '').startsWith(`hooks.${e}.`));
    for (const s of scan.statements) {
      if (s.kind !== 'key' || s.key !== 'command') continue;
      const value = stringValue(scan.lines, s);
      if (typeof value !== 'string') {
        // A command CTM cannot read is a command CTM cannot prove is not its own: never append a
        // second group (or edit anything else) on a lossy parse.
        if (managed(s.table)) return 'hooks-owned-ambiguous';
        continue;
      }
      for (const event of EVENTS) {
        if (ownedCommandPort(value, event, opts) !== want) continue;
        // An owned command anywhere but a direct `[[hooks.<Event>.hooks]]` child is a structure CTM
        // never wrote (a nested table, or a key at group level).
        if (s.table !== `hooks.${event}.hooks`) return 'hooks-owned-ambiguous';
      }
    }
    for (const event of EVENTS) {
      const entries = ownedEntries(scan, event, want, opts);
      const perBin = new Map();
      for (const entry of entries) perBin.set(entry.bin, (perBin.get(entry.bin) || 0) + 1);
      // Two owned targets for one bin, or more owned targets than the event has bins: CTM cannot tell
      // which one Codex hashed, so it refuses rather than guess.
      if ([...perBin.values()].some((n) => n > 1)) return 'hooks-owned-ambiguous';
      if (entries.length > binsFor(event, opts).length) return 'hooks-owned-ambiguous';
      for (const { group, child } of entries) {
        // A sub-table inside the group CTM never writes: the group's shape is not ours to reason about.
        if (group.nested) return 'hooks-owned-ambiguous';
        // An explicit non-`command` type on CTM's own command is an unknown owned shape — not a licence
        // to grant it command semantics by rewriting the type.
        const type = keyIn(child, 'type');
        if ((type ? stringValue(scan.lines, type) : 'command') !== 'command') return 'hooks-owned-ambiguous';
        const shared = group.children.some((c) => c !== child);
        const matcher = keyIn(group, 'matcher');
        if (shared && (!matcher || stringValue(scan.lines, matcher) !== GROUP_MATCHER)) return 'hooks-owned-ambiguous';
      }
    }
    return null;
  }

  /** Why this config must not be patched at all, or null. Pure. */
  function refusal(scan, port, opts) {
    return shapedRefusal(scan) || ownedAmbiguity(scan, port, opts);
  }

  // CTM-owned hook command for <event>, in either form CTM has ever written:
  //   legacy — node "<any checkout>/bin/<bin>.js" <port> <Event>
  //   shim   — "<home>/.memda/bin/ctm-hook-<port>" <bin> <port> <Event>
  //   win32  — & '<node.exe>' '<home>\.memda\bin\ctm-hook-<port>.js' <bin> <port> <Event>
  //            (native Windows, PowerShell call operator, quotePowerShell-quoted paths)
  // Ownership is the command shape, never a filename anywhere in the text: a comment that merely
  // names the bin is not an entry. Group 1 is the port the shim target names (absent in the legacy
  // form) and group 2 the port argument; both must agree, so the match is target+port+event exact.
  // Matching both forms is what makes the migration REPLACE the legacy PostToolUse group
  // instead of duplicating it.
  //
  // An event may own SEVERAL bins (PreToolUse owns the lead-work deny
  // and the before-edit repo-scope deny), so the bin alternation is the event's whole bin set and the
  // shim-form bin is captured back out. Returns `{ bin, port }`, or null when the command names no
  // bin of this event.
  function ownedCommandBinPort(value, event, opts) {
    if (!EVENT_SPECS[event]) return null;
    const bins = binsFor(event, opts);
    const alt = bins.map(escapeRe).join('|');
    const match = new RegExp(
      `^(?:node\\s+(?:"[^"\\n]*(?:${alt})\\.js"|[^\\s]*(?:${alt})\\.js)|"[^"\\n]*\\/ctm-hook-(\\d+)"`
      + `|&\\s+'(?:[^'\\n]|'')*'\\s+'(?:[^'\\n]|'')*[\\\\/]ctm-hook-(\\d+)\\.js')`
      + `\\s+(?:(${alt})\\s+)?(\\d+)\\s+${escapeRe(event)}$`,
    ).exec(value);
    if (!match) return null;
    const shimPort = match[1] !== undefined ? match[1] : match[2];
    const port = Number(match[4]);
    if (shimPort !== undefined && Number(shimPort) !== port) return null; // shim target names another port
    // The shim form names the bin as its own token (group 3); the legacy form names it only inside the
    // script path, so read it back from the path the whole command carries.
    const bin = match[3] !== undefined ? match[3] : bins.find((b) => value.includes(`${b}.js`));
    return bin ? { bin, port } : null;
  }

  /** The port CTM's <event> command names, or null — the thin port-only view of the match above. */
  function ownedCommandPort(value, event, opts) {
    const hit = ownedCommandBinPort(value, event, opts);
    return hit ? hit.port : null;
  }

  /** Remove CTM's <event> groups for <port> only; a group survives unless every entry in it is ours.
   *  `opts.onlyBins` narrows "ours" to those bins, so one stale bin's group can be dropped
   *  without touching a sibling bin CTM still wants. */
  function remove(text, port, event, opts = {}) {
    if (!EVENT_SPECS[event]) throw new Error(`unknown Codex hook event: ${event}`);
    const only = Array.isArray(opts.onlyBins) ? new Set(opts.onlyBins) : null;
    const scan = scanTomlStatements(text);
    if (!scan.balanced) return text;
    const groupTable = `hooks.${event}`;
    const childTable = `${groupTable}.hooks`;
    const doomed = [];
    let group = null;
    const finish = () => {
      if (group?.owned > 0 && group.children === group.owned && !group.otherHeader) doomed.push(...group.body);
    };
    for (let i = 0; i < scan.statements.length; i += 1) {
      const s = scan.statements[i];
      if (s.kind !== 'header') continue;
      if (s.table === groupTable && s.header.isArray) {
        finish();
        group = { body: tableBodyStatements(scan.statements, i), children: 0, owned: 0, otherHeader: false };
      } else if (group && s.table === childTable && s.header.isArray) {
        group.children += 1;
        const body = tableBodyStatements(scan.statements, i);
        const command = body.find((entry) => entry.kind === 'key' && entry.key === 'command');
        const type = body.find((entry) => entry.kind === 'key' && entry.key === 'type');
        const value = command && stringValue(scan.lines, command);
        const ownedPort = typeof value === 'string' ? ownedCommandPort(value, event, opts) : null;
        const ownedBin = typeof value === 'string' ? (ownedCommandBinPort(value, event, opts) || {}).bin : undefined;
        if (ownedPort !== null && ownedPort === Number(port) && type && stringValue(scan.lines, type) === 'command'
          && (!only || only.has(ownedBin))) {
          group.owned += 1;
          doomed.push(...body);
        }
      } else if (group && s.table.startsWith(`${groupTable}.`)) group.otherHeader = true;
      else { finish(); group = null; }
    }
    finish();
    return doomed.length ? linesWithout(scan.lines, doomed).join('\n') : text;
  }

  /** The exact TOML block CTM writes for one <event> group (no trailing newline). Pure. */
  function renderGroup(event, command) {
    const spec = EVENT_SPECS[event];
    if (!spec) throw new Error(`unknown Codex hook event: ${event}`);
    return [
      `[[hooks.${event}]]`,
      'matcher = ".*"',
      '',
      `[[hooks.${event}.hooks]]`,
      'type = "command"',
      `command = ${JSON.stringify(command)}`,
      ...(spec.timeout ? [`timeout = ${spec.timeout}`] : []),
    ].join('\n');
  }

  /** Append one fresh <event> group at the end — only ever when the event has no owned target. */
  function appendGroup(text, event, command) {
    const clean = String(text).replace(/\n+$/, '');
    return `${clean}\n\n${renderGroup(event, command)}\n`;
  }

  /**
   * Replace only the owned fields of one owned entry — the group matcher, the child's type and
   * command, and (only for an event that has one) the child's timeout. Every other line, comment,
   * sibling child and sibling group is copied through byte for byte, and nothing moves.
   */
  function editInPlace(scan, entry, command, event) {
    const spec = EVENT_SPECS[event];
    const lines = scan.lines;
    const edits = [];
    /** Rewrite one owned line, keeping whatever inline comment it carried. */
    const rewrite = (statement, key, value) => {
      const parts = statementParts(lines[statement.start]);
      edits.push({
        start: statement.start,
        end: statement.end,
        lines: [`${key} = ${JSON.stringify(value)}${parts ? parts.suffix : ''}`],
      });
    };
    const matcher = keyIn(entry.group, 'matcher');
    if (!matcher) edits.push({ start: entry.group.header.start + 1, end: entry.group.header.start, lines: [`matcher = ${JSON.stringify(GROUP_MATCHER)}`] });
    else if (stringValue(lines, matcher) !== GROUP_MATCHER) rewrite(matcher, 'matcher', GROUP_MATCHER);

    const type = keyIn(entry.child, 'type');
    if (!type) edits.push({ start: entry.command.start, end: entry.command.start - 1, lines: ['type = "command"'] });
    else if (stringValue(lines, type) !== 'command') rewrite(type, 'type', 'command');

    if (stringValue(lines, entry.command) !== command) rewrite(entry.command, 'command', command);
    if (spec.timeout) {
      const timeout = keyIn(entry.child, 'timeout');
      if (!timeout) edits.push({ start: entry.command.end + 1, end: entry.command.end, lines: [`timeout = ${spec.timeout}`] });
      else if (numericValue(lines, timeout) !== spec.timeout) rewrite(timeout, 'timeout', spec.timeout);
    }

    const out = [];
    let at = 0;
    for (const e of edits.sort((a, b) => a.start - b.start)) {
      while (at < e.start) out.push(lines[at++]);
      out.push(...e.lines);
      at = Math.max(at, e.end + 1);
    }
    while (at < lines.length) out.push(lines[at++]);
    return out.join('\n');
  }

  /**
   * Update CTM's <event> targets for <port> in place, so every sibling group and child index — and
   * every byte Codex hashed for trust — stays where it was; a group is appended only for a bin the
   * event has no owned target for. `commands` is one command string, or one per bin (`{ bin, command }`
   * or a plain string whose bin is read back from the command). Each bin keeps its own
   * `[[hooks.<event>]]` group, in `EVENT_SPECS[event].bins` order. Ambiguous ownership returns the
   * input unchanged (see refusal()).
   */
  function patch(text, port, commands, event = 'PostToolUse', opts = {}) {
    if (!EVENT_SPECS[event]) throw new Error(`unknown Codex hook event: ${event}`);
    const input = String(text);
    if (refusal(scanTomlStatements(input), port, opts)) return input;
    let cur = input;
    // Drop an owned group for a bin this event no longer wants (e.g. a stale
    // `repo-scope-hook`). `opts.bins` is the recognition set (legacy bins included); the wanted bins
    // are the command list, so a group the event still wants keeps its position and trust key.
    if (Array.isArray(opts.staleBins) && opts.staleBins.length) {
      cur = remove(cur, port, event, { ...opts, onlyBins: opts.staleBins });
    }
    const list = Array.isArray(commands) ? commands : [commands];
    for (const item of list) {
      const command = typeof item === 'string' ? item : item.command;
      // Re-scan per command: the previous edit appended or rewrote lines, so an index from an earlier
      // scan is stale.
      const scan = scanTomlStatements(cur);
      if (!scan.balanced) return cur;
      const bin = (typeof item === 'object' && item.bin) || (ownedCommandBinPort(command, event, opts) || {}).bin;
      const entry = ownedEntries(scan, event, port, opts).find((e) => e.bin === bin);
      cur = entry ? editInPlace(scan, entry, command, event) : appendGroup(cur, event, command);
    }
    return cur;
  }

  return { refusal, remove, patch, renderGroup, ownedCommandBinPort, ownedCommandPort, ownedEntries, EVENTS, EVENT_SPECS };
};

// The per-event wiring (the installed `timeout` CTM writes into ~/.codex/config.toml),
// exposed so the CTM-side ordering test imports the value it asserts rather than re-typing it.
module.exports.EVENT_SPECS = EVENT_SPECS;
