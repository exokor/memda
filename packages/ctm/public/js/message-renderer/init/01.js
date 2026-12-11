// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0000 */
  /* @split-declaration s0000 */ S.MR = {};/* @split-end s0000 */
/* @split-statement s0001 */
  /* @split-declaration s0001 */ S.MessageContract = (typeof globalThis !== 'undefined' && globalThis.MemdaMessageContract)
    || (typeof S.__require === 'function' ? S.__require('./memda-message-contract') : null);/* @split-end s0001 */
/* @split-statement s0002 */
  S.MR.MEMDA_RUNTIME_PREFIX = S.MessageContract ? S.MessageContract.MEMDA_RUNTIME_PREFIX : '';/* @split-end s0002 */
/* @split-statement s0003 */
  // Overflow "Load full content" loader (Conv + Review share it) and the v4 `notice` card.
  /* @split-declaration s0003 */ S.TurnCards = (typeof globalThis !== 'undefined' && globalThis.CTMConversationTurnCards)
    || (typeof S.__require === 'function' ? S.__require('./conversation-turn-cards.js') : null);/* @split-end s0003 */
/* @split-statement s0004 */
  if (S.TurnCards) S.TurnCards.install(S.MR);/* @split-end s0004 */
/* @split-statement s0005 */
  /* @split-declaration s0005 */ S.TurnSteps = (typeof globalThis !== 'undefined' && globalThis.CTMTurnSteps)
    || (typeof S.__require === 'function' ? S.__require('./turn-step-model.js') : null);/* @split-end s0005 */
/* @split-statement s0006 */

  // Defense-in-depth: DOMPurify (3.2.x) KEEPS <style>/<head>/<link>/<base>/<meta>/<title>
  // by default — it only scrubs their attributes/CSS for XSS, never drops the tag itself.
  // Rendered message content (e.g. an assistant turn that echoes a whole HTML file such as
  // an image contact-sheet) can therefore smuggle a document-GLOBAL <style> whose unscoped
  // rules — e.g. `img{width:100%;height:260px}` or a `body{...}` reset — escape the message
  // and corrupt the app shell, ballooning the topbar nav icon and collapsing the layout.
  // A single global hook strips these document-level tags from EVERY sanitize() call.
  // (Per-call FORBID_TAGS can't cover us: several call sites pass their own config object,
  // which REPLACES DOMPurify defaults rather than merging — a hook applies unconditionally.)
  if (typeof DOMPurify !== 'undefined' && !DOMPurify.__mrDocTagGuard) {
    const FORBIDDEN_DOC_TAGS = new Set(['style', 'head', 'link', 'base', 'meta', 'title']);
    DOMPurify.addHook('uponSanitizeElement', function (node, data) {
      if (data && FORBIDDEN_DOC_TAGS.has(data.tagName) && node.parentNode) {
        node.parentNode.removeChild(node);
      }
    });
    DOMPurify.__mrDocTagGuard = true;
  }/* @split-end s0006 */
