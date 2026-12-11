'use strict';

// Fixtures extracted from tests/models-portkey-ui.test.js so the test file stays
// under the file-size cap. Moved verbatim.

function _escHtmlStub(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// A holder element good enough for _rerenderPortkeyGatewayCard: setting
// innerHTML exposes a firstElementChild carrying the same markup.
function makeHolder() {
  const holder = { _html: '', firstElementChild: null };
  Object.defineProperty(holder, 'innerHTML', {
    get() { return this._html; },
    set(value) { this._html = value; this.firstElementChild = { innerHTML: value }; },
  });
  return holder;
}

// The real card replaces its buttons on every re-render, so the fake one does
// too: `innerHTML = …` hands back a brand-new, ENABLED set. Anything that
// wants them to stay disabled has to say so after the render.
function makeCard(gatewayId) {
  const renders = [];
  const card = {
    dataset: {},
    removed: false,
    _html: '',
    __buttons: [{ disabled: false }, { disabled: false }],
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === 'button' ? this.__buttons : []; },
    // The real card carries its gateway id in this attribute; the busy
    // bookkeeping is keyed by it.
    getAttribute(name) { return name === 'data-portkey-gateway-card' ? gatewayId : null; },
    remove() { this.removed = true; },
  };
  Object.defineProperty(card, 'innerHTML', {
    get() { return this._html; },
    set(value) {
      this._html = value;
      this.__buttons = [{ disabled: false }, { disabled: false }];
      renders.push(value);
    },
  });
  card.__renders = renders;
  card.__gatewayId = gatewayId;
  return card;
}

// Drop every <div> whose own style says display:none, subtree and all, so what
// is left is what the user actually sees.
function stripHiddenBlocks(html) {
  let out = html;
  for (;;) {
    const hidden = /<div\b[^>]*style="[^"]*display:none[^"]*"[^>]*>/.exec(out);
    if (!hidden) return out;
    const scan = /<div\b|<\/div>/g;
    scan.lastIndex = hidden.index;
    let depth = 0;
    let stop = out.length;
    let match;
    while ((match = scan.exec(out))) {
      if (match[0] === '</div>') {
        depth -= 1;
        if (depth === 0) { stop = match.index + '</div>'.length; break; }
      } else {
        depth += 1;
      }
    }
    out = out.slice(0, hidden.index) + out.slice(stop);
  }
}

function visibleInputIds(html) {
  return Array.from(stripHiddenBlocks(html).matchAll(/<input id="([^"]+)"/g)).map((m) => m[1]);
}

module.exports = {
  _escHtmlStub,
  makeHolder,
  makeCard,
  stripHiddenBlocks,
  visibleInputIds,
};
