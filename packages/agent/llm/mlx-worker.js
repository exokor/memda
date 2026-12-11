'use strict';

// Persistent MLX inference worker pool.
//
// The cold path (llm/mlx.js) spawns a fresh `python -c "load(); generate()"`
// per chat() call, so every turn of a multi-step agent loop re-loads the whole
// model from disk (~9s for Gemma E4B). Across a long loop that reload cost
// dominates and pushes eval jobs past their abort deadline.
//
// This pool keeps one long-lived python worker per (python, model, adapter):
// the model loads ONCE, then the worker serves many generate requests over a
// newline-delimited JSON protocol on stdin/stdout. Protocol lines are tagged
// with a sentinel so stray library output on stdout is ignored.

const { spawn: defaultSpawn } = require('child_process');

const WORKER_SENTINEL = '@@MLXW@@';
const WORKER_READY = '@@MLXW_READY@@';

function workerKey(python, model, adapterPath) {
  return [python || '', model || '', adapterPath || ''].join('\u0000');
}

function encodeRequestLine(payload) {
  // JSON.stringify escapes embedded newlines, so the result is a single line.
  return JSON.stringify(payload) + '\n';
}

function parseWorkerLine(line) {
  if (typeof line !== 'string' || !line) return null;
  if (line === WORKER_READY) return { type: 'ready' };
  if (!line.startsWith(WORKER_SENTINEL)) return null;
  try {
    const obj = JSON.parse(line.slice(WORKER_SENTINEL.length));
    return { type: 'result', ...obj };
  } catch {
    return null;
  }
}

// The python worker source. Loads the model once, announces readiness, then
// loops over stdin requests. Each response is one sentinel-tagged JSON line.
function buildWorkerPyScript() {
  return `
import json, sys, time
from mlx_lm import load, generate

SENT = ${JSON.stringify(WORKER_SENTINEL)}
READY = ${JSON.stringify(WORKER_READY)}

model_name = sys.argv[1]
adapter_path = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None

load_kwargs = {}
if adapter_path:
    load_kwargs["adapter_path"] = adapter_path
model, tokenizer = load(model_name, **load_kwargs)

print(READY, flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception as e:
        print(SENT + json.dumps({"id": None, "error": "bad request json: " + str(e)}), flush=True)
        continue
    rid = req.get("id")
    if req.get("shutdown"):
        break
    try:
        messages = req["messages"]
        max_tokens = int(req.get("max_tokens", 1024))
        prefix = req.get("forced_generation_prefix", "") or ""
        prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        if prefix:
            prompt = prompt + prefix
        t0 = time.time()
        text = generate(model, tokenizer, prompt=prompt, max_tokens=max_tokens, verbose=False)
        if prefix:
            text = prefix + text
        t1 = time.time()
        out = {
            "id": rid,
            "text": text,
            "output_tokens": len(tokenizer.encode(text)),
            "prompt_tokens": len(tokenizer.encode(prompt)),
            "latency_ms": round((t1 - t0) * 1000),
        }
        print(SENT + json.dumps(out), flush=True)
    except Exception as e:
        print(SENT + json.dumps({"id": rid, "error": str(e)}), flush=True)
`;
}

class MlxWorkerPool {
  constructor({ spawn = defaultSpawn } = {}) {
    this._spawn = spawn;
    this._workers = new Map(); // key -> worker state
  }

