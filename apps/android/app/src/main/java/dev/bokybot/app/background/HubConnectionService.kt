package dev.bokybot.app.background

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import dev.bokybot.app.BokyApp
import dev.bokybot.app.MainActivity
import dev.bokybot.app.R

/**
 * Persistent `specialUse` foreground service that keeps the active Hub WebSocket connected in
 * the background so notifications arrive reliably without relying on third-party apps.
 */
class HubConnectionService : Service() {
  companion object {
    const val CHANNEL_ID = "bokybot_hub_connection"
    const val NOTIFICATION_ID = 41002
    const val ACTION_START_OR_UPDATE = "dev.bokybot.app.background.ACTION_START_OR_UPDATE"
    const val ACTION_DISCONNECT = "dev.bokybot.app.background.ACTION_DISCONNECT"

    private const val EXTRA_TITLE = "title"
    private const val EXTRA_BODY = "body"

    @Volatile
    var isRunning: Boolean = false
      private set

    @Volatile
    private var activeInstance: HubConnectionService? = null

    @Volatile
    private var lastTitle: String = "BokyBot"

    @Volatile
    private var lastBody: String = "Connected — instant notifications active"

    @Volatile
    var onServiceStateChanged: ((Boolean) -> Unit)? = null

    @Volatile
    var onDisconnectRequested: (() -> Unit)? = null

    fun startOrUpdate(
      context: Context,
      title: String,
      body: String,
    ) {
      lastTitle = title
      lastBody = body
      val existing = activeInstance
      if (isRunning && existing != null) {
        existing.updateNotificationInPlace(title, body)
        return
      }
      val appCtx = context.applicationContext
      val intent =
        Intent(appCtx, HubConnectionService::class.java).apply {
          action = ACTION_START_OR_UPDATE
          putExtra(EXTRA_TITLE, title)
          putExtra(EXTRA_BODY, body)
        }
      ContextCompat.startForegroundService(appCtx, intent)
    }

    fun stop(context: Context) {
      isRunning = false
      activeInstance = null
      onServiceStateChanged?.invoke(false)
      val appCtx = context.applicationContext
      runCatching {
        appCtx.stopService(Intent(appCtx, HubConnectionService::class.java))
      }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    activeInstance = this
    ensureChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    activeInstance = this
    if (intent?.action == ACTION_DISCONNECT) {
      isRunning = false
      activeInstance = null
      onServiceStateChanged?.invoke(false)
      onDisconnectRequested?.invoke()
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
      return START_NOT_STICKY
    }

    val title = intent?.getStringExtra(EXTRA_TITLE) ?: lastTitle
    val body = intent?.getStringExtra(EXTRA_BODY) ?: lastBody
    lastTitle = title
    lastBody = body

    val notification = buildNotification(title, body)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
    if (!isRunning) {
      isRunning = true
      onServiceStateChanged?.invoke(true)
    }

    val container = (applicationContext as? BokyApp)?.container
    if (container != null) {
      val shouldStayRunning = container.ensureActiveHubConnectedForBackground()
      if (!shouldStayRunning) {
        isRunning = false
        activeInstance = null
        onServiceStateChanged?.invoke(false)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
    }
    return START_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    val container = (applicationContext as? BokyApp)?.container
    if (container != null && container.backgroundConnection.state.value.enabled) {
      HubWatchdogJobService.schedule(applicationContext)
    }
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    isRunning = false
    if (activeInstance === this) {
      activeInstance = null
    }
    onServiceStateChanged?.invoke(false)
    super.onDestroy()
  }

  private fun updateNotificationInPlace(title: String, body: String) {
    ensureChannel()
    val nm = getSystemService(NotificationManager::class.java) ?: return
    runCatching {
      nm.notify(NOTIFICATION_ID, buildNotification(title, body))
    }
  }

  private fun buildNotification(
    title: String,
    body: String,
  ): Notification {
    val openIntent =
      Intent(this, MainActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      }
    val openPending =
      PendingIntent.getActivity(
        this,
        NOTIFICATION_ID,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )

    val disconnectIntent =
      Intent(this, HubConnectionService::class.java).apply {
        action = ACTION_DISCONNECT
      }
    val disconnectPending =
      PendingIntent.getService(
        this,
        NOTIFICATION_ID + 1,
        disconnectIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )

    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(R.drawable.ic_notification)
      .setContentTitle(title)
      .setContentText(body)
      .setOngoing(true)
      .setSilent(true)
      .setOnlyAlertOnce(true)
      .setGroup("bokybot.service.connection")
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(openPending)
      .addAction(0, "Disconnect", disconnectPending)
      .build()
  }

  private fun ensureChannel() {
    val nm = getSystemService(NotificationManager::class.java) ?: return
    if (nm.getNotificationChannel(CHANNEL_ID) != null) return
    nm.createNotificationChannel(
      NotificationChannel(
        CHANNEL_ID,
        getString(R.string.bg_connection_channel_name),
        NotificationManager.IMPORTANCE_MIN,
      ).apply {
        description = getString(R.string.bg_connection_channel_description)
        setShowBadge(false)
      },
    )
  }
}
