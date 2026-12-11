'use strict';
// @test-inputs: ../public/index.html ../public/js/memda-session.js ../public/m/app.js ../public/js/setup.js ../public/js/session-model-picker.js ../public/js/app/models-tab.js ../public/js/app/models-providers.js ../public/prompts.html ../../../tools/lib/a4-virtual.js ../public/js/message-renderer/ ../public/js/message-renderer.js ../public/js/memda/chat-conversation.js ../public/js/state-sync-client/ ../public/js/state-sync-client.js ../public/js/app/approvals-ui.js ../public/js/app/worktrees-panel.js ../public/js/reviews.js ../public/js/prompts.js ../public/js/terminal-history-viewport.js ../public/js/client-health-main.js ../public/js/stream-view.js ../public/css/prompts-page.css ../public/js/index/
// (a lane that splits one of these adds its section dir above, e.g. ../public/m/app/)
// A4 (docs/contributing/split-files.md, frontend recipe): the LOGICAL text of a browser file split by
// tools/split-section.js (--mode closure / --mode script) -- sections spliced back at their
// original position, generated link code and generated <script>/precache lines removed.
// Byte-identical to the pre-split file at split time, for static source inspection only.
// Runtime fixtures use captureFrontendProgram/runFrontendProgram below. Any public file works (an unsplit file reads
// as itself); read physical files only when a test is about the physical layout.

const path = require('node:path');
const Module = require('node:module');
const fs = require('node:fs');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { parseClassicEntry, createClassicAssetResolver } = require('../lib/classic-script-asset');
const { readVirtualSource } = require('../../../tools/lib/a4-virtual');
const { manifestFor, readLogicalSource } = require('../../../tools/logical-source');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const PUBLIC = path.join(__dirname, '..', 'public');
const MEMDA_SESSION_JS = path.join(PUBLIC, 'js', 'memda-session.js');
const MOBILE_APP_JS = path.join(PUBLIC, 'm', 'app.js');
const INDEX_HTML = path.join(PUBLIC, 'index.html');

// rel: path under public/ ("js/setup.js") or an absolute path
function readFrontendSource(rel, { root = REPO_ROOT } = {}) {
  const file = frontendModulePath(rel, root);
  const owner = browserFrontendOwner(file, root);
  const descriptor = parseClassicEntry(fs.readFileSync(file));
  if (descriptor && (!owner || owner.version !== 3 || owner.kind !== 'browser-classic'
    || owner.entryRole !== 'served-classic-program'
    || descriptor.entry !== path.relative(root, file).split(path.sep).join('/'))) {
    throw Object.assign(new Error(`BC-LOGICAL: missing or invalid classic inspection owner: ${file}`), { code: 'BC-LOGICAL' });
  }
  return owner ? readLogicalSource(owner.entry, { root }) : readVirtualSource(file);
}

function readMemdaSessionSource() { return readVirtualSource(MEMDA_SESSION_JS); }
function readMobileAppSource() { return readVirtualSource(MOBILE_APP_JS); }
function readIndexHtmlSource() { return readVirtualSource(INDEX_HTML); }
// One-line wrappers, each taking no arguments, so a sweep can call them by name.
function readSetupSource() { return readFrontendSource('js/setup.js'); }
function readSessionModelPickerSource() { return readFrontendSource('js/session-model-picker.js'); }
function readModelsTabSource() { return readFrontendSource('js/app/models-tab.js'); }
function readModelsProvidersSource() { return readFrontendSource('js/app/models-providers.js'); }
function readPromptsHtmlSource() { return readFrontendSource('prompts.html'); }
function readMessageRendererSource() { return readFrontendSource('js/message-renderer.js'); }
function readReviewsSource() { return readFrontendSource('js/reviews.js'); }
function readApprovalsUiSource() { return readFrontendSource('js/app/approvals-ui.js'); }
function readChatConversationSource() { return readFrontendSource('js/memda/chat-conversation.js'); }
function readStateSyncClientSource() { return readFrontendSource('js/state-sync-client.js'); }
function readTerminalHistoryViewportSource() { return readFrontendSource('js/terminal-history-viewport.js'); }
function readWorktreesPanelSource() { return readFrontendSource('js/app/worktrees-panel.js'); }
function readClientHealthMainSource() { return readFrontendSource('js/client-health-main.js'); }

// A flat browser file that is ALSO a CommonJS module (stream-view.js: `module.exports = ...`) and is
// split in script mode cannot be `require()`d any more -- its moved declarations live in separate
// classic scripts. This is `require` for such a file: it compiles the file's virtual (pre-split) text as
// a real CommonJS module (relative requires, __filename, `module`, strict-mode directive all behave
// exactly as under require). Cached per file like require.cache; { fresh: true } re-evaluates it (the
// `delete require.cache[...]; require(...)` pattern), clearFrontendModule(rel) is the bare delete.
const frontendModules = new Map();
function frontendModulePath(rel, root = REPO_ROOT) {
  return path.isAbsolute(rel) ? rel : path.join(root, path.relative(REPO_ROOT, PUBLIC), rel);
}
function browserFrontendOwner(file, root) {
  const relative = path.relative(root, file).split(path.sep).join('/');
  if (relative.startsWith('../') || path.isAbsolute(relative)) return null;
  const manifest = manifestFor(relative, { root });
  return manifest?.version === 2 && manifest.kind === 'browser-iife'
    || manifest?.version === 3 && manifest.kind === 'browser-classic' ? manifest : null;
}
function loadFrontendModule(rel, { fresh = false, root = REPO_ROOT } = {}) {
  const file = frontendModulePath(rel, root);
  const owner = browserFrontendOwner(file, root);
  if (owner) {
    if (owner.version === 3 || owner.entryRole !== 'commonjs-loader') throw new Error(`browser identity has no CommonJS entry: ${owner.entry}`);
    if (fresh) delete require.cache[file];
    return require(file);
  }
  if (!fresh && frontendModules.has(file)) return frontendModules.get(file).exports;
  // A reserved descriptor without a catalog record is still never compiled as a Node module.
  if (parseClassicEntry(fs.readFileSync(file))) throw new Error(`browser classic has no CommonJS entry: ${file}`);
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(readVirtualSource(file), file);
  mod.loaded = true;
  frontendModules.set(file, mod);
  return mod.exports;
}
function clearFrontendModule(rel, { root = REPO_ROOT } = {}) {
  const file = frontendModulePath(rel, root);
  frontendModules.delete(file);
  if (browserFrontendOwner(file, root)?.entryRole === 'commonjs-loader') delete require.cache[file];
}

