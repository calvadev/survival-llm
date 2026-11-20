package com.calvadev.survivalllm.foregroundservice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * The service that lets a setup download keep running while the app is not on
 * screen. It does three things at once, and all three are needed:
 *
 * 1. It runs in the foreground with a notification, so Android keeps the app's
 *    process alive instead of reclaiming it as a background app.
 * 2. It runs a React Native *headless JS task*. A foreground service alone is
 *    not enough: when the app is backgrounded React Native pauses the JavaScript
 *    timers the download engine leans on (the stall watchdogs, the retry
 *    backoff, and the yields while hashing and unpacking) and only keeps
 *    dispatching them while a headless task is active. The task stays pending
 *    until no download is running, which is what keeps that work moving.
 * 3. It holds a partial wake lock (acquired by HeadlessJsTaskService for the
 *    life of the task), so the CPU stays awake and the transfer keeps going with
 *    the screen off.
 *
 * The service is started, its notification refreshed, and it is stopped from
 * JavaScript (see ForegroundServiceModule) as the set of running downloads
 * changes. It stops itself when the headless task finishes.
 *
 * The notification carries a determinate progress bar, driven by the same
 * percentage the in-app bars show, and a Cancel action. Tapping Cancel cannot
 * stop the JavaScript transfer directly, so it only records the request
 * ([consumeCancelRequest]) which the headless task polls; the task aborts the
 * transfers and then stops the service as the jobs wind down.
 */
class DownloadForegroundService : HeadlessJsTaskService() {

  private var taskStarted = false

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val action = intent?.action
    if (action == ACTION_CANCEL) {
      // Record the request for the headless task to pick up, and show that it
      // was heard. The service keeps running so the task stays alive to receive
      // it; the task stops the service once the transfers have wound down.
      cancelRequested = true
      startForegroundCompat(DEFAULT_TITLE, CANCELLING_TEXT, 0, 0)
      return START_NOT_STICKY
    }
    if (action == ACTION_STOP) {
      stopForegroundCompat()
      stopSelf()
      return START_NOT_STICKY
    }

    val title = intent?.getStringExtra(EXTRA_TITLE) ?: DEFAULT_TITLE
    val text = intent?.getStringExtra(EXTRA_TEXT) ?: DEFAULT_TEXT
    val progress = intent?.getIntExtra(EXTRA_PROGRESS, 0) ?: 0
    val max = intent?.getIntExtra(EXTRA_MAX, 0) ?: 0
    startForegroundCompat(title, text, progress, max)

    // A bare progress refresh does not need the headless task; the one started
    // when the download began is still running.
    if (action == ACTION_UPDATE) return START_NOT_STICKY

    if (!taskStarted) {
      taskStarted = true
      // timeout 0 means "no time limit" — this is a deliberately long-running
      // task. allowedInForeground is true because a download is started from the
      // setup screen, while the app is in the foreground.
      startTask(HeadlessJsTaskConfig(TASK_KEY, Arguments.createMap(), 0, true))
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    stopForegroundCompat()
    super.onDestroy()
  }

  private fun startForegroundCompat(title: String, text: String, progress: Int, max: Int) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ensureChannel()
    val notification = buildNotification(title, text, progress, max)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  private fun stopForegroundCompat() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } else {
      @Suppress("DEPRECATION")
      stopForeground(true)
    }
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_LOW).apply {
      description = CHANNEL_DESCRIPTION
      setShowBadge(false)
    }
    manager.createNotificationChannel(channel)
  }

  private fun buildNotification(title: String, text: String, progress: Int, max: Int): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    builder
      .setContentTitle(title)
      .setContentText(text)
      .setSmallIcon(applicationInfo.icon)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
    if (max > 0) {
      // Determinate: the bar tracks the same percentage the in-app bars show.
      builder.setProgress(max, progress.coerceIn(0, max), false)
    } else {
      // No total yet: keep the spinner rather than invent a figure.
      builder.setProgress(0, 0, true)
    }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      @Suppress("DEPRECATION")
      builder.setPriority(Notification.PRIORITY_LOW)
    }
    builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, CANCEL_LABEL, cancelPendingIntent())
    launchIntent()?.let { builder.setContentIntent(it) }
    return builder.build()
  }

  /** The Cancel button on the notification: back to this service, not the app. */
  private fun cancelPendingIntent(): PendingIntent {
    val intent = Intent(this, DownloadForegroundService::class.java).setAction(ACTION_CANCEL)
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    } else {
      PendingIntent.FLAG_UPDATE_CURRENT
    }
    return PendingIntent.getService(this, CANCEL_REQUEST_CODE, intent, flags)
  }

  /** Tapping the notification reopens the app, if it has a launcher activity. */
  private fun launchIntent(): PendingIntent? {
    val intent = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    } else {
      PendingIntent.FLAG_UPDATE_CURRENT
    }
    return PendingIntent.getActivity(this, 0, intent, flags)
  }

  companion object {
    const val CHANNEL_ID = "survival-llm-downloads"
    const val NOTIFICATION_ID = 8810
    const val EXTRA_TITLE = "title"
    const val EXTRA_TEXT = "text"
    const val EXTRA_PROGRESS = "progress"
    const val EXTRA_MAX = "max"
    const val ACTION_START = "com.calvadev.survivalllm.foregroundservice.action.START"
    const val ACTION_UPDATE = "com.calvadev.survivalllm.foregroundservice.action.UPDATE"
    const val ACTION_STOP = "com.calvadev.survivalllm.foregroundservice.action.STOP"
    const val ACTION_CANCEL = "com.calvadev.survivalllm.foregroundservice.action.CANCEL"

    /** Must match the key the JS registers with AppRegistry.registerHeadlessTask. */
    const val TASK_KEY = "SurvivalLLMDownloads"

    private const val CHANNEL_NAME = "Downloads"
    private const val CHANNEL_DESCRIPTION = "Progress while Survival LLM downloads its model and library"
    private const val DEFAULT_TITLE = "Survival LLM"
    private const val DEFAULT_TEXT = "Downloading\u2026"
    private const val CANCELLING_TEXT = "Cancelling\u2026"
    private const val CANCEL_LABEL = "Cancel"
    private const val CANCEL_REQUEST_CODE = 8812

    // Set by the notification's Cancel action; read and cleared by the JS side
    // through ForegroundServiceModule.consumeCancel.
    @Volatile private var cancelRequested = false

    /** Whether Cancel was tapped since the last call, clearing the request. */
    fun consumeCancelRequest(): Boolean {
      val requested = cancelRequested
      cancelRequested = false
      return requested
    }
  }
}
