'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');
const test = require('node:test');
const Draft = require('../public/js/terminal-attachment-draft');
const RootDraftLifetime = require('../public/js/root-draft-lifetime');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { requireGitObject } = require('../tests/helpers/git-history');
// The held-submission tests moved here from
// tests/terminal-attachment-hold-control-bytes.{01,02}.test.js when those files reached the
// 1500-line file-size cap. They run the REAL runtime-12-b gate/hold closure against the REAL Draft
// module in a vm sandbox, calling the gate DIRECTLY (index.html's own _terminalSubmitStagedAttachments
// stays covered by the .01 file), so the local entry condition is observed without a browser.
const vm = require('node:vm');
const AttachmentDraft = Draft;   // same module the sibling hold-control-bytes files use
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const projectRoot = path.join(__dirname, '..');
const runtime12bPath = path.join(projectRoot, 'public', 'js', 'terminal', 'runtime-12-b.js');
const runtime12b = fs.readFileSync(runtime12bPath, 'utf8');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// moved index.html's <style> block to public/css/app.css; CSS-rule
// lookups must search both, while HTML/JS anchor lookups stay on html alone.
const appCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const cssSource = html + '\n' + appCss;

test('every attachment status has a visible label', () => {
  assert.equal(Draft.VALID_STATUSES.length, 12);
  for (const status of Draft.VALID_STATUSES) {
    assert.ok(Draft.statusText({ status, progress: 0.42, error: 'Upload failed' }).trim(), status);
  }
  assert.equal(Draft.statusText({ status: 'materializing' }), 'Delivering\u2026');
  assert.equal(Draft.statusText({ status: 'acknowledged' }), 'Attached \u2713');
  assert.equal(Draft.statusText({ status: 'indeterminate' }), 'Check before send');
});