/* @split-statement s0008 */

  /* @split-declaration s0008 */ S._IMAGE_REF_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|heic|heif|bmp|tiff?)(?:[?#].*)?$/i;/* @split-end s0008 */
/* @split-statement s0009 */
  /* @split-declaration s0009 */ S._IMAGE_ATTACHMENT_SAFE_ATTRS = ['href', 'src', 'alt', 'title', 'target', 'rel', 'loading', 'aria-label'];/* @split-end s0009 */
/* @split-statement s0010 */
  /* @split-declaration s0010 */ S._SAFE_INLINE_IMAGE_DATA_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i;/* @split-end s0010 */
/* @split-statement s0022 */

  S.MR.extractImageAttachments = function (messageOrText) {
    const message = messageOrText && typeof messageOrText === 'object' ? messageOrText : { text: messageOrText };
    const text = P.browserPart1._messagePlainText(message);
    const out = [];
    const seen = new Set();

    const structuredSources = [
      message.attachments,
      message.images,
      message.imageRefs,
      message.image_refs,
      message.data && message.data.attachments,
      message.data && message.data.images,
      message.data && message.data.imageRefs,
      message.data && message.data.image_refs,
    ];
    for (const rawList of structuredSources) {
      let list = rawList;
      if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch { list = []; }
      }
      if (!Array.isArray(list)) continue;
      for (let idx = 0; idx < list.length; idx += 1) {
        const item = list[idx];
        if (!P.browserPart1._attachmentLooksImage(item)) continue;
        P.browserPart1._addImageAttachment(out, seen, P.browserPart1._attachmentReferenceValue(item), item.label || item.token || '', 'structured');
      }
    }

    const contentBlocks = Array.isArray(message.contentBlocks)
      ? message.contentBlocks
      : (Array.isArray(message.data && message.data.contentBlocks) ? message.data.contentBlocks : []);
    for (let idx = 0; idx < contentBlocks.length; idx += 1) {
      const block = contentBlocks[idx] || {};
      if (!P.browserPart1._attachmentLooksImage(block) && !/image/i.test(String(block.type || ''))) continue;
      P.browserPart1._addImageAttachment(out, seen, P.browserPart1._attachmentReferenceValue(block), block.label || '', 'content-block');
    }

    text.replace(/\[(Image #\d+)\s*:\s*("((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\]]+))\]/gi, (_full, label, _wrapped, dq, sq, bare) => {
      P.browserPart1._addImageAttachment(out, seen, dq || sq || bare || '', '[' + label.replace(/^\[|\]$/g, '') + ']', 'text-token');
      return _full;
    });

    text.replace(/\[(Attached images?)\s*:\s*([^\]]+)\]/gi, (_full, label, body) => {
      const refs = P.browserPart1._splitImageReferenceList(body);
      for (const ref of refs) P.browserPart1._addImageAttachment(out, seen, ref, '', label.toLowerCase());
      return _full;
    });

    return out;
  };/* @split-end s0022 */
/* @split-statement s0023 */

  S.MR.stripImageAttachmentMetadata = function (text) {
    let out = String(text || '');
    out = out.replace(/\[(Image #\d+)\s*:\s*("((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\]]+))\]/gi, (_full, label) => '[' + label.replace(/^\[|\]$/g, '') + ']');
    out = out.replace(/[ \t]*\[(Attached images?)\s*:\s*[^\]]+\][ \t]*/gi, ' ');
    out = out.replace(/[ \t]*\[Image:\s*source:\s*(?:"[^"]+"|'[^']+'|[^\]]+)\][ \t]*/gi, ' ');
    out = out.replace(/[ \t]*\[Image:\s*original\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?,\s*displayed at\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?\.\s*Multiply coordinates by\s+[0-9.]+\s+to map to original image\.?\][ \t]*/gi, ' ');
    return out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+(\r?\n)/g, '$1').replace(/(\r?\n)[ \t]+/g, '$1').trim();
  };/* @split-end s0023 */
/* @split-statement s0024 */

  S.MR.renderImageAttachmentsHtml = function (messageOrAttachments) {
    const attachments = Array.isArray(messageOrAttachments)
      ? messageOrAttachments
      : S.MR.extractImageAttachments(messageOrAttachments);
    if (!attachments.length) return '';
    return '<div class="msg-attachment-strip" aria-label="Image attachments">'
      + attachments.map((att, idx) => {
        const label = att.label || '[Image #' + (idx + 1) + ']';
        const name = att.filename || label;
        return '<a class="msg-image-attachment" href="' + escHtml(att.href || att.src) + '" target="_blank" rel="noopener noreferrer" title="' + escHtml(name) + '">'
          + '<img src="' + escHtml(att.src) + '" alt="' + escHtml(label + (name && name !== label ? ' ' + name : '')) + '" loading="lazy">'
          + '<span>' + escHtml(label) + '</span>'
          + '<span class="msg-image-attachment-status" aria-live="polite"></span>'
          + '</a>';
      }).join('')
      + '</div>';
  };/* @split-end s0024 */
/* @split-statement s0025 */

  S.MR.probeImageAttachment = async function (card, fetchImpl) {
    if (!card || typeof card.querySelector !== 'function') return 'invalid';
    const image = card.querySelector('img');
    if (!image || !image.src) return 'invalid';
    const request = typeof fetchImpl === 'function'
      ? fetchImpl
      : (typeof fetch === 'function' ? fetch : null);
    if (!request) return 'unavailable';
    let response;
    try {
      response = await request(image.src, { method: 'HEAD', cache: 'no-store' });
    } catch {
      return 'unavailable';
    }
    const marker = response && response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('x-ctm-image') || '').toLowerCase()
      : '';
    const status = card.querySelector('.msg-image-attachment-status');
    if (marker === 'placeholder') {
      card.classList.add('restoring');
      card.setAttribute('aria-busy', 'true');
      if (status) status.textContent = 'Restoring image…';
      return 'placeholder';
    }
    if (!response || response.ok === false) { if (status) status.textContent = 'Image unavailable'; return 'unavailable'; }
    const wasRestoring = !!(card.classList && typeof card.classList.contains === 'function'
      ? card.classList.contains('restoring')
      : card.classes && card.classes.has && card.classes.has('restoring'));
    card.classList.remove('restoring');
    card.removeAttribute('aria-busy');
    if (status) status.textContent = '';
    if (wasRestoring) {
      const cleaned = String(image.src).replace(/([?&])ctm_image_retry=\d+(&?)/, '$1')
        .replace(/[?&]$/, '');
      image.src = cleaned + (cleaned.includes('?') ? '&' : '?') + 'ctm_image_retry=' + Date.now();
    }
    return 'available';
  };/* @split-end s0025 */
/* @split-statement s0026 */

  S.MR.probeImageAttachments = function (root, fetchImpl) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return Promise.resolve([]);
    return Promise.all(Array.from(scope.querySelectorAll('.msg-image-attachment'))
      .map(card => S.MR.probeImageAttachment(card, fetchImpl)));
  };/* @split-end s0026 */
/* @split-statement s0027 */

  S.MR.retryRestoringImageAttachments = function (root, fetchImpl) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return Promise.resolve([]);
    return Promise.all(Array.from(scope.querySelectorAll('.msg-image-attachment.restoring'))
      .map(card => S.MR.probeImageAttachment(card, fetchImpl)));
  };/* @split-end s0027 */
/* @split-statement s0029 */

  /* @split-declaration s0029 */ S._userPromptMarkdown = (t) => (typeof PastedContent !== 'undefined' && PastedContent ? PastedContent.toMarkdown(String(t || '')) : String(t || ''));/* @split-end s0029 */
/* @split-statement s0056 */

  // ------------------------------------------------------------------
  // Markdown + tool-badge formatting (was index.html formatMsgText).
  // ------------------------------------------------------------------
  S.MR.formatMsgText = function (text) {
    text = P.browserPart1._normalizeMarkdownImageSources(text);
    // Stash tool badges with unique placeholders before markdown parsing
    const badges = [];
    text = text.replace(/\[Tool: ([^\]]+)\]/g, (_, name) => {
      badges.push(name);
      return `%%TOOLBADGE_${badges.length - 1}%%`;
    });
    // Use marked for full markdown rendering
    if (typeof marked !== 'undefined') {
      let html = marked.parse(text, { breaks: true, gfm: true });
      if (typeof DOMPurify !== 'undefined') html = DOMPurify.sanitize(html);
      // Restore tool badges
      return P.browserPart1._cleanupMarkdownHtml(P.browserPart1._restoreToolBadges(html, badges));
    }
    return P.browserPart1._formatFallbackMarkdown(text, badges);
  };/* @split-end s0056 */
