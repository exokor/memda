'use strict';

// The parsed question and composer state the server ships on the `terminal-tail` WS payload, so the
// phone renders them and parses no terminal text of its own.

const terminalChoice = require('./terminal-choice');
const terminalComposer = require('./terminal-composer');

function wireChoice(menu, questionForm) {
  if (!menu && !questionForm) return null;
  // A live structured question park ships `form` on the frame. If the
  // screen has not parsed a choice YET (the dialog is mid-render, or the parser sees a shape it
  // does not know), still ship a `choice` carrying only the form so the phone can render the
  // question card from data rather than text.
  if (!menu) {
    return {
      kind: 'form',
      fingerprint: String(questionForm.requestId || ''),
      title: '',
      options: [],
      requiresSubmit: false,
      multiSelect: false,
      control: null,
      selectedIndex: -1,
      flow: null,
      form: questionForm,
    };
  }
  return {
    kind: menu.kind,
    fingerprint: menu.fingerprint,
    title: menu.title || '',
    options: menu.options.map((option) => ({
      value: String(option.value),
      label: option.label,
      description: option.description || '',
      checkbox: !!option.checkbox,
      checked: !!option.checked,
      selected: !!option.selected,
      freeText: !!option.freeText,
      // The review step's submit row, marked on the OPTION by the parser's own
      // classifier (lib/terminal-choice.js). The phone draws the `primary` emphasis from this field
      // instead of matching a label, so the marker has to survive the wire. Every other row is false.
      // (`ordinal` needs no field here: the phone derives it from `value`, which is already shipped.)
      submit: !!option.submit,
    })),
    requiresSubmit: !!menu.requiresSubmit,
    // True when any option is a checkbox (the card's multi-select copy). `control` is the
    // unnumbered Next/Submit row, or null; `selectedIndex` is -1 when the highlight is on that row.
    multiSelect: menu.options.some((option) => !!option.checkbox),
    control: menu.control ? { label: menu.control.label, selected: !!menu.control.selected } : null,
    selectedIndex: Number.isInteger(menu.selectedIndex) ? menu.selectedIndex : -1,
    flow: menu.flow || null,
    // Present only while a question park is live (so a frame with no live park is
    // byte-identical to the earlier frame — the key is ABSENT, not null).
    ...(questionForm ? { form: questionForm } : {}),
  };
}

/**
 * @param {{ text: string, rows: [{text: string, wrapped: boolean, dim: boolean}], providerId?: string,
 *           questionForm?: {requestId: string, expiresAt: number, questions: object[]}|null,
 *           interactive?: {active: boolean|null, reason: string|null}|null }} input
 * @returns {{ choice: object|null, composer: { empty: boolean, text: string },
 *            interactive?: { active: true, reason: string|null } }}
 */
function buildTailExtras({ text, rows, providerId, questionForm = null, interactive = null } = {}) {
  const state = terminalComposer.composerState(rows, providerId);
  return {
    choice: wireChoice(terminalChoice.extractTerminalChoice(text), questionForm),
    composer: { empty: state.empty, text: state.text },
    // The key
    // is still ABSENT unless the screen is interactive (a ready-composer frame stays byte-identical),
    // and it now also carries the screen CLASS the server decided. A working turn is
    // `active:false`, so it ships NO key and the phone clears its banner. It rides inside `extras`, so
    // it is part of the caller's content-change key — a menu opening or closing produces a frame — and
    // costs no headless screen read.
    ...(interactive && interactive.active === true
      ? {
        interactive: {
          active: true,
          reason: interactive.reason || null,
          screenClass: interactive.screenClass || null,
        },
      }
      : {}),
  };
}

module.exports = { buildTailExtras, composerState: terminalComposer.composerState };
