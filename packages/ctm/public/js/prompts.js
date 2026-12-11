// ============================================================
// Prompt Editor Component - componentized from prompts.html
// Namespace: PE (Prompt Editor)
// ============================================================
const PE = (function() {

const TOKEN = getCookie('ctm_token') || '';
const API = (path) => `/api${path}${path.includes('?') ? '&' : '?'}token=${TOKEN}`;

const peState = {
  currentPromptId: null,
  currentFolderId: null,
  listView: 'all', // consolidated sidebar view: all | favorites | recent
  activeTag: null, // single active tag facet (primary org axis)
  editorMode: 'rich', // dual-mode editor: rich (WYSIWYG, default) | markdown
  mdSub: 'split', // markdown sub-mode: edit | preview | split
  newSessionProvider: 'claude',
  collapsedLifecycle: new Set(),
  expandedGroups: new Set(),
  currentDomain: null, // legacy domain filter (folded into tags)
  prompts: [],
  folders: [],
  editor: null,
  tags: [],
  starred: false,
  starredFilter: false,
  saveTimeout: null,
  saveRetryTimer: null,
  saveRevision: 0,
  savedRevision: 0,
  saveInFlight: false,
  saveOperation: null,
  currentView: 'editor',
  versionPanelOpen: false,
  annotations: [],
  annotationTool: 'arrow',
  annotationImageId: null,
  activeSessions: [],
  pendingPromptSend: null,
  domainStats: {},
  slashPickerActive: false,
  slashPickerIndex: 0,
  slashPickerSkills: [],
  domainNavExpanded: false, // collapsed by default for compact sidebar
};
const _pePreferences = window.PEPrivatePreferences.createPePrivatePreferences({
  state: peState, getAccess: () => window.CTMRootPrivateAccess, document,
  applyEditorMode, scheduleAutoSave, flushMdRender: _flushMdRender, richEditorHtml: _richEditorHtml,
  htmlToMarkdown, markdownToHtml, getMdRenderedText: () => _mdRenderedText,
  promptRequest, renderPromptList, showPromptActionError, renderDomainNav, renderFolderTree,
  onPreferenceError: (error, operation) => console.warn(`[PE] private preference ${operation} failed`, error),
});
function ensurePePreferenceOwner() { return _pePreferences.ensureOwner(); }
function writePePreference(owner, name, value) { return _pePreferences.writePreference(owner, name, value); }
const _peContentLifetime = window.PEPrivateContentLifetime.create({
  window, getAccess: () => window.CTMRootPrivateAccess,
  getPreferenceOwner: ensurePePreferenceOwner, state: peState, document, api: API,
  reliability: window.CTMNetReliability, fetchFn: (input, init) => window.fetch(input, init),
  renderFolderTree, renderPromptList, invalidateSearchCache: _invalidateSearchCache,
  applySettingsZoom: (value, targets) => {
    currentZoom = value;
    applyZoom({ persist: false, editorElement: targets.editor, zoomSelect: targets.zoom });
  },
  applySettingsFont: (value, targets) =>
    setEditorFont(value, { persist: false, editorElement: targets.editor, fontSelect: targets.font }),
  formatTimeAgo: value => _timeAgo(new Date(value)), escapeHtml: value => escHtml(value),
  loadPrompts: bootstrapContext => loadPrompts(bootstrapContext),
  reportCleanupFailure: phase => console.warn(`[PE] content cleanup ${phase}`),
  editorActions: {
    shouldPreserveActivePromptEditor: id => shouldPreserveActivePromptEditor(id),
    flushMarkdown: () => _flushMdRender(),
    cleanPastedHtml: html => cleanPastedHtml(html),
    sanitizeEditorHtml: html => typeof DOMPurify !== 'undefined' ? DOMPurify.sanitize(html) : html,
    showPromptActionError: (action, error) => showPromptActionError(action, error),
    showView: view => showView(view),
    htmlToMarkdown: html => htmlToMarkdown(html),
    applyEditorMode: () => applyEditorMode(),
    richVarChipsDecorate: () => _richVarChipsDecorate(),
    renderTags: () => renderTags(),
    updateWordCount: () => updateWordCount(),
    updateStatusBar: () => updateStatusBar(),
    updateUsageBadge: () => updateUsageBadge(),
    renderPromptList: () => renderPromptList(),
    renderChildrenPanel: id => renderChildrenPanel(id),
    filterVisibleItems: query => _filterVisibleItems(query),
    deepSearchDebounced: query => _deepSearchDebounced(query),
    setupImageHandlers: image => setupImageHandlers(image),
    cursorNavigationActive: () => _cursorNavActive,
    recordCursorPosition: () => recordCursorPosition(),
    updateHash: () => peState.onHashUpdate(),
    refreshSidekick: () => refreshSidekick(),
    getMarkdownRenderedText: () => _mdRenderedText,
    renderMarkdownSnapshot: markdown => _renderMdSnapshot(markdown),
    readRichEditorHtml: () => _richEditorHtml(),
    savedTime: () => new Date().toLocaleTimeString(),
  },
});
let _openPromptSeq = 0;

function promptRequest(path, options) {
  return reliableJsonFetch(API(path), options);
}

function promptFailureDetail(error) {
  return error?.serverMessage || error?.message || 'Request failed';
}

function showPromptActionError(action, error) {
  toast(`${action}: ${promptFailureDetail(error)}`, { type: 'error', key: 'prompts-action-failed:' + action });
}

// ============================================================
// Cursor Position History (IDE-style back/forward navigation)
// ============================================================
const _cursorHistory = [];
let _cursorHistoryIdx = -1;
let _cursorNavActive = false; // true while navigating to avoid recording
let _cursorRecordTimer = null;
const CURSOR_HISTORY_MAX = 50;
const CURSOR_RECORD_DELAY = 600; // ms - debounce so rapid cursor moves don't spam

function getCursorOffset() {
  const sel = window.getSelection();
  const editor = document.getElementById('pe-editor');
  if (!sel.rangeCount || !editor) return 0;
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.setEnd(sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset);
  return range.toString().length;
}

function setCursorOffset(offset) {
  const editor = document.getElementById('pe-editor');
  if (!editor) return;
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, null);
  let charCount = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const len = node.textContent.length;
    if (charCount + len >= offset) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.setStart(node, Math.min(offset - charCount, len));
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    charCount += len;
  }
}

function recordCursorPosition() {
  if (_cursorNavActive || !peState.currentPromptId) return;
  clearTimeout(_cursorRecordTimer);
  _cursorRecordTimer = setTimeout(() => {
    const offset = getCursorOffset();
    const entry = { promptId: peState.currentPromptId, offset };
    // Skip if same as current position
    const cur = _cursorHistory[_cursorHistoryIdx];
    if (cur && cur.promptId === entry.promptId && Math.abs(cur.offset - entry.offset) < 10) return;
    // If we navigated back and then edited/moved, discard forward history
    if (_cursorHistoryIdx < _cursorHistory.length - 1) {
      _cursorHistory.splice(_cursorHistoryIdx + 1);
    }
    _cursorHistory.push(entry);
    if (_cursorHistory.length > CURSOR_HISTORY_MAX) _cursorHistory.shift();
    _cursorHistoryIdx = _cursorHistory.length - 1;
    updateNavButtons();
  }, CURSOR_RECORD_DELAY);
}

async function navigateCursor(direction) {
  const newIdx = _cursorHistoryIdx + direction;
  if (newIdx < 0 || newIdx >= _cursorHistory.length) return;
  _cursorNavActive = true;
  clearTimeout(_cursorRecordTimer); // cancel any pending record
  _cursorHistoryIdx = newIdx;
  const entry = _cursorHistory[_cursorHistoryIdx];
  if (entry.promptId !== peState.currentPromptId) {
    await openPrompt(entry.promptId);
  }
  setCursorOffset(entry.offset);
  updateNavButtons();
  // Keep nav flag a bit longer to ignore any focus/blur side effects
  setTimeout(() => { _cursorNavActive = false; }, 300);
}

function updateNavButtons() {
  const backBtn = document.getElementById('pe-nav-back');
  const fwdBtn = document.getElementById('pe-nav-fwd');
  if (backBtn) backBtn.disabled = _cursorHistoryIdx <= 0;
  if (fwdBtn) fwdBtn.disabled = _cursorHistoryIdx >= _cursorHistory.length - 1;
}

// ============================================================
// Editor Setup
// ============================================================
function cleanPastedHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, meta, script, link, title, google-sheets-html-origin').forEach(el => el.remove());
  doc.querySelectorAll('span[id^="docs-internal-guid"]').forEach(el => el.replaceWith(...el.childNodes));

  const ALLOWED = new Set([
    'p', 'br', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del',
    'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
    'a', 'img', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'sub', 'sup',
  ]);
  const ALLOWED_ATTRS = {
    'a': ['href'], 'img': ['src', 'alt', 'width', 'height'],
    'td': ['colspan', 'rowspan'], 'th': ['colspan', 'rowspan'],
  };

  function cleanNode(node) {
    if (node.nodeType === 3) return;
    if (node.nodeType !== 1) { node.remove(); return; }
    const tag = node.tagName.toLowerCase();
    if (tag === 'span') {
      const style = node.getAttribute('style') || '';
      let wrapper = null;
      if (/font-weight:\s*(bold|[7-9]\d\d)/.test(style)) wrapper = doc.createElement('strong');
      if (/font-style:\s*italic/.test(style)) {
        const em = doc.createElement('em');
        if (wrapper) { wrapper.appendChild(em); em.append(...node.childNodes); }
        else { wrapper = em; em.append(...node.childNodes); }
      }
      if (/text-decoration[^:]*:\s*[^;]*line-through/.test(style)) {
        const s = doc.createElement('s');
        if (wrapper) { const deepest = wrapper.querySelector('em') || wrapper; deepest.appendChild(s); s.append(...node.childNodes); }
        else { wrapper = s; s.append(...node.childNodes); }
      }
      if (wrapper) {
        if (!wrapper.querySelector('em') && !wrapper.querySelector('s')) wrapper.append(...node.childNodes);
        node.replaceWith(wrapper);
        Array.from(wrapper.querySelectorAll('*')).forEach(cleanNode);
        return;
      }
      node.replaceWith(...node.childNodes);
      return;
    }
    if (!ALLOWED.has(tag)) { node.replaceWith(...node.childNodes); return; }
    const allowedAttrs = ALLOWED_ATTRS[tag] || [];
    for (const attr of Array.from(node.attributes)) {
      if (!allowedAttrs.includes(attr.name)) node.removeAttribute(attr.name);
    }
    Array.from(node.childNodes).forEach(cleanNode);
  }

  Array.from(doc.body.childNodes).forEach(cleanNode);
  let result = doc.body.innerHTML;
  result = result.replace(/<p[^>]*>\s*<b>\s*<br\s*\/?>\s*<\/b>\s*<\/p>/gi, '<p></p>');
  result = result.replace(/<p[^>]*>\s*<(?:b|strong|em|i|span)>\s*<br\s*\/?>\s*<\/(?:b|strong|em|i|span)>\s*<\/p>/gi, '<p></p>');
  result = result.replace(/<p>\s*<br\s*\/?>\s*<\/p>/gi, '<p></p>');
  result = result.replace(/(<p>\s*<\/p>\s*){3,}/gi, '<p></p>');
  return result;
}

function initEditor() {
  const qsPaste = document.getElementById('qs-paste-chord'); // The quick-start paste chord
  if (qsPaste) qsPaste.textContent = CtmClientPlatform.chordLabel('Mod+V') + ' in editor'; const editorDiv = document.getElementById('pe-editor');
  if (!editorDiv) return;
  editorDiv.contentEditable = true;
  editorDiv.setAttribute('data-placeholder', 'Start writing your prompt...');
  editorDiv.classList.add('ProseMirror');
  editorDiv.style.minHeight = '300px';
  editorDiv.style.outline = 'none';

  editorDiv.addEventListener('input', () => {
    if (_ghostRendering || _ghostAccepting) return; // Prevent re-entrant ghost text loop
    // Take the one layout-forcing rich-text snapshot before chrome writes, then
    // reuse it for all counters. Selection inspection also stays before writes.
    const text = editorDiv.innerText || '';
    const slashActive = checkSlashTriggerAtCursor(editorDiv);
    if (!slashActive) triggerInlineAc();
    scheduleAutoSave();
    updateWordCount(text);
    updateQualityDot();
    if (!text.trim()) editorDiv.classList.add('is-editor-empty');
    else editorDiv.classList.remove('is-editor-empty');
  });

  // Markdown source editor (dual-mode): live highlight + preview + sync.
  const mdInput = document.getElementById('pe-md-input');
  if (mdInput) {
    mdInput.addEventListener('input', onMdInput);
    mdInput.addEventListener('scroll', () => {
      const pre = document.getElementById('pe-md-pre');
      if (pre) { pre.scrollTop = mdInput.scrollTop; pre.scrollLeft = mdInput.scrollLeft; }
    });
    // Tab inserts two spaces instead of leaving the textarea.
    mdInput.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const s = mdInput.selectionStart, en = mdInput.selectionEnd;
        mdInput.value = mdInput.value.slice(0, s) + '  ' + mdInput.value.slice(en);
        mdInput.selectionStart = mdInput.selectionEnd = s + 2;
        onMdInput();
      }
    });
  }

  editorDiv.addEventListener('blur', () => {
    // Delay to allow mousedown on picker items to fire before hiding
    setTimeout(() => {
      if (document.activeElement !== editorDiv) hideSlashPickerForElement(editorDiv);
    }, 200);
  });

  // Inline {{var}} chips (#19): raw text while editing, pretty chips when idle.
  editorDiv.addEventListener('focus', _richVarChipsStrip);
  editorDiv.addEventListener('blur', _richVarChipsDecorate);

  editorDiv.addEventListener('keydown', (e) => {
    if (_slashPickerVisible && onSlashPickerKeydown(e)) return;
    if (handleInlineAcKeydown(e)) return;
    // Tab / Shift+Tab: indent/outdent list items (like Google Docs)
    if (e.key === 'Tab') {
      const sel = window.getSelection();
      const li = sel?.anchorNode?.closest ? sel.anchorNode.closest('li') : sel?.anchorNode?.parentElement?.closest('li');
      if (li) {
        e.preventDefault();
        if (e.shiftKey) {
          document.execCommand('outdent');
        } else {
          document.execCommand('indent');
        }
        scheduleAutoSave();
        return;
      }
    }
    // Cursor history: Ctrl+[ / Ctrl+] (like VS Code), or Alt+ArrowLeft/Right (like browser)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '[') { e.preventDefault(); navigateCursor(-1); return; }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === ']') { e.preventDefault(); navigateCursor(1); return; }
    if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowLeft') { e.preventDefault(); navigateCursor(-1); return; }
    if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowRight') { e.preventDefault(); navigateCursor(1); return; }
  });

  editorDiv.addEventListener('click', () => { hideInlineAc(); recordCursorPosition(); });
  editorDiv.addEventListener('mousedown', () => { hideInlineAc(); });
  editorDiv.addEventListener('keyup', (e) => {
    // Record after cursor-moving keys
    if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown'].includes(e.key) || e.key === 'Enter') {
      recordCursorPosition();
    }
  });

  editorDiv.addEventListener('blur', () => {
    setTimeout(() => hideGhostText(), 150);
  });

  // Selection bubble: surface formatting on a text selection, hide otherwise.
  editorDiv.addEventListener('mouseup', updateBubbleFromSelection);
  editorDiv.addEventListener('keyup', updateBubbleFromSelection);
  editorDiv.addEventListener('blur', () => {
    // Bubble buttons use mousedown+preventDefault, so a real blur means focus
    // genuinely left the editor — hide the bubble (delay lets clicks register).
    setTimeout(() => {
      const bubble = document.getElementById('pe-bubble-toolbar');
      if (bubble && bubble.contains(document.activeElement)) return;
      hideBubbleToolbar();
    }, 150);
  });
  document.addEventListener('selectionchange', () => {
    if (peState.editorMode !== 'markdown') updateBubbleFromSelection();
  });

  // Dismiss ghost text when selection changes (e.g. Cmd+A, Shift+arrows)
  document.addEventListener('selectionchange', () => {
    if (_ghostAccepting) return;
    const ghost = document.getElementById('pe-ghost-text');
    if (ghost) {
      // Dismiss if cursor moved away from ghost position
      const sel = window.getSelection();
      if (sel.rangeCount && !sel.getRangeAt(0).collapsed) hideGhostText();
    }
  });

  // Copy handler: embed images as base64 data URLs so they paste correctly into any app.
  // Uses async fetch to convert image src to data URLs, then writes to clipboard via Clipboard API.
  // SECURITY NOTE: The container only holds cloned content from the editor (user's own content).
  editorDiv.addEventListener('copy', (e) => {
    const selection = window.getSelection();
    if (!selection.rangeCount) return;

    const range = selection.getRangeAt(0);
    const fragment = range.cloneContents();
    const imgs = fragment.querySelectorAll('img');
    if (imgs.length === 0) return; // no images, let browser handle normally

    e.preventDefault();

    // Clone into a container (this is the user's own editor content, not untrusted input)
    const container = document.createElement('div');
    container.appendChild(fragment);

    // Convert images to base64 data URLs for portable pasting
    const imgElements = Array.from(container.querySelectorAll('img'));
    const convertPromises = imgElements.map(async (img) => {
      const src = img.getAttribute('src');
      if (!src || src.startsWith('data:')) return;
      try {
        const url = src.startsWith('http') ? src : window.location.origin + (src.startsWith('/') ? '' : '/') + src;
        const resp = await fetch(url);
        const blob = await resp.blob();
        const dataUrl = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.readAsDataURL(blob);
        });
        img.setAttribute('src', dataUrl);
      } catch {
        // Fallback: make URL absolute at minimum
        if (!src.startsWith('http')) {
          img.setAttribute('src', window.location.origin + (src.startsWith('/') ? '' : '/') + src);
        }
      }
    });

    // After all images converted, write to clipboard
    Promise.all(convertPromises).then(async () => {
      // Serialize the DOM tree (safe: it's from the user's own editor content)
      const serializer = new XMLSerializer();
      const htmlStr = Array.from(container.childNodes).map(n =>
        n.nodeType === Node.ELEMENT_NODE ? serializer.serializeToString(n) :
        n.nodeType === Node.TEXT_NODE ? n.textContent : ''
      ).join('');
      const textStr = container.textContent || '';

      try {
        const htmlBlob = new Blob([htmlStr], { type: 'text/html' });
        const textBlob = new Blob([textStr], { type: 'text/plain' });
        await navigator.clipboard.write([
          new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': textBlob })
        ]);
      } catch {
        // Fallback: at least copy text (one clipboard writer; never throws).
        await CtmClientPlatform.copyText(textStr);
      }
    });
  });

  editorDiv.addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        await uploadAndInsertImage(item.getAsFile(), `paste-${Date.now()}.png`);
        return;
      }
    }
    const html = e.clipboardData.getData('text/html');
    if (html) {
      e.preventDefault();
      document.execCommand('insertHTML', false, cleanPastedHtml(html));
      scheduleAutoSave();
    }
  });

  editorDiv.addEventListener('drop', async (e) => {
    const files = e.dataTransfer?.files;
    if (!files) return;
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        e.preventDefault();
        await uploadAndInsertImage(file, file.name);
        return;
      }
    }
  });

  peState.editor = editorDiv;
}

function execCmd(cmd, value) {
  const editorDiv = document.getElementById('pe-editor');
  editorDiv.focus();
  if (cmd === 'undo') { document.execCommand('undo'); return; }
  if (cmd === 'redo') { document.execCommand('redo'); return; }
  switch (cmd) {
    case 'toggleBold': document.execCommand('bold'); break;
    case 'toggleItalic': document.execCommand('italic'); break;
    case 'toggleStrike': document.execCommand('strikeThrough'); break;
    case 'toggleCode':
      const sel = window.getSelection();
      if (sel.rangeCount) {
        const range = sel.getRangeAt(0);
        const code = document.createElement('code');
        code.textContent = range.toString();
        range.deleteContents();
        range.insertNode(code);
      }
      break;
    case 'toggleHeading': document.execCommand('formatBlock', false, `h${value.level}`); break;
    case 'toggleBulletList': document.execCommand('insertUnorderedList'); break;
    case 'toggleOrderedList': document.execCommand('insertOrderedList'); break;
    case 'indent': document.execCommand('indent'); break;
    case 'outdent': document.execCommand('outdent'); break;
    case 'toggleBlockquote': document.execCommand('formatBlock', false, 'blockquote'); break;
    case 'toggleCodeBlock': document.execCommand('formatBlock', false, 'pre'); break;
    case 'setHorizontalRule': document.execCommand('insertHorizontalRule'); break;
  }
  scheduleAutoSave();
}

// --- Image selection (single click = select, double click = edit) ---
function selectEditorImage(img) {
  document.querySelectorAll('#pe-editor img.img-selected').forEach(el => el.classList.remove('img-selected'));
  img.classList.add('img-selected');
}

function deselectAllImages() {
  document.querySelectorAll('#pe-editor img.img-selected').forEach(el => el.classList.remove('img-selected'));
}

function setupImageHandlers(img) {
  img.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    selectEditorImage(img);
  });
  img.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const imageId = parseInt(img.dataset.imageId);
    if (imageId) openAnnotationEditor(imageId, img.src);
  });
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('#pe-editor img') && !e.target.closest('.annotation-overlay')) {
    deselectAllImages();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target.closest('#pe-editor') && (e.key === 'Backspace' || e.key === 'Delete')) {
    const selected = document.querySelector('#pe-editor img.img-selected');
    if (selected) {
      e.preventDefault();
      selected.remove();
      scheduleAutoSave();
    }
  }
});

async function uploadAndInsertImage(blob, filename) {
  const promptId = peState.currentPromptId || 0;
  try {
    const normalized = window.CTMImage && typeof window.CTMImage.normalizeForProvider === 'function'
      ? await window.CTMImage.normalizeForProvider(blob, { filename })
      : { blob, filename, mimeType: blob.type || 'image/png' };
    const uploadFilename = normalized.filename || filename;
    const data = await window.CTMUploader.upload({
      url: API(`/images/upload?prompt_id=${promptId}&filename=${encodeURIComponent(uploadFilename)}`),
      method: 'POST', headers: { 'Content-Type': normalized.mimeType || blob.type || 'image/png' }, body: normalized.blob || blob,
    });
    if (data.filename) {
      const img = document.createElement('img');
      img.src = API(`/images/file/${data.filename}`);
      img.dataset.imageId = data.id;
      if (data.path) img.dataset.filePath = data.path;
      setupImageHandlers(img);
      const sel = window.getSelection();
      if (sel.rangeCount) {
        const range = sel.getRangeAt(0);
        range.insertNode(img);
        range.collapse(false);
      } else {
        document.getElementById('pe-editor').appendChild(img);
      }
      scheduleAutoSave();
    }
  } catch (e) { console.error('Upload failed:', e); }
}

function insertImage() {
  const input = document.createElement('input');
  input.type = 'file'; input.accept = 'image/*';
  input.onchange = async () => { if (input.files[0]) await uploadAndInsertImage(input.files[0], input.files[0].name); };
  input.click();
}

async function takeScreenshot() {
  try {
    const res = await fetch(API('/screenshot'), { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.reason === 'screen_recording_permission') {
        const prompted = !!data.prompted;
        toast(
          data.details || data.hint || data.error || 'Enable Coding Task Manager in System Settings > Privacy & Security > Screen & System Audio Recording, then restart CTM.',
          { type: 'error', title: prompted ? 'Approve Screen Recording' : 'Screen Recording required', duration: 14000, key: 'prompts-screenshot-permission' },
        );
      } else if (!(data.error && data.error.includes('cancelled'))) {
        toast('Screenshot failed: ' + (data.error || res.statusText || 'unknown error'), { type: 'error', key: 'prompts-screenshot-failed' });
      }
      return;
    }
    if (data.filename) {
      const img = document.createElement('img');
      img.src = API(`/images/file/${data.filename}`);
      img.dataset.imageId = data.id;
      if (data.path) img.dataset.filePath = data.path;
      setupImageHandlers(img);
      document.getElementById('pe-editor').appendChild(img);
      scheduleAutoSave();
    }
  } catch (e) { toast('Screenshot failed: ' + e.message, { type: 'error', key: 'prompts-screenshot-failed' }); }
}

// ============================================================
// Image Annotation
// ============================================================
let annotationHistory = [];

function openAnnotationEditor(imageId, imageSrc) {
  peState.annotationImageId = imageId;
  annotationHistory = [];
  const overlay = document.getElementById('pe-annotation-overlay');
  const img = document.getElementById('pe-annotation-image');
  const canvas = document.getElementById('pe-annotation-canvas');
  img.onload = () => {
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.style.width = img.width + 'px';
    canvas.style.height = img.height + 'px';
    redrawAnnotations();
  };
  img.src = imageSrc;
  overlay.classList.add('active');
  setAnnotationTool(peState.annotationTool || 'arrow');
  setupAnnotationCanvas();
}

function closeAnnotation() {
  document.getElementById('pe-annotation-overlay').classList.remove('active');
}

