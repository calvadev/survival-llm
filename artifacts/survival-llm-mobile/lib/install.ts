/**
 * Download manager: models (GGUF) and library packs, resumable, with the same
 * discipline as the desktop installer — every download's sha256 is verified
 * before it is used, and a failed check is a loud error, never a warning.
 *
 * The transfers themselves live in ./download: parallel ranged requests where
 * the server allows them, expo-file-system's native downloader otherwise, both
 * watched for stalls and retried. This file is the bookkeeping around them —
 * what is downloading, how fast, how much is left, and what the UI should say.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File } from 'expo-file-system';
import { Unzip, UnzipFile, UnzipInflate } from 'fflate';
import { AppRegistry, Platform } from 'react-native';
import {
  consumeCancelRequest,
  startDownloadService,
  stopDownloadService,
  updateDownloadService,
} from '@/modules/foreground-service';
import { ModelInfo, PackInfo } from './catalog';
import { downloadFile, pauseTransfer, TransferProgress } from './download';
import {
  availableDiskBytes,
  ensureDirs,
  fileAt,
  fileSize,
  gb,
  LIBRARY_DIR,
  libraryStagingDir,
  MODELS_DIR,
  PARTS_DIR,
  sha256File,
  deleteQuietly,
} from './fsutil';

export type JobStatus = 'idle' | 'downloading' | 'paused' | 'verifying' | 'unpacking' | 'done' | 'error';

export interface Job {
  key: string;
  label: string;
  status: JobStatus;
  completed: number;
  total: number;
  error?: string;
  /** Smoothed throughput in bytes per second, while downloading. */
  speed?: number;
  /** Seconds remaining, when the speed and the total are both known. */
  eta?: number;
  /** A short line about a stall, retry or fallback; absent when all is well. */
  note?: string;
  /** 1-based number of the attempt now running, when it is a retry. */
  attempt?: number;
  /**
   * The stage now running's own progress, when the job's bar covers more than
   * that stage: a library bar spans its download, the checksum check and the
   * unpack, so its percentage and the notification are the whole job's while the
   * byte figures under the bar are this stage's. Absent when the two are the same.
   */
  stageCompleted?: number;
  stageTotal?: number;
}

type Listener = (job: Job) => void;

const jobs = new Map<string, Job>();
const listeners = new Set<Listener>();

function emit(job: Job) {
  jobs.set(job.key, job);
  for (const l of listeners) l(job);
  syncDownloadService();
}

/**
 * The stages that must keep running even if the app is not on screen: the
 * transfer, the checksum check and the unpack all take real time on a
 * multi-gigabyte file, and all three run in JavaScript on this thread.
 */
const SERVICE_STAGES: JobStatus[] = ['downloading', 'verifying', 'unpacking'];
/** The notification is a live progress bar, so refresh it about once a second. */
const SERVICE_REFRESH_MS = 1000;
let serviceRunning = false;
let serviceUpdatedAt = 0;

/**
 * Thrown when a download is stopped by Cancel (from the notification or the
 * UI). It is a deliberate stop, not a failure: partial files are kept so the
 * setup can start again where it left off, and callers can ignore it.
 */
export class DownloadCancelled extends Error {
  constructor() {
    super('Download cancelled.');
    this.name = 'DownloadCancelled';
  }
}

export function isCancellation(err: unknown): boolean {
  return err instanceof DownloadCancelled || (err instanceof Error && err.name === 'DownloadCancelled');
}

/**
 * Abort controllers for the downloads now running, keyed by job key. One
 * controller covers a whole job, so aborting it stops the transfer, the
 * checksum check and the unpack alike.
 */
const aborts = new Map<string, AbortController>();

/**
 * Stop every running download, keeping whatever is already on disk so it can be
 * resumed. Called when the person taps Cancel on the download notification.
 */
export function cancelDownloads(): void {
  for (const job of jobs.values()) {
    if (!SERVICE_STAGES.includes(job.status)) continue;
    aborts.get(job.key)?.abort();
  }
}

/** What the download notification should show, or null when nothing is running. */
function serviceSummary(): { title: string; text: string; progress: number; max: number } | null {
  const running = [...jobs.values()].filter((j) => SERVICE_STAGES.includes(j.status));
  if (running.length === 0) return null;
  // The library bar leads setup, so keep showing it while both run.
  const job = running.find((j) => j.key.startsWith('library:')) ?? running[0];
  const stage = job.status === 'verifying' ? 'Checking' : job.status === 'unpacking' ? 'Unpacking' : 'Downloading';
  const pct = job.total ? Math.min(100, Math.round((job.completed / job.total) * 100)) : 0;
  const text = job.total ? `${stage} ${job.label} · ${pct}%` : `${stage} ${job.label}`;
  // Determinate whenever the total is known — the same percentage the in-app
  // bars show; without one, leave the service to spin its own indicator.
  return job.total
    ? { title: 'Survival LLM', text, progress: pct, max: 100 }
    : { title: 'Survival LLM', text, progress: 0, max: 0 };
}

