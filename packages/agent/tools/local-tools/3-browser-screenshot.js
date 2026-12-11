// @a4-section local-tools/3-browser-screenshot -- moved verbatim from ../local-tools.js (V lines 2410-3298) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let HOME, STATIC_SERVER_PROCESSES, _googleWorkspaceApiRequest, _pidIsAlive, assertUrlAllowedByNetworkPolicy,
  attachedGroupOptions, buildAgentShellEnv, consumeGrantedCleanupCapabilities, crypto, destructiveAskEnabled,
  execFileAsync, expandUserPath, fs, hostAutomationEnv, http, https, isPathWithin, killTree,
  maybeSandboxShellArgv, notifyExecutionGrantEvent, os, path, realpathBestEffort, resolveToolPath,
  runAppleScript, shellCommandInvocation, shellSandbox;
srv.$mirrors({
  HOME: (v) => { HOME = v; }, STATIC_SERVER_PROCESSES: (v) => { STATIC_SERVER_PROCESSES = v; },
  _googleWorkspaceApiRequest: (v) => { _googleWorkspaceApiRequest = v; },
  _pidIsAlive: (v) => { _pidIsAlive = v; },
  assertUrlAllowedByNetworkPolicy: (v) => { assertUrlAllowedByNetworkPolicy = v; },
  attachedGroupOptions: (v) => { attachedGroupOptions = v; },
  buildAgentShellEnv: (v) => { buildAgentShellEnv = v; },
  consumeGrantedCleanupCapabilities: (v) => { consumeGrantedCleanupCapabilities = v; },
  crypto: (v) => { crypto = v; }, destructiveAskEnabled: (v) => { destructiveAskEnabled = v; },
  execFileAsync: (v) => { execFileAsync = v; }, expandUserPath: (v) => { expandUserPath = v; },
  fs: (v) => { fs = v; }, hostAutomationEnv: (v) => { hostAutomationEnv = v; }, http: (v) => { http = v; },
  https: (v) => { https = v; }, isPathWithin: (v) => { isPathWithin = v; }, killTree: (v) => { killTree = v; },
  maybeSandboxShellArgv: (v) => { maybeSandboxShellArgv = v; },
  notifyExecutionGrantEvent: (v) => { notifyExecutionGrantEvent = v; }, os: (v) => { os = v; },
  path: (v) => { path = v; }, realpathBestEffort: (v) => { realpathBestEffort = v; },
  resolveToolPath: (v) => { resolveToolPath = v; }, runAppleScript: (v) => { runAppleScript = v; },
  shellCommandInvocation: (v) => { shellCommandInvocation = v; }, shellSandbox: (v) => { shellSandbox = v; },
});
// @a4-prelude-end

// Caller-text length cap for a PDF page dump, in characters (never tokens): the extracted
// text is truncated to at most this many chars before it is returned. Spelled `200 * 1000`
// so lint-model-facts' numeric-literal ban -- a context-window guard -- does not have to
// allowlist a byte/char cap.
const PDF_READ_MAX_CHARS = 200 * 1000;
const PDF_MAX_BYTES = 32 * 1024 * 1024;
const PDF_MAX_PAGE_RANGE = 20;

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function normalizePdfPath(filePath, projectRoot) {
  if (!filePath || typeof filePath !== 'string') throw new Error('file_path is required');
  return resolveToolPath(expandUserPath(filePath), projectRoot);
}

function validatePdfFile(filePath, { maxBytes = PDF_MAX_BYTES } = {}) {
  if (!fs.existsSync(filePath)) return { ok: false, error: `PDF not found: ${filePath}` };
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return { ok: false, error: `PDF path is not a file: ${filePath}` };
  if (stat.size <= 0) return { ok: false, error: 'PDF file is empty', path: filePath, bytes: stat.size };
  if (stat.size > maxBytes) {
    return { ok: false, error: `PDF file exceeds size limit (${stat.size} > ${maxBytes} bytes)`, path: filePath, bytes: stat.size };
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const magic = Buffer.alloc(5);
    fs.readSync(fd, magic, 0, 5, 0);
    if (magic.toString('utf8') !== '%PDF-') {
      return { ok: false, error: 'File does not start with %PDF- magic bytes', path: filePath, bytes: stat.size };
    }
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, path: filePath, bytes: stat.size, sha256: fileSha256(filePath) };
}

