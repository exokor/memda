'use strict';

// The "Network proxy" card in Setup -> Access, plus the one-line egress chip on the AI Providers page.
//
// It is its own asset because public/js/setup.js is at its file-size freeze (the split-file idiom this
// codebase already uses: setup-repo-trust-card.js, setup-private-services-*.js). index.html loads it
// right after /js/setup.js on the same line (index.html is at its size freeze too), and it hooks
// SETUP.init itself — a classic script that publishes `window.CTMSetupEgress`, requireable from Node
// for its logic tests.
//
// WHAT IT RENDERS. A collapsed access card (an option card beside the Advanced network settings card,
// the grammar every top-level #setup-section-access item follows) with a URL input and a Direct
// toggle, a Detect button that lists verified candidates with the country each one reaches, a Save
// button whose result says "applied now" or "restart CTM to apply", and a read-only line straight
// from GET /api/egress/status: "Model traffic exits from US (1.2.3.4) via proxy". Nothing here decides
// anything: the routes own validation, the write and the check, and this file only shows what they
// answered.
//
// SAFETY. Every server string is written with textContent / createTextNode — never innerHTML — so a
// country or an error message can never become markup. Credentials never come back in full: the status
// route hands over `user:•••@host:port` and this file shows exactly that.
//
// THE OWNER'S HARD RULE: a user with no proxy sees only this passive row. Nothing is fetched until the
// Setup tab (or the AI Providers page) is opened, no check is triggered by a page view, and a refused
// or unreachable route leaves the card in its "unknown" state without disturbing anything else.

