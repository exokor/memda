const S = require('../state');
const fs = require('node:fs');



function writeJsonl(filePath, events) {
  fs.writeFileSync(filePath, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}
exports.writeJsonl = writeJsonl;
