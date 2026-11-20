// Local Expo module: an Android foreground service that keeps this app's
// process — and the JavaScript download engine — alive while a model or
// library transfer is in progress, so a multi-gigabyte download keeps going
// with the app in the background or the screen locked.
// Import with `@/modules/foreground-service`.
export * from './src/ForegroundService';
