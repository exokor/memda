'use strict';
/**
 * Shell-command classifier: decides whether a command a coding agent ran is
 * exploration (read / list / search) so a renderer can group it under "Explored".
 *
 * Port of a SUBSET of Codex's Apache-2.0 parser
 *   codex-rs/shell-command/src/parse_command.rs
 *
 * PORTED from Rust: bash/zsh -c/-lc unwrapping; `cd` skipping; dropping `true`, a
 * leading `echo`, and flag-only `nl` when other commands remain; dedup of
 * consecutive equal segments; is_small_formatting_command (wc tr cut sort uniq tee
 * column yes printf, non-mutating xargs, awk w/o data file, head/tail w/o file,
 * sed that is neither -n range nor in-place); summarize_main_tokens for ls/eza/exa,
 * tree, du, rg/rga, git grep / git ls-files, fd, find, grep/egrep/fgrep,
 * ag/ack/pt, cat, bat/batcat, less, more, head, tail, awk, nl, sed -n;
 * short_display_path, skip_flag_values, positional_operands, parse_grep_like,
 * sed_read_path, sed_has_in_place_flag.
 *
 * DEVIATIONS (deliberate): (1) Rust collapses the whole script
 * to ONE Unknown when any segment is unknown; here every segment is returned and
 * isExplorationCommand needs all of them to be read/list/search (same verdict).
 * (2) Leading env assignments (FOO=bar) and redirections to /dev/null (2>/dev/null,
 * >/dev/null, 2>&1, </dev/null) are stripped; Rust treats both as non-word-only
 * and yields Unknown. Any other redirect, heredoc, subshell, $(...), backtick or
 * background `&` makes the whole script one `command`. (3) A later pipeline stage
 * that is grep/rg with no path operand (stdin filter, e.g. `| grep -v x`) is
 * dropped as formatting; Rust would keep it as a second Search. (4) `find` with
 * -exec/-execdir/-ok/-okdir/-delete is `command` (Rust has no such check).
 * (5) The `sh`/`dash` wrappers and any -[a-z]*c[a-z]* flag are unwrapped, not just
 * bash/zsh -c/-lc. (6) Bare `$VAR` expansions are accepted as ordinary words.
 *
 * NOT PORTED: PowerShell / Get-Content, python os.walk detection, Windows drive and
 * UNC path handling, cwd-joined read paths (target is the short name only),
 * `yes |` / `no |` prefixes (yes is dropped as formatting anyway).
 */

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash']);
const BAD = new Error('unsupported shell syntax');

const basename = (p) => String(p).split('/').pop();
const isDigits = (s) => /^\d+$/.test(s);
const cmdSeg = (text) => ({ action: 'command', target: String(text).trim() });

/** Rust short_display_path: last component, skipping build/dist/node_modules/src. */
function shortPath(p) {
  const trimmed = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = trimmed.split('/').reverse().filter((x) => x && !['build', 'dist', 'node_modules', 'src'].includes(x));
  return parts.length ? parts[0] : trimmed;
}

/** Quote-aware lexer. Returns units {words, s, e, stage}; throws BAD on unsupported syntax. */
function lex(src) {
  const units = [];
  let cur = null; let stage = 0; let buf = ''; let inWord = false; let ws = 0; let redir = null;
  const flush = (end) => {
    if (!inWord) return;
    const w = buf; buf = ''; inWord = false;
    if (redir) {
      const dupOk = redir.dup && (isDigits(w) || w === '-');
      redir = null;
      if (w === '/dev/null' || dupOk) return;
      throw BAD;
    }
    if (!cur) cur = { words: [], s: ws, e: 0, stage };
    cur.words.push(w); cur.e = end;
  };
  const endUnit = (nextStage) => { flush(i); if (cur) units.push(cur); cur = null; stage = nextStage; };
  const start = (at) => { if (!inWord) { inWord = true; ws = at; } };
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '\'') {
      start(i); const j = src.indexOf('\'', i + 1);
      if (j < 0) throw BAD;
      buf += src.slice(i + 1, j); i = j + 1;
    } else if (c === '"') {
      start(i); i++;
      for (;;) {
        if (i >= n) throw BAD;
        const d = src[i];
        if (d === '"') { i++; break; }
        if (d === '`' || (d === '$' && src[i + 1] === '(')) throw BAD;
        if (d === '\\' && '"\\$`'.includes(src[i + 1] || '')) { buf += src[i + 1]; i += 2; continue; }
        buf += d; i++;
      }
    } else if (c === '\\') {
      if (i + 1 >= n) throw BAD;
      if (src[i + 1] !== '\n') { start(i); buf += src[i + 1]; }
      i += 2;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      flush(i); i++;
    } else if (c === '\n' || c === ';') {
      endUnit(0); i++;
    } else if (c === '#' && !inWord) {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '|') {
      if (src[i + 1] === '&') throw BAD;
      if (src[i + 1] === '|') { endUnit(0); i += 2; } else { endUnit(stage + 1); i++; }
    } else if (c === '&' && src[i + 1] === '&') {
      endUnit(0); i += 2;
    } else if (c === '(' || c === ')' || c === '`' || (c === '$' && src[i + 1] === '(')) {
      throw BAD;
    } else if (c === '>' || c === '<' || (c === '&' && src[i + 1] === '>')) {
      if (c === '<' && (src[i + 1] === '<' || src[i + 1] === '(')) throw BAD;
      if (inWord && isDigits(buf) && ws + buf.length === i) { buf = ''; inWord = false; } else flush(i);
      if (redir) throw BAD;
      let j = i + 1;
      if (c === '&') j++;
      if (src[j] === '>' && c !== '&') j++;
      const dup = src[j] === '&';
      if (dup || src[j] === '|') j++;
      redir = { dup }; i = j;
    } else if (c === '&') {
      throw BAD; // background job
    } else {
      start(i); buf += c; i++;
    }
  }
  flush(i);
  if (redir) throw BAD;
  if (cur) units.push(cur);
  return units;
}