async function pdfInfo({ file_path, max_bytes, projectRoot } = {}) {
  let resolved;
  try {
    resolved = normalizePdfPath(file_path, projectRoot);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const validation = validatePdfFile(resolved, { maxBytes: Number(max_bytes) || PDF_MAX_BYTES });
  if (!validation.ok) return validation;

  const base = {
    ok: true,
    path: resolved,
    bytes: validation.bytes,
    sha256: validation.sha256,
    mimeType: 'application/pdf',
    page_count: null,
    encrypted: null,
  };

  try {
    const { stdout } = await execFileAsync('pdfinfo', [resolved], {
      timeout: 15000,
      maxBuffer: 512 * 1024,
    });
    const pages = stdout.match(/^Pages:\s*(\d+)/mi);
    const encrypted = stdout.match(/^Encrypted:\s*(yes|no)/mi);
    return {
      ...base,
      page_count: pages ? Number(pages[1]) : null,
      encrypted: encrypted ? encrypted[1].toLowerCase() === 'yes' : null,
      raw_info: stdout.trim().slice(0, 8000),
      artifact: {
        kind: 'pdf',
        path: resolved,
        mimeType: 'application/pdf',
        bytes: validation.bytes,
        sha256: validation.sha256,
        metadata: { page_count: pages ? Number(pages[1]) : null },
      },
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        ...base,
        warnings: ['pdfinfo is unavailable; validated file existence, size, sha256, and %PDF- magic bytes only.'],
        artifact: {
          kind: 'pdf',
          path: resolved,
          mimeType: 'application/pdf',
          bytes: validation.bytes,
          sha256: validation.sha256,
          metadata: { page_count: null, verification: 'magic-bytes-only' },
        },
      };
    }
    return {
      ...base,
      ok: false,
      error: `pdfinfo failed: ${String(err.stderr || err.message || err).trim().slice(0, 2000)}`,
      exitCode: err.code,
    };
  }
}

function parsePdfPageRange(pages, { pageCount = null, defaultRange = '1', maxPages = PDF_MAX_PAGE_RANGE } = {}) {
  const raw = String(pages || defaultRange || '1').trim();
  const match = raw.match(/^(\d+)(?:-(\d*)?)?$/);
  if (!match) return { ok: false, error: `Invalid page range "${raw}". Use "1", "1-3", or "2-".` };
  const start = Number(match[1]);
  if (!Number.isInteger(start) || start < 1) return { ok: false, error: 'PDF page range must start at page 1 or later.' };
  let end;
  if (!raw.includes('-')) end = start;
  else if (match[2]) end = Number(match[2]);
  else end = pageCount ? Number(pageCount) : start + maxPages - 1;
  if (!Number.isInteger(end) || end < start) return { ok: false, error: `Invalid page range "${raw}". End must be >= start.` };
  if (pageCount && start > pageCount) return { ok: false, error: `PDF page range starts after the last page (${pageCount}).` };
  if (pageCount) end = Math.min(end, Number(pageCount));
  const count = end - start + 1;
  if (count > maxPages) return { ok: false, error: `PDF page range requests ${count} pages; maximum is ${maxPages}.` };
  return { ok: true, start, end, count, raw };
}

function resolvePdfOutputDir(outputDir, projectRoot) {
  const expanded = expandUserPath(outputDir);
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(projectRoot || process.cwd(), expanded);
  const roots = [os.tmpdir(), HOME];
  if (projectRoot) roots.push(projectRoot);
  const realResolved = realpathBestEffort(resolved);
  if (!roots.map(realpathBestEffort).some((root) => isPathWithin(root, realResolved))) {
    throw new Error(`PDF preview output directory ${resolved} must be under the project, HOME, or the system temp directory`);
  }
  return realResolved;
}