/* @split-statement s0057 */

  // ------------------------------------------------------------------
  // Slash-command + skill-body PRESENTATION parsing. Claude Code emits these
  // as synthetic user messages in the JSONL — they aren't things the human
  // actually typed/pasted, so showing them as raw "You said …" is misleading
  // (and floods the transcript with multi-KB skill bodies). We pull the
  // structure out of the text and render purpose-built rows instead.
  //
  // This is presentation over an already-known field (provenance
  // decided once, at ingest, by packages/shared/conversation-provenance.js — see its
  // ENVELOPES table for the canonical marker list) — NOT classification. The
  // regex literals below use the marker text PLAIN:
  // splitting them with a character class to dodge
  // conversation-provenance-lint's literal-substring scan was ruled lint
  // evasion — reverted. conversation-provenance-lint instead carries a
  // NAMED, function-scoped allowance for public/js/message-renderer.js:
  // markers inside parseCommandInvocation/parseSkillBody/parseLocalCommand/
  // MR.contextNoteLabel are allowed (a kind-less live-event
  // fallback + presentation of an already-known field); anywhere else in
  // public/js still fails at ceiling 0.
  //
  // Each parser returns null when its pattern doesn't match, otherwise a
  // structured object the renderer can turn into a compact row.
  // ------------------------------------------------------------------
  /* @split-declaration s0057 */ S._MCP_RESULT_RE = /^\s*###\s+Result\b/im;/* @split-end s0057 */