function setAnnotationTool(tool) {
  peState.annotationTool = tool;
  document.querySelectorAll('#pe-annotation-toolbar .tool-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
}

function setupAnnotationCanvas() {
  const canvas = document.getElementById('pe-annotation-canvas');
  const ctx = canvas.getContext('2d');
  let drawing = false, startX, startY, freehandPoints = [];

  canvas.onmousedown = (e) => {
    const rect = canvas.getBoundingClientRect();
    startX = (e.clientX - rect.left) * (canvas.width / rect.width);
    startY = (e.clientY - rect.top) * (canvas.height / rect.height);
    drawing = true;
    freehandPoints = [{ x: startX, y: startY }];
  };
  canvas.onmousemove = (e) => {
    if (!drawing) return;
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (canvas.width / rect.width);
    const y = (e.clientY - rect.top) * (canvas.height / rect.height);
    if (peState.annotationTool === 'freehand') {
      freehandPoints.push({ x, y });
      redrawAnnotations();
      drawFreehand(ctx, freehandPoints, getAnnotationColor(), getAnnotationSize());
    } else {
      redrawAnnotations();
      drawShape(ctx, peState.annotationTool, startX, startY, x, y, getAnnotationColor(), getAnnotationSize());
    }
  };
  canvas.onmouseup = (e) => {
    if (!drawing) return;
    drawing = false;
    const rect = canvas.getBoundingClientRect();
    const endX = (e.clientX - rect.left) * (canvas.width / rect.width);
    const endY = (e.clientY - rect.top) * (canvas.height / rect.height);
    let annotation;
    if (peState.annotationTool === 'freehand') {
      annotation = { type: 'freehand', points: freehandPoints, color: getAnnotationColor(), size: getAnnotationSize() };
    } else if (peState.annotationTool === 'text') {
      const text = prompt('Enter text:');
      if (!text) return;
      annotation = { type: 'text', x: startX, y: startY, text, color: getAnnotationColor(), size: getAnnotationSize() * 5 };
    } else if (peState.annotationTool === 'callout') {
      const num = annotationHistory.filter(a => a.type === 'callout').length + 1;
      annotation = { type: 'callout', x: startX, y: startY, num, color: getAnnotationColor(), size: 20 };
    } else {
      annotation = { type: peState.annotationTool, x1: startX, y1: startY, x2: endX, y2: endY, color: getAnnotationColor(), size: getAnnotationSize() };
    }
    annotationHistory.push(annotation);
    redrawAnnotations();
  };
}

function getAnnotationColor() { return document.getElementById('pe-annotation-color').value; }
function getAnnotationSize() { return parseInt(document.getElementById('pe-annotation-size').value); }

function redrawAnnotations() {
  const canvas = document.getElementById('pe-annotation-canvas');
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const ann of annotationHistory) {
    if (ann.type === 'freehand') drawFreehand(ctx, ann.points, ann.color, ann.size);
    else if (ann.type === 'text') { ctx.font = `${ann.size}px sans-serif`; ctx.fillStyle = ann.color; ctx.fillText(ann.text, ann.x, ann.y); }
    else if (ann.type === 'callout') {
      ctx.beginPath(); ctx.arc(ann.x, ann.y, ann.size, 0, Math.PI * 2); ctx.fillStyle = ann.color; ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = `bold ${ann.size}px sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(ann.num.toString(), ann.x, ann.y); ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    } else drawShape(ctx, ann.type, ann.x1, ann.y1, ann.x2, ann.y2, ann.color, ann.size);
  }
}

function drawShape(ctx, type, x1, y1, x2, y2, color, size) {
  ctx.strokeStyle = color; ctx.lineWidth = size; ctx.fillStyle = color;
  if (type === 'arrow') {
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    const angle = Math.atan2(y2 - y1, x2 - x1), headLen = size * 5;
    ctx.beginPath(); ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - 0.4), y2 - headLen * Math.sin(angle - 0.4));
    ctx.lineTo(x2 - headLen * Math.cos(angle + 0.4), y2 - headLen * Math.sin(angle + 0.4));
    ctx.closePath(); ctx.fill();
  } else if (type === 'rect') ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
  else if (type === 'circle') {
    ctx.beginPath(); ctx.ellipse((x1+x2)/2, (y1+y2)/2, Math.abs(x2-x1)/2, Math.abs(y2-y1)/2, 0, 0, Math.PI*2); ctx.stroke();
  } else if (type === 'blur') {
    const img = document.getElementById('pe-annotation-image');
    const sx = Math.min(x1, x2), sy = Math.min(y1, y2), sw = Math.abs(x2-x1), sh = Math.abs(y2-y1);
    if (sw > 0 && sh > 0) { ctx.save(); ctx.filter = 'blur(8px)'; ctx.drawImage(img, sx, sy, sw, sh, sx, sy, sw, sh); ctx.restore(); }
  }
}

function drawFreehand(ctx, points, color, size) {
  if (points.length < 2) return;
  ctx.strokeStyle = color; ctx.lineWidth = size; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath(); ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.stroke();
}

function undoAnnotation() { annotationHistory.pop(); redrawAnnotations(); }

async function saveAnnotations() {
  if (!peState.annotationImageId) return;
  try {
    await fetch(API(`/images/${peState.annotationImageId}/annotations`), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ annotations: annotationHistory }),
    });
    const canvas = document.getElementById('pe-annotation-canvas');
    const img = document.getElementById('pe-annotation-image');
    const mergedCanvas = document.createElement('canvas');
    mergedCanvas.width = canvas.width; mergedCanvas.height = canvas.height;
    const mctx = mergedCanvas.getContext('2d');
    mctx.drawImage(img, 0, 0); mctx.drawImage(canvas, 0, 0);
    mergedCanvas.toBlob(async (blob) => {
      const data = await window.CTMUploader.upload({
        url: API(`/images/upload?prompt_id=${peState.currentPromptId || 0}&filename=annotated-${Date.now()}.png`),
        method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob,
      });
      document.querySelectorAll('#pe-editor img').forEach(eimg => {
        if (eimg.dataset.imageId == peState.annotationImageId) {
          eimg.src = API(`/images/file/${data.filename}`);
          eimg.dataset.imageId = data.id;
        }
      });
      scheduleAutoSave();
      closeAnnotation();
    }, 'image/png');
  } catch (e) { toast('Save annotations failed: ' + e.message, { type: 'error', key: 'prompts-save-annotations-failed' }); }
}

// ============================================================
// CRUD & Data
// ============================================================
async function loadFolders(bootstrapContext = null) {
  return _peContentLifetime.loadFolders(bootstrapContext);
}

async function loadPrompts(bootstrapContext = null) {
  return _peContentLifetime.loadPrompts(bootstrapContext);
}

function filterPrompts(special) {
  if (special === 'starred') {
    peState.starredFilter = !peState.starredFilter;
    const btn = document.getElementById('pe-star-filter-btn');
    if (btn) {
      btn.classList.toggle('active', peState.starredFilter);
      btn.style.color = peState.starredFilter ? 'var(--yellow)' : '';
    }
    if (peState.starredFilter) {
      peState.currentFolderId = null;
      peState.currentDomain = null;
      fetch(API('/prompts?starred=1')).then(r => r.json()).then(prompts => {
        peState.prompts = prompts;
        renderFolderTree();
        renderPromptList();
      });
    } else {
      loadPrompts();
    }
    return;
  }
  // Domain dropdown filter — apply client-side via selectDomain
  const domainVal = document.getElementById('pe-context-filter')?.value;
  if (domainVal !== undefined) {
    selectDomain(domainVal || null);
    return;
  }
  loadPrompts();
}

// ============================================================
// AI Search
// ============================================================
let aiSearchMode = false;

function toggleAiSearch() {
  aiSearchMode = !aiSearchMode;
  const btn = document.getElementById('pe-ai-search-btn');
  const input = document.getElementById('pe-prompt-search');
  btn.classList.toggle('active', aiSearchMode);
  input.classList.toggle('ai-active', aiSearchMode);
  input.placeholder = aiSearchMode ? 'AI search... (press Enter)' : `Search prompts... (${CtmClientPlatform.chordLabel('Mod+K')})`; // chord built, never spelled
  if (!aiSearchMode) loadPrompts();
  else input.focus();
}

let _acDebounce = null;
let _acIdx = -1;

// All-prompts cache for searching nested prompts (fetched once per search session)
let _allPromptsForSearch = null;
let _searchSeq = 0; // debounce sequence number

function _invalidateSearchCache() { _allPromptsForSearch = null; }

function onSearchInput() {
  _updateClearButtonVisibility();
  if (aiSearchMode) return;
  const input = document.getElementById('pe-prompt-search');
  const q = (input?.value || '').trim();
  // Check for slash/dollar skill trigger (Claude `/` or Codex `$`)
  if (input && (q.startsWith('/') || q.startsWith('$'))) {
    checkSlashTrigger(input);
    return;
  } else {
    hideSlashPicker();
  }
  if (!q) {
    _searchSeq++;
    _updatePromptSearchCount(null);
    renderPromptList();
    return;
  }
  // Unified filter (view + tag + query) owns the rendering...
  renderPromptList();
  // ...and the deep search only expands collapsed groups that have matching children.
  _deepSearchDebounced(q.toLowerCase());
}

function _filterVisibleItems(q) {
  const list = document.getElementById('pe-prompt-list');
  if (!list) return;

  const _matchesQ = (el, q) => {
    const title = (el.querySelector('.prompt-title')?.textContent || '').toLowerCase();
    const meta = (el.querySelector('.prompt-meta')?.textContent || '').toLowerCase();
    return title.includes(q) || meta.includes(q);
  };

  list.querySelectorAll(':scope > .prompt-item').forEach(el => {
    el.style.display = _matchesQ(el, q) ? '' : 'none';
  });

  list.querySelectorAll(':scope > .prompt-group').forEach(group => {
    let anyMatch = false;
    group.querySelectorAll('.prompt-item, .group-header').forEach(el => {
      if (_matchesQ(el, q)) anyMatch = true;
    });
    group.style.display = anyMatch ? '' : 'none';
    group.querySelectorAll('.group-children .prompt-item').forEach(el => {
      el.style.display = _matchesQ(el, q) ? '' : 'none';
    });
  });

  _updateSectionHeaders(list);
  _updatePromptSearchCount(_countVisiblePromptItems(list));
}

// Count every visible .prompt-item across top-level + group children. Group
// headers don't count — they're containers, not results.
function _countVisiblePromptItems(list) {
  let n = 0;
  list.querySelectorAll('.prompt-item').forEach(el => {
    if (el.offsetParent !== null) n++;
  });
  return n;
}

// Append/update a "<N> found" badge inside the prompt search input wrap.
// Mirrors the session search badge UX (#search-count-badge in index.html).
function _updatePromptSearchCount(count) {
  const input = document.getElementById('pe-prompt-search');
  if (!input) return;
  const wrap = input.parentElement; // .search-input-wrap
  if (!wrap) return;
  let badge = wrap.querySelector('#pe-search-count-badge');
  // Hide when no query or zero results — empty-state in the list explains the absence.
  const q = (input.value || '').trim();
  if (!q || count === null || count === undefined || count <= 0) {
    if (badge) badge.style.display = 'none';
    return;
  }
  if (!badge) {
    badge = document.createElement('span');
    badge.id = 'pe-search-count-badge';
    badge.className = 'search-count-badge';
    wrap.appendChild(badge);
  }
  badge.style.display = '';
  badge.textContent = count + ' found';
}

// Clear the prompt search input + reset visible state. Wired to the X button
// inside the input wrap and to Escape.
function clearPromptSearch() {
  const input = document.getElementById('pe-prompt-search');
  if (!input) return;
  input.value = '';
  _updatePromptSearchCount(null);
  _updateClearButtonVisibility();
  hideAutocomplete();
  onSearchInput();
  input.focus();
}

function _updateClearButtonVisibility() {
  const input = document.getElementById('pe-prompt-search');
  const btn = document.getElementById('pe-search-clear-btn');
  if (!input || !btn) return;
  btn.style.display = input.value ? 'block' : 'none';
}

function _updateSectionHeaders(list) {
  list.querySelectorAll('.lc-section-header').forEach(header => {
    let sib = header.nextElementSibling;
    let visibleCount = 0;
    while (sib && !sib.classList.contains('lc-section-header')) {
      if (sib.style.display !== 'none') visibleCount++;
      sib = sib.nextElementSibling;
    }
    header.style.display = visibleCount > 0 ? '' : 'none';
    const countEl = header.querySelector('.lc-section-count');
    if (countEl) countEl.textContent = visibleCount;
  });
}

let _deepSearchTimer = null;
function _deepSearchDebounced(q) {
  const preferenceOwner = ensurePePreferenceOwner();
  clearTimeout(_deepSearchTimer);
  const seq = ++_searchSeq;
  _deepSearchTimer = setTimeout(() => {
    return _deepSearch(q, seq, preferenceOwner);
  }, 200);
}

async function _deepSearch(q, seq, preferenceOwner) {
  // Fetch all prompts including children (cached)
  if (!_allPromptsForSearch) {
    try {
      _allPromptsForSearch = await fetch(API('/prompts?include_children=1')).then(r => r.json());
    } catch { return; }
  }
  // Abort if user has typed something else
  if (seq !== _searchSeq) return;

  const all = _allPromptsForSearch;
  const byId = {};
  for (const p of all) byId[p.id] = p;

  // Find matching prompts (title + content + tags)
  const matchIds = new Set();
  for (const p of all) {
    const haystack = ((p.title || '') + ' ' + (p.content || '') + ' ' + (p.tags || '')).toLowerCase();
    if (haystack.includes(q)) matchIds.add(p.id);
  }

  // Include parents of matching children
  for (const p of all) {
    if (matchIds.has(p.id) && p.parent_id && byId[p.parent_id]) matchIds.add(p.parent_id);
  }

  // Check if any matching prompts are in collapsed groups (children not in DOM)
  let needsRerender = false;
  for (const p of all) {
    if (matchIds.has(p.id) && p.parent_id) {
      if (!peState.expandedGroups.has(p.parent_id) && preferenceOwner?.isCurrent()) {
        peState.expandedGroups.add(p.parent_id);
        writePePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...peState.expandedGroups]));
        needsRerender = true;
      }
      if (!peState.childrenCache[p.parent_id]) {
        peState.childrenCache[p.parent_id] = all.filter(c => c.parent_id === p.parent_id);
        needsRerender = true;
      }
    }
  }

  if (seq !== _searchSeq) return;

  // Children of newly-expanded groups are now cached; let the unified
  // renderer re-apply the filter (it owns query/tag/view matching).
  if (needsRerender) renderPromptList();
}

function onSearchKeydown(e) {
  // Slash picker intercepts keys when active
  if (_slashPickerVisible && onSlashPickerKeydown(e)) return;
  if (e.key === 'Enter' && aiSearchMode) { e.preventDefault(); runAiSearch(); return; }
  if (e.key === 'Escape') {
    if (_slashPickerVisible) { hideSlashPicker(); return; }
    const input = document.getElementById('pe-prompt-search');
    if (input && input.value) { input.value = ''; input.dispatchEvent(new Event('input')); }
    input?.blur();
    hideAutocomplete();
    return;
  }
  const dd = document.getElementById('pe-ac-dropdown');
  if (!dd || dd.style.display === 'none') return;
  const items = dd.querySelectorAll('.pe-ac-item');
  if (e.key === 'ArrowDown') { e.preventDefault(); _acIdx = Math.min(_acIdx + 1, items.length - 1); highlightAc(items); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); _acIdx = Math.max(_acIdx - 1, 0); highlightAc(items); }
  else if (e.key === 'Enter' && _acIdx >= 0) { e.preventDefault(); selectAutocomplete(_acIdx); }
}

function highlightAc(items) {
  items.forEach((el, i) => el.style.background = i === _acIdx ? 'var(--bg-hover, rgba(255,255,255,0.1))' : '');
}


function renderAutocomplete(items) {
  const dd = document.getElementById('pe-ac-dropdown');
  if (!dd || items.length === 0) { hideAutocomplete(); return; }
  _acIdx = -1;
  dd.innerHTML = items.map((it, i) => `<div class="pe-ac-item" onclick="PE.selectAutocomplete(${i})" style="padding:6px 10px;cursor:pointer;border-bottom:1px solid var(--border);font-size:12px;"><span style="opacity:0.5;font-size:10px;margin-right:4px;">${escHtml(it.type||'')}</span>${escHtml(it.text||'')}</div>`).join('');
  dd.style.display = 'block';
  dd._items = items;
}

function selectAutocomplete(idx) {
  const dd = document.getElementById('pe-ac-dropdown');
  if (!dd || !dd._items || !dd._items[idx]) return;
  const item = dd._items[idx];
  const input = document.getElementById('pe-prompt-search');
  if (item.type === 'library' && item.promptId) {
    openPrompt(item.promptId);
  } else {
    input.value = item.text.slice(0, 200);
    filterPrompts();
  }
  hideAutocomplete();
}

function hideAutocomplete() {
  const dd = document.getElementById('pe-ac-dropdown');
  if (dd) { dd.style.display = 'none'; dd.innerHTML = ''; }
  _acIdx = -1;
}

async function runAiSearch() {
  const query = document.getElementById('pe-prompt-search').value.trim();
  if (!query) { loadPrompts(); return; }
  const list = document.getElementById('pe-prompt-list');
  list.innerHTML = '<div class="pe-ai-searching"><span class="spinner"></span>Searching with AI...</div>';
  try {
    const res = await fetch(API('/prompts/ai-search'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const data = await res.json();
    if (data.error) { list.innerHTML = `<div style="padding:12px;font-size:12px;color:var(--red);text-align:center">${escHtml(data.error)}</div>`; return; }
    if (!data.results || !data.results.length) { list.innerHTML = '<div style="padding:12px;font-size:12px;color:var(--fg-dim);text-align:center">No matching prompts found.</div>'; return; }
    renderAiSearchResults(data.results);
  } catch (e) {
    list.innerHTML = `<div style="padding:12px;font-size:12px;color:var(--red);text-align:center">Search failed: ${escHtml(e.message)}</div>`;
  }
}

function renderAiSearchResults(results) {
  const list = document.getElementById('pe-prompt-list');
  list.innerHTML = results.map(r => {
    let tags = []; try { const parsed = JSON.parse(r.tags || '[]'); tags = Array.isArray(parsed) ? parsed : String(parsed).split(',').filter(Boolean); } catch { tags = (r.tags || '').split(',').filter(Boolean); }
    const isActive = peState.currentPromptId === r.id;
    const isPinned = !!r.pinned;
    return `<div class="prompt-item ${isActive ? 'active' : ''} ${r.starred ? 'starred' : ''} ${isPinned ? 'pinned' : ''}"
      data-id="${r.id}" onclick="PE.openPrompt(${r.id})">
      <div class="prompt-content">
        <div class="prompt-title">${isPinned ? '<span class="pin-badge">&#x1F4CC;</span>' : ''}${escHtml(r.title || 'Untitled')}</div>
        <div class="prompt-meta">
          <span>${escHtml(r.context_type || '')}</span>
          ${tags.slice(0, 2).map(t => `<span class="tag">${escHtml(t)}</span>`).join('')}
        </div>
        <div class="ai-result-reason">${escHtml(r.reason || '')}</div>
      </div>
      <span class="ai-result-score">${r.relevance}%</span>
    </div>`;
  }).join('');
}

function renderFolderTree() {
  const tree = document.getElementById('pe-folder-tree');
  if (!tree) return;
  let html = `<div class="folder-item ${!peState.currentFolderId ? 'active' : ''}" onclick="PE.selectFolder(null)">
    <span class="folder-icon">&#128193;</span><span>All Prompts</span></div>`;
  for (const f of peState.folders) {
    html += `<div class="folder-item ${peState.currentFolderId === f.id ? 'active' : ''}"
      data-folder-id="${f.id}" draggable="true"
      ondragstart="PE.onFolderDragStart(event, ${f.id})"
      ondragover="PE.onFolderDragOver(event)"
      ondragleave="PE.onFolderDragLeave(event)"
      ondrop="PE.onFolderDrop(event, ${f.id})"
      onclick="PE.selectFolder(${f.id})">
      <span class="drag-handle" title="Drag to reorder">&#8942;</span>
      <span class="folder-icon" style="color:${f.color || '#7aa2f7'}">&#128193;</span>
      <span class="folder-name">${escHtml(f.name)}</span>
      <div class="folder-actions">
        <button class="act-btn" onclick="event.stopPropagation();PE.startRenameFolder(${f.id})" title="Rename">&#9998;</button>
        <button class="act-btn" onclick="event.stopPropagation();PE.deleteFolderItem(${f.id})" title="Delete" style="color:var(--red)">&#x2715;</button>
      </div>
    </div>`;
  }
  tree.innerHTML = html;
}

function startRenameFolder(id) {
  const el = document.querySelector(`#pe-folder-tree .folder-item[data-folder-id="${id}"] .folder-name`);
  if (!el) return;
  const currentName = el.textContent;
  const input = document.createElement('input');
  input.type = 'text'; input.className = 'folder-rename-input'; input.value = currentName;
  el.replaceWith(input); input.focus(); input.select();
  const save = async () => {
    const name = input.value.trim();
    if (name && name !== currentName) {
      await fetch(API(`/folders/${id}`), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    }
    await loadFolders();
  };
  input.addEventListener('blur', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.value = currentName; input.blur(); }
  });
}

async function deleteFolderItem(id) {
  const lifetime = _peContentLifetime;
  const action = lifetime.captureActionContext(['pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper', 'pe-editor-empty']);
  if (!action || !(await lifetime.verifyActionContext(action))) return;
  const folderId = peState.currentFolderId;
  const promptId = peState.currentPromptId;
  const reloadFolders = loadFolders;
  const reloadPrompts = loadPrompts;
  const ask = confirm;
  if (!ask('Delete this folder? Prompts inside will be moved to All Prompts.')) return;
  if (!(await lifetime.verifyActionContext(action)) || peState.currentFolderId !== folderId
      || peState.currentPromptId !== promptId) return;
  const result = await lifetime.requestAction(action, API(`/folders/${id}`), { method: 'DELETE' },
    () => peState.currentFolderId === folderId && peState.currentPromptId === promptId);
  if (!result || !(await lifetime.verifyActionContext(action)) || peState.currentFolderId !== folderId
      || peState.currentPromptId !== promptId) return;
  const nextFolderId = folderId === id ? null : folderId;
  if (folderId === id) peState.currentFolderId = nextFolderId;
  if (!(await lifetime.verifyActionContext(action)) || peState.currentFolderId !== nextFolderId
      || peState.currentPromptId !== promptId || loadFolders !== reloadFolders) return;
  await reloadFolders();
  if (!(await lifetime.verifyActionContext(action)) || peState.currentFolderId !== nextFolderId
      || peState.currentPromptId !== promptId || loadPrompts !== reloadPrompts) return;
  await reloadPrompts();
}

let dragFolderId = null;
function onFolderDragStart(e, id) { dragFolderId = id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id); }
function onFolderDragOver(e) { e.preventDefault(); const item = e.target.closest('.folder-item[data-folder-id]'); if (item) item.classList.add('drag-over'); }
function onFolderDragLeave(e) { const item = e.target.closest('.folder-item[data-folder-id]'); if (item) item.classList.remove('drag-over'); }
async function onFolderDrop(e, targetId) {
  e.preventDefault();
  const item = e.target.closest('.folder-item[data-folder-id]'); if (item) item.classList.remove('drag-over');
  if (dragFolderId === null || dragFolderId === targetId) return;
  const ids = peState.folders.map(f => f.id);
  const fromIdx = ids.indexOf(dragFolderId), toIdx = ids.indexOf(targetId);
  if (fromIdx === -1 || toIdx === -1) return;
  ids.splice(fromIdx, 1); ids.splice(toIdx, 0, dragFolderId);
  await fetch(API('/folders/reorder'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
  await loadFolders(); dragFolderId = null;
}

// Count template variables for the row badge: prefer stored template_vars,
// else detect distinct {{var}} occurrences in the content.
function _promptVarCount(p) {
  try { const tv = JSON.parse(p.template_vars || '[]'); if (Array.isArray(tv) && tv.length) return tv.length; } catch {}
  const text = (p.content || '') + ' ' + (p.content_html || '');
  const found = new Set(); const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g; let m;
  while ((m = re.exec(text))) found.add(m[1]);
  return found.size;
}

function renderPromptItem(p, isChild) {
  const O = window.PromptOrganize;
  const tags = O ? O.unifiedTags(p) : [];
  const isActive = peState.currentPromptId === p.id;
  const fav = !!(p.starred || p.pinned);
  const q = (document.getElementById('pe-prompt-search')?.value || '').trim();
  const titleHtml = O ? O.highlightTitle(p.title || 'Untitled', q) : escHtml(p.title || 'Untitled');
  const varCount = _promptVarCount(p);
  const ver = p.version ? `<span class="pe-vbadge" title="Version ${p.version}">v${p.version}</span>` : '';
  const uses = p.use_count ? `<span class="pe-uses">used ${p.use_count}×</span>` : '';
  // Body-match snippet: only when searching and the match is in the body (the
  // title already shows its own <mark> highlight). Output is escape-safe.
  const snip = (O && q) ? O.highlightSnippet(p, q) : '';
  const snipHtml = (snip && !(p.title || '').toLowerCase().includes(q.toLowerCase()))
    ? `<div class="prompt-snippet">${snip}</div>` : '';
  return `<div class="prompt-item ${isActive ? 'active' : ''} ${fav ? 'starred' : ''}"
    data-id="${p.id}" data-parent="${p.parent_id || ''}"
    onmousedown="${_selectMode ? '' : `PE.onPromptMouseDown(event, ${p.id})`}"
    onclick="${_selectMode ? `PE.onSelectClick(${p.id}, this)` : `PE.openPrompt(${p.id})`}">
    ${_selectMode ? `<input type="checkbox" class="pe-select-cb" ${_selected.has(p.id) ? 'checked' : ''} onclick="event.stopPropagation();PE.togglePromptSelect(${p.id},this.checked)" style="margin:2px 0 0 0;cursor:pointer;">` : `<span class="drag-handle" title="Drag to reorder">&#8942;&#8942;</span>`}
    <button class="pe-fav-btn ${fav ? 'on' : ''}" onclick="event.stopPropagation();PE.toggleFavorite(${p.id}, ${fav ? 0 : 1})" title="${fav ? 'Remove from favorites' : 'Add to favorites'}">${fav ? '&#9733;' : '&#9734;'}</button>
    <div class="prompt-content">
      <div class="prompt-title">${titleHtml}${varCount ? ` <span class="pe-varbadge" title="${varCount} template variable(s)">{{${varCount}}}</span>` : ''}</div>
      ${snipHtml}
      <div class="prompt-meta">
        ${tags.slice(0, 2).map(t => `<span class="tag">${escHtml(t)}</span>`).join('')}
        ${ver}${uses}
        <span class="when">${peTimeAgo(p.updated_at)}</span>
      </div>
    </div>
    <div class="prompt-actions">
      ${!isChild ? `<button class="act-btn" onclick="event.stopPropagation();PE.createChildPrompt(${p.id})" title="Add sub-prompt">+</button>` : ''}
      <button class="act-btn" onclick="event.stopPropagation();PE.duplicatePrompt(${p.id})" title="Duplicate">&#x2398;</button>
      ${isChild ? `<button class="act-btn" onclick="event.stopPropagation();PE.ungroupPrompt(${p.id})" title="Ungroup">&#x21E5;</button>` : ''}
      <button class="act-btn" onclick="event.stopPropagation();PE.deletePromptItem(${p.id})" title="Delete" style="color:var(--red)">&#x2715;</button>
    </div>
  </div>`;
}

// Unified favorite toggle (collapses the old star + pin into one axis).
async function toggleFavorite(id, val) {
  const prompt = peState.prompts.find((item) => item.id === id);
  const previous = prompt ? { starred: prompt.starred, pinned: prompt.pinned } : null;
  const body = val ? { starred: 1 } : { starred: 0, pinned: 0 };
  if (prompt) Object.assign(prompt, body);
  renderPromptList();
  try {
    await promptRequest(`/prompts/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    await loadPrompts();
  } catch (error) {
    if (prompt && previous) Object.assign(prompt, previous);
    renderPromptList();
    showPromptActionError('Could not update favorite', error);
  }
}

function toggleLifecycleSection(status) {
  return _pePreferences.toggleLifecycleSection(status);
}

function _renderPromptOrGroup(p, filter) {
  const childCount = p.child_count || 0;
  if (childCount > 0) {
    const isExpanded = peState.expandedGroups && peState.expandedGroups.has(p.id);
    let children = (peState.childrenCache && peState.childrenCache[p.id]) || [];
    const O = window.PromptOrganize;
    if (filter && (filter.query || filter.tag) && O) {
      children = children.filter(c => O.hasTag(c, filter.tag) && O.promptMatchesQuery(c, filter.query));
    }
    return `<div class="prompt-group ${isExpanded ? 'expanded' : ''}" data-group-id="${p.id}">
      <div class="group-header">
        <div class="group-toggle" onclick="event.stopPropagation();PE.toggleGroup(${p.id})">
          <span class="group-chevron">&#x25B6;</span>
        </div>
        ${renderPromptItem(p, false)}
        <span class="group-badge">${childCount}</span>
      </div>
      <div class="group-children">
        ${children.map(c => renderPromptItem(c, true)).join('')}
        <div class="group-add-child" onclick="event.stopPropagation();PE.createChildPrompt(${p.id})" title="Add sub-prompt">
          <span>+</span> Add sub-prompt
        </div>
      </div>
    </div>`;
  }
  return renderPromptItem(p, false);
}


function toggleDomainNavExpanded() {
  return _pePreferences.toggleDomainNavExpanded();
}

// Back-compat alias — older callers invoke renderDomainNav(); the sidebar now
// renders Views + Tags facets (one organization model).
function renderDomainNav() { renderSidebarFacets(); }

// Render the consolidated sidebar facets: Views (All / Favorites / Recent) and Tags.
function renderSidebarFacets() {
  ensurePePreferenceOwner();
  const O = window.PromptOrganize;
  if (!O) return;
  const now = new Date().toISOString();

  const viewsEl = document.getElementById('pe-views');
  if (viewsEl) {
    const c = O.viewCounts(peState.prompts, { now });
    const v = peState.listView || 'all';
    viewsEl.innerHTML =
      `<button class="pe-view ${v === 'all' ? 'active' : ''}" onclick="PE.selectView('all')"><span class="pe-view-label">All</span><span class="pe-view-ct">${c.all}</span></button>` +
      `<button class="pe-view ${v === 'favorites' ? 'active' : ''}" onclick="PE.selectView('favorites')"><span class="pe-view-ic">&#9733;</span><span class="pe-view-label">Favorites</span><span class="pe-view-ct">${c.favorites}</span></button>` +
      `<button class="pe-view ${v === 'recent' ? 'active' : ''}" onclick="PE.selectView('recent')"><span class="pe-view-ic">&#128339;</span><span class="pe-view-label">Recent</span><span class="pe-view-ct">${c.recent}</span></button>` +
      `<button class="pe-view ${v === 'frequent' ? 'active' : ''}" onclick="PE.selectView('frequent')" title="Used ${O.FREQUENT_MIN}+ times"><span class="pe-view-ic">&#128293;</span><span class="pe-view-label">Frequent</span><span class="pe-view-ct">${c.frequent}</span></button>`;
  }

  const tagsEl = document.getElementById('pe-tag-facets');
  if (tagsEl) {
    const facets = O.collectTagFacets(peState.prompts).slice(0, 24);
    const active = peState.activeTag;
    if (!facets.length) { tagsEl.innerHTML = ''; return; }
    tagsEl.innerHTML = `<div class="pe-facet-title">Tags</div><div class="pe-tag-wrap">` +
      facets.map(f => {
        const isOn = active && active.toLowerCase() === f.tag.toLowerCase();
        const arg = encodeURIComponent(f.tag);
        return `<span class="pe-tag-chip ${isOn ? 'on' : ''}" onclick="PE.selectTag(decodeURIComponent('${arg}'))">${escHtml(f.tag)}<span class="pe-tag-ct">${f.count}</span></span>`;
      }).join('') + `</div>`;
  }
}

function selectView(view) {
  peState.listView = view;
  peState.currentDomain = null;
  peState.starredFilter = false;
  peState.currentFolderId = null;
  renderPromptList();
}

function selectTag(tag) {
  const cur = peState.activeTag;
  peState.activeTag = (cur && cur.toLowerCase() === String(tag).toLowerCase()) ? null : tag;
  renderPromptList();
}

function selectDomain(domain) {
  // Legacy entry point (folders/autocomplete) — map onto the unified model.
  peState.currentDomain = domain;
  peState.starredFilter = false;
  peState.currentFolderId = null;
  renderPromptList();
}

function _updateListHead(view, tag, count) {
  const head = document.getElementById('pe-list-head');
  if (!head) return;
  const vlabel = view === 'favorites' ? 'Favorites' : (view === 'recent' ? 'Recent' : (view === 'frequent' ? 'Frequent' : 'All prompts'));
  const tlabel = tag ? ` · #${escHtml(tag)}` : '';
  head.innerHTML = `<span class="pe-list-scope">${vlabel}${tlabel}</span><span class="pe-list-count">${count}</span>`;
}

function renderPromptList() {
  ensurePePreferenceOwner();
  const list = document.getElementById('pe-prompt-list');
  if (!list) return;

  // Refresh the consolidated facets (Views + Tags) alongside the list.
  renderSidebarFacets();

  const O = window.PromptOrganize;
  const q = (document.getElementById('pe-prompt-search')?.value || '').trim();
  const view = peState.listView || 'all';
  const tag = peState.activeTag || null;
  const now = new Date().toISOString();

  if (peState.prompts.length === 0) {
    list.innerHTML = '<div class="pe-empty">No prompts yet. Click <b>+ New</b> to get started.</div>';
    _updateListHead(view, tag, 0);
    _updatePromptSearchCount(null);
    return;
  }

  // Unified top-level filter: view + tag + query.
  let candidates = O ? O.filterPrompts(peState.prompts, { view, tag, query: q, now }) : peState.prompts.slice();

  // Surface group parents whose cached children match (nested tag/search) even
  // when the parent itself didn't match the filter.
  if ((q || tag) && O) {
    const have = new Set(candidates.map(p => p.id));
    for (const p of peState.prompts) {
      if (have.has(p.id) || !(p.child_count > 0)) continue;
      const children = (peState.childrenCache && peState.childrenCache[p.id]) || [];
      if (children.some(c => O.hasTag(c, tag) && O.promptMatchesQuery(c, q))) {
        candidates.push(p); have.add(p.id);
      }
    }
    if (view !== 'recent') {
      candidates.sort((a, b) => {
        const fa = O.isFavorite(a) ? 0 : 1, fb = O.isFavorite(b) ? 0 : 1;
        if (fa !== fb) return fa - fb;
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      });
    }
  }

  if (candidates.length === 0) {
    const what = tag ? ` matching #${escHtml(tag)}` : (q ? ` matching “${escHtml(q)}”` : '');
    list.innerHTML = `<div class="pe-empty">No prompts${what}.</div>`;
    _updateListHead(view, tag, 0);
    _updatePromptSearchCount(q ? 0 : null);
    return;
  }

  let html = '<div class="ungroup-drop-zone">Drop here to ungroup</div>';
  for (const p of candidates) html += _renderPromptOrGroup(p, { query: q, tag });
  list.innerHTML = html; // content built from prompt data via escHtml in renderPromptItem
  _updateListHead(view, tag, candidates.length);
  _updatePromptSearchCount(q ? candidates.length : null);
}

async function togglePin(id, pinValue) {
  const prompt = peState.prompts.find((item) => item.id === id);
  const previous = prompt?.pinned;
  if (prompt) prompt.pinned = pinValue;
  renderPromptList();
  try {
    await promptRequest(`/prompts/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: pinValue }),
    });
    await loadPrompts();
  } catch (error) {
    if (prompt) prompt.pinned = previous;
    renderPromptList();
    showPromptActionError('Could not update pin', error);
  }
}

async function duplicatePrompt(id) {
  const preferenceOwner = ensurePePreferenceOwner();
  const res = await fetch(API(`/prompts/${id}/duplicate`), { method: 'POST' });
  const data = await res.json();
  if (data.id) {
    // Auto-expand if the duplicated prompt is a group
    const orig = peState.prompts.find(p => p.id === id);
    if (orig && orig.child_count > 0 && preferenceOwner?.isCurrent()) {
      peState.expandedGroups.add(data.id);
      writePePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...peState.expandedGroups]));
    }
    await loadPrompts();
    await openPrompt(data.id);
    return data.id;
  }
  return null;
}

async function deletePromptItem(id) {
  const lifetime = _peContentLifetime;
  const action = lifetime.captureActionContext(['pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper',
    'pe-editor-empty', 'pe-prompt-title-input', 'pe-prompt-context-type', 'pe-lifecycle-select',
    'pe-editor', 'pe-star-btn', 'pe-md-input', 'pe-tags-input', 'pe-status-saved']);
  if (!action || !(await lifetime.verifyActionContext(action))) return;
  const prompt = peState.prompts.find(p => p.id === id);
  const childCount = prompt?.child_count || 0;
  const childIds = (peState.childrenCache && peState.childrenCache[id] || []).map(child => child.id);
  const activeSessions = Array.isArray(peState.activeSessions) ? peState.activeSessions.slice() : [];
  const originalPromptId = peState.currentPromptId;
  const originalFolderId = peState.currentFolderId;
  let expectedPromptId = originalPromptId;
  const onPromptDeleted = peState.onPromptDeleted;
  const onHashUpdate = peState.onHashUpdate;
  const reloadPrompts = loadPrompts;
  const ask = confirm;
  const contextStillCurrent = () => lifetime.actionContextCurrent(action)
    && peState.currentPromptId === expectedPromptId && peState.currentFolderId === originalFolderId;
  let linkedInfo = null;
  try {
    const linkedResult = await lifetime.requestAction(action, API(`/queue-linked-prompts/${id}`), {}, contextStillCurrent);
    if (!linkedResult || !(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
    linkedInfo = linkedResult.data;
  } catch (_) {
    if (!(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
  }
  if (!(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
  let msg = childCount > 0
    ? `Delete this prompt group and its ${childCount} sub-prompt${childCount > 1 ? 's' : ''}? This cannot be undone.`
    : 'Delete this prompt? This cannot be undone.';
  if (linkedInfo && linkedInfo.totalCount > 0) {
    const sessions = linkedInfo.linked.map(l => {
      const s = activeSessions.find(a => a.id === l.sessionId);
      return s?.label || l.sessionId.slice(0, 8);
    }).join(', ');
    msg += `\n\nThis prompt is referenced by ${linkedInfo.totalCount} queued message${linkedInfo.totalCount > 1 ? 's' : ''} across ${linkedInfo.linked.length} session${linkedInfo.linked.length > 1 ? 's' : ''} (${sessions}...).\n\nDeleting will also remove those queued messages.`;
  }
  if (!ask(msg)) return;
  if (!(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;

  try {
    const linkedDelete = await lifetime.requestAction(action, API(`/queue-linked-prompts/${id}`),
      { method: 'DELETE' }, contextStillCurrent);
    if (!linkedDelete || !(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
  } catch (_) {
    if (!(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
  }
  if (!(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
  if (typeof onPromptDeleted === 'function' && peState.onPromptDeleted === onPromptDeleted) onPromptDeleted(id);
  if (!(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
  const promptDelete = await lifetime.requestAction(action, API(`/prompts/${id}`),
    { method: 'DELETE' }, contextStillCurrent);
  if (!promptDelete || !(await lifetime.verifyActionContext(action)) || !contextStillCurrent()) return;
  if (originalPromptId === id || childIds.includes(originalPromptId)) {
    peState.currentPromptId = null;
    expectedPromptId = null;
    action.targets['pe-meta-bar'].style.display = 'none';
    action.targets['pe-editor-toolbar'].style.display = 'none';
    action.targets['pe-editor-wrapper'].style.display = 'none';
    action.targets['pe-editor-empty'].style.display = '';
    if (typeof onHashUpdate === 'function' && peState.onHashUpdate === onHashUpdate
        && await lifetime.verifyActionContext(action) && contextStillCurrent()) onHashUpdate();
  }
  if (!(await lifetime.verifyActionContext(action)) || loadPrompts !== reloadPrompts) return;
  await reloadPrompts();
}

// ============================================================
// Multi-select & bulk delete
// ============================================================
let _selectMode = false;
const _selected = new Set();
let _selectionGeneration = 0;

function toggleSelectMode() {
  _selectionGeneration += 1;
  _selectMode = !_selectMode;
  const btn = document.getElementById('pe-select-mode-btn');
  const bar = document.getElementById('pe-bulk-bar');
  if (_selectMode) {
    btn.classList.add('primary');
    bar.style.display = 'flex';
    _selected.clear();
    updateSelectCount();
  } else {
    exitSelectMode();
  }
  renderPromptList();
}

function exitSelectMode() {
  _selectionGeneration += 1;
  _selectMode = false;
  _selected.clear();
  const btn = document.getElementById('pe-select-mode-btn');
  const bar = document.getElementById('pe-bulk-bar');
  if (btn) btn.classList.remove('primary');
  if (bar) bar.style.display = 'none';
  const allCb = document.getElementById('pe-select-all');
  if (allCb) allCb.checked = false;
  renderPromptList();
}

function togglePromptSelect(id, checked) {
  _selectionGeneration += 1;
  if (checked) _selected.add(id); else _selected.delete(id);
  updateSelectCount();
}

function onSelectClick(id, el) {
  const cb = el.querySelector('.pe-select-cb');
  if (!cb) return;
  cb.checked = !cb.checked;
  togglePromptSelect(id, cb.checked);
}

function toggleSelectAll(checked) {
  _selectionGeneration += 1;
  _selected.clear();
  if (checked) {
    peState.prompts.forEach(p => _selected.add(p.id));
  }
  updateSelectCount();
  // Update all visible checkboxes
  document.querySelectorAll('.pe-select-cb').forEach(cb => { cb.checked = checked; });
}

function updateSelectCount() {
  const el = document.getElementById('pe-select-count');
  if (el) el.textContent = `${_selected.size} selected`;
}

async function deleteSelected() {
  const lifetime = _peContentLifetime;
  const action = lifetime.captureActionContext(['pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper',
    'pe-editor-empty', 'pe-select-mode-btn', 'pe-bulk-bar', 'pe-select-count', 'pe-select-all']);
  if (!action || !(await lifetime.verifyActionContext(action))) return;
  if (_selected.size === 0) return;
  const selectionGeneration = _selectionGeneration;
  const ids = [..._selected];
  const currentPromptId = peState.currentPromptId;
  const currentFolderId = peState.currentFolderId;
  let expectedPromptId = currentPromptId;
  const onPromptDeleted = peState.onPromptDeleted;
  const onHashUpdate = peState.onHashUpdate;
  const ask = confirm;
  const notify = toast;
  const reloadPrompts = loadPrompts;
  const renderList = renderPromptList;
  const reportError = showPromptActionError;
  const exitBulkSelection = exitSelectMode;
  const current = () => lifetime.actionContextCurrent(action)
    && _selectionGeneration === selectionGeneration && ids.length === _selected.size
    && ids.every(id => _selected.has(id)) && peState.currentPromptId === expectedPromptId
    && peState.currentFolderId === currentFolderId;
  if (!(await lifetime.verifyActionContext(action)) || !current()) return;
  let extraChildren = 0;
  for (const id of ids) {
    const p = peState.prompts.find(x => x.id === id);
    if (p && p.child_count > 0) extraChildren += p.child_count;
    if (!current()) return;
  }
  let msg = `Delete ${ids.length} prompt${ids.length > 1 ? 's' : ''}?`;
  if (extraChildren > 0) msg += ` (plus ${extraChildren} sub-prompt${extraChildren > 1 ? 's' : ''} in groups)`;
  msg += ' This cannot be undone.';
  if (!ask(msg)) return;
  if (!(await lifetime.verifyActionContext(action)) || !current()) return;
  let deleted = 0;
  let shouldFinalize = false;
  try {
    for (const id of ids) {
      if (!(await lifetime.verifyActionContext(action)) || !current()) return;
      try {
        const linked = await lifetime.requestAction(action, API(`/queue-linked-prompts/${id}`),
          { method: 'DELETE' }, current);
        if (!linked || !(await lifetime.verifyActionContext(action)) || !current()) return;
      } catch (_) {
        if (!(await lifetime.verifyActionContext(action)) || !current()) return;
      }
      if (!(await lifetime.verifyActionContext(action)) || !current()) return;
      try {
        const prompt = await lifetime.requestAction(action, API(`/prompts/${id}`),
          { method: 'DELETE' }, current);
        if (!prompt || !(await lifetime.verifyActionContext(action)) || !current()) return;
        deleted += 1;
        if (typeof onPromptDeleted === 'function' && peState.onPromptDeleted === onPromptDeleted) onPromptDeleted(id);
      } catch (_) {
        if (!(await lifetime.verifyActionContext(action)) || !current()) return;
      }
      if (!current()) return;
    }
    shouldFinalize = true;
    if (deleted > 0) {
      peState.currentPromptId = null;
      expectedPromptId = null;
      action.targets['pe-meta-bar'].style.display = 'none';
      action.targets['pe-editor-toolbar'].style.display = 'none';
      action.targets['pe-editor-wrapper'].style.display = 'none';
      action.targets['pe-editor-empty'].style.display = '';
      if (typeof onHashUpdate === 'function' && peState.onHashUpdate === onHashUpdate
          && await lifetime.verifyActionContext(action) && current()) onHashUpdate();
    }
    if (!(await lifetime.verifyActionContext(action)) || !current() || toast !== notify) return;
    const failed = ids.length - deleted;
    notify(
      failed ? `Deleted ${deleted} of ${ids.length} prompts; ${failed} failed` : `Deleted ${deleted} prompts`,
      { type: failed ? 'warning' : 'success', key: failed ? 'prompts-bulk-delete-partial' : undefined, rateLimitMs: 0 },
    );
  } finally {
    if (!shouldFinalize || !(await lifetime.verifyActionContext(action)) || !current()
        || exitSelectMode !== exitBulkSelection || renderPromptList !== renderList) return;
    exitBulkSelection();
    const finalizedGeneration = selectionGeneration + 1;
    const finalizedCurrent = () => lifetime.actionContextCurrent(action)
      && _selectionGeneration === finalizedGeneration && _selected.size === 0
      && peState.currentPromptId === (deleted > 0 ? null : currentPromptId)
      && peState.currentFolderId === currentFolderId;
    if (!(await lifetime.verifyActionContext(action)) || !finalizedCurrent()
        || loadPrompts !== reloadPrompts) return;
    try { await reloadPrompts(); }
    catch (error) {
      if (await lifetime.verifyActionContext(action) && finalizedCurrent() && showPromptActionError === reportError) {
        reportError('Could not refresh prompts', error);
      }
    }
  }
}

// ============================================================
// Custom mouse-based drag system (replaces HTML5 DnD)
// ============================================================
let dragState = null;
const DRAG_THRESHOLD = 5;

function onPromptMouseDown(e, id) {
  if (e.button !== 0) return;
  if (e.target.closest('.prompt-actions, .group-toggle')) return;

  const item = e.target.closest('.prompt-item');
  if (!item) return;

  dragState = {
    id,
    el: item,
    isChild: !!item.dataset.parent,
    parentId: item.dataset.parent ? Number(item.dataset.parent) : null,
    ghost: null,
    startX: e.clientX,
    startY: e.clientY,
    isDragging: false,
  };

  document.addEventListener('mousemove', onDragMouseMove);
  document.addEventListener('mouseup', onDragMouseUp);
  e.preventDefault();
}

function onDragMouseMove(e) {
  if (!dragState) return;

  const dx = e.clientX - dragState.startX;
  const dy = e.clientY - dragState.startY;

  if (!dragState.isDragging) {
    if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
    dragState.isDragging = true;
    startDragVisual(dragState.el, e);
  }

  if (dragState.ghost) {
    dragState.ghost.style.top = (e.clientY - 15) + 'px';
    dragState.ghost.style.left = (e.clientX - 15) + 'px';
  }

  // Hide ghost so elementFromPoint finds the real element underneath (Safari fix)
  if (dragState.ghost) dragState.ghost.style.display = 'none';
  const target = document.elementFromPoint(e.clientX, e.clientY);
  if (dragState.ghost) dragState.ghost.style.display = '';

  // Clear all indicators
  document.querySelectorAll('.drag-over-above, .drag-over-below, .drag-group').forEach(el => {
    el.classList.remove('drag-over-above', 'drag-over-below', 'drag-group');
  });

  // Check ungroup zone (only visible for child items)
  const ungroupZone = target?.closest('.ungroup-drop-zone');
  if (ungroupZone) {
    ungroupZone.classList.add('drag-over');
    return;
  }
  document.querySelector('.ungroup-drop-zone')?.classList.remove('drag-over');

  // Check prompt item target
  const targetItem = target?.closest('.prompt-item');
  if (!targetItem) return;
  const targetId = Number(targetItem.dataset.id);
  if (!targetId || targetId === dragState.id) return;

  const zone = getDragZone(e, targetItem);
  if (zone === 'above') targetItem.classList.add('drag-over-above');
  else if (zone === 'below') targetItem.classList.add('drag-over-below');
  else targetItem.classList.add('drag-group');
}

async function onDragMouseUp(e) {
  const preferenceOwner = ensurePePreferenceOwner();
  document.removeEventListener('mousemove', onDragMouseMove);
  document.removeEventListener('mouseup', onDragMouseUp);

  if (!dragState || !dragState.isDragging) {
    dragState = null;
    return;
  }

  const dragId = dragState.id;
  const wasChild = dragState.isChild;
  const hiddenRows = [];

  try {
    // Hide ghost so elementFromPoint finds the real element underneath (Safari fix)
    if (dragState.ghost) dragState.ghost.style.display = 'none';
    const target = document.elementFromPoint(e.clientX, e.clientY);
    if (dragState.ghost) dragState.ghost.style.display = '';

    endDragVisual();

    // Drop on ungroup zone
    const ungroupZone = target?.closest('.ungroup-drop-zone');
    if (ungroupZone) {
      await promptRequest(`/prompts/${dragId}/parent`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent_id: null })
      });
      toast('Prompt ungrouped', { type: 'info' });
      await loadPrompts();
      return;
    }

    // Find target prompt item
    const targetItem = target?.closest('.prompt-item');
    const targetId = targetItem ? Number(targetItem.dataset.id) : NaN;

    // Read zone from indicator class set during mousemove (avoids layout-shift recalc bugs)
    let zone = 'group';
    if (targetItem) {
      if (targetItem.classList.contains('drag-over-above')) zone = 'above';
      else if (targetItem.classList.contains('drag-over-below')) zone = 'below';
    }

    // Clear indicators
    document.querySelectorAll('.drag-over-above, .drag-over-below, .drag-group').forEach(el => {
      el.classList.remove('drag-over-above', 'drag-over-below', 'drag-group');
    });
    hideUngroupZone();

    if (!targetItem || targetId === dragId || !targetId) return;

    if (zone === 'group') {
    // Look up target in top-level prompts AND childrenCache
    let targetPrompt = peState.prompts.find(p => p.id === targetId);
    if (!targetPrompt && peState.childrenCache) {
      for (const children of Object.values(peState.childrenCache)) {
        targetPrompt = children.find(c => c.id === targetId);
        if (targetPrompt) break;
      }
    }
    // Fallback: read parent_id from DOM data-parent attribute
    if (!targetPrompt) {
      const targetEl = document.querySelector(`.prompt-item[data-id="${targetId}"]`);
      const parentAttr = targetEl?.dataset?.parent;
      if (parentAttr) targetPrompt = { id: targetId, parent_id: parseInt(parentAttr) };
    }

    // If target is a child inside a group, add dragged item to that group's parent
    if (targetPrompt && targetPrompt.parent_id) {
      try {
        const data = await promptRequest(`/prompts/${dragId}/parent`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parent_id: targetPrompt.parent_id })
        });
        if (data.error) { toast(data.error, { type: 'error', key: 'prompts-group-failed' }); }
        else {
          toast('Added to group', { type: 'success' });
          if (preferenceOwner?.isCurrent()) {
            peState.expandedGroups.add(targetPrompt.parent_id);
            writePePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...peState.expandedGroups]));
          }
        }
      } catch (err) { toast('Failed to group: ' + err.message, { type: 'error', key: 'prompts-group-failed' }); }
    } else if (targetPrompt && targetPrompt.child_count > 0) {
      // Target is a group parent — add to it directly
      try {
        const data = await promptRequest(`/prompts/${dragId}/parent`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parent_id: targetId })
        });
        if (data.error) { toast(data.error, { type: 'error', key: 'prompts-group-failed' }); }
        else {
          toast('Added to group', { type: 'success' });
          if (preferenceOwner?.isCurrent()) {
            peState.expandedGroups.add(targetId);
            writePePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...peState.expandedGroups]));
          }
        }
      } catch (err) { toast('Failed to group: ' + err.message, { type: 'error', key: 'prompts-group-failed' }); }
    } else {
      // Both are standalone — create new group parent with AI-generated title
      // Show skeleton placeholder immediately (AI call takes a few seconds)
      const dragEl = document.querySelector(`.prompt-item[data-id="${dragId}"]`);
      const targetEl = document.querySelector(`.prompt-item[data-id="${targetId}"]`);
      const dragTitle = dragEl?.querySelector('.prompt-title')?.textContent || 'Untitled';
      const targetTitle = targetEl?.querySelector('.prompt-title')?.textContent || 'Untitled';
      const placeholder = document.createElement('div');
      placeholder.className = 'prompt-group-creating';
      placeholder.innerHTML = `<div class="skeleton-header">
        <div class="skeleton-icon"></div>
        <span class="skeleton-title">Creating group from "${escHtml(targetTitle)}" and "${escHtml(dragTitle)}"...</span>
      </div><div class="skeleton-bar"></div>`;
      // Replace both items with the placeholder
      if (targetEl) {
        targetEl.parentNode.insertBefore(placeholder, targetEl);
        targetEl.style.display = 'none';
        hiddenRows.push(targetEl);
      }
      if (dragEl) {
        dragEl.style.display = 'none';
        hiddenRows.push(dragEl);
      }
      try {
        const data = await promptRequest('/prompts/create-group', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [targetId, dragId] })
        });
        if (data.error) { toast(data.error, { type: 'error', key: 'prompts-create-group-failed' }); }
        else {
          toast('Group created', { type: 'success' });
          if (data.id && preferenceOwner?.isCurrent()) {
            peState.expandedGroups.add(data.id);
            writePePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...peState.expandedGroups]));
          }
        }
      } catch (err) { toast('Failed to create group: ' + err.message, { type: 'error', key: 'prompts-create-group-failed' }); }
    }
    await loadPrompts();
  } else {
    // Reorder: move above or below target
    // Check if both items are children of the same parent (reorder within group)
    const targetParent = targetItem?.dataset?.parent ? Number(targetItem.dataset.parent) : null;
    const dragParent = dragState.parentId;

    if (wasChild && targetParent && dragParent === targetParent) {
      // Reorder within the same group
      const children = peState.childrenCache?.[dragParent];
      if (children) {
        const ids = children.map(c => c.id);
        const fromIdx = ids.indexOf(dragId);
        const toIdx = ids.indexOf(targetId);
        if (fromIdx !== -1 && toIdx !== -1) {
          ids.splice(fromIdx, 1);
          const newToIdx = ids.indexOf(targetId);
          const insertIdx = zone === 'above' ? newToIdx : newToIdx + 1;
          ids.splice(insertIdx, 0, dragId);
          await promptRequest('/prompts/reorder', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids })
          });
        }
      }
    } else {
      // If dragged item is a child, ungroup it first
      if (wasChild) {
        try {
          await promptRequest(`/prompts/${dragId}/parent`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ parent_id: null })
          });
        } catch (err) { toast('Failed to ungroup: ' + err.message, { type: 'error', key: 'prompts-ungroup-failed' }); }
        // Reload to get updated top-level list with the newly ungrouped item
        const prompts = await promptRequest('/prompts');
        if (!Array.isArray(prompts)) throw new Error('Prompt list is temporarily unavailable');
        peState.prompts = prompts;
      }
      const ids = peState.prompts.map(p => p.id);
      const fromIdx = ids.indexOf(dragId);
      const toIdx = ids.indexOf(targetId);
      if (fromIdx !== -1 && toIdx !== -1) {
        ids.splice(fromIdx, 1);
        const newToIdx = ids.indexOf(targetId);
        const insertIdx = zone === 'above' ? newToIdx : newToIdx + 1;
        ids.splice(insertIdx, 0, dragId);
        await promptRequest('/prompts/reorder', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids })
        });
      }
      if (wasChild) toast('Prompt ungrouped', { type: 'info' });
    }
    await loadPrompts();
    }
  } catch (error) {
    showPromptActionError('Could not move prompt', error);
  } finally {
    endDragVisual();
    hiddenRows.forEach((row) => { row.style.display = ''; });
    document.querySelectorAll('.prompt-group-creating').forEach((row) => row.remove());
    document.querySelectorAll('.drag-over-above, .drag-over-below, .drag-group').forEach((el) => {
      el.classList.remove('drag-over-above', 'drag-over-below', 'drag-group');
    });
    hideUngroupZone();
    dragState = null;
  }
}

function startDragVisual(el, e) {
  el.style.opacity = '0.4';

  const ghost = document.createElement('div');
  ghost.className = 'drag-ghost';
  ghost.textContent = el.querySelector('.prompt-title')?.textContent || 'Prompt';
  ghost.style.cssText = `
    position: fixed; top: ${e.clientY - 15}px; left: ${e.clientX - 15}px; z-index: 9999;
    background: var(--bg-lighter); color: var(--fg); border: 1px solid var(--accent);
    padding: 6px 12px; border-radius: 6px; font-size: 11px; font-weight: 500;
    pointer-events: none; box-shadow: 0 4px 12px rgba(0,0,0,0.3);
    max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  `;
  document.body.appendChild(ghost);
  dragState.ghost = ghost;

  // Only show ungroup zone when dragging a child item
  if (dragState.isChild) {
    const uz = document.querySelector('.ungroup-drop-zone');
    if (uz) uz.classList.add('visible');
  }
}

function endDragVisual() {
  if (!dragState) return;
  if (dragState.el) dragState.el.style.opacity = '';
  if (dragState.ghost) dragState.ghost.remove();
}

function getDragZone(e, item) {
  const rect = item.getBoundingClientRect();
  const pct = (e.clientY - rect.top) / rect.height;
  if (pct < 0.25) return 'above';
  if (pct > 0.75) return 'below';
  return 'group';
}

async function ungroupPrompt(id) {
  await fetch(API(`/prompts/${id}/parent`), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent_id: null })
  });
  await loadPrompts();
}

function hideUngroupZone() {
  const uz = document.querySelector('.ungroup-drop-zone');
  if (uz) uz.classList.remove('visible', 'drag-over');
}

if (!peState.childrenCache) peState.childrenCache = {};

async function toggleGroup(parentId) {
  return _pePreferences.toggleGroup(parentId);
}

function selectFolder(id) {
  peState.currentFolderId = id;
  renderFolderTree();
  loadPrompts();
}

function shouldPreserveActivePromptEditor(id) {
  if (String(peState.currentPromptId || '') !== String(id || '')) return false;
  const editor = document.getElementById('pe-editor');
  if (!editor) return false;
  const statusText = document.getElementById('pe-status-saved')?.textContent || '';
  const editorFocused = document.activeElement === editor || editor.contains(document.activeElement);
  const editorDirty = !!peState.saveTimeout || /^Unsaved\b/.test(statusText);
  const pickerOwnsEditor = _slashPickerVisible && _slashTriggerEl === editor;
  return editorFocused || editorDirty || pickerOwnsEditor;
}

async function openPrompt(id) {
  const openSeq = ++_openPromptSeq;
  return _peContentLifetime.openEditorPrompt(id, openSeq, () => _openPromptSeq);
}

function getOpenPromptGeneration() {
  return _openPromptSeq;
}

async function renderChildrenPanel(parentId) {
  const wrapper = document.getElementById('pe-editor-wrapper');
  if (!wrapper) return;
  let panel = document.getElementById('pe-children-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'pe-children-panel';
    wrapper.appendChild(panel);
  }
  panel.innerHTML = '<div class="children-panel-loading"><span class="spinner"></span> Loading sub-prompts...</div>';
  try {
    const res = await fetch(API(`/prompts/${parentId}/children`));
    const children = await res.json();
    if (!children.length) { panel.remove(); return; }
    const header = `<div class="children-panel-header">
      <span class="children-panel-title">Sub-prompts (${children.length})</span>
      <span class="children-panel-hint">This is a composite prompt. When sent, all sub-prompts below are included.</span>
    </div>`;
    const items = children.map((c, i) => {
      const content = escHtml((c.content || '').trim()).substring(0, 300);
      return `<div class="children-panel-item" onclick="PE.openPrompt(${c.id})">
        <div class="children-panel-item-num">${i + 1}</div>
        <div class="children-panel-item-body">
          <div class="children-panel-item-title">${escHtml(c.title || 'Untitled')}</div>
          <div class="children-panel-item-preview">${content}${(c.content || '').length > 300 ? '...' : ''}</div>
        </div>
      </div>`;
    }).join('');
    panel.innerHTML = header + '<div class="children-panel-list">' + items + '</div>';
  } catch (e) {
    panel.innerHTML = '<div class="children-panel-loading" style="color:var(--red)">Failed to load sub-prompts</div>';
  }
}

async function createNewPrompt() {
  try {
    const data = await promptRequest('/prompts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'New Prompt', content: '', content_html: '', folder_id: peState.currentFolderId, context_type: 'general' }),
    });
    if (data.id) {
      await loadPrompts();
      await openPrompt(data.id);
      return data.id;
    }
  } catch (error) {
    showPromptActionError('Could not create prompt', error);
  }
  return null;
}

async function createChildPrompt(parentId) {
  const preferenceOwner = ensurePePreferenceOwner();
  // Inherit starred status from parent
  const parent = peState.prompts.find(p => p.id === parentId);
  const starred = parent?.starred ? 1 : 0;
  // Create a new prompt as a child of parentId
  try {
    const data = await promptRequest('/prompts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'New Sub-Prompt', content: '', content_html: '', folder_id: peState.currentFolderId, context_type: 'general', parent_id: parentId, starred }),
    });
    if (data.id) {
      // Expand the parent group so the new child is visible
      if (preferenceOwner?.isCurrent()) {
        if (!peState.expandedGroups) peState.expandedGroups = new Set();
        peState.expandedGroups.add(parentId);
        writePePreference(preferenceOwner, 'pe_expanded_groups', JSON.stringify([...peState.expandedGroups]));
      }
      await loadPrompts();
      await openPrompt(data.id);
      return data.id;
    }
  } catch (error) {
    showPromptActionError('Could not create sub-prompt', error);
  }
  return null;
}

function saveCurrentPrompt(context = null) {
  return _peContentLifetime.saveEditorPrompt(context);
}

function scheduleAutoSave() {
  return _peContentLifetime.scheduleEditorAutosave();
}

function onTitleChange() {
  const title = document.getElementById('pe-prompt-title-input').value;
  if (peState.currentPromptId) {
    const p = peState.prompts.find(p => p.id === peState.currentPromptId);
    if (p) p.title = title;
    const el = document.querySelector(`#pe-prompt-list .prompt-item[data-id="${peState.currentPromptId}"] .prompt-title`);
    if (el) el.textContent = title || 'Untitled';
  }
  scheduleAutoSave();
}
function onContextTypeChange() { scheduleAutoSave(); }

function renderTags() {
  const container = document.getElementById('pe-tags-input');
  const input = document.getElementById('pe-tag-input');
  container.innerHTML = '';
  for (const tag of peState.tags) {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.innerHTML = `${escHtml(tag)} <span class="tag-remove" onclick="PE.removeTag('${escHtml(tag).replace(/'/g, '&#39;')}')">&times;</span>`;
    container.appendChild(chip);
  }
  container.appendChild(input);
}

function onTagKeydown(e) {
  if (e.key === 'Enter') {
    const val = e.target.value.trim();
    if (val && !peState.tags.includes(val)) {
      peState.tags.push(val); e.target.value = '';
      renderTags(); scheduleAutoSave();
    }
  }
}

function removeTag(tag) {
  peState.tags = peState.tags.filter(t => t !== tag);
  renderTags(); scheduleAutoSave();
}

function toggleStar() {
  peState.starred = !peState.starred;
  document.getElementById('pe-star-btn').innerHTML = peState.starred ? '&#9733;' : '&#9734;';
  document.getElementById('pe-star-btn').style.color = peState.starred ? 'var(--yellow)' : '';
  scheduleAutoSave();
  // Propagate starred status to children
  const pid = peState.currentPromptId;
  const children = pid && peState.childrenCache ? peState.childrenCache[pid] : null;
  if (children && children.length) {
    const val = peState.starred ? 1 : 0;
    for (const c of children) {
      const previous = c.starred;
      c.starred = val;
      promptRequest(`/prompts/${c.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ starred: val }),
      }).catch((error) => {
        c.starred = previous;
        showPromptActionError(`Could not update ${c.title || 'sub-prompt'}`, error);
        renderPromptList();
      });
    }
  }
}

// ============================================================
// Version History
// ============================================================
async function toggleVersions() {
  peState.versionPanelOpen = !peState.versionPanelOpen;
  document.getElementById('pe-version-panel').classList.toggle('active', peState.versionPanelOpen);
  if (peState.versionPanelOpen && peState.currentPromptId) {
    try {
      renderVersions(await promptRequest(`/prompts/${peState.currentPromptId}/versions`));
    } catch (error) {
      peState.versionPanelOpen = false;
      document.getElementById('pe-version-panel').classList.remove('active');
      showPromptActionError('Could not load version history', error);
    }
  }
}

function renderVersions(versions) {
  const list = document.getElementById('pe-version-list');
  peState._versions = versions || [];
  if (!versions.length) { list.innerHTML = '<div style="padding:12px;font-size:12px;color:var(--fg-dim)">No versions yet.</div>'; return; }
  list.innerHTML = versions.map(v => `<div class="version-item" onclick="PE.previewVersion(${v.id})">
    <span class="v-num">v${v.version}</span>
    <span class="v-date">${new Date(v.created_at).toLocaleString()}</span>
    <div class="v-msg">${escHtml(v.message || '')}</div>
    <div style="display:flex;gap:6px;margin-top:4px">
      <button class="btn small" onclick="event.stopPropagation();PE.diffVersion(${v.id})">Diff</button>
      <button class="btn small" onclick="event.stopPropagation();PE.restoreVersion(${v.id})">Restore</button>
    </div>
  </div>`).join('');
}

// Side-by-side diff of a past version against the current editor content.
function diffVersion(versionId) {
  const v = (peState._versions || []).find(x => x.id === versionId);
  if (!v) return;
  const D = window.PromptDiff;
  if (!D) return;
  // Compare markdown-to-markdown via the same converter so paragraph spacing
  // matches and the diff reflects real content changes, not formatting noise.
  const oldText = v.content_html ? htmlToMarkdown(v.content_html) : (v.content || '');
  const newText = getPromptMarkdownText();
  const ops = D.diffLines(oldText, newText);
  const stats = D.diffStats(ops);

  let leftNo = 0, rightNo = 0;
  const rows = ops.map(op => {
    const cls = op.type;
    const lnum = op.type === 'add' ? '' : (++leftNo);
    const rnum = op.type === 'del' ? '' : (++rightNo);
    const leftCell = op.type === 'add' ? '' : D.escapeHtml(op.text);
    const rightCell = op.type === 'del' ? '' : D.escapeHtml(op.text);
    const sign = op.type === 'del' ? '-' : (op.type === 'add' ? '+' : ' ');
    return `<tr class="pe-diff-${cls}"><td class="pe-diff-gutter">${lnum}</td><td class="pe-diff-side left">${op.type === 'add' ? '' : `<span class="pe-diff-sign">${sign}</span>${leftCell}`}</td><td class="pe-diff-gutter">${rnum}</td><td class="pe-diff-side right">${op.type === 'del' ? '' : `<span class="pe-diff-sign">${sign}</span>${rightCell}`}</td></tr>`;
  }).join('');

  const overlay = document.createElement('div');
  overlay.className = 'pe-fill-overlay';
  overlay.id = 'pe-diff-overlay';
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
  overlay.innerHTML = `<div class="pe-diff-modal" role="dialog" aria-label="Version diff">
    <div class="pe-diff-head">
      <span class="pe-diff-title">v${v.version} → current</span>
      <span class="pe-diff-stat"><span class="add">+${stats.added}</span> <span class="del">−${stats.removed}</span></span>
      <button class="pe-ff-btn ghost" id="pe-diff-close" style="flex:0 0 auto;padding:5px 12px">Close</button>
    </div>
    <div class="pe-diff-cols"><span>v${v.version}</span><span>Current</span></div>
    <div class="pe-diff-body"><table class="pe-diff-table"><tbody>${rows}</tbody></table></div>
  </div>`;
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);
  overlay.querySelector('#pe-diff-close').addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
}

async function restoreVersion(versionId) {
  if (!confirm('Restore this version? Current changes will be saved as a new version.')) return;
  try {
    await promptRequest(`/prompts/${peState.currentPromptId}/restore`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version_id: versionId }),
    });
    await openPrompt(peState.currentPromptId);
    if (peState.versionPanelOpen) {
      renderVersions(await promptRequest(`/prompts/${peState.currentPromptId}/versions`));
    }
  } catch (error) {
    showPromptActionError('Could not restore version', error);
  }
}

// ============================================================
// Send to Session
// ============================================================
function getPromptMarkdownText() {
  const editor = document.getElementById('pe-editor');
  if (!editor) return '';
  return htmlToMarkdown(_richEditorHtml());
}

async function getComposedPromptText() {
  const currentId = peState.currentPromptId;
  if (!currentId) return getPromptMarkdownText();

  // Check if this prompt is a group parent
  const prompt = peState.prompts.find(p => p.id === currentId);
  if (!prompt || !prompt.child_count || prompt.child_count === 0) {
    return getPromptMarkdownText();
  }

  // Fetch children and compose the full text
  let children;
  try {
    children = await promptRequest(`/prompts/${currentId}/children`);
  } catch (error) {
    showPromptActionError('Could not compose group prompt', error);
    return null;
  }
  if (!children.length) return getPromptMarkdownText();

  // Include parent's own content as preamble if it has any
  const parentContent = getPromptMarkdownText().trim();
  const parts = children.map((child, i) => {
    const title = child.title || 'Untitled';
    const content = (child.content || '').trim();
    return `## ${i + 1}. ${title}\n\n${content}`;
  });

  const childrenText = parts.join('\n\n---\n\n');
  return parentContent ? `${parentContent}\n\n---\n\n${childrenText}` : childrenText;
}

// ============================================================
// Variable fill-in form + dynamic context (Reuse)
// ============================================================
// Compose the prompt text and, if it has {{variables}}, collect their values
// in a fill-in form first. Returns the resolved text, or null if cancelled.
async function _composeResolvedText(actionLabel) {
  const raw = await getComposedPromptText();
  if (raw === null) return null;
  const R = window.PromptReuse;
  const fields = R ? R.parseTemplateFields(raw) : [];
  const hasDynamic = /\{date\}|\{clipboard\}/.test(raw);
  if (!fields.length && !hasDynamic) return raw;
  return openFillForm(raw, fields, { actionLabel });
}

// Modal: one input per field (text or choice dropdown) + dynamic-context note.
// Resolves with the substituted text, or null on cancel.
function openFillForm(text, fields, opts) {
  const o = opts || {};
  const R = window.PromptReuse;
  return new Promise((resolve) => {
    let clipboard = '';
    const overlay = document.createElement('div');
    overlay.className = 'pe-fill-overlay';
    overlay.id = 'pe-fill-overlay';

    const finish = (val) => { overlay.remove(); document.removeEventListener('keydown', onKey, true); resolve(val); };
    const resolve_ = () => {
      const values = {};
      overlay.querySelectorAll('[data-field]').forEach(el => { values[el.dataset.field] = el.value; });
      return R ? R.substituteTemplate(text, values, { now: new Date(), clipboard }) : text;
    };
    const submit = () => finish(resolve_());
    const copy = () => {
      const out = resolve_();
      const done = () => { toast('Copied resolved prompt'); finish(null); };
      CtmClientPlatform.copyText(out).then(done, done); // one writer; never rejects, so `done` always runs
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(null); }
      else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
    };

    const fieldsHtml = fields.map((f, i) => {
      const label = `<label>${escHtml(f.name)}${f.choices ? ' · choices' : ''}</label>`;
      if (f.choices && f.choices.length) {
        const optsHtml = f.choices.map(c => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('');
        return `<div class="pe-ff-field">${label}<select class="pe-ff-input" data-field="${escHtml(f.name)}" ${i === 0 ? 'autofocus' : ''}>${optsHtml}</select></div>`;
      }
      return `<div class="pe-ff-field">${label}<input class="pe-ff-input" type="text" data-field="${escHtml(f.name)}" value="${escHtml(f.default)}" placeholder="{{${escHtml(f.name)}}}" ${i === 0 ? 'autofocus' : ''}></div>`;
    }).join('');

    const dynNote = /\{date\}|\{clipboard\}|@[\w./-]+|!`/.test(text)
      ? `<div class="pe-ff-dyn">Dynamic context auto-filled: ${/\{date\}/.test(text) ? '<code>{date}</code> ' : ''}${/\{clipboard\}/.test(text) ? '<code>{clipboard}</code> ' : ''}${/@[\w./-]+/.test(text) ? '<code>@file</code> ' : ''}${/!`/.test(text) ? '<code>!`cmd`</code>' : ''}<span class="pe-ff-dyn-hint">@file / !\`cmd\` are resolved by the agent</span></div>`
      : '';

    overlay.innerHTML = `<div class="pe-fill-modal" role="dialog" aria-label="Fill in variables">
      <div class="pe-ff-head"><span class="pe-ff-title">Fill in ${fields.length} variable${fields.length === 1 ? '' : 's'}</span><span class="pe-ff-sub">${escHtml(o.promptTitle || '')}</span></div>
      <div class="pe-ff-body">${fieldsHtml || '<div class="pe-ff-nofields">No variables — review the dynamic context below.</div>'}${dynNote}</div>
      <div class="pe-ff-actions">
        <button class="pe-ff-btn ghost" id="pe-ff-cancel">Cancel</button>
        <button class="pe-ff-btn ghost" id="pe-ff-copy">Copy</button>
        <button class="pe-ff-btn primary" id="pe-ff-go">${escHtml(o.actionLabel || 'Continue')} <span class="pe-ff-kbd">${escHtml(CtmClientPlatform.chordLabel('Mod+Enter'))}</span></button>
      </div>
    </div>`;
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) finish(null); });
    document.body.appendChild(overlay);
    overlay.querySelector('#pe-ff-cancel').addEventListener('click', () => finish(null));
    overlay.querySelector('#pe-ff-copy').addEventListener('click', copy);
    overlay.querySelector('#pe-ff-go').addEventListener('click', submit);
    document.addEventListener('keydown', onKey, true);
    const first = overlay.querySelector('[data-field]');
    if (first) { first.focus(); if (first.select) first.select(); }

    // A rejection is a normal outcome on Firefox (a user-confirmed menu, no read permission), so it warns and says the chord instead of staying silent.
    if (/\{clipboard\}/.test(text) && navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(t => { clipboard = t || ''; }).catch((err) => { console.warn('[prompts] {clipboard} preview read was blocked', err); if (typeof toast === 'function') toast('Clipboard read was blocked — press ' + (typeof CtmClientPlatform !== 'undefined' ? CtmClientPlatform.chordLabel('Mod+V') : 'Ctrl+V') + ' to paste', { type: 'info', duration: 2200 }); });
    }
  });
}

// Save the editor selection before dropdown opens (clicking dropdown clears selection)
let savedEditorSelection = null;

function toggleSendDropdown(e) {
  e && e.stopPropagation();
  const dd = document.getElementById('pe-send-dropdown');

  // Save selection BEFORE toggling dropdown (click will clear it)
  const sel = window.getSelection();
  const editor = document.getElementById('pe-editor');
  if (sel.rangeCount > 0 && !sel.isCollapsed && editor && editor.contains(sel.anchorNode)) {
    savedEditorSelection = sel.getRangeAt(0).cloneRange();
  } else {
    savedEditorSelection = null;
  }

  dd.classList.toggle('open');
  if (dd.classList.contains('open')) {
    const search = document.getElementById('pe-send-session-search');
    if (search) search.value = '';
    refreshActiveSessionsList();
    requestAnimationFrame(() => document.getElementById('pe-send-session-search')?.focus());
    document.addEventListener('click', closeSendDropdownOutside, true);
  } else {
    document.removeEventListener('click', closeSendDropdownOutside, true);
  }
}

function closeSendDropdownOutside(e) {
  const wrap = document.getElementById('pe-send-dropdown-wrap');
  if (!wrap.contains(e.target)) {
    closeSendDropdown();
  }
}

// ============================================================
// Editor chrome declutter: selection bubble + "…" overflow menu
// + Details popover. Tiering/visibility/positioning math lives in
// the pure window.PromptEditorChrome module (unit-tested).
// ============================================================

// Floating formatting bubble — shown only on a non-collapsed rich-mode selection.
function updateBubbleFromSelection() {
  const bubble = document.getElementById('pe-bubble-toolbar');
  if (!bubble || !window.PromptEditorChrome) return;
  const editor = document.getElementById('pe-editor');
  const sel = window.getSelection();
  const hasSelection = !!(sel && sel.rangeCount > 0);
  const isCollapsed = !sel || sel.isCollapsed;
  const selectionInEditor = !!(hasSelection && editor && sel.anchorNode && editor.contains(sel.anchorNode));
  const show = window.PromptEditorChrome.shouldShowBubble({
    mode: peState.editorMode,
    hasSelection,
    selectionInEditor,
    isCollapsed,
  });
  if (show) showBubbleToolbar(sel); else hideBubbleToolbar();
}

function showBubbleToolbar(sel) {
  const bubble = document.getElementById('pe-bubble-toolbar');
  if (!bubble) return;
  let rect = null;
  try { rect = sel.getRangeAt(0).getBoundingClientRect(); } catch { rect = null; }
  if (!rect || (rect.width === 0 && rect.height === 0)) { hideBubbleToolbar(); return; }
  // Show first so offset dimensions are measurable for positioning.
  bubble.style.display = 'flex';
  const pos = window.PromptEditorChrome.clampBubblePosition({
    rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width },
    bubbleW: bubble.offsetWidth,
    bubbleH: bubble.offsetHeight,
    viewportW: window.innerWidth,
    viewportH: window.innerHeight,
  });
  bubble.style.left = pos.left + 'px';
  bubble.style.top = pos.top + 'px';
  // Reflect active inline formatting (also catches keyboard shortcuts like Cmd+B).
  try {
    const btns = bubble.querySelectorAll('button.toolbar-btn');
    if (btns[0]) btns[0].classList.toggle('active', document.queryCommandState('bold'));
    if (btns[1]) btns[1].classList.toggle('active', document.queryCommandState('italic'));
    if (btns[2]) btns[2].classList.toggle('active', document.queryCommandState('strikeThrough'));
  } catch {}
}

