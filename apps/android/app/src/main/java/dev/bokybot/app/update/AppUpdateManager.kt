package dev.bokybot.app.update

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import dev.bokybot.app.MainActivity
import dev.bokybot.app.R
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.KeyValue
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * Checks the active Hub's `/install/android.json` for newer BokyBot Android releases, verifies
 * cryptographic SHA-256 and package archive identity, optionally pre-downloads on unmetered
 * Wi-Fi, and launches the Android package installer via `FileProvider`.
 *
 * Uses unauthenticated HTTP with redirects disabled so session tokens are never attached to
 * APK download requests.
 */
class AppUpdateManager(
  context: Context,
  private val prefs: KeyValue,
  baseHttpClient: OkHttpClient,
  private val currentVersionCode: Int,
  private val currentVersionName: String = "",
  private val allowLoopbackHttp: Boolean,
  private val notificationsEnabledProvider: () -> Boolean = { true },
) {
  companion object {
    const val CHANNEL_UPDATES = "bokybot_app_updates"
    const val NOTIFICATION_ID = 41003

    private const val PREF_AUTO_WIFI = "app_update.auto_download_wifi"
    private const val PREF_LAST_CHECKED_MS = "app_update.last_checked_ms"
    private const val PREF_DISMISSED_CODE = "app_update.dismissed_version_code"
    private const val PREF_NOTIFIED_CODE = "app_update.notified_version_code"
    private val APK_FILENAME_RE = Regex("^bokybot-update-(\\d+)\\.apk$")
  }

  private val appContext = context.applicationContext
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val operationMutex = Mutex()
  private val updatesDir = File(appContext.cacheDir, "updates")

  // Strict unauthenticated client: no Bearer headers, no redirects.
  private val httpClient: OkHttpClient =
    baseHttpClient.newBuilder()
      .followRedirects(false)
      .followSslRedirects(false)
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(60, TimeUnit.SECONDS)
      .build()

  private val _state = MutableStateFlow<AppUpdateState>(AppUpdateState.Idle)
  val state: StateFlow<AppUpdateState> = _state.asStateFlow()

  private val _autoDownloadOnWifi = MutableStateFlow(readAutoDownloadOnWifi())
  val autoDownloadOnWifi: StateFlow<Boolean> = _autoDownloadOnWifi.asStateFlow()

  private val _dismissedVersionCode = MutableStateFlow(readDismissedVersionCode())
  val dismissedVersionCode: StateFlow<Int> = _dismissedVersionCode.asStateFlow()

  @Volatile
  private var activeHub: Hub? = null

  @Volatile
  private var pendingInstall: Pair<RemoteApkRelease, String>? = null

  private var activeJob: Job? = null

  init {
    scope.launch { cleanupStaleApks() }
  }

  fun onActiveHubChanged(hub: Hub?) {
    val changed = activeHub?.id != hub?.id || activeHub?.origin != hub?.origin
    activeHub = hub
    if (changed) {
      pendingInstall = null
      _state.value = AppUpdateState.Idle
    }
  }

  fun setAutoDownloadOnWifi(enabled: Boolean) {
    prefs.put(PREF_AUTO_WIFI, enabled.toString())
    _autoDownloadOnWifi.value = enabled
  }

  fun dismissBanner(versionCode: Int) {
    prefs.put(PREF_DISMISSED_CODE, versionCode.toString())
    _dismissedVersionCode.value = versionCode
  }

  fun checkIfDue(hub: Hub, fromBackground: Boolean = false) {
    val now = System.currentTimeMillis()
    val last = prefs.get(PREF_LAST_CHECKED_MS)?.toLongOrNull() ?: 0L
    if (!AppUpdatePolicy.shouldAutoCheck(now, last)) return
    checkForUpdates(hub, manual = false, fromBackground = fromBackground)
  }

  fun checkForUpdates(
    hub: Hub,
    manual: Boolean,
    fromBackground: Boolean = false,
  ) {
    activeHub = hub
    if (!manual) {
      val now = System.currentTimeMillis()
      val last = prefs.get(PREF_LAST_CHECKED_MS)?.toLongOrNull() ?: 0L
      if (!AppUpdatePolicy.shouldAutoCheck(now, last)) return
    }
    if (!manual && (_state.value is AppUpdateState.Downloading || _state.value is AppUpdateState.Checking)) {
      return
    }
    activeJob?.takeIf { manual && _state.value !is AppUpdateState.Downloading }?.cancel()
    activeJob =
      scope.launch {
        operationMutex.withLock {
          performCheck(hub, manual = manual, fromBackground = fromBackground)
        }
      }
  }

  suspend fun checkIfDueSyncFromBackground(hub: Hub) {
    activeHub = hub
    val now = System.currentTimeMillis()
    val last = prefs.get(PREF_LAST_CHECKED_MS)?.toLongOrNull() ?: 0L
    if (!AppUpdatePolicy.shouldAutoCheck(now, last)) return
    operationMutex.withLock {
      performCheck(hub, manual = false, fromBackground = true)
    }
  }

  fun downloadAndInstall(activity: Activity, release: RemoteApkRelease) {
    activeJob =
      scope.launch {
        operationMutex.withLock {
          val existing = verifiedCachedApk(release)
          if (existing != null) {
            _state.value =
              AppUpdateState.ReadyToInstall(
                release,
                existing.absolutePath,
                isOptionalMaintenance = isOptionalMaintenance(release),
              )
            launchInstallerOnMain(activity, release, existing)
            return@withLock
          }
          val downloaded = downloadAndVerify(release)
          if (downloaded != null) {
            launchInstallerOnMain(activity, release, downloaded)
          }
        }
      }
  }

  fun installReadyApk(activity: Activity, release: RemoteApkRelease, apkPath: String) {
    val file = File(apkPath)
    if (!file.isFile || !isSameVerifiedFile(file, release)) {
      downloadAndInstall(activity, release)
      return
    }
    launchInstaller(activity, release, file)
  }

  fun onActivityResumed(activity: Activity) {
    val pending = pendingInstall ?: return
    val (release, apkPath) = pending
    val file = File(apkPath)
    if (!file.isFile || !isSameVerifiedFile(file, release)) {
      pendingInstall = null
      _state.value =
        AppUpdateState.Available(
          release,
          isOptionalMaintenance = isOptionalMaintenance(release),
        )
      return
    }
    if (activity.packageManager.canRequestPackageInstalls()) {
      pendingInstall = null
      launchInstaller(activity, release, file)
    }
  }

  private fun performCheck(
    hub: Hub,
    manual: Boolean,
    fromBackground: Boolean,
  ) {
    if (manual) {
      _state.value = AppUpdateState.Checking
    }
    val metadataUrl = "${hub.origin}/install/android.json"
    val request =
      Request.Builder()
        .url(metadataUrl)
        .header("Cache-Control", "no-cache")
        .build()

    val rawJson =
      try {
        httpClient.newCall(request).execute().use { resp ->
          if (!resp.isSuccessful) {
            if (manual) {
              _state.value = AppUpdateState.Error("Update check failed (HTTP ${resp.code})")
            }
            return
          }
          resp.body?.string()
        }
      } catch (e: IOException) {
        if (manual) {
          _state.value = AppUpdateState.Error("Could not reach Hub to check for updates")
        }
        return
      } catch (_: Exception) {
        if (manual) {
          _state.value = AppUpdateState.Error("Update check failed")
        }
        return
      }

    if (rawJson.isNullOrBlank()) {
      if (manual) {
        _state.value = AppUpdateState.Error("Empty response from Hub update endpoint")
      }
      return
    }

    val now = System.currentTimeMillis()
    prefs.put(PREF_LAST_CHECKED_MS, now.toString())

    val release = AppUpdatePolicy.parseReleaseJson(rawJson, hub.origin, allowLoopbackHttp)
    if (release == null) {
      if (manual) {
        _state.value = AppUpdateState.UpToDate(now)
      }
      return
    }

    if (!AppUpdatePolicy.isUpdateAvailable(currentVersionCode, release)) {
      _state.value = if (manual) AppUpdateState.UpToDate(now) else AppUpdateState.Idle
      return
    }

    val optionalMaintenance = isOptionalMaintenance(release)
    // Suppress passive reminders, notifications, and background pre-downloads for
    // `a`-level maintenance updates; manual "Check for updates" still reveals and installs them.
    if (!manual && optionalMaintenance) {
      return
    }

    val cached = verifiedCachedApk(release)
    if (cached != null) {
      _state.value =
        AppUpdateState.ReadyToInstall(
          release,
          cached.absolutePath,
          isOptionalMaintenance = optionalMaintenance,
        )
      if (fromBackground && !optionalMaintenance) maybePostUpdateNotification(hub, release)
      return
    }

    _state.value = AppUpdateState.Available(release, isOptionalMaintenance = optionalMaintenance)

    if (fromBackground && !optionalMaintenance) {
      maybePostUpdateNotification(hub, release)
    }

    if (!optionalMaintenance && _autoDownloadOnWifi.value && isUnmeteredNetwork()) {
      downloadAndVerify(release)
    }
  }

  private fun downloadAndVerify(release: RemoteApkRelease): File? {
    val origin = activeHub?.origin ?: release.hubOrigin
    if (!HubUrl.isSameOrigin(release.downloadUrl, origin)) {
      _state.value = AppUpdateState.Error("Blocked off-origin update URL", release)
      return null
    }
    updatesDir.mkdirs()
    val finalFile = File(updatesDir, "bokybot-update-${release.versionCode}.apk")
    val partFile = File(updatesDir, "bokybot-update-${release.versionCode}.apk.part")
    runCatching { partFile.delete() }

    _state.value = AppUpdateState.Downloading(release, 0L, release.sizeBytes)

    val request =
      Request.Builder()
        .url(release.downloadUrl)
        .header("Cache-Control", "no-cache")
        .build()

    try {
      httpClient.newCall(request).execute().use { resp ->
        if (!resp.isSuccessful) {
          _state.value = AppUpdateState.Error("Download failed (HTTP ${resp.code})", release)
          return null
        }
        val body = resp.body ?: run {
          _state.value = AppUpdateState.Error("Empty APK download response", release)
          return null
        }
        val contentLength = body.contentLength()
        if (contentLength > AppUpdatePolicy.MAX_APK_BYTES ||
          (contentLength > 0L && contentLength != release.sizeBytes)
        ) {
          _state.value = AppUpdateState.Error("Downloaded update size does not match metadata", release)
          return null
        }

        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(32 * 1024)
        var total = 0L
        var lastEmit = 0L

        body.byteStream().use { input ->
          FileOutputStream(partFile).use { out ->
            while (true) {
              val read = input.read(buf)
              if (read < 0) break
              if (read == 0) continue
              total += read
              if (total > AppUpdatePolicy.MAX_APK_BYTES || total > release.sizeBytes) {
                throw SecurityException("APK exceeded advertised byte size")
              }
              out.write(buf, 0, read)
              digest.update(buf, 0, read)
              if (total - lastEmit >= 256 * 1024L || total == release.sizeBytes) {
                lastEmit = total
                _state.value = AppUpdateState.Downloading(release, total, release.sizeBytes)
              }
            }
            out.fd.sync()
          }
        }

        if (total != release.sizeBytes) {
          partFile.delete()
          _state.value = AppUpdateState.Error("Downloaded update was truncated", release)
          return null
        }

        val sha = digest.digest().joinToString("") { "%02x".format(it) }
        if (sha != release.sha256) {
          partFile.delete()
          _state.value = AppUpdateState.Error("Downloaded update failed SHA-256 integrity check", release)
          return null
        }
      }

      if (!verifyApkArchive(partFile, release.versionCode)) {
        partFile.delete()
        _state.value = AppUpdateState.Error("Downloaded file is not a valid newer BokyBot APK", release)
        return null
      }

      runCatching {
        Files.move(
          partFile.toPath(),
          finalFile.toPath(),
          StandardCopyOption.REPLACE_EXISTING,
          StandardCopyOption.ATOMIC_MOVE,
        )
      }.getOrElse {
        if (!partFile.renameTo(finalFile)) {
          partFile.delete()
          _state.value = AppUpdateState.Error("Could not stage verified APK for install", release)
          return null
        }
      }

      cleanupOtherCachedApks(keepVersionCode = release.versionCode)
      _state.value =
        AppUpdateState.ReadyToInstall(
          release,
          finalFile.absolutePath,
          isOptionalMaintenance = isOptionalMaintenance(release),
        )
      return finalFile
    } catch (_: Exception) {
      runCatching { partFile.delete() }
      _state.value = AppUpdateState.Error("Failed to download update", release)
      return null
    }
  }

  private fun launchInstallerOnMain(
    activity: Activity,
    release: RemoteApkRelease,
    apkFile: File,
  ) {
    activity.runOnUiThread {
      if (!activity.isFinishing && !activity.isDestroyed) {
        launchInstaller(activity, release, apkFile)
      }
    }
  }

  fun launchInstaller(
    activity: Activity,
    release: RemoteApkRelease,
    apkFile: File,
  ) {
    if (!apkFile.isFile || !isSameVerifiedFile(apkFile, release)) {
      _state.value =
        AppUpdateState.Available(
          release,
          isOptionalMaintenance = isOptionalMaintenance(release),
        )
      return
    }
    if (!activity.packageManager.canRequestPackageInstalls()) {
      pendingInstall = release to apkFile.absolutePath
      _state.value = AppUpdateState.PermissionRequired(release, apkFile.absolutePath)
      val settingsIntent =
        Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${activity.packageName}"),
        )
      runCatching { activity.startActivity(settingsIntent) }
      return
    }

    pendingInstall = null
    _state.value =
      AppUpdateState.ReadyToInstall(
        release,
        apkFile.absolutePath,
        isOptionalMaintenance = isOptionalMaintenance(release),
      )
    val uri =
      FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.downloads",
        apkFile,
      )
    val installIntent =
      Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
    runCatching {
      activity.startActivity(installIntent)
    }.onFailure {
      _state.value = AppUpdateState.Error("Android could not open the package installer", release)
    }
  }

  private fun verifyApkArchive(file: File, expectedMinVersionCode: Int): Boolean {
    val pm = appContext.packageManager
    val info =
      runCatching { pm.getPackageArchiveInfo(file.absolutePath, 0) }.getOrNull() ?: return false
    if (info.packageName != appContext.packageName) return false
    val archiveVersionCode = PackageInfoCompat.getLongVersionCode(info)
    return archiveVersionCode >= expectedMinVersionCode.toLong() &&
      archiveVersionCode > currentVersionCode.toLong()
  }

  private fun verifiedCachedApk(release: RemoteApkRelease): File? {
    val candidate = File(updatesDir, "bokybot-update-${release.versionCode}.apk")
    if (!candidate.isFile) return null
    if (!isSameVerifiedFile(candidate, release)) {
      runCatching { candidate.delete() }
      return null
    }
    if (!verifyApkArchive(candidate, release.versionCode)) {
      runCatching { candidate.delete() }
      return null
    }
    return candidate
  }

  private fun isSameVerifiedFile(file: File, release: RemoteApkRelease): Boolean {
    if (file.length() != release.sizeBytes) return false
    val actual =
      runCatching {
        FileInputStream(file).use { AppUpdatePolicy.sha256Hex(it, release.sizeBytes) }
      }.getOrNull() ?: return false
    return actual.second == release.sizeBytes && actual.first == release.sha256
  }

  private fun cleanupStaleApks() {
    val files = updatesDir.listFiles() ?: return
    for (file in files) {
      if (file.name.endsWith(".part")) {
        runCatching { file.delete() }
        continue
      }
      val match = APK_FILENAME_RE.matchEntire(file.name)
      val code = match?.groupValues?.getOrNull(1)?.toIntOrNull()
      if (code == null || code <= currentVersionCode) {
        runCatching { file.delete() }
      }
    }
  }

  private fun cleanupOtherCachedApks(keepVersionCode: Int) {
    val files = updatesDir.listFiles() ?: return
    for (file in files) {
      val code = APK_FILENAME_RE.matchEntire(file.name)?.groupValues?.getOrNull(1)?.toIntOrNull()
      if (code != keepVersionCode) {
        runCatching { file.delete() }
      }
    }
  }

  private fun isUnmeteredNetwork(): Boolean {
    val cm = appContext.getSystemService(ConnectivityManager::class.java) ?: return false
    val network = cm.activeNetwork ?: return false
    val caps = cm.getNetworkCapabilities(network) ?: return false
    return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
      caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
  }

  private fun maybePostUpdateNotification(hub: Hub, release: RemoteApkRelease) {
    if (!notificationsEnabledProvider()) return
    val compat = NotificationManagerCompat.from(appContext)
    if (!compat.areNotificationsEnabled()) return
    val lastNotified = prefs.get(PREF_NOTIFIED_CODE)?.toIntOrNull() ?: 0
    if (release.versionCode <= lastNotified) return

    if (
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(appContext, Manifest.permission.POST_NOTIFICATIONS) !=
        PackageManager.PERMISSION_GRANTED
    ) {
      return
    }

    ensureUpdateChannel()
    val openIntent =
      Intent(appContext, MainActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        putExtra(MainActivity.EXTRA_HUB_ID, hub.id)
        putExtra(MainActivity.EXTRA_OPEN_SETTINGS, true)
      }
    val openPending =
      PendingIntent.getActivity(
        appContext,
        NOTIFICATION_ID,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    val notification =
      NotificationCompat.Builder(appContext, CHANNEL_UPDATES)
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle("BokyBot v${release.versionName} available")
        .setContentText("Tap to open Settings and install the latest build from ${hub.name}")
        .setAutoCancel(true)
        .setCategory(NotificationCompat.CATEGORY_RECOMMENDATION)
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .setContentIntent(openPending)
        .build()

    try {
      compat.notify("boky_app_update", NOTIFICATION_ID, notification)
      prefs.put(PREF_NOTIFIED_CODE, release.versionCode.toString())
    } catch (_: SecurityException) {
    }
  }

  private fun ensureUpdateChannel() {
    val nm = appContext.getSystemService(NotificationManager::class.java) ?: return
    if (nm.getNotificationChannel(CHANNEL_UPDATES) != null) return
    nm.createNotificationChannel(
      NotificationChannel(
        CHANNEL_UPDATES,
        appContext.getString(R.string.update_channel_name),
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = appContext.getString(R.string.update_channel_description)
      },
    )
  }

  private fun isOptionalMaintenance(release: RemoteApkRelease): Boolean =
    AppUpdatePolicy.isAOnlyUpdate(currentVersionName, release.versionName)

  private fun readAutoDownloadOnWifi(): Boolean = prefs.get(PREF_AUTO_WIFI) != "false"

  private fun readDismissedVersionCode(): Int = prefs.get(PREF_DISMISSED_CODE)?.toIntOrNull() ?: 0
}
