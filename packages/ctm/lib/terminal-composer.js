'use strict';

// Composer state of an agent terminal, read from the headless mirror's rows. The phone shows the
// "Current terminal input" card only for a non-empty composer, and the server refuses to press
// Enter on an empty one. An empty composer is a prompt row with nothing after the glyph, or one
// whose content is entirely dim (Codex paints its placeholder "Ask Codex to do anything" dim).

const terminalChoice = require('./terminal-choice');

const PROMPT_GLYPH_RE = /^\s*(?:›|❯|➜|▶|▸|>)(?:\s|$)/;

/**
 * The composer row is the LAST row matching PROMPT_GLYPH_RE that is not a numbered menu option.
 * @param {[{text: string, wrapped: boolean, dim: boolean}]} rows
 * @param {string} [providerId] unused today; every captured provider shares the glyph rule
 * @returns {{ empty: boolean, text: string, row: number }} row is -1 when no composer row exists
 */
function composerState(rows, providerId) { // eslint-disable-line no-unused-vars
  const list = Array.isArray(rows) ? rows : [];
  let row = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const text = String(list[i] && list[i].text || '');
    if (!PROMPT_GLYPH_RE.test(text) || terminalChoice.choiceOptionFromLine(text)) continue;
    row = i;
    break;
  }
  if (row < 0) return { empty: true, text: '', row: -1 };
  if (list[row].dim) return { empty: true, text: '', row };
  let text = String(list[row].text).replace(PROMPT_GLYPH_RE, '').trim();
  for (let i = row + 1; i < list.length && list[i] && list[i].wrapped; i += 1) {
    const more = String(list[i].text || '').trim();
    if (more) text = text ? `${text} ${more}` : more;
  }
  return text ? { empty: false, text, row } : { empty: true, text: '', row };
}

/**
 * True when the rows show a LIVE unnumbered selector dialog. Claude Code 2.1.326 draws its
 * folder-trust prompt ("❯ No, exit / Yes, I trust this folder / Enter to confirm · Esc to cancel")
 * that way, and the composer rule above reads its highlighted row as a composer row holding text --
 * which is how a vendor dialog became a park-refusing "draft". Recognising the
 * widget is the choice reader's own structural job (lib/terminal-choice.js: aligned
 * siblings + the confirm footer, never the wording), so this asks it instead of growing a second
 * parser here: one screen, one verdict, for the phone path and the park path alike.
 *
 * Read-only by construction: classifying a dialog types nothing and answers nothing.
 * @param {[{text: string}]} rows the mirror's visible rows, in screen order
 * @returns {boolean}
 */
function hasSelectorDialog(rows) {
  const lines = (Array.isArray(rows) ? rows : []).map((row) => String((row && row.text) || ''));
  const menu = terminalChoice.extractTerminalChoice(lines.join('\n'));
  return !!(menu && menu.kind === 'selector');
}

module.exports = { composerState, hasSelectorDialog, PROMPT_GLYPH_RE };
