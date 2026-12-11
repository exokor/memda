'use strict';

// SQLite owner-host delivery decisions, kept separate from portable storage writes.
module.exports = Object.freeze({
  beginTerminalDraftImageDelivery: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images'] },
  completeTerminalDraftImageDelivery: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images'] },
  admitTerminalDraftImageDelivery: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_delivery_ledger', 'terminal_draft_images', 'images', 'terminal_draft_request_cancellations', 'media_journal_applied'] },
  recordTerminalDraftImageDispatch: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_delivery_ledger'] },
  recordTerminalDraftImageWriteAck: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_delivery_ledger'] },
  withdrawTerminalDraftImageDelivery: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_delivery_ledger'] },
  purgeTerminalDraftImage: { kind: 'sqlite-only', equality: 'exact', domain: 'core', tables: ['terminal_draft_images', 'images', 'terminal_draft_image_revisions', 'terminal_draft_delivery_ledger', 'media_journal_applied'] },
});
