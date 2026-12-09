package dev.bokybot.app.node.tools

import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import dev.bokybot.app.R
import dev.bokybot.app.node.AndroidCapability
import dev.bokybot.app.node.shizuku.ShizukuBridge
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Implements `app_open` on Android:
 * - Launches installed apps by package name or app label, or opens `http(s)` URLs.
 * - Uses Shizuku `am start` when `ADB_SHELL` (Level 3+) is active for BAL-free launching.
 * - Falls back to direct `startActivity` when foregrounded, or a high-priority actionable
 *   notification on Android 14–16 when Background Activity Launch (BAL) restricts background
 *   starts.
 */
class AndroidAppOpenTool(
  private val context: Context,
  private val shizukuBridge: ShizukuBridge,
) {
  companion object {
    private const val CHANNEL_APP_OPEN = "bokybot_app_open"
    private val nextNoticeId = AtomicInteger(40_000)
  }

  private fun fail(code: String, message: String) =
    AndroidToolResult(status = "error", output = "", errorCode = code, errorMessage = message)

  suspend fun open(
    args: JsonObject,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val app = str(args, "app")
    val url = str(args, "url")
    val command = args["command"]
    val providedCount = listOfNotNull(app, url, command).size
    if (providedCount != 1) {
      return fail("invalid_params", "app_open: give exactly one of app or url")
    }
    if (command != null) {
      return fail(
        "unsupported",
        "app_open: command argv launch is not supported on Android; use app, url, or shell",
      )
    }

    val target =
      if (url != null) {
        buildUrlTarget(url) ?: return fail(
          "invalid_params",
          "app_open: only http:// and https:// URLs are allowed",
        )
      } else {
        buildAppTarget(app!!) ?: return fail(
          "not_found",
          "app_open: no launchable app matched \"$app\"",
        )
      }

    // Level 3+ Shizuku: use `am start` as UID 2000 for BAL-free activity launching.
    if (AndroidCapability.ADB_SHELL in activeCapabilities && shizukuBridge.currentStatus().isReady) {
      val amCmd =
        when (target) {
          is LaunchTarget.App -> {
            val comp = target.componentFlatten
            "am start --user 0 -n ${shellQuote(comp)} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER"
          }
          is LaunchTarget.WebUrl -> {
            "am start --user 0 -a android.intent.action.VIEW -d ${shellQuote(target.url)}"
          }
        }
      val shizukuRes = shizukuBridge.exec(amCmd, timeoutMs = 10_000L, maxOutputBytes = 16_384)
      if (shizukuRes.ok) {
        return AndroidToolResult(
          status = "ok",
          output = "opened ${target.label} via Shizuku am start",
        )
      }
    }

    val intent =
      target.intent.apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }

    val canDirectStart = isAppForegrounded() || Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE
    if (canDirectStart) {
      val started =
        try {
          context.startActivity(intent)
          true
        } catch (_: Exception) {
          false
        }
      if (started) {
        return AndroidToolResult(status = "ok", output = "opened ${target.label}")
      }
    }

    // Android 14-16 BAL-safe fallback: deliver an actionable notification the user can tap.
    val posted = postActionableNotification(target.label, intent)
    return if (posted) {
      AndroidToolResult(
        status = "ok",
        output =
          "Android background launch restricted; posted an actionable notification to open ${target.label}",
      )
    } else {
      fail(
        "bal_restricted",
        "app_open: background launch blocked and notifications are disabled",
      )
    }
  }

  private sealed class LaunchTarget(val label: String, val intent: Intent) {
    class App(
      label: String,
      intent: Intent,
      val componentFlatten: String,
    ) : LaunchTarget(label, intent)

    class WebUrl(val url: String, intent: Intent) : LaunchTarget(url, intent)
  }

  private fun buildUrlTarget(rawUrl: String): LaunchTarget.WebUrl? {
    val parsed = runCatching { Uri.parse(rawUrl.trim()) }.getOrNull() ?: return null
    val scheme = parsed.scheme?.lowercase()
    if (scheme != "http" && scheme != "https") return null
    if (parsed.host.isNullOrBlank()) return null
    val intent = Intent(Intent.ACTION_VIEW, parsed).addCategory(Intent.CATEGORY_BROWSABLE)
    return LaunchTarget.WebUrl(parsed.toString(), intent)
  }

  @Suppress("DEPRECATION")
  private fun buildAppTarget(query: String): LaunchTarget.App? {
    val pm = context.packageManager
    val trimmed = query.trim()
    if (trimmed.isEmpty()) return null

    // 1. Exact package match.
    val direct = pm.getLaunchIntentForPackage(trimmed)
    val directComp = direct?.component
    if (direct != null && directComp != null) {
      val label =
        runCatching {
          val appInfo = pm.getApplicationInfo(trimmed, 0)
          pm.getApplicationLabel(appInfo).toString()
        }.getOrDefault(trimmed)
      return LaunchTarget.App("$label ($trimmed)", direct, directComp.flattenToShortString())
    }

    // 2. Launcher activity search by package name or app display label.
    val launcherQuery = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    val activities =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.queryIntentActivities(launcherQuery, PackageManager.ResolveInfoFlags.of(0L))
      } else {
        pm.queryIntentActivities(launcherQuery, 0)
      }

    val lowered = trimmed.lowercase()
    val exactMatch =
      activities.firstOrNull { info ->
        val pkg = info.activityInfo.packageName
        val label = info.loadLabel(pm).toString()
        pkg.equals(trimmed, ignoreCase = true) || label.equals(trimmed, ignoreCase = true)
      }
    val fuzzyMatch =
      exactMatch ?: activities.firstOrNull { info ->
        val pkg = info.activityInfo.packageName.lowercase()
        val label = info.loadLabel(pm).toString().lowercase()
        label.contains(lowered) || pkg.endsWith(".$lowered")
      } ?: return null

    val pkg = fuzzyMatch.activityInfo.packageName
    val cls = fuzzyMatch.activityInfo.name
    val intent =
      pm.getLaunchIntentForPackage(pkg) ?: Intent(Intent.ACTION_MAIN).apply {
        addCategory(Intent.CATEGORY_LAUNCHER)
        setClassName(pkg, cls)
      }
    val comp = intent.component?.flattenToShortString() ?: "$pkg/$cls"
    val label = fuzzyMatch.loadLabel(pm).toString()
    return LaunchTarget.App("$label ($pkg)", intent, comp)
  }

  private fun isAppForegrounded(): Boolean {
    val am = context.getSystemService(ActivityManager::class.java) ?: return false
    val ownPid = android.os.Process.myPid()
    val proc = am.runningAppProcesses?.firstOrNull { it.pid == ownPid } ?: return false
    return proc.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }

  private fun postActionableNotification(label: String, launchIntent: Intent): Boolean {
    val managerCompat = NotificationManagerCompat.from(context)
    if (!managerCompat.areNotificationsEnabled()) return false
    ensureChannel()
    val id = nextNoticeId.incrementAndGet()
    val pending =
      PendingIntent.getActivity(
        context,
        id,
        launchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    val notification =
      NotificationCompat.Builder(context, CHANNEL_APP_OPEN)
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle("Open $label")
        .setContentText("Tap to launch requested app or link")
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setAutoCancel(true)
        .setContentIntent(pending)
        .addAction(0, "Open", pending)
        .build()
    return try {
      managerCompat.notify("boky_app_open", id, notification)
      true
    } catch (_: SecurityException) {
      false
    }
  }

  private fun ensureChannel() {
    val nm = context.getSystemService(NotificationManager::class.java) ?: return
    if (nm.getNotificationChannel(CHANNEL_APP_OPEN) != null) return
    nm.createNotificationChannel(
      NotificationChannel(
        CHANNEL_APP_OPEN,
        "App launch requests",
        NotificationManager.IMPORTANCE_HIGH,
      ).apply {
        description = "Actionable notifications when Android background activity launch is restricted"
      },
    )
  }

  private fun shellQuote(s: String): String = "'" + s.replace("'", "'\"'\"'") + "'"

  private fun str(obj: JsonObject, key: String): String? =
    (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }
}