test('attached chip renders provider token, legible status, and live-region semantics', () => {
  const start = html.indexOf('function _terminalRenderAttachmentDraft(id)');
  const end = html.indexOf('// onTerminalImageDraftState', start);
  const render = html.slice(start, end);
  assert.match(render, /const Draft = window\.TerminalAttachmentDraft/);
  assert.match(render, /attachment\.providerLabel\s*\|\|\s*attachment\.filename/);
  assert.match(render, /terminal-attachment-token/);
  assert.match(render, /terminal-attachment-state/);
  assert.match(render, /createElement\(retryable\s*\?\s*'button'\s*:\s*'div'\)/);
  assert.match(render, /status\.classList\.add\('terminal-attachment-retry'\)/);
  assert.match(render, /tray-chip-region/);
  assert.match(html, /id="session-attachment-tray"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.doesNotMatch(render, /terminal-attachment-send-as-path/);
});

test('a send failure wins over the optimistic ack: Not sent, data-state=send-failed', () => {
  const start = html.indexOf('function _terminalRenderAttachmentDraft(id)');
  const end = html.indexOf('// onTerminalImageDraftState', start);
  const render = html.slice(start, end);
  // The chip is re-painted from `attachment.sendFailure`, not from a status the abort restored.
  assert.match(render, /if \(attachment\.sendFailure\) chip\.dataset\.state = 'send-failed'/);
  assert.match(render, /attachment\.status === 'failed' \|\| attachment\.sendFailure/,
    'the failure actions/reason block is reached by a send failure too');
  assert.match(render, /attachment\.sendFailure \? \(attachment\.sendFailure\.line \|\| \(window\.CTMUploader\?\.sendFailureLine\?\.\(\{\}, \{ machineName: attachment\.sendFailure\.machineName \}\) \|\| ''\)\)/,
    'the inline reason shows the send-failure line first, falling back to the unnamed retryable line');
  // The two status readers short-circuit on sendFailure, so no rendering can print the ✓.
  assert.match(html, /function _terminalAttachmentStatusText\(attachment\) \{\s*\n\s*if \(attachment && attachment\.sendFailure\) return 'Not sent';/);
  assert.match(html, /if \(attachment && attachment\.sendFailure\) return 'error';/);
  // One keyed, replace-in-place notice per session, derived from the same field -- and an empty line
  // still toasts, through the SAME fallback the chip's inline reason uses.
  assert.match(html, /const key = 'terminal-image-send:' \+ String\(id \|\| ''\)/);
  assert.match(html, /toast\(failed\.sendFailure\.line \|\| \(window\.CTMUploader\?\.sendFailureLine\?\.\(\{\}, \{ machineName: failed\.sendFailure\.machineName \}\) \|\| ''\), \{ type: 'error', duration: 5000, key: key, replace: true \}\)/);
  assert.match(html, /clearToastByKey\('terminal-attachment-submission-deadline'\)/);
});

test('all status variants share the same minimum chip width', () => {
  const cssStart = cssSource.indexOf('.terminal-attachment-chip {');
  const cssEnd = cssSource.indexOf('.codex-terminal-affordance-layer', cssStart);
  const css = cssSource.slice(cssStart, cssEnd);
  assert.match(css, /\.terminal-attachment-chip\s*\{[\s\S]*?min-width:\s*158px/);
  assert.match(css, /\.terminal-attachment-thumb\s*\{[\s\S]*?width:\s*18px[\s\S]*?height:\s*18px/);
  assert.doesNotMatch(css, /data-retryable[^}]*display:\s*none/);
  assert.match(css, /\.terminal-attachment-chip\[data-status="failed"\]\s*\{\s*width:\s*158px/);
  assert.match(css, /\.tray-attachment-preview\s*\{[\s\S]*?min-width:\s*160px/);
});

test('dismiss policy covers every attachment status and locks submission states', () => {
  const expected = {
    uploading: 'cancel',
    materializing: 'cancel',
    ready: 'remove',
    attaching: 'remove',
    attached: 'detach',
    unconfirmed: 'remove',
    failed: 'remove',
    editing: 'disabled',
    freezing: 'disabled',
    frozen: 'disabled',
    indeterminate: 'remove',
    acknowledged: 'remove',
  };
  assert.deepEqual(Object.keys(expected).sort(), Draft.VALID_STATUSES.slice().sort());
  for (const [status, action] of Object.entries(expected)) {
    assert.equal(Draft.dismissDisposition({ submission: null }, { status }), action, status);
  }
  assert.equal(Draft.dismissDisposition({ submission: { id: 'submit-a' } }, { status: 'ready' }), 'disabled');
});

test('chip render has one unconditional accessible dismiss control and keyboard parity', () => {
  const start = html.indexOf('function _terminalRenderAttachmentDraft(id)');
  const end = html.indexOf('// onTerminalImageDraftState', start);
  const render = html.slice(start, end);
  const uploadingBranch = render.indexOf("attachment.status === 'uploading'");
  const dismissControl = render.indexOf("cancel.className = 'terminal-attachment-dismiss'");

  assert.ok(dismissControl >= 0, 'dismiss control must be rendered');
  assert.ok(uploadingBranch < 0 || dismissControl < uploadingBranch,
    'dismiss control must not be gated by the uploading-only branch');
  assert.match(render, /_terminalDismissAttachment\(id, attachment\)/);
  assert.match(render, /event\.key === 'Delete' \|\| event\.key === 'Backspace'/);
  assert.match(render, /focusedClientId/);
  assert.match(render, /if \(restoredFocus\) restoredFocus\.focus\(\)/);
  assert.doesNotMatch(html, /_terminalAttachmentTrayRegion/);
  assert.match(render, /cancel\.setAttribute\('aria-label', 'Remove ' \+ displayToken\)/);
  assert.match(render, /cancel\.disabled = dismissAction === 'disabled'/);
  assert.match(html, /function _terminalDismissAttachment\(id, attachment\)/);
  assert.match(html, /_terminalCancelAttachmentUpload\(id, attachment\)/);
  assert.match(html, /_terminalRemoveDraftAttachment\(id, attachment, metric\)/);
});

test('same-session previews remain local and optimistic acknowledgement is display-only', () => {
  assert.match(server, /CTM_IMAGE_OPTIMISTIC_ACK !== '0'/);
  const previewStart = html.indexOf('function _terminalAttachmentPreviewSource(attachment)');
  const previewEnd = html.indexOf('function _terminalCopyAttachmentError', previewStart);
  const preview = html.slice(previewStart, previewEnd);
  assert.match(preview, /return attachment\._localPreviewUrl \|\| attachment\.previewUrl \|\| attachment\.url \|\| ''/);

  const pasteStart = html.indexOf('const processOne = async (i) =>');
  const pasteEnd = html.indexOf('const workers = parallel', pasteStart);
  assert.doesNotMatch(html.slice(pasteStart, pasteEnd), /_terminalReleaseAttachmentUploadSource\(attachment\)/);

  const hintStart = html.indexOf("originalEvent: 'image-ack-client-hint'");
  assert.ok(hintStart >= 0);
  assert.match(html.slice(hintStart - 700, hintStart + 500), /attachment\._displayAttached = true/);
  assert.match(html, /dataset\.confirming = displayAttached \? '1' : '0'/);
  assert.match(html, /if \(displayAttached\) return 'Attached ✓'/);

  const stateStart = html.indexOf('function onTerminalImageDraftState(msg)');
  const stateEnd = html.indexOf('const RESUME_INPUT_QUEUE_MAX_CHARS', stateStart);
  const stateHandler = html.slice(stateStart, stateEnd);
  assert.match(stateHandler, /delete attachment\._displayAttached/);
  assert.match(stateHandler, /nextState === 'attached'/);
  assert.match(stateHandler, /nextState === 'failed'/);
});

test('retained local previews release on removal, submission, and session teardown', () => {
  const retryStart = html.indexOf('async function _terminalRetryAttachmentUpload');
  const retryEnd = html.indexOf('function _terminalAttachmentPreviewSource', retryStart);
  assert.doesNotMatch(html.slice(retryStart, retryEnd), /_terminalReleaseAttachmentUploadSource\(attachment\)/);

  const submissionReleases = html.match(
    /for \(const attachment of attachments\) _terminalReleaseAttachmentUploadSource\(attachment\);/g,
  ) || [];
  assert.equal(submissionReleases.length, 2, 'both submission completion paths release retained previews');
  assert.match(html, /function _terminalReleaseSessionAttachmentSources\(session\)/);
  assert.ok((html.match(/_terminalReleaseSessionAttachmentSources\(s\)/g) || []).length >= 3,
    'all session disposal paths release retained previews');
});

test('physical purge is reserved for upload cancellation and upload-completion races', async t => {
  const lease = {};
  const session = {};
  const sessions = new Map([['purge-fixture', session]]);
  const lifetime = RootDraftLifetime.createRootDraftLifetime({ sessions, Draft, setTimeout, clearTimeout,
    access: { capture: () => lease, isCurrent: value => value === lease, registerDisposer: () => true } });
  const context = lifetime.createDraft('purge-fixture', session, () => Draft.createDraft());
  t.after(() => lifetime.retire(context));
  const requests = [];
  const retry = (url, request, options) => lifetime.fetchWithRetry(async (nextUrl, nextRequest) => {
    requests.push({ url: new URL(nextUrl, 'https://draft.test'), request: nextRequest });
    return { ok: true, status: 200, json: async () => ({ cancelled: true, dispatchCancelled: true }) };
  }, url, request, options);
  const input = { id: 'purge-fixture', context, token: '', retry,
    attachment: { attachmentId: 'attachment-fixture', clientId: 'client-fixture', etag: 'etag-fixture' } };
  for (const purge of [undefined, true, 'true']) {
    assert.equal(await lifetime.deleteServerDraft({ ...input, options: { purge } }), true);
    assert.equal(requests.at(-1).url.searchParams.get('purge'), purge === true ? '1' : null);
    assert.equal(requests.at(-1).request.method, 'DELETE');
    assert.equal(requests.at(-1).request.headers['If-Match'], 'etag-fixture');
  }
  assert.equal(await lifetime.deleteServerDraft({ ...input,
    attachment: { clientId: 'client-fixture' }, options: { cancelRequest: true } }), true);
  assert.equal(requests.at(-1).url.pathname, '/api/sessions/purge-fixture/image-drafts');
  assert.equal(requests.at(-1).url.searchParams.get('request_id'), 'client-fixture');
  assert.equal(requests.at(-1).url.searchParams.get('purge'), '1');

  const cancelStart = html.indexOf('function _terminalCancelAttachmentUpload');
  const cancelEnd = html.indexOf('async function _terminalRetryAttachmentUpload', cancelStart);
  // A cancel purges any draft and also cancels the server create by request id (cancelRequest).
  assert.match(html.slice(cancelStart, cancelEnd),
    /_terminalRemoveDraftAttachment\(id, attachment, 'upload_cancelled', \{ purge: true, cancelRequest: true \}\)/);

  const dismissStart = html.indexOf('function _terminalDismissAttachment');
  const dismissEnd = html.indexOf('function _terminalCancelAttachmentUpload', dismissStart);
  const dismiss = html.slice(dismissStart, dismissEnd);
  assert.match(dismiss, /_terminalRemoveDraftAttachment\(id, attachment, metric\)/);
  assert.doesNotMatch(dismiss, /purge:\s*true/);

  const racePurges = html.match(
    /(?:_terminalDeleteServerDraft|deps\.deleteServerDraft)\(id, \{ \.\.\.attachment, \.\.\.uploaded \}, \{ purge: true \}\)/g,
  ) || [];
  assert.equal(racePurges.length, 2, 'initial upload and retry races both request guarded purge');
});

test('image paste UX enforcement pins are red on the specified design base', (t) => {
  if (!requireGitObject('0000000', t)) return;
  const repo = path.join(__dirname, '..', '..', '..');
  const fromBase = (file) => childProcess.execFileSync('git', ['show', `0000000:packages/ctm/${file}`], { env: sanitizedGitEnv(), cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const baseHtml = fromBase('public/index.html');
  const baseDraft = fromBase('public/js/terminal-attachment-draft.js');
  const baseOrchestration = fromBase('public/js/terminal-image-orchestration.js');

  assert.doesNotMatch(baseHtml, /terminal-attachment-dismiss/);
  assert.doesNotMatch(baseHtml, /_localPreviewUrl \|\| attachment\.previewUrl/);
  assert.doesNotMatch(baseHtml, /TERMINAL_TOKEN_EDIT_WINDOW_MS/);
  assert.match(baseDraft, /attachment\.status !== 'attaching'/);
  assert.doesNotMatch(baseOrchestration, /confirmedDeletedClientIds/);
});

test('the chip grows to fit its state label; only the filename token ellipsizes', () => {
  const cssStart = cssSource.indexOf('.terminal-attachment-chip {');
  const cssEnd = cssSource.indexOf('.codex-terminal-affordance-layer', cssStart);
  const css = cssSource.slice(cssStart, cssEnd);
  // Not a fixed 158 px box: the chip grows to fit its state, keeping the shared 158 px minimum plus a cap.
  assert.match(css, /\.terminal-attachment-chip\s*\{[\s\S]*?width:\s*auto[\s\S]*?max-width:\s*min\(360px,\s*100%\)[\s\S]*?min-width:\s*158px/);
  // The state pill never shrinks or wraps, so the state word can never be ellipsized by the chip.
  assert.match(css, /\.terminal-attachment-state\s*\{\s*flex:\s*0 0 auto/);
  assert.match(css, /\.terminal-attachment-token,\s*\.terminal-attachment-state\s*\{[\s\S]*?white-space:\s*nowrap/);
  // The filename token is the part that shrinks and ellipsizes.
  assert.match(css, /\.terminal-attachment-token\s*\{\s*min-width:\s*0[\s\S]*?flex:\s*1 1 auto/);
  assert.match(css, /\.terminal-attachment-token,\s*\.terminal-attachment-state\s*\{[\s\S]*?text-overflow:\s*ellipsis/);
});

test('the render names the actionable wait title and reports the phase from the uploader', () => {
  assert.match(html, /const TERMINAL_AUTHORITY_WAIT_TITLE = "CTM hasn't confirmed this page yet\. The image is kept and sends when CTM answers\."/);
  assert.match(html, /const waitTitle = attachment\.authorityWait === true \? ' - ' \+ TERMINAL_AUTHORITY_WAIT_TITLE : ''/);
  assert.match(html, /\+ waitTitle \+/);
  // The factory's own arity is pinned next to its call site: a 3-arg call against a 2-arg factory
  // silently binds the DRAFT as `attachment`, so the chip never sees the flag (live proof, s1).
  assert.match(html, /const _terminalUploadAuthorityWait = \(id, attachment\) => \(info\) =>/);
  assert.match(html, /onAuthorityWait: _terminalUploadAuthorityWait\(id, attachment\)/);
  assert.match(html, /onAuthorityWait: options\.onAuthorityWait/);
  assert.match(html, /if \(!!attachment\.authorityWait === waiting\) return; attachment\.authorityWait = waiting;/);
});

test('a proven principal change settles the chip to failed after retirement', () => {
  const start = html.indexOf('const processOne = async (i) =>');
  const end = html.indexOf('const workers = parallel', start);
  assert.match(html.slice(start, end),
    /if \(_terminalSettleUploadFailure\(id, draft, attachment, err, ownerCurrent\)\)/,
    'the upload catch routes through the top-level settle helper');
  const settle = html.slice(html.indexOf('const _terminalSettleUploadFailure'), html.indexOf('function createTerminal(id, opts)'));
  // While the owner is STILL current the normal path owns every outcome -- including a chip the user
  // already deleted (x), which it refuses. The direct repaint below is reachable only after retirement.
  assert.match(settle, /if \(ownerCurrent\(\)\) return _terminalFailAttachmentUpload\(id, attachment, error\)/);
  assert.doesNotMatch(settle, /ownerCurrent\(\) && draft\.attachments/,
    'a still-current owner with a removed attachment must keep the refuse path, never repaint a failure');
  assert.ok(settle.indexOf('if (ownerCurrent())') < settle.indexOf("error.code !== 'CTM_UPLOAD_STALE'"),
    'the retirement gate is checked before the STALE branch can repaint');
  assert.match(settle, /error\.code !== 'CTM_UPLOAD_STALE'/,
    'only a PROVEN principal change bypasses the retirement gate');
  assert.match(settle, /Draft\.markFailed\(draft, attachment\.clientId, error\)/);
  assert.match(settle, /chip\.dataset\.status = 'failed'/);
  assert.match(settle, /chip\.dataset\.retryable = 'false'/);
  assert.match(settle, /window\.CTMUploader\?\.uploadFailureLine\?\.\(\{ code: attachment\.errorCode, status: attachment\.httpStatus \}\)/,
    'the chip re-derives the STALE line from the persisted error code');
});

// The held submission is no longer remote-only. A LOCAL session --
// one whose machine is this same CTM -- now takes the SAME hold the remote branch already had:
// no upload is aborted, the Enter is parked, and the normal submit path runs exactly once on
// release. The removed local behaviour was the image-submit guard's block on the first Enter and
// an abort of every unresolved upload on the confirming second Enter, i.e. sending the text
// WITHOUT the image. These run the REAL runtime-12-b gate/hold helpers against the REAL Draft
// module in a vm sandbox, calling the gate DIRECTLY (index.html's own _terminalSubmitStagedAttachments
// is covered by the sibling .01 file), so the local entry condition is observed without a browser.
const gateNames = [
  // The full closure the gate actually runs: entry, the hold loop, the release action and the
  // retype/report half -- the same set.01's harness extracts, so a local hold
  // exercises the REAL loop (not a stub) all the way to release or to the not-sent notice.
  '_terminalHeldMachineName', '_terminalOwnerMachineUnreachable', '_terminalOwnerMachineRowUnreachable',
  '_terminalFrameReceiptEpoch', '_terminalAttachmentSubmitGate',
  '_terminalHoldRemoteSubmission', '_terminalOwnHeldLoop', '_terminalReleaseHeldEpisode',
  '_terminalHeldIssueRetries', '_terminalHeldFinalFailure', '_terminalRenderHeldNotice',
  // r3: the wait toast's dismissal -- `_terminalHeldFinalFailure` / `_terminalReleaseHeldEpisode`
  // both call it, so the harness must carry it too (it reads a global this sandbox stubs).
  '_terminalDismissHeldWaitToast',
  // r4: the same toast, announced at the START of index.html's pre-submit wait (before the gate).
  '_terminalAnnounceHeldSubmitWait',
  // r5: the toast's single owner -- the gate's non-hold exit calls it, and the hold engage takes
  // the ownership away from it, so the fast path (no hold) can never leave the toast behind.
  '_terminalEndHeldSubmitWait',
  '_terminalRetypeHeldSubmission', '_terminalReportHeldRetype', '_terminalHeldGenerationAdvanced',
  '_terminalParkedPreEnterInput',
];
const gateSource = gateNames
  .map(name => extractFunctionSource(runtime12b, name, { kind: 'function', sourcePath: runtime12bPath }).text)
  .join('\n\n');

function makeLocalGateHarness() {
  const toasts = [];
  const toastDismissals = [];
  const renders = [];
  const timers = [];
  const draft = AttachmentDraft.createDraft();
  // No machineName: this is the LOCAL session shape (`_terminalHeldMachineName` -> '').
  const session = { id: 's1', _terminalAttachmentDraft: draft, meta: {} };
  const sessions = new Map([['s1', session]]);
  const sandbox = {
    Number, String, Math, Array, Object, Promise, JSON, Map, Set, Date, Boolean, isNaN,
    state: { sessions, activeTab: 's1', token: 'tok' },
    toast(message, opts) { toasts.push({ message, opts }); },
    // r3: the real page's clearToastByKey (public/js/core/02-toast.js), so the tests can see the
    // keyed wait toast dropped when the hold releases or fails rather than assume it.
    clearToastByKey(key) { toastDismissals.push(key); },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    // The page's owner-locality predicate (index.html:11297). The gate reads it unconditionally
    // (runtime-12-b.js:683), so this LOCAL harness must supply it -- `false` = this same CTM.
    window: { TerminalAttachmentDraft: AttachmentDraft, _ctmSessionOwnedElsewhere: () => false },
    _terminalSettleAttachmentDeferredInput() {},
    // runtime-10.js / runtime-19.js seams the extracted hold closure reads. The local path never
    // reaches the retype (its generation is 0 -> 'generation_unknown'), so these are inert
    // recorders that keep a free-variable read from throwing if that path is ever taken.
    _terminalForwardObservedInput() { return true; },
    _resumeInputReadySignal() { return false; },
  };
  vm.createContext(sandbox);
  vm.runInContext('var _terminalHeldDeps = new Map();\n' + gateSource, sandbox);
  return {
    sandbox, draft, session, toasts, toastDismissals, renders, timers,
    deps: { renderDraft: id => { renders.push(id); } },
    addUploading() { return AttachmentDraft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-a', filename: 'local.png' }); },
    submit(opts) {
      return sandbox._terminalAttachmentSubmitGate('s1', session, draft, Object.assign({
        guardEnabled: true, enterData: '\r', deps: { renderDraft: id => { renders.push(id); } },
      }, opts || {}));
    },
    runOneTimer() { const t = timers.shift(); if (t) t.fn(); return !!t; },
    async tick() { await new Promise(resolve => setImmediate(resolve)); },
  };
}

test('a LOCAL session holds the Enter while its image uploads, instead of blocking or aborting', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  const pending = h.submit({ unresolved: [attachment] });
  await h.tick();
  assert.ok(h.draft.heldSubmission, 'a local session enters the same hold');
  assert.equal(h.draft.heldSubmission.phase, 'held');
  assert.equal(attachment.status, 'uploading', 'the local hold aborts no upload');
  assert.equal(h.draft.attachments.length, 1, 'the image is kept, not dropped');
  assert.equal(h.timers.length, 1, 'the hold waits on a 250ms tick, it does not spin');
  assert.ok(h.toasts.some(t => t.message === 'Waiting for the image to upload — your message will send with it.'),
    'the local notice reads naturally without a machine name');
  // r3: the wait toast is KEYED, so the hold's own end can drop it instead of leaving a stale
  // wait message on screen next to the submit's own toast.
  assert.ok(h.toasts.some(t => t.message === 'Waiting for the image to upload — your message will send with it.'
    && t.opts && t.opts.key === 'terminal-held-submit-waiting'), 'the wait toast carries the dismissal key');
  AttachmentDraft.markReady(h.draft, 'a', { attachmentId: 'srv-a' });
  AttachmentDraft.beginAttachment(h.draft, 'a');
  AttachmentDraft.markAttached(h.draft, 'a');
  h.runOneTimer();
  await h.tick();
  await h.tick();
  const result = await pending;
  assert.equal(result.stop, false, 'the released hold lets the normal submit path run');
  // The gate hands the released record to the caller at phase `releasing`; index.html's normal
  // submit path confirms the send and clears it (index.html:13309/13507 via completeSubmission,
  // and the.01 fix 2 test asserts that clear through the FULL submit path). This harness
  // calls the gate DIRECTLY, so the record is still `releasing` here.
  assert.equal(h.draft.heldSubmission.phase, 'releasing', 'the released local hold is handed to the caller');
  assert.equal(h.draft.attachments[0].status, 'attached', 'the image is attached when the text is sent');
  assert.ok(h.toastDismissals.includes('terminal-held-submit-waiting'),
    'the release drops the wait toast (the normal submit path toasts its own outcome)');
});

test('the pre-submit wait announces the hold the moment an attachment is held-waiting', () => {
  const h = makeLocalGateHarness();
  // Nothing staged: the wait has nothing to announce (the gate will not hold either).
  assert.equal(h.sandbox._terminalAnnounceHeldSubmitWait('s1'), false, 'no held-waiting attachment -> no toast');
  assert.equal(h.toasts.length, 0);
  // An `uploading` row IS the held-waiting set the gate holds on, so the wait must say so at once
  // instead of 6 s later, when the owner has an empty composer and nothing else on screen.
  h.addUploading();
  assert.equal(h.sandbox._terminalAnnounceHeldSubmitWait('s1'), true);
  assert.equal(h.toasts.length, 1, 'exactly one toast for the whole wait');
  assert.equal(h.toasts[0].message, 'Waiting for the image to upload — your message will send with it.');
  assert.equal(h.toasts[0].opts.key, 'terminal-held-submit-waiting', 'the hold reuses this one keyed toast');
  assert.equal(h.toasts[0].opts.duration, AttachmentDraft.HELD_SUBMIT_MAX_MS,
    'the toast API has no sticky mode, so the held toast lasts the hold deadline, not the 6 s wait');
  // An unknown session is silent rather than throwing.
  assert.equal(h.sandbox._terminalAnnounceHeldSubmitWait('nope'), false);
});

test('index.html announces the wait on its own pre-submit wait line (net-zero edit)', () => {
  assert.match(html, /if \(typeof _terminalAnnounceHeldSubmitWait === 'function'\) _terminalAnnounceHeldSubmitWait\(id\); const preSubmitWait = _terminalAwaitAttachmentsBeforeSubmit\(id, draft, TERMINAL_SUBMIT_ATTACHMENT_WAIT_MS\);/,
    'the announce sits on the existing wait line, so index.html gains no line');
  // The guard is the same `typeof` style the frozen file already uses for cross-file helpers
  // (index.html:12654 for _terminalRenderHeldNotice). It is not cosmetic: .01's vm sandbox
  // re-evaluates index.html's _terminalSubmitStagedAttachments with a fixed list of runtime-12-b
  // helpers, and a bare call would throw ReferenceError there (the sandbox does not carry this
  // helper). In the browser runtime-12-b.js is always loaded, so the call always runs.
  assert.match(html, /typeof _terminalAnnounceHeldSubmitWait === 'function'\)/);
});

test('the FAST path drops the announced waiting toast -- no hold engages, nothing is left behind', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  // The moment the Enter is accepted, with the chip still `uploading`.
  assert.equal(h.sandbox._terminalAnnounceHeldSubmitWait('s1'), true, 'the wait announces itself at Enter');
  assert.equal(h.toasts.length, 1);
  assert.equal(h.draft._terminalHeldWaitAnnounced, true, 'the toast belongs to the wait, unowned');
  // The image attaches INSIDE the pre-submit wait, so the gate sees no held-waiting attachment and
  // returns without holding -- the exit that used to leak the toast for its 600 s duration.
  void attachment;
  AttachmentDraft.markReady(h.draft, 'a', { attachmentId: 'srv-a' });
  AttachmentDraft.beginAttachment(h.draft, 'a');
  AttachmentDraft.markAttached(h.draft, 'a');
  const result = await h.submit({ unresolved: [] });
  assert.equal(result.stop, false, 'the fast path proceeds down the normal submit path');
  assert.equal(h.draft.heldSubmission || null, null, 'no hold engaged');
  assert.ok(h.toastDismissals.includes('terminal-held-submit-waiting'),
    'the gate drops the waiting toast on its non-hold exit');
  assert.equal(h.draft._terminalHeldWaitAnnounced, false, 'and it is no longer owned by the wait');
  assert.equal(h.toasts.filter(t => t.opts && t.opts.key === 'terminal-held-submit-waiting').length, 1,
    'dropped, never re-raised');
});

test('the hold KEEPS the announced toast -- exactly one raise, dropped on release', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  assert.equal(h.sandbox._terminalAnnounceHeldSubmitWait('s1'), true);
  const pending = h.submit({ unresolved: [attachment] });
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held');
  assert.equal(h.toasts.filter(t => t.opts && t.opts.key === 'terminal-held-submit-waiting').length, 1,
    'the engage site keeps the announced node instead of re-raising a second one (the ~6.2 s double toast)');
  assert.equal(h.draft._terminalHeldWaitAnnounced, false, 'the hold owns the toast from here');
  assert.equal(h.toastDismissals.length, 0, 'nothing drops it while the hold is still waiting');
  AttachmentDraft.markReady(h.draft, 'a', { attachmentId: 'srv-a' });
  AttachmentDraft.beginAttachment(h.draft, 'a');
  AttachmentDraft.markAttached(h.draft, 'a');
  h.runOneTimer();
  await h.tick();
  await h.tick();
  assert.equal((await pending).stop, false);
  assert.ok(h.toastDismissals.includes('terminal-held-submit-waiting'), 'the release drops it as before');
});

test('a held failure drops the announced toast', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  assert.equal(h.sandbox._terminalAnnounceHeldSubmitWait('s1'), true);
  const pending = h.submit({ unresolved: [attachment] });
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held');
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  h.runOneTimer();
  await h.tick();
  assert.equal((await pending).stop, true, 'a non-retryable failure ends the hold as not sent');
  assert.ok(h.toastDismissals.includes('terminal-held-submit-waiting'), 'the failure drops it');
});

test('a RETIRED session mid-hold still drops the announced toast (the loop\'s own failed exit)', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  assert.equal(h.sandbox._terminalAnnounceHeldSubmitWait('s1'), true);
  const pending = h.submit({ unresolved: [attachment] });
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held');
  // The owner closes the tab / the page retires the session: the loop's `!current || current._exited`
  // exit ends the hold WITHOUT _terminalHeldFinalFailure, so nothing else could drop the toast.
  h.sandbox.state.sessions.delete('s1');
  h.runOneTimer();
  await h.tick();
  assert.equal((await pending).stop, true, 'the hold ends');
  assert.ok(h.toastDismissals.includes('terminal-held-submit-waiting'),
    'the retired-session exit drops the wait toast too');
});

test('a LOCAL session\'s held Enter ignores the old "press Enter again" discard and keeps holding', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  // The caller's in-flight snapshot plus the old guard's confirming verdict: both are inert now.
  const pending = h.submit({ unresolved: [attachment], armed: { action: 'discard-and-send', armedUntil: 0 } });
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held', 'the discard verdict no longer sends without the image');
  assert.equal(attachment.status, 'uploading', 'the image is not aborted');
  assert.equal(h.session._terminalImageSubmitGuardUntil, 0, 'the guard window is cleared for the next Enter');
  // End the hold deterministically: deadline is far away, so drive it through a non-retryable failure.
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  h.runOneTimer();
  await h.tick();
  assert.equal((await pending).stop, true);
});

test('a LOCAL hold whose image ends Not sent keeps the text and shows the not-sent notice', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  h.session._terminalAttachmentDeferredInput = 'delete the backup';
  const pending = h.submit({ unresolved: [attachment] });
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held');
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  h.runOneTimer();
  await h.tick();
  const result = await pending;
  assert.equal(result.stop, true, 'the text is NOT submitted when the image is Not sent');
  assert.equal(h.draft.heldSubmission.phase, 'not_sent');
  assert.equal(h.draft.attachments.length, 1, 'the image is kept for Retry / Send-without-images');
  assert.ok(h.renders.length >= 1, 'the chip tray is re-rendered');
  // r3: 's1' is this harness's active tab, so the inline
  // notice is the message and the toast stays away.
  assert.equal(h.toasts.filter(t => String(t.message).startsWith('Not sent')).length, 0,
    'the active tab shows the inline notice only, never a duplicate toast');
  assert.ok(h.toastDismissals.includes('terminal-held-submit-waiting'),
    'the failure also drops the stale wait toast');
});

test('a BACKGROUND tab still gets the local not-sent toast, with wording true for any cause', async () => {
  const h = makeLocalGateHarness();
  const attachment = h.addUploading();
  h.sandbox.state.activeTab = 'other';   // the owner is looking at another session
  const pending = h.submit({ unresolved: [attachment] });
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held');
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  h.runOneTimer();
  await h.tick();
  assert.equal((await pending).stop, true);
  assert.equal(h.draft.heldSubmission.phase, 'not_sent');
  assert.ok(h.toasts.some(t => t.message === "Not sent — the image didn't upload. Your text is still in the box."),
    'a background tab gets the toast, and the local wording names no reachability cause');
});

// (moved from terminal-attachment-hold-control-bytes.01.test.js): a LOCAL session whose only
// upload ALREADY FAILED retryably still holds. The entry set is the draft's HELD-WAITING set
// (pending OR `failed` with `failureRetryable === true`), not the caller's in-flight `unresolved`
// snapshot, so a retryable row that landed before the gate ran opens the hold locally too.
test('a LOCAL session whose only upload already failed retryably holds instead of dropping it', async () => {
  const h = makeLocalGateHarness();
  const retryCalls = [];
  h.addUploading();
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_NETWORK', message: 'offline', retryable: true, status: 0 });
  assert.equal(h.draft.attachments[0].status, 'failed');
  assert.equal(h.draft.attachments[0].failureRetryable, true, 'the row is a retryable failure');
  // The caller's snapshot is EMPTY (the upload never reached this call in flight), exactly the shape
  // that used to slip past a local Enter.
  const pending = h.submit({
    unresolved: [],
    deps: {
      renderDraft: () => {},
      retryAttachment: (id, attachment, opts) => {
        retryCalls.push({ id, clientId: attachment.clientId, opts });
        return AttachmentDraft.retryFailed(h.draft, attachment.clientId, { phase: attachment.attachmentId ? 'attach' : 'upload' });
      },
    },
  });
  await h.tick();
  assert.ok(h.draft.heldSubmission, 'the retryable failure opens the hold locally too');
  assert.equal(h.draft.heldSubmission.phase, 'held');
  assert.equal(h.draft.attachments.length, 1, 'the image is NOT discarded');
  assert.equal(retryCalls.length, 1, 'the hold re-issues the retryable failure');
  assert.equal(h.draft.attachments[0].status, 'uploading', 'the retry flipped it back in flight');
  AttachmentDraft.markReady(h.draft, 'a', { attachmentId: 'srv-a' });
  AttachmentDraft.beginAttachment(h.draft, 'a');
  AttachmentDraft.markAttached(h.draft, 'a');
  h.runOneTimer();
  await h.tick();
  await h.tick();
  const result = await pending;
  assert.equal(result.stop, false, 'the released hold runs the normal submit path');
  assert.equal(h.draft.heldSubmission.phase, 'releasing', 'the released local hold is handed to the caller');
  assert.equal(h.draft.attachments[0].status, 'attached', 'the image is attached when the text is sent');
});

// (moved from terminal-attachment-hold-control-bytes.01.test.js): a NON-retryable failure is
// NOT in the held-waiting set, so a LOCAL session keeps today's path exactly -- the gate returns
// non-stop and opens no hold. (Mirrors the remote NON-retryable case in the sibling .01 file.)
test('a NON-retryable failed attachment on a local session settles with no hold', async () => {
  const h = makeLocalGateHarness();
  h.addUploading();
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  assert.equal(h.draft.attachments[0].failureRetryable, false, 'the row is a non-retryable failure');
  const result = await h.submit({ unresolved: [] });
  assert.equal(result.stop, false, 'the gate does not stop this submit');
  assert.equal(h.draft.heldSubmission || null, null, 'a non-retryable failure NEVER opens a hold');
  assert.equal(h.draft.attachments[0].status, 'failed', 'the gate itself never changes the row');
});
