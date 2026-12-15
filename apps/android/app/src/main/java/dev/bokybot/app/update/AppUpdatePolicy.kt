package dev.bokybot.app.update

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.JsonDepth
import dev.bokybot.app.protocol.RpcFrameCodec
import java.io.InputStream
import java.security.MessageDigest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Pure JVM-testable release verification and update throttling rules.
 */
object AppUpdatePolicy {
  const val AUTO_CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L
  const val MAX_APK_BYTES = 256L * 1024L * 1024L
  const val MAX_METADATA_JSON_CHARS = 65_536

  private val SHA256_RE = Regex("^[0-9a-f]{64}$")
  private val SAFE_VERSION_RE = Regex("^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$")
  private val SAFE_DOWNLOAD_PATH_RE = Regex("^/install/android/[A-Za-z0-9._-]+\\.apk$")

  fun resolveDownloadUrl(
    hubOrigin: String,
    downloadPath: String,
    allowLoopbackHttp: Boolean = false,
  ): String? {
    val normalizedOrigin =
      (HubUrl.parseHubOrigin(hubOrigin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
        ?: return null
    val path = downloadPath.trim()
    if (!path.startsWith("/install/android/") || !path.endsWith(".apk")) return null
    if (".." in path || "?" in path || "#" in path || "\\" in path || path.any { it.isWhitespace() }) {
      return null
    }
    if (!SAFE_DOWNLOAD_PATH_RE.matches(path)) return null
    val full = "$normalizedOrigin$path"
    return full.takeIf { HubUrl.isSameOrigin(it, normalizedOrigin) }
  }

  fun parseReleaseJson(
    rawJson: String,
    hubOrigin: String,
    allowLoopbackHttp: Boolean = false,
  ): RemoteApkRelease? {
    if (rawJson.length > MAX_METADATA_JSON_CHARS) return null
    if (!JsonDepth.within(rawJson)) return null
    val normalizedOrigin =
      (HubUrl.parseHubOrigin(hubOrigin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
        ?: return null

    val obj =
      runCatching { RpcFrameCodec.JsonFormat.parseToJsonElement(rawJson) as? JsonObject }
        .getOrNull() ?: return null

    val available = (obj["available"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull == true
    if (!available) return null

    val versionCode =
      (obj["versionCode"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: return null
    if (versionCode <= 0) return null

    val versionName =
      (obj["versionName"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()
        ?: return null
    if (!SAFE_VERSION_RE.matches(versionName)) return null

    val sha256 =
      (obj["sha256"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    if (!SHA256_RE.matches(sha256)) return null

    val sizeBytes =
      (obj["sizeBytes"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: return null
    if (sizeBytes !in 1L..MAX_APK_BYTES) return null

    val downloadPath =
      (obj["downloadPath"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val downloadUrl = resolveDownloadUrl(normalizedOrigin, downloadPath, allowLoopbackHttp) ?: return null

    return RemoteApkRelease(
      versionName = versionName,
      versionCode = versionCode,
      sha256 = sha256,
      sizeBytes = sizeBytes,
      downloadUrl = downloadUrl,
      hubOrigin = normalizedOrigin,
    )
  }

  fun isUpdateAvailable(currentVersionCode: Int, release: RemoteApkRelease): Boolean =
    release.versionCode > currentVersionCode

  fun shouldAutoCheck(
    nowMs: Long,
    lastCheckedMs: Long,
    minIntervalMs: Long = AUTO_CHECK_INTERVAL_MS,
  ): Boolean = lastCheckedMs <= 0L || (nowMs - lastCheckedMs) >= minIntervalMs

  /**
   * Computes lowercase SHA-256 digest and byte count while enforcing [maxBytes].
   * Returns `null` if the stream exceeds [maxBytes].
   */
  fun sha256Hex(
    stream: InputStream,
    maxBytes: Long = MAX_APK_BYTES,
    onProgress: (Long) -> Unit = {},
  ): Pair<String, Long>? {
    val digest = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(16 * 1024)
    var total = 0L
    while (true) {
      val read = stream.read(buf)
      if (read < 0) break
      if (read == 0) continue
      total += read
      if (total > maxBytes) return null
      digest.update(buf, 0, read)
      onProgress(total)
    }
    val hex = digest.digest().joinToString("") { "%02x".format(it) }
    return hex to total
  }
}
