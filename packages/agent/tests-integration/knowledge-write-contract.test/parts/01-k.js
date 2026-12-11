'use strict';
const S = require('../state');



function k(over = {}) {
  return { category: 'work', subject: 's', predicate: 'p', object: 'o', ...over };
}
exports.k = k;