function hideBubbleToolbar() {
  const bubble = document.getElementById('pe-bubble-toolbar');
  if (bubble) bubble.style.display = 'none';
}

// "…" overflow menu (rare controls) — mirrors the send-dropdown open/close model.
function toggleOverflowMenu(e) {
  e && e.stopPropagation();
  const menu = document.getElementById('pe-overflow-menu');
  if (!menu) return;
  menu.classList.toggle('open');
  if (menu.classList.contains('open')) {
    document.addEventListener('click', closeOverflowOutside, true);
  } else {
    document.removeEventListener('click', closeOverflowOutside, true);
  }
}

function closeOverflowOutside(e) {
  const wrap = document.getElementById('pe-overflow-wrap');
  if (wrap && !wrap.contains(e.target)) {
    document.getElementById('pe-overflow-menu').classList.remove('open');
    document.removeEventListener('click', closeOverflowOutside, true);
  }
}

// Details popover (per-prompt metadata) — same open/close model.
function toggleDetailsPopover(e) {
  e && e.stopPropagation();
  const pop = document.getElementById('pe-details-popover');
  if (!pop) return;
  pop.classList.toggle('open');
  if (pop.classList.contains('open')) {
    document.addEventListener('click', closeDetailsOutside, true);
  } else {
    document.removeEventListener('click', closeDetailsOutside, true);
  }
}