/**
 * Keep an Android foreground service running exactly while a download is in
 * progress, so Android cannot kill the app — and with it this download — when
 * the screen goes off or the person switches apps. On other platforms, and in
 * the web preview, the calls are no-ops.
 */
function syncDownloadService() {
  const summary = serviceSummary();
  if (!summary) {
    if (serviceRunning) {
      serviceRunning = false;
      stopDownloadService();
    }
    return;
  }
  if (!serviceRunning) {
    serviceRunning = true;
    serviceUpdatedAt = Date.now();
    startDownloadService(summary.title, summary.text, summary.progress, summary.max);
    return;
  }
  // Refresh the notification's bar and text on a steady beat rather than on
  // every progress tick, which would be far more updates than a bar needs.
  if (Date.now() - serviceUpdatedAt >= SERVICE_REFRESH_MS) {
    serviceUpdatedAt = Date.now();
    updateDownloadService(summary.title, summary.text, summary.progress, summary.max);
  }
}

/**
 * The headless JS task the Android foreground service runs (see
 * modules/foreground-service). It stays pending as long as any download is
 * running, and that is what makes background execution work: React Native stops
 * dispatching JavaScript timers when the app is backgrounded *unless* a headless
 * task is active, and the download engine depends on timers for its stall
 * watchdogs, its retry backoff, and the deliberate yields while hashing and
 * unpacking. The task key must match TASK_KEY on the Android service.
 */
const HEADLESS_TASK_KEY = 'SurvivalLLMDownloads';
/** A hard ceiling, so a wedged download cannot hold the CPU awake forever. */
const HEADLESS_TASK_MAX_MS = 6 * 60 * 60 * 1000;

async function keepDownloadsAlive(): Promise<void> {
  const deadline = Date.now() + HEADLESS_TASK_MAX_MS;
  while (Date.now() < deadline) {
    const running = [...jobs.values()].some((j) => SERVICE_STAGES.includes(j.status));
    if (!running) return;
    // Pick up a Cancel tapped on the notification. This loop is the one place
    // guaranteed to be ticking while a download runs, backgrounded or not.
    if (consumeCancelRequest()) cancelDownloads();
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  }
}