  _createWorker(key, spawnInfo) {
    const args = ['-u', '-c', buildWorkerPyScript(), spawnInfo.model, spawnInfo.adapterPath || ''];
    const child = this._spawn(spawnInfo.python, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TOKENIZERS_PARALLELISM: 'false' },
    });
    const worker = {
      key,
      child,
      ready: false,
      buf: '',
      stderr: '',
      queue: [],       // pending requests waiting for the worker
      current: null,   // in-flight request
      seq: 0,
      destroyed: false,
    };
    if (child.stdout) child.stdout.on('data', (d) => this._onStdout(worker, d));
    if (child.stderr) child.stderr.on('data', (d) => { worker.stderr = (worker.stderr + d.toString()).slice(-4000); });
    child.on('exit', (code, signal) => this._onExit(worker, code, signal));
    child.on('error', (err) => this._failAll(worker, err));
    this._workers.set(key, worker);
    return worker;
  }

  _onStdout(worker, data) {
    worker.buf += data.toString();
    let idx;
    while ((idx = worker.buf.indexOf('\n')) >= 0) {
      const line = worker.buf.slice(0, idx).trim();
      worker.buf = worker.buf.slice(idx + 1);
      const msg = parseWorkerLine(line);
      if (!msg) continue;
      if (msg.type === 'ready') {
        worker.ready = true;
        this._pump(worker);
        continue;
      }
      if (msg.type === 'result') this._resolveCurrent(worker, msg);
    }
  }

  _resolveCurrent(worker, msg) {
    const cur = worker.current;
    if (!cur) return;
    // ignore responses that don't match the in-flight id (stale after a respawn)
    if (msg.id != null && cur.id != null && String(msg.id) !== String(cur.id)) return;
    worker.current = null;
    if (cur.timer) clearTimeout(cur.timer);
    if (cur.onSignalAbort && cur.signal) cur.signal.removeEventListener('abort', cur.onSignalAbort);
    if (msg.error) cur.reject(new Error(msg.error));
    else cur.resolve(msg);
    this._pump(worker);
  }

  _onExit(worker, code, signal) {
    worker.destroyed = true;
    this._workers.delete(worker.key);
    const err = new Error(`MLX worker exited (code=${code}, signal=${signal})${worker.stderr ? '\n' + worker.stderr.slice(-300) : ''}`);
    this._failAll(worker, err);
  }

  _failAll(worker, err) {
    const pending = [];
    if (worker.current) { pending.push(worker.current); worker.current = null; }
    while (worker.queue.length) pending.push(worker.queue.shift());
    for (const p of pending) {
      if (p.timer) clearTimeout(p.timer);
      if (p.onSignalAbort && p.signal) p.signal.removeEventListener('abort', p.onSignalAbort);
      p.reject(err);
    }
  }

  _destroyWorker(worker) {
    if (worker.destroyed) return;
    worker.destroyed = true;
    this._workers.delete(worker.key);
    try { worker.child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  _pump(worker) {
    if (!worker.ready || worker.current || worker.destroyed) return;
    const next = worker.queue.shift();
    if (!next) return;
    worker.current = next;
    try {
      worker.child.stdin.write(encodeRequestLine({
        id: next.id,
        messages: next.payload.messages,
        max_tokens: next.payload.max_tokens,
        forced_generation_prefix: next.payload.forced_generation_prefix || '',
      }));
    } catch (err) {
      worker.current = null;
      next.reject(err);
    }
  }

  request(key, spawnInfo, payload, { timeoutMs = 600000, signal } = {}) {
    let worker = this._workers.get(key);
    if (!worker || worker.destroyed) worker = this._createWorker(key, spawnInfo);

    return new Promise((resolve, reject) => {
      const req = {
        id: `${key.length}_${++worker.seq}_${worker.seq * 7 + 13}`,
        payload,
        resolve,
        reject,
        signal,
        timer: null,
        onSignalAbort: null,
      };
      const cleanupAndDestroy = (err) => {
        // The python worker can't cleanly interrupt an in-flight generate, so a
        // timed-out / aborted request poisons the worker: destroy it so the next
        // request respawns fresh.
        if (req.timer) clearTimeout(req.timer);
        if (req.onSignalAbort && signal) signal.removeEventListener('abort', req.onSignalAbort);
        const w = this._workers.get(key);
        if (w && (w.current === req || w.queue.includes(req))) {
          w.queue = w.queue.filter((q) => q !== req);
          if (w.current === req) w.current = null;
        }
        this._destroyWorker(worker);
        req.reject(err);
      };
      if (timeoutMs && Number.isFinite(timeoutMs)) {
        req.timer = setTimeout(() => cleanupAndDestroy(new Error(`MLX worker request timed out after ${timeoutMs}ms`)), timeoutMs);
        if (req.timer.unref) req.timer.unref();
      }
      if (signal) {
        if (signal.aborted) { cleanupAndDestroy(new Error('aborted')); return; }
        req.onSignalAbort = () => cleanupAndDestroy(new Error('aborted'));
        signal.addEventListener('abort', req.onSignalAbort, { once: true });
      }
      worker.queue.push(req);
      this._pump(worker);
    });
  }

  shutdownAll() {
    for (const worker of this._workers.values()) {
      try { worker.child.stdin.write(encodeRequestLine({ shutdown: true })); } catch { /* ignore */ }
      try { worker.child.kill('SIGTERM'); } catch { /* ignore */ }
      worker.destroyed = true;
    }
    this._workers.clear();
  }
}

// Process-wide shared pool, lazily created.
let _sharedPool = null;
function sharedPool() {
  if (!_sharedPool) {
    _sharedPool = new MlxWorkerPool();
    const cleanup = () => { try { _sharedPool && _sharedPool.shutdownAll(); } catch { /* ignore */ } };
    process.once('exit', cleanup);
    process.once('SIGINT', () => { cleanup(); process.exit(130); });
    process.once('SIGTERM', () => { cleanup(); process.exit(143); });
  }
  return _sharedPool;
}

module.exports = {
  WORKER_SENTINEL,
  WORKER_READY,
  workerKey,
  encodeRequestLine,
  parseWorkerLine,
  buildWorkerPyScript,
  MlxWorkerPool,
  sharedPool,
};