function closeDetailsOutside(e) {
  const wrap = document.getElementById('pe-details-wrap');
  if (wrap && !wrap.contains(e.target)) {
    document.getElementById('pe-details-popover').classList.remove('open');
    document.removeEventListener('click', closeDetailsOutside, true);
  }
}

function refreshActiveSessionsList() {
  const container = document.getElementById('pe-send-active-sessions');
  const count = document.getElementById('pe-send-session-count');
  if (!container) return;
  const sessions = Array.isArray(peState.activeSessions) ? peState.activeSessions : [];
  const query = (document.getElementById('pe-send-session-search')?.value || '').trim().toLowerCase();
  const filtered = query ? sessions.filter(s => _sendSessionSearchText(s).includes(query)) : sessions;
  container.textContent = '';
  if (count) count.textContent = query ? `${filtered.length}/${sessions.length} shown` : `${sessions.length} active`;

  if (sessions.length === 0) {
    _appendSendSessionEmpty(container, 'No active sessions', 'Start a new session or open an existing one first.', '&#128268;');
    return;
  }
  if (filtered.length === 0) {
    _appendSendSessionEmpty(container, 'No matching sessions', 'Try the title, branch, agent, cwd, or PID.', '&#128269;');
    return;
  }
  filtered.forEach(s => container.appendChild(_buildSendSessionItem(s, id => PE.sendToExistingSession(id))));
}

function _sendSessionSearchText(s) {
  return [
    s?.label,
    s?.title,
    s?.id,
    s?.cmd,
    s?.cwd,
    s?.branch,
    s?.provider,
    s?.model, s?.machineName, // fleet: typing a machine name finds its sessions
    s?.pid ? String(s.pid) : '',
  ].filter(Boolean).join(' ').toLowerCase();
}

function _sendSessionIcon(s) {
  const cmd = String(s?.cmd || s?.agent || s?.label || s?.title || '').toLowerCase();
  // the robot glyph follows the one command-word decision.
  const t = window.CtmAgentCommand.detectAgentType(cmd);
  return (t === 'claude' || t === 'memda') ? '&#129302;' : '&#128187;';
}

function _appendSendSessionEmpty(container, title, body, icon) {
  const empty = document.createElement('div');
  empty.className = 'send-dropdown-empty';
  const ico = document.createElement('span');
  ico.className = 'item-icon';
  ico.innerHTML = icon;
  const text = document.createElement('span');
  const strong = document.createElement('strong');
  strong.textContent = title;
  const detail = document.createElement('span');
  detail.textContent = body;
  text.append(strong, detail);
  empty.append(ico, text);
  container.appendChild(empty);
}

function _buildSendSessionItem(s, onSend) {
  const item = document.createElement('div');
  item.className = 'send-dropdown-item';
  item.tabIndex = 0;
  item.title = [s?.label || s?.id, s?.cwd].filter(Boolean).join(' - ');
  const icon = document.createElement('span');
  icon.className = 'item-icon';
  icon.innerHTML = _sendSessionIcon(s);
  const label = document.createElement('span');
  label.className = 'item-label';
  label.textContent = s?.label || (s?.id ? String(s.id).slice(0, 8) : 'Untitled session');
  const meta = document.createElement('span');
  meta.className = 'item-meta';
  meta.textContent = s?.pid ? `PID ${s.pid}` : (s?.cmd || '');
  const send = () => onSend(s.id);
  item.addEventListener('click', send);
  item.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      send();
    }
  });
  item.append(...[icon, label, (typeof machineSessionChipNode === 'function' && machineSessionChipNode(s, s?.id)) || null, meta].filter(Boolean)); // fleet: ◈ chip for a box session
  return item;
}