// ---- argument helpers (ports of skip_flag_values / positional_operands) ----
function skipFlagValues(args, withVals) {
  const out = []; let skip = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (skip) { skip = false; continue; }
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--') && a.includes('=')) continue;
    if (withVals.includes(a)) { if (i + 1 < args.length) skip = true; continue; }
    out.push(a);
  }
  return out;
}
function positional(args, withVals) {
  const out = []; let dd = false; let skip = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (skip) { skip = false; continue; }
    if (dd) { out.push(a); continue; }
    if (a === '--') { dd = true; continue; }
    if (a.startsWith('--') && a.includes('=')) continue;
    if (withVals.includes(a)) { if (i + 1 < args.length) skip = true; continue; }
    if (a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}
const nonFlags = (args, withVals) => skipFlagValues(args, withVals).filter((a) => !a.startsWith('-'));

// ---- sed ----
const validSedN = (s) => typeof s === 'string' && /^\d+(,\d+)?p$/.test(s);
function sedInPlace(tokens) {
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t === '--') break;
    if (['-e', '-f', '--expression', '--file'].includes(t)) { k++; continue; }
    if (t === '--in-place' || t.startsWith('--in-place=')) return true;
    if (t.startsWith('--') || !t.startsWith('-')) continue;
    const opts = t.slice(1);
    for (let x = 0; x < opts.length; x++) {
      if (opts[x] === 'i') return true;
      if (opts[x] === 'e' || opts[x] === 'f') { if (x === opts.length - 1) k++; break; }
    }
  }
  return false;
}
function sedReadPath(args) {
  if (sedInPlace(args) || !args.includes('-n')) return null;
  let range = false;
  for (let k = 0; k < args.length; k++) {
    if (args[k] === '-e' || args[k] === '--expression') { if (validSedN(args[k + 1])) range = true; k++; } else if (args[k] === '-f' || args[k] === '--file') k++;
  }
  if (!range) range = args.some((a) => !a.startsWith('-') && validSedN(a));
  if (!range) return null;
  const nf = skipFlagValues(args, ['-e', '-f', '--expression', '--file']).filter((a) => !a.startsWith('-'));
  if (!nf.length) return null;
  return validSedN(nf[0]) ? (nf[1] ?? null) : nf[0];
}

function awkDataFile(args) {
  if (!args.length) return null;
  const hasScriptFile = args.some((a) => a === '-f' || a === '--file');
  const nf = nonFlags(args, ['-F', '-v', '-f', '--field-separator', '--assign', '--file']);
  if (hasScriptFile) return nf[0] ?? null;
  return nf.length >= 2 ? nf[1] : null;
}

function xargsMutating(t) {
  let k = 1;
  while (k < t.length && t[k] !== '--' && t[k].startsWith('-')) k += (['-E', '-e', '-I', '-L', '-n', '-P', '-s'].includes(t[k]) ? 2 : 1);
  if (t[k] === '--') k++;
  const sub = t.slice(k);
  if (!sub.length) return false;
  const rest = sub.slice(1);
  if (sub[0] === 'perl' || sub[0] === 'ruby') return rest.some((x) => x.startsWith('-i') || x.startsWith('-pi') || x === '--in-place' || x.startsWith('--in-place='));
  if (sub[0] === 'sed') return sedInPlace(rest);
  return sub[0] === 'rg' && rest.includes('--replace');
}