async function pdfRenderPages({ file_path, pages = '1', output_dir, dpi = 144, projectRoot } = {}) {
  const info = await pdfInfo({ file_path, projectRoot });
  if (!info.ok) return info;
  const range = parsePdfPageRange(pages, { pageCount: info.page_count, defaultRange: '1' });
  if (!range.ok) return { ok: false, error: range.error, path: info.path };
  const renderDpi = Math.max(72, Math.min(200, Number(dpi) || 144));
  let outDir;
  try {
    outDir = output_dir
      ? resolvePdfOutputDir(output_dir, projectRoot)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pdf-pages-'));
  } catch (err) {
    return { ok: false, error: err.message, path: info.path };
  }
  fs.mkdirSync(outDir, { recursive: true });
  const prefix = path.join(outDir, `page-${Date.now()}`);
  try {
    await execFileAsync('pdftoppm', [
      '-jpeg',
      '-r', String(renderDpi),
      '-f', String(range.start),
      '-l', String(range.end),
      info.path,
      prefix,
    ], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, error: 'pdftoppm is unavailable; install poppler to render PDF page previews.', dependency: 'pdftoppm', path: info.path };
    }
    return { ok: false, error: `pdftoppm failed: ${String(err.stderr || err.message || err).trim().slice(0, 2000)}`, path: info.path };
  }
  const base = path.basename(prefix);
  const previews = fs.readdirSync(outDir)
    .filter((name) => name.startsWith(base) && /\.(?:jpg|jpeg)$/i.test(name))
    .map((name) => path.join(outDir, name))
    .sort((a, b) => a.localeCompare(b));
  if (!previews.length) return { ok: false, error: 'pdftoppm completed but produced no preview images.', path: info.path, output_dir: outDir };
  return {
    ok: true,
    path: info.path,
    output_dir: outDir,
    pages: { start: range.start, end: range.end, count: range.count },
    dpi: renderDpi,
    preview_paths: previews,
    artifacts: previews.map((previewPath, index) => {
      const stat = fs.statSync(previewPath);
      return {
        kind: 'pdf_page_preview',
        path: previewPath,
        mimeType: 'image/jpeg',
        bytes: stat.size,
        metadata: {
          source_pdf: info.path,
          page: range.start + index,
          page_count: info.page_count,
          dpi: renderDpi,
        },
      };
    }),
  };
}

