'use strict';

function withMemdaHistoryReadSnapshot(reader) {
  if (typeof reader !== 'function') throw new TypeError('reader is required');
  return function readMemdaHistorySnapshot(db, options = {}) {
    if (db.inTransaction) return reader(db, options);
    return db.transaction(() => reader(db, options)).deferred();
  };
}
module.exports = { withMemdaHistoryReadSnapshot };
