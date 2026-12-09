package dev.bokybot.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import dev.bokybot.app.core.DownloadPolicy
import dev.bokybot.app.core.FileNames
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicInteger

/**
 * Downloads an attachment from the Hub (AA-01).
 *
 * `DownloadManager` re-sends custom headers on redirects, so this follows redirects itself,
 * asks [DownloadPolicy] for each hop, and attaches `Authorization: Bearer <token>` only after
 * the hop is verified as the Hub's own origin. The file lands in the public Downloads
 * collection (API 29+ through `MediaStore`, API 26–28 through `WRITE_EXTERNAL_STORAGE`) or,
 * without that permission, in the app's own Downloads directory.
 *
 * Nothing here logs: the request carries a session token and the URL can name a private
 * attachment.
 */
class Downloader(
  context: Context,
  private val origin: String,
  private val allowLoopbackHttp: Boolean,
  private val tokenProvider: () -> String?,
) {
  companion object {
    /** A file larger than this is refused before the first byte, or deleted mid-stream. */
    const val MAX_BYTES = 512L * 1024 * 1024

    private const val CHANNEL_ID = "downloads"
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 60_000
    private const val BUFFER_BYTES = 64 * 1024
    private const val PROGRESS_STEP = 1024L * 1024
    private const val HEADER_MAX = 8192
    private val REDIRECTS = setOf(301, 302, 303, 307, 308)
    private val MIME = Regex("^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$")

    /** The authority of the provider that opens a saved file from the notification. */
    fun providerAuthority(context: Context): String = "${context.packageName}.downloads"
  }

  private val context = context.applicationContext
  private val main = Handler(Looper.getMainLooper())

  // Its own thread: a 500 MiB download must not hold up the sign-in exchange, and the
  // activity's executor stops with the screen.
  private val io = Executors.newSingleThreadExecutor()
  private val nextId = AtomicInteger(1)

  /** Stops queued and running downloads when the screen that started them goes away. */
  fun shutdown() {
    io.shutdownNow()
  }

  /**
   * Queues the download. [publicDownloads] is `false` only when the person refused the
   * legacy storage permission; API 29+ always saves through `MediaStore` without it.
   */
  fun start(
    url: String,
    userAgent: String? = null,
    contentDisposition: String? = null,
    mimeType: String? = null,
    publicDownloads: Boolean = true,
    preferredName: String? = null,
  ) {
    if (!HubUrl.isSameOrigin(url, origin)) {
      notifyFailed(nextId.getAndIncrement())
      return
    }
    try {
      io.execute { download(url, userAgent, contentDisposition, mimeType, publicDownloads, preferredName) }
    } catch (_: RejectedExecutionException) {
      // The activity is going away; a download started into a dead executor would leak.
      notifyFailed(nextId.getAndIncrement())
    }
  }

  private fun download(
    url: String,
    userAgent: String?,
    contentDisposition: String?,
    mimeType: String?,
    publicDownloads: Boolean,
    preferredName: String?,
  ) {
    val id = nextId.getAndIncrement()
    ensureChannel()
    var sink: Sink? = null
    var connection: HttpURLConnection? = null
    try {
      val response = fetch(url, userAgent) ?: return notifyFailed(id)
      connection = response.connection
      if (connection.contentLengthLong > MAX_BYTES) return notifyFailed(id)
      val headerDisposition = connection.getHeaderField("Content-Disposition")
      val headerType = connection.contentType
      val mime = normalizeMime(headerType) ?: normalizeMime(mimeType)
      val name =
        if (!preferredName.isNullOrBlank()) {
          FileNames.sanitize(preferredName)
        } else {
          FileNames.guessFromHttp(response.url, contentDisposition ?: headerDisposition, mime ?: mimeType)
        }
      val target = openSink(name, mime, publicDownloads)
      sink = target
      notifyProgress(id, name, connection.contentLengthLong, 0)
      val total =
        connection.inputStream.use { input ->
          target.open().use { output -> copy(input, output, id, name, connection.contentLengthLong) }
        }
      target.finish()
      sink = null
      notifyDone(id, name, target, total)
    } catch (_: Exception) {
      // A refused redirect, an io error, a full disk or the size cap: delete the partial
      // file so Downloads never shows half an attachment.
      sink?.abort()
      notifyFailed(id)
    } finally {
      connection?.disconnect()
    }
  }

  /** Follows at most [DownloadPolicy.MAX_HOPS] same-origin redirects. */
  private fun fetch(startUrl: String, userAgent: String?): Response? {
    var hop = startUrl
    var hops = 0
    while (true) {
      if (!HubUrl.isSameOrigin(hop, origin)) return null
      val parsed =
        try {
          URL(hop)
        } catch (_: Exception) {
          return null
        }
      val scheme = parsed.protocol.lowercase(Locale.ROOT)
      if (scheme != "https" && !(allowLoopbackHttp && scheme == "http")) return null
      val connection =
        try {
          parsed.openConnection() as? HttpURLConnection
        } catch (_: Exception) {
          null
        } ?: return null
      connection.instanceFollowRedirects = false
      connection.connectTimeout = CONNECT_TIMEOUT_MS
      connection.readTimeout = READ_TIMEOUT_MS
      connection.setRequestProperty("Accept", "*/*")
      if (!userAgent.isNullOrBlank() && headerSafe(userAgent)) {
        connection.setRequestProperty("User-Agent", userAgent)
      }
      // Only now, with the hop checked against the Hub's origin, does the Bearer token go out.
      bearerHeaderFor(hop)?.let { connection.setRequestProperty("Authorization", it) }
      val code =
        try {
          connection.responseCode
        } catch (_: Exception) {
          connection.disconnect()
          return null
        }
      if (code in REDIRECTS) {
        val location = connection.getHeaderField("Location")
        connection.disconnect()
        hops++
        if (hops > DownloadPolicy.MAX_HOPS) return null
        hop = DownloadPolicy.nextHop(hop, location, origin, allowLoopbackHttp) ?: return null
        continue
      }
      if (code != HttpURLConnection.HTTP_OK) {
        connection.disconnect()
        return null
      }
      return Response(connection, hop)
    }
  }

  private fun copy(
    input: InputStream,
    output: OutputStream,
    id: Int,
    name: String,
    contentLength: Long,
  ): Long {
    val buffer = ByteArray(BUFFER_BYTES)
    var total = 0L
    var lastProgress = 0L
    while (true) {
      val read = input.read(buffer)
      if (read < 0) break
      total += read
      if (total > MAX_BYTES) throw IOException("the download is over the size cap")
      output.write(buffer, 0, read)
      if (total - lastProgress >= PROGRESS_STEP) {
        lastProgress = total
        notifyProgress(id, name, contentLength, total)
      }
    }
    return total
  }

  /** The public Downloads collection on API 29+, the legacy directory or the app's own. */
  private fun openSink(name: String, mime: String?, publicDownloads: Boolean): Sink {
    if (publicDownloads && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      try {
        return MediaStoreSink(context, name, mime)
      } catch (_: Exception) {
        // A refused MediaStore row (a missing volume, a locked provider) falls back to the
        // app's own directory rather than losing the attachment.
      }
    }
    val dir =
      (if (publicDownloads && Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        publicDownloadsDirectory()
      } else {
        null
      }) ?: appDownloadsDirectory() ?: throw IOException("no downloads directory")
    val file = uniqueFile(dir, name)
    return FileSink(context, file, mime)
  }

  @Suppress("DEPRECATION")
  private fun publicDownloadsDirectory(): File? {
    if (Environment.getExternalStorageState() != Environment.MEDIA_MOUNTED) return null
    val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
    if (dir.isDirectory || dir.mkdirs()) return dir
    return null
  }

  private fun appDownloadsDirectory(): File? {
    val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: return null
    if (dir.isDirectory || dir.mkdirs()) return dir
    return null
  }

  /** `report.pdf` → `report (1).pdf`; the suffix keeps an older download intact. */
  private fun uniqueFile(dir: File, name: String): File {
    val first = File(dir, name)
    if (!first.exists()) return first
    val dot = name.lastIndexOf('.')
    val stem = if (dot > 0) name.substring(0, dot) else name
    val extension = if (dot > 0) name.substring(dot) else ""
    for (index in 1..999) {
      val candidate = File(dir, "$stem ($index)$extension")
      if (!candidate.exists()) return candidate
    }
    return File(dir, "$stem-${System.nanoTime()}$extension")
  }

  private fun normalizeMime(raw: String?): String? {
    if (raw == null) return null
    val value = raw.substringBefore(';').trim().lowercase(Locale.ROOT)
    return value.takeIf { it.length <= 127 && MIME.matches(it) }
  }

  private fun headerSafe(value: String): Boolean =
    value.isNotEmpty() && value.length <= HEADER_MAX && value.none { it == '\r' || it == '\n' }

  private fun bearerHeaderFor(url: String): String? {
    if (!HubUrl.isSameOrigin(url, origin)) return null
    return Login.bearerHeader(tokenProvider())?.takeIf { headerSafe(it) }
  }

  private fun ensureChannel() {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val channel =
      NotificationChannel(
        CHANNEL_ID,
        context.getString(R.string.download_channel),
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = context.getString(R.string.download_channel_description)
        setShowBadge(false)
        enableVibration(false)
        setSound(null, null)
      }
    manager.createNotificationChannel(channel)
  }

  private fun notifyProgress(id: Int, name: String, total: Long, done: Long) {
    val builder =
      NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_download)
        .setContentTitle(context.getString(R.string.download_started, name))
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setCategory(NotificationCompat.CATEGORY_PROGRESS)
        .setPriority(NotificationCompat.PRIORITY_LOW)
    if (total > 0) {
      val percent = ((done * 100) / total).toInt().coerceIn(0, 100)
      builder.setProgress(100, percent, false)
    } else {
      builder.setProgress(0, 0, true)
    }
    post(id, builder.build())
  }

  private fun notifyDone(id: Int, name: String, sink: Sink, bytes: Long) {
    val view =
      Intent(Intent.ACTION_VIEW)
        .setDataAndType(sink.uri, sink.mime ?: "application/octet-stream")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    val open =
      PendingIntent.getActivity(
        context,
        id,
        view,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    val builder =
      NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_download)
        .setContentTitle(context.getString(R.string.download_complete, name))
        .setContentIntent(open)
        .setAutoCancel(true)
        .setCategory(NotificationCompat.CATEGORY_STATUS)
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .setContentText(formatBytes(bytes))
    post(id, builder.build())
  }

  private fun notifyFailed(id: Int) {
    main.post {
      ensureChannel()
      val notification =
        NotificationCompat.Builder(context, CHANNEL_ID)
          .setSmallIcon(R.drawable.ic_download)
          .setContentTitle(context.getString(R.string.download_failed))
          .setAutoCancel(true)
          .setCategory(NotificationCompat.CATEGORY_ERROR)
          .setPriority(NotificationCompat.PRIORITY_LOW)
          .build()
      post(id, notification)
    }
  }

  private fun post(id: Int, notification: Notification) {
    if (io.isShutdown) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
        PackageManager.PERMISSION_GRANTED
    ) {
      // The download still runs; only its notification is invisible.
      return
    }
    try {
      NotificationManagerCompat.from(context).notify(id, notification)
    } catch (_: SecurityException) {
      // Revoked between the check and the post; a saved file is not an error.
    }
  }

  private fun formatBytes(bytes: Long): String {
    val units = arrayOf("B", "KB", "MB", "GB")
    var value = bytes.toDouble()
    var unit = 0
    while (value >= 1024 && unit < units.lastIndex) {
      value /= 1024
      unit++
    }
    return if (unit == 0) "$bytes ${units[0]}" else String.format(Locale.ROOT, "%.1f %s", value, units[unit])
  }

  private data class Response(val connection: HttpURLConnection, val url: String)

  private interface Sink {
    val uri: Uri
    val mime: String?

    fun open(): OutputStream

    fun finish()

    fun abort()
  }

  @RequiresApi(Build.VERSION_CODES.Q)
  private class MediaStoreSink(
    context: Context,
    name: String,
    override val mime: String?,
  ) : Sink {
    private val resolver = context.contentResolver
    override val uri: Uri

    init {
      val values =
        ContentValues().apply {
          put(MediaStore.MediaColumns.DISPLAY_NAME, name)
          put(MediaStore.MediaColumns.MIME_TYPE, mime ?: "application/octet-stream")
          put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
      uri =
        resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
          ?: throw IOException("MediaStore refused the download")
    }

    override fun open(): OutputStream =
      resolver.openOutputStream(uri) ?: throw IOException("the download cannot be written")

    override fun finish() {
      val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
      resolver.update(uri, values, null, null)
    }

    override fun abort() {
      try {
        resolver.delete(uri, null, null)
      } catch (_: Exception) {
        // The row is either gone or pending; it must never become visible with no bytes.
      }
    }
  }

  private class FileSink(
    context: Context,
    private val file: File,
    override val mime: String?,
  ) : Sink {
    private val part = File(file.parentFile, ".${file.name}.${System.nanoTime()}.part")
    override val uri: Uri =
      FileProvider.getUriForFile(context, providerAuthority(context), file)

    override fun open(): OutputStream = FileOutputStream(part)

    override fun finish() {
      if (!part.renameTo(file)) {
        part.delete()
        throw IOException("the download cannot be renamed")
      }
    }

    override fun abort() {
      part.delete()
    }
  }
}
