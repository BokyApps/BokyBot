package dev.bokybot.app.core

import java.io.File

/**
 * A Hub's bot avatars on disk (AA-05): `<root>/<hubId>/<botId>.png`.
 *
 * The widget, the launcher shortcut and the configure activity all read the same file, so
 * the bytes arrive once in the `bots` message and are never decoded from the page again.
 * An id that is not a Hub id, or that holds a separator, is refused rather than joined into
 * a path: the page's ids are untrusted text (`AGENTS.md` §4).
 */
interface AvatarFiles {
  /** The file for this bot when it exists, `null` otherwise. */
  fun existing(hubId: String, botId: String): String?

  /** Writes the avatar over any previous one. `false` when the file could not be written. */
  fun write(hubId: String, botId: String, png: ByteArray): Boolean

  fun delete(hubId: String, botId: String)

  /** Removes every avatar of one Hub, used when the Hub is removed. */
  fun deleteHub(hubId: String)
}

/** The app-private implementation; `filesDir/avatars` is never backed up (`allowBackup`). */
class FileAvatarFiles(private val root: File) : AvatarFiles {
  override fun existing(hubId: String, botId: String): String? {
    val file = file(hubId, botId) ?: return null
    return if (file.isFile) file.absolutePath else null
  }

  override fun write(hubId: String, botId: String, png: ByteArray): Boolean {
    val file = file(hubId, botId) ?: return false
    return try {
      file.parentFile?.mkdirs()
      // Write beside the target and rename, so a reader never sees half a PNG.
      val temporary = File(file.parentFile, "${file.name}.tmp")
      temporary.writeBytes(png)
      if (!temporary.renameTo(file)) {
        temporary.delete()
        return false
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  override fun delete(hubId: String, botId: String) {
    val file = file(hubId, botId) ?: return
    try {
      file.delete()
    } catch (_: Exception) {
      // A file that cannot be deleted is only a stale avatar, never a reason to crash.
    }
  }

  override fun deleteHub(hubId: String) {
    if (!Ids.isHub(hubId) || !Ids.isPathSafe(hubId)) return
    try {
      File(root, hubId).deleteRecursively()
    } catch (_: Exception) {
      // As above: the cache no longer points at these files either way.
    }
  }

  private fun file(hubId: String, botId: String): File? {
    if (!Ids.isHub(hubId) || !Ids.isBot(botId)) return null
    if (!Ids.isPathSafe(hubId) || !Ids.isPathSafe(botId)) return null
    // `bot_…` can never contain a separator, but the join is asserted rather than assumed:
    // this is the one place an id becomes a path.
    val hubDirectory = File(root, hubId)
    val file = File(hubDirectory, "$botId.png")
    return if (file.parentFile == hubDirectory) file else null
  }
}
