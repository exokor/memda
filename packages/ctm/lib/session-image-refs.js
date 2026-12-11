'use strict';

// Session image-ref enrichment.
//
// Background: CTM hands images to Claude/Codex via provider-native paste
// The prompt text that survives in the JSONL transcript
// therefore carries only a compact `[Image #N]` label — the image itself lands
// as a base64 block that the conversation/review parsers deliberately strip
// (lib/jsonl-conversation-parser.js, lib/session-stream.js). On submit the
// client records a per-submission manifest mapping that prompt's images to
// their stored files under DATA_DIR/session-images/<session>/
// (db.recordSessionImageRefs).
//
// This module folds those manifests back onto the matching user messages as
// `image_refs`, which public/js/message-renderer.js already knows how to
// render. Without this the recorded manifests were write-only and thumbnails
// never came back on reload.
//
// Join key: TIMESTAMP, not label. Manifest labels are per-submission (`[Image
// #1]`, `[Image #2]`) while the surviving prompt text uses session-accumulated
// labels (`[Image #8]`), so the two never line up. But the manifest's
// submit-time and the JSONL user-entry time are the same event, observed <2s
// apart in practice — so we match each manifest to the nearest image-bearing
// user message in time (greedy, smallest-gap-first, each side consumed once).
//
// Pure (no fs/db) so the matching logic is unit-testable in isolation; db.js
// supplies the parsed manifests and server.js composes the two.

const { boundedMatch, boundedTest } = require('./regex-scan-bound');