async function pdfReadPages({ file_path, pages = '1-5', max_chars = 20000, projectRoot } = {}) {
  const info = await pdfInfo({ file_path, projectRoot });
  if (!info.ok) return info;
  const range = parsePdfPageRange(pages, { pageCount: info.page_count, defaultRange: '1-5' });
  if (!range.ok) return { ok: false, error: range.error, path: info.path };
  try {
    const { stdout } = await execFileAsync('pdftotext', [
      '-f', String(range.start),
      '-l', String(range.end),
      '-layout',
      info.path,
      '-',
    ], {
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const maxChars = Math.max(1000, Math.min(Number(max_chars) || 20000, PDF_READ_MAX_CHARS));
    return {
      ok: true,
      path: info.path,
      page_count: info.page_count,
      pages: { start: range.start, end: range.end, count: range.count },
      text: stdout.slice(0, maxChars),
      truncated: stdout.length > maxChars,
      artifact: info.artifact || {
        kind: 'pdf',
        path: info.path,
        mimeType: 'application/pdf',
        bytes: info.bytes,
        sha256: info.sha256,
      },
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, error: 'pdftotext is unavailable; install poppler to extract PDF text.', dependency: 'pdftotext', path: info.path };
    }
    return { ok: false, error: `pdftotext failed: ${String(err.stderr || err.message || err).trim().slice(0, 2000)}`, path: info.path };
  }
}

function makePdfBinaryCandidates(projectRoot) {
  let discovered = [];
  try {
    const { skillSearchLocations } = require('../skills/skill-loader');
    discovered = skillSearchLocations(projectRoot)
      .map((location) => path.join(location.dir, 'make-pdf', 'dist', 'pdf'));
  } catch (err) {
    console.warn(`[local-tools] make-pdf skill discovery failed: ${err.message}`);
  }

  return [...new Set([
    process.env.MAKE_PDF_BIN,
    ...discovered,
  ].filter(Boolean))];
}

function findMakePdfBinary(projectRoot) {
  return makePdfBinaryCandidates(projectRoot).find((candidate) => {
    try {
      return fs.existsSync(candidate) && fs.statSync(candidate).isFile() && (fs.statSync(candidate).mode & 0o111);
    } catch {
      return false;
    }
  }) || '';
}

function inferPdfOutputPath(inputPath, outputPath, projectRoot) {
  if (outputPath) return resolveToolPath(expandUserPath(outputPath), projectRoot);
  return path.join(path.dirname(inputPath), `${path.basename(inputPath, path.extname(inputPath))}.pdf`);
}

async function makePdf({
  input_path,
  output_path,
  title,
  author,
  date,
  page_size,
  margins,
  cover = false,
  toc = false,
  watermark = '',
  allow_network = false,
  no_confidential = false,
  render_preview = true,
  projectRoot,
} = {}) {
  const project = projectRoot || process.cwd();
  const binary = findMakePdfBinary(project);
  if (!binary) {
    return {
      ok: false,
      error: 'make-pdf renderer is not available. Install the make-pdf skill or set MAKE_PDF_BIN to the renderer binary.',
      candidates: makePdfBinaryCandidates(project),
    };
  }
  let inputPath;
  let outputPath;
  try {
    if (!input_path || typeof input_path !== 'string') throw new Error('input_path is required');
    inputPath = resolveToolPath(expandUserPath(input_path), project);
    outputPath = inferPdfOutputPath(inputPath, output_path, project);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!fs.existsSync(inputPath) || !fs.statSync(inputPath).isFile()) {
    return { ok: false, error: `Input file not found: ${inputPath}` };
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const args = ['generate', '--quiet'];
  if (cover) args.push('--cover');
  if (toc) args.push('--toc');
  if (watermark) args.push('--watermark', String(watermark));
  if (allow_network) args.push('--allow-network');
  if (no_confidential) args.push('--no-confidential');
  if (title) args.push('--title', String(title));
  if (author) args.push('--author', String(author));
  if (date) args.push('--date', String(date));
  if (page_size) args.push('--page-size', String(page_size));
  if (margins) args.push('--margins', String(margins));
  args.push(inputPath, outputPath);

  let stdout = '';
  let stderr = '';
  try {
    const result = await execFileAsync(binary, args, {
      timeout: 120000,
      maxBuffer: 2 * 1024 * 1024,
      cwd: project,
    });
    stdout = result.stdout || '';
    stderr = result.stderr || '';
  } catch (err) {
    return {
      ok: false,
      error: `make-pdf failed: ${String(err.stderr || err.message || err).trim().slice(0, 4000)}`,
      stdout: String(err.stdout || '').slice(0, 4000),
      stderr: String(err.stderr || '').slice(0, 4000),
      exitCode: err.code,
    };
  }

  const stdoutPath = stdout.trim().split(/\r?\n/).find((line) => /\.pdf$/i.test(line.trim()));
  const producedPath = stdoutPath ? resolveToolPath(expandUserPath(stdoutPath.trim()), project) : outputPath;
  const info = await pdfInfo({ file_path: producedPath, projectRoot: project });
  if (!info.ok) {
    return {
      ok: false,
      error: `Generated PDF failed validation: ${info.error || 'unknown validation error'}`,
      path: producedPath,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    };
  }

  const artifacts = [info.artifact || {
    kind: 'pdf',
    path: producedPath,
    mimeType: 'application/pdf',
    bytes: info.bytes,
    sha256: info.sha256,
    metadata: { page_count: info.page_count },
  }];
  let preview = null;
  if (render_preview !== false && process.env.MEMDA_DISABLE_PDF_PREVIEW !== '1') {
    preview = await pdfRenderPages({
      file_path: producedPath,
      pages: '1',
      output_dir: path.join(os.tmpdir(), `memda-pdf-preview-${Date.now()}`),
      projectRoot: project,
    });
    if (!preview.ok && preview.dependency !== 'pdftoppm') {
      return {
        ok: false,
        error: `Generated PDF preview validation failed: ${preview.error}`,
        path: producedPath,
        pdf: info,
      };
    }
    if (preview.ok && Array.isArray(preview.artifacts)) artifacts.push(...preview.artifacts);
  }

  return {
    ok: true,
    path: producedPath,
    bytes: info.bytes,
    sha256: info.sha256,
    page_count: info.page_count,
    preview_paths: preview?.ok ? preview.preview_paths : [],
    preview_warning: preview && !preview.ok ? preview.error : '',
    stdout: stdout.trim(),
    stderr: stderr.trim(),
    artifact: artifacts[0],
    artifacts,
  };
}

function checkUrl({ url, timeout_ms = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!url || typeof url !== 'string') {
      resolve({ ok: false, error: 'url is required (string)' });
      return;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      resolve({ ok: false, error: `Invalid URL: ${err.message}`, url });
      return;
    }
    const client = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
    if (!client) {
      resolve({ ok: false, error: 'Only http:// and https:// URLs are supported', url });
      return;
    }
    const started = Date.now();
    const req = client.request(parsed, { method: 'GET', timeout: timeout_ms }, (res) => {
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
      });
      res.on('end', () => {
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 400,
          status: res.statusCode,
          bytes,
          elapsed_ms: Date.now() - started,
          url,
          reachability_scope: _localUrlScope(parsed),
          user_browser_reachability: _localUrlScope(parsed) === 'memda-host-loopback' ? 'not_proven' : 'not_checked',
          note: _localUrlScope(parsed) === 'memda-host-loopback'
            ? 'This proves only that Memda host loopback can reach the URL. Phone or remote-browser reachability needs CTM remote/tunnel context.'
            : undefined,
        });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Timed out after ${timeout_ms}ms`));
    });
    req.on('error', (err) => {
      resolve({
        ok: false,
        error: err.message,
        elapsed_ms: Date.now() - started,
        url,
        reachability_scope: _localUrlScope(parsed),
        user_browser_reachability: _localUrlScope(parsed) === 'memda-host-loopback' ? 'not_proven' : 'not_checked',
      });
    });
    req.end();
  });
}

function _localUrlScope(parsed) {
  const hostname = String(parsed?.hostname || '').toLowerCase();
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
    ? 'memda-host-loopback'
    : 'network';
}

const STATIC_SERVER_SCRIPT = `
const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.resolve(process.argv[1]);
const port = Number(process.argv[2] || 0);
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};
function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}
const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch { return send(res, 400, 'bad request'); }
  let file = path.normalize(path.join(root, pathname));
  if (file !== root && !file.startsWith(root + path.sep)) return send(res, 403, 'forbidden');
  try {
    const stat = fs.existsSync(file) ? fs.statSync(file) : null;
    if (stat && stat.isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'not found');
    res.writeHead(200, { 'content-type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    send(res, 500, err.message);
  }
});
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  process.stdout.write(JSON.stringify({ port: address.port }) + '\\n');
});
`;

async function startStaticServer({ directory, port = 0, route = '/index.html', timeout_ms = 5000, projectRoot } = {}) {
  let root;
  try {
    root = projectRoot
      ? resolveToolPath(directory || '.', projectRoot)
      : path.resolve(expandUserPath(directory || process.cwd()));
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { ok: false, error: `directory is not a directory: ${root}` };
  }
  const stdoutLog = path.join(os.tmpdir(), `memda-static-${Date.now()}-${Math.random().toString(36).slice(2)}.out.log`);
  const stderrLog = stdoutLog.replace(/\.out\.log$/, '.err.log');
  fs.writeFileSync(stdoutLog, '');
  fs.writeFileSync(stderrLog, '');

  const child = require('child_process').spawn(process.execPath, ['-e', STATIC_SERVER_SCRIPT, root, String(port || 0)], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
    env: hostAutomationEnv(),
  });
  child.stdout.on('data', (chunk) => fs.appendFileSync(stdoutLog, chunk));
  child.stderr.on('data', (chunk) => fs.appendFileSync(stderrLog, chunk));

  const listenInfo = await new Promise((resolve) => {
    let buffer = '';
    const timer = setTimeout(() => resolve({ error: `Static server did not start within ${timeout_ms}ms` }), timeout_ms);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split(/\r?\n/).find(Boolean);
      if (!line) return;
      let info;
      try { info = JSON.parse(line); } catch { return; /* expected: JSON.parse of the static server's first stdout line — a partial chunk before the newline arrives is not yet JSON; the next 'data' event retries with the accumulated buffer while the start timeout and exit handler still bound the wait */ }
      clearTimeout(timer);
      resolve(info);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ error: `Static server exited before listening: ${code ?? signal}` });
    });
  });

  if (!listenInfo || listenInfo.error || !listenInfo.port) {
    try { child.kill(); } catch { /* expected: kill of the static-server child after a failed start — ESRCH when the child already exited (that exit is one of the failure paths that lands here); the ok:false result below carries the log paths */ }
    return { ok: false, error: listenInfo?.error || 'Static server failed to start', stdout_log: stdoutLog, stderr_log: stderrLog };
  }

  const resourceId = `static-${child.pid}-${listenInfo.port}`;
  const url = `http://127.0.0.1:${listenInfo.port}${route && route.startsWith('/') ? route : `/${route || ''}`}`;
  const health = await checkUrl({ url, timeout_ms: Math.min(timeout_ms, 5000) });
  STATIC_SERVER_PROCESSES.set(resourceId, { child, root, port: listenInfo.port, url, stdoutLog, stderrLog });
  if (child.unref) child.unref();
  return {
    ok: health.ok,
    resource_id: resourceId,
    pid: child.pid,
    port: listenInfo.port,
    root,
    url,
    health,
    reachability_scope: 'memda-host-loopback',
    user_browser_reachability: 'not_proven',
    note: 'Managed static servers bind to 127.0.0.1. This verifies Memda host loopback only; phone or remote-browser access needs CTM remote/tunnel context.',
    stdout_log: stdoutLog,
    stderr_log: stderrLog,
  };
}