function onSendSessionSearchKeydown(event) {
  if (event.key === 'Escape') {
    closeSendDropdown();
    event.preventDefault();
    return;
  }
  if (event.key === 'Enter') {
    const first = document.querySelector('#pe-send-active-sessions .send-dropdown-item:not(.disabled)');
    if (first) {
      event.preventDefault();
      first.click();
    }
    return;
  }
  if (event.key === 'ArrowDown') {
    const first = document.querySelector('#pe-send-active-sessions .send-dropdown-item:not(.disabled)');
    if (first) {
      event.preventDefault();
      first.focus();
    }
  }
}

// Use the main page's WebSocket for session management
function wsSend(msg) {
  if (typeof send === 'function') return send(msg);
  if (state?.ws?.readyState === 1) {
    state.ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

function resetSendButton() {
  const sendBtn = document.querySelector('#pe-send-dropdown-wrap .btn-main');
  if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Send'; }
}

async function onSessionCreated(msg) {
  if (!peState.activeSessions.find(s => s.id === msg.id)) {
    peState.activeSessions.push({ id: msg.id, label: msg.label, pid: msg.pid, cmd: msg.cmd || msg.agentType || 'claude', type: msg.sessionType || msg.type || '', cwd: msg.cwd || '' });
  }
  if (peState.pendingPromptSend && peState.pendingPromptSend.sessionId === msg.id) {
    const text = peState.pendingPromptSend.text;
    peState.pendingPromptSend = null;
    const result = await sendTextToSession(msg.id, text, 'prompts-tab');
    trackPromptUsage(msg.id);
    resetSendButton();
    showStatusMessage(result.status === 'sent' ? 'Prompt sent to new session' : 'Prompt needs attention');
    if (typeof window.activateTab === 'function') window.activateTab(msg.id);
  } else { resetSendButton(); }
}

async function sendToNewSession() {
  closeSendDropdown();
  if (peState.pendingPromptSend) { showStatusMessage('Session already being created...'); return; }
  const resolved = await _composeResolvedText('Send to new session');
  if (resolved === null) return; // fill-in form cancelled
  const text = resolved.trim();
  if (!text) { toast('No prompt content to send.', { type: 'warning', key: 'prompts-no-content', rateLimitMs: 0 }); return; }
  const title = document.getElementById('pe-prompt-title-input')?.value || 'Untitled';
  _spawnNewSessionWithText(text, title);
}

// Create a new Claude session and send the given text once it spawns.
function _spawnNewSessionWithText(text, title) {
  if (peState.pendingPromptSend) { showStatusMessage('Session already being created...'); return; }
  const sessionId = crypto.randomUUID();
  ensurePePreferenceOwner();
  const provider = document.getElementById('pe-new-session-provider')?.value || peState.newSessionProvider || 'claude';
  peState.pendingPromptSend = { sessionId, text, provider };
  const sendBtn = document.querySelector('#pe-send-dropdown-wrap .btn-main');
  if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = 'Creating...'; }
  showStatusMessage(`Creating new ${provider === 'codex' ? 'Codex' : 'Claude Code'} session...`);
  var cwd = (typeof window.getLastSessionCwd === 'function') ? window.getLastSessionCwd() : undefined;
  var createMsg = { type: 'create', id: sessionId, cmd: provider, args: [], label: (title || 'Untitled').slice(0, 60) };
  if (cwd) createMsg.cwd = cwd;
  var nsModel = document.getElementById('ns-model');
  if (nsModel && nsModel.value) createMsg.model_id = nsModel.value;
  wsSend(createMsg);
  setTimeout(() => {
    if (peState.pendingPromptSend?.sessionId === sessionId) {
      peState.pendingPromptSend = null; resetSendButton(); showStatusMessage('Session creation timed out');
    }
  }, 15000);
}

async function sendToExistingSession(sessionId) {
  closeSendDropdown();
  const resolved = await _composeResolvedText('Send to session');
  if (resolved === null) return; // fill-in form cancelled
  const text = resolved.trim();
  if (!text) { toast('No prompt content to send.', { type: 'warning', key: 'prompts-no-content', rateLimitMs: 0 }); return; }
  const result = await sendTextToSession(sessionId, text, 'prompts-tab');
  trackPromptUsage(sessionId);
  showStatusMessage(result.status === 'sent' ? 'Prompt sent to session' : 'Prompt needs attention');
  // Switch to the session tab (scrollToBottom is handled by activateTab)
  setTimeout(() => {
    if (typeof window.activateTab === 'function') window.activateTab(sessionId);
  }, 200);
}

// Send text to a PTY session: paste text first, then Enter after a short delay.
// This matches the queue engine pattern and preserves newlines in multi-line prompts.
function sendTextToSession(sessionId, text, source = 'prompts-tab') {
  if (typeof window.clearWaitingState === 'function') window.clearWaitingState(sessionId);
  if (typeof window.submitPrompt !== 'function') {
    return Promise.resolve({ status: 'needs_attention', reason: 'submission_client_unavailable' });
  }
  return window.submitPrompt(sessionId, text, { source });
}

function saveNewSessionProvider(provider) {
  return _pePreferences.saveNewSessionProvider(provider);
}

function restoreNewSessionProvider() {
  return _pePreferences.restoreNewSessionProvider();
}

function closeSendDropdown() {
  document.getElementById('pe-send-dropdown')?.classList.remove('open');
  document.removeEventListener('click', closeSendDropdownOutside, true);
}

async function addCurrentPromptToQueue() {
  closeSendDropdown();
  const promptId = peState.currentPromptId;
  if (!promptId) { toast('No prompt selected', { type: 'warning', key: 'prompts-no-selection', rateLimitMs: 0 }); return; }
  if (typeof qpItems === 'undefined') { toast('Queue builder not loaded', { type: 'warning', key: 'prompts-queue-builder-unavailable', rateLimitMs: 0 }); return; }
  try {
    const res = await fetch(`/api/prompts/${promptId}?token=${state.token}`);
    if (!res.ok) throw new Error('Failed to fetch prompt');
    const prompt = await res.json();
    const text = typeof promptContentToText === 'function'
      ? promptContentToText(prompt)
      : (prompt.content_html ? htmlToMarkdown(prompt.content_html) : (prompt.content || ''));
    qpItems.push({
      type: 'prompt',
      promptId,
      title: prompt.title || 'Untitled',
      text,
      images: (prompt.images || []).map(img => ({
        id: img.id, filename: img.filename, path: img.file_path,
        url: '/api/images/file/' + img.filename,
      })),
    });
    if (typeof saveQpDraft === 'function') saveQpDraft();
    if (typeof renderQpItems === 'function') renderQpItems();
    toast('Added to queue');
  } catch (e) {
    toast('Failed to add to queue: ' + e.message, { type: 'error', key: 'prompts-add-to-queue-failed' });
  }
}

async function trackPromptUsage(sessionId) {
  if (!peState.currentPromptId) return;
  try {
    await fetch(API(`/prompts/${peState.currentPromptId}/usage`), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: sessionId }),
    });
    updateUsageBadge();
  } catch (e) { console.error('Failed to track usage:', e); }
}

async function updateUsageBadge() {
  const wrap = document.getElementById('pe-usage-badge-wrap');
  if (!peState.currentPromptId) { wrap.innerHTML = ''; return; }
  try {
    const res = await fetch(API(`/prompts/${peState.currentPromptId}/usage`));
    const stats = await res.json();
    if (stats.use_count > 0) {
      wrap.innerHTML = `<span class="usage-badge" onclick="PE.showUsageHistory()" title="Click to see session history">
        &#128640; Used ${stats.use_count}x${stats.last_used ? ' &middot; Last: ' + new Date(stats.last_used).toLocaleDateString() : ''}</span>`;
    } else { wrap.innerHTML = ''; }
  } catch { wrap.innerHTML = ''; }
}

async function showUsageHistory() {
  if (!peState.currentPromptId) return;
  try {
    const res = await fetch(API(`/prompts/${peState.currentPromptId}/usage/sessions`));
    const sessions = await res.json();
    if (sessions.length === 0) { toast('No usage history.', { type: 'info' }); return; }
    const lines = sessions.map(s => `${new Date(s.used_at).toLocaleString()} — Session: ${s.session_id.slice(0, 8)}...`).join('<br>');
    toast(lines, { type: 'info', title: 'Usage History', duration: 8000 });
  } catch (e) { toast('Failed to load usage history: ' + e.message, { type: 'error', key: 'prompts-usage-history-failed' }); }
}

function openResourceMap() {
  if (!peState.currentPromptId) {
    toast('No prompt selected', { type: 'warn' });
    return;
  }
  if (typeof window.openResourceMap !== 'function') {
    toast('Context Map is not available in this view', { type: 'warn' });
    return;
  }
  window.openResourceMap('prompt', String(peState.currentPromptId));
}

async function copyPromptText() {
  closeSendDropdown();
  const title = document.getElementById('pe-prompt-title-input')?.value?.trim() || '';
  const body = await getComposedPromptText();
  if (body === null) return;
  const text = title ? `${title}\n\n${body}` : body;
  CtmClientPlatform.copyText(text).then((result) => showStatusMessage(result && result.ok ? 'Copied as text' : 'Copy failed'));
}

function copyPromptMarkdown() {
  closeSendDropdown();
  const title = document.getElementById('pe-prompt-title-input')?.value?.trim() || '';
  const editor = document.getElementById('pe-editor');
  const body = htmlToMarkdown(editor ? editor.innerHTML : '');
  const md = title ? `# ${title}\n\n${body}` : body;
  CtmClientPlatform.copyText(md).then((result) => showStatusMessage(result && result.ok ? 'Copied as markdown' : 'Copy failed'));
}

// Copy current selection (or full prompt) as markdown with local image file paths — for CLI tools like Claude Code
function copySelectionForCLI() {
  closeSendDropdown();
  let html = '';

  // Use the saved selection (captured before dropdown click cleared it)
  if (savedEditorSelection && !savedEditorSelection.collapsed) {
    const container = document.createElement('div');
    container.appendChild(savedEditorSelection.cloneContents());
    html = container.innerHTML;
    savedEditorSelection = null;
  } else {
    // No selection — use full editor content
    const editor = document.getElementById('pe-editor');
    if (editor) html = editor.innerHTML;
  }

  if (!html) {
    showStatusMessage('Nothing to copy', 'warning');
    return;
  }

  const md = htmlToMarkdown(html);
  CtmClientPlatform.copyText(md).then((result) => { if (!result || !result.ok) { showStatusMessage('Copy failed'); return; }
    const hasImages = md.includes('![');
    const isPartial = savedEditorSelection !== null || html.length < (document.getElementById('pe-editor')?.innerHTML?.length || 0);
    showStatusMessage(hasImages ? 'Copied selection with image paths' : 'Copied selection as markdown');
  });
}

function htmlToMarkdown(html) {
  const el = document.createElement('div');
  el.innerHTML = html;
  return _mdNode(el, 0, null).replace(/\n{3,}/g, '\n\n').trim();
}

// Walk DOM tree → markdown string. depth = list nesting level, counter = {n:0} for <ol> numbering.
function _mdNode(node, depth, counter) {
  let out = '';
  for (const c of node.childNodes) {
    if (c.nodeType === 3) { // text
      out += c.textContent.replace(/&nbsp;/g, ' ');
      continue;
    }
    if (c.nodeType !== 1) continue; // skip comments etc
    const tag = c.tagName.toLowerCase();
    const inner = (d, cnt) => _mdNode(c, d !== undefined ? d : depth, cnt !== undefined ? cnt : null);
    switch (tag) {
      case 'br': out += '\n'; break;
      case 'div': {
        const txt = inner(depth);
        out += txt + (txt.endsWith('\n') ? '' : '\n');
        break;
      }
      case 'p': out += inner(depth) + '\n\n'; break;
      case 'h1': out += '# ' + inner() + '\n'; break;
      case 'h2': out += '## ' + inner() + '\n'; break;
      case 'h3': out += '### ' + inner() + '\n'; break;
      case 'strong': case 'b': out += '**' + inner() + '**'; break;
      case 'em': case 'i': out += '*' + inner() + '*'; break;
      case 'code': {
        // Check if wrapped in <pre>
        if (c.parentElement?.tagName === 'PRE') { out += c.textContent; break; }
        out += '`' + inner() + '`';
        break;
      }
      case 's': case 'strike': case 'del': out += '~~' + inner() + '~~'; break;
      case 'blockquote': {
        const bqText = inner(depth).trim();
        out += bqText.split('\n').map(l => '> ' + l).join('\n') + '\n';
        break;
      }
      case 'hr': out += '---\n'; break;
      case 'pre': out += '```\n' + c.textContent + '\n```\n'; break;
      case 'a': {
        const href = c.getAttribute('href') || '';
        const text = inner();
        out += (href && text !== href) ? `[${text}](${href})` : text;
        break;
      }
      case 'img': {
        const src = c.getAttribute('src') || '';
        const filePath = c.getAttribute('data-file-path') || '';
        const f = src.match(/\/api\/images\/file\/(.+?)(?:\?|$)/);
        const name = f ? f[1] : 'image';
        out += `![${name}](${filePath || src})\n`;
        break;
      }
      case 'ol': case 'ul': {
        // If this list has no direct <li> children, it's an editor artifact — pass through
        const hasLi = Array.from(c.children).some(ch => ch.tagName === 'LI');
        if (hasLi) {
          const cnt = tag === 'ol' ? { n: 0 } : null;
          out += inner(depth + 1, cnt);
        } else {
          // Wrapper artifact (e.g. <ol><ol><li>...</li></ol></ol>)
          out += _mdNode(c, depth, counter);
        }
        break;
      }
      case 'li': {
        const indent = '  '.repeat(Math.max(0, depth - 1));
        const prefix = counter ? `${++counter.n}. ` : '- ';
        const content = inner(depth).trim();
        out += indent + prefix + content + '\n';
        break;
      }
      default: out += _mdNode(c, depth, counter); break;
    }
  }
  return out;
}

// ============================================================
// Folders modal
// ============================================================
function createNewFolder() {
  document.getElementById('pe-folder-modal').classList.remove('hidden');
  document.getElementById('pe-folder-name').value = '';
  document.getElementById('pe-folder-name').focus();
}

async function saveFolderModal() {
  const name = document.getElementById('pe-folder-name').value.trim();
  if (!name) return;
  const color = document.getElementById('pe-folder-color').value;
  try {
    await promptRequest('/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, color }),
    });
    closeModal('pe-folder-modal');
    await loadFolders();
  } catch (error) {
    showPromptActionError('Could not create folder', error);
  }
}

// ============================================================
// Conversations
// ============================================================
function peConversationPaneTargetIds(parentContext = null) {
  const ids = ['pe-conv-list'];
  const search = parentContext
    ? parentContext.targets?.['pe-conv-search']
    : document.getElementById('pe-conv-search');
  if (search) ids.push('pe-conv-search');
  return ids;
}

async function loadConversations(parentContext = null) {
  const lifetime = _peContentLifetime;
  const targetIds = peConversationPaneTargetIds(parentContext);
  const action = parentContext?.paneAction === true && parentContext.kind === 'conversationsLoad'
    ? parentContext
    : lifetime.capturePaneActionContext('conversationsLoad', targetIds, parentContext);
  if (!action || !(await lifetime.verifyActionContext(action))) return false;
  const list = action.targets['pe-conv-list'];
  const searchInput = action.targets['pe-conv-search'] || null;
  const makeApiPath = API;
  const requestPaneRead = lifetime.requestPaneRead;
  const renderError = renderPaneError;
  const escape = escHtml;
  const timeAgo = peTimeAgo;
  const retryLoad = loadConversations;

  if (!(await lifetime.verifyActionContext(action))
      || document.getElementById('pe-conv-search') !== searchInput) return false;
  const search = searchInput ? (searchInput.value || '') : '';
  // PE "Search conversations" always asks fleet-wide; without `scope` the bare local array.
  const requestUrl = makeApiPath(`/conversations?limit=100${search ? '&search=' + encodeURIComponent(search) : ''}&scope=fleet`);
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-conv-list') !== list) return false;
  list.innerHTML = '<div class="pe-empty ctm-load-pending" role="status">Loading conversations...</div>';

  if (!(await lifetime.verifyActionContext(action))) return false;
  const result = await requestPaneRead(action, requestUrl, {
    targetId: 'pe-conv-list',
    title: 'Could not load conversations',
    renderError,
    onRetry: () => retryLoad(action),
    isCallerCurrent: () => renderPaneError === renderError && loadConversations === retryLoad,
  });
  if (!result || !(await lifetime.verifyActionContext(action)) || document.getElementById('pe-conv-list') !== list) return false;
  return lifetime.publishConversations(action, result.data, { escape, timeAgo });
}

async function importConversations() {
  const lifetime = _peContentLifetime;
  const action = lifetime.capturePaneActionContext('conversationsImport', peConversationPaneTargetIds());
  if (!action || !(await lifetime.verifyActionContext(action))) return false;
  const list = action.targets['pe-conv-list'];
  const makeApiPath = API;
  const request = lifetime.requestAction;
  const notify = toast;
  const reloadConversations = loadConversations;
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-conv-list') !== list) return false;
  list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--accent)">Importing sessions...</div>';

  let result;
  try {
    if (!(await lifetime.verifyActionContext(action))) return false;
    result = await request(action, makeApiPath('/conversations/import'), { method: 'POST' });
  } catch (error) {
    if (error && error.code === 'private_scope_invalidated') return false;
    if (!(await lifetime.verifyActionContext(action)) || toast !== notify) return false;
    notify('Import failed: ' + error.message, { type: 'error', key: 'prompts-import-failed' });
    return false;
  }
  if (!result || !(await lifetime.verifyActionContext(action)) || document.getElementById('pe-conv-list') !== list) return false;
  if (toast !== notify) return false;
  notify(`Imported ${result.data.imported} sessions.`, { type: 'success' });
  if (!(await lifetime.verifyActionContext(action)) || loadConversations !== reloadConversations) return false;
  reloadConversations(action);
  return true;
}

async function viewConversation(sessionId, machine = '') {
  // a fleet-stamped row is read on the box that owns it (`&machine=`; API adds `?token=`).
  const res = await fetch(API(`/conversations/${sessionId}`) + (machine ? '&machine=' + encodeURIComponent(machine) : ''));
  const conv = await res.json();
  if (conv.error) { toast(conv.error, { type: 'error', key: 'prompts-conversation-load-failed' }); return; }
  const messages = JSON.parse(conv.messages || '[]');
  const modal = document.createElement('div');
  modal.className = 'pe-modal-overlay';
  modal.innerHTML = `<div class="pe-modal" style="max-width:800px;max-height:80vh;overflow-y:auto;">
    <h3 style="margin-bottom:4px">${escHtml(conv.title || conv.session_id.slice(0, 8))}</h3>
    <div style="font-size:11px;color:var(--fg-dim);margin-bottom:12px">${escHtml(conv.project_path || '')} | ${messages.length} messages</div>
    ${messages.map(m => `<div style="margin-bottom:12px;padding:8px;border-radius:6px;background:${m.role === 'user' ? 'var(--bg-lighter)' : 'var(--bg)'};border-left:3px solid ${m.role === 'user' ? 'var(--accent)' : 'var(--green)'}">
      <div style="font-size:10px;color:${m.role === 'user' ? 'var(--accent)' : 'var(--green)'};text-transform:uppercase;margin-bottom:4px">${m.role === 'user' ? 'You' : 'Claude'}</div>
      <div style="font-size:12px;line-height:1.6;white-space:pre-wrap;max-height:300px;overflow-y:auto">${escHtml(m.text || '')}</div>
    </div>`).join('')}
    <div class="btn-row"><button class="btn" onclick="this.closest('.pe-modal-overlay').remove()">Close</button></div>
  </div>`;
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  document.body.appendChild(modal);
}

// ============================================================
// Backups
// ============================================================
async function loadBackups(parentContext = null) {
  const lifetime = _peContentLifetime;
  const targetIds = ['pe-backup-list', 'pe-backup-status'];
  const action = parentContext?.paneAction === true && parentContext.kind === 'backupsLoad'
    ? parentContext
    : lifetime.capturePaneActionContext('backupsLoad', targetIds, parentContext);
  if (!action || !(await lifetime.verifyActionContext(action))) return false;
  const list = action.targets['pe-backup-list'];
  const status = action.targets['pe-backup-status'];
  const makeApiPath = API;
  const requestPaneRead = lifetime.requestPaneRead;
  const renderError = renderPaneError;
  const escape = escHtml;
  const retryLoad = loadBackups;

  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-list') !== list) return false;
  list.innerHTML = '<div class="pe-empty ctm-load-pending" role="status">Loading backups...</div>';
  if (!(await lifetime.verifyActionContext(action))) return false;
  const result = await requestPaneRead(action, makeApiPath('/backups'), {
    targetId: 'pe-backup-list',
    title: 'Could not load backups',
    renderError,
    onRetry: () => retryLoad(action),
    isCallerCurrent: () => renderPaneError === renderError && loadBackups === retryLoad,
  });
  if (!result || !(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-list') !== list) return false;
  return lifetime.publishBackups(action, result.data || {}, { escape });
}

async function createManualBackup() {
  const lifetime = _peContentLifetime;
  const action = lifetime.capturePaneActionContext('backupsMutation', ['pe-backup-list', 'pe-backup-status']);
  if (!action || !(await lifetime.verifyActionContext(action))) return false;
  const status = action.targets['pe-backup-status'];
  const ask = prompt;
  const notify = toast;
  const reloadBackups = loadBackups;
  const makeApiPath = API;
  const request = lifetime.requestAction;
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status) return false;
  const label = ask('Backup label (optional):', 'manual');
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status) return false;
  if (label === null) return false;
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status || !lifetime.claimPaneStatus(action)) return false;
  status.textContent = 'Creating backup...';
  try {
    if (!(await lifetime.verifyActionContext(action))) return false;
    const result = await request(action, makeApiPath('/backups'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: label || 'manual' }),
    });
    if (!result || !(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status) return false;
    const data = result.data || {};
    if (data.error) {
      if (!(await lifetime.verifyActionContext(action)) || toast !== notify) return false;
      notify('Backup failed: ' + data.error, { type: 'error', key: 'prompts-backup-failed' });
    } else {
      if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status || !lifetime.claimPaneStatus(action)) return false;
      status.textContent = `Backup created: ${data.backupName}`;
    }
    if (!(await lifetime.verifyActionContext(action)) || loadBackups !== reloadBackups) return false;
    reloadBackups(action);
    return true;
  } catch (error) {
    if (error && error.code === 'private_scope_invalidated') return false;
    if (!(await lifetime.verifyActionContext(action)) || toast !== notify) return false;
    notify('Backup failed: ' + error.message, { type: 'error', key: 'prompts-backup-failed' });
    return false;
  }
}

async function restoreFromBackup(name) {
  const lifetime = _peContentLifetime;
  const action = lifetime.capturePaneActionContext('backupsMutation', ['pe-backup-list', 'pe-backup-status']);
  if (!action || !(await lifetime.verifyActionContext(action))) return false;
  const selectedName = name;
  const status = action.targets['pe-backup-status'];
  const ask = confirm;
  const notify = toast;
  const makeApiPath = API;
  const request = lifetime.requestAction;
  const wait = lifetime.waitAction;
  const reloadLocation = location;
  const reload = reloadLocation && reloadLocation.reload;
  const actionCurrent = () => name === selectedName && location === reloadLocation
    && reloadLocation?.reload === reload;
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status) return false;
  const accepted = ask(`Restore from backup "${selectedName}"?\n\nA safety snapshot will be created first.`);
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status
      || !actionCurrent() || !accepted) return false;
  if (!(await lifetime.verifyActionContext(action)) || document.getElementById('pe-backup-status') !== status || !lifetime.claimPaneStatus(action)) return false;
  status.textContent = 'Restoring...';
  try {
    if (!(await lifetime.verifyActionContext(action)) || !actionCurrent()) return false;
    const result = await request(action, makeApiPath('/backups/restore'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: selectedName }),
    });
    if (!result || !(await lifetime.verifyActionContext(action)) || !actionCurrent()) return false;
    const data = result.data || {};
    if (data.error) {
      if (!(await lifetime.verifyActionContext(action)) || !actionCurrent() || toast !== notify) return false;
      notify('Restore failed: ' + data.error, { type: 'error', key: 'prompts-restore-failed' });
      return false;
    }
    if (!(await lifetime.verifyActionContext(action)) || !actionCurrent() || toast !== notify) return false;
    notify('Restore successful! Reloading...', { type: 'success' });
    if (!(await lifetime.verifyActionContext(action)) || !actionCurrent()) return false;
    const reloadWait = wait(action, 1500, actionCurrent);
    void reloadWait.then(async shouldReload => {
      if (!shouldReload || !(await lifetime.verifyActionContext(action)) || !actionCurrent()) return false;
      if (reloadLocation.reload !== reload) return false;
      reload.call(reloadLocation);
      return true;
    }).catch(async error => {
      if (error && error.code === 'private_scope_invalidated') return false;
      if (!(await lifetime.verifyActionContext(action)) || !actionCurrent() || toast !== notify) return false;
      notify('Restore failed: ' + error.message, { type: 'error', key: 'prompts-restore-failed' });
      return false;
    });
    return true;
  } catch (error) {
    if (error && error.code === 'private_scope_invalidated') return false;
    if (!(await lifetime.verifyActionContext(action)) || !actionCurrent() || toast !== notify) return false;
    notify('Restore failed: ' + error.message, { type: 'error', key: 'prompts-restore-failed' });
    return false;
  }
}

async function deleteBackupItem(name) {
  const lifetime = _peContentLifetime;
  const action = lifetime.capturePaneActionContext('backupsMutation', ['pe-backup-list', 'pe-backup-status']);
  if (!action || !(await lifetime.verifyActionContext(action))) return false;
  const selectedName = name;
  const ask = confirm;
  const reportError = showPromptActionError;
  const reloadBackups = loadBackups;
  const makeApiPath = API;
  const request = lifetime.requestAction;
  if (!(await lifetime.verifyActionContext(action))) return false;
  const accepted = ask(`Delete backup "${selectedName}"?`);
  if (!(await lifetime.verifyActionContext(action)) || name !== selectedName || !accepted) return false;
  try {
    if (!(await lifetime.verifyActionContext(action)) || name !== selectedName) return false;
    const result = await request(action, makeApiPath(`/backups/${encodeURIComponent(selectedName)}`), { method: 'DELETE' });
    if (!result || !(await lifetime.verifyActionContext(action)) || name !== selectedName) return false;
    if (!(await lifetime.verifyActionContext(action)) || loadBackups !== reloadBackups) return false;
    await reloadBackups(action);
    return await lifetime.verifyActionContext(action) && name === selectedName;
  } catch (error) {
    if (error && error.code === 'private_scope_invalidated') return false;
    if (!(await lifetime.verifyActionContext(action)) || name !== selectedName || showPromptActionError !== reportError) return false;
    reportError('Could not delete backup', error);
    return false;
  }
}