// accept BOTH forms — the compact
// `[Image #N]` the desktop composer leaves behind and the path-carrying `[Image #N: "…"]` the
// phone composer writes (public/m/app.js mobileAttachmentReference). Before this widening the
// `\]`-right-after-the-digits form was the only match, so a phone prompt's manifest could
// never be joined back onto its own row — the probe returned null for the path form.
const IMAGE_TOKEN_RE = /\[Image #\d+(?:\s*:[^\]]*)?\]/gi;
const IMAGE_TOKEN_TEST_RE = /\[Image #\d+(?:\s*:[^\]]*)?\]/i;

// Manifests recorded much further from their prompt than this are treated as a
// non-match rather than risk attaching to an unrelated message. Real gaps are
// sub-second; the wide window only guards against clock skew / queued sends.
const DEFAULT_MATCH_TOLERANCE_MS = 5 * 60 * 1000;

function _basename(value) {
  return String(value || '').replace(/[?#].*$/, '').split(/[\\/]/).filter(Boolean).pop() || '';
}

// the URL must name its OWNER
// so a hub rendering a box-owned session can route it (the draft-preview pattern
// lib/media-draft-owner.js:39). With a session id it is `/api/sessions/<sid>/images/<name>`, a
// member of lib/remote-session-forward.js's forwarded set; without one (a direct unit call) it keeps
// the legacy host-relative `/api/images/file/<name>`.
function _servedImageUrl(filename, sessionId = '', ownerInstanceId = '') {
  const name = String(filename || '').trim();
  if (!name) return '';
  const sid = String(sessionId || '').trim();
  if (!sid) return '/api/images/file/' + encodeURIComponent(name);
  const served = '/api/sessions/' + encodeURIComponent(sid) + '/images/' + encodeURIComponent(name);
 // the EMITTING host is the session's owner
  // (it holds the manifests it just read), so it names itself — the same shape the message read's machine
  // param uses, and what lib/remote-session-forward.js's owner hint resolves. An empty id keeps today's
  // machine-blind URL, so a host with no identity yet is byte-identical to before this change.
  const owner = String(ownerInstanceId || '').trim();
  return owner ? served + '?machine=' + encodeURIComponent(owner) : served;
}

// The on-disk file is content-hashed and pointed to by the manifest's relative
// `target` (e.g. ../../images/<hash>.png); `filename` is only the original
// upload name and is NOT a real file. Serve by the target basename, falling
// back to `filename` for older manifests that predate the target field.
function _manifestLinkServedName(link) {
  return _basename(link && link.target) || _basename(link && link.filename);
}

function _manifestTimestampMs(manifest) {
  if (!manifest || typeof manifest !== 'object') return NaN;
  // Prefer `submitted_at` — the client's submit time, which is the event the
  // JSONL user-entry timestamp also records. `created_at` is only the manifest
  // file-write time (≈ submit in practice, but diverges for backfilled refs).
  const slug = String(manifest.submitted_at || manifest.submittedAt || '');
  const m = slug.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
  const created = manifest.created_at || manifest.createdAt;
  if (created) {
    const ms = new Date(created).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

// Normalize raw manifest JSON into the shape the matcher consumes: a parsed
// submit timestamp plus served image URLs. Manifests without a usable timestamp
// or any servable link are dropped. Returned sorted oldest-first.
//
// `opts.sessionId`: when given, every link's `url` is the session-scoped
// form the forwarded GET serves; omitted, it stays `/api/images/file/<name>`.
// raw manifest JSON into the shape the matcher consumes: a parsed
// submit timestamp plus served image URLs. Manifests without a usable timestamp
// or any servable link are dropped. Returned sorted oldest-first.
//
// `opts.sessionId`: when given, every link's `url` is the session-scoped
// form the forwarded GET serves; omitted, it stays `/api/images/file/<name>`.
// `opts.ownerInstanceId`: the EMITTING
// host's own minted instance id, stamped as `?machine=<id>` so the hub can still name the owner of a
// session that has left its live catalog. Omitted/empty emits today's machine-blind string.
function buildSessionImageRefs(rawManifests, opts = {}) {
  const sessionId = opts && opts.sessionId ? String(opts.sessionId) : '';
  const ownerInstanceId = opts && opts.ownerInstanceId ? String(opts.ownerInstanceId) : '';
  const out = [];
  for (const manifest of Array.isArray(rawManifests) ? rawManifests : []) {
    if (!manifest || typeof manifest !== 'object') continue;
    const submittedAtMs = _manifestTimestampMs(manifest);
    if (!Number.isFinite(submittedAtMs)) continue;
    const links = [];
    for (const link of Array.isArray(manifest.links) ? manifest.links : []) {
      if (!link || typeof link !== 'object') continue;
      const servedName = _manifestLinkServedName(link);
      const url = _servedImageUrl(servedName, sessionId, ownerInstanceId);
      if (!url) continue;
      links.push({
        label: String(link.label || '').trim(),
        filename: servedName,
        url,
        mediaType: link.mime_type || link.mediaType || '',
      });
    }
    if (!links.length) continue;
    out.push({ submittedAtMs, links });
  }
  out.sort((a, b) => a.submittedAtMs - b.submittedAtMs);
  return out;
}

function _messageTimestampMs(msg) {
  const raw = msg && (msg.timestamp || msg.created_at || msg.ts);
  if (!raw) return NaN;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function _messageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const direct = msg.text ?? msg.content ?? msg.message ?? '';
  if (typeof direct === 'string') return direct;
  if (Array.isArray(direct)) {
    return direct.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      if (typeof part.message === 'string') return part.message;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (direct && typeof direct === 'object') {
    if (typeof direct.text === 'string') return direct.text;
    if (typeof direct.content === 'string') return direct.content;
    if (typeof direct.message === 'string') return direct.message;
  }
  return '';
}

// Distinct `[Image #N]` tokens in the order they appear, used only to caption
// the thumbnails with labels that match the prompt text where possible.
//
// A match may carry the whole path (`[Image #N: "/…/x.png"]`); only the compact
// normalized label is ever returned, so `image_refs[].label` never leaks a host path and two
// spellings of the same image de-duplicate to one caption.
function _distinctImageTokens(text) {
  const tokens = [];
  const seen = new Set();
  // The read-pool OOM fix: this used to be an unbounded `.match(/…/g)` over the
  // FULL message text — a single giant (280MB+) message let ONE global match
  // flatten+scan the whole string and blow the read-pool worker's heap cap (see
  // lib/regex-scan-bound.js). `[Image #N]` tokens only ever appear near the
  // labels-list front of a real prompt, so a bounded scan is a no-op for every
  // realistic message; on a giant one it safely under-labels (the caller already
  // falls back to a default `[Image #N]` label per index when a token is missing).
  for (const tok of boundedMatch(text, IMAGE_TOKEN_RE) || []) {
    // '[Image #1: "/x.png"]' -> '[Image #1]' (no regex: the token is already bounded)
    const label = '[' + String(tok).slice(1, -1).split(':')[0].trim() + ']';
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(label);
  }
  return tokens;
}

// Re-attach `image_refs` to the user messages each manifest belongs to.
//
// `messages` must be chronological. Matching is greedy smallest-gap-first over
// (manifest, image-token-bearing user message) pairs within `toleranceMs`, with
// each manifest and each message consumed at most once. Returns a new array;
// only enriched messages are shallow-copied (cached objects stay untouched).
function attachSessionImageRefs(messages, manifests, opts = {}) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const refs = Array.isArray(manifests) ? manifests : [];
  if (!refs.length) return messages;
  const toleranceMs = Number.isFinite(opts.toleranceMs) ? opts.toleranceMs : DEFAULT_MATCH_TOLERANCE_MS;

  // Candidate messages: user prompts that reference an image and carry a time.
  const candidates = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user') continue;
    const text = _messageText(msg);
    // Bounded for the same reason as _distinctImageTokens below — any regex op
    // (even this cheap non-global `.test()`) must flatten the FULL string first.
    if (!boundedTest(text, IMAGE_TOKEN_TEST_RE)) continue;
    const ms = _messageTimestampMs(msg);
    if (!Number.isFinite(ms)) continue;
    candidates.push({ index: i, ms, text });
  }
  if (!candidates.length) return messages;

  const pairs = [];
  for (let m = 0; m < refs.length; m++) {
    const manifest = refs[m];
    for (const cand of candidates) {
      const gap = Math.abs(cand.ms - manifest.submittedAtMs);
      if (gap <= toleranceMs) pairs.push({ gap, manifest: m, message: cand.index });
    }
  }
  if (!pairs.length) return messages;
  pairs.sort((a, b) => a.gap - b.gap);

  const usedManifest = new Set();
  const assignment = new Map(); // message index -> manifest
  for (const pair of pairs) {
    if (usedManifest.has(pair.manifest) || assignment.has(pair.message)) continue;
    usedManifest.add(pair.manifest);
    assignment.set(pair.message, refs[pair.manifest]);
  }
  if (!assignment.size) return messages;

  return messages.map((msg, i) => {
    const manifest = assignment.get(i);
    if (!manifest) return msg;
    const tokens = _distinctImageTokens(_messageText(msg));
    const image_refs = manifest.links.map((link, idx) => ({
      kind: 'image',
      label: tokens[idx] || link.label || '[Image #' + (idx + 1) + ']',
      filename: link.filename,
      url: link.url,
      mediaType: link.mediaType || '',
    }));
    return { ...msg, image_refs };
  });
}

// Key-addressed variant of `attachSessionImageRefs` for the v4 conversation contract, whose
// prompts carry `{stableKey, text, createdAtMs}` and no `timestamp`. The shared matcher reads
// time only from `timestamp`/`created_at`/`ts`, so a candidate built with only `createdAtMs`
// matches NOTHING. This wrapper maps each row's
// absolute time to the ISO `timestamp` the matcher already understands, then keys the result by
// `stableKey` — leaving `attachSessionImageRefs`, its tolerance and `_messageTimestampMs`
// byte-identical for the v2/v3 callers.
//
// `promptRows` is the SESSION-GLOBAL candidate set (every visible image-token user_prompt row of
// the row source), not just the page's rows: the matcher is greedy over the candidates it is
// given, so a page-local set could hand a manifest to a wrong prompt when the true prompt sits on
// an adjacent page within the tolerance window.
//
// Returns a Map of `stableKey -> image_refs` holding ONLY the rows the matcher enriched; an empty
// Map for empty input or when no manifest lands inside the tolerance window.
function imageRefsByPromptKey(promptRows, manifests, opts = {}) {
  const out = new Map();
  if (!Array.isArray(promptRows) || !promptRows.length) return out;
  const candidates = [];
  for (const row of promptRows) {
    if (!row || typeof row !== 'object') continue;
    const createdAtMs = Number(row.createdAtMs);
    if (!Number.isFinite(createdAtMs)) continue;
    candidates.push({
      role: 'user', text: row.text, timestamp: new Date(createdAtMs).toISOString(), stableKey: row.stableKey,
    });
  }
  const enriched = attachSessionImageRefs(candidates, manifests, opts);
  for (const msg of enriched) {
    if (msg && Array.isArray(msg.image_refs) && msg.image_refs.length) out.set(msg.stableKey, msg.image_refs);
  }
  return out;
}

module.exports = {
  buildSessionImageRefs,
  attachSessionImageRefs,
  imageRefsByPromptKey,
  _servedImageUrl,
  _manifestTimestampMs,
  DEFAULT_MATCH_TOLERANCE_MS,
};
