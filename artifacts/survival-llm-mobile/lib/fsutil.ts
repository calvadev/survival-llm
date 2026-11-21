/**
 * Small file helpers shared by the download manager and the library.
 * Uses the modern expo-file-system API (File/Directory/Paths).
 */
import { Directory, File, Paths } from 'expo-file-system';
import { sha256 } from 'js-sha256';

/** expo-file-system URIs are file:// URLs; SQLite and llama.cpp want plain paths. */
export function plainPath(uri: string): string {
  return uri.replace(/^file:\/\//, '');
}

export const DATA_DIR = new Directory(Paths.document, 'survival-llm');
export const LIBRARY_DIR = new Directory(DATA_DIR.uri, 'library');
export const LIBRARY_TEXT_DIR = new Directory(LIBRARY_DIR.uri, 'text');
export const MODELS_DIR = new Directory(DATA_DIR.uri, 'models');
export const PARTS_DIR = new Directory(DATA_DIR.uri, 'parts');

/**
 * Where a library pack unpacks before it becomes the library. Building it here
 * rather than in LIBRARY_DIR keeps the installed library intact until the new
 * one is whole, and keeps a half-unpacked library from ever looking installed —
 * the partial folder survives an interrupted setup so the next run can resume
 * it instead of unpacking from the start (see `downloadPack`).
 */
export function libraryStagingDir(): Directory {
  return new Directory(DATA_DIR.uri, 'library.partial');
}

export function ensureDirs() {
  for (const dir of [DATA_DIR, LIBRARY_DIR, LIBRARY_TEXT_DIR, MODELS_DIR, PARTS_DIR]) {
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  }
}

/**
 * Free space on the device's internal storage, in bytes, or null when the
 * platform cannot say (the web preview, or a probe that threw). Setup compares
 * this with what the chosen downloads need before starting a multi-gigabyte
 * transfer, so an impossible download is caught up front rather than an hour in.
 */
export function availableDiskBytes(): number | null {
  try {
    const free = Paths.availableDiskSpace;
    return Number.isFinite(free) && free > 0 ? free : null;
  } catch {
    return null;
  }
}

export function fileAt(dir: Directory, name: string): File {
  return new File(dir.uri, name);
}

export function fileSize(file: File): number {
  try {
    return file.exists ? (file.size ?? 0) : 0;
  } catch {
    return 0;
  }
}

/** Incremental sha256 over a (possibly multi-GB) file, read in 4 MB chunks.
 *  Reports bytes hashed so the UI can show the check making progress. Passing
 *  a `signal` lets a cancel stop the check part-way. */
export async function sha256File(file: File, onProgress?: (hashed: number) => void, signal?: AbortSignal): Promise<string> {
  const handle = file.open();
  try {
    const hasher = sha256.create();
    const total = file.size ?? 0;
    let offset = 0;
    const CHUNK = 4 * 1024 * 1024;
    while (offset < total) {
      if (signal?.aborted) throw new Error('cancelled');
      handle.offset = offset;
      const bytes = await handle.readBytes(Math.min(CHUNK, total - offset));
      if (!bytes || bytes.length === 0) break;
      hasher.update(bytes);
      offset += bytes.length;
      if (onProgress) onProgress(offset);
      // Let the JS thread breathe so progress UI keeps painting.
      await new Promise((r) => setTimeout(r, 0));
    }
    return hasher.hex();
  } finally {
    handle.close();
  }
}

export function gb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/** A megabyte figure for progress lines: "340 MB". */
export function mb(bytes: number): string {
  return `${(bytes / 1e6).toFixed(0)} MB`;
}

/** A transfer rate: "12 MB/s". Empty when there is nothing to report yet. */
export function rate(bytesPerSecond: number): string {
  if (!bytesPerSecond || !Number.isFinite(bytesPerSecond)) return '';
  const mbs = bytesPerSecond / 1e6;
  return mbs >= 10 ? `${mbs.toFixed(0)} MB/s` : `${mbs.toFixed(1)} MB/s`;
}

/** A remaining-time figure: "about 4 min". Empty when it cannot be estimated. */
export function duration(seconds: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} sec`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `about ${hours} hr ${rest} min` : `about ${hours} hr`;
}

export function deleteQuietly(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {
    // best effort
  }
}
