//@provides: escHtml
// Extracted from index.html's inline script.
// Pure helpers — zero DOM/module-state dependencies. Verified self-contained
// (only params/locals/JS builtins) before the move; each remains a top-level
// `function name(){}` declaration (never converted to const/let arrow) so
// cross-file callers keep hoist-safe, call-time resolution.

function formatUptime(seconds) {
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h + 'h ' + m + 'm';
}

function _newTypingInteractionId() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function _fmtGB(bytes) {
  var n = Number(bytes) || 0;
  if (n <= 0) return '0 GB';
  return (n / 1073741824).toFixed(1) + ' GB';
}

function _fmtSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function _fmtDate(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleString(); } catch(e) { return iso; }
}

function _wtCreateRequestId() {
  try {
    if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (_) {}
  return 'wt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
}

function _wtDelay(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, Math.max(0, Number(ms) || 0)); });
}

function _fmtCostUSD(d) {
  if (d == null || !(d >= 0)) return '';
  if (d > 0 && d < 0.01) return '<$0.01';
  if (d < 100) return '$' + d.toFixed(2);
  if (d < 1000) return '$' + Math.round(d);
  if (d < 1e6) return '$' + (d / 1000).toFixed(1) + 'k';
  return '$' + (d / 1e6).toFixed(1) + 'M';
}

function escapeRegExpText(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function reviewInfoSizeText(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} KB`;
}

// --- Utilities ---
function timeAgo(dateStr) {
  if (!dateStr) return '';
  const seconds = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (isNaN(seconds)) return '';
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

function escHtml(s) {
  // Coerce non-strings (a number/null/object slipping in — e.g. a non-string
  // provider_type/model id — previously threw "s.replace is not a function" and
  // aborted whole renders like the Model Operations fallback panel).
  if (typeof s !== 'string') s = (s == null ? '' : String(s));
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function escAttr(s) {
  return s.replace(/\\/g,'\\\\').replace(/'/g,'\\x27').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n/g,' ').replace(/\r/g,'');
}

function timeSince(date) {
  const s = Math.floor((Date.now() - date.getTime()) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function arTimeAgo(dateStr) {
  // SQLite datetime('now') returns UTC without timezone suffix; append Z so JS parses as UTC
  const d = new Date(dateStr.endsWith('Z') ? dateStr : dateStr + 'Z');
  const s = Math.floor((Date.now() - d.getTime()) / 1000);
  if (s < 0) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Compact "how long ago" for a stale
// token summary (45s / 12m / 3h / 2d), used by the model chip tooltip in index.html.
function _compactStaleAge(ms) {
  var seconds = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  if (seconds < 60) return seconds + 's';
  var minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm';
  var hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h';
  return Math.floor(hours / 24) + 'd';
}
