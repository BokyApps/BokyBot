package dev.bokybot.app

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.view.ViewGroup
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.IntentCompat
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.SharePolicy
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.share.ShareFiles
import dev.bokybot.app.share.SharedFile
import dev.bokybot.app.share.StagedShare
import java.io.File
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.Executors

/**
 * The share target (AA-06): another app's `ACTION_SEND` or `ACTION_SEND_MULTIPLE`.
 *
 * A share target is a confused deputy unless the URIs are checked, so only `content://` from
 * another app's provider is read; `file://`, every other scheme and this app's own providers
 * are refused in [SharePolicy]. The files are copied into `cacheDir/share` under numeric names
 * (never the display name, which is only the page's label), bounded by the same policy, and
 * the staged share waits in [PendingShares] for the chosen Hub's page to say `share.ready`.
 *
 * The activity has no UI of its own: the Hub picker when there are several Hubs, a progress
 * dialog only when the copy takes longer than a moment, and a toast for a capped share.
 */
class ShareActivity : AppCompatActivity() {
  companion object {
    /** `copy`'s answer for a file over a cap by the bytes it really has. */
    private const val TOO_LARGE = -2L

    /** A small share copies in milliseconds; the dialog waits so it does not flash. */
    private const val PROGRESS_DELAY_MS = 300L

    private const val BUFFER_BYTES = 64 * 1024
  }

  private val io = Executors.newSingleThreadExecutor()

  private val main = Handler(Looper.getMainLooper())

  private val random = SecureRandom()

  private var progress: AlertDialog? = null

