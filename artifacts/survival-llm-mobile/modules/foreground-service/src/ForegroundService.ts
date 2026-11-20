import { NativeModule, requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

/**
 * The Android side of the foreground service. `start` also asks for the
 * notification permission the service needs to be visible; `update` only
 * refreshes the notification (the service is already running). Both take the
 * determinate progress to draw — `max` of 0 means "no total known", which the
 * service shows as an indeterminate spinner. `consumeCancel` reports a Cancel
 * the person tapped on the notification, clearing it as it reads.
 */
interface ForegroundServiceNativeModule extends NativeModule {
  start(title: string, text: string, progress: number, max: number): boolean;
  update(title: string, text: string, progress: number, max: number): boolean;
  stop(): boolean;
  consumeCancel(): boolean;
}

// `requireOptionalNativeModule` (rather than `requireNativeModule`) so the app
// still imports cleanly where the native code is not present: the web preview,
// iOS, and Expo Go. In those places the calls below are no-ops.
let native: ForegroundServiceNativeModule | null = null;
if (Platform.OS === 'android') {
  try {
    native = requireOptionalNativeModule<ForegroundServiceNativeModule>('ForegroundService');
  } catch {
    native = null;
  }
}

/**
 * Whether a download can carry on once the app leaves the foreground. False on
 * the web preview and in Expo Go, where the native service is not bundled.
 */
export const backgroundDownloadsSupported = native != null;

/**
 * Start (or restart) the foreground service. `progress` of `max` drives the
 * bar; pass `max` 0 (the default) for the indeterminate spinner.
 */
export function startDownloadService(
  title: string,
  text: string,
  progress = 0,
  max = 0,
): void {
  try {
    native?.start(title, text, progress, max);
  } catch {
    // Never let the indicator break a download.
  }
}

/** Refresh the notification; the service is already running. */
export function updateDownloadService(
  title: string,
  text: string,
  progress = 0,
  max = 0,
): void {
  try {
    native?.update(title, text, progress, max);
  } catch {
    // best effort
  }
}

/** Stop the service and clear its notification. */
export function stopDownloadService(): void {
  try {
    native?.stop();
  } catch {
    // best effort
  }
}

/**
 * Whether the person tapped Cancel on the download notification since this was
 * last asked. Reading it clears it, so whoever sees `true` owns the request.
 * Always false where the native service is not bundled.
 */
export function consumeCancelRequest(): boolean {
  if (!native) return false;
  try {
    return native.consumeCancel();
  } catch {
    return false;
  }
}
