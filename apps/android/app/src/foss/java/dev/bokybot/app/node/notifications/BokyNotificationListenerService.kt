package dev.bokybot.app.node.notifications

import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationManagerCompat
import dev.bokybot.app.node.SensitiveAppGuard
import dev.bokybot.app.node.WindowGuardInfo

/**
 * Notification listener bridge for diagnostics / notification summaries.
 *
 * Redacts notification titles whenever the source package or title matches [SensitiveAppGuard]
 * so 2FA tokens, password manager entries, and banking alerts are never exposed.
 */
class BokyNotificationListenerService : NotificationListenerService() {
  override fun onListenerConnected() {
    super.onListenerConnected()
    activeInstance = this
  }

  override fun onListenerDisconnected() {
    if (activeInstance === this) {
      activeInstance = null
    }
    super.onListenerDisconnected()
  }

  override fun onDestroy() {
    if (activeInstance === this) {
      activeInstance = null
    }
    super.onDestroy()
  }

  data class NotificationSummary(
    val packageName: String,
    val postTime: Long,
    val category: String?,
    val ongoing: Boolean,
    val title: String?,
    val redacted: Boolean,
  )

  companion object {
    @Volatile private var activeInstance: BokyNotificationListenerService? = null

    fun isEnabled(context: Context): Boolean {
      if (activeInstance != null) return true
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
        val nm = context.getSystemService(NotificationManager::class.java)
        val component = ComponentName(context, BokyNotificationListenerService::class.java)
        if (nm != null && nm.isNotificationListenerAccessGranted(component)) {
          return true
        }
      }
      return NotificationManagerCompat
        .getEnabledListenerPackages(context)
        .contains(context.packageName)
    }

    fun activeSummaries(maxCount: Int = 50): List<NotificationSummary>? {
      val service = activeInstance ?: return null
      val notifications: Array<StatusBarNotification> =
        try {
          service.activeNotifications ?: return null
        } catch (_: SecurityException) {
          return null
        } catch (_: Exception) {
          return null
        }

      val cap = maxCount.coerceIn(1, 200)
      return notifications
        .sortedByDescending { it.postTime }
        .take(cap)
        .map { sbn ->
          val pkg = sbn.packageName.orEmpty()
          val notification = sbn.notification
          val rawTitle =
            notification.extras
              ?.getCharSequence(Notification.EXTRA_TITLE)
              ?.toString()
              .orEmpty()
          val sensitive =
            SensitiveAppGuard.appIsDenied(pkg) ||
              (rawTitle.isNotBlank() &&
                SensitiveAppGuard.windowIsProtected(
                  WindowGuardInfo(app = pkg, title = rawTitle),
                ))
          val ongoing =
            sbn.isOngoing || (notification.flags and Notification.FLAG_ONGOING_EVENT) != 0
          NotificationSummary(
            packageName = pkg,
            postTime = sbn.postTime,
            category = notification.category,
            ongoing = ongoing,
            title = if (sensitive) null else sanitizeTitle(rawTitle),
            redacted = sensitive,
          )
        }
    }

    private fun sanitizeTitle(raw: String): String? {
      if (raw.isEmpty()) return null
      val sb = StringBuilder(minOf(raw.length, 160))
      var i = 0
      while (i < raw.length && sb.length < 160) {
        val cp = raw.codePointAt(i)
        val charCount = Character.charCount(cp)
        val isControlOrBidi =
          cp <= 0x1f ||
            cp in 0x7f..0x9f ||
            cp == 0x061c ||
            cp == 0x200e ||
            cp == 0x200f ||
            cp == 0x2028 ||
            cp == 0x2029 ||
            cp in 0x202a..0x202e ||
            cp in 0x2066..0x2069
        if (!isControlOrBidi) {
          sb.appendCodePoint(cp)
        } else if (cp == '\n'.code || cp == '\r'.code || cp == '\t'.code) {
          if (sb.isNotEmpty() && sb[sb.length - 1] != ' ') sb.append(' ')
        }
        i += charCount
      }
      return sb.toString().trim().ifEmpty { null }
    }
  }
}