/* @split-statement s0058 */
  /* @split-declaration s0058 */ S._MCP_RAN_CODE_RE = /^\s*###\s+Ran\s+(?:(?:Playwright|browser|JavaScript)\s+)?code\b/im;/* @split-end s0058 */
/* @split-statement s0059 */

  // Returns { kind: 'command', name, args } | null.
  // 'name' is the command without the leading slash; 'args' is the verbatim
  // user prompt (may be empty for slash commands like /clear or for
  // truncated envelopes where the args field wasn't captured).
  // conversation-provenance-lint: FUNCTION_SCOPED_ALLOWANCES covers this
  // function body — the marker regexes below are kept local to it rather than
  // module-level consts, so the lint's
  // brace-matched allowance actually contains them.
  S.MR.parseCommandInvocation = function (text) {
    if (!text) return null;
    // Full envelope (used by JSONL records): the command-message wrapper,
    // the command-name tag, and an optional command-args tag (/clear,
    // /compact, etc. ship no args).
    const _CMD_FULL_RE = /<command-message>([\s\S]*?)<\/command-message>\s*<command-name>([\s\S]*?)<\/command-name>(?:\s*<command-args>([\s\S]*?)<\/command-args>)?/;
    const full = text.match(_CMD_FULL_RE);
    if (full) {
      const fullName = (full[2] || '').trim();
      return { kind: 'command', name: fullName.replace(/^\//, ''), args: (full[3] || '').trim() };
    }
    // Truncated form, e.g. firstMessage stored as just the leading 100
    // chars. We still want a usable command badge in that case, even if
    // args aren't available. Falls back to the command-message body for
    // the name.
    const _CMD_SHORT_RE = /<command-message>([\s\S]*?)<\/command-message>/;
    const short = text.match(_CMD_SHORT_RE);
    if (short) {
      const name = (short[1] || '').trim().replace(/^\//, '');
      if (name) return { kind: 'command', name, args: '' };
    }
    return null;
  };/* @split-end s0059 */
/* @split-statement s0060 */

  // Returns { kind: 'skill-body', skillName, skillPath } | null. Skill bodies
  // appear as the next user message right after a /command invocation, with
  // the skill's top-of-file metadata as the leading text.
  S.MR.parseSkillBody = function (text) {
    if (!text) return null;
    const _SKILL_HEADER_RE = /^Base directory for this skill:\s*(\S+)/;
    const m = text.match(_SKILL_HEADER_RE);
    if (!m) return null;
    const skillPath = m[1];
    // Same last-segment rule as the skill_load label (see _skillNameFromPath
    // below): a trailing /SKILL.md reduces to the skill directory name.
    const skillName = P.browserPart1._skillNameFromPath(skillPath) || 'skill';
    return { kind: 'skill-body', skillName, skillPath };
  };/* @split-end s0060 */
/* @split-statement s0062 */

  // Returns { kind: 'local-cmd', stream, output } | null. Output may be empty
  // when only the truncated form matched (firstMessage trimmed mid-tag).
  S.MR.parseLocalCommand = function (text) {
    if (!text) return null;
    // Full form (closing tag present) preferred for clean output extraction.
    const _LOCAL_CMD_RE = /<local-command-(stdout|stderr|caveat)>([\s\S]*?)<\/local-command-\1>/;
    const m = text.match(_LOCAL_CMD_RE);
    if (m) return { kind: 'local-cmd', stream: m[1], output: (m[2] || '').trim() };
    // Truncated form — firstMessage gets sliced before the closing tag, so
    // we accept an open tag with some content and no close.
    const _LOCAL_CMD_OPEN_RE = /<local-command-(stdout|stderr|caveat)>([\s\S]*)/;
    const open = text.match(_LOCAL_CMD_OPEN_RE);
    if (open) return { kind: 'local-cmd', stream: open[1], output: (open[2] || '').replace(/<\/.*$/, '').trim() };
    return null;
  };/* @split-end s0062 */
/* @split-statement s0063 */

  // Returns { kind: 'tool-result', label, preview, output } | null.
  // Some MCP/browser tools feed their result back to Claude Code as a
  // role:user markdown block:
  //
  //   ### Result
  //   - Screenshot of viewport
  //   ### Ran Playwright code
  //   ```js ...
  //
  // That is tool output, not a human prompt. Require both the Result heading
  // and the "Ran ... code" heading to avoid misclassifying ordinary user
  // messages titled "Result".
  S.MR.parseToolResult = function (text) {
    const raw = String(text || '').trim();
    if (!raw || !S._MCP_RESULT_RE.test(raw) || !S._MCP_RAN_CODE_RE.test(raw)) return null;
    const resultPart = raw.split(S._MCP_RAN_CODE_RE)[0] || raw;
    const preview = resultPart
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !/^###\s+Result\b/i.test(line) && !/^```/.test(line))
      .map(line => line.replace(/^[-*]\s+/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'))
      .find(Boolean) || 'Tool result';
    return {
      kind: 'tool-result',
      label: 'Tool result',
      preview: P.browserPart2._previewFromText(preview, 90),
      output: raw,
    };
  };/* @split-end s0063 */
/* @split-statement s0064 */

  /* @split-declaration s0064 */ S._CODEX_WARNING_RULES = [
    {
      id: 'unstable-feature',
      label: 'unstable feature',
      pattern: /^\s*(?:⚠|△|▲)?\s*Under-development features enabled:/i,
    },
    {
      id: 'mcp-startup',
      label: 'MCP startup',
      pattern: /^\s*(?:⚠|△|▲)?\s*MCP client for\s+[`'"]?[^`'"]+[`'"]?\s+failed to start:/i,
    },
    {
      id: 'mcp-login',
      label: 'MCP login',
      pattern: /^\s*(?:⚠|△|▲)?\s*The\s+[\w.-]+\s+MCP server is not logged in\./i,
    },
    {
      id: 'invalid-skill-summary',
      label: 'invalid skills',
      pattern: /^\s*(?:⚠|△|▲)?\s*Skipped loading\s+\d+\s+skill\(s\)\s+due to invalid SKILL\.md files\./i,
    },
    {
      id: 'invalid-skill-detail',
      label: 'invalid skill file',
      pattern: /^\s*(?:⚠|△|▲)?\s*(?:\/|~\/|[A-Za-z]:[\\/]|[\w.-]+\/)[\s\S]*\/SKILL\.md:\s*(?:invalid description|missing YAML frontmatter)/i,
    },
  ];/* @split-end s0064 */
/* @split-statement s0066 */

  S.MR.isCodexOperationalWarning = function (text) {
    return !!P.browserPart1._codexWarningInfo(text);
  };/* @split-end s0066 */
/* @split-statement s0071 */

  // ------------------------------------------------------------------
  // Structured-capture metadata (parse-time capture of tool calls/results,
  // reasoning, patches, compaction — see lib/structured-capture.js).
  // ------------------------------------------------------------------

  // Normalized reader: messages carry `metadata`, conversation events carry
  // `data.metadata`. Returns the metadata object only when it is a structured
  // v1+ capture (has kind + version) — legacy rows return null and take the
  // text pipeline unchanged.
  S.MR.messageMeta = function (mOrEvt) {
    if (!mOrEvt || typeof mOrEvt !== 'object') return null;
    const candidates = [mOrEvt.metadata, mOrEvt.data && mOrEvt.data.metadata];
    for (const meta of candidates) {
      if (meta && typeof meta === 'object' && typeof meta.kind === 'string' && Number(meta.v) >= 1) return meta;
    }
    return null;
  };/* @split-end s0071 */

})(globalThis.__MessageRendererCore);
