(function initTerminalQueryProtocol(root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMTerminalQueryProtocol = api;
})(typeof window !== 'undefined' ? window : globalThis, function terminalQueryProtocolFactory() {
  'use strict';

  const ESC = '\x1b';
  const BEL = '\x07';
  const C1_CSI = '\x9b';
  const C1_DCS = '\x90';
  const C1_OSC = '\x9d';
  const C1_ST = '\x9c';
  const MAX_CARRY_BYTES = 64;
  const DEFAULT_THEME = Object.freeze({
    fg: '#c0caf5',
    bg: '#1a1b26',
    cursor: '#c0caf5',
  });

  const TERMINAL_GENERATED_COLOR_REPLY_RE = /(?:\x1b\]|\x9d|])(?:10|11|12|110|111|112);(?:rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|#[0-9a-fA-F]{6,12})(?:\x07|\x1b\\|\x9c|\\)?/g;
  const VISIBLE_COLOR_REPLY_RE = /](?:10|11|12|110|111|112);(?:rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|#[0-9a-fA-F]{6,12})(?:\\)?/g;

  function isBracketedPaste(raw) {
    return raw.startsWith(`${ESC}[200~`) && raw.endsWith(`${ESC}[201~`);
  }

  function controlStartAt(raw, index) {
    const ch = raw[index];
    if (ch === ESC) {
      const next = raw[index + 1];
      if (next === ']') return { family: 'osc', prefixLength: 2 };
      if (next === '[') return { family: 'csi', prefixLength: 2 };
      if (next === 'P') return { family: 'dcs', prefixLength: 2 };
      return { family: 'esc', prefixLength: 1 };
    }
    if (ch === C1_OSC) return { family: 'osc', prefixLength: 1 };
    if (ch === C1_CSI) return { family: 'csi', prefixLength: 1 };
    if (ch === C1_DCS) return { family: 'dcs', prefixLength: 1 };
    if (ch === '\x05') return { family: 'enq', prefixLength: 1 };
    return null;
  }

  function readControl(raw, index) {
    const start = controlStartAt(raw, index);
    if (!start) return null;
    if (start.family === 'enq') {
      return { complete: true, family: 'enq', seq: raw[index], body: '', end: index + 1 };
    }
    if (start.family === 'esc') {
      if (index + 1 >= raw.length) return { complete: false, start: index };
      return {
        complete: true,
        family: 'esc',
        seq: raw.slice(index, index + 2),
        body: raw[index + 1],
        end: index + 2,
      };
    }
    const bodyStart = index + start.prefixLength;
    if (start.family === 'csi') {
      for (let i = bodyStart; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (code >= 0x40 && code <= 0x7e) {
          return {
            complete: true,
            family: 'csi',
            seq: raw.slice(index, i + 1),
            body: raw.slice(bodyStart, i),
            final: raw[i],
            end: i + 1,
          };
        }
      }
      return { complete: false, start: index };
    }
    for (let i = bodyStart; i < raw.length; i += 1) {
      const ch = raw[i];
      if (start.family === 'osc' && ch === BEL) {
        return {
          complete: true,
          family: 'osc',
          seq: raw.slice(index, i + 1),
          body: raw.slice(bodyStart, i),
          end: i + 1,
        };
      }
      if (ch === C1_ST) {
        return {
          complete: true,
          family: start.family,
          seq: raw.slice(index, i + 1),
          body: raw.slice(bodyStart, i),
          end: i + 1,
        };
      }
      if (ch === ESC) {
        if (i + 1 >= raw.length) return { complete: false, start: index };
        if (raw[i + 1] === '\\') {
          return {
            complete: true,
            family: start.family,
            seq: raw.slice(index, i + 2),
            body: raw.slice(bodyStart, i),
            end: i + 2,
          };
        }
      }
    }
    return { complete: false, start: index };
  }

  function oscQueryKind(body) {
    const color = /^(10|11|12);\?(?:;\?)*$/.exec(body);
    if (color) return `osc-${color[1]}`;
    if (/^(?:4|5);(?:\d+;)*\?$/.test(body)) return body.startsWith('4;') ? 'osc-4' : 'osc-5';
    if (/^52;[^;]*;\?$/.test(body)) return 'osc-52';
    return null;
  }

  function oscReplyKind(body) {
    if (/^(?:10|11|12|110|111|112);(?:rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|#[0-9a-fA-F]{6,12})$/.test(body)) {
      return 'osc-color';
    }
    if (/^4;\d+;(?:rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|#[0-9a-fA-F]{6,12})$/.test(body)) {
      return 'osc-palette';
    }
    if (/^52;[^;]*;/.test(body) && !/;\?$/.test(body)) return 'osc-clipboard';
    return null;
  }

  function splitCsiBody(body) {
    let prefix = '';
    let rest = body;
    if (rest && '<=>?'.includes(rest[0])) {
      prefix = rest[0];
      rest = rest.slice(1);
    }
    let intermediate = '';
    while (rest && /[ -/]/.test(rest[rest.length - 1])) {
      intermediate = rest[rest.length - 1] + intermediate;
      rest = rest.slice(0, -1);
    }
    return { prefix, params: rest, intermediate };
  }

  function csiQueryKind(token) {
    const { prefix, params, intermediate } = splitCsiBody(token.body);
    if (token.final === 'c' && intermediate === '') {
      if (prefix === '>') return 'da2';
      if (prefix === '=') return 'da3';
      if (!prefix) return 'da1';
    }
    if (token.final === 'n' && intermediate === '') {
      if (!prefix && params === '5') return 'dsr-5';
      if (!prefix && params === '6') return 'dsr-6';
      if (prefix === '?' && params === '6') return 'dec-dsr-6';
    }
    if (token.final === 'q' && prefix === '>' && intermediate === '') return 'xtversion';
    if (token.final === 'p' && prefix === '?' && intermediate === '$') return 'decrqm';
    if (token.final === 't' && !prefix && intermediate === '' && /^(?:1[1-9]|20|21)(?:;\d+)*$/.test(params)) return 'window-op';
    if (token.final === 'u' && prefix === '?' && intermediate === '') return 'kitty-kbd';
    if (token.final === 'y' && intermediate === '*') return 'decrqcra';
    return null;
  }

  function csiReplyKind(token) {
    const { prefix, params, intermediate } = splitCsiBody(token.body);
    if (token.final === 'R' && intermediate === '' && /^\d+;\d+$/.test(params)) return 'dsr-cpr';
    if (token.final === 'R' && prefix === '?' && intermediate === '' && /^\d+;\d+$/.test(params)) return 'dsr-cpr';
    if (token.final === 'n' && !prefix && intermediate === '' && params === '0') return 'dsr-status';
    if (token.final === 'n' && prefix === '?' && intermediate === '' && /^997;[12]$/.test(params)) return 'dsr-mode-997';
    if (token.final === 'c' && intermediate === '' && ['?', '>', '='].includes(prefix)
        && params !== '' && params !== '0') {
      return prefix === '>' ? 'da2' : prefix === '=' ? 'da3' : 'da1';
    }
    if (token.final === 'y' && intermediate === '$') return 'decrpm';
    if (token.final === 't' && !prefix && intermediate === '' && /^\d+(?:;\d+)*$/.test(params)) {
      const operation = Number(params.split(';')[0]);
      if (operation < 11 || operation > 21) return 'window-op';
    }
    if (token.final === 'u' && prefix === '?' && intermediate === '' && params !== '') return 'kitty-kbd';
    if ((token.final === 'I' || token.final === 'O') && !token.body) return 'focus';
    return null;
  }

  function queryKind(token) {
    if (token.family === 'osc') return oscQueryKind(token.body);
    if (token.family === 'csi') return csiQueryKind(token);
    if (token.family === 'dcs') {
      if (token.body.startsWith('$q')) return 'decrqss';
      if (token.body.startsWith('+q')) return 'xtgettcap';
    }
    if (token.family === 'esc' && token.body === 'Z') return 'da1';
    if (token.family === 'enq') return 'enq';
    return null;
  }

  function replyKind(token) {
    if (token.family === 'osc') return oscReplyKind(token.body);
    if (token.family === 'csi') return csiReplyKind(token);
    if (token.family === 'dcs') {
      if (token.body.startsWith('>|')) return 'xtversion';
      if (/^[01]\$r/.test(token.body)) return 'decrqss';
      if (/^[01]\+r/.test(token.body)) return 'xtgettcap';
    }
    return null;
  }

  function classifyHostBoundReply(data) {
    const raw = String(data || '');
    if (!raw || raw.length > 4096 || isBracketedPaste(raw)) return null;
    const replies = [];
    let index = 0;
    while (index < raw.length) {
      const token = readControl(raw, index);
      if (!token || !token.complete) return null;
      const kind = replyKind(token);
      if (!kind) return null;
      replies.push({ kind, seq: token.seq });
      index = token.end;
    }
    if (!replies.length) return null;
    return {
      kind: replies.length === 1 ? replies[0].kind : 'compound',
      seq: raw,
      replies,
    };
  }

  function transformControlStream(chunk, carry, shouldRemove) {
    const rawCarry = String(carry || '').slice(-MAX_CARRY_BYTES);
    const raw = rawCarry + String(chunk || '');
    const cleanedParts = [];
    let nextCarry = '';
    const removed = [];
    const introducerRe = /[\x05\x1b\x90\x9b\x9d]/g;
    let index = 0;
    while (index < raw.length) {
      introducerRe.lastIndex = index;
      const introducerMatch = introducerRe.exec(raw);
      const controlIndex = introducerMatch ? introducerMatch.index : raw.length;
      if (controlIndex > index) {
        cleanedParts.push(raw.slice(index, controlIndex));
        index = controlIndex;
      }
      if (index >= raw.length) break;
      const token = readControl(raw, index);
      if (token && token.complete) {
        const result = shouldRemove(token);
        if (result) removed.push({ kind: result, seq: token.seq });
        else cleanedParts.push(token.seq);
        index = token.end;
        continue;
      }
      const suffix = raw.slice(index);
      if (suffix.length <= MAX_CARRY_BYTES) {
        nextCarry = suffix;
        break;
      }
      cleanedParts.push(raw[index]);
      index += 1;
    }
    return { cleaned: cleanedParts.join(''), carry: nextCarry, removed };
  }

  function findResponseEliciting(chunk, carry) {
    const result = transformControlStream(chunk, carry, queryKind);
    return { queries: result.removed, carry: result.carry };
  }

  function stripVisibleColorReplies(value, stripped) {
    return String(value || '').replace(VISIBLE_COLOR_REPLY_RE, (seq) => {
      stripped.push({ kind: 'osc-color', seq });
      return '';
    });
  }

  function stripRepliesStateful(chunk, carry) {
    const result = transformControlStream(chunk, carry, replyKind);
    result.cleaned = stripVisibleColorReplies(result.cleaned, result.removed);
    return { cleaned: result.cleaned, carry: result.carry, stripped: result.removed };
  }

  function stripLeakedTerminalGeneratedColorReplies(value) {
    const result = stripRepliesStateful(value, '');
    return result.cleaned + result.carry;
  }

  const stripReplies = stripLeakedTerminalGeneratedColorReplies;

  function neuterQueries(payload) {
    const removed = transformControlStream(payload, '', (token) => queryKind(token) || replyKind(token));
    return stripVisibleColorReplies(removed.cleaned + removed.carry, removed.removed);
  }

  function normalizeColor(value, fallback) {
    const clean = String(value || '').trim();
    return /^#[0-9a-fA-F]{6}$/.test(clean) ? clean.toLowerCase() : fallback;
  }

  function colorReply(ident, value) {
    const hex = normalizeColor(value, ident === 11 ? DEFAULT_THEME.bg : DEFAULT_THEME.fg).slice(1);
    const r = hex.slice(0, 2);
    const g = hex.slice(2, 4);
    const b = hex.slice(4, 6);
    return `${ESC}]${ident};rgb:${r}${r}/${g}${g}/${b}${b}${ESC}\\`;
  }

  function answerFor(query, state = {}) {
    const kind = typeof query === 'string' ? query : String(query && query.kind || '');
    const theme = state.theme || DEFAULT_THEME;
    if (kind === 'osc-10') return colorReply(10, theme.fg);
    if (kind === 'osc-11') return colorReply(11, theme.bg);
    if (kind === 'osc-12') return colorReply(12, theme.cursor || theme.fg);
    if (kind === 'dsr-5') return `${ESC}[0n`;
    if (kind === 'dsr-6' || kind === 'dec-dsr-6') {
      const row = Math.max(1, Math.floor(Number(state.cursor && state.cursor.row) || 1));
      const col = Math.max(1, Math.floor(Number(state.cursor && state.cursor.col) || 1));
      return `${ESC}[${kind === 'dec-dsr-6' ? '?' : ''}${row};${col}R`;
    }
    if (kind === 'da1') return `${ESC}[?1;2c`;
    if (kind === 'da2') return `${ESC}[>0;276;0c`;
    if (kind === 'xtversion') return `${ESC}P>|xterm.js(6.0.0)${ESC}\\`;
    if (kind === 'kitty-kbd') return `${ESC}[?0u`;
    return null;
  }

  // Returns the writer's
  // own return value instead of always `true` once the classification check passes --
  // "not dropped by the firewall" is no longer the same fact as "delivered"; the caller
  // (server.js's _writeLifecyclePty) is what turns that into a `posted` boolean.
  function writeWithDeviceReplyFirewall({ data, exempt = false, write, onDrop } = {}) {
    const classification = exempt ? null : classifyHostBoundReply(data);
    if (classification) {
      if (typeof onDrop === 'function') onDrop(classification);
      return false;
    }
    if (typeof write !== 'function') return false;
    return write(data);
  }

  return {
    DEFAULT_THEME,
    MAX_CARRY_BYTES,
    TERMINAL_GENERATED_COLOR_REPLY_RE,
    VISIBLE_COLOR_REPLY_RE,
    answerFor,
    classifyHostBoundReply,
    findResponseEliciting,
    neuterQueries,
    stripLeakedTerminalGeneratedColorReplies,
    stripReplies,
    stripRepliesStateful,
    writeWithDeviceReplyFirewall,
  };
});
