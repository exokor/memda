'use strict';

(function initResumeNoise(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ResumeNoise = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildResumeNoise() {
  const CURSOR_CONTROL_RE = /\x1b\[[0-9;?]*[ABCDEFGHJKSTfhlr]/;
  const SGR_RE = /\x1b\[[0-9;]*m/g;
  const OSC_RE = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
  const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;
  const CLAUDE_PERMISSION_RE = /^Permission (?:allow|deny|ask) rule \([^)]*settings\):\s*(?:Write|Read|Edit)\([^)]*\).*$/i;
  const CLAUDE_INVALID_SETTINGS_RE = /^Found invalid settings files?(?:\.|\s|$).*$/i;
  const CLAUDE_UPDATE_RE = /^(?:(?:Claude Code )?update available|A new version of Claude Code is available|Run .*(?:claude|npm).*update).*$/i;
  const CODEX_CONTINUE_RE = /^To continue this session, run codex resume\s+[0-9a-f-]+\.?$/i;
  const CLAUDE_RESUME_COMMAND_RE = /^claude\s+--resume\s+[0-9a-f-]+$/i;

  function printableLines(text) {
    return String(text == null ? '' : text)
      .replace(OSC_RE, '')
      .replace(SGR_RE, '')
      .replace(CONTROL_RE, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function _lineNoise(agentType, line) {
    if (agentType === 'claude') {
      return CLAUDE_PERMISSION_RE.test(line)
        || CLAUDE_INVALID_SETTINGS_RE.test(line)
        || CLAUDE_UPDATE_RE.test(line);
    }
    return agentType === 'codex' && CODEX_CONTINUE_RE.test(line);
  }

  function classifyResumeNoise(agentType, text) {
    const raw = String(text == null ? '' : text);
    if (!raw.trim() || CURSOR_CONTROL_RE.test(raw)) return { noiseOnly: false };
    const type = String(agentType || '').toLowerCase();
    const lines = printableLines(raw);
    if (!lines.length) return { noiseOnly: false };
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (_lineNoise(type, line)) continue;
      if (type === 'claude' && /^Resume this session with:$/i.test(line)) {
        if (!CLAUDE_RESUME_COMMAND_RE.test(lines[i + 1] || '')) return { noiseOnly: false };
        i += 1;
        continue;
      }
      return { noiseOnly: false };
    }
    return { noiseOnly: true };
  }

  function resumeFailureDetail(agentType, text, options) {
    const maxChars = Math.max(1, Number(options && options.maxChars) || 2048);
    const raw = String(text == null ? '' : text);
    if (classifyResumeNoise(agentType, raw).noiseOnly) return '';
    const lines = printableLines(raw);
    const kept = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (_lineNoise(String(agentType || '').toLowerCase(), line)) continue;
      if (/^Resume this session with:$/i.test(line) && CLAUDE_RESUME_COMMAND_RE.test(lines[i + 1] || '')) {
        i += 1;
        continue;
      }
      kept.push(line);
    }
    return kept.slice(-6).join('\n').slice(-maxChars);
  }

  return { classifyResumeNoise, resumeFailureDetail, printableLines };
});