/** Rust is_small_formatting_command. */
function isFormatting(t) {
  if (!t.length) return false;
  const num = (s) => /^\d+$/.test(s);
  const numPlus = (s) => /^\+?\d+$/.test(s);
  switch (t[0]) {
    case 'wc': case 'tr': case 'cut': case 'sort': case 'uniq': case 'tee': case 'column': case 'yes': case 'printf': return true;
    case 'xargs': return !xargsMutating(t);
    case 'awk': return awkDataFile(t.slice(1)) === null;
    case 'head':
      return t.length === 1 || (t.length === 2 && t[1].startsWith('-')) || (t.length === 3 && (t[1] === '-n' || t[1] === '-c') && num(t[2]));
    case 'tail':
      return t.length === 1 || (t.length === 2 && t[1].startsWith('-')) || (t.length === 3 && (t[1] === '-n' || t[1] === '-c') && numPlus(t[2]));
    case 'sed': return !sedInPlace(t.slice(1)) && sedReadPath(t.slice(1)) === null;
    default: return false;
  }
}

function headTailPath(tail, plus) {
  const okN = (s) => (plus ? /^\+?\d+$/ : /^\d+$/).test(s);
  const first = tail[0];
  let valid = false;
  if (first === '-n') valid = tail.length > 1 && okN(tail[1]);
  else if (first && first.startsWith('-n')) valid = okN(first.slice(2));
  if (valid) {
    const rest = (first === '-n' && tail.length > 1) ? tail.slice(2) : tail;
    const p = rest.find((x) => !x.startsWith('-'));
    if (p !== undefined) return p;
  }
  return tail.length === 1 && !tail[0].startsWith('-') ? tail[0] : null;
}

const read = (p) => ({ action: 'read', target: shortPath(p) });

function grepLike(args, raw) {
  const operands = []; let pattern = null; let dd = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (dd) { operands.push(a); continue; }
    if (a === '--') { dd = true; continue; }
    if (['-e', '--regexp', '-f', '--file'].includes(a)) { const v = args[++k]; if (v !== undefined && pattern === null) pattern = v; continue; }
    if (['-m', '--max-count', '-C', '--context', '-A', '--after-context', '-B', '--before-context'].includes(a)) { k++; continue; }
    if (a.startsWith('-')) continue;
    operands.push(a);
  }
  return searchSeg(pattern ?? operands[0], operands[pattern !== null ? 0 : 1], raw);
}
function searchSeg(query, path, raw) {
  const seg = { action: 'search', target: query ?? raw };
  if (path !== undefined && path !== null) seg.searchPath = shortPath(path);
  return seg;
}
const listSeg = (path, raw) => ({ action: 'list', target: path !== undefined && path !== null ? shortPath(path) : raw });
const FIND_MUTATING = ['-exec', '-execdir', '-ok', '-okdir', '-delete'];
const pathish = (s) => s === '.' || s === '..' || s.includes('/') || s.includes('\\');

