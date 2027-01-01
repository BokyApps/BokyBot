package dev.bokybot.app.update

data class RemoteApkRelease(
  val versionName: String,
  val versionCode: Int,
  val sha256: String,
  val sizeBytes: Long,
  val downloadUrl: String,
  val hubOrigin: String,
)

sealed interface AppUpdateState {
  data object Idle : AppUpdateState

  data object Checking : AppUpdateState

  data class UpToDate(val checkedAtMs: Long) : AppUpdateState

  data class Available(
    val release: RemoteApkRelease,
    val isOptionalMaintenance: Boolean = false,
  ) : AppUpdateState

  data class Downloading(
    val release: RemoteApkRelease,
    val bytesDownloaded: Long,
    val totalBytes: Long,
  ) : AppUpdateState

  data class ReadyToInstall(
    val release: RemoteApkRelease,
    val apkPath: String,
    val isOptionalMaintenance: Boolean = false,
  ) : AppUpdateState

  data class PermissionRequired(
    val release: RemoteApkRelease,
    val apkPath: String,
  ) : AppUpdateState

  data class Error(
    val message: String,
    val release: RemoteApkRelease? = null,
  ) : AppUpdateState
}
