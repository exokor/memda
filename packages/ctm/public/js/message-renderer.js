// @split-browser-entry v2 commonjs-loader
// @split-browser-member message-renderer/core.js
// @split-browser-member message-renderer/parts/01-functions.js
// @split-browser-member message-renderer/parts/02-functions.js
// @split-browser-member message-renderer/parts/03-functions.js
// @split-browser-member message-renderer/parts/04-functions.js
// @split-browser-member message-renderer/init/01.js
// @split-browser-member message-renderer/init/02.js
// @split-browser-member message-renderer/init/03.js
// @split-browser-member message-renderer/init/04.js
'use strict';
const children = [require.resolve("./message-renderer/core.js"), require.resolve("./message-renderer/parts/01-functions.js"), require.resolve("./message-renderer/parts/02-functions.js"), require.resolve("./message-renderer/parts/03-functions.js"), require.resolve("./message-renderer/parts/04-functions.js"), require.resolve("./message-renderer/init/01.js"), require.resolve("./message-renderer/init/02.js"), require.resolve("./message-renderer/init/03.js"), require.resolve("./message-renderer/init/04.js")];
const cachedCore = require.cache[children[0]];
if (cachedCore && cachedCore.exports.S.__module !== module) {
  for (const child of children) delete require.cache[child];
}
const C = require("./message-renderer/core.js");
C.S.__module = module; C.S.__require = require;
C.S.__dirname = __dirname; C.S.__filename = __filename;
require("./message-renderer/parts/01-functions.js");
require("./message-renderer/parts/02-functions.js");
require("./message-renderer/parts/03-functions.js");
require("./message-renderer/parts/04-functions.js");
require("./message-renderer/init/01.js");
require("./message-renderer/init/02.js");
require("./message-renderer/init/03.js");
require("./message-renderer/init/04.js");