// ============================================================
// View Navigation
// ============================================================
function showView(view) {
  if (view !== 'editor') _flushMdRender();
  peState.currentView = view;
  const views = ['editor', 'conversations', 'backups'];
  for (const v of views) {
    const el = document.getElementById(`pe-view-${v}`);
    if (el) el.style.display = v === view ? 'flex' : 'none';
  }
  if (view === 'conversations') loadConversations();
  if (view === 'backups') loadBackups();
  if (typeof peState.onHashUpdate === 'function') peState.onHashUpdate();
}

// ============================================================
// Utilities
// ============================================================
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }

function peTimeAgo(dateStr) {
  if (!dateStr) return '';
  const seconds = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function showStatusMessage(msg) {
  document.getElementById('pe-status-saved').textContent = msg;
  setTimeout(() => updateStatusBar(), 2500);
}

function updateWordCount(text) {
  if (typeof text !== 'string') text = _currentEditorText();
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  document.getElementById('pe-status-words').textContent = `${words} words`;
  updateTokenMeter(text);
  renderVarBar(text);
}

// ============================================================
// Dual-mode editor: Rich (WYSIWYG, default) + Markdown
// ============================================================
function markdownToHtml(md) {
  let html = '';
  try { html = (typeof marked !== 'undefined') ? marked.parse(md || '') : escHtml(md || ''); }
  catch { html = escHtml(md || ''); }
  return (typeof DOMPurify !== 'undefined') ? DOMPurify.sanitize(html) : html;
}

// Inline {{variable}} chips in the rich editor (#19). The chips are a pure
// display layer: while the editor is focused we strip back to raw {{name}}
// text (so typing/caret behave normally); on blur and on load we re-decorate.
// Every reader of the editor HTML strips defensively, so storage always sees
// plain {{name}} regardless of focus state. strip is idempotent (no-op when
// there are no chips), so calling it everywhere is safe.
function _richVarChipsStrip() {
  const ed = document.getElementById('pe-editor');
  const M = window.PromptEditorModes;
  if (!ed || !M) return;
  const next = M.stripVarChips(ed.innerHTML);
  if (next !== ed.innerHTML) ed.innerHTML = next;
}
function _richVarChipsDecorate() {
  const ed = document.getElementById('pe-editor');
  const M = window.PromptEditorModes;
  if (!ed || !M || peState.editorMode === 'markdown') return;
  if (document.activeElement === ed) return; // never decorate while editing
  const next = M.decorateVarChips(ed.innerHTML);
  if (next !== ed.innerHTML) ed.innerHTML = next;
}
// Read the rich editor's HTML with any chip decoration removed.
function _richEditorHtml() {
  const ed = document.getElementById('pe-editor');
  const M = window.PromptEditorModes;
  if (!ed) return '';
  return M ? M.stripVarChips(ed.innerHTML) : ed.innerHTML;
}

// The text currently being authored, regardless of mode.
function _currentEditorText() {
  if (peState.editorMode === 'markdown') return document.getElementById('pe-md-input')?.value || '';
  return document.getElementById('pe-editor')?.innerText || '';
}

function updateTokenMeter(text) {
  const el = document.getElementById('pe-token-meter');
  if (!el) return;
  const M = window.PromptEditorModes;
  if (typeof text !== 'string') text = _currentEditorText();
  const tokens = M ? M.estimateTokens(text) : 0;
  const chars = text.length;
  el.textContent = `⌽ ${tokens.toLocaleString()} / 200k tokens · ${chars.toLocaleString()} chars`;
  el.classList.toggle('over', tokens > 200000);
}

let _varBarElement = null;
let _varBarSignature = null;

function renderVarBar(text) {
  const bar = document.getElementById('pe-var-bar');
  if (!bar) return;
  const M = window.PromptEditorModes;
  if (typeof text !== 'string') text = _currentEditorText();
  const vars = M ? M.extractTemplateVars(text) : [];
  const signature = vars.join('\u0000');
  if (_varBarElement === bar && _varBarSignature === signature) return;
  _varBarElement = bar;
  _varBarSignature = signature;
  if (!vars.length) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
  bar.style.display = 'flex';
  bar.innerHTML = '<span class="pe-var-bar-label">Variables</span>' +
    vars.map(v => `<span class="pe-var-chip">{{${escHtml(v)}}}</span>`).join('');
}

const MD_RENDER_DELAY_MS = 150;
const _mdRenderFrameOwner = {}; // one pending render frame, coalesced via core/frame-slot.js
let _mdRenderTimer = null;
let _mdRenderSeq = 0;
let _mdPendingText = null;
let _mdRenderedText = null;
let _mdRenderedHtml = '';

function renderMdHighlight(text) {
  const pre = document.getElementById('pe-md-pre');
  const ta = document.getElementById('pe-md-input');
  if (!pre || !ta) return;
  if (typeof text !== 'string') text = ta.value;
  const M = window.PromptEditorModes;
  // Trailing newline keeps the last line visible under the textarea caret.
  pre.innerHTML = (M ? M.highlightMarkdownSource(text) : escHtml(text)) + '\n';
  pre.scrollTop = ta.scrollTop;
  pre.scrollLeft = ta.scrollLeft;
}

function renderMdPreview(text, html) {
  const prev = document.getElementById('pe-md-preview');
  const ta = document.getElementById('pe-md-input');
  if (!prev || !ta) return;
  if (typeof text !== 'string') text = ta.value;
  prev.innerHTML = typeof html === 'string' ? html : markdownToHtml(text);
}

function _renderMdSnapshot(text) {
  text = String(text || '');
  const html = markdownToHtml(text);
  renderMdHighlight(text);
  renderMdPreview(text, html);
  const editorDiv = document.getElementById('pe-editor');
  if (editorDiv) editorDiv.innerHTML = html;
  _mdRenderedText = text;
  _mdRenderedHtml = html;
  return html;
}

function _cancelMdRender() {
  _mdRenderSeq++;
  if (_mdRenderTimer !== null) clearTimeout(_mdRenderTimer);
  cancelOwnerFrame(_mdRenderFrameOwner, '_mdRenderFrame');
  _mdRenderTimer = null;
  _mdPendingText = null;
}

function _scheduleMdRender(text) {
  const seq = ++_mdRenderSeq;
  _mdPendingText = String(text || '');
  if (_mdRenderTimer !== null) clearTimeout(_mdRenderTimer);
  cancelOwnerFrame(_mdRenderFrameOwner, '_mdRenderFrame');
  _mdRenderTimer = setTimeout(() => {
    _mdRenderTimer = null;
    requestOwnerFrame(_mdRenderFrameOwner, '_mdRenderFrame', () => {
      if (seq !== _mdRenderSeq) return;
      const pending = _mdPendingText;
      _mdPendingText = null;
      _renderMdSnapshot(pending);
    });
  }, MD_RENDER_DELAY_MS);
}

function _flushMdRender() {
  if (_mdPendingText === null) {
    return _mdRenderedText === null ? null : _mdRenderedHtml;
  }
  const pending = _mdPendingText;
  _cancelMdRender();
  return _renderMdSnapshot(pending);
}

function onMdInput() {
  // Markdown is the live source; mirror it into #pe-editor so the existing
  // save path (content_html) stays the single contract.
  const text = document.getElementById('pe-md-input')?.value || '';
  updateWordCount(text);
  scheduleAutoSave();
  _scheduleMdRender(text);
}

function setMdSub(sub) {
  return _pePreferences.setMdSub(sub);
}

// Insert text at the caret in whichever editor mode is active.
function _insertIntoEditor(text, selectFrom, selectLen) {
  if (peState.editorMode === 'markdown') {
    const ta = document.getElementById('pe-md-input');
    if (!ta) return;
    ta.focus();
    const s = ta.selectionStart || 0, e = ta.selectionEnd || 0;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    if (selectFrom != null) { ta.selectionStart = s + selectFrom; ta.selectionEnd = s + selectFrom + (selectLen || 0); }
    else { ta.selectionStart = ta.selectionEnd = s + text.length; }
    onMdInput();
  } else {
    const ed = document.getElementById('pe-editor');
    if (!ed) return;
    ed.focus();
    document.execCommand('insertText', false, text); // fires input → autosave
  }
}

// Toolbar inserts: {{variable}}, / snippet (slash picker), @ file (agent-resolved).
function insertVariable() { _insertIntoEditor('{{variable}}', 2, 'variable'.length); }
function insertFileRef() { _insertIntoEditor('@'); }
function insertSnippet() {
  if (peState.editorMode === 'markdown') { _insertIntoEditor('/'); return; }
  const ed = document.getElementById('pe-editor');
  if (!ed) return;
  ed.focus();
  document.execCommand('insertText', false, '/');
  checkSlashTriggerAtCursor(ed);
}

function setEditorMode(mode) {
  return _pePreferences.setEditorMode(mode);
}

// Reflect peState.editorMode/mdSub into the DOM (visibility + active classes).
function applyEditorMode() {
  const md = peState.editorMode === 'markdown';
  const editorDiv = document.getElementById('pe-editor');
  const mdWrap = document.getElementById('pe-md');
  const richTools = document.getElementById('pe-rich-tools');
  const submode = document.getElementById('pe-submode-switch');
  if (editorDiv) editorDiv.style.display = md ? 'none' : '';
  if (mdWrap) mdWrap.style.display = md ? 'flex' : 'none';
  if (richTools) richTools.style.display = md ? 'none' : '';
  // Rich-only overflow controls (lists/indent/quote/codeblock/hr) and the
  // selection bubble have no effect on the markdown <textarea> — hide them there.
  const overflowRich = document.getElementById('pe-overflow-rich');
  if (overflowRich) overflowRich.style.display = md ? 'none' : '';
  if (md) hideBubbleToolbar();
  if (submode) submode.style.display = md ? 'inline-flex' : 'none';
  const richBtn = document.getElementById('pe-mode-rich');
  const mdBtn = document.getElementById('pe-mode-md');
  if (richBtn) richBtn.classList.toggle('active', !md);
  if (mdBtn) mdBtn.classList.toggle('active', md);

  if (md) {
    const sub = peState.mdSub || 'split';
    const edit = document.getElementById('pe-md-edit');
    const prev = document.getElementById('pe-md-preview');
    if (edit) edit.style.display = (sub === 'preview') ? 'none' : '';
    if (prev) prev.style.display = (sub === 'edit') ? 'none' : '';
    ['edit', 'preview', 'split'].forEach(s => {
      const b = document.getElementById('pe-sub-' + s);
      if (b) b.classList.toggle('active', s === sub);
    });
    const text = document.getElementById('pe-md-input')?.value || '';
    if (_mdRenderedText !== text) _renderMdSnapshot(text);
    else {
      renderMdHighlight(text);
      renderMdPreview(text, _mdRenderedHtml);
    }
  } else {
    _richVarChipsDecorate(); // show inline {{var}} chips when idle in rich mode
  }
  updateWordCount();
}

function updateStatusBar() {
  document.getElementById('pe-status-prompt').textContent = peState.currentPromptId
    ? `Prompt #${peState.currentPromptId}` : 'No prompt selected';
}

// ============================================================
// Zoom
// ============================================================
const ZOOM_STEPS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300];
let currentZoom = 100;

function zoomEditor(dir) {
  const idx = ZOOM_STEPS.indexOf(currentZoom);
  if (idx === -1) {
    currentZoom = dir > 0 ? (ZOOM_STEPS.find(z => z > currentZoom) || 300) : ([...ZOOM_STEPS].reverse().find(z => z < currentZoom) || 50);
  } else {
    const next = idx + dir;
    if (next >= 0 && next < ZOOM_STEPS.length) currentZoom = ZOOM_STEPS[next];
  }
  applyZoom();
}

function setZoom(value) { currentZoom = value; applyZoom(); }

function applyZoom(options = {}) {
  const editor = Object.prototype.hasOwnProperty.call(options, 'editorElement') ? options.editorElement : document.getElementById('pe-editor');
  if (editor) editor.style.zoom = currentZoom / 100;
  const sel = Object.prototype.hasOwnProperty.call(options, 'zoomSelect') ? options.zoomSelect : document.getElementById('pe-zoom-select');
  if (sel) sel.value = currentZoom;
  if (options.persist !== false) fetch(API('/settings'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ui_pe_editor_zoom: currentZoom }) }).catch(() => {});
}

// ============================================================
// Font Selection
// ============================================================
const DEFAULT_FONT = "'Courier New', Courier, monospace";

function setEditorFont(fontFamily, options = {}) {
  const editor = Object.prototype.hasOwnProperty.call(options, 'editorElement') ? options.editorElement : document.getElementById('pe-editor');
  if (editor) editor.style.fontFamily = fontFamily;
  const sel = Object.prototype.hasOwnProperty.call(options, 'fontSelect') ? options.fontSelect : document.getElementById('pe-font-select');
  if (sel) sel.value = fontFamily;
  if (options.persist !== false) fetch(API('/settings'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ui_pe_editor_font: fontFamily }) }).catch(() => {});
}

// ============================================================
// Harvest, Patterns, Copilot, Lifecycle
// ============================================================

async function openHarvestModal() {
  const modal = document.getElementById('pe-harvest-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  document.getElementById('pe-harvest-result').style.display = 'none';
  document.getElementById('pe-harvest-progress').style.display = 'none';
  try {
    const res = await fetch(API('/harvest/preview'));
    const d = await res.json();
    document.getElementById('pe-harvest-preview').innerHTML = `
      <div><strong>${escHtml(d.totalSessions || 0)}</strong> sessions (${escHtml(d.totalSizeMB || '0')}MB)</div>
      <div>Date range: ${d.dateRange?.oldest ? new Date(d.dateRange.oldest).toLocaleDateString() : '?'} — ${d.dateRange?.newest ? new Date(d.dateRange.newest).toLocaleDateString() : '?'}</div>
      <div>Modified since last scan: <strong>${escHtml(d.modifiedSinceLastScan || 0)}</strong></div>
      <div>Total harvested: <strong>${escHtml(d.totalHarvested || 0)}</strong> messages</div>
      <div>Last scan: ${escHtml(d.lastScan || 'Never')}</div>
      ${d.projects ? `<div style="margin-top:6px;">Top projects: ${d.projects.slice(0,5).map(p => `${escHtml(p.name)} (${escHtml(p.count)})`).join(', ')}</div>` : ''}`;
  } catch (e) {
    document.getElementById('pe-harvest-preview').textContent = 'Error loading preview: ' + e.message;
  }
}

function closeHarvestModal() {
  document.getElementById('pe-harvest-modal')?.classList.add('hidden');
}

async function runHarvest(scope) {
  const prog = document.getElementById('pe-harvest-progress');
  const result = document.getElementById('pe-harvest-result');
  prog.style.display = 'block';
  prog.textContent = 'Harvesting...';
  result.style.display = 'none';
  try {
    const res = await fetch(API('/harvest'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    });
    const d = await res.json();
    prog.style.display = 'none';
    result.style.display = 'block';
    result.innerHTML = `<strong>Done!</strong> Scanned ${escHtml(d.filesScanned || 0)} of ${escHtml(d.totalFiles || 0)} files. Harvested ${escHtml(d.messagesHarvested || 0)} new messages.`;
  } catch (e) {
    prog.textContent = 'Error: ' + e.message;
  }
}

// --- Prompt Sidekick Panel ---
let _copilotMsgs = [];
let _copilotSuggestionText = '';
let _sidekickSections = { history: true, chat: true };

function toggleCopilotPanel() {
  const panel = document.getElementById('pe-copilot-panel');
  if (!panel) return;
  const visible = panel.style.display === 'flex';
  panel.style.display = visible ? 'none' : 'flex';
  if (!visible) refreshSidekick();
}

function toggleSidekickSection(section) {
  const el = document.getElementById('pe-sidekick-' + section);
  const arrow = document.getElementById('pe-sidekick-' + section + '-arrow');
  if (!el) return;
  _sidekickSections[section] = !_sidekickSections[section];
  el.style.display = _sidekickSections[section] ? '' : 'none';
  if (arrow) arrow.style.transform = _sidekickSections[section] ? '' : 'rotate(-90deg)';
}

function refreshSidekick() {
  loadContextInspector();
  loadSidekickHistory();
  renderCopilotChat();
}

// Section 1: Context Inspector
async function loadContextInspector() {
  const container = document.getElementById('pe-context-entities');
  if (!container) return;
  const text = document.getElementById('pe-editor')?.innerText || '';
  if (text.length < 10) { container.innerHTML = '<span style="color:var(--fg-dim);font-size:11px;">Open a prompt to see detected context</span>'; return; }

  try {
    const res = await fetch(API('/prompt-context'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 1000) }),
    });
    const data = await res.json();

    let html = '';

    // Entities
    if (data.entities && data.entities.length > 0) {
      html += '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px;">';
      for (const e of data.entities) {
        const colors = { file: '#3b82f6', code: '#8b5cf6', concept: '#06b6d4', person: '#f59e0b', tool: '#10b981' };
        const color = colors[e.type] || '#6b7280';
        html += '<span style="display:inline-flex;align-items:center;gap:3px;padding:2px 6px;border-radius:4px;background:' + color + '20;color:' + color + ';font-size:10px;font-weight:500;">' + escHtml(e.name) + '<span style="opacity:0.6;font-size:9px;">' + e.type + '</span></span>';
      }
      html += '</div>';
    }

    // Effectiveness data
    if (data.effectiveness) {
      const eff = data.effectiveness;
      const outcomeColor = eff.avg_outcome > 0.2 ? '#16a34a' : eff.avg_outcome < -0.2 ? '#dc2626' : '#ca8a04';
      html += '<div style="font-size:10px;color:var(--fg-dim);margin-top:4px;">';
      html += '<span style="color:' + outcomeColor + ';font-weight:600;">Effectiveness: ' + (eff.avg_outcome > 0 ? '+' : '') + eff.avg_outcome.toFixed(2) + '</span>';
      html += ' (' + eff.sample_count + ' uses)';
      if (eff.avg_outcome < -0.1) html += ' <span style="color:#dc2626;">— similar prompts had low success</span>';
      html += '</div>';
    }

    // Knowledge triples
    if (data.knowledge && data.knowledge.length > 0) {
      html += '<div style="margin-top:6px;font-size:10px;color:var(--fg-dim);">';
      html += '<div style="font-weight:600;margin-bottom:3px;">Knowledge:</div>';
      for (const k of data.knowledge.slice(0, 5)) {
        const conf = k.confidence ? (' <span style="opacity:0.5;">(' + (k.confidence * 100).toFixed(0) + '%)</span>') : '';
        html += '<div style="padding:1px 0;">' + escHtml(k.subject) + ' <span style="color:var(--accent);">' + escHtml(k.predicate) + '</span> ' + escHtml(k.object) + conf + '</div>';
      }
      html += '</div>';
    }

    // Topics
    if (data.topics && data.topics.length > 0 && data.topics[0] !== 'general') {
      html += '<div style="margin-top:4px;font-size:9px;color:var(--fg-dim);">Topics: ' + data.topics.join(', ') + '</div>';
    }

    if (!html) html = '<span style="color:var(--fg-dim);font-size:11px;">No entities detected</span>';
    container.innerHTML = html;
  } catch {
    container.innerHTML = '<span style="color:var(--fg-dim);font-size:11px;">Context analysis unavailable</span>';
  }
}

// Section 2: History-Informed Suggestions
async function loadSidekickHistory() {
  const container = document.getElementById('pe-sidekick-history');
  if (!container) return;
  const text = document.getElementById('pe-editor')?.innerText || '';
  if (text.length < 20) { container.innerHTML = '<div style="color:var(--fg-dim);font-size:11px;text-align:center;padding:8px;">Write more to see similar prompts</div>'; return; }

  try {
    const res = await fetch(API('/similar?text=' + encodeURIComponent(text.slice(0, 500)) + '&limit=8'));
    const data = await res.json();
    const results = data.results || [];

    // Group near-identical prompts by normalized text
    const grouped = [];
    const seenNorm = new Set();
    for (const r of results) {
      const norm = (r.text || r.fullText || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (seenNorm.has(norm)) continue;
      seenNorm.add(norm);
      grouped.push(r);
    }

    if (grouped.length === 0) {
      container.innerHTML = '<div style="color:var(--fg-dim);font-size:11px;text-align:center;padding:8px;">No similar prompts found</div>';
      return;
    }

    let html = '';
    for (const [i, r] of grouped.entries()) {
      const truncText = escHtml((r.text || '').slice(0, 120));
      const source = r.type === 'library' ? 'Library' : 'History';
      const timeStr = r.at ? peTimeAgo(r.at) : '';
      html += '<div style="padding:6px 8px;margin-bottom:4px;border:1px solid var(--border);border-radius:6px;cursor:pointer;font-size:11px;transition:border-color 0.15s;" onmouseover="this.style.borderColor=\'var(--accent)\'" onmouseout="this.style.borderColor=\'var(--border)\'">';
      html += '<div style="margin-bottom:3px;">' + truncText + '</div>';
      html += '<div style="display:flex;justify-content:space-between;align-items:center;">';
      html += '<span style="font-size:9px;color:var(--fg-dim);">' + source + (timeStr ? ' · ' + timeStr : '') + '</span>';
      // Outcome badge
      if (r.avgOutcome !== undefined) {
        const oc = r.avgOutcome > 0.2 ? '#16a34a' : r.avgOutcome < -0.2 ? '#dc2626' : '#ca8a04';
        const label = r.avgOutcome > 0.2 ? 'effective' : r.avgOutcome < -0.2 ? 'low success' : 'mixed';
        html += '<span style="font-size:9px;padding:1px 4px;border-radius:3px;background:' + oc + '20;color:' + oc + ';margin-left:4px;">' + label + '</span>';
      }
      html += '<button class="btn small pe-sidekick-use" style="font-size:9px;padding:1px 6px;" data-sidekick-idx="' + i + '">Use</button>';
      html += '</div></div>';
    }

    // Session trajectory: what typically follows this prompt
    if (grouped.length > 0 && grouped[0].sessionId) {
      try {
        const trajRes = await fetch(API('/session-trajectory?sessionId=' + encodeURIComponent(grouped[0].sessionId) + '&afterIndex=0'));
        const trajData = await trajRes.json();
        if (trajData.trajectory && trajData.trajectory.length > 0) {
          html += '<div style="margin-top:8px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);font-size:10px;">';
          html += '<div style="font-weight:600;color:var(--fg-dim);margin-bottom:4px;">After similar prompts, you typically:</div>';
          for (const t of trajData.trajectory.slice(0, 3)) {
            html += '<div style="padding:2px 0;color:var(--fg-dim);">→ ' + escHtml((t.text || '').slice(0, 80)) + '</div>';
          }
          html += '</div>';
        }
      } catch {}
    }

    container.innerHTML = html; // html is built from escHtml()-escaped user content above
    // Wire up Use buttons via event delegation (avoids XSS from inline onclick with user content)
    for (const btn of container.querySelectorAll('.pe-sidekick-use')) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.sidekickIdx);
        const r = grouped[idx];
        if (r) PE.useSidekickSuggestion(r.text || r.fullText || '');
      });
    }
  } catch {
    container.innerHTML = '<div style="color:var(--fg-dim);font-size:11px;padding:8px;">Error loading suggestions</div>'; // static string, safe
  }
}

function useSidekickSuggestion(text) {
  const editor = document.getElementById('pe-editor');
  if (editor && peState.currentPromptId) {
    editor.innerText = text;
    scheduleAutoSave();
    showStatusMessage('Loaded from history');
  }
}

// Section 3: Copilot Chat
function renderCopilotChat() {
  const content = document.getElementById('pe-copilot-content');
  if (!content) return;
  if (_copilotMsgs.length === 0) {
    content.innerHTML = '<div style="color:var(--fg-dim);text-align:center;padding:20px;font-size:11px;">Ask about your prompt history, patterns, or how to improve your prompts.</div>';
    return;
  }
  content.innerHTML = _copilotMsgs.map(m => '<div style="padding:8px;margin-bottom:6px;border-radius:6px;background:' + (m.role === 'user' ? 'var(--bg-secondary,rgba(255,255,255,0.05))' : 'transparent') + ';font-size:12px;">' +
    '<div style="font-weight:600;margin-bottom:2px;font-size:10px;color:var(--fg-dim);">' + (m.role === 'user' ? 'You' : 'Copilot') + '</div>' +
    '<div>' + escHtml(m.content) + '</div>' +
  '</div>').join('');
  content.scrollTop = content.scrollHeight;
}

async function sendCopilotMsg() {
  const input = document.getElementById('pe-copilot-msg');
  if (!input || !input.value.trim()) return;
  const msg = input.value.trim();
  input.value = '';
  _copilotMsgs.push({ role: 'user', content: msg });
  renderCopilotChat();
  try {
    const res = await fetch(API('/copilot/chat'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: msg, history: _copilotMsgs.slice(0, -1) }),
    });
    const data = await res.json();
    _copilotMsgs.push({ role: 'assistant', content: data.reply || 'No response' });
    renderCopilotChat();
  } catch (e) {
    _copilotMsgs.push({ role: 'assistant', content: 'Error: ' + e.message });
    renderCopilotChat();
  }
}

// Legacy compatibility
function switchCopilotTab(tab) { refreshSidekick(); }
function useFrequentQuestion(el) {
  const textEl = el.querySelector('[data-text]');
  if (!textEl) return;
  useSidekickSuggestion(textEl.dataset.text);
}

// --- Ghost Text Autocomplete (zsh-autosuggestions style) ---
let _ghostDebounce = null;
let _ghostCompletion = ''; // The full completion text
let _ghostAccepting = false;
let _ghostRendering = false;