// react-native-web has no headless tasks; skip it there so the preview is
// unaffected. On Android this registers the task the service starts.
if (Platform.OS !== 'web' && typeof AppRegistry.registerHeadlessTask === 'function') {
  AppRegistry.registerHeadlessTask(HEADLESS_TASK_KEY, () => keepDownloadsAlive);
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function currentJobs(): Job[] {
  return [...jobs.values()];
}

/**
 * Room to leave free beyond the download itself. Android keeps space aside for
 * its own caches and updates, and its storage accounting runs a little behind
 * the moment a file is deleted, so a device that is exactly full can still fail
 * part-way. A gigabyte is small next to these multi-gigabyte downloads and far
 * cheaper than restarting one.
 */
export const SPACE_MARGIN_BYTES = 1_000_000_000;

/** Device free space in bytes, or null when it cannot be read (the web preview). */
export function freeDiskBytes(): number | null {
  return availableDiskBytes();
}

/**
 * The most space a chosen setup occupies at once: the unpacked library and the
 * model. Each pack part is unpacked and deleted as soon as it downloads, so the
 * parts folder never holds more than the parts not yet unpacked, and the parts
 * never sit beside the whole unpacked library — the peak is the unpacked library
 * (the pack's install_bytes, which is computed with the parts freed as they
 * unpack) plus the model, which is written in full before it is moved into
 * place.
 */
export function setupSpaceNeeded(opts: { pack?: PackInfo | null; model?: ModelInfo | null; reclaimed?: number }): number {
  const unpacked = opts.pack ? Math.max(0, opts.pack.install_bytes || 0) : 0;
  // `reclaimed` is what an interrupted attempt already holds and a retry reuses,
  // so it is deducted: the extra space a resume still needs.
  return Math.max(0, unpacked + (opts.model?.bytes ?? 0) - Math.max(0, opts.reclaimed ?? 0));
}

/**
 * Bytes on disk under `dir`, walking subdirectories. Best-effort: an entry that
 * cannot be read is skipped rather than aborting the whole count.
 */
function dirBytes(dir: Directory): number {
  let total = 0;
  const walk = (d: Directory) => {
    try {
      if (!d.exists) return;
      for (const entry of d.list()) {
        if (entry instanceof Directory) walk(entry);
        else total += fileSize(entry as File);
      }
    } catch {
      // best effort
    }
  };
  walk(dir);
  return total;
}

/**
 * Library part files are named `<packId>.<index>.part` (the index is zero-padded,
 * see `downloadPack`), while model parts end in `<name>.gguf.part`. This pattern
 * tells the two apart so a count — or a delete — touches only library parts.
 */
const LIBRARY_PART_RE = /\.\d+\.part$/;

function libraryPartFiles(): File[] {
  try {
    if (!PARTS_DIR.exists) return [];
    return PARTS_DIR.list().filter((e): e is File => e instanceof File && LIBRARY_PART_RE.test(e.name));
  } catch {
    return [];
  }
}

/** Total bytes of the library part files in the parts folder, any pack. */
function libraryPartsBytes(): number {
  let total = 0;
  for (const f of libraryPartFiles()) total += fileSize(f);
  return total;
}

/**
 * What a half-finished library setup holds on disk, with a single walk (the
 * partial library can hold hundreds of thousands of files, so setup must not
 * scan it twice).
 *
 * `held` is everything it is holding — the partial library plus every part
 * downloaded but not yet unpacked, whatever pack they are for. That is the space
 * an abandoned setup keeps until the next attempt resumes it or it is discarded
 * (see `discardStagedSetup`), so setup shows it and offers to clear it.
 *
 * `reusable` is the part of `held` a retry of `pack` would keep: its partial
 * library plus its own parts, but only when the checkpoint on disk is for the
 * same pack and version. Zero for a different pack's leftovers (which a retry
 * deletes rather than reuses) and zero when no pack is given.
 */
export async function stagedLibrary(pack?: PackInfo | null): Promise<{ held: number; reusable: number }> {
  const staging = libraryStagingDir();
  const stagingBytes = dirBytes(staging);
  const held = stagingBytes + libraryPartsBytes();
  let reusable = 0;
  if (pack) {
    const marker = new File(staging.uri, 'pack.json');
    let ours = false;
    if (staging.exists && marker.exists) {
      try {
        const saved = JSON.parse(await marker.text());
        ours = saved?.id === pack.id && saved?.version === pack.version;
      } catch {
        // not a readable checkpoint
      }
    }
    if (ours) {
      let parts = 0;
      for (let i = 0; i < pack.parts.length; i++) {
        parts += fileSize(fileAt(PARTS_DIR, `${pack.id}.${String(i).padStart(3, '0')}.part`));
      }
      reusable = stagingBytes + parts;
    }
  }
  return { held, reusable };
}

/**
 * Bytes an interrupted run of `pack` already holds and a retry would reuse: its
 * partial library plus the parts downloaded but not yet freed. Zero for anything
 * else — a different pack's leftovers are deleted, not reused — and zero when the
 * pack has no checkpoint on disk yet.
 */
export async function stagedBytesFor(pack: PackInfo): Promise<number> {
  return (await stagedLibrary(pack)).reusable;
}

/**
 * Delete a half-finished library setup: its partial library and the parts it has
 * downloaded. The installed library — a different folder — is left untouched; to
 * remove that, use `removeLibrary`.
 */
export function discardStagedSetup(): void {
  try {
    const staging = libraryStagingDir();
    if (staging.exists) staging.delete();
  } catch {
    // best effort
  }
  for (const f of libraryPartFiles()) deleteQuietly(f);
}

/**
 * A plain-words reason `needBytes` cannot start on this device, or null when it
 * can — or when the free space is unknown, in which case nothing is blocked.
 */
export function notEnoughSpace(needBytes: number, free: number | null = freeDiskBytes()): string | null {
  if (!needBytes || free === null) return null;
  const required = needBytes + SPACE_MARGIN_BYTES;
  if (free >= required) return null;
  return (
    `Not enough free space to start: this needs about ${gb(required)} free while it installs, and this phone ` +
    `has ${gb(free)}. Free up some space, or choose a smaller library or model, then try again.`
  );
}

const partUri = (name: string) => `${PARTS_DIR.uri}/${name}`;

/** Seconds remaining at the current rate, or 0 when it cannot be estimated. */
function etaSeconds(written: number, total: number, speed: number): number {
  if (!speed || !total || total <= written) return 0;
  return (total - written) / speed;
}

/**
 * A download that makes no progress used to look like a frozen bar with no
 * explanation. Say so, so "it is stuck" reads as "it is retrying".
 *
 * The rate is worked out here rather than in the transfer so the figure
 * survives a retry (which restarts the per-attempt counter) and covers the
 * gap between bytes.
 */
const QUIET_MS = 12_000;
const seen = new Map<string, { completed: number; at: number }>();
setInterval(() => {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.status !== 'downloading') {
      seen.delete(job.key);
      continue;
    }
    const previous = seen.get(job.key);
    if (!previous || previous.completed !== job.completed) {
      seen.set(job.key, { completed: job.completed, at: now });
      continue;
    }
    if (now - previous.at > QUIET_MS && !job.note) {
      emit({ ...job, note: 'No new data for a while — the connection may be stalling.' });
    }
  }
}, 3000);

