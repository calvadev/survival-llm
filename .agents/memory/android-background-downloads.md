---
name: Android background downloads in the Survival LLM app
description: Why a foreground service alone does not keep a JS download running when backgrounded, and what does
---

To keep a JavaScript-driven download progressing with the app backgrounded or the
screen off on Android, run a React Native **headless JS task** for the duration of
the download — a foreground service by itself is not enough.

**Why:** React Native's `JavaTimerManager` sets `isPaused` on host pause and only
keeps dispatching `setTimeout`/`setInterval` while a headless task is active
(`isRunningTasks` / `headlessJsTaskContext.hasActiveTasks()`). The download engine's
stall watchdogs, retry backoff and the deliberate yields used while hashing and
unpacking are all timers, so with just a foreground service they freeze until the
app is reopened. The headless task also acquires a `PARTIAL_WAKE_LOCK`
(`HeadlessJsTaskService.acquireWakeLockNow`), which is what actually keeps the CPU
awake with the screen off; a foreground service buys process priority, not a wake
lock.

**How to apply:** the local Expo module `modules/foreground-service` extends
`HeadlessJsTaskService`, starts foreground, and runs the `SurvivalLLMDownloads` task
that `lib/install.ts` registers with `AppRegistry.registerHeadlessTask`. The task
stays pending until no download is running. Keep the task key in sync between the
Kotlin service and the JS registration. Any other long-running JS work in this app
that must survive backgrounding needs the same treatment (headless task + wake lock
+ foreground notification).

**Notification actions cannot reach JS.** A notification's Cancel action is a
`PendingIntent` handled on the Java side, so it cannot call a JS function directly.
The pattern this app uses (and any future notification action needing JS should
reuse): the service sets a `@Volatile` companion flag, and the headless task — the
one loop guaranteed to be ticking while a download runs, backgrounded or not — polls
it once a second through an Expo module function that reads and clears it. The JS
side then does the real work (aborting each job's `AbortController`). The determinate
progress bar is driven the same way: `lib/install.ts` `serviceSummary` passes the
in-app percentage as `progress`/`max` to the service, refreshed ~1/s.

**Why:** without the headless task as the poll point there is no JS context alive to
receive a background notification action.
