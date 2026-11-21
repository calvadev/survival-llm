/**
 * Checks the unpack/resume invariant install.ts relies on: a library pack is one
 * zip cut into fixed-size parts, and each part is fed to fflate's streaming unzip
 * and then freed once the entries inside it have finished writing. If setup stops
 * part-way (a failed or cancelled download, a checksum rejection, an app kill, a
 * failed write, or a kill while the checkpoint is being saved), the parts still on
 * disk must be a suffix of the pack, and feeding those to a fresh unzip must
 * rebuild exactly the same library -- no entry lost, and no part re-downloaded
 * that was already unpacked.
 *
 * This mirrors lib/install.ts (downloadPack + PackUnpacker): the marker's
 * `consumed` count selects the resume point, the recoverable boundary is held at
 * the earliest entry still being written, writes are settled (and a failed write
 * aborts the checkpoint) before the marker is advanced, and the marker is written
 * to a temporary file and renamed so a crash mid-save never loses it. It cannot
 * import that file because it pulls in expo-file-system and react-native, so the
 * algorithm is repeated here against a real zip and real fflate; keep the two in
 * step when either changes.
 *
 * Run with `pnpm --filter @workspace/survival-llm-mobile run check:unpack-resume`.
 */
import { Unzip, UnzipInflate } from 'fflate';
import { deflateRawSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';

let failures = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- a zip, built the way packaging/make_packs.py builds one (raw DEFLATE) ---
const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function buildZip(files) {
  const chunks = [];
  const central = [];
  const headers = new Map();
  let offset = 0;
  for (const [name, data] of files) {
    const raw = Buffer.from(data);
    const comp = deflateRawSync(raw, { level: 6 });
    const nb = Buffer.from(name);
    const crc = crc32(raw);
    headers.set(name, offset);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nb.length, 26);
    chunks.push(local, nb, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nb.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nb);
    offset += local.length + nb.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  chunks.push(cd, end);
  return { buf: Buffer.concat(chunks), headers };
}

// The entries the unpacker keeps: the search index and everything under text/.
// The first entry is deliberately larger than one feed chunk, so the recoverable
// boundary must be held back while it is still being written.
const content = {
  'SOURCES.md': Buffer.from('sources'),
  'index.sqlite': randomBytes(12_000_000),
  'text/a.md': randomBytes(1_400_000),
  'text/b.md': randomBytes(1_100_000),
  'text/c.md': randomBytes(1_700_000),
  'text/d.md': randomBytes(900_000),
  'text/e.md': randomBytes(1_300_000),
};
const destFor = (name) => {
  const clean = name.replace(/^\.\//, '');
  if (!clean || clean.endsWith('/')) return null;
  const seg = clean.split('/');
  if (seg[seg.length - 1] === 'index.sqlite') return 'index.sqlite';
  const t = seg.indexOf('text');
  if (t >= 0 && t < seg.length - 1) return 'text/' + seg.slice(t + 1).join('/');
  return null;
};
const destHeader = new Map();
const built = buildZip(Object.entries(content));
const zip = built.buf;
for (const [name, off] of built.headers) {
  const dest = destFor(name);
  if (dest) destHeader.set(dest, off);
}

const PART = 1_000_000;
const parts = [];
for (let o = 0; o < zip.length; o += PART) parts.push(zip.subarray(o, Math.min(o + PART, zip.length)));
const partEnds = [];
{ let s = 0; for (const p of parts) { s += p.length; partEnds.push(s); } }

const CHUNK = 4 * 1024 * 1024; // matches FEED_CHUNK
const PACK = { id: 'en', version: '2026-11-01' };

let durabilityViolations = 0;

// A faithful port of PackUnpacker. `dead` models the process being gone: writes
// queued but not yet run are lost, exactly as they would be on a crash.
class SimUnpacker {
  constructor(lib, opts) {
    this.lib = lib;
    this.writeDelay = opts.writeDelay || 0;
    this.writeFailAt = opts.writeFailAt || -1;
    this.failFinalOf = opts.failFinalOf || null;
    this.writeCount = 0;
    this.pending = 0;
    this.pushed = 0;
    this.failed = null;
    this.dead = false;
    this.inFlight = [];
    this.unzip = new Unzip();
    this.unzip.register(UnzipInflate);
    this.unzip.onfile = (entry) => this.openEntry(entry);
  }
  get safeOffset() {
    let boundary = Infinity;
    for (const e of this.inFlight) if (e.lower < boundary) boundary = e.lower;
    return boundary === Infinity ? Math.max(0, this.pushed - CHUNK) : boundary;
  }
  openEntry(entry) {
    const dest = destFor(entry.name);
    if (!dest) return;
    const inflight = { lower: Math.max(0, this.pushed - CHUNK), chain: Promise.resolve() };
    this.inFlight.push(inflight);
    this.pending += 1;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.pending -= 1;
      // On a failure the entry stays in `inFlight` (as in install.ts).
      if (!this.failed) {
        const at = this.inFlight.indexOf(inflight);
        if (at >= 0) this.inFlight.splice(at, 1);
      }
    };
    const rec = { chunks: [], done: false };
    this.lib[dest] = rec;
    let chain = inflight.chain;
    entry.ondata = (err, data, final) => {
      chain = chain.then(async () => {
        if (this.dead) return;
        try {
          if (err) throw err;
          if (!this.failed) {
            if (data.length) {
              // The delay is what puts this write in the window settle() covers:
              // feed() returns once the bytes are pushed, before the write lands.
              await sleep(this.writeDelay);
              if (this.failFinalOf && final && dest === this.failFinalOf) {
                throw new Error('write failed');
              }
              this.writeCount += 1;
              if (this.writeFailAt > 0 && this.writeCount === this.writeFailAt) {
                throw new Error('write failed');
              }
              rec.chunks.push(Buffer.from(data));
            }
            if (final) rec.done = true;
          }
        } catch (e) {
          this.failed = this.failed || e;
        } finally {
          if (final || this.failed) finish();
        }
      });
      inflight.chain = chain;
    };
    entry.start();
  }
  async feed(buf) {
    let off = 0;
    while (off < buf.length) {
      if (this.failed) throw this.failed;
      const bytes = buf.subarray(off, Math.min(off + CHUNK, buf.length));
      if (!bytes.length) break;
      this.unzip.push(new Uint8Array(bytes), false);
      off += bytes.length;
      this.pushed += bytes.length;
      await sleep(0);
    }
    if (this.failed) throw this.failed;
  }
  // Mirrors install.ts: a failed write makes settling throw, so the caller never
  // records or deletes a part behind incomplete output.
  async settle() {
    await Promise.allSettled(this.inFlight.map((e) => e.chain));
    if (this.failed) throw this.failed;
  }
  async finish() {
    this.unzip.push(new Uint8Array(0), true);
    while (this.pending > 0) {
      await sleep(0);
      if (this.failed) throw this.failed;
    }
    if (this.failed) throw this.failed;
  }
  kill() {
    this.dead = true;
  }
}

const makeState = () => ({ lib: {}, parts: new Set(), marker: null, committed: 0, installed: false });

function libraryProblems(lib) {
  const bad = [];
  for (const [name, data] of Object.entries(content)) {
    const dest = destFor(name);
    if (!dest) continue;
    const got = lib[dest];
    if (!got || !got.done) { bad.push(`${dest} missing/not-final`); continue; }
    if (!Buffer.concat(got.chunks).equals(Buffer.from(data))) bad.push(`${dest} content mismatch`);
  }
  return bad;
}

const suffixOf = (set) => {
  const arr = [...set].sort((a, b) => a - b);
  return arr.length === 0 || arr.every((v, i) => v === arr[0] + i);
};

// Mirrors downloadPack.
async function runInstall(state, opts = {}) {
  const { failDownloadAt = -1, checksumFailAt = -1, killAfterPart = -1 } = opts;
  let consumed = 0;
  let resume = false;
  if (state.marker && state.marker.id === PACK.id && state.marker.version === PACK.version) {
    consumed = Math.max(0, Math.min(parts.length, Number(state.marker.consumed) || 0));
    resume = true;
  }
  const start = resume ? consumed : 0;
  if (!resume) {
    state.lib = {};
    state.parts = new Set();
    state.marker = null;
    consumed = 0;
  } else {
    for (let i = 0; i < consumed; i++) state.parts.delete(i);
  }

  let saveCount = 0;
  const markerCrash = opts.markerCrash; // { atCommit, when: 'before'|'after' }
  // Mirrors saveMarker: write a temporary checkpoint, then rename it into place.
  // A crash before the rename leaves the previous checkpoint untouched.
  const saveMarker = (count) => {
    const crashHere = markerCrash && markerCrash.atCommit === saveCount && saveCount > 0;
    if (crashHere && markerCrash.when === 'before') { saveCount += 1; return 'interrupted'; }
    state.marker = { id: PACK.id, version: PACK.version, consumed: count };
    state.committed = count; // the rename landed
    saveCount += 1;
    if (crashHere && markerCrash.when === 'after') return 'interrupted';
    return 'ok';
  };
  if (!resume) {
    state.parts = new Set();
    saveMarker(0);
  }

  const resumeOffset = start > 0 ? partEnds[start - 1] : 0;
  const unpacker = new SimUnpacker(state.lib, opts);
  try {
    for (let i = start; i < parts.length; i++) {
      if (i === failDownloadAt) throw new Error('download failed before its file existed');
      state.parts.add(i);
      if (i === checksumFailAt) {
        state.parts.delete(i);
        throw new Error('checksum failed');
      }
      await unpacker.feed(parts[i]);
      if (i === killAfterPart) {
        unpacker.kill();
        throw new Error('app killed');
      }
      await unpacker.settle();
      const boundary = resumeOffset + unpacker.safeOffset;
      let count = 0;
      while (count < parts.length && partEnds[count] <= boundary) count++;
      if (count > consumed) {
        const limit = partEnds[count - 1];
        for (const [dest, off] of destHeader) {
          if (off < limit && !(state.lib[dest] && state.lib[dest].done)) {
            durabilityViolations++;
            console.log(`    durability violation: freed up to ${limit} while ${dest} (header ${off}) is unfinished`);
          }
        }
        if (saveMarker(count) === 'ok') {
          consumed = count;
          deletePartsBelow(state, count);
        } else {
          throw new Error('interrupted while saving the checkpoint');
        }
      }
    }
    await unpacker.finish();
    const bad = libraryProblems(state.lib);
    if (bad.length) throw new Error('library incomplete at finish: ' + bad.join('; '));
    state.marker = null;
    state.parts = new Set();
    state.installed = true;
    return { ok: true, start, consumed };
  } catch (e) {
    try { await unpacker.settle(); } catch { /* already failing */ }
    return { ok: false, start, consumed, error: e.message };
  }
}

function deletePartsBelow(state, count) {
  for (let i = 0; i < count; i++) state.parts.delete(i);
}

// --- 1. An uninterrupted run rebuilds the pack exactly ---
{
  const state = makeState();
  const r = await runInstall(state);
  check('an uninterrupted run rebuilds every entry byte for byte', r.ok && libraryProblems(state.lib).length === 0);
}

// --- 2. A kill after each part: the parts left on disk are a suffix, the retry
// resumes from the marker's count, and it rebuilds the library completely ---
for (let k = 0; k < parts.length; k++) {
  const state = makeState();
  const first = await runInstall(state, { killAfterPart: k });
  check(`a kill after part ${k} leaves the parts on disk as a suffix`, !first.ok && suffixOf(state.parts));
  const consumedBefore = state.marker.consumed;
  const second = await runInstall(state);
  check(`a kill after part ${k} resumes from the recorded point (${consumedBefore}) and rebuilds the library`, second.ok && second.start === consumedBefore && state.installed);
}

// --- 3. A failure before the first part's file exists must not skip the pack ---
{
  const state = makeState();
  const first = await runInstall(state, { failDownloadAt: 0 });
  check('a first-part download failure leaves no parts and no resume point', !first.ok && state.parts.size === 0 && state.marker.consumed === 0);
  const second = await runInstall(state);
  check('a retry after a first-part download failure starts at part 0 and completes', second.ok && second.start === 0 && state.installed);
}

// --- 4. A rejected first part must not skip the pack either ---
{
  const state = makeState();
  const first = await runInstall(state, { checksumFailAt: 0 });
  check('a rejected first part is deleted and leaves the resume point at 0', !first.ok && state.parts.size === 0 && state.marker.consumed === 0);
  const second = await runInstall(state);
  check('a retry after a rejected first part starts at part 0 and completes', second.ok && second.start === 0 && state.installed);
}

// --- 5. Slow writes: a kill while writes are still queued must not drop a part
// whose entry is unfinished ---
{
  for (let k = 0; k < parts.length; k++) {
    const state = makeState();
    const first = await runInstall(state, { killAfterPart: k, writeDelay: 2 });
    const second = await runInstall(state, { writeDelay: 2 });
    check(`slow writes: a kill after part ${k} still resumes to a complete library`, !first.ok && second.ok && state.installed);
  }
}

// --- 6. A failed disk write must not advance the checkpoint or drop a part ---
{
  const state = makeState();
  // The index is large and spans several parts, so its last write is still in
  // flight when the run reaches the checkpoint -- the window settle() guards.
  const first = await runInstall(state, { writeDelay: 2, failFinalOf: 'index.sqlite' });
  check('a failed write aborts the run', !first.ok);
  const promised = state.marker.consumed;
  const second = await runInstall(state);
  check('a retry after a failed write resumes from a safe point and rebuilds the library', second.ok && second.start === promised && state.installed);
}

// --- 7. An interruption while the checkpoint is being saved keeps the previous
// one, and a retry still rebuilds the library ---
for (const when of ['before', 'after']) {
  for (let atCommit = 1; atCommit <= 6; atCommit++) {
    const state = makeState();
    const before = await runInstall(state, { markerCrash: { atCommit, when } });
    // The last checkpoint that was committed must survive an interrupted save.
    const kept = state.committed;
    check(
      `a crash ${when} the checkpoint rename (commit ${atCommit}) keeps the last committed checkpoint`,
      !before.ok && state.marker !== null && state.marker.consumed === kept,
    );
    const second = await runInstall(state);
    check(
      `a crash ${when} the checkpoint rename (commit ${atCommit}) resumes from that checkpoint and completes`,
      second.ok && second.start === kept && state.installed,
    );
  }
}

check('no part was ever freed while an entry inside it was still being written', durabilityViolations === 0, `${durabilityViolations} violation(s)`);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