// A runtime fixture is an owned immutable response cohort, not a logical read.
// WeakMap membership prevents callers from relabeling arbitrary source/slices as
// a captured response; the public data getter never lends the private Buffer.
const capturedFrontendPrograms = new WeakMap();

function frontendCaptureError(message) {
  const error = new Error(`BC-CAPTURE: ${message}`);
  error.code = 'BC-CAPTURE';
  return error;
}

async function readFrontendAsset(publicRoot, requestPath) {
  const rootStat = await fs.promises.lstat(publicRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw frontendCaptureError('nonphysical public capture root');
  const components = requestPath.slice(1).split('/');
  if (!requestPath.startsWith('/') || components.some(part => !part || part === '.' || part === '..')
    || /[\\%?#\0]/.test(requestPath)) throw frontendCaptureError('unsafe public capture URL');
  let file = publicRoot;
  for (const [index, component] of components.entries()) {
    file = path.join(file, component);
    const stat = await fs.promises.lstat(file);
    if (stat.isSymbolicLink() || (index < components.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw frontendCaptureError(`nonphysical capture asset: ${requestPath}`);
    }
    if (index === components.length - 1 && (stat.mode & 0o111) !== 0) {
      throw frontendCaptureError(`capture asset must have mode 100644: ${requestPath}`);
    }
  }
  return fs.promises.readFile(file);
}

async function captureFrontendProgram(rel, { root = REPO_ROOT } = {}) {
  const file = frontendModulePath(rel, root);
  const publicRoot = frontendModulePath('', root);
  const relative = path.relative(publicRoot, file).split(path.sep).join('/');
  if (!relative.endsWith('.js') || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw frontendCaptureError('a served program must name a JavaScript public asset');
  }
  const requestPath = '/' + relative;
  const cohort = new Map();
  function capture(url) {
    const own = value => {
      if (!Buffer.isBuffer(value)) throw frontendCaptureError(`missing or non-Buffer asset: ${url}`);
      const bytes = Buffer.from(value);
      cohort.set(url, bytes);
      return bytes;
    };
    const value = readFrontendAsset(publicRoot, url);
    return value && typeof value.then === 'function' ? Promise.resolve(value).then(own) : own(value);
  }
  const entry = await capture(requestPath);
  const descriptor = parseClassicEntry(entry, { requestPath });
  if (descriptor) {
    if (descriptor.entry !== path.relative(root, file).split(path.sep).join('/')) {
      throw frontendCaptureError('descriptor does not own the captured public file');
    }
    await Promise.all(descriptor.members.map(member => capture(member.url)));
  }
  const identity = createHash('sha256');
  for (const [url, bytes] of cohort) identity.update(url).update('\0').update(bytes).update('\0');
  const resolver = createClassicAssetResolver({
    readBootAsset: url => cohort.get(url), bootIdentity: identity.digest('hex'),
  });
  const response = await resolver.resolve(requestPath, entry);
  const data = Buffer.from(response.data);
  const captureResult = Object.freeze({
    url: requestPath, role: response.role,
    sha256: createHash('sha256').update(data).digest('hex'),
    get data() { return Buffer.from(data); },
  });
  capturedFrontendPrograms.set(captureResult, data);
  return captureResult;
}

function runFrontendProgram(capture, context) {
  const data = capturedFrontendPrograms.get(capture);
  if (!data) throw frontendCaptureError('execution requires a captureFrontendProgram result');
  if (!vm.isContext(context)) vm.createContext(context);
  const script = new vm.Script(data.toString('utf8'), { filename: capture.url });
  const document = context.document;
  const previous = document && Object.getOwnPropertyDescriptor(document, 'currentScript');
  if (document) Object.defineProperty(document, 'currentScript', { configurable: true, value: { src: capture.url } });
  try {
    return script.runInContext(context);
  } finally {
    if (document) {
      if (previous) Object.defineProperty(document, 'currentScript', previous);
      else delete document.currentScript;
    }
  }
}

module.exports = {
  captureFrontendProgram,
  runFrontendProgram,
  readFrontendSource,
  loadFrontendModule,
  clearFrontendModule,
  readMemdaSessionSource,
  readMobileAppSource,
  readIndexHtmlSource,
  readSetupSource,
  readSessionModelPickerSource,
  readModelsTabSource,
  readModelsProvidersSource,
  readPromptsHtmlSource,
  readMessageRendererSource,
  readReviewsSource,
  readApprovalsUiSource,
  readChatConversationSource,
  readStateSyncClientSource,
  readTerminalHistoryViewportSource,
  readWorktreesPanelSource,
  readClientHealthMainSource,
  MEMDA_SESSION_JS,
  MOBILE_APP_JS,
  INDEX_HTML,
};
