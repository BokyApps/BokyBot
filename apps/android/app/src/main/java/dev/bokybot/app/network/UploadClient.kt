package dev.bokybot.app.network

import dev.bokybot.app.core.FileNames
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import dev.bokybot.app.protocol.Attachment
import dev.bokybot.app.protocol.RpcFrameCodec
import java.io.IOException
import java.io.InputStream
import java.net.URLEncoder
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink

sealed interface UploadResult {
  data class Success(val attachment: Attachment) : UploadResult

  data object SignedOut : UploadResult

  data object TooLarge : UploadResult

  data object Invalid : UploadResult

  data object Cancelled : UploadResult

  data class Network(val message: String) : UploadResult
}

/**
 * Streams raw file uploads to `POST /api/uploads?name=<filename>` with `Authorization: Bearer <token>`.
 * No multipart wrapper (Hub sniffs raw bytes and reads `?name=`).
 */
class UploadClient(
  baseClient: OkHttpClient,
  private val allowLoopbackHttp: Boolean = false,
) {
  companion object {
    const val MAX_IMAGE_BYTES = 5L * 1024 * 1024
    const val MAX_FILE_BYTES = 25L * 1024 * 1024
    private const val CHUNK_BYTES = 16 * 1024
    private const val MAX_RESPONSE_BYTES = 64 * 1024
  }

  private val client =
    baseClient.newBuilder()
      .followRedirects(false)
      .followSslRedirects(false)
      .build()

  suspend fun upload(
    origin: String,
    token: String?,
    fileName: String,
    mimeType: String?,
    knownSizeBytes: Long?,
    openStream: () -> InputStream?,
    onCallCreated: (Call) -> Unit = {},
    onProgress: (bytesSent: Long, totalBytes: Long?) -> Unit = { _, _ -> },
  ): UploadResult =
    withContext(Dispatchers.IO) {
      val parsed = HubUrl.parseHubOrigin(origin, allowLoopbackHttp)
      val base = (parsed as? HubUrl.Result.Valid)?.origin ?: return@withContext UploadResult.Invalid
      val auth = Login.bearerHeader(token) ?: return@withContext UploadResult.SignedOut
      val isImage = mimeType?.lowercase()?.startsWith("image/") == true
      val cap = if (isImage) MAX_IMAGE_BYTES else MAX_FILE_BYTES
      if (knownSizeBytes != null && knownSizeBytes > cap) {
        return@withContext UploadResult.TooLarge
      }
      if (knownSizeBytes != null && knownSizeBytes == 0L) {
        return@withContext UploadResult.Invalid
      }

      val cleanName = FileNames.sanitize(fileName)
      val encodedName = URLEncoder.encode(cleanName, "UTF-8")
      val url = "$base/api/uploads?name=$encodedName"

      var tooLarge = false
      var emptyBody = false
      var callRef: Call? = null

      val body =
        object : RequestBody() {
          override fun contentType(): MediaType? =
            (mimeType ?: "application/octet-stream").toMediaTypeOrNull()

          override fun contentLength(): Long =
            knownSizeBytes?.takeIf { it > 0L } ?: -1L

          override fun isOneShot(): Boolean = true

          override fun writeTo(sink: BufferedSink) {
            val stream = openStream() ?: throw IOException("cannot open upload stream")
            stream.use { input ->
              val buffer = ByteArray(CHUNK_BYTES)
              var sent = 0L
              var lastProgressAt = 0L
              while (true) {
                if (callRef?.isCanceled() == true) {
                  throw IOException("cancelled")
                }
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                sent += read
                if (sent > cap) {
                  tooLarge = true
                  throw IOException("too large")
                }
                sink.write(buffer, 0, read)
                val now = System.currentTimeMillis()
                if (now - lastProgressAt >= 60L || (knownSizeBytes != null && sent >= knownSizeBytes)) {
                  lastProgressAt = now
                  onProgress(sent, knownSizeBytes)
                }
              }
              if (sent == 0L) {
                emptyBody = true
                throw IOException("empty file")
              }
              onProgress(sent, knownSizeBytes ?: sent)
            }
          }
        }

      val request =
        Request.Builder()
          .url(url)
          .post(body)
          .header("Authorization", auth)
          .header("Accept", "application/json")
          .build()

      val call = client.newCall(request)
      callRef = call
      onCallCreated(call)

      try {
        call.execute().use { response ->
          val respText =
            response.body?.source()?.let { src ->
              val bytes = src.readByteArray()
              if (bytes.size > MAX_RESPONSE_BYTES) "" else bytes.toString(Charsets.UTF_8)
            }.orEmpty()
          when (response.code) {
            200 -> {
              val attachment =
                try {
                  RpcFrameCodec.JsonFormat.decodeFromString(Attachment.serializer(), respText)
                } catch (_: Exception) {
                  null
                }
              if (attachment != null) UploadResult.Success(attachment)
              else UploadResult.Network("Invalid upload response")
            }
            401 -> UploadResult.SignedOut
            413 -> UploadResult.TooLarge
            400 -> UploadResult.Invalid
            else -> UploadResult.Network("Upload failed (${response.code})")
          }
        }
      } catch (e: CancellationException) {
        call.cancel()
        throw e
      } catch (e: IOException) {
        when {
          call.isCanceled() -> UploadResult.Cancelled
          tooLarge -> UploadResult.TooLarge
          emptyBody -> UploadResult.Invalid
          else -> UploadResult.Network(e.message ?: "Upload failed")
        }
      }
    }
}
