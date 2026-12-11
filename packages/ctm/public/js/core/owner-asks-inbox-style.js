//@provides: OWNER_ASK_FALLBACK_Z, OWNER_ASK_STYLE, ownerAskStyleText
// NO @needs line: everything here is declared in this file (an EMPTY `//@needs:` line is not recognised
// by bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line
// becomes a bogus name).
// The owner-ask dropdown's CSS, split out of public/js/core/owner-asks-inbox.js (whose headline block
// names the two designs it describes): this module is the one block of it that nothing else depends on.
//
// WHY the split: the inbox went over the 1500-line ratchet (tools/file-size-lint.js) once
// those two designs
// had both landed, and public/index.html is line-frozen, so the CSS moves out instead of the markup.
// index.html and public/m/index.html load this file immediately BEFORE the inbox module.
//
// Dual browser/node (owner-asks-inbox.js's own pattern): plain globals in the browser — the inbox
// resolves `ownerAskStyleText` global-first, exactly like `_dep` — plus `module.exports` for the tests.
// `OWNER_ASK_PILL_STYLE` deliberately stays in the inbox: `renderOwnerAskPill` writes it into the
// chip's markup, and that markup renders in realms that load only the inbox file (see its comment).

const OWNER_ASK_FALLBACK_Z = 4100;                 // > #topbar 4000 (app.css:381-394); = #nav-more-dropdown

// The dropdown's CSS is injected once by the inbox (index.html is frozen: it may not gain a stylesheet
// block). Cosmetic only — the markup, the labels and the disabled state are the contract.
//
// `inset:auto;margin:0` neutralizes the UA popover stylesheet (`inset:0;margin:auto`), and the
// explicit padding/border/background/colour keep a top-layer panel identical to the fallback one. The
// height is NOT capped here — `ownerAskPanelPlacement` writes `max-height` in px on every placement.
const OWNER_ASK_STYLE = '.owner-ask-inbox{position:fixed;inset:auto;margin:0;z-index:' + OWNER_ASK_FALLBACK_Z + ';'
  + 'width:min(420px,calc(100vw - 16px));overflow:auto;background:var(--bg-elevated,#22252c);color:var(--fg,#c0caf5);'
  + 'border:1px solid var(--border,#3a3f4b);border-radius:8px;padding:6px;box-shadow:0 8px 24px rgba(0,0,0,.45);'
  + 'font-size:13px;}'
  + '.owner-ask-machine{display:flex;gap:8px;align-items:baseline;padding:4px 6px;font-weight:600;opacity:.9;}'
  + '.owner-ask-stale{opacity:.55;}'
  + '.owner-ask-item{border-top:1px solid var(--border,#3a3f4b);padding:6px;}'
  + '.owner-ask-meta{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;font-size:12px;}'
  + '.owner-ask-kind{font-weight:600;}'
  + '.owner-ask-kind-approval{color:var(--yellow,#e0af68);}'
  + '.owner-ask-kind-phone_pairing{color:var(--yellow,#e0af68);}'
  + '.owner-ask-kind-access{color:var(--yellow,#e0af68);}'
  + '.owner-ask-kind-choice{color:var(--cyan,#7dcfff);}'
  + '.owner-ask-kind-question{color:var(--cyan,#7dcfff);}'
  + '.owner-ask-kind-grant{color:var(--purple,#bb9af7);}'
  // The `permission`
  // kind's chip, in the alarm colour — the ask is a hard blocker nothing can clear remotely.
  + '.owner-ask-kind-permission{color:var(--red,#f7768e);}'
  + '.owner-ask-session{font-weight:600;overflow-wrap:anywhere;}'
  + '.owner-ask-age{margin-left:auto;opacity:.7;white-space:nowrap;}'
  + '.owner-ask-title{display:block;margin:2px 0;overflow-wrap:anywhere;}'
  // A question card's answer-forms line and its
  // collapsed context disclosure. The desktop popover never clamps the title, so a question title is
  // already whole here; these two classes exist so the phone sheet and this sheet agree.
  + '.owner-ask-hint{display:block;margin:2px 0;opacity:.75;font-size:12px;overflow-wrap:anywhere;}'
  + '.owner-ask-context{display:block;margin:2px 0;font-size:12px;opacity:.85;}'
  + '.owner-ask-context>summary{cursor:pointer;}'
  + '.owner-ask-context .owner-ask-detail{margin-top:2px;}'
  + '.owner-ask-detail{display:block;opacity:.7;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;}'
  // On a live run the join card's 6-digit code is what the owner matches against the joining box, so it is the biggest thing on the card (a monospace, spaced, full-opacity line), not 12 px dim text.
  + '.owner-ask-detail.owner-ask-detail-code{opacity:1;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:22px;font-weight:700;letter-spacing:.22em;margin:4px 0;}'
  // (phone report): the reply row and its FIELD share `.owner-ask-detail`, whose dim 12 px
  // prose look is wrong for a control. The phone sheet (public/m/app.css) carries the same pair for the
  // phone; this is the desktop popover's own, keyed on the same two `data-owner-ask-reply*` hooks.
  + '.owner-ask-detail[data-owner-ask-reply]{opacity:1;white-space:normal;}'
  + '.owner-ask-detail[data-owner-ask-reply-input]{display:block;width:100%;box-sizing:border-box;'
  + 'min-height:34px;margin:4px 0 0;padding:6px 8px;border:1px solid var(--border,#3a3f4b);border-radius:6px;'
  + 'background:var(--bg-input,#1a1b26);color:var(--fg,#c0caf5);font-size:13px;line-height:1.3;opacity:1;'
  + 'white-space:normal;}'
  + '.owner-ask-detail[data-owner-ask-reply-input]::placeholder{color:var(--fg-dim,#9aa8b4);opacity:1;}'
  + '.owner-ask-detail-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.45;'
  + 'max-height:calc(1.45em * 8);overflow:auto;}'
  + '.owner-ask-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;}'
  + '.owner-ask-action-primary{font-weight:600;border-color:var(--accent,#7aa2f7);}'
  + '.owner-ask-empty{padding:8px;}';

/**
 * The panel's CSS as text. A FUNCTION, not the bare `OWNER_ASK_STYLE` global: the inbox has to reach
 * this value from node too (its `module.exports` re-exports it for the tests), and a top-level `const`
 * in another classic script is not on `globalThis` — while a second `const OWNER_ASK_STYLE` in the
 * inbox would be a redeclaration of the same page-level name (bin/client-globals-lint.js).
 */
function ownerAskStyleText() {
  return OWNER_ASK_STYLE;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { OWNER_ASK_FALLBACK_Z, OWNER_ASK_STYLE, ownerAskStyleText };
}