/** The GGUF magic bytes — the integrity floor for user-supplied model URLs. */
async function looksLikeGguf(file: File): Promise<boolean> {
  const handle = file.open();
  try {
    handle.offset = 0;
    const head = await handle.readBytes(4);
    return head.length === 4 && head[0] === 0x47 && head[1] === 0x47 && head[2] === 0x55 && head[3] === 0x46; // "GGUF"
  } finally {
    handle.close();
  }
}

/** Download one of the catalog models and verify it. Result: its file name inside MODELS_DIR. */
export async function downloadModel(model: ModelInfo): Promise<string> {
  ensureDirs();
  const spaceError = notEnoughSpace(model.bytes);
  if (spaceError) throw new Error(spaceError);
  const key = `model:${model.key}`;
  const partName = model.file + '.part';
  const part = fileAt(PARTS_DIR, partName);
  const label = model.name;
  const controller = new AbortController();
  aborts.set(key, controller);

  const report = (p: TransferProgress) =>
    emit({
      key,
      label,
      status: 'downloading',
      completed: p.written,
      total: p.total || model.bytes,
      speed: p.speed,
      eta: etaSeconds(p.written, p.total || model.bytes, p.speed),
      note: p.note,
      attempt: p.attempt,
    });

  emit({ key, label, status: 'downloading', completed: 0, total: model.bytes, speed: 0 });
  try {
    await downloadFile({
      key,
      url: model.url,
      dest: part,
      expectedBytes: model.bytes,
      onProgress: report,
      signal: controller.signal,
    });
    emit({ key, label, status: 'verifying', completed: 0, total: model.bytes, speed: 0 });
    if (model.sha256) {
      const sum = await sha256File(
        part,
        (hashed) => emit({ key, label, status: 'verifying', completed: hashed, total: model.bytes, speed: 0 }),
        controller.signal,
      );
      if (sum !== model.sha256) {
        deleteQuietly(part);
        throw new Error(
          'The downloaded model failed its integrity check (it does not match the published checksum). ' +
            'It was deleted; try the download again.',
        );
      }
    } else {
      // A user-supplied URL has no published checksum: require the size and the GGUF magic.
      const size = fileSize(part);
      if (size < 100 * 1024 * 1024 || !(await looksLikeGguf(part))) {
        deleteQuietly(part);
        throw new Error('That file is not a usable GGUF model. Check the address and try again.');
      }
    }
    const dest = fileAt(MODELS_DIR, model.file);
    deleteQuietly(dest);
    part.move(dest);
    emit({ key, label, status: 'done', completed: model.bytes, total: model.bytes });
    return model.file;
  } catch (err: any) {
    if (controller.signal.aborted) {
      emit({ ...jobs.get(key)!, status: 'idle', completed: 0, total: 0, speed: 0, eta: 0, note: undefined });
      throw new DownloadCancelled();
    }
    emit({ ...jobs.get(key)!, status: 'error', error: err?.message ?? String(err), speed: 0, eta: 0 });
    throw err;
  } finally {
    aborts.delete(key);
  }
}

