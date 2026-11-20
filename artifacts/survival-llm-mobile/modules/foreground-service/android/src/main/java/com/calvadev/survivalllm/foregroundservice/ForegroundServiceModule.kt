package com.calvadev.survivalllm.foregroundservice

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JavaScript entry point for the download foreground service. `start` begins
 * the service and its headless JS task; `update` only refreshes the
 * notification; `stop` ends the service; and `consumeCancel` reports (and
 * clears) a Cancel the person tapped on the notification. Every call returns a
 * value and never throws, so a foreground-service problem can never break a
 * download.
 */
class ForegroundServiceModule : Module() {

  override fun definition() = ModuleDefinition {
    Name("ForegroundService")

    Function("start") { title: String, text: String, progress: Int, max: Int ->
      val context = appContext.reactContext
      if (context == null) {
        false
      } else {
        askForNotificationPermission()
        val intent = serviceIntent(context, DownloadForegroundService.ACTION_START, title, text, progress, max)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
        true
      }
    }

    // The service is already running, so a plain startService is enough; this
    // avoids re-starting the headless task and Android's restriction on starting
    // a foreground service from the background.
    Function("update") { title: String, text: String, progress: Int, max: Int ->
      val context = appContext.reactContext
      if (context == null) {
        false
      } else {
        context.startService(
          serviceIntent(context, DownloadForegroundService.ACTION_UPDATE, title, text, progress, max),
        )
        true
      }
    }

    Function("stop") {
      val context = appContext.reactContext
      if (context == null) {
        false
      } else {
        context.stopService(Intent(context, DownloadForegroundService::class.java))
        true
      }
    }

    // The Cancel action on the notification is handled in Java (it cannot reach
    // JavaScript directly); the download engine polls this for it.
    Function("consumeCancel") {
      DownloadForegroundService.consumeCancelRequest()
    }
  }

  private fun serviceIntent(
    context: Context,
    action: String,
    title: String,
    text: String,
    progress: Int,
    max: Int,
  ): Intent =
    Intent(context, DownloadForegroundService::class.java)
      .setAction(action)
      .putExtra(DownloadForegroundService.EXTRA_TITLE, title)
      .putExtra(DownloadForegroundService.EXTRA_TEXT, text)
      .putExtra(DownloadForegroundService.EXTRA_PROGRESS, progress)
      .putExtra(DownloadForegroundService.EXTRA_MAX, max)

  /**
   * On Android 13+ a foreground service still runs without the notification
   * permission, but its progress notification is hidden. Ask once, when the
   * person starts a download, so they can see that it is still going.
   */
  private fun askForNotificationPermission() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val activity = appContext.currentActivity ?: return
    val permission = "android.permission.POST_NOTIFICATIONS"
    if (activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) return
    activity.requestPermissions(arrayOf(permission), NOTIFICATION_REQUEST_CODE)
  }

  companion object {
    private const val NOTIFICATION_REQUEST_CODE = 8811
  }
}
