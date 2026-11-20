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
import { File } from 'expo-file-system';
import { Unzip, UnzipInflate } from 'fflate';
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
  LIBRARY_TEXT_DIR,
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
 * model. The pack's parts are deleted as the unpacker reads past them (see
 * `unpack`), so they never sit beside the whole unpacked library — the peak is
 * the unpacked library (the pack's install_bytes, which already accounts for
 * freeing parts as they unpack) plus the model, which is written in full before
 * it is moved into place.
 */
export function setupSpaceNeeded(opts: { pack?: PackInfo | null; model?: ModelInfo | null }): number {
  const unpacked = opts.pack ? Math.max(0, opts.pack.install_bytes || 0) : 0;
  return unpacked + (opts.model?.bytes ?? 0);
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
  // One bar covers the whole job on one scale, and only ever moves forward: every
  // part's bytes are counted as they arrive (the transfer), as they are read back
  // (the checksum check) and as they are written out (the unpack). The unpack
  // used to be emitted with the downloaded bytes as its completed figure and a
  // total that grew as it wrote, so the bar started near 100% and ran backwards
  // for the whole unpack; the check used to restart the bar from where the part
  // before it ended.
  const total = 2 * downloadBytes + installBytes;
  // The parts are freed as they unpack (see `unpack`), so the pack's own peak is
  // its install_bytes — itself computed with the parts freed as they unpack, and
  // starting from the summed parts. Hold the parts total as a floor for a pack
  // with no recorded figure.
  const peak = Math.max(downloadBytes, installBytes);
  const spaceError = notEnoughSpace(peak);
  if (spaceError) throw new Error(spaceError);
  const controller = new AbortController();
  aborts.set(key, controller);
  emit({
    key,
    label: pack.label,
    status: 'downloading',
    completed: 0,
    total,
    stageCompleted: 0,
    stageTotal: downloadBytes,
    speed: 0,
  });
  try {
    let done = 0;
    const partFiles: File[] = [];
    for (let i = 0; i < pack.parts.length; i++) {
      const part = pack.parts[i];
      const partName = `${pack.id}.${String(i).padStart(3, '0')}.part`;
      const file = fileAt(PARTS_DIR, partName);
      // Resume state stays per-part (each part is its own HTTP download), but
      // progress goes to the one pack job — per-part jobs stacked up as
      // identical bars that were never cleared.
      const partKey = `${key}:${i}`;
      const label = pack.parts.length > 1 ? `${pack.label} — part ${i + 1} of ${pack.parts.length}` : pack.label;
      emit({
        key,
        label,
        status: 'downloading',
        completed: 2 * done,
        total,
        stageCompleted: done,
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
          const downloaded = done + Math.min(p.written, part.bytes);
          emit({
            key,
            label,
            status: 'downloading',
            completed: 2 * done + Math.min(p.written, part.bytes),
            total,
            stageCompleted: downloaded,
            stageTotal: downloadBytes,
            speed: p.speed,
            eta: etaSeconds(downloaded, downloadBytes, p.speed),
            note: p.note,
            attempt: p.attempt,
          });
        },
      });
      emit({
        key,
        label,
        status: 'verifying',
        completed: 2 * done + part.bytes,
        total,
        stageCompleted: done + part.bytes,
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
            completed: 2 * done + part.bytes + Math.min(hashed, part.bytes),
            total,
            stageCompleted: done + Math.min(hashed, part.bytes),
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
      partFiles.push(file);
      done += part.bytes;
      emit({
        key,
        label: pack.label,
        status: 'downloading',
        completed: 2 * done,
        total,
        stageCompleted: done,
        stageTotal: downloadBytes,
        speed: 0,
      });
    }
    emit({ key, label: pack.label, status: 'unpacking', completed: 2 * downloadBytes, total, speed: 0 });
    await unpack(
      partFiles,
      (written) => {
        // Count what has been unpacked after the bytes the download and the check
        // moved: the bar carries on from where they left it instead of starting
        // over and running backwards.
        emit({
          key,
          label: pack.label,
          status: 'unpacking',
          completed: 2 * downloadBytes + Math.min(written, installBytes),
          total,
          speed: 0,
        });
      },
      controller.signal,
    );
    emit({ key, label: pack.label, status: 'done', completed: total, total });
  } catch (err: any) {
    if (controller.signal.aborted) {
      // A cancel during the unpack leaves a half-built library behind; clear it
      // so it cannot be mistaken for an installed one. Parts the unpacker had
      // already read were freed and are re-downloaded next time; the rest stay.
      if (jobs.get(key)?.status === 'unpacking') await removeLibrary();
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

/** Map a zip entry name to its destination inside the library folder. */
function destFor(name: string): File | null {
  const clean = name.replace(/^\.\//, '');
  if (!clean || clean.endsWith('/')) return null;
  const segments = clean.split('/');
  if (segments[segments.length - 1] === 'index.sqlite') return new File(LIBRARY_DIR.uri, 'index.sqlite');
  const t = segments.indexOf('text');
  if (t >= 0 && t < segments.length - 1) return new File(LIBRARY_TEXT_DIR.uri, ...segments.slice(t + 1));
  return null;
}

/**
 * Unpack the pack's zip parts with fflate's streaming unzip. The pack zips are
 * DEFLATE-compressed (packaging/make_packs.py), so UnzipInflate must be
 * registered; writes are awaited in order per file, with backpressure so the
 * inflater can't outrun the disk.
 *
 * The parts are one zip cut into fixed-size pieces in order, so fflate reads
 * them as one continuous stream, front to back. Each part is deleted once its
 * last byte has been handed to the inflater (which consumes it synchronously),
 * so it never sits beside the whole unpacked library — the same discipline the
 * desktop installer applies with PackParts.free_before (app/server.py). That
 * lowers the peak the phone must have free to the unpacked library plus the
 * model. A part freed here is simply re-downloaded on a later attempt if the
 * unpack (or a cancel) is retried, since the download only skips a part whose
 * file is present and the right length (see downloadFile).
 */
async function unpack(parts: File[], onWrite: (bytes: number) => void, signal?: AbortSignal): Promise<void> {
  // Fresh target: a partial earlier attempt must not linger.
  try {
    if (LIBRARY_DIR.exists) LIBRARY_DIR.delete();
  } catch {
    // best effort
  }
  LIBRARY_DIR.create({ intermediates: true, idempotent: true });
  LIBRARY_TEXT_DIR.create({ intermediates: true, idempotent: true });

  const CHUNK = 4 * 1024 * 1024;
  const MAX_BUFFER = 32 * 1024 * 1024; // inflated bytes allowed to be ahead of the disk
  let written = 0;
  let pending = 0;
  let buffered = 0;
  let failed: Error | null = null;
  const fileWaiters: (() => void)[] = [];
  const drainWaiters: (() => void)[] = [];
  const pokeFiles = () => fileWaiters.splice(0).forEach((w) => w());
  const pokeDrain = () => drainWaiters.splice(0).forEach((w) => w());

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.onfile = (entry) => {
    const dest = destFor(entry.name);
    if (!dest) return; // not started: fflate skips its data
    let handle: ReturnType<File['open']>;
    try {
      dest.create({ intermediates: true, overwrite: true });
      handle = dest.open();
    } catch (err: any) {
      failed = err instanceof Error ? err : new Error(String(err));
      return;
    }
    pending += 1;
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        pending -= 1;
        pokeFiles();
      }
    };
    // Writes to one file must land in order, and writeBytes is asynchronous:
    // chain them. Errors and the final chunk close the handle exactly once.
    let chain: Promise<void> = Promise.resolve();
    entry.ondata = (err, chunk, final) => {
      const data = chunk;
      buffered += data.length;
      chain = chain.then(async () => {
        try {
          if (err) throw err instanceof Error ? err : new Error(String(err));
          if (!failed) {
            if (data.length) {
              await handle.writeBytes(data);
              written += data.length;
              if (written % (32 * 1024 * 1024) < data.length) onWrite(written);
            }
            if (final) await handle.close();
          }
        } catch (e: any) {
          failed = failed ?? (e instanceof Error ? e : new Error(String(e)));
          try {
            await handle.close();
          } catch {
            // already closed
          }
        } finally {
          buffered -= data.length;
          if (buffered <= MAX_BUFFER) pokeDrain();
          if (final || failed) finish();
        }
      });
    };
    entry.start();
  };

  for (const part of parts) {
    const handle = part.open();
    const total = part.size ?? 0;
    let offset = 0;
    try {
      while (offset < total) {
        if (signal?.aborted) throw new Error('cancelled');
        if (failed) throw failed;
        while (buffered > MAX_BUFFER) {
          await new Promise<void>((r) => drainWaiters.push(r));
          if (failed) throw failed;
        }
        handle.offset = offset;
        const bytes = await handle.readBytes(Math.min(CHUNK, total - offset));
        if (!bytes || bytes.length === 0) break;
        unzip.push(bytes, false);
        offset += bytes.length;
        await new Promise((r) => setTimeout(r, 0)); // let progress paint
      }
    } finally {
      handle.close();
    }
    // The part's last byte has been pushed, and fflate inflates as it is pushed,
    // so nothing later reads this part: free it now. On a failure or a cancel
    // the throw above keeps the part (and the ones after it) on disk, so a retry
    // re-downloads only what was actually consumed.
    if (failed) throw failed;
    deleteQuietly(part);
  }
  if (failed) throw failed;
  unzip.push(new Uint8Array(0), true);
  while (pending > 0) {
    await new Promise<void>((r) => fileWaiters.push(r));
    if (signal?.aborted) throw new Error('cancelled');
    if (failed) throw failed;
  }
  if (failed) throw failed;
  const index = new File(LIBRARY_DIR.uri, 'index.sqlite');
  if (!index.exists || fileSize(index) === 0) {
    throw new Error('The library unpacked without its search index. The download may be damaged; try again.');
  }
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
}

export { gb };
