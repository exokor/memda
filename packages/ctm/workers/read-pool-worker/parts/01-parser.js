'use strict';
const S = require('../state');


function _parser() {
  if (!S.parser) S.parser = require('../../../lib/jsonl-conversation-parser');
  return S.parser;
}
function _scrollbackArchive() {
  if (!S._scrollbackArchiveStore) {
    const { createScrollbackArchive } = require('../../../lib/scrollback-archive-store');
    S._scrollbackArchiveStore = createScrollbackArchive();
  }
  return S._scrollbackArchiveStore;
}
exports._parser = _parser;
exports._scrollbackArchive = _scrollbackArchive;