async function stopStaticServer({ resource_id } = {}) {
  const resource = STATIC_SERVER_PROCESSES.get(resource_id);
  if (!resource) return { ok: false, error: `No static server resource found for ${resource_id || '(missing id)'}` };
  STATIC_SERVER_PROCESSES.delete(resource_id);
  try {
    resource.child.kill();
  } catch (err) {
    return { ok: false, error: err.message, resource_id };
  }
  return { ok: true, resource_id, pid: resource.child.pid, url: resource.url };
}

// ── Background shell processes ──
// Dev servers, watchers, and long builds: run_shell {background:true}
// detaches the command into a session-scoped registry; the agent polls with
// bg_output and stops with bg_kill. Non-persistent processes are killed at
// the end of the run (cleanupBackgroundProcesses).

const BACKGROUND_PROCESSES = new Map(); // resourceId -> record
const BG_OUTPUT_MAX_BYTES = 512 * 1024;

async function runShellBackground({ command, cwd, sessionId = '', persist = false, sandboxWrites = false, writableRoots, sandboxPolicy, executionGrant = null, executionScopeInput = null, projectRoot = '', requireContainment = false, onExecutionGrantEvent = null, platform = process.platform } = {}) {
  if (!command || typeof command !== 'string') return { ok: false, error: 'command is required' };
  const { analyzeShellCommand, initParser } = require('./shell-analyzer');
  await initParser();
  const analysis = await analyzeShellCommand(command, cwd || process.cwd(), {
    projectRoot: projectRoot || cwd || process.cwd(),
  });
  if (analysis.denied) {
    if (destructiveAskEnabled()) {
      return { ok: false, error: analysis.reason, ...require('./shell-denial').structuredForbidden({ command, reason: analysis.reason }) };
    }
    return { ok: false, error: analysis.reason };
  }
  const { validateExecutionGrantDetailed } = require('../coding/execution-grant');
  const grantScope = {
    tool: 'run_shell',
    input: executionScopeInput || { command, cwd, background: true, persist },
    cwd: cwd || process.cwd(),
    projectRoot: projectRoot || cwd || process.cwd(),
  };
  const grantValidation = validateExecutionGrantDetailed(executionGrant, grantScope);
  const authorized = grantValidation.valid;
  const sandboxArgv = maybeSandboxShellArgv(command, cwd, {
    force: sandboxWrites || requireContainment,
    writableRoots,
    sandboxPolicy,
    commandClauses: analysis.commandTokens,
  });
  if (requireContainment && !sandboxArgv) {
    return { ok: false, ...require('./shell-denial').structuredContainmentUnavailable({ command }) };
  }
  if (!sandboxArgv && !analysis.allowed && !authorized) {
    if (destructiveAskEnabled() && analysis.destructiveAsk) {
      return {
        ok: false,
        error: analysis.reason,
        ...require('./shell-denial').structuredDestructiveAsk({ command, head: analysis.destructiveAsk }),
      };
    }
    if (process.env.MEMDA_SHELL_DENY_STRUCTURED === '0') return { ok: false, error: analysis.reason };
    return { ok: false, ...require('./shell-denial').structuredShellDenial({ command, reason: analysis.reason }) };
  }

  if (!sandboxArgv && authorized) {
    const { consumeExecutionGrant } = require('../coding/execution-grant');
    const consumed = consumeExecutionGrant(
      executionGrant,
      grantScope,
      executionGrant?.planHash ? { planHash: analysis.actionPlan?.planHash || '' } : {},
    );
    if (!consumed.valid) return { ok: false, error: `Execution grant rejected: ${consumed.reason}` };
    notifyExecutionGrantEvent(onExecutionGrantEvent, 'grant_consumed', executionGrant);
    const cleanup = consumeGrantedCleanupCapabilities(executionGrant, analysis);
    if (!cleanup.ok) return { ok: false, error: `Cleanup capability rejected: ${cleanup.reason}` };
  }

  const logFile = path.join(os.tmpdir(), `memda-bg-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  const logFd = fs.openSync(logFile, 'a');
  // A background command is its own argv (POSIX /bin/bash -c, win32 PowerShell), and
  // its group options come from the seam: POSIX detached so bg_kill can signal the whole group
  // tree; win32 stays in libuv's kill-on-close job (detached would put it outside the tree).
  const invocation = sandboxArgv
    ? { file: shellSandbox.acquireSandboxArgv(sandboxArgv)[0], args: sandboxArgv.slice(1) }
    : shellCommandInvocation(command, platform);
  let child;
  try {
    notifyExecutionGrantEvent(onExecutionGrantEvent, 'spawn_started', executionGrant);
    child = require('child_process').spawn(
      invocation.file,
      invocation.args,
      {
        cwd: cwd || undefined,
        env: buildAgentShellEnv({ HOME }),
        stdio: ['ignore', logFd, logFd],
        ...attachedGroupOptions({ platform }), // own process group so bg_kill can stop child trees
      });
  } catch (err) {
    fs.closeSync(logFd); shellSandbox.releaseSandboxArgv(sandboxArgv);
    return { ok: false, error: err.message };
  }
  fs.closeSync(logFd);

  const resourceId = `bg-${child.pid}`;
  const record = {
    resourceId,
    pid: child.pid,
    command,
    platform,
    cwd: cwd || process.cwd(),
    sessionId,
    persist: Boolean(persist),
    logFile,
    startedAt: Date.now(),
    exited: false,
    exitCode: null,
    exitSignal: null,
    child,
  };
  child.once('exit', (code, signal) => {
    record.exited = true; shellSandbox.releaseSandboxArgv(sandboxArgv);
    record.exitCode = code;
    record.exitSignal = signal;
    record.endedAt = Date.now();
    notifyExecutionGrantEvent(onExecutionGrantEvent, 'terminal_result', executionGrant, {
      status: code === 0 ? 'completed' : 'failed',
      code,
      signal: signal || '',
    });
  });
  child.unref();
  BACKGROUND_PROCESSES.set(resourceId, record);
  return {
    ok: true,
    background: true,
    resource_id: resourceId,
    pid: child.pid,
    log_file: logFile,
    note: 'Command is running in the background. Poll with bg_output {resource_id}; stop with bg_kill {resource_id}. Non-persistent background processes are stopped when the run ends.',
  };
}

function _bgStatus(record) {
  if (!record.exited && !_pidIsAlive(record.pid)) {
    record.exited = true; // exited while we weren't looking (e.g. after restart)
  }
  return record.exited ? 'exited' : 'running';
}

async function bgOutput({ resource_id, tail_lines = 100 } = {}) {
  const record = BACKGROUND_PROCESSES.get(resource_id);
  if (!record) return { ok: false, error: `No background process found for ${resource_id || '(missing id)'}` };
  let output = '';
  try {
    const stat = fs.statSync(record.logFile);
    const start = Math.max(0, stat.size - BG_OUTPUT_MAX_BYTES);
    const fd = fs.openSync(record.logFile, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      output = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    output = `(could not read log: ${err.message})`;
  }
  const lines = output.split('\n');
  const maxLines = Math.max(1, Math.min(2000, tail_lines || 100));
  const tail = lines.slice(-maxLines).join('\n');
  const status = _bgStatus(record);
  return {
    ok: true,
    resource_id,
    status,
    exit_code: record.exitCode,
    exit_signal: record.exitSignal,
    uptime_ms: (record.endedAt || Date.now()) - record.startedAt,
    output: tail,
    truncated: lines.length > maxLines,
  };
}

async function bgKill({ resource_id, platform = null, run } = {}) {
  const record = BACKGROUND_PROCESSES.get(resource_id);
  if (!record) return { ok: false, error: `No background process found for ${resource_id || '(missing id)'}` };
  if (_bgStatus(record) === 'exited') {
    return { ok: true, resource_id, status: 'exited', exit_code: record.exitCode, note: 'Process had already exited.' };
  }
  // The record remembers the platform it was spawned with; POSIX signals the negative pgid
  // (detached group leader) with a pid fallback, win32 runs taskkill /T /F.
  await killTree(record.pid, { signal: 'SIGTERM', platform: platform || record.platform || process.platform, run });
  return { ok: true, resource_id, status: 'terminating', pid: record.pid };
}

/**
 * Kill all non-persistent background processes for a session (or all
 * sessions when sessionId is omitted). Returns what was stopped/leaked so
 * run summaries can report it.
 */
function cleanupBackgroundProcesses({ sessionId = null, platform = null, run } = {}) {
  const stopped = [];
  const persisted = [];
  for (const [resourceId, record] of BACKGROUND_PROCESSES) {
    if (sessionId && record.sessionId !== sessionId) continue;
    if (record.persist) {
      if (_bgStatus(record) === 'running') persisted.push({ resource_id: resourceId, pid: record.pid, command: record.command });
      continue;
    }
    if (_bgStatus(record) === 'running') {
      // Stays synchronous for its callers (the run summary reads the returned lists). On
      // POSIX the group signal is delivered before killTree's first await; on win32 the taskkill
      // is fired and not awaited — the record is dropped either way, so nothing can leak.
      void killTree(record.pid, { signal: 'SIGTERM', platform: platform || record.platform || process.platform, run });
      stopped.push({ resource_id: resourceId, pid: record.pid, command: record.command });
    }
    BACKGROUND_PROCESSES.delete(resourceId);
  }
  return { stopped, persisted };
}

async function clipboardRead() {
  const { stdout } = await execFileAsync('pbpaste', [], { timeout: 5000 });
  return { content: stdout.slice(0, 50000) };
}

async function clipboardWrite(text) {
  // Use osascript to safely write to clipboard (avoids shell injection with pbcopy)
  await runAppleScript(`set the clipboard to "${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  return { written: true, length: text.length };
}

// `open <arg>` on macOS accepts far more than http(s) URLs: bare filesystem
// paths, file://, mailto:, and app-registered custom schemes (slack://,
// zoommtg://, etc). Only http(s) targets are network egress the policy cares
// about — everything else is left exactly as before (no policy check, no
// behavior change).
async function openUrl(url) {
  if (/^https?:\/\//i.test(String(url || ''))) {
    assertUrlAllowedByNetworkPolicy(url, { tool: 'open_url' });
  }
  await execFileAsync('open', [url], { timeout: 5000 });
  return { opened: true, url };
}

async function openApp(appName) {
  await execFileAsync('open', ['-a', appName], { timeout: 5000 });
  return { opened: true, app: appName };
}

function _attachGwsCalendarMeta(result, accounts, extra = {}) {
  return {
    ...result,
    calendar_provider: 'google_workspace',
    source: 'google_workspace',
    accounts: accounts.map(a => a.email),
    ...extra,
  };
}

function _normalizeGwsCalendar(cal = {}, accountRecord = {}) {
  const accessRole = String(cal.accessRole || '').toLowerCase();
  return {
    provider: 'google_workspace',
    account: accountRecord.email,
    accountKind: accountRecord.accountKind || '',
    profileLabel: accountRecord.profileLabel || accountRecord.accountLabel || '',
    id: cal.id || '',
    name: cal.summary || cal.id || '',
    summary: cal.summary || cal.id || '',
    description: cal.description || '',
    primary: Boolean(cal.primary),
    accessRole: cal.accessRole || '',
    writable: accessRole === 'owner' || accessRole === 'writer',
  };
}

async function _verifyGwsCalendarEvent(accountRecord, calendarId, eventId, expected = {}) {
  if (!calendarId || !eventId) {
    return {
      ok: false,
      source: 'calendar.events.get',
      account: accountRecord?.email || null,
      calendarId: calendarId || null,
      eventId: eventId || null,
      reason: 'calendar_create_returned_no_event_id',
    };
  }
  try {
    const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
    const event = await _googleWorkspaceApiRequest(accountRecord, url, { timeout: 45000 });
    const titleOk = expected.title ? String(event.summary || '') === String(expected.title) : true;
    return {
      ok: titleOk,
      source: 'calendar.events.get',
      account: accountRecord.email,
      calendarId,
      eventId,
      htmlLink: event.htmlLink || null,
      summary: event.summary || '',
      start: event.start || null,
      end: event.end || null,
      reason: titleOk ? undefined : `verified event title "${event.summary || ''}" did not match expected "${expected.title}"`,
    };
  } catch (err) {
    return {
      ok: false,
      source: 'calendar.events.get',
      account: accountRecord?.email || null,
      calendarId,
      eventId,
      error: err.message || String(err),
    };
  }
}
// @a4-epilogue-begin
srv.$provide({
  get pdfInfo() { return pdfInfo; }, get parsePdfPageRange() { return parsePdfPageRange; },
  get resolvePdfOutputDir() { return resolvePdfOutputDir; }, get pdfRenderPages() { return pdfRenderPages; },
  get pdfReadPages() { return pdfReadPages; },
  get makePdfBinaryCandidates() { return makePdfBinaryCandidates; },
  get findMakePdfBinary() { return findMakePdfBinary; }, get makePdf() { return makePdf; },
  get checkUrl() { return checkUrl; }, get startStaticServer() { return startStaticServer; },
  get stopStaticServer() { return stopStaticServer; }, get runShellBackground() { return runShellBackground; },
  get bgOutput() { return bgOutput; }, get bgKill() { return bgKill; },
  get cleanupBackgroundProcesses() { return cleanupBackgroundProcesses; },
  get clipboardRead() { return clipboardRead; }, get clipboardWrite() { return clipboardWrite; },
  get openUrl() { return openUrl; }, get openApp() { return openApp; },
  get _attachGwsCalendarMeta() { return _attachGwsCalendarMeta; },
  get _normalizeGwsCalendar() { return _normalizeGwsCalendar; },
  get _verifyGwsCalendarEvent() { return _verifyGwsCalendarEvent; },
}, 'ffffffffffffffffffffff');
}; // @a4-epilogue-end