/** Rust summarize_main_tokens, reduced to a segment. */
function classifyWords(words, raw) {
  const head = basename(words[0]); const tail = words.slice(1);
  const first = (wv) => positional(tail, wv)[0];
  switch (head) {
    case 'ls': return listSeg(first(['-I', '-w', '--block-size', '--format', '--time-style', '--color', '--quoting-style']), raw);
    case 'eza': case 'exa': return listSeg(first(['-I', '--ignore-glob', '--color', '--sort', '--time-style', '--time']), raw);
    case 'tree': return listSeg(first(['-L', '-P', '-I', '--charset', '--filelimit', '--sort']), raw);
    case 'du': return listSeg(first(['-d', '--max-depth', '-B', '--block-size', '--exclude', '--time-style']), raw);
    case 'rg': case 'rga': case 'ripgrep-all': {
      const nf = nonFlags(tail, ['-g', '--glob', '--iglob', '-t', '--type', '--type-add', '--type-not', '-m', '--max-count', '-A', '-B', '-C', '--context', '--max-depth']);
      return tail.includes('--files') ? listSeg(nf[0], raw) : searchSeg(nf[0], nf[1], raw);
    }
    case 'git': {
      if (tail[0] === 'grep') return grepLike(tail.slice(1), raw);
      if (tail[0] === 'ls-files') return listSeg(positional(tail.slice(1), ['--exclude', '--exclude-from', '--pathspec-from-file'])[0], raw);
      return cmdSeg(raw);
    }
    case 'fd': {
      const nf = nonFlags(tail, ['-t', '--type', '-e', '--extension', '-E', '--exclude', '--search-path']);
      if (nf.length === 1) return pathish(nf[0]) ? listSeg(nf[0], raw) : searchSeg(nf[0], null, raw);
      return nf.length >= 2 ? searchSeg(nf[0], nf[1], raw) : listSeg(null, raw);
    }
    case 'find': {
      if (tail.some((a) => FIND_MUTATING.includes(a))) return cmdSeg(raw);
      const path = tail.find((a) => !a.startsWith('-') && a !== '!' && a !== '(' && a !== ')');
      const k = tail.findIndex((a) => ['-name', '-iname', '-path', '-regex'].includes(a));
      return k >= 0 && k + 1 < tail.length ? searchSeg(tail[k + 1], path, raw) : listSeg(path, raw);
    }
    case 'grep': case 'egrep': case 'fgrep': return grepLike(tail, raw);
    case 'ag': case 'ack': case 'pt': {
      const nf = nonFlags(tail, ['-G', '-g', '--file-search-regex', '--ignore-dir', '--ignore-file', '--path-to-ignore']);
      return searchSeg(nf[0], nf[1], raw);
    }
    case 'cat': { const o = positional(tail, []); return o.length === 1 ? read(o[0]) : cmdSeg(raw); }
    case 'bat': case 'batcat': {
      const o = positional(tail, ['--theme', '--language', '--style', '--terminal-width', '--tabs', '--line-range', '--map-syntax']);
      return o.length === 1 ? read(o[0]) : cmdSeg(raw);
    }
    case 'less': {
      const o = positional(tail, ['-p', '-P', '-x', '-y', '-z', '-j', '--pattern', '--prompt', '--tabs', '--shift', '--jump-target']);
      return o.length === 1 ? read(o[0]) : cmdSeg(raw);
    }
    case 'more': { const o = positional(tail, []); return o.length === 1 ? read(o[0]) : cmdSeg(raw); }
    case 'head': case 'tail': { const p = headTailPath(tail, head === 'tail'); return p === null ? cmdSeg(raw) : read(p); }
    case 'awk': { const p = awkDataFile(tail); return p === null ? cmdSeg(raw) : read(p); }
    case 'nl': { const p = skipFlagValues(tail, ['-s', '-w', '-v', '-i', '-b']).find((x) => !x.startsWith('-')); return p === undefined ? cmdSeg(raw) : read(p); }
    case 'sed': { const p = sedReadPath(tail); return p === null ? cmdSeg(raw) : read(p); }
    default: return cmdSeg(raw);
  }
}

function classifyScript(src, depth) {
  let units;
  try { units = lex(src); } catch (e) { if (e === BAD) return [cmdSeg(src)]; throw e; }
  for (const u of units) while (u.words.length && ASSIGN.test(u.words[0])) u.words.shift();
  if (!units.length) return [cmdSeg(src)];
  if (units.length === 1 && depth < 3 && units[0].words.length && SHELLS.has(basename(units[0].words[0]))) {
    const w = units[0].words;
    const k = w.findIndex((a, idx) => idx > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (k > 0 && w[k + 1] !== undefined) return classifyScript(w[k + 1], depth + 1);
  }
  let items = [];
  for (const u of units) {
    const raw = src.slice(u.s, u.e);
    if (!u.words.length) { items.push({ seg: cmdSeg(raw), words: [] }); continue; }
    if (u.words[0] === 'cd') continue;
    if (isFormatting(u.words)) continue;
    const seg = classifyWords(u.words, raw);
    if (u.stage > 0 && seg.action === 'search' && seg.searchPath === undefined && ['grep', 'egrep', 'fgrep', 'rg'].includes(basename(u.words[0]))) continue;
    items.push({ seg, words: u.words });
  }
  if (!items.length) return [cmdSeg(src)];
  if (items.length > 1) {
    items = items.filter((it) => it.words.join(' ') !== 'true');
    if (items.length > 1 && items[0].words[0] === 'echo') items.shift();
    const nlOnly = items.findIndex((it) => it.words[0] === 'nl' && it.words.slice(1).every((x) => x.startsWith('-')));
    if (items.length > 1 && nlOnly >= 0) items.splice(nlOnly, 1);
  }
  const out = [];
  for (const { seg } of items) {
    const prev = out[out.length - 1];
    if (!prev || prev.action !== seg.action || prev.target !== seg.target || prev.searchPath !== seg.searchPath) out.push(seg);
  }
  return out.length ? out : [cmdSeg(src)];
}

/** @returns {{action:'read'|'list'|'search'|'command', target:string, searchPath?:string}[]} one per segment */
function classifyShellCommand(command) {
  const src = typeof command === 'string' ? command : String(command ?? '');
  try { return classifyScript(src, 0); } catch (e) { /* expected: classifier must never throw; fall back to one opaque command */ return [cmdSeg(src)]; }
}

/** True iff every segment is read|list|search (and there is at least one). */
function isExplorationCommand(command) {
  const segs = classifyShellCommand(command);
  return segs.length > 0 && segs.every((s) => s.action !== 'command');
}

module.exports = { classifyShellCommand, isExplorationCommand };
