package dev.bokybot.app.node.tools

import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import dev.bokybot.app.node.AndroidCapability
import dev.bokybot.app.node.notifications.BokyNotificationListenerService
import dev.bokybot.app.node.root.RootBridge
import dev.bokybot.app.node.shizuku.ShizukuBridge
import java.util.Locale
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Implements `device_diagnostics` across Levels 2–4:
 * - Level 2 (Basic): `battery`, `thermal`, `network`, `storage`, `memory`, `packages`, optional
 *   `usage` (`UsageStatsManager`), and optional `notifications` (`BokyNotificationListenerService`).
 * - Level 3 (Shizuku): `logcat` (`logcat -d -t N`) and allowlisted `dumpsys` (`dropbox`,
 *   `activity`, `battery`, `meminfo`, `connectivity`, `package`).
 * - Level 4 (Root, approval-gated): `root` section (`includeRoot: true` or `"root"` in
 *   `sections`). Refuses fail-closed unless [AndroidCapability.FULL_SHELL] is active.
 */
class AndroidDiagnosticsTool(
  private val context: Context,
  private val shizukuBridge: ShizukuBridge,
) {
  companion object {
    private val DEFAULT_SECTIONS =
      listOf("battery", "thermal", "network", "storage", "memory", "packages", "usage", "notifications")
    private val ALLOWED_DUMPSYS_SERVICES =
      setOf("dropbox", "activity", "battery", "meminfo", "connectivity", "package")
    private val DUMPSYS_SERVICE_RE = Regex("^[A-Za-z0-9._-]{1,64}$")
    private const val MAX_LOGCAT_LINES = 500
    private const val DEFAULT_LOGCAT_LINES = 100
  }

  private fun fail(code: String, message: String) =
    AndroidToolResult(status = "error", output = "", errorCode = code, errorMessage = message)

  suspend fun run(
    args: JsonObject,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val includeRoot = (args["includeRoot"] as? JsonPrimitive)?.booleanOrNull == true
    val requestedSections =
      (args["sections"] as? JsonArray)
        ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull?.trim()?.lowercase(Locale.ROOT) }
        ?.distinct()
        ?.takeIf { it.isNotEmpty() }
        ?: DEFAULT_SECTIONS

    val wantsRoot = includeRoot || "root" in requestedSections
    if (wantsRoot && AndroidCapability.FULL_SHELL !in activeCapabilities) {
      return fail(
        "root_not_enabled",
        "device_diagnostics: root diagnostics require Level 4 (Full Control + Root) and explicit approval",
      )
    }

    val sectionsToCollect = LinkedHashSet(requestedSections)
    if (includeRoot) sectionsToCollect.add("root")

    val logcatLines =
      ((args["logcatLines"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: DEFAULT_LOGCAT_LINES)
        .coerceIn(1, MAX_LOGCAT_LINES)

    val requestedDumpsys =
      (args["dumpsysServices"] as? JsonArray)
        ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull?.trim() }
        ?.take(16)
        ?.takeIf { it.isNotEmpty() }
        ?: listOf("battery", "meminfo")

    for (svc in requestedDumpsys) {
      if (!DUMPSYS_SERVICE_RE.matches(svc) || svc !in ALLOWED_DUMPSYS_SERVICES) {
        return fail(
          "invalid_params",
          "dumpsysServices: \"$svc\" is not in allowlist (${ALLOWED_DUMPSYS_SERVICES.joinToString(", ")})",
        )
      }
    }

    val shizukuReady =
      AndroidCapability.ADB_SHELL in activeCapabilities && shizukuBridge.currentStatus().isReady

    val sectionEntries = linkedMapOf<String, JsonObject>()
    for (section in sectionsToCollect) {
      when (section) {
        "battery" -> sectionEntries["battery"] = collectBattery()
        "thermal" -> sectionEntries["thermal"] = collectThermal()
        "network" -> sectionEntries["network"] = collectNetwork()
        "storage" -> sectionEntries["storage"] = collectStorage()
        "memory" -> sectionEntries["memory"] = collectMemory()
        "packages" -> sectionEntries["packages"] = collectPackages()
        "usage" -> sectionEntries["usage"] = collectUsage()
        "notifications" -> sectionEntries["notifications"] = collectNotifications()
        "logcat" -> sectionEntries["logcat"] = collectLogcat(shizukuReady, logcatLines)
        "dumpsys" -> sectionEntries["dumpsys"] = collectDumpsys(shizukuReady, requestedDumpsys)
        "root" -> sectionEntries["root"] = collectRoot()
      }
    }

    val report =
      buildJsonObject {
        put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
        put("androidRelease", Build.VERSION.RELEASE)
        put("sdkInt", Build.VERSION.SDK_INT)
        put("timestampMs", System.currentTimeMillis())
        putJsonObject("sections") {
          for ((name, obj) in sectionEntries) {
            put(name, obj)
          }
        }
      }

    val json = report.toString()
    val maxOut = 120_000
    val truncated = json.length > maxOut
    val finalOutput = if (truncated) json.take(maxOut) + "\n[truncated]" else json
    return AndroidToolResult(status = "ok", output = finalOutput, truncated = truncated)
  }

  private fun collectBattery(): JsonObject {
    val bm = context.getSystemService(BatteryManager::class.java)
    val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
    val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
    val pct =
      if (level >= 0 && scale > 0) (level * 100) / scale
      else bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
    val tempTenths = intent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
    val voltageMv = intent?.getIntExtra(BatteryManager.EXTRA_VOLTAGE, -1) ?: -1
    val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
    val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
    return buildJsonObject {
      put("percent", pct)
      put("charging", bm?.isCharging ?: (plugged != 0))
      put("plugged", pluggedLabel(plugged))
      put("status", batteryStatusLabel(status))
      if (tempTenths != null && tempTenths != Int.MIN_VALUE) {
        put("temperatureC", tempTenths / 10.0)
      }
      if (voltageMv > 0) put("voltageMv", voltageMv)
    }
  }

  private fun collectThermal(): JsonObject {
    val pm = context.getSystemService(PowerManager::class.java)
    return buildJsonObject {
      if (pm != null) {
        put("powerSaveMode", pm.isPowerSaveMode)
        put("interactive", pm.isInteractive)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          put("thermalStatus", pm.currentThermalStatus)
          put("thermalLabel", thermalLabel(pm.currentThermalStatus))
        }
      } else {
        put("available", false)
      }
    }
  }

  private fun collectNetwork(): JsonObject {
    val cm = context.getSystemService(ConnectivityManager::class.java)
    val active = cm?.activeNetwork
    val caps = active?.let { cm.getNetworkCapabilities(it) }
    return buildJsonObject {
      put("connected", caps != null)
      if (caps != null) {
        putJsonArray("transports") {
          if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) add(JsonPrimitive("wifi"))
          if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) add(JsonPrimitive("cellular"))
          if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) add(JsonPrimitive("ethernet"))
          if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) add(JsonPrimitive("vpn"))
        }
        put("validated", caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))
        put("unmetered", caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
      }
    }
  }

  private fun collectStorage(): JsonObject {
    val dataStat = runCatching { StatFs(Environment.getDataDirectory().absolutePath) }.getOrNull()
    val extStat = runCatching { StatFs(Environment.getExternalStorageDirectory().absolutePath) }.getOrNull()
    return buildJsonObject {
      dataStat?.let {
        putJsonObject("internal") {
          put("totalBytes", it.totalBytes)
          put("availableBytes", it.availableBytes)
          put("freeBytes", it.freeBytes)
        }
      }
      extStat?.let {
        putJsonObject("external") {
          put("totalBytes", it.totalBytes)
          put("availableBytes", it.availableBytes)
          put("freeBytes", it.freeBytes)
        }
      }
    }
  }

  private fun collectMemory(): JsonObject {
    val am = context.getSystemService(ActivityManager::class.java)
    val info = ActivityManager.MemoryInfo()
    am?.getMemoryInfo(info)
    return buildJsonObject {
      put("totalBytes", info.totalMem)
      put("availBytes", info.availMem)
      put("thresholdBytes", info.threshold)
      put("lowMemory", info.lowMemory)
    }
  }

  @Suppress("DEPRECATION")
  private fun collectPackages(): JsonObject {
    val pm = context.packageManager
    val apps =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getInstalledApplications(PackageManager.ApplicationInfoFlags.of(0L))
      } else {
        pm.getInstalledApplications(0)
      }
    val userApps =
      apps
        .filter { (it.flags and ApplicationInfo.FLAG_SYSTEM) == 0 }
        .sortedBy { it.packageName }
    return buildJsonObject {
      put("totalInstalled", apps.size)
      put("userInstalledCount", userApps.size)
      putJsonArray("userPackages") {
        for (app in userApps.take(200)) {
          add(
            buildJsonObject {
              put("packageName", app.packageName)
              put("label", pm.getApplicationLabel(app).toString().take(80))
            },
          )
        }
      }
    }
  }

  @Suppress("DEPRECATION")
  private fun collectUsage(): JsonObject {
    val appOps = context.getSystemService(AppOpsManager::class.java)
    val mode =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        appOps?.unsafeCheckOpNoThrow(
          AppOpsManager.OPSTR_GET_USAGE_STATS,
          android.os.Process.myUid(),
          context.packageName,
        )
      } else {
        appOps?.checkOpNoThrow(
          AppOpsManager.OPSTR_GET_USAGE_STATS,
          android.os.Process.myUid(),
          context.packageName,
        )
      }
    if (mode != AppOpsManager.MODE_ALLOWED) {
      return buildJsonObject {
        put("granted", false)
      }
    }
    val usm = context.getSystemService(UsageStatsManager::class.java)
      ?: return buildJsonObject { put("granted", false) }
    val end = System.currentTimeMillis()
    val start = end - 24L * 60L * 60_000L
    val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, end).orEmpty()
    val top =
      stats
        .filter { it.totalTimeInForeground > 0L }
        .sortedByDescending { it.totalTimeInForeground }
        .take(25)
    return buildJsonObject {
      put("granted", true)
      putJsonArray("topLast24h") {
        for (entry in top) {
          add(
            buildJsonObject {
              put("packageName", entry.packageName)
              put("foregroundMs", entry.totalTimeInForeground)
              put("lastTimeUsed", entry.lastTimeUsed)
            },
          )
        }
      }
    }
  }

  private fun collectNotifications(): JsonObject {
    val enabled = BokyNotificationListenerService.isEnabled(context)
    val items = BokyNotificationListenerService.activeSummaries()
    return buildJsonObject {
      put("enabled", enabled)
      put("bound", items != null)
      if (items != null) {
        put("count", items.size)
        putJsonArray("active") {
          for (item in items) {
            add(
              buildJsonObject {
                put("packageName", item.packageName)
                put("postTime", item.postTime)
                item.category?.let { put("category", it) }
                put("ongoing", item.ongoing)
                put("redacted", item.redacted)
                item.title?.let { put("title", it) }
              },
            )
          }
        }
      }
    }
  }

  private suspend fun collectLogcat(shizukuReady: Boolean, lines: Int): JsonObject {
    if (!shizukuReady) {
      return buildJsonObject {
        put("available", false)
        put("reason", "Requires Level 3 (Shizuku)")
      }
    }
    val res = shizukuBridge.exec("logcat -d -t $lines", timeoutMs = 15_000L, maxOutputBytes = 48_000)
    return buildJsonObject {
      put("available", true)
      put("ok", res.ok)
      put("truncated", res.truncated)
      put("output", res.output)
    }
  }

  private suspend fun collectDumpsys(shizukuReady: Boolean, services: List<String>): JsonObject {
    if (!shizukuReady) {
      return buildJsonObject {
        put("available", false)
        put("reason", "Requires Level 3 (Shizuku)")
      }
    }
    val serviceEntries = linkedMapOf<String, JsonObject>()
    for (svc in services) {
      val res =
        shizukuBridge.exec(
          "dumpsys $svc",
          timeoutMs = 15_000L,
          maxOutputBytes = 24_000,
        )
      serviceEntries[svc] =
        buildJsonObject {
          put("ok", res.ok)
          put("truncated", res.truncated)
          put("output", res.output)
        }
    }
    return buildJsonObject {
      put("available", true)
      putJsonObject("services") {
        for ((svc, obj) in serviceEntries) {
          put(svc, obj)
        }
      }
    }
  }

  private suspend fun collectRoot(): JsonObject {
    val res =
      RootBridge.execRoot(
        "id; uname -a; getenforce 2>/dev/null || true",
        timeoutMs = 10_000L,
        maxOutputBytes = 16_000,
      )
    return buildJsonObject {
      put("ok", res.ok)
      put("exitCode", res.exitCode)
      put("output", res.output)
      res.errorMessage?.let { put("error", it) }
    }
  }

  private fun pluggedLabel(plugged: Int): String =
    when (plugged) {
      BatteryManager.BATTERY_PLUGGED_AC -> "ac"
      BatteryManager.BATTERY_PLUGGED_USB -> "usb"
      BatteryManager.BATTERY_PLUGGED_WIRELESS -> "wireless"
      else -> "none"
    }

  private fun batteryStatusLabel(status: Int): String =
    when (status) {
      BatteryManager.BATTERY_STATUS_CHARGING -> "charging"
      BatteryManager.BATTERY_STATUS_DISCHARGING -> "discharging"
      BatteryManager.BATTERY_STATUS_FULL -> "full"
      BatteryManager.BATTERY_STATUS_NOT_CHARGING -> "not_charging"
      else -> "unknown"
    }

  private fun thermalLabel(status: Int): String =
    when (status) {
      PowerManager.THERMAL_STATUS_NONE -> "none"
      PowerManager.THERMAL_STATUS_LIGHT -> "light"
      PowerManager.THERMAL_STATUS_MODERATE -> "moderate"
      PowerManager.THERMAL_STATUS_SEVERE -> "severe"
      PowerManager.THERMAL_STATUS_CRITICAL -> "critical"
      PowerManager.THERMAL_STATUS_EMERGENCY -> "emergency"
      PowerManager.THERMAL_STATUS_SHUTDOWN -> "shutdown"
      else -> "unknown"
    }
}
