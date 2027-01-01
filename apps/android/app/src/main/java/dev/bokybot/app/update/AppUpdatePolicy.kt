package dev.bokybot.app.update

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.JsonDepth
import dev.bokybot.app.protocol.RpcFrameCodec
import java.io.InputStream
import java.math.BigInteger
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
  enum class VersionBumpLevel {
    NONE,
    A,
    Z,
    Y,
    X,
  }

  private data class ParsedVersion(
    val x: BigInteger,
    val y: BigInteger,
    val z: BigInteger,
    val a: BigInteger,
    val pre: List<String>,
  )

  const val AUTO_CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L
  const val MAX_APK_BYTES = 256L * 1024L * 1024L
  const val MAX_METADATA_JSON_CHARS = 65_536

  private val SHA256_RE = Regex("^[0-9a-f]{64}$")
  private val SAFE_VERSION_RE = Regex("^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$")
  private val SAFE_DOWNLOAD_PATH_RE = Regex("^/install/android/[A-Za-z0-9._-]+\\.apk$")
  private val RELEASE_VERSION_PARTS_RE =
    Regex("^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:\\.(\\d+))?(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?$")
  private val DIGITS_RE = Regex("^\\d+$")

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

  private fun parseReleaseVersion(raw: String?): ParsedVersion? {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    val match = RELEASE_VERSION_PARTS_RE.matchEntire(trimmed) ?: return null
    val pre = match.groupValues[5].takeIf { it.isNotEmpty() }?.split(".") ?: emptyList()
    return ParsedVersion(
      x = BigInteger(match.groupValues[1]),
      y = BigInteger(match.groupValues[2]),
      z = BigInteger(match.groupValues[3]),
      a = BigInteger(match.groupValues[4].ifEmpty { "0" }),
      pre = pre,
    )
  }

  private fun compareParsed(a: ParsedVersion, b: ParsedVersion): Int {
    val corePairs = listOf(a.x to b.x, a.y to b.y, a.z to b.z, a.a to b.a)
    for ((left, right) in corePairs) {
      val diff = left.compareTo(right)
      if (diff != 0) return diff
    }
    if (a.pre.isEmpty() && b.pre.isEmpty()) return 0
    if (a.pre.isEmpty()) return 1
    if (b.pre.isEmpty()) return -1
    val len = maxOf(a.pre.size, b.pre.size)
    for (i in 0 until len) {
      val x = a.pre.getOrNull(i) ?: return -1
      val y = b.pre.getOrNull(i) ?: return 1
      val xNum = DIGITS_RE.matches(x)
      val yNum = DIGITS_RE.matches(y)
      val diff =
        when {
          xNum && yNum -> BigInteger(x).compareTo(BigInteger(y))
          xNum != yNum -> if (xNum) -1 else 1
          else -> x.compareTo(y)
        }
      if (diff != 0) return diff
    }
    return 0
  }

  fun classifyVersionBump(
    currentVersionName: String?,
    latestVersionName: String?,
  ): VersionBumpLevel? {
    val current = parseReleaseVersion(currentVersionName) ?: return null
    val latest = parseReleaseVersion(latestVersionName) ?: return null
    if (compareParsed(latest, current) <= 0) return VersionBumpLevel.NONE
    if (latest.x != current.x) return VersionBumpLevel.X
    if (latest.y != current.y) return VersionBumpLevel.Y
    if (latest.z != current.z) return VersionBumpLevel.Z
    if (latest.a > current.a) return VersionBumpLevel.A
    return if (latest.a > BigInteger.ZERO) VersionBumpLevel.A else VersionBumpLevel.Z
  }

  fun isAOnlyUpdate(currentVersionName: String?, latestVersionName: String?): Boolean =
    classifyVersionBump(currentVersionName, latestVersionName) == VersionBumpLevel.A

  fun shouldNotifyInApp(
    currentVersionName: String?,
    currentVersionCode: Int,
    release: RemoteApkRelease,
  ): Boolean =
    isUpdateAvailable(currentVersionCode, release) &&
      !isAOnlyUpdate(currentVersionName, release.versionName)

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