/** Download, verify and unpack a library pack. */
export async function downloadPack(pack: PackInfo): Promise<void> {
  ensureDirs();
  const key = `library:${pack.id}`;
  const downloadBytes = pack.parts.reduce((a, p) => a + p.bytes, 0);
  const installBytes = Math.max(0, pack.install_bytes || 0);
  // One bar covers the whole job on one scale, and only ever moves forward.
  // Every byte is counted once as it arrives (the transfer), once as it is read
  // back (the checksum check) and once as it is written out (the unpack). Since a
  // part is now unpacked right after it downloads, the stages interleave, so the
  // bar carries a running total of finished work rather than fixed bands — and a
  // running total can only grow, whatever order the stages fall in.
  const total = 2 * downloadBytes + installBytes;
  // The parts are unpacked and freed as they download, so the pack's own peak is
  // its install_bytes — itself computed with the parts freed as they unpack —
  // and the parts total is only a floor for a pack with no recorded figure.
  const peak = Math.max(downloadBytes, installBytes);

  // Where each part ends in the zip stream, so a part can be freed — and the
  // stream restarted — at the right boundary.
  const partEnds: number[] = [];
  let stream = 0;
  for (const p of pack.parts) {
    stream += p.bytes;
    partEnds.push(stream);
  }
  const partFile = (i: number) => fileAt(PARTS_DIR, `${pack.id}.${String(i).padStart(3, '0')}.part`);

  // Where this run picks the stream up, and how far its library is trusted. The
  // marker records the number of leading parts whose unpacked files are on disk
  // for good; the next run resumes from there. That count is written *before*
  // the parts it covers are deleted, so a part only ever disappears once the
  // marker says it need not be re-read. Missing files alone cannot stand in for
  // the marker — a part is also missing when its download or checksum failed
  // before it was ever unpacked, and treating that as "already done" would skip
  // the rest of the pack forever.
  const staging = libraryStagingDir();
  const marker = new File(staging.uri, 'pack.json');
  // Written beside the live marker and renamed over it: the rename is one atomic
  // step, so a crash mid-save leaves either the old checkpoint or the new one —
  // never a half-written marker. Overwriting in place would risk destroying the
  // only record of parts already deleted, forcing a full re-download.
  const markerTmp = new File(staging.uri, 'pack.json.tmp');
  const saveMarker = async (consumed: number): Promise<boolean> => {
    try {
      markerTmp.create({ intermediates: true, overwrite: true });
      await markerTmp.write(JSON.stringify({ id: pack.id, version: pack.version, consumed }));
      markerTmp.move(marker, { overwrite: true });
      return true;
    } catch {
      return false;
    }
  };
  let consumed = 0;
  let resume = false;
  try {
    if (staging.exists && marker.exists) {
      const saved = JSON.parse(await marker.text());
      if (saved?.id === pack.id && saved?.version === pack.version) {
        consumed = Math.max(0, Math.min(pack.parts.length, Number(saved.consumed) || 0));
        resume = true;
      }
    }
  } catch {
    resume = false;
    consumed = 0;
  }
  const start = resume ? consumed : 0;
  // Space: a previous, unfinished run of this pack has already put part of the
  // install on disk — its partial library and the parts it has not yet freed.
  // That IS reused, so only the difference has to be free; asking for the whole
  // peak again would fail a retry on a phone that comfortably fits the finish.
  const reused = resume ? await stagedBytesFor(pack) : 0;
  const spaceError = notEnoughSpace(Math.max(0, peak - reused));
  if (spaceError) throw new Error(spaceError);
  const deletePartsBelow = (count: number) => {
    for (let i = 0; i < count; i++) deleteQuietly(partFile(i));
  };
  if (!resume) {
    // A leftover partial library from another pack (or another release) is
    // cleared rather than mixed in.
    try {
      if (staging.exists) staging.delete();
    } catch {
      // best effort
    }
    deletePartsBelow(pack.parts.length);
  } else {
    // Parts the marker says are done, but whose deletion did not finish.
    deletePartsBelow(consumed);
  }
  const textDir = new Directory(staging.uri, 'text');
  staging.create({ intermediates: true, idempotent: true });
  textDir.create({ intermediates: true, idempotent: true });
  // A fresh run starts at zero; a resumed one keeps its checkpoint untouched.
  if (!resume) await saveMarker(0);

  const controller = new AbortController();
  aborts.set(key, controller);

  // Where the stream starts on this run. A resumed unpacker counts its bytes from
  // here, so its own offsets are relative and are lifted back to absolute before
  // they are compared against part boundaries.
  const resumeOffset = start > 0 ? partEnds[start - 1] : 0;
  // Finished work on the job's scale. Only ever grows.
  let work = 2 * resumeOffset;
  // Where the inflater's running total stood when the part now feeding began, so
  // the unpack's own bytes can be counted in pieces between downloads.
  let unpackBase = 0;
  const unpacker = new PackUnpacker(
    staging,
    textDir,
    (written) =>
      emit({
        key,
        label: pack.label,
        status: 'unpacking',
        completed: Math.min(total, work + (written - unpackBase)),
        total,
        // The bar keeps measuring the whole job; the byte figures on the line
        // under it are the unpack's own, so the line can name how far it has got.
        stageCompleted: written,
        stageTotal: installBytes,
        speed: 0,
      }),
    controller.signal,
  );
  // Advance the resume point past the parts whose files are on disk for good. The
  // boundary comes from the unpacker, which holds it back until the entries inside
  // those parts have finished writing; the caller then waits for those writes to
  // reach the disk before recording the point and dropping the parts. Only then is
  // a part truly re-downloadable — the marker already covers it.
  const commitUnpackedParts = async () => {
    await unpacker.settle();
    const boundary = resumeOffset + unpacker.safeOffset;
    let count = 0;
    while (count < pack.parts.length && partEnds[count] <= boundary) count++;
    if (count <= consumed) return;
    if (await saveMarker(count)) {
      consumed = count;
      deletePartsBelow(count);
    }
  };

  emit({
    key,
    label: pack.label,
    status: 'downloading',
    completed: work,
    total,
    stageCompleted: start > 0 ? partEnds[start - 1] : 0,
    stageTotal: downloadBytes,
    speed: 0,
  });
  try {
    for (let i = start; i < pack.parts.length; i++) {
      const part = pack.parts[i];
      const file = partFile(i);
      const doneBefore = i > 0 ? partEnds[i - 1] : 0;
      // Resume state stays per-part (each part is its own HTTP download), but
      // progress goes to the one pack job — per-part jobs stacked up as
      // identical bars that were never cleared.
      const partKey = `${key}:${i}`;
      const label = pack.parts.length > 1 ? `${pack.label} — part ${i + 1} of ${pack.parts.length}` : pack.label;
      emit({
        key,
        label,
        status: 'downloading',
        completed: work,
        total,
        stageCompleted: doneBefore,
        stageTotal: downloadBytes,
        speed: 0,
      });
      await downloadFile({
        key: partKey,
        url: part.url,
        dest: file,
        expectedBytes: part.bytes,
        signal: controller.signal,
        onProgress: (p) => {
          const arrived = doneBefore + Math.min(p.written, part.bytes);
          emit({
            key,
            label,
            status: 'downloading',
            completed: Math.min(total, work + Math.min(p.written, part.bytes)),
            total,
            stageCompleted: arrived,
            stageTotal: downloadBytes,
            speed: p.speed,
            eta: etaSeconds(arrived, downloadBytes, p.speed),
            note: p.note,
            attempt: p.attempt,
          });
        },
      });
      work += part.bytes;
      emit({
        key,
        label,
        status: 'verifying',
        completed: Math.min(total, work),
        total,
        stageCompleted: doneBefore + part.bytes,
        stageTotal: downloadBytes,
        speed: 0,
      });
      const sum = await sha256File(
        file,
        (hashed) =>
          emit({
            key,
            label,
            status: 'verifying',
            completed: Math.min(total, work + Math.min(hashed, part.bytes)),
            total,
            stageCompleted: doneBefore + Math.min(hashed, part.bytes),
            stageTotal: downloadBytes,
            speed: 0,
          }),
        controller.signal,
      );
      if (sum !== part.sha256) {
        deleteQuietly(file);
        throw new Error(
          'The downloaded library failed its integrity check (the file on disk does not match the published checksum). It was deleted; try the download again.',
        );
      }
      work += part.bytes;
      // Verified: unpack it now, so the download folder only ever holds the parts
      // not yet unpacked. The part is dropped once the entries inside it have been
      // written (see commitUnpackedParts), not the moment the inflater reads past
      // it, so a resume can still re-extract anything it was part-way through.
      unpackBase = unpacker.unpackedBytes;
      emit({
        key,
        label: pack.label,
        status: 'unpacking',
        completed: Math.min(total, work),
        total,
        stageCompleted: unpacker.unpackedBytes,
        stageTotal: installBytes,
        speed: 0,
      });
      await unpacker.feed(file);
      work += unpacker.unpackedBytes - unpackBase;
      await commitUnpackedParts();
    }
    // Every part is in: close the stream and check the library is whole.
    unpackBase = unpacker.unpackedBytes;
    await unpacker.finish();
    work += unpacker.unpackedBytes - unpackBase;
    const index = new File(staging.uri, 'index.sqlite');
    if (!index.exists || fileSize(index) === 0) {
      throw new Error('The library unpacked without its search index. The download may be damaged; try again.');
    }
    // Swap the finished library in. The move is a rename on the same filesystem,
    // so it is instant and needs no extra room; the library already there (an
    // earlier pack, say) is only removed once the new one is ready.
    deleteQuietly(marker);
    try {
      if (LIBRARY_DIR.exists) LIBRARY_DIR.delete();
    } catch {
      // best effort
    }
    await staging.move(LIBRARY_DIR, { overwrite: true });
    // Nothing is left to resume from, so clear the parts the unpack did not need
    // to free (the last one, whose end no entry follows).
    for (let i = 0; i < pack.parts.length; i++) deleteQuietly(partFile(i));
    emit({ key, label: pack.label, status: 'done', completed: total, total });
  } catch (err: any) {
    // Let writes already handed to the disk finish before the attempt ends, so a
    // retry never opens a file the old run is still writing.
    await unpacker.settle();
    if (controller.signal.aborted) {
      // A cancel leaves the partial library and the remaining parts in place, so
      // starting again resumes from the first part not yet unpacked instead of
      // re-downloading what is already there.
      emit({ ...jobs.get(key)!, status: 'idle', completed: 0, total: 0, speed: 0, eta: 0, note: undefined });
      throw new DownloadCancelled();
    }
    emit({ ...jobs.get(key)!, status: 'error', error: err?.message ?? String(err), speed: 0, eta: 0 });
    throw err;
  } finally {
    aborts.delete(key);
  }
}

