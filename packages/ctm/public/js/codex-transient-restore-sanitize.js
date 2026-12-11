(function initCodexTransientRestoreSanitizer(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CodexTransientRestoreSanitizer = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSanitizer(root) {
  'use strict';

  // StripAnsi lives in exactly ONE place, public/js/terminal-text-plain.js —
  // loaded before this file as a UMD global in the browser, required directly under Node. This
  // module keeps no private copy, so the two callers can never drift (the original pattern is
  // preserved: CSI + OSC + remaining controls, plus lone ESC pairs).
  const stripAnsi = (typeof module === 'object' && module.exports)
    ? require('./terminal-text-plain.js').stripAnsi
    : (root && root.TerminalTextPlain).stripAnsi;

  const KNOWN_COMMANDS = new Set([
    'approve', 'clear', 'compact', 'feedback', 'help', 'ide', 'init', 'keymap',
    'logout', 'mcp', 'model', 'permissions', 'review', 'skills', 'status',
    'theme', 'usage', 'vim',
  ]);
  const COMMAND_ROW_RE = /^(?:[›>•●◦·*]\s*)?\/([a-z][\w-]*)(?:\s+|$)/i;
  const FOOTER_RE = /(?:↑|↓|up|down).*(?:navigate|select)|(?:enter|return).*(?:select|confirm)|(?:esc|escape).*(?:close|dismiss|cancel)|tab.*(?:complete|select)|type.*(?:filter|search)/i;
  const FRAME_RE = /^[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯]+$/u;
  const HEADER_RE = /^(?:slash\s+)?commands?(?:\s+\(\d+\))?$/i;

  function plainLine(line) {
    return stripAnsi(line).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function classify(line) {
    const plain = plainLine(line);
    const command = plain.match(COMMAND_ROW_RE);
    return {
      plain,
      command: command ? String(command[1] || '').toLowerCase() : '',
      footer: FOOTER_RE.test(plain),
      frame: !plain || FRAME_RE.test(plain) || HEADER_RE.test(plain),
    };
  }

  function stripSlashCommandPopupRows(input) {
    const raw = String(input || '');
    if (!raw || raw.indexOf('/') < 0) return { data: raw, removed: 0 };
    const parts = raw.split(/(\r\n|\r|\n)/);
    const rows = [];
    for (let partIndex = 0; partIndex < parts.length; partIndex += 2) {
      rows.push({ partIndex, ...classify(parts[partIndex]) });
    }

    let best = null;
    for (let start = 0; start < rows.length; start++) {
      let commands = 0;
      let known = 0;
      let footer = false;
      for (let end = start; end < Math.min(rows.length, start + 16); end++) {
        const row = rows[end];
        if (row.command) {
          commands++;
          if (KNOWN_COMMANDS.has(row.command)) known++;
        }
        footer ||= row.footer;
        if (commands >= 3 && (known >= 2 || footer) && (!best || end - start < best.end - best.start)) {
          best = { start, end };
        }
      }
    }
    if (!best) return { data: raw, removed: 0 };

    while (best.start > 0 && rows[best.start - 1].frame) best.start--;
    while (
      best.end + 1 < rows.length
      && (rows[best.end + 1].frame || rows[best.end + 1].footer || rows[best.end + 1].command)
    ) best.end++;

    let removed = 0;
    for (let i = best.start; i <= best.end; i++) {
      if (!rows[i].plain && i !== best.start && i !== best.end) continue;
      parts[rows[i].partIndex] = '';
      removed++;
    }
    return { data: parts.join(''), removed };
  }

  return {
    stripSlashCommandPopupRows,
    _internal: { classify, plainLine },
  };
});
