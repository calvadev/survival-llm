import { NativeModule, requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

/**
 * The Android side of the foreground service. `start` also asks for the
 * notification permission the service needs to be visible; `update` only
 * changes the notification text (the service is already running).
 */
interface ForegroundServiceNativeModule extends NativeModule {
  start(title: string, text: string): boolean;
  update(title: string, text: string): boolean;
  stop(): boolean;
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

/** Start (or restart) the foreground service showing `text`. */
export function startDownloadService(title: string, text: string): void {
  try {
    native?.start(title, text);
  } catch {
    // Never let the indicator break a download.
  }
}

/** Refresh the notification text; the service is already running. */
export function updateDownloadService(title: string, text: string): void {
  try {
    native?.update(title, text);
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