/** Pause the transfer behind a job, keeping what has been written so far. */
export async function pauseJob(key: string) {
  pauseTransfer(key);
  const job = jobs.get(key);
  if (job && job.status === 'downloading') emit({ ...job, status: 'paused', note: 'Paused — your progress is saved.', speed: 0 });
}

/** Map a zip entry name to its destination inside the folder being unpacked. */
function destFor(name: string, root: Directory, textDir: Directory): File | null {
  const clean = name.replace(/^\.\//, '');
  if (!clean || clean.endsWith('/')) return null;
  const segments = clean.split('/');
  if (segments[segments.length - 1] === 'index.sqlite') return new File(root.uri, 'index.sqlite');
  const t = segments.indexOf('text');
  if (t >= 0 && t < segments.length - 1) return new File(textDir.uri, ...segments.slice(t + 1));
  return null;
}

/** One chunk of the zip stream read at a time: the unit the inflater is fed. */
const FEED_CHUNK = 4 * 1024 * 1024;
/** Inflated bytes allowed to be ahead of the disk before the feed pauses. */
const MAX_BUFFER = 32 * 1024 * 1024;

/**
 * The streaming unzip behind a library pack, fed one downloaded part at a time.
 *
 * The parts are one zip cut into fixed-size pieces in order, so fflate reads
 * them as one continuous stream, front to back (packaging/make_packs.py). The
 * pack zips are DEFLATE-compressed, so UnzipInflate must be registered. Writes
 * are awaited in order per file, with backpressure so the inflater cannot
 * outrun the disk.
 *
 * Unpacking happens as the parts arrive rather than after all of them have
 * downloaded: each verified part is fed to the inflater and then dropped once
 * the entries inside it have been written, so the parts folder only holds what is
 * still needed. That keeps the phone's peak down and means an interrupted setup
 * never re-downloads a part it already unpacked.
 *
 * Dropping a part is what makes a resume possible: the marker records how many
 * leading parts are done, and the next run re-downloads only from there. A part
 * is dropped only once every entry inside it has been written and closed, and the
 * boundary the marker records is held below the earliest entry still being
 * written — otherwise the next run could start inside that entry, fflate would
 * skip its header, and the file would be left short.
 */
class PackUnpacker {
  private readonly unzip = new Unzip();
  private readonly root: Directory;
  private readonly textDir: Directory;
  private readonly onWrite: (written: number) => void;
  private readonly signal?: AbortSignal;

  /** Inflated bytes written to the library so far. */
  private written = 0;
  /** Entries opened but not yet closed. */
  private pending = 0;
  /** Inflated bytes handed to the inflater but not yet written. */
  private buffered = 0;
  private failed: Error | null = null;
  private readonly fileWaiters: (() => void)[] = [];
  private readonly drainWaiters: (() => void)[] = [];
  /**
   * Zip-stream bytes handed to the inflater, not counting the chunk now being
   * pushed. A header is parsed in the middle of a push, so at that moment this is
   * never ahead of the header.
   */
  private pushed = 0;
  /**
   * Entries that have been opened but whose last byte has not been written and
   * closed yet, each with a conservative lower bound on its header and the tail
   * of its write chain. The recoverable boundary is held at the earliest of them:
   * a part must not be freed (and then be gone on a resume) while an entry inside
   * it is still being written, or the fresh unzip would skip that entry and leave
   * its file short.
   */
  private readonly inFlight: { lower: number; chain: Promise<void> }[] = [];

  constructor(root: Directory, textDir: Directory, onWrite: (written: number) => void, signal?: AbortSignal) {
    this.root = root;
    this.textDir = textDir;
    this.onWrite = onWrite;
    this.signal = signal;
    this.unzip.register(UnzipInflate);
    this.unzip.onfile = (entry) => this.openEntry(entry);
  }

  /** Inflated bytes written to the library so far. */
  get unpackedBytes(): number {
    return this.written;
  }

  /**
   * The stream offset a fresh unzip may restart from. Bytes below it sit in parts
   * that are safe to delete: every entry inside those parts has been written and
   * closed, and the entry now in progress (if any) starts at or after it, so a
   * fresh unzip started here finds that entry's header and rebuilds it.
   */
  get safeOffset(): number {
    let boundary = Infinity;
    for (const e of this.inFlight) if (e.lower < boundary) boundary = e.lower;
    // With nothing open, hold back one chunk to cover a header the inflater is
    // part-way through parsing (it is not an entry yet).
    return boundary === Infinity ? Math.max(0, this.pushed - FEED_CHUNK) : boundary;
  }

  private openEntry(entry: UnzipFile) {
    const dest = destFor(entry.name, this.root, this.textDir);
    if (!dest) return; // not started: fflate skips its data, nothing to write
    let handle: ReturnType<File['open']>;
    try {
      dest.create({ intermediates: true, overwrite: true });
      handle = dest.open();
    } catch (err: any) {
      this.failed = err instanceof Error ? err : new Error(String(err));
      return;
    }
    // The header was parsed part-way through the current chunk, so back the lower
    // bound off one chunk to be sure it never sits ahead of the header.
    const inflight = { lower: Math.max(0, this.pushed - FEED_CHUNK), chain: Promise.resolve() };
    this.inFlight.push(inflight);
    this.pending += 1;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.pending -= 1;
      // On a failure the entry stays in `inFlight`, so the recoverable boundary
      // stays below it and no part it needed is ever recorded or dropped.
      if (!this.failed) {
        const at = this.inFlight.indexOf(inflight);
        if (at >= 0) this.inFlight.splice(at, 1);
      }
      this.pokeFiles();
    };
    // Writes to one file must land in order, and writeBytes is asynchronous:
    // chain them. Errors and the final chunk close the handle exactly once.
    let chain: Promise<void> = inflight.chain;
    entry.ondata = (err, chunk, final) => {
      const data = chunk;
      this.buffered += data.length;
      chain = chain.then(async () => {
        try {
          if (err) throw err instanceof Error ? err : new Error(String(err));
          if (!this.failed) {
            if (data.length) {
              await handle.writeBytes(data);
              const before = this.written;
              this.written += data.length;
              // Report about every 32 MB rather than on every chunk.
              if (Math.floor(before / MAX_BUFFER) !== Math.floor(this.written / MAX_BUFFER)) this.onWrite(this.written);
            }
            if (final) await handle.close();
          }
        } catch (e: any) {
          this.failed = this.failed ?? (e instanceof Error ? e : new Error(String(e)));
          try {
            await handle.close();
          } catch {
            // already closed
          }
        } finally {
          this.buffered -= data.length;
          if (this.buffered <= MAX_BUFFER) this.pokeDrain();
          if (final || this.failed) finish();
        }
      });
      inflight.chain = chain;
    };
    entry.start();
  }

  /** Feed one downloaded, verified part's bytes to the inflater. */
  async feed(part: File): Promise<void> {
    const handle = part.open();
    const size = part.size ?? 0;
    let offset = 0;
    try {
      while (offset < size) {
        if (this.signal?.aborted) throw new Error('cancelled');
        if (this.failed) throw this.failed;
        while (this.buffered > MAX_BUFFER) {
          await new Promise<void>((r) => this.drainWaiters.push(r));
          if (this.signal?.aborted) throw new Error('cancelled');
          if (this.failed) throw this.failed;
        }
        handle.offset = offset;
        const bytes = await handle.readBytes(Math.min(FEED_CHUNK, size - offset));
        if (!bytes || bytes.length === 0) break;
        this.unzip.push(bytes, false);
        offset += bytes.length;
        // Count the bytes only after the inflater has them: a header parsed
        // during the push must never look like it sits before `pushed`.
        this.pushed += bytes.length;
        await new Promise((r) => setTimeout(r, 0)); // let progress paint
      }
    } finally {
      handle.close();
    }
    if (this.failed) throw this.failed;
  }

  /**
   * Wait for every byte handed to an entry so far to reach the disk, and fail if
   * any write or close did. Entries still awaiting their last chunk stay open;
   * the returned promise resolves only once their pending writes are done, so
   * nothing is left writing when the caller advances the resume point or gives up
   * on the attempt. A failed write throws here rather than being swallowed, so
   * the caller never records or deletes a part behind incomplete output.
   */
  async settle(): Promise<void> {
    await Promise.allSettled(this.inFlight.map((e) => e.chain));
    if (this.failed) throw this.failed;
  }

  /** Close the stream and wait for the last writes to reach the disk. */
  async finish(): Promise<void> {
    this.unzip.push(new Uint8Array(0), true);
    while (this.pending > 0) {
      await new Promise<void>((r) => this.fileWaiters.push(r));
      if (this.signal?.aborted) throw new Error('cancelled');
      if (this.failed) throw this.failed;
    }
    if (this.failed) throw this.failed;
  }

  private pokeFiles = () => this.fileWaiters.splice(0).forEach((w) => w());
  private pokeDrain = () => this.drainWaiters.splice(0).forEach((w) => w());
}

/** Where a downloaded model file lives, if it does. */
export function installedModelPath(fileName: string): string | null {
  const f = fileAt(MODELS_DIR, fileName);
  return f.exists && fileSize(f) > 0 ? f.uri : null;
}

export function installedLibraryIndex(): string | null {
  const f = new File(LIBRARY_DIR.uri, 'index.sqlite');
  return f.exists && fileSize(f) > 0 ? f.uri : null;
}

export async function removeModel(fileName: string) {
  deleteQuietly(fileAt(MODELS_DIR, fileName));
}

export async function removeLibrary() {
  try {
    if (LIBRARY_DIR.exists) LIBRARY_DIR.delete();
  } catch {
    // best effort
  }
  // A half-unpacked library from an interrupted setup goes with it.
  try {
    const staging = libraryStagingDir();
    if (staging.exists) staging.delete();
  } catch {
    // best effort
  }
}

export { gb };