(function exposeSetupEgress(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSetupEgress = api;
  // index.html loads this asset right after /js/setup.js, so SETUP exists here and its first init has
  // not run yet.
  if (root && root.SETUP) api.hookSetupInit(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const STATUS_PATH = '/api/egress/status';
  const CHECK_PATH = '/api/egress/check';
  const DETECT_PATH = '/api/egress/detect';
  const PROXY_PATH = '/api/egress/proxy';
  const CARD_ID = 'setup-egress-card';
  const CHIP_ID = 'models-egress-chip';

  /** The two words the Save result may show. */
  function appliedText(applied) {
    return applied === 'live' ? 'applied now' : 'restart CTM to apply';
  }

  /** Chip wording: "Anthropic sees you in US via proxy" / "… in CN, direct". */
  function chipText(status) {
    const check = status && status.check;
    if (!check || !check.ok || !check.loc) return null;
    const mode = check.via === 'proxy' ? 'via proxy' : ', direct';
    return `Anthropic sees you in ${check.loc} ${mode}`;
  }

  /** The read-only Setup line: "Model traffic exits from US (1.2.3.4) via proxy". */
  function egressLineText(status) {
    const check = status && status.check;
    if (!check) return 'Egress not checked yet.';
    if (!check.ok) {
      return check.error === 'egress_proxy_unreachable'
        ? 'Egress check failed: the proxy could not be reached.'
        : 'Egress check failed: the provider trace did not answer.';
    }
    const where = check.ip ? `${check.loc} (${check.ip})` : `${check.loc}`;
    return `Model traffic exits from ${where} ${check.via === 'proxy' ? 'via proxy' : 'direct'}`;
  }

  /** The proxy URL the input should show, from the redacted status (`user:•••@host:port`). */
  function inputValueFor(status) {
    const resolution = status && status.resolution;
    if (!resolution || !resolution.url) return '';
    return resolution.url;
  }

  function isDirect(status) {
    const resolution = status && status.resolution;
    return resolution && resolution.source === 'setting-direct';
  }

  // --- DOM ------------------------------------------------------------------------------------

  function el(doc, tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function buildCard(doc) {
    // The surface is an option card in the Access tab, so it follows that tab's grammar: a closed
    // <details class="setup-access-panel setup-access-card"> keyed by data-access-card, whose summary
    // carries the title. A bare `div.card` here would leave four controls (input, checkbox, Detect,
    // Save) visible while every other Access card is collapsed, and push the tab past the viewport.
    const card = el(doc, 'details', 'setup-access-panel setup-access-card');
    card.id = CARD_ID;
    card.setAttribute('data-access-card', 'egress');
    const summary = el(doc, 'summary');
    const title = el(doc, 'span', 'setup-access-panel-title');
    title.appendChild(el(doc, 'strong', '', 'Network proxy'));
    title.appendChild(el(doc, 'span', 'setup-access-card-intro', 'Send model traffic through an HTTP(S) proxy. Detection only proposes candidates — nothing is applied until you Save.'));
    summary.appendChild(title);
    card.appendChild(summary);
    const body = el(doc, 'div', 'setup-access-panel-body');
    const row = el(doc, 'div', 'input-row');
    row.appendChild(el(doc, 'label', '', 'Proxy URL'));
    const input = el(doc, 'input');
    input.type = 'text';
    input.id = 'setup-egress-url';
    input.placeholder = 'http://127.0.0.1:7890';
    input.autocomplete = 'off';
    input.autocorrect = 'off';
    input.autocapitalize = 'off';
    input.spellcheck = false;
    row.appendChild(input);
    body.appendChild(row);
    const directRow = el(doc, 'div', 'input-row');
    const directLabel = el(doc, 'label', '', 'Direct (no proxy)');
    const direct = el(doc, 'input');
    direct.type = 'checkbox';
    direct.id = 'setup-egress-direct';
    directRow.appendChild(directLabel);
    directRow.appendChild(direct);
    body.appendChild(directRow);
    const buttons = el(doc, 'div', 'btn-row');
    const detect = el(doc, 'button', 'setup-btn setup-btn-secondary', 'Detect');
    detect.type = 'button';
    detect.id = 'setup-egress-detect';
    const save = el(doc, 'button', 'setup-btn setup-btn-primary', 'Save');
    save.type = 'button';
    save.id = 'setup-egress-save';
    buttons.appendChild(detect);
    buttons.appendChild(save);
    // `test-result`, not `error-msg`: both are `display: none` until a class/display says otherwise
    // (the "Error & test result" rule in setup.css), so the outcome is shown through setResult() below.
    const status = el(doc, 'span', 'test-result');
    status.id = 'setup-egress-result';
    status.style.display = 'none';
    buttons.appendChild(status);
    body.appendChild(buttons);
    // The passive status read, in the card's own hint colour (see setLine).
    const line = el(doc, 'p', '');
    line.id = 'setup-egress-line';
    line.style.color = 'var(--fg-dim)';
    line.setAttribute('aria-live', 'polite');
    body.appendChild(line);
    // A plain block of rows — a bare <ul> would add its own bullets and a larger font than the card.
    const list = el(doc, 'div', '');
    list.id = 'setup-egress-candidates';
    list.style.display = 'flex';
    list.style.flexDirection = 'column';
    list.style.gap = '6px';
    list.style.marginTop = '4px';
    body.appendChild(list);
    card.appendChild(body);
    return card;
  }

  /** The card goes beside the Advanced network settings card — the setup cards' own row grammar. */
  function mountCard(root) {
    const doc = root.document;
    if (!doc || doc.getElementById(CARD_ID)) return doc ? doc.getElementById(CARD_ID) : null;
    const anchor = doc.getElementById('setup-network-advanced');
    const card = buildCard(doc);
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(card, anchor.nextSibling);
    else {
      const host = doc.getElementById('setup-panel') || doc.body;
      if (host) host.appendChild(card);
    }
    wire(root, card);
    return card;
  }

  /** The one-line chip on the AI Providers page, from the same status route. */
  function mountChip(root) {
    const doc = root.document;
    if (!doc || doc.getElementById(CHIP_ID)) return doc ? doc.getElementById(CHIP_ID) : null;
    const panel = doc.querySelector('#models-panel .models-panel-content') || doc.getElementById('models-panel');
    if (!panel) return null;
    const chip = el(doc, 'div', '');
    chip.id = CHIP_ID;
    chip.style.fontSize = '12px';
    chip.style.color = 'var(--fg-dim)';
    chip.style.padding = '6px 0';
    chip.textContent = 'Checking egress…';
    panel.insertBefore(chip, panel.firstChild);
    return chip;
  }

  /**
   * Show (or clear, with an empty `text`) the outcome of the button you pressed. `kind` is 'ok',
   * 'fail', or '' for an in-progress word — the class alone is not enough, because
   * `#setup-panel .test-result` is `display: none`, so the display is set here too.
   */
  function setResult(root, text, kind) {
    const node = root.document && root.document.getElementById('setup-egress-result');
    if (!node) return;
    node.className = text ? `test-result${kind ? ` ${kind}` : ''}` : 'test-result';
    node.textContent = text || '';
    node.style.display = text ? 'inline' : 'none';
  }

  /** The passive status line: the card's muted hint colour, or a warn tone when the check failed. */
  function setLine(root, text, tone) {
    const node = root.document && root.document.getElementById('setup-egress-line');
    if (!node) return;
    node.textContent = text;
    node.style.color = tone === 'warn' ? 'var(--yellow, #e0af68)' : 'var(--fg-dim)';
  }

  /** A failed check is a warning; every other state is the card's ordinary muted hint. */
  function lineTone(status) {
    const check = status && status.check;
    return check && !check.ok ? 'warn' : 'muted';
  }

  /** Show a status payload in the card. Pure render — no writes, no check. */
  function renderStatus(root, status) {
    const doc = root.document;
    if (!doc) return;
    const input = doc.getElementById('setup-egress-url');
    const direct = doc.getElementById('setup-egress-direct');
    if (input && doc.activeElement !== input) input.value = inputValueFor(status);
    if (direct) direct.checked = !!isDirect(status);
    setLine(root, egressLineText(status), lineTone(status));
    const chip = doc.getElementById(CHIP_ID);
    if (chip) {
      const text = chipText(status);
      chip.textContent = text || 'Egress check unavailable.';
    }
    return status;
  }

  /** What the probe found — the country it reached, or that it could not be verified. */
  function candidateWhere(candidate) {
    if (!candidate || !candidate.ok) return 'could not be verified';
    return candidate.loc ? `reaches ${candidate.loc}` : 'reachable';
  }

  /**
   * One compact row: the URL and the country it reaches on the left, a "Use" button on the right that
   * only fills the URL input (proposing is all detection does; nothing is saved until Save).
   * Styled inline to the card's own hint row grammar — 13px, `var(--fg-dim)`, no bullets.
   */
  function candidateRow(root, candidate) {
    const doc = root.document;
    const row = el(doc, 'div', '');
    row.style.display = 'flex';
    row.style.alignItems = 'center';
    row.style.justifyContent = 'space-between';
    row.style.gap = '8px';
    row.style.fontSize = '13px';
    row.style.lineHeight = '1.5';
    row.style.color = 'var(--fg-dim)';
    // Every server string goes through textContent — a URL or a `loc` can never become markup.
    const text = el(doc, 'span', '', `${candidate.url} — ${candidateWhere(candidate)}`);
    text.style.wordBreak = 'break-all';
    row.appendChild(text);
    const use = el(doc, 'button', 'setup-btn setup-btn-secondary btn-xs', 'Use');
    use.type = 'button';
    use.style.flexShrink = '0';
    use.addEventListener('click', () => {
      const input = doc.getElementById('setup-egress-url');
      const direct = doc.getElementById('setup-egress-direct');
      if (input) input.value = candidate.url;
      if (direct) direct.checked = false;
    });
    row.appendChild(use);
    return row;
  }

  function renderCandidates(root, candidates) {
    const doc = root.document;
    const list = doc && doc.getElementById('setup-egress-candidates');
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    if (!candidates || candidates.length === 0) {
      const empty = el(doc, 'div', '', 'No proxy detected on the common client ports.');
      empty.style.fontSize = '13px';
      empty.style.color = 'var(--fg-dim)';
      list.appendChild(empty);
      return;
    }
    for (const candidate of candidates) list.appendChild(candidateRow(root, candidate));
  }

  // --- requests --------------------------------------------------------------------------------

  async function fetchStatus(root) {
    try {
      const response = await root.fetch(STATUS_PATH, { headers: { accept: 'application/json' } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) return null; // expected: a refusal renders as "unavailable", never a throw
      renderStatus(root, body);
      return body;
    } catch {
      setLine(root, 'Egress status unavailable.', 'warn');
      return null; // expected: an offline page leaves the card in its unknown state
    }
  }

  async function runDetect(root) {
    setResult(root, 'Detecting…', '');
    try {
      const response = await root.fetch(DETECT_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { setResult(root, body.message || body.error || 'Detect failed.', 'fail'); return; }
      renderCandidates(root, body.candidates);
      setResult(root, body.candidates.length === 1 ? '1 candidate' : `${body.candidates.length} candidates`, 'ok');
    } catch (error) {
      setResult(root, `Detect failed: ${(error && error.message) || error}`, 'fail');
    }
  }

  async function saveProxy(root) {
    const doc = root.document;
    const input = doc.getElementById('setup-egress-url');
    const direct = doc.getElementById('setup-egress-direct');
    const value = direct && direct.checked ? 'direct' : (input ? String(input.value).trim() : '');
    setResult(root, 'Saving…', '');
    try {
      const response = await root.fetch(PROXY_PATH, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { setResult(root, body.message || body.error || 'Save failed.', 'fail'); return; }
      setResult(root, appliedText(body.applied), body.applied === 'live' ? 'ok' : '');
      await fetchStatus(root);
    } catch (error) {
      setResult(root, `Save failed: ${(error && error.message) || error}`, 'fail');
    }
  }

  function wire(root, card) {
    const doc = root.document;
    const detect = card.querySelector('#setup-egress-detect');
    const save = card.querySelector('#setup-egress-save');
    const direct = doc.getElementById('setup-egress-direct');
    if (detect) detect.addEventListener('click', () => { runDetect(root); });
    if (save) save.addEventListener('click', () => { saveProxy(root); });
    if (direct) direct.addEventListener('change', () => {
      const input = doc.getElementById('setup-egress-url');
      if (input && direct.checked) input.value = '';
    });
  }

  /** Mount both surfaces once and read the status once. Nothing is written here. */
  function mount(root) {
    if (!root || !root.document) return null;
    mountCard(root);
    mountChip(root);
    return fetchStatus(root);
  }

  /** Patch SETUP.init so the Setup tab mounts the card (the setup-repo-trust-card.js idiom). */
  function hookSetupInit(root) {
    const setup = root.SETUP;
    if (!setup || typeof setup.init !== 'function' || setup.init.setupEgressHooked) return false;
    const baseInit = setup.init;
    function initWithEgress() {
      const result = baseInit.apply(this, arguments);
      try { mount(root); } catch { /* expected: a page without the setup/network markup still loads */ }
      return result;
    }
    initWithEgress.setupEgressHooked = true;
    setup.init = initWithEgress;
    return true;
  }

  return {
    STATUS_PATH,
    CHECK_PATH,
    DETECT_PATH,
    PROXY_PATH,
    CARD_ID,
    CHIP_ID,
    appliedText,
    chipText,
    egressLineText,
    inputValueFor,
    isDirect,
    mount,
    mountCard,
    mountChip,
    renderStatus,
    renderCandidates,
    fetchStatus,
    hookSetupInit,
  };
});
