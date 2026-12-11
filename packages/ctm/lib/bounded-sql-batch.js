'use strict';

function runBoundedImmediateTransaction(db, rows, deadlineAt, visit) {
  const transaction = db.transaction((batch) => {
    let processed = 0;
    for (const row of batch) {
      if (visit(row, processed) === false) break;
      processed += 1;
      if (Date.now() >= deadlineAt) break;
    }
    return processed;
  });
  return typeof transaction.immediate === 'function'
    ? transaction.immediate(rows)
    : transaction(rows);
}

module.exports = { runBoundedImmediateTransaction };
