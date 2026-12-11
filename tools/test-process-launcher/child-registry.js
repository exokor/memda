// @a4-section test-process-launcher/child-registry -- moved verbatim from ../test-process-launcher.js (V lines 172-323) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let crypto, descendantState, fs, isDescendantOf, path, processStart, registryOwnerState, writeJsonAtomic;
srv.$mirrors({
  crypto: (v) => { crypto = v; }, descendantState: (v) => { descendantState = v; }, fs: (v) => { fs = v; },
  isDescendantOf: (v) => { isDescendantOf = v; }, path: (v) => { path = v; },
  processStart: (v) => { processStart = v; }, registryOwnerState: (v) => { registryOwnerState = v; },
  writeJsonAtomic: (v) => { writeJsonAtomic = v; },
});
// @a4-prelude-end
function assertParentRegistryShape(parent) {
  if (!parent || typeof parent.path !== 'string' || !path.isAbsolute(parent.path) || /[\x00-\x1f\x7f]/.test(parent.path)
      || typeof parent.generation !== 'string' || !parent.generation || ['.', '..'].includes(parent.generation) || /[\\/\x00-\x1f\x7f]/.test(parent.generation)
      || !Number.isInteger(parent.ownerPid) || parent.ownerPid < 1) throw new Error('invalid parent process registry descriptor');
}
class ChildProcessRegistry {
  constructor({ registryPath, parentRegistries = [], controllerParent, now = () => new Date(), fsImpl = fs, startOf = processStart } = {}) {
    if (!registryPath) throw new Error('ChildProcessRegistry registryPath is required');
    if(!Array.isArray(parentRegistries))throw new Error('invalid parent process registries');
    for(const parent of parentRegistries)assertParentRegistryShape(parent);
    let controller;
    if(controllerParent !== undefined) {
      try {
        controller=JSON.parse(controllerParent);
        assertParentRegistryShape(controller);
        const stat=fsImpl.lstatSync(controller.path);
        if(!stat.isFile()||stat.isSymbolicLink()||fsImpl.realpathSync(controller.path)!==controller.path||(typeof process.getuid==='function'&&stat.uid!==process.getuid())
            ||typeof controller.ownerStart!=='string'||!controller.ownerStart||registryOwnerState(controller,{fsImpl})!=='LIVE'||!isDescendantOf(process.pid,controller.ownerPid))throw new Error('not a canonical owned live ancestor');
      } catch(error){throw new Error(`invalid controller registry parent: ${error.message}`);}
    }
    this.registryPath = registryPath;
    this.now = now;
    this.fsImpl = fsImpl;
    this.startOf = startOf;
    this.generation = crypto.randomUUID();
    this.ownerPid = process.pid;
    this.ownerStart = processStart(process.pid);
    this.children = new Map();
    this.parentLinks = [];
    this._write();
    const parents=new Map([...parentRegistries,...(controller?[controller]:[])].map(parent=>[`${parent.path}\0${parent.generation}\0${parent.ownerPid}\0${parent.ownerStart}`,parent]));
    for (const parent of parents.values()) this._publishParentLink(parent);
  }

  _publishParentLink(parent) {
    assertParentRegistryShape(parent);
    const dir = `${parent.path}.delegates`;
    this.fsImpl.mkdirSync(dir, { recursive: true });
    if(this.fsImpl.lstatSync(dir).isSymbolicLink()||!this.fsImpl.lstatSync(dir).isDirectory())throw new Error('invalid parent registry delegates directory');
    const target = path.join(dir, `${this.generation}.json`);
    const staged = path.join(dir, `.${this.generation}-${process.pid}.tmp`);
    this.fsImpl.writeFileSync(staged, JSON.stringify(this.ownershipDescriptor()));
    this.fsImpl.renameSync(staged, target);
    this.parentLinks.push({ parent, target });
  }

  _at() { return new Date(this.now()).toISOString(); }

  _write() {
    writeJsonAtomic(this.registryPath, this.snapshot(), this.fsImpl);
  }

  register(row) {
    if (!row?.id) throw new Error('child registration requires id');
    if (this.children.has(row.id)) throw new Error(`duplicate child registration: ${row.id}`);
    this.children.set(row.id, { ...row, state: 'registered', registeredAt: this._at(), pid: null });
    this._write();
  }

