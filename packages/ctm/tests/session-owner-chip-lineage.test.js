'use strict';

// The "Viewing read-only" chip used to take precedence in sessionOwnerChipHtml.
// With it removed, the sibling "Imported" chip renders whenever
// origin_instance_id !== current_instance_id — which is true for every
// re-minted clone-detection alias of the SAME host (lineage siblings), not
// just for a genuinely foreign host. sessionOwnerChipHtml must suppress the
// "Imported" chip when origin and current are lineage-linked via the
// already-existing TerminalAttachmentDraft.sameHostLineage helper (reused,
// not duplicated) and keep the chip for a truly foreign origin.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TerminalAttachmentDraft = require('../public/js/terminal-attachment-draft.js');

function loadSessionOwnerChipHtml() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const start = html.indexOf('function sessionOwnerChipHtml(session) {');
  assert.ok(start > 0, 'expected sessionOwnerChipHtml in index.html');
  const end = html.indexOf('\n}', start) + 2;
  assert.ok(end > start, 'expected closing brace for sessionOwnerChipHtml');
  const source = html.slice(start, end);

  const context = {
    window: { TerminalAttachmentDraft },
    escHtml(value) {
      return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    },
    _sessionOwnershipMeta(session) {
      return (session && session.ownership) || {};
    },
    _terminalAttachmentSameHostIds(session) {
      return context._sameHostIds || [];
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'index.html#sessionOwnerChipHtml' });
  return context;
}

test('sessionOwnerChipHtml suppresses "Imported" for a lineage-linked origin (same host, re-minted id)', () => {
  const context = loadSessionOwnerChipHtml();
  context._sameHostIds = ['ctm-host-3456', 'ctm-host-3456-90e2fe'];
  const html = context.sessionOwnerChipHtml({
    ownership: {
      ownerInstanceId: 'ctm-host-3456-90e2fe',
      originInstanceId: 'ctm-host-3456',
      currentInstanceId: 'ctm-host-3456-90e2fe',
    },
  });
  assert.equal(html, '', 'lineage-linked origin/current must not render the Imported chip');
});

test('sessionOwnerChipHtml keeps "Imported" for a genuinely foreign origin (not lineage-linked)', () => {
  const context = loadSessionOwnerChipHtml();
  context._sameHostIds = ['ctm-host-3456-90e2fe'];
  const html = context.sessionOwnerChipHtml({
    ownership: {
      ownerInstanceId: 'ctm-host-3456-90e2fe',
      originInstanceId: 'ctm-someotherhost-3456',
      currentInstanceId: 'ctm-host-3456-90e2fe',
    },
  });
  assert.match(html, /session-owner-chip/);
  assert.match(html, /Imported/);
  assert.match(html, /Imported from ctm-someotherhost-3456/);
});
