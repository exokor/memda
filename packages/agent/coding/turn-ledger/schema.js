'use strict';

function ensureTurnLedgerSchema(db) {
  return require('../../brain/schema').ensureTurnLedgerSchema(db);
}

module.exports = { ensureTurnLedgerSchema };
