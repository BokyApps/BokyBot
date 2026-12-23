package dev.bokybot.app.node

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
import dev.bokybot.app.MainActivity
import dev.bokybot.app.R

/**
 * Persistent `specialUse` foreground service active whenever Device Access Level >= 2.
 *
 * Shows live Device Access level, connection status, and running tool activity, with an instant
 * **Stop Node** action and a **Reconnect Shizuku** action when downgraded. Stopping or destroying
 * this service immediately clears [onFgsStateChanged] so all elevated capabilities suspend.
 */
class NodeForegroundService : Service() {
  companion object {
    const val CHANNEL_ID = "bokybot_node_fgs"
    const val NOTIFICATION_ID = 41001
    const val ACTION_START_OR_UPDATE = "dev.bokybot.app.node.ACTION_START_OR_UPDATE"
    const val ACTION_STOP_NODE = "dev.bokybot.app.node.ACTION_STOP_NODE"
    const val ACTION_RECONNECT_SHIZUKU = "dev.bokybot.app.node.ACTION_RECONNECT_SHIZUKU"

    private const val EXTRA_TITLE = "title"
    private const val EXTRA_BODY = "body"
    private const val EXTRA_SHIZUKU_RECONNECT = "shizuku_reconnect"

    @Volatile
    var isRunning: Boolean = false
      private set

    @Volatile
    var onFgsStateChanged: ((Boolean) -> Unit)? = null

    @Volatile
    var onStopRequested: (() -> Unit)? = null

    @Volatile
    var onReconnectShizukuRequested: (() -> Unit)? = null

    fun startOrUpdate(
      context: Context,
      title: String,
      body: String,
      showReconnectShizuku: Boolean,
    ) {
      val intent =
        Intent(context, NodeForegroundService::class.java).apply {
          action = ACTION_START_OR_UPDATE
          putExtra(EXTRA_TITLE, title)
          putExtra(EXTRA_BODY, body)
          putExtra(EXTRA_SHIZUKU_RECONNECT, showReconnectShizuku)
        }
      ContextCompat.startForegroundService(context.applicationContext, intent)
    }

    fun stop(context: Context) {
      isRunning = false
      onFgsStateChanged?.invoke(false)
      runCatching {
        context.applicationContext.stopService(Intent(context.applicationContext, NodeForegroundService::class.java))
      }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    ensureChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP_NODE -> {
        isRunning = false
        onFgsStateChanged?.invoke(false)
        onStopRequested?.invoke()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_RECONNECT_SHIZUKU -> {
        onReconnectShizukuRequested?.invoke()
        return START_STICKY
      }
    }

    val title = intent?.getStringExtra(EXTRA_TITLE) ?: "BokyBot Device Node"
    val body = intent?.getStringExtra(EXTRA_BODY) ?: "Active"
    val showReconnectShizuku = intent?.getBooleanExtra(EXTRA_SHIZUKU_RECONNECT, false) == true

    val notification = buildNotification(title, body, showReconnectShizuku)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
    if (!isRunning) {
      isRunning = true
      onFgsStateChanged?.invoke(true)
    }
    return START_STICKY
  }

  override fun onDestroy() {
    isRunning = false
    onFgsStateChanged?.invoke(false)
    super.onDestroy()
  }

  private fun buildNotification(
    title: String,
    body: String,
    showReconnectShizuku: Boolean,
  ): Notification {
    val openIntent =
      Intent(this, MainActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        putExtra(MainActivity.EXTRA_OPEN_SETTINGS, true)
      }
    val openPending =
      PendingIntent.getActivity(
        this,
        NOTIFICATION_ID,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )

    val stopIntent =
      Intent(this, NodeForegroundService::class.java).apply {
        action = ACTION_STOP_NODE
      }
    val stopPending =
      PendingIntent.getService(
        this,
        NOTIFICATION_ID + 1,
        stopIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )

    val builder =
      NotificationCompat.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle(title)
        .setContentText(body)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setGroup("bokybot.service.node")
        .setCategory(NotificationCompat.CATEGORY_SERVICE)
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .setContentIntent(openPending)
        .addAction(0, "Stop Node", stopPending)

    if (showReconnectShizuku) {
      val shizukuIntent =
        Intent(this, NodeForegroundService::class.java).apply {
          action = ACTION_RECONNECT_SHIZUKU
        }
      val shizukuPending =
        PendingIntent.getService(
          this,
          NOTIFICATION_ID + 2,
          shizukuIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
      builder.addAction(0, "Reconnect Shizuku", shizukuPending)
    }
    return builder.build()
  }

  private fun ensureChannel() {
    val nm = getSystemService(NotificationManager::class.java) ?: return
    if (nm.getNotificationChannel(CHANNEL_ID) != null) return
    nm.createNotificationChannel(
      NotificationChannel(
        CHANNEL_ID,
        getString(R.string.node_fgs_channel_name),
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = getString(R.string.node_fgs_channel_description)
        setShowBadge(false)
      },
    )
  }
}