function getCurrentLinePrefix() {
  const sel = window.getSelection();
  if (!sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const node = range.startContainer;
  if (node.nodeType !== 3) return null;
  const text = node.textContent;
  const offset = range.startOffset;
  // Find start of current line
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const prefix = text.slice(lineStart, offset);
  if (prefix.trim().length < 5) return null;
  return { prefix, node, lineStart, offset };
}

function triggerInlineAc() {
  clearTimeout(_ghostDebounce);
  if (_ghostAccepting) return;
  const info = getCurrentLinePrefix();
  if (!info) { hideGhostText(); return; }
  _ghostDebounce = setTimeout(() => fetchGhostCompletion(info), 300);
}

async function fetchGhostCompletion(info) {
  try {
    const res = await fetch(API('/ghost-complete?prefix=' + encodeURIComponent(info.prefix.slice(-200))));
    const data = await res.json();
    if (data.completion) {
      _ghostCompletion = data.completion;
      renderGhostText();
    } else {
      hideGhostText();
    }
  } catch { hideGhostText(); }
}

function renderGhostText() {
  _ghostRendering = true;
  hideGhostText(); // Remove any existing ghost span
  if (!_ghostCompletion) { _ghostRendering = false; return; }
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  if (!range.collapsed) return;

  const ghost = document.createElement('span');
  ghost.id = 'pe-ghost-text';
  ghost.className = 'ghost-text';
  ghost.textContent = _ghostCompletion;
  ghost.style.cssText = 'color:var(--fg-dim,#565f89);opacity:0.45;pointer-events:none;user-select:none;';
  ghost.setAttribute('contenteditable', 'false');

  // Insert ghost span at cursor position
  range.insertNode(ghost);
  // Move cursor back before the ghost span (so it stays at the original position)
  range.setStartBefore(ghost);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  _ghostRendering = false;
}

function hideGhostText() {
  const ghost = document.getElementById('pe-ghost-text');
  if (ghost) ghost.remove();
  _ghostCompletion = '';
}

function acceptGhostText() {
  const ghost = document.getElementById('pe-ghost-text');
  if (!ghost || !_ghostCompletion) return false;
  const text = _ghostCompletion;
  _ghostAccepting = true;
  ghost.remove();
  _ghostCompletion = '';
  // Insert the completion at cursor
  document.execCommand('insertText', false, text);
  scheduleAutoSave();
  setTimeout(() => { _ghostAccepting = false; }, 50);
  return true;
}

function acceptGhostWord() {
  const ghost = document.getElementById('pe-ghost-text');
  if (!ghost || !_ghostCompletion) return false;
  const text = _ghostCompletion;
  // Extract first word (including leading space)
  const match = text.match(/^(\s*\S+)/);
  if (!match) return acceptGhostText(); // No word boundary, accept all
  const word = match[1];
  const remaining = text.slice(word.length);

  _ghostAccepting = true;
  ghost.remove();
  _ghostCompletion = '';
  // Insert the word
  document.execCommand('insertText', false, word);
  scheduleAutoSave();

  // If there's remaining text, show it as new ghost
  if (remaining.trim().length > 0) {
    _ghostCompletion = remaining;
    setTimeout(() => {
      renderGhostText();
      _ghostAccepting = false;
    }, 50);
  } else {
    setTimeout(() => { _ghostAccepting = false; }, 50);
  }
  return true;
}

function handleInlineAcKeydown(e) {
  const hasGhost = !!document.getElementById('pe-ghost-text');
  if (!hasGhost) return false;

  // Tab: accept full ghost text
  if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    acceptGhostText();
    return true;
  }
  // Ctrl+Right / Cmd+Right: accept one word
  if (e.key === 'ArrowRight' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    acceptGhostWord();
    return true;
  }
  // Escape: dismiss ghost text
  if (e.key === 'Escape') {
    e.preventDefault();
    hideGhostText();
    return true;
  }
  // Any other key: dismiss ghost text and let key work normally
  hideGhostText();
  return false;
}

// Keep backward compatibility aliases
function hideInlineAc() { hideGhostText(); }
function acceptInlineAc() { acceptGhostText(); }

// --- Quality Indicator Dot ---
let _qualityDotTimeout = null;

function updateQualityDot() {
  clearTimeout(_qualityDotTimeout);
  _qualityDotTimeout = setTimeout(async () => {
    const text = document.getElementById('pe-editor')?.innerText || '';
    if (text.length < 5) { setQualityDot('neutral', ''); return; }
    try {
      const res = await fetch(API('/prompt-quality?text=' + encodeURIComponent(text.slice(0, 500))));
      const data = await res.json();
      setQualityDot(data.quality, data.hint);
    } catch { setQualityDot('neutral', ''); }
  }, 800);
}

function setQualityDot(quality, hint) {
  const dot = document.getElementById('pe-quality-dot');
  if (!dot) return;
  const colors = { green: '#16a34a', yellow: '#ca8a04', red: '#dc2626', neutral: '#565f89' };
  dot.style.background = colors[quality] || colors.neutral;
  dot.title = hint || '';
  dot.style.display = quality === 'neutral' ? 'none' : 'inline-block';
}

// --- Command Palette (Cmd+K) ---
let _paletteOpen = false;
let _paletteIdx = 0;
let _paletteItems = [];

function openCommandPalette() {
  if (_paletteOpen) { closeCommandPalette(); return; }
  _paletteOpen = true;
  _paletteIdx = 0;
  _paletteItems = [];

  // Create overlay
  const overlay = document.createElement('div');
  overlay.id = 'pe-command-palette';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:flex-start;justify-content:center;padding-top:15vh;background:rgba(0,0,0,0.5);backdrop-filter:blur(4px);';
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeCommandPalette(); });

  const modal = document.createElement('div');
  modal.style.cssText = 'background:var(--bg-light,#1a1b2e);border:1px solid var(--border);border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,0.5);width:560px;max-height:70vh;display:flex;flex-direction:column;overflow:hidden;';

  // Search input
  const inputWrap = document.createElement('div');
  inputWrap.style.cssText = 'padding:12px 16px;border-bottom:1px solid var(--border);';
  const input = document.createElement('input');
  input.id = 'pe-palette-input';
  input.type = 'text';
  input.placeholder = 'Search prompts, patterns, actions...';
  input.style.cssText = 'width:100%;background:transparent;border:none;outline:none;color:var(--fg);font-size:15px;';
  input.addEventListener('input', () => searchPalette(input.value));
  input.addEventListener('keydown', handlePaletteKeydown);
  inputWrap.appendChild(input);
  modal.appendChild(inputWrap);

  // Results container
  const results = document.createElement('div');
  results.id = 'pe-palette-results';
  results.style.cssText = 'flex:1;overflow-y:auto;padding:8px;';
  results.innerHTML = '<div style="padding:16px;text-align:center;color:var(--fg-dim);font-size:12px;">Loading...</div>';
  modal.appendChild(results);

  // Footer hints (matches the proposal palette: fill & insert / insert raw)
  const foot = document.createElement('div');
  foot.className = 'pe-palette-foot';
  foot.innerHTML = '<span><span class="kbd">↑</span><span class="kbd">↓</span> navigate</span>' +
    '<span><span class="kbd">↵</span> fill &amp; insert</span>' +
    '<span><span class="kbd">' + escHtml(CtmClientPlatform.chordLabel('Alt+Enter')) + '</span> insert raw</span>' + // 
    '<span><span class="kbd">esc</span> close</span>';
  modal.appendChild(foot);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  // Focus input
  setTimeout(() => input.focus(), 50);

  // Load initial results
  searchPalette('');
}

function closeCommandPalette() {
  const overlay = document.getElementById('pe-command-palette');
  if (overlay) overlay.remove();
  _paletteOpen = false;
  _paletteIdx = 0;
  _paletteItems = [];
}

async function searchPalette(query) {
  try {
    const res = await fetch(API('/palette?q=' + encodeURIComponent(query) + '&limit=20'));
    const data = await res.json();
    _paletteItems = data.results || [];
    _paletteIdx = 0;
    renderPaletteResults();
  } catch {
    _paletteItems = [];
    renderPaletteResults();
  }
}

function renderPaletteResults() {
  const container = document.getElementById('pe-palette-results');
  if (!container) return;
  container.textContent = '';

  if (_paletteItems.length === 0) {
    container.innerHTML = '<div style="padding:16px;text-align:center;color:var(--fg-dim);font-size:12px;">No results found</div>';
    return;
  }

  // Group by type and rebuild _paletteItems in visual order
  const groups = {};
  const typeLabels = { pinned: 'Pinned', recent: 'Recent', pattern: 'Patterns', library: 'Library', action: 'Actions' };
  const typeOrder = ['pinned', 'recent', 'pattern', 'library', 'action'];

  for (const item of _paletteItems) {
    const type = item.type || 'other';
    if (!groups[type]) groups[type] = [];
    groups[type].push(item);
  }

  // Rebuild _paletteItems in visual order so index matches keyboard navigation
  const orderedItems = [];
  for (const type of typeOrder) {
    if (groups[type]) orderedItems.push(...groups[type]);
  }
  _paletteItems = orderedItems;

  let globalIdx = 0;
  for (const type of typeOrder) {
    const items = groups[type];
    if (!items || items.length === 0) continue;

    // Section header
    const header = document.createElement('div');
    header.style.cssText = 'padding:4px 8px;font-size:10px;font-weight:600;color:var(--fg-dim);text-transform:uppercase;letter-spacing:0.05em;';
    header.textContent = typeLabels[type] || type;
    container.appendChild(header);

    for (const item of items) {
      const row = document.createElement('div');
      row.dataset.idx = globalIdx;
      const isActive = globalIdx === _paletteIdx;
      row.style.cssText = 'padding:8px 12px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:10px;font-size:13px;' + (isActive ? 'background:var(--accent);color:#1a1b26;' : 'color:var(--fg);');
      row.addEventListener('mouseenter', () => {
        _paletteIdx = parseInt(row.dataset.idx);
        highlightPaletteItem();
      });
      row.addEventListener('click', () => selectPaletteItem(item));

      // Icon
      const icon = document.createElement('span');
      icon.style.cssText = 'font-size:14px;width:20px;text-align:center;flex-shrink:0;';
      icon.textContent = item.icon || '';
      row.appendChild(icon);

      // Title
      const title = document.createElement('span');
      title.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
      title.textContent = (item.title || '').slice(0, 80);
      row.appendChild(title);

      // Source badge
      const badge = document.createElement('span');
      badge.style.cssText = 'font-size:9px;padding:1px 6px;border-radius:4px;flex-shrink:0;' + (isActive ? 'background:rgba(0,0,0,0.2);' : 'background:var(--bg);color:var(--fg-dim);');
      badge.textContent = item.frequency ? `${item.frequency}x` : (typeLabels[type] || type);
      row.appendChild(badge);

      container.appendChild(row);
      globalIdx++;
    }
  }
}

function highlightPaletteItem() {
  const container = document.getElementById('pe-palette-results');
  if (!container) return;
  container.querySelectorAll('[data-idx]').forEach(el => {
    const idx = parseInt(el.dataset.idx);
    const isActive = idx === _paletteIdx;
    el.style.background = isActive ? 'var(--accent)' : '';
    el.style.color = isActive ? '#1a1b26' : 'var(--fg)';
  });
}

function handlePaletteKeydown(e) {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    _paletteIdx = Math.min(_paletteIdx + 1, _paletteItems.length - 1);
    highlightPaletteItem();
    // Scroll into view
    const el = document.querySelector(`#pe-palette-results [data-idx="${_paletteIdx}"]`);
    if (el) el.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    _paletteIdx = Math.max(_paletteIdx - 1, 0);
    highlightPaletteItem();
    const el = document.querySelector(`#pe-palette-results [data-idx="${_paletteIdx}"]`);
    if (el) el.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (_paletteItems[_paletteIdx]) selectPaletteItem(_paletteItems[_paletteIdx], { raw: e.altKey });
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeCommandPalette();
  }
}

// Quick-insert a library/pinned prompt into a new session: fill its variables
// (unless raw), then send. Agent-native @file/!`cmd` pass through.
async function _palettePromptToSession(item, raw) {
  let prompt;
  try { prompt = await fetch(API(`/prompts/${item.id}`)).then(r => r.json()); } catch { return; }
  if (!prompt) return;
  let text = prompt.content_html ? htmlToMarkdown(prompt.content_html) : (prompt.content || '');
  if (!raw) {
    const R = window.PromptReuse;
    const fields = R ? R.parseTemplateFields(text) : [];
    const hasDynamic = /\{date\}|\{clipboard\}/.test(text);
    if (fields.length || hasDynamic) {
      const resolved = await openFillForm(text, fields, { actionLabel: 'Send to new session', promptTitle: prompt.title });
      if (resolved === null) return; // cancelled
      text = resolved;
    }
  }
  if (!text.trim()) { toast('Prompt is empty.', { type: 'warning', key: 'prompts-prompt-empty', rateLimitMs: 0 }); return; }
  _spawnNewSessionWithText(text.trim(), prompt.title);
}

async function selectPaletteItem(item, opts) {
  const raw = !!(opts && opts.raw);
  closeCommandPalette();

  if (item.type === 'action') {
    // Execute built-in action
    switch (item.action) {
      case 'harvest': openHarvestModal(); break;
      case 'detect-patterns': autoTagAllPrompts(); break;
      case 'new-prompt': await createNewPrompt(); break;
      case 'toggle-copilot': toggleCopilotPanel(); break;
    }
    return;
  }

  if (item.type === 'pinned' || item.type === 'library') {
    // Quick-insert: fill variables (unless raw) and send to a new session.
    if (item.id) await _palettePromptToSession(item, raw);
    return;
  }

  if (item.type === 'recent' || item.type === 'pattern') {
    // Load the text into the current editor (or create new prompt)
    const editor = document.getElementById('pe-editor');
    if (editor && peState.currentPromptId) {
      editor.innerText = item.text || item.title || '';
      scheduleAutoSave();
    } else {
      await createNewPrompt();
      const ed = document.getElementById('pe-editor');
      if (ed) { ed.innerText = item.text || item.title || ''; scheduleAutoSave(); }
    }
    return;
  }
}

// --- Copilot Suggestion Display ---
const _copilotDismissedUntil = new Map(); // promptId -> timestamp
const COPILOT_DISMISS_MS = 60 * 60 * 1000; // 1 hour

function showCopilotSuggestion(data) {
  const bar = document.getElementById('pe-copilot-suggestion');
  if (!bar) return;
  _copilotSuggestionText = data.improved || '';
  document.getElementById('pe-copilot-suggestion-text').textContent = data.suggestion || '';
  const qBadge = document.getElementById('pe-copilot-quality');
  if (qBadge) {
    qBadge.textContent = data.quality || '';
    qBadge.style.background = data.quality === 'good' ? '#16a34a' : data.quality === 'vague' ? '#dc2626' : '#ca8a04';
    qBadge.style.color = '#fff';
  }
  bar.style.display = 'block';
}

function toggleCopilotPreview() {
  const preview = document.getElementById('pe-copilot-preview');
  const btn = document.getElementById('pe-copilot-preview-btn');
  if (!preview) return;
  const visible = preview.style.display !== 'none';
  if (visible) {
    preview.style.display = 'none';
    if (btn) btn.textContent = 'Preview';
  } else {
    preview.textContent = _copilotSuggestionText || '(no improved text)';
    preview.style.display = 'block';
    if (btn) btn.textContent = 'Hide Preview';
  }
}

function applyCopilotSuggestion() {
  if (_copilotSuggestionText) {
    const editor = document.getElementById('pe-editor');
    if (editor) { editor.innerText = _copilotSuggestionText; scheduleSave(); }
  }
  hideCopilotSuggestion();
}

function hideCopilotSuggestion() {
  const bar = document.getElementById('pe-copilot-suggestion');
  if (bar) bar.style.display = 'none';
  const preview = document.getElementById('pe-copilot-preview');
  if (preview) preview.style.display = 'none';
}

function dismissCopilotSuggestion() {
  hideCopilotSuggestion();
  // Suppress suggestions for this prompt for 1 hour
  if (peState.currentPromptId) {
    _copilotDismissedUntil.set(peState.currentPromptId, Date.now() + COPILOT_DISMISS_MS);
  }
}

// --- On-Demand Copilot Improvement (Cmd+I) ---
let _improvementPending = false;

async function requestCopilotImprovement() {
  if (_improvementPending) return;
  const editor = document.getElementById('pe-editor');
  if (!editor) return;
  const text = editor.innerText || '';
  if (text.length < 10) { showStatusMessage('Prompt too short to improve'); return; }

  _improvementPending = true;
  showStatusMessage('Copilot is analyzing...');

  try {
    const res = await fetch(API('/copilot/suggest'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 2000), promptId: peState.currentPromptId }),
    });
    const data = await res.json();
    if (data.improved) {
      showImprovementDiff(text, data.improved, data.suggestion || '');
    } else {
      showStatusMessage(data.suggestion || 'No improvement suggested');
    }
  } catch (e) {
    showStatusMessage('Copilot unavailable');
  } finally {
    _improvementPending = false;
  }
}

function showImprovementDiff(original, improved, summary) {
  hideImprovementDiff();

  const wrapper = document.getElementById('pe-editor-wrapper');
  if (!wrapper) return;

  const diffContainer = document.createElement('div');
  diffContainer.id = 'pe-improvement-diff';
  diffContainer.style.cssText = 'border-top:2px solid var(--accent);background:var(--bg-light,#1a1b2e);padding:12px;font-size:12px;max-height:400px;overflow-y:auto;';

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;';

  const labelSpan = document.createElement('span');
  labelSpan.style.cssText = 'font-weight:600;color:var(--accent);';
  labelSpan.textContent = 'Copilot Improvement';

  const summarySpan = document.createElement('span');
  summarySpan.style.cssText = 'font-size:11px;color:var(--fg-dim);';
  summarySpan.textContent = summary || '';

  const leftDiv = document.createElement('div');
  leftDiv.style.cssText = 'display:flex;align-items:center;gap:8px;';
  leftDiv.appendChild(labelSpan);
  leftDiv.appendChild(summarySpan);

  const acceptBtn = document.createElement('button');
  acceptBtn.className = 'btn small primary';
  acceptBtn.textContent = 'Accept';
  acceptBtn.addEventListener('click', () => acceptImprovement());

  const rejectBtn = document.createElement('button');
  rejectBtn.className = 'btn small';
  rejectBtn.textContent = 'Reject';
  rejectBtn.addEventListener('click', () => hideImprovementDiff());

  const rightDiv = document.createElement('div');
  rightDiv.style.cssText = 'display:flex;gap:6px;';
  rightDiv.appendChild(acceptBtn);
  rightDiv.appendChild(rejectBtn);

  header.appendChild(leftDiv);
  header.appendChild(rightDiv);
  diffContainer.appendChild(header);

  const diffContent = document.createElement('div');
  diffContent.style.cssText = 'font-family:monospace;font-size:11px;line-height:1.6;white-space:pre-wrap;';

  const origLines = original.split('\n');
  const improvedLines = improved.split('\n');
  const maxLen = Math.max(origLines.length, improvedLines.length);
  for (let i = 0; i < maxLen; i++) {
    const origLine = origLines[i];
    const impLine = improvedLines[i];
    if (origLine === impLine) {
      const line = document.createElement('div');
      line.style.cssText = 'padding:1px 8px;color:var(--fg-dim);';
      line.textContent = '  ' + (origLine || '');
      diffContent.appendChild(line);
    } else {
      if (origLine !== undefined) {
        const remLine = document.createElement('div');
        remLine.style.cssText = 'padding:1px 8px;background:rgba(220,38,38,0.15);color:#f87171;';
        remLine.textContent = '- ' + origLine;
        diffContent.appendChild(remLine);
      }
      if (impLine !== undefined) {
        const addLine = document.createElement('div');
        addLine.style.cssText = 'padding:1px 8px;background:rgba(22,163,98,0.15);color:#4ade80;';
        addLine.textContent = '+ ' + impLine;
        diffContent.appendChild(addLine);
      }
    }
  }

  diffContainer.appendChild(diffContent);
  wrapper.parentNode.insertBefore(diffContainer, wrapper.nextSibling);
  wrapper.dataset.improvedText = improved;
}

function acceptImprovement() {
  const wrapper = document.getElementById('pe-editor-wrapper');
  const editor = document.getElementById('pe-editor');
  if (!wrapper || !editor) return;

  const improved = wrapper.dataset.improvedText;
  if (improved) {
    editor.innerText = improved;
    delete wrapper.dataset.improvedText;
    scheduleAutoSave();
    showStatusMessage('Improvement applied');
  }
  hideImprovementDiff();
}

function hideImprovementDiff() {
  const diff = document.getElementById('pe-improvement-diff');
  if (diff) diff.remove();
  const wrapper = document.getElementById('pe-editor-wrapper');
  if (wrapper) delete wrapper.dataset.improvedText;
}

// ============================================================
// Slash-Command Picker
//
// Triggers skill autocomplete on either `/` (Claude convention) or `$`
// (Codex convention) so the same compose box works for prompts being sent
// to either CLI. The trigger char is sticky for the lifetime of one
// open dropdown and is preserved when an item is selected, so `$ctm-dev`
// becomes `$ctm-dev ` rather than `/ctm-dev `.
// ============================================================
const _SLASH_TRIGGER_CHARS = ['/', '$'];
function _isSlashTrigger(c) { return _SLASH_TRIGGER_CHARS.indexOf(c) !== -1; }
let _slashPickerVisible = false;
let _slashPickerIdx = 0;
let _slashPickerItems = [];
let _slashTriggerEl = null;
let _slashTriggerChar = '/';
let _slashPickerRequestSeq = 0;
let _slashPickerDebounceTimer = null;
let _slashPickerAbortController = null;
let _slashPickerPendingRequest = null;
const _slashPickerCache = new Map();
const SLASH_PICKER_DEBOUNCE_MS = 150;
let _slashTriggerStartOffset = null;
let _slashTriggerEndOffset = null;
let _slashTriggerTextNode = null;
let _slashTriggerTextStartOffset = null;
let _slashTriggerTextEndOffset = null;
let _slashPickerAnchorCache = null;
const SLASH_PICKER_HEADER_HEIGHT_PX = 28;

function _invalidateSlashPickerAnchor() {
  _slashPickerAnchorCache = null;
}

function _slashPickerAnchorRect(inputEl) {
  if (_slashPickerAnchorCache?.target === inputEl) return _slashPickerAnchorCache.rect;
  let rect = null;
  if (inputEl.isContentEditable) {
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
      const caretRect = selection.getRangeAt(0).getBoundingClientRect();
      if (caretRect && (caretRect.left || caretRect.right || caretRect.top || caretRect.bottom)) {
        rect = caretRect;
      }
    }
  }
  if (!rect) rect = inputEl.getBoundingClientRect();
  const snapshot = {
    left: Number(rect.left || 0),
    right: Number(rect.right || 0),
    top: Number(rect.top || 0),
    bottom: Number(rect.bottom || 0),
  };
  _slashPickerAnchorCache = { target: inputEl, rect: snapshot };
  return snapshot;
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('resize', _invalidateSlashPickerAnchor);
  window.addEventListener('scroll', _invalidateSlashPickerAnchor, true);
}

function _slashAutocompletePath(inputEl, query) {
  const params = new URLSearchParams();
  params.set('q', query || '');
  const agent = inputEl?.dataset?.skillAgent || '';
  const cwd = inputEl?.dataset?.skillCwd || '';
  const mode = inputEl?.dataset?.skillMode || '';
  // A session that runs on another machine
  // has its own skill list — the server reads `sessionId` and swaps in that box's view
  // (server/api-prompts/part-08.js:929-939). The phone and the Term view already send it
  // (public/m/app.js mobileSkillAutocompletePath, public/js/terminal/runtime-09.js:306-318).
  const sessionId = inputEl?.dataset?.skillSessionId || '';
  if (agent) params.set('agent', agent);
  if (cwd) params.set('cwd', cwd);
  if (mode) params.set('mode', mode);
  if (sessionId) params.set('sessionId', sessionId);
  return `/skills/autocomplete?${params.toString()}`;
}

function _renderSlashPicker(inputEl, skills, triggerChar, requestSeq) {
  if (requestSeq !== _slashPickerRequestSeq || _slashTriggerEl !== inputEl || _slashTriggerChar !== triggerChar) return;
  _slashPickerItems = Array.isArray(skills) ? skills : [];
  _slashPickerIdx = 0;
  const picker = document.getElementById('slash-picker');
  if (!picker || _slashPickerItems.length === 0) { hideSlashPicker(); return; }
  // Move picker to body so it's visible even when #prompts-panel is hidden.
  if (picker.parentElement !== document.body) document.body.appendChild(picker);

  const list = document.getElementById('slash-picker-list');
  list.textContent = '';
  _slashPickerItems.forEach((s, i) => {
    const div = document.createElement('div');
    div.className = 'slash-picker-item' + (i === 0 ? ' active' : '');
    div.dataset.idx = i;
    div.onmousedown = (e) => {
      e.preventDefault();
      PE.selectSlashItem(i);
    };
    const nameSpan = document.createElement('span');
    nameSpan.className = 'skill-name';
    nameSpan.textContent = triggerChar + s.name;
    div.appendChild(nameSpan);
    if (s.frequency > 0) {
      const freqSpan = document.createElement('span');
      freqSpan.className = 'skill-freq';
      freqSpan.textContent = s.frequency + 'x';
      div.appendChild(freqSpan);
    }
    if (s.source === 'session') {
      const srcSpan = document.createElement('span');
      srcSpan.className = 'skill-source';
      srcSpan.textContent = 'seen';
      div.appendChild(srcSpan);
    }
    list.appendChild(div);
  });

  // Cache one anchor for the lifetime of an open target. Query rerenders and
  // autocomplete cache hits do not need another layout read.
  const posRect = _slashPickerAnchorRect(inputEl);

  const viewportMargin = 8;
  const gap = 4;
  const viewportWidth = Math.max(0, Number(window.innerWidth || 0));
  const viewportHeight = Math.max(0, Number(window.innerHeight || 0));
  const pickerWidth = Math.max(0, Math.min(340, viewportWidth - viewportMargin * 2));
  const left = Math.max(
    viewportMargin,
    Math.min(Number(posRect.left || 0), viewportWidth - pickerWidth - viewportMargin)
  );
  const spaceAbove = Math.max(0, Number(posRect.top || 0) - gap - viewportMargin);
  const spaceBelow = Math.max(0, viewportHeight - Number(posRect.bottom || 0) - gap - viewportMargin);
  const placeAbove = spaceAbove >= Math.min(300, spaceBelow);
  const availableHeight = placeAbove ? spaceAbove : spaceBelow;
  const pickerMaxHeight = Math.min(300, availableHeight);

  picker.style.display = 'block';
  picker.dataset.owner = inputEl.dataset?.skillPickerOwner || 'prompt';
  picker.style.minWidth = Math.min(260, pickerWidth) + 'px';
  picker.style.maxWidth = pickerWidth + 'px';
  picker.style.maxHeight = pickerMaxHeight + 'px';
  picker.style.left = left + 'px';
  picker.style.top = (placeAbove ? Number(posRect.top || 0) - gap : Number(posRect.bottom || 0) + gap) + 'px';
  picker.style.transform = placeAbove ? 'translateY(-100%)' : '';
  list.style.maxHeight = Math.max(0, pickerMaxHeight - SLASH_PICKER_HEADER_HEIGHT_PX) + 'px';
  list.style.overflowY = 'auto';
  _slashPickerVisible = true;
}

function _performSlashPickerRequest() {
  if (!_slashPickerPendingRequest) return false;
  const pending = _slashPickerPendingRequest;
  _slashPickerPendingRequest = null;
  if (_slashPickerDebounceTimer !== null) clearTimeout(_slashPickerDebounceTimer);
  _slashPickerDebounceTimer = null;
  const cached = _slashPickerCache.get(pending.cacheKey);
  if (cached) {
    _renderSlashPicker(pending.inputEl, cached, pending.triggerChar, pending.requestSeq);
    return true;
  }
  const controller = new AbortController();
  _slashPickerAbortController = controller;
  fetch(pending.cacheKey, { signal: controller.signal })
    .then(r => r.json())
    .then(skills => {
      if (controller !== _slashPickerAbortController ||
          pending.requestSeq !== _slashPickerRequestSeq) return;
      const accepted = Array.isArray(skills) ? skills : [];
      _slashPickerCache.set(pending.cacheKey, accepted);
      _renderSlashPicker(pending.inputEl, accepted, pending.triggerChar, pending.requestSeq);
    })
    .catch(error => {
      if (error?.name === 'AbortError') return;
      console.warn('[slash-picker] autocomplete request failed:', error);
      if (pending.requestSeq === _slashPickerRequestSeq) hideSlashPicker();
    })
    .finally(() => {
      if (_slashPickerAbortController === controller) _slashPickerAbortController = null;
    });
  return true;
}

function _flushSlashPickerRequest() {
  return _performSlashPickerRequest();
}

