# stall-recall — the main-loop-stall recall experiment

Three files and one rule: **do the product's own detectors notice a known main-loop stall, and can
they size or attribute it?** The experiment injects a stall of a known kind and duration into an
isolated dev CTM, then reads back every surface the product writes.

| file | role |
|---|---|
| `inject.js` | `--require` preload for the dev instance: on a trigger file, blocks the main loop in one of the nine kinds and logs the true blocked ms |
| `run.js`   | drives an already-running dev instance: writes the trigger, waits, collects every surface, scores via `score.js` |
| `score.js` | pure scorer: injections + collected evidence → the recall matrix (detection / sizing / attribution) |

Nothing here ever touches ports **3456/3457** or the live install's data dir; both `inject.js` and `run.js`
refuse them independently. The runner never starts, restarts or stops a process — it writes the
trigger file and reads the surfaces.

## Run it

```bash
export PATH="$(dirname "$(bash tools/node-bin.sh)"):$PATH"

PORT=4836
DIR=/tmp/memda-dev-$PORT

# 1. start an isolated dev instance with the injector preloaded
CTM_INJECTOR_TRIGGER="$DIR/stall-recall-trigger" \
CTM_INJECTOR_LOG="$DIR/stall-recall-inject.log" \
CTM_INJECTOR_PORT="$PORT" \
CTM_INJECTOR_DATA_DIR="$DIR" \
NODE_OPTIONS="--require=$PWD/packages/ctm/tests-slow/stall-recall/inject.js" \
DEV_CTM_PORT="$PORT" \
  bash tools/dev.sh --fresh > "$DIR/dev.log" 2>&1

# 2. drive it (one kind, one repetition is the fast check)
node packages/ctm/tests-slow/stall-recall/run.js \
  --port "$PORT" --data-dir "$DIR" \
  --console-log "$DIR/dev.log" \
  --kinds S1b,S2 --reps 1 --settle-ms 30000

# 3. stop ONLY the instance you started
bash tools/dev.sh --stop "$PORT"
```

The runner prints the markdown matrix; `--json` prints the raw evidence, `--out <path>` writes the
full result object. With no `--kinds` it runs all nine kinds (`S1a S1b S2 S3 S4 S5 S6 S7 S8`) three
times each, 40 s apart — about 20 minutes.

## The nine kinds

| kind | what blocks the loop |
|---|---|
| `S1a` | JS busy loop, 400 ms |
| `S1b` | JS busy loop, 1500 ms |
| `S2`  | `execFileSync('sleep', ['0.8'])` |
| `S3`  | `JSON.stringify` of a large object |
| `S4`  | synchronous file write + read |
| `S5`  | synchronous SQLite query (recursive CTE) |
| `S6`  | allocation / GC pressure |
| `S7`  | 25 concurrent `execFile('true')` |
| `S8`  | a busy loop inside a named op (`runSyncProbed('eval-injected-busy-loop')`) |

## What counts as a detection

`score.js` implements the **corrected** rule used to re-score the first run — the scratch version
counted any value or any new row, which overstated recall (the status
endpoint was scored 27/27 although its figure never left 24–48 ms):

- a surface **detected** an injection only if it holds a record whose time window **overlaps** the
  injection **and** whose content is about a main-loop stall (the persisted `mainloop-stall` event,
  the `[main-stall] main heartbeat delayed Nms` console line, or an in-memory loop incident);
- a status endpoint that merely **returned a value** is not a detection — `event_loop_p99_ms` counts
  only when it crosses its alarm threshold (1000 ms);
- an **unrelated periodic row** (`host-threadpool`, `server-memory`, …) inside the window is not a
  detection;
- **sizing** is computed only where the surface reports a duration (`ms`) for that stall;
- **attribution** is true only when the record's content names the injected kind of work or the
  injecting function.

## Surfaces read by the runner

| surface | where |
|---|---|
| `dev-server-log` | the dev server console log (`--console-log`, default `<data-dir>/dev.log`) |
| `stall-jsonl.dev-data-dir` | `<data-dir>/logs/ctm-main-stalls.jsonl` (the product's `stallLogPath()` keeps a dev instance's rows under its own `logs/`; only the primary writes the shared live log dir) |
| `stall-jsonl.home-log` | the live install's `logs/ctm-main-stalls.jsonl` — **reported separately**: the file is shared with the primary, so only lines inside this run's own window are read, and a dev instance writing here is the injector's side effect, not a detector of its own |
| `telemetry.session_diagnostics` | `mainloop-stall` rows in `<data-dir>/telemetry.db` |
| `diagnostics.event-loop-incidents` | `GET /api/diagnostics/event-loop` → the in-memory incident ring |
| `services-status.golden_signals.event_loop_p99_ms` | `GET /api/services/status`, sampled once per injection and bound to that injection's window → reported as a **value**, never a detection on its own |