  private val showProgress =
    Runnable {
      if (isFinishing || isDestroyed || progress != null) return@Runnable
      val parent = findViewById<ViewGroup>(android.R.id.content)
      val view = layoutInflater.inflate(R.layout.dialog_share_progress, parent, false)
      progress = MaterialAlertDialogBuilder(this).setView(view).setCancelable(false).show()
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // A recreated activity would copy the same share a second time; the original staging is
    // the one that matters, and a new share is one new activity.
    if (savedInstanceState != null) {
      finish()
      return
    }
    val action = intent?.action
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) {
      finish()
      return
    }
    val hubs = HubStore(PrefsKeyValue(this), BuildConfig.DEBUG).list()
    if (hubs.isEmpty()) {
      toast(getString(R.string.share_add_hub_first))
      startActivity(Intent(this, MainActivity::class.java))
      finish()
      return
    }
    if (hubs.size == 1) begin(hubs[0]) else choose(hubs)
  }

  override fun onDestroy() {
    main.removeCallbacks(showProgress)
    dismissProgress()
    io.shutdownNow()
    super.onDestroy()
  }

  /** Several Hubs: the picker names each in the Hub list's own words. Cancel drops the share. */
  private fun choose(hubs: List<Hub>) {
    val labels = hubs.map { "${it.name} (${it.origin})" }.toTypedArray()
    MaterialAlertDialogBuilder(this)
      .setTitle(R.string.share_choose_hub)
      .setItems(labels) { _, which ->
        val hub = hubs.getOrNull(which)
        if (hub == null) finish() else begin(hub)
      }
      .setNegativeButton(R.string.cancel) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun begin(hub: Hub) {
    val offered = offeredUris()
    // The extras are Parcels from another app: a wrong type must read as no text, not crash.
    val text =
      try {
        SharePolicy.text(
          intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString(),
          intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString(),
        )
      } catch (_: Exception) {
        null
      }
    if (text == null && offered.isEmpty()) {
      finish()
      return
    }
    main.postDelayed(showProgress, PROGRESS_DELAY_MS)
    try {
      io.execute {
        var staging: Staging? = null
        try {
          staging = stage(hub.id, text, offered)
        } catch (_: Exception) {
          // A provider that fails outside the per-file copy leaves nothing to deliver.
        }
        val result = staging
        main.post { complete(hub, offered.size, result) }
      }
    } catch (_: Exception) {
      // The activity is already going; no copy was started.
      main.removeCallbacks(showProgress)
      finish()
    }
  }

  /**
   * The URIs the sender offered, de-duplicated and already checked by [SharePolicy]:
   * `EXTRA_STREAM` (one Uri or a list, depending on the action) and every `ClipData` item,
   * which is where a sender sometimes puts the stream instead. A refused URI is dropped here
   * and never opened.
   */
  private fun offeredUris(): List<Uri> {
    // `Any?`, not `Uri`: on API 33 and below the list can hold another Parcelable, and a
    // typed loop would cast it before any try (Sol, AA-06 review: a crash in onCreate).
    val candidates = ArrayList<Any?>()
    try {
      if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
        candidates.addAll(multipleStreamUris())
      } else {
        singleStreamUri()?.let { candidates.add(it) }
        // A few senders put the list in EXTRA_STREAM even for ACTION_SEND.
        candidates.addAll(multipleStreamUris())
      }
      val clip = intent.clipData
      if (clip != null) {
        for (index in 0 until clip.itemCount) {
          clip.getItemAt(index).uri?.let { candidates.add(it) }
        }
      }
    } catch (_: Exception) {
      // A malformed EXTRA_STREAM or ClipData is read as absent, never as a crash.
    }
    val own = ownAuthorities()
    val seen = HashSet<String>()
    val accepted = ArrayList<Uri>(minOf(candidates.size, SharePolicy.MAX_FILES))
    for (raw in candidates) {
      try {
        val candidate = raw as? Uri ?: continue
        if (!seen.add(candidate.toString())) continue
        if (SharePolicy.uriRefusal(candidate.scheme, candidate.authority, own) != null) continue
        accepted.add(candidate)
      } catch (_: Exception) {
        // A list that claims Uris but holds another Parcelable is refused, not crashed on.
      }
    }
    return accepted
  }

  private fun singleStreamUri(): Uri? =
    try {
      IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
    } catch (_: Exception) {
      null
    }

  private fun multipleStreamUris(): List<Uri> =
    try {
      IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
    } catch (_: Exception) {
      emptyList()
    }

  /**
   * This app's own provider authorities, from the package manager rather than a constant, so
   * a provider added later is refused without a code change. The download FileProvider is the
   * one today; a sender must never make us read our own private files through it.
   */
  private fun ownAuthorities(): Set<String> =
    try {
      val info =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          packageManager.getPackageInfo(
            packageName,
            PackageManager.PackageInfoFlags.of(PackageManager.GET_PROVIDERS.toLong()),
          )
        } else {
          @Suppress("DEPRECATION")
          packageManager.getPackageInfo(packageName, PackageManager.GET_PROVIDERS)
        }
      info.providers
        ?.flatMap { provider ->
          provider.authority?.split(';').orEmpty().mapNotNull { part ->
            part.trim().takeIf { it.isNotEmpty() }
          }
        }
        ?.toSet()
        .orEmpty()
    } catch (_: Exception) {
      // The provider list is the rule; if it cannot be read, the one provider this app
      // ships is still refused rather than letting a share through unchecked.
      setOf("$packageName.downloads")
    }

  /**
   * Copies the accepted files into a fresh directory. A file over a cap is skipped and counted
   * for the toast; a file that cannot be read or copied is skipped quietly. The display name
   * and MIME type are only labels for the page, never part of the path.
   */
  private fun stage(hubId: String, text: String?, offered: List<Uri>): Staging {
    val count = SharePolicy.filesToTake(offered.size)
    var skipped = 0
    var total = 0L
    val files = ArrayList<SharedFile>(count)
    val directory = if (count > 0) newDirectory() else null
    if (directory != null) {
      for (index in 0 until count) {
        try {
          val uri = offered[index]
          val meta = metadata(uri, index)
          if (SharePolicy.sizeDecision(meta.size, total) == SharePolicy.SizeDecision.SKIP) {
            skipped++
            continue
          }
          val target = File(directory, index.toString())
          val copied = copy(uri, target, total)
          // Over a cap by its real bytes, or empty (the page refuses an empty file, and the
          // whole share with it): both are skipped and said so (Sol, AA-06 review).
          if (copied == TOO_LARGE || copied == 0L) {
            target.delete()
            skipped++
            continue
          }
          if (copied < 0) continue
          total += copied
          files.add(SharedFile(target.absolutePath, meta.name, meta.mime))
        } catch (_: Exception) {
          // One unreadable share must not lose the others.
        }
      }
      if (files.isEmpty()) {
        // Every file was skipped; do not leave the empty staging directory behind.
        directory.delete()
      }
    }
    return Staging(StagedShare(hubId, text, files, System.currentTimeMillis()), skipped)
  }

  private fun newDirectory(): File? {
    val root = File(cacheDir, "share")
    ShareFiles.clean(root, PendingShares.paths())
    val directory = File(root, token())
    return try {
      if (directory.mkdirs()) directory else null
    } catch (_: Exception) {
      null
    }
  }

  /** 12 random bytes as unpadded base64url: 16 characters, never a name the sender chose. */
  private fun token(): String {
    val bytes = ByteArray(12)
    random.nextBytes(bytes)
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
  }

  private class Meta(val name: String, val size: Long?, val mime: String)

  private fun metadata(uri: Uri, index: Int): Meta {
    var displayName: String? = null
    var size: Long? = null
    try {
      contentResolver.query(
        uri,
        arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
        null,
        null,
        null,
      )?.use { cursor ->
        if (cursor.moveToFirst()) {
          val nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (nameColumn >= 0 && !cursor.isNull(nameColumn)) displayName = cursor.getString(nameColumn)
          val sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE)
          if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) size = cursor.getLong(sizeColumn)
        }
      }
    } catch (_: Exception) {
      // A provider that will not answer is read without a name or size; the copy still
      // enforces both caps by counting what it reads.
    }
    val mime =
      try {
        contentResolver.getType(uri)
      } catch (_: Exception) {
        null
      }
    return Meta(SharePolicy.fileName(displayName, index), size?.takeIf { it >= 0 }, SharePolicy.mimeType(mime))
  }

  /**
   * Copies one provider's stream into [target], counting bytes as they arrive: the declared
   * size is only a hint, and a provider can report nothing (or a lie). `-1` means the file was
   * skipped; a partial file is deleted either way.
   */
  private fun copy(uri: Uri, target: File, acceptedBytes: Long): Long {
    var copied = -1L
    try {
      val input = contentResolver.openInputStream(uri)
      if (input == null) {
        target.delete()
        return -1
      }
      input.use { source ->
        target.outputStream().use { sink ->
          val buffer = ByteArray(BUFFER_BYTES)
          var written = 0L
          while (true) {
            val read = source.read(buffer)
            if (read < 0) break
            written += read
            if (SharePolicy.sizeDecision(written, acceptedBytes) == SharePolicy.SizeDecision.SKIP) {
              copied = TOO_LARGE
              break
            }
            sink.write(buffer, 0, read)
          }
          if (copied != TOO_LARGE) {
            copied =
              if (written <= SharePolicy.MAX_FILE_BYTES && acceptedBytes + written <= SharePolicy.MAX_TOTAL_BYTES) {
                written
              } else {
                TOO_LARGE
              }
          }
        }
      }
    } catch (_: Exception) {
      copied = -1
    }
    if (copied < 0 && copied != TOO_LARGE) copied = -1
    if (copied < 0) {
      try {
        target.delete()
      } catch (_: Exception) {
        // Nothing was accepted from this file; an undeleted partial is stale cache only.
      }
    }
    return copied
  }

  private class Staging(val share: StagedShare, val skipped: Int)

  private fun complete(hub: Hub, offered: Int, staging: Staging?) {
    main.removeCallbacks(showProgress)
    dismissProgress()
    if (isFinishing || isDestroyed) {
      // The activity went away while the copy ran; the staging directory is cleaned up by
      // ShareFiles after the expiry instead.
      return
    }
    if (staging == null) {
      finish()
      return
    }
    if (SharePolicy.tooManyFiles(offered)) {
      toast(getString(R.string.share_first_files, SharePolicy.MAX_FILES))
    }
    if (staging.skipped > 0) {
      toast(
        resources.getQuantityString(
          R.plurals.share_skipped_too_large,
          staging.skipped,
          staging.skipped,
        ),
      )
    }
    val share = staging.share
    if (share.text == null && share.files.isEmpty()) {
      finish()
      return
    }
    PendingShares.put(share)
    // Only the Hub id and a flag: the payload stays in the holder, because an intent over
    // Binder's 1 MiB limit would be refused before MainActivity ever ran.
    startActivity(
      Intent(this, MainActivity::class.java)
        .putExtra(MainActivity.EXTRA_HUB_ID, hub.id)
        .putExtra(MainActivity.EXTRA_SHARE, true)
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
    )
    finish()
  }

  private fun dismissProgress() {
    val dialog = progress
    progress = null
    try {
      dialog?.dismiss()
    } catch (_: Exception) {
      // It is already gone.
    }
  }

  private fun toast(message: String) {
    Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
  }
}