  markSpawned(id, pid, { pgid = null, detached = false } = {}) {
    const row = this.children.get(id);
    if (!row || row.state !== 'registered') throw new Error(`child ${id} was not registered before spawn`);
    row.state = 'running';
    row.pid = Number(pid) || null;
    row.pgid = Number.isInteger(pgid) && pgid > 0 ? pgid : null;
    row.detached = !!detached;
    try { row.birth = row.pid ? this.startOf(row.pid) || null : null; } catch { row.birth = null; }
    row.spawnedAt = this._at();
    row.lastHeartbeatAt = row.spawnedAt;
    this._write();
  }

  recordExit(id, terminal = {}) {
    const row = this.children.get(id);
    if (!row || (row.state !== 'running' && row.state !== 'unproven')) return false;
    row.leaderExited = true;
    row.exitAt = this._at();
    row.exitCode = terminal.code ?? null;
    row.exitSignal = terminal.signal ?? null;
    this._write();
    return true;
  }

  heartbeat(id, detail = {}) {
    // Memory only -- a 5s tick per
    // running child used to rewrite the WHOLE children.json file on every
    // beat (~concurrency / 5 rewrites/s for a whole lane). register /
    // markSpawned / finish still call _write() below, so children.json still
    // reflects every state transition; only the high-frequency liveness
    // ping stops touching disk. Verdict/timeout/stall semantics are
    // unaffected -- nothing reads this row's lastHeartbeatAt/progress off
    // disk (stall detection uses the launcher's own in-memory
    // lastProgressAt, not the registry).
    const row = this.children.get(id);
    if (!row || row.state !== 'running') return false;
    row.lastHeartbeatAt = this._at();
    row.progress = { ...detail };
    return true;
  }

  finish(id, terminal = {}) {
    const row = this.children.get(id);
    if (!row) throw new Error(`unknown child ${id}`);
    row.state = 'finished';
    row.finishedAt = this._at();
    Object.assign(row, terminal);
    this._write();
  }

  recordUnproven(id, detail = {}) {
    const row = this.children.get(id);
    if (!row || (row.state !== 'registered' && row.state !== 'running')) throw new Error(`cannot mark unknown child ${id} unproven`);
    row.state = 'unproven';
    row.unprovenAt = this._at();
    Object.assign(row, detail);
    this._write();
  }

  snapshot() {
    return {
      generation: this.generation,
      ownerPid: this.ownerPid,
      ownerStart: this.ownerStart,
      children: [...this.children.values()].map((row) => JSON.parse(JSON.stringify(row))),
    };
  }

  ownershipDescriptor() { return Object.freeze({ path: this.fsImpl.realpathSync ? this.fsImpl.realpathSync(this.registryPath) : this.registryPath, generation: this.generation, ownerPid: this.ownerPid, ownerStart: this.ownerStart }); }

  retireParentLinks() {
    try { if (descendantState(this.ownershipDescriptor(), { fsImpl: this.fsImpl }) !== 'DEAD') return false; }
    catch { return false; }
    let complete = true;
    for (const { parent, target } of this.parentLinks) {
      try {
        const parentStat = this.fsImpl.lstatSync(parent.path);
        const delegateDir = `${parent.path}.delegates`;
        const delegateStat = this.fsImpl.lstatSync(delegateDir);
        if (!parentStat.isFile() || parentStat.isSymbolicLink() || !delegateStat.isDirectory() || delegateStat.isSymbolicLink()) { complete = false; continue; }
        const stat = this.fsImpl.lstatSync(target);
        if (!stat.isFile() || stat.isSymbolicLink() || this.fsImpl.realpathSync(target) !== target
          || (typeof process.getuid === 'function' && (parentStat.uid !== process.getuid() || stat.uid !== process.getuid()))) { complete = false; continue; }
        const parentDoc = JSON.parse(this.fsImpl.readFileSync(parent.path, 'utf8'));
        if (parentDoc.generation !== parent.generation || parentDoc.ownerPid !== parent.ownerPid || parentDoc.ownerStart !== parent.ownerStart) { complete = false; continue; }
        const value = JSON.parse(this.fsImpl.readFileSync(target, 'utf8'));
        if (value.path !== this.ownershipDescriptor().path || value.generation !== this.generation || value.ownerPid !== this.ownerPid || value.ownerStart !== this.ownerStart) { complete = false; continue; }
        this.fsImpl.unlinkSync(target);
      } catch (error) { if (error?.code !== 'ENOENT') complete = false; }
    }
    return complete;
  }
}
// @a4-epilogue-begin
srv.$provide({
  get ChildProcessRegistry() { return ChildProcessRegistry; },
}, 'c');
}; // @a4-epilogue-end
