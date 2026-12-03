package dev.bokybot.app.share

import android.os.Handler
import android.os.Looper
import java.io.File

/** One staged file: where it is on this phone, and the name and type the page should see. */
data class SharedFile(val path: String, val name: String, val mime: String)

/** A share waiting for one Hub's page to say `share.ready` (AA-06). */
data class StagedShare(
  val hubId: String,
  val text: String?,
  val files: List<SharedFile>,
  val createdAt: Long,
)

/**
 * The staged shares, at most one per Hub, each with an expiry (AA-06).
 *
 * [ShareActivity][dev.bokybot.app.ShareActivity] copies a share here, [HubActivity][dev.bokybot.app.HubActivity]
 * hands it to the page, and [HubListActivity][dev.bokybot.app.HubListActivity] drops it when the Hub is
 * removed. Staging is per Hub because the page that can take it is that Hub's own page.
 *
 * A newer share replaces the older one and deletes its files. A share that no page takes within
 * [MAX_AGE_MS] is deleted rather than left in the cache directory. The rules are here, away from
 * Android, so the JVM tests can check the replacement and expiry decisions; [PendingShares] adds
 * the app-scoped singleton and its one delayed purge.
 */
class PendingShareStore(
  private val now: () -> Long = { System.currentTimeMillis() },
  private val deleteFiles: (List<String>) -> Unit = { paths ->
    val directories = HashSet<File>()
    for (path in paths) {
      val file = File(path)
      try {
        file.delete()
        file.parentFile?.let { directories.add(it) }
      } catch (_: Exception) {
        // A stale cache file is not worth a crash.
      }
    }
    // The staging directory is one share's own; it goes when its last file does.
    for (directory in directories) {
      try {
        directory.delete()
      } catch (_: Exception) {
        // Not empty, or already gone; ShareFiles removes it later either way.
      }
    }
  },
) {
  companion object {
    /** A pending share is deleted after ten minutes, the design's expiry. */
    const val MAX_AGE_MS = 10 * 60_000L
  }

  private val lock = Any()
  private val shares = HashMap<String, StagedShare>()

  /**
   * Stages [share], replacing (and deleting) any share already waiting for that Hub. Other
   * Hubs' shares are untouched: each Hub's page takes its own.
   */
  fun put(share: StagedShare) {
    var replaced: StagedShare? = null
    var expired: List<StagedShare> = emptyList()
    synchronized(lock) {
      expired = removeExpiredLocked()
      replaced = shares.put(share.hubId, share)
    }
    delete(replaced)
    expired.forEach { delete(it) }
  }

  /** The waiting share for this Hub, or `null` when there is none or it has expired. */
  fun peek(hubId: String): StagedShare? {
    var expired: StagedShare? = null
    var found: StagedShare? = null
    synchronized(lock) {
      val share = shares[hubId]
      if (share != null && isExpired(share)) {
        shares.remove(hubId)
        expired = share
      } else {
        found = share
      }
    }
    delete(expired)
    return found
  }

  /**
   * Removes [share] only when it is still the one waiting for its Hub: the page took it, so
   * its files go. A newer share that replaced it meanwhile keeps its own files (and already
   * deleted these). `true` when this share was taken.
   */
  fun delivered(hubId: String, share: StagedShare): Boolean {
    var removed: StagedShare? = null
    synchronized(lock) {
      if (shares[hubId] === share) {
        shares.remove(hubId)
        removed = share
      }
    }
    delete(removed)
    return removed != null
  }

  /** Drops this Hub's waiting share and deletes its files, as when the Hub is removed. */
  fun drop(hubId: String) {
    var removed: StagedShare? = null
    synchronized(lock) {
      removed = shares.remove(hubId)
    }
    delete(removed)
  }

  /** Deletes every share that outlived [MAX_AGE_MS]. */
  fun purgeExpired() {
    var expired: List<StagedShare> = emptyList()
    synchronized(lock) {
      expired = removeExpiredLocked()
    }
    expired.forEach { delete(it) }
  }

  /** Every staged path, used to spare a still-pending share from the cache cleanup. */
  fun paths(): Set<String> {
    synchronized(lock) {
      return shares.values.flatMap { share -> share.files.map { it.path } }.toSet()
    }
  }

  /** The earliest time any waiting share becomes expired, for the one scheduled purge. */
  fun nextExpiry(): Long? {
    synchronized(lock) {
      return shares.values.minOfOrNull { it.createdAt + MAX_AGE_MS }
    }
  }

  private fun removeExpiredLocked(): List<StagedShare> {
    val expired = ArrayList<StagedShare>()
    val iterator = shares.values.iterator()
    while (iterator.hasNext()) {
      val share = iterator.next()
      if (isExpired(share)) {
        expired.add(share)
        iterator.remove()
      }
    }
    return expired
  }

  private fun isExpired(share: StagedShare): Boolean = now() - share.createdAt > MAX_AGE_MS

  private fun delete(share: StagedShare?) {
    if (share == null) return
    val paths = share.files.map { it.path }
    if (paths.isEmpty()) return
    try {
      deleteFiles(paths)
    } catch (_: Exception) {
      // A file that cannot be deleted is only a stale cache entry, never a reason to crash.
    }
  }
}

/**
 * The app-scoped holder ShareActivity and HubActivity share. It also arranges the one purge
 * that matters when no page ever asks for the share: the handler is on the process, not on an
 * activity that may already be gone. The purge is scheduled for the earliest expiry and moves
 * when a share replaces or joins it, so a waiting share never outlives its ten minutes by more
 * than the second's grace.
 */
object PendingShares {
  private val store = PendingShareStore()

  private val main = Handler(Looper.getMainLooper())

  private val purge =
    object : Runnable {
      override fun run() {
        store.purgeExpired()
        schedule()
      }
    }

  fun put(share: StagedShare) {
    store.put(share)
    schedule()
  }

  fun peek(hubId: String): StagedShare? = store.peek(hubId)

  fun delivered(hubId: String, share: StagedShare): Boolean {
    val delivered = store.delivered(hubId, share)
    schedule()
    return delivered
  }

  fun drop(hubId: String) {
    store.drop(hubId)
    schedule()
  }

  fun paths(): Set<String> = store.paths()

  private fun schedule() {
    main.removeCallbacks(purge)
    val next = store.nextExpiry() ?: return
    // A second after the expiry, so the purge sees a share that has just become old.
    val delay = (next - System.currentTimeMillis()).coerceAtLeast(0) + 1_000
    main.postDelayed(purge, delay)
  }
}

/**
 * Housekeeping for the staging directories. A share that expired while the process was dead
 * cannot be deleted by [PendingShareStore] (it only knows what this process staged), so every
 * directory that no pending share points at and that is older than the expiry is removed.
 *
 * A directory still being written is safe: it is younger than [PendingShareStore.MAX_AGE_MS].
 */
object ShareFiles {
  fun clean(root: File, activePaths: Set<String>, now: Long = System.currentTimeMillis()) {
    val activeDirectories =
      activePaths.mapNotNull { path ->
        try {
          File(path).parentFile?.absolutePath
        } catch (_: Exception) {
          null
        }
      }.toSet()
    val directories =
      try {
        root.listFiles()
      } catch (_: Exception) {
        null
      } ?: return
    for (directory in directories) {
      if (!directory.isDirectory || directory.absolutePath in activeDirectories) continue
      if (now - directory.lastModified() <= PendingShareStore.MAX_AGE_MS) continue
      try {
        directory.deleteRecursively()
      } catch (_: Exception) {
        // Left for the next share; a cache file is not worth a crash.
      }
    }
  }
}