function showSlashPicker(inputEl, query, triggerChar, triggerStartOffset, triggerEndOffset, triggerTextNode, triggerTextStartOffset, triggerTextEndOffset) {
  query = String(query || '');
  // PE hides on an empty query unless the input opts in through
  // `data-skill-open-on-empty="1"` — the Conv composer does, so a bare `/` opens the list the way the
  // phone's does (public/m/app.js:12048-12051). Every other caller (prompt editor, queue panel, Memda
  // composer) keeps the old "needs one letter" behaviour. The server returns its top list for q=''
  // (server/api-prompts/part-08.js:916-939).
  const openOnEmpty = inputEl?.dataset?.skillOpenOnEmpty === '1';
  if (!query.length && !openOnEmpty) {
    hideSlashPicker();
    return;
  }
  if (!triggerChar) triggerChar = '/';
  if (_slashPickerAbortController) {
    try { _slashPickerAbortController.abort(); }
    catch (error) { console.warn('[slash-picker] failed to abort superseded request:', error); }
    _slashPickerAbortController = null;
  }
  if (_slashPickerDebounceTimer !== null) clearTimeout(_slashPickerDebounceTimer);
  const requestSeq = ++_slashPickerRequestSeq;
  _slashTriggerEl = inputEl;
  _slashTriggerChar = triggerChar;
  _slashTriggerStartOffset = Number.isFinite(triggerStartOffset) ? triggerStartOffset : null;
  _slashTriggerEndOffset = Number.isFinite(triggerEndOffset) ? triggerEndOffset : null;
  _slashTriggerTextNode = triggerTextNode && triggerTextNode.nodeType === Node.TEXT_NODE ? triggerTextNode : null;
  _slashTriggerTextStartOffset = Number.isFinite(triggerTextStartOffset) ? triggerTextStartOffset : null;
  _slashTriggerTextEndOffset = Number.isFinite(triggerTextEndOffset) ? triggerTextEndOffset : null;
  const cacheKey = API(_slashAutocompletePath(inputEl, query));
  _slashPickerPendingRequest = { inputEl, triggerChar, requestSeq, cacheKey };
  if (_slashPickerCache.has(cacheKey)) {
    _performSlashPickerRequest();
    return;
  }
  _slashPickerDebounceTimer = setTimeout(_performSlashPickerRequest, SLASH_PICKER_DEBOUNCE_MS);
}

function hideSlashPicker() {
  if (!_slashPickerVisible &&
      !_slashPickerPendingRequest &&
      !_slashPickerAbortController &&
      !_slashTriggerEl) return;
  _slashPickerRequestSeq++;
  if (_slashPickerDebounceTimer !== null) clearTimeout(_slashPickerDebounceTimer);
  _slashPickerDebounceTimer = null;
  _slashPickerPendingRequest = null;
  if (_slashPickerAbortController) {
    try { _slashPickerAbortController.abort(); }
    catch (error) { console.warn('[slash-picker] failed to abort hidden request:', error); }
    _slashPickerAbortController = null;
  }
  const picker = document.getElementById('slash-picker');
  if (picker) {
    picker.style.display = 'none';
    picker.style.minWidth = '';
    picker.style.maxWidth = '';
    picker.style.maxHeight = '';
    picker.style.transform = '';
    if (picker.dataset.owner && picker.dataset.owner !== 'terminal') delete picker.dataset.owner;
  }
  const list = document.getElementById('slash-picker-list');
  if (list) {
    list.style.maxHeight = '';
    list.style.overflowY = '';
  }
  _invalidateSlashPickerAnchor();
  _slashPickerVisible = false;
  _slashTriggerEl = null;
  _slashTriggerChar = '/';
  _slashTriggerStartOffset = null;
  _slashTriggerEndOffset = null;
  _slashTriggerTextNode = null;
  _slashTriggerTextStartOffset = null;
  _slashTriggerTextEndOffset = null;
}

function hideSlashPickerForElement(el) {
  if (!_slashPickerVisible && _slashTriggerEl !== el) return;
  if (_slashTriggerEl === el) hideSlashPicker();
}

function selectSlashItem(idx) {
  if (!_slashPickerVisible && _slashPickerPendingRequest) {
    _flushSlashPickerRequest();
    return;
  }
  const item = _slashPickerItems[idx];
  if (!item || !_slashTriggerEl) return;
  const el = _slashTriggerEl;
  const triggerChar = _slashTriggerChar || '/';
  const replacement = triggerChar + item.name + ' ';

  if (el.isContentEditable) {
    let replaced = _replaceTextNodeRange(el, _slashTriggerTextNode, _slashTriggerTextStartOffset, _slashTriggerTextEndOffset, replacement);
    if (!replaced) {
      replaced = _replaceContentEditableTextRange(el, _slashTriggerStartOffset, _slashTriggerEndOffset, replacement);
    }
    // Fallback for legacy/simple text-node selections if offsets were unavailable.
    const sel = window.getSelection();
    if (!replaced && sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const node = range.startContainer;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent;
        const cursorPos = range.startOffset;
        const triggerIdx = text.lastIndexOf(triggerChar, cursorPos);
        if (triggerIdx >= 0) {
          node.textContent = text.slice(0, triggerIdx) + replacement + text.slice(cursorPos);
          // Move cursor after the inserted text
          const newRange = document.createRange();
          newRange.setStart(node, triggerIdx + replacement.length);
          newRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(newRange);
          replaced = true;
        }
      }
    }
    // Trigger auto-save for the editor
    if (typeof scheduleAutoSave === 'function') scheduleAutoSave();
  } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    const val = el.value;
    const cursorPos = el.selectionStart;
    const triggerIdx = Number.isFinite(_slashTriggerStartOffset)
      ? _slashTriggerStartOffset
      : val.lastIndexOf(triggerChar, cursorPos);
    const endIdx = Number.isFinite(_slashTriggerEndOffset) ? _slashTriggerEndOffset : cursorPos;
    if (triggerIdx >= 0) {
      el.value = val.slice(0, triggerIdx) + replacement + val.slice(endIdx);
      el.selectionStart = el.selectionEnd = triggerIdx + replacement.length;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  hideSlashPicker();
  el.focus();
}

function onSlashPickerKeydown(e) {
  const plainEnter = e.key === 'Enter' &&
    !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
  if (!_slashPickerVisible) {
    if (_slashPickerPendingRequest &&
        (e.key === 'ArrowDown' || e.key === 'ArrowUp' || plainEnter || e.key === 'Tab')) {
      e.preventDefault();
      _flushSlashPickerRequest();
      return true;
    }
    return false;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    _slashPickerIdx = Math.min(_slashPickerIdx + 1, _slashPickerItems.length - 1);
    _updateSlashPickerHighlight();
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    _slashPickerIdx = Math.max(_slashPickerIdx - 1, 0);
    _updateSlashPickerHighlight();
    return true;
  }
  if (plainEnter || e.key === 'Tab') {
    e.preventDefault();
    selectSlashItem(_slashPickerIdx);
    return true;
  }
  if (e.key === 'Escape') {
    hideSlashPicker();
    return true;
  }
  return false;
}

function _updateSlashPickerHighlight() {
  const items = document.querySelectorAll('#slash-picker-list .slash-picker-item');
  items.forEach((el, i) => el.classList.toggle('active', i === _slashPickerIdx));
  const active = items[_slashPickerIdx];
  if (active?.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
}

// Find the last `/` or `$` trigger in `text`, optionally bounded by `endPos`.
// Returns { idx, char } or { idx: -1 } if neither is present.
function _findLastTrigger(text, endPos) {
  if (typeof endPos !== 'number') endPos = text.length;
  // lastIndexOf accepts an end-of-search index for INPUT/TEXTAREA cursor cases
  // and ignores it harmlessly when we pass text.length.
  const slashIdx = text.lastIndexOf('/', endPos);
  const dollarIdx = text.lastIndexOf('$', endPos);
  const idx = Math.max(slashIdx, dollarIdx);
  if (idx < 0) return { idx: -1, char: '' };
  return { idx, char: idx === dollarIdx ? '$' : '/' };
}

function _contentEditableTextBeforeCursor(el) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer)) return null;
  const beforeRange = range.cloneRange();
  beforeRange.selectNodeContents(el);
  try {
    beforeRange.setEnd(range.startContainer, range.startOffset);
  } catch {
    return null;
  }
  const text = beforeRange.toString();
  return { text, offset: text.length };
}

function _textPositionFromOffset(root, offset) {
  if (!Number.isFinite(offset) || offset < 0) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  let currentOffset = 0;
  let lastNode = null;
  while (node) {
    const textLength = (node.textContent || '').length;
    const nextOffset = currentOffset + textLength;
    if (offset <= nextOffset) {
      return { node, offset: Math.max(0, offset - currentOffset) };
    }
    currentOffset = nextOffset;
    lastNode = node;
    node = walker.nextNode();
  }
  if (lastNode) return { node: lastNode, offset: (lastNode.textContent || '').length };
  return null;
}

function _replaceTextNodeRange(root, node, startOffset, endOffset, replacement) {
  if (!node || node.nodeType !== Node.TEXT_NODE || !root.contains(node)) return false;
  if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset) || startOffset > endOffset) return false;
  const text = node.textContent || '';
  if (endOffset > text.length) return false;
  node.textContent = text.slice(0, startOffset) + replacement + text.slice(endOffset);
  const sel = window.getSelection();
  if (sel) {
    const range = document.createRange();
    range.setStart(node, startOffset + replacement.length);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  return true;
}

function _replaceContentEditableTextRange(root, startOffset, endOffset, replacement) {
  if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset) || startOffset > endOffset) return false;
  const startPos = _textPositionFromOffset(root, startOffset);
  const endPos = _textPositionFromOffset(root, endOffset);
  if (!startPos || !endPos) return false;
  const range = document.createRange();
  range.setStart(startPos.node, startPos.offset);
  range.setEnd(endPos.node, endPos.offset);
  range.deleteContents();
  const textNode = document.createTextNode(replacement);
  range.insertNode(textNode);
  const sel = window.getSelection();
  if (sel) {
    const afterRange = document.createRange();
    afterRange.setStart(textNode, replacement.length);
    afterRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(afterRange);
  }
  return true;
}

// Check if input value contains a `/` or `$` trigger for skill picker.
// Used by callers that pass the full input value (no cursor position).
function checkSlashTrigger(inputEl) {
  const val = inputEl.value || inputEl.textContent || '';
  const t = _findLastTrigger(val);
  if (t.idx < 0) { hideSlashPicker(); return false; }
  // Only trigger if at start of line or preceded by whitespace
  if (t.idx === 0 || /\s/.test(val[t.idx - 1])) {
    const query = val.slice(t.idx + 1);
    showSlashPicker(inputEl, query, t.char, t.idx, val.length);
    return query.length > 0;
  }
  hideSlashPicker();
  return false;
}

// Check slash trigger in contenteditable or textarea using cursor position.
function checkSlashTriggerAtCursor(el) {
  let textBeforeCursor = '';
  let cursorOffset = 0;
  let triggerTextNode = null;
  let triggerTextStartOffset = null;
  let triggerTextEndOffset = null;
  if (el.isContentEditable) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return false;
    const range = sel.getRangeAt(0);
    const node = range.startContainer;
    if (node && node.nodeType === Node.TEXT_NODE) {
      textBeforeCursor = (node.textContent || '').slice(0, range.startOffset);
      cursorOffset = range.startOffset;
      triggerTextNode = node;
    } else {
      const info = _contentEditableTextBeforeCursor(el);
      if (!info) return false;
      textBeforeCursor = info.text;
      cursorOffset = info.offset;
    }
  } else if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    cursorOffset = el.selectionStart || 0;
    textBeforeCursor = el.value.slice(0, cursorOffset);
  }
  const t = _findLastTrigger(textBeforeCursor);
  if (t.idx < 0) { hideSlashPicker(); return false; }
  // Only trigger if at start of line or after whitespace/newline
  if (t.idx > 0 && !/[\s\n]/.test(textBeforeCursor[t.idx - 1])) { hideSlashPicker(); return false; }
  const query = textBeforeCursor.slice(t.idx + 1);
  // Don't trigger if query contains spaces (user moved past the trigger). A BARE trigger opens the
  // list only for an input that opts in (`data-skill-open-on-empty="1"`, the Conv composer)
  // every other caller keeps the old "needs one letter" rule (see showSlashPicker).
  const openOnEmpty = el.dataset?.skillOpenOnEmpty === '1';
  if (/\s/.test(query) || (!query.length && !openOnEmpty)) { hideSlashPicker(); return false; }
  if (triggerTextNode) {
    triggerTextStartOffset = t.idx;
    triggerTextEndOffset = cursorOffset;
  }
  showSlashPicker(el, query, t.char, triggerTextNode ? null : t.idx, triggerTextNode ? null : cursorOffset, triggerTextNode, triggerTextStartOffset, triggerTextEndOffset);
  return true;
}

// ============================================================
// Harvest Stats in Status Bar
// ============================================================
function peBootstrapContext(context) {
  return context || _peContentLifetime.captureBootstrapContext();
}

function loadHarvestStats(context = null) {
  const owner = peBootstrapContext(context);
  return owner ? _peContentLifetime.loadHarvestStats(owner) : Promise.resolve(false);
}

function _timeAgo(date) {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
  return Math.floor(seconds / 86400) + 'd ago';
}

// ============================================================
// Auto-tag prompts
// ============================================================
async function autoTagAllPrompts() {
  try {
    await fetch(API('/prompts/auto-tag'), { method: 'POST' });
    await loadPrompts();
    showStatusMessage('Prompts auto-tagged');
  } catch {}
}

// --- Lifecycle ---
async function onLifecycleChange() {
  if (!peState.currentPromptId) return;
  const select = document.getElementById('pe-lifecycle-select');
  const status = select?.value;
  if (!status) return;
  const prompt = peState.prompts.find((item) => item.id === peState.currentPromptId);
  const previous = prompt?.lifecycle_status || 'draft';
  if (prompt) prompt.lifecycle_status = status;
  try {
    await promptRequest(`/prompts/${peState.currentPromptId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lifecycle_status: status }),
    });
    showStatusMessage('Lifecycle updated');
    await loadPrompts();
  } catch (error) {
    if (prompt) prompt.lifecycle_status = previous;
    if (select) select.value = previous;
    showPromptActionError('Could not update lifecycle', error);
  }
}

// ============================================================
// Init
// ============================================================
function shouldEagerLoadPromptEditorData() {
  const hash = String(window.location.hash || '');
  return hash === '#prompts' || hash.startsWith('#prompts&');
}

function renderPromptListLoading(list = document.getElementById('pe-prompt-list')) {
  if (!list) return;
  list.innerHTML = '<div class="pe-empty ctm-load-pending" role="status">Loading prompts...</div>';
}

function _promptLoadErrorDetail(error) {
  return error?.serverMessage || error?.code || ('HTTP ' + (error?.status || 0));
}

function _promptPanelIsActive() {
  return !document.hidden && !!document.getElementById('prompts-panel')?.classList.contains('active');
}

function schedulePeBootstrapAutoRetry(context) {
  return _peContentLifetime.scheduleBootstrapRetry(context, {
    isActive: _promptPanelIsActive,
    onRetry: retryContext => ensureDataLoaded(retryContext),
  });
}

function invalidateData(resetBackoff = true, context = null) {
  return _peContentLifetime.invalidateBootstrap(resetBackoff, context);
}

function loadPromptEditorSettings(context = null) {
  const owner = peBootstrapContext(context);
  return owner ? _peContentLifetime.loadPromptEditorSettings(owner) : Promise.resolve(false);
}

function loadDomainStatsAndMaybeAutoTag(context = null) {
  const owner = peBootstrapContext(context);
  return owner ? _peContentLifetime.loadDomainStatsAndMaybeAutoTag(owner) : Promise.resolve(false);
}

function ensureDataLoaded(originalContext = null) {
  const bootstrapContext = originalContext || _peContentLifetime.captureBootstrapContext();
  if (!bootstrapContext || !_peContentLifetime.bootstrapCurrent(bootstrapContext)) return Promise.resolve(false);
  if (!originalContext) ensurePePreferenceOwner();
  return _peContentLifetime.ensureBootstrap(async context => {
    if (!(await _peContentLifetime.verifyBootstrap(context)) || !_peContentLifetime.bootstrapCurrent(context)) return false;
    const list = document.getElementById('pe-prompt-list');
    if (!_peContentLifetime.bootstrapCurrent(context)) return false;
    context.promptList = list;
    if (list && document.getElementById('pe-prompt-list') === list) renderPromptListLoading(list);
    loadPromptEditorSettings(context);
    await Promise.all([loadFolders(context), loadPrompts(context)]);
    if (!(await _peContentLifetime.verifyBootstrap(context)) || !_peContentLifetime.bootstrapCurrent(context)) return false;
    loadHarvestStats(context);
    loadPatternSuggestions(context);
    loadDomainStatsAndMaybeAutoTag(context);
    return true;
  }, {
    isActive: _promptPanelIsActive,
    onRetry: retryContext => ensureDataLoaded(retryContext),
    onError(error, context) {
      const pane = context.promptList;
      if (!_peContentLifetime.bootstrapCurrent(context) || !pane
          || document.getElementById('pe-prompt-list') !== pane) return;
      renderPaneError(pane, {
        title: 'Could not load prompts',
        detail: _promptLoadErrorDetail(error),
        onRetry: () => {
          const retryContext = invalidateData(true, context);
          if (retryContext) ensureDataLoaded(retryContext);
        },
      });
      schedulePeBootstrapAutoRetry(context);
    },
  }, bootstrapContext);
}

function init() {
  ensurePePreferenceOwner();
  initEditor();
  restoreNewSessionProvider();

  // Keyboard shortcuts scoped to prompts panel
  document.addEventListener('keydown', (e) => {
    // Only handle if prompts panel is active
    if (!document.getElementById('prompts-panel')?.classList.contains('active')) return;
    if (e.key === 'Escape') {
      if (_paletteOpen) { closeCommandPalette(); return; }
      document.querySelectorAll('#prompts-panel .pe-modal-overlay:not(.hidden)').forEach(m => m.classList.add('hidden'));
      if (document.getElementById('pe-annotation-overlay')?.classList.contains('active')) closeAnnotation();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      saveCurrentPrompt();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'k' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'i' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      requestCopilotImprovement();
      return;
    }
    // Cursor history: Ctrl/Cmd+[ / ] (VS Code style), or Alt+Arrow (browser style)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '[') { e.preventDefault(); navigateCursor(-1); return; }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === ']') { e.preventDefault(); navigateCursor(1); return; }
    if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowLeft') { e.preventDefault(); navigateCursor(-1); return; }
    if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowRight') { e.preventDefault(); navigateCursor(1); return; }
  });

  document.addEventListener('focusout', (e) => {
    const target = e.target;
    const id = target && target.id;
    if (id === 'qp-inline-input' || id === 'qp-edit-input') {
      setTimeout(() => {
        if (document.activeElement !== target) hideSlashPickerForElement(target);
      }, 200);
    }
  });

  // Sync active sessions from main page's WebSocket
  setInterval(() => {
    if (typeof state !== 'undefined' && state.sessions) {
      peState.activeSessions = [];
      for (const [id, s] of state.sessions) {
        const meta = s.meta || {};
        peState.activeSessions.push({ id, label: meta.label || id.slice(0, 8), pid: meta.pid || '', cmd: meta.cmd || 'claude', cwd: meta.cwd || '', machine: meta.machine || '', machineName: meta.machineName || '', machineHealth: meta.machineHealth || '' }); // fleet: box sessions carry their machine
      }
    }
  }, 2000);

  if (shouldEagerLoadPromptEditorData()) ensureDataLoaded();
}

// ============================================================
// Pattern Suggestions
// ============================================================
function loadPatternSuggestions(context = null) {
  const owner = peBootstrapContext(context);
  return owner ? _peContentLifetime.loadPatternSuggestions(owner) : Promise.resolve(false);
}

async function savePatternAsPrompt(patternId) {
  try {
    const patternsRes = await fetch(API('/patterns'));
    const patternsData = await patternsRes.json();
    const pattern = (patternsData.patterns || []).find(p => p.id === patternId);
    if (!pattern) { toast('Pattern not found', { type: 'error', key: 'prompts-pattern-not-found', rateLimitMs: 0 }); return; }
    const text = pattern.example_text || pattern.normalized_text || '';
    const title = text.slice(0, 80) || 'Pattern Prompt';
    const res = await fetch(API('/prompts'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, content: text, content_html: '<p>' + escHtml(text) + '</p>' }),
    });
    const data = await res.json();
    if (data.id) {
      toast('Saved pattern as prompt!', { type: 'success' });
      await loadPrompts();
      await openPrompt(data.id);
    }
  } catch (e) { toast('Failed: ' + e.message, { type: 'error', key: 'prompts-pattern-save-failed' }); }
}

// ============================================================
// Improve & Find Similar
// ============================================================
async function improvePrompt() {
  if (!peState.currentPromptId) { toast('No prompt selected', { type: 'warn' }); return; }
  const btn = document.querySelector('[onclick="PE.improvePrompt()"]');
  if (btn) { btn.disabled = true; btn.textContent = '...'; }
  try {
    const res = await fetch(API('/prompts/improve'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt_id: peState.currentPromptId }),
    });
    const data = await res.json();
    if (data.error) { toast(data.error, { type: 'error', key: 'prompts-improve-failed' }); return; }
    // Show improvement in copilot suggestion area
    const bar = document.getElementById('pe-copilot-suggestion');
    if (bar) {
      bar.style.display = 'block';
      const textEl = document.getElementById('pe-copilot-suggestion-text');
      if (textEl) textEl.textContent = data.suggestion || 'No suggestions available.';
      const qualEl = document.getElementById('pe-copilot-quality');
      if (qualEl) { qualEl.textContent = 'AI Improvement'; qualEl.style.background = 'rgba(125,207,182,0.2)'; qualEl.style.color = 'var(--green)'; }
      const previewEl = document.getElementById('pe-copilot-preview');
      if (previewEl && data.improved_content) {
        previewEl.textContent = data.improved_content;
        previewEl.style.display = 'none';
      }
    }
  } catch (e) {
    toast('Improve failed: ' + e.message, { type: 'error', key: 'prompts-improve-failed' });
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Improve'; }
  }
}

async function findSimilar() {
  if (!peState.currentPromptId) { toast('No prompt selected', { type: 'warn' }); return; }
  const btn = document.querySelector('[onclick="PE.findSimilar()"]');
  if (btn) { btn.disabled = true; btn.textContent = '...'; }
  try {
    // Get current prompt content for search
    const prompt = peState.prompts.find(p => p.id === peState.currentPromptId);
    if (!prompt) return;
    const query = (prompt.title + ' ' + (prompt.content || '')).slice(0, 200);
    const res = await fetch(API(`/prompts/hybrid-search?q=${encodeURIComponent(query)}&limit=10`));
    const data = await res.json();
    const similar = (data.results || []).filter(r => r.id !== peState.currentPromptId).slice(0, 5);
    if (!similar.length) { toast('No similar prompts found', { type: 'info' }); return; }
    // Show results in a modal
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `<div class="modal" style="max-width:500px;">
      <h3 style="margin-bottom:8px;">Similar Prompts</h3>
      <div style="max-height:400px;overflow-y:auto;">
        ${similar.map(s => `<div class="prompt-item" style="cursor:pointer;margin-bottom:4px;" onclick="PE.openPrompt(${s.id});this.closest('.modal-overlay').remove();">
          <div class="prompt-title">${escHtml(s.title)}</div>
          <div class="prompt-meta"><span>${escHtml(s.domain_tags || 'general')}</span>${s._searchScore ? `<span>Score: ${Math.round(s._searchScore * 100)}%</span>` : ''}</div>
        </div>`).join('')}
      </div>
      <div class="btn-row"><button class="btn" onclick="this.closest('.modal-overlay').remove()">Close</button></div>
    </div>`;
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
    document.body.appendChild(modal);
  } catch (e) {
    toast('Find similar failed: ' + e.message, { type: 'error', key: 'prompts-find-similar-failed' });
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Similar'; }
  }
}

// Public API
return {
  init, showView, openPrompt, getOpenPromptGeneration, createNewPrompt, createChildPrompt, createNewFolder,
  ensureLoaded: ensureDataLoaded,
  invalidate: invalidateData,
  refreshIfLoaded: () => {
    const context = _peContentLifetime.loadedBootstrapContext();
    if (context) loadPrompts(context).catch(() => {});
  },
  isLoaded: () => _peContentLifetime.bootstrapLoaded(),
  selectFolder, selectDomain, selectView, selectTag, toggleFavorite, filterPrompts, toggleAiSearch, onSearchInput, onSearchKeydown,
  clearPromptSearch,
  execCmd, insertImage, takeScreenshot, toggleStar, toggleVersions, restoreVersion,
  setEditorMode, setMdSub, diffVersion, insertVariable, insertSnippet, insertFileRef,
  previewVersion: () => {}, // placeholder
  onTitleChange, onContextTypeChange, onTagKeydown, removeTag,
  toggleSendDropdown, refreshActiveSessionsList, onSendSessionSearchKeydown,
  sendToNewSession, sendToExistingSession, saveNewSessionProvider,
  toggleOverflowMenu, toggleDetailsPopover,
  copyPromptText, copyPromptMarkdown, copySelectionForCLI, showUsageHistory, openResourceMap, addCurrentPromptToQueue,
  loadConversations, importConversations, viewConversation,
  loadBackups, createManualBackup, restoreFromBackup, deleteBackupItem,
  saveFolderModal, startRenameFolder, deleteFolderItem,
  onFolderDragStart, onFolderDragOver, onFolderDragLeave, onFolderDrop,
  onPromptMouseDown, ungroupPrompt,
  toggleGroup, toggleLifecycleSection, toggleDomainNavExpanded,
  navigateCursor,
  togglePin, duplicatePrompt, deletePromptItem,
  toggleSelectMode, exitSelectMode, togglePromptSelect, toggleSelectAll, deleteSelected, onSelectClick,
  setAnnotationTool, undoAnnotation, saveAnnotations, closeAnnotation,
  zoomEditor, setZoom, setEditorFont, closeModal,
  onSessionCreated,
  loadPrompts,
  htmlToMarkdown,
  // Harvest, Autocomplete, Copilot, Lifecycle
  openHarvestModal, closeHarvestModal, runHarvest,
  selectAutocomplete, hideAutocomplete,
  acceptInlineAc, hideInlineAc,
  toggleCopilotPanel, switchCopilotTab, sendCopilotMsg,
  useFrequentQuestion, toggleSidekickSection, useSidekickSuggestion,
  applyCopilotSuggestion, dismissCopilotSuggestion, toggleCopilotPreview,
  requestCopilotImprovement, acceptImprovement, hideImprovementDiff,
  onLifecycleChange,
  openCommandPalette, closeCommandPalette,
  // New: slash picker, domain nav, auto-tag, improve, find similar. isSlashPickerOpenFor
  selectSlashItem, hideSlashPicker, checkSlashTriggerAtCursor, onSlashPickerKeydown, isSlashPickerOpenFor: (el) => !!el && _slashTriggerEl === el && (_slashPickerVisible || _slashPickerPendingRequest !== null), autoTagAllPrompts,
  improvePrompt, findSimilar, savePatternAsPrompt,
  getCurrentPromptId: () => peState.currentPromptId,
  get state() { return peState; },
};

})();

if (typeof window !== 'undefined') {
  window.PE = PE;
}
