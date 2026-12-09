package dev.bokybot.app.core

/** A bot as cached for widgets and shortcuts: id, display name, optional 96 px PNG avatar. */
data class BotInfo(val id: String, val name: String, val avatarPng: ByteArray?) {
  // A data class with a ByteArray would compare by identity; the tests expect content.
  override fun equals(other: Any?): Boolean =
    this === other ||
      (other is BotInfo &&
        id == other.id &&
        name == other.name &&
        (avatarPng == null && other.avatarPng == null ||
          avatarPng != null && other.avatarPng != null && avatarPng.contentEquals(other.avatarPng)))

  override fun hashCode(): Int = 31 * (31 * id.hashCode() + name.hashCode()) + (avatarPng?.contentHashCode() ?: 0)
}

/**
 * A bot as the widget and the launcher shortcuts need it (AA-05): the Hub's own id and
 * name, the avatar file on this phone, and when the list was synced.
 */
data class CachedBot(
  val id: String,
  val name: String,
  val avatarFile: String?,
  val seenAt: Long,
)

/**
 * The last bots list each Hub synced (AA-05), persisted through a [KeyValue] and
 * with the avatars in [AvatarFiles].
 *
 * The whole list is replaced on every sync, so a bot the Hub stopped offering disappears from
 * the widget picker and its launcher shortcut. The stored document is decoded defensively: a
 * corrupt entry is skipped and a corrupt document is an empty list, as [HubStore] does for
 * the Hub list.
 *
 * Avatars are validated via the PNG IHDR dimensions: anything over [MAX_AVATAR_DIMENSION] is
 * refused and the bot is kept without one.
 */
class BotCache(
  private val store: KeyValue,
  private val avatars: AvatarFiles,
  private val now: () -> Long = { System.currentTimeMillis() },
) {
  companion object {
    const val MAX_BOTS = 64

    /** The design's avatar is 96×96; 256 leaves room for a retina one and bounds decoding. */
    const val MAX_AVATAR_DIMENSION = 256

    const val MAX_NAME = 80

    private const val VERSION = 1L

    private fun key(hubId: String): String = "bots.$hubId"
  }

  /** The cached bots of one Hub, in the order the page sent them. */
  fun list(hubId: String): List<CachedBot> {
    if (!Ids.isHub(hubId)) return emptyList()
    val text = store.get(key(hubId)) ?: return emptyList()
    val document = MiniJson.decode(text) as? Map<*, *> ?: return emptyList()
    if ((document["version"] as? Long) != VERSION) return emptyList()
    val entries = document["bots"] as? List<*> ?: return emptyList()
    val bots = ArrayList<CachedBot>(minOf(entries.size, MAX_BOTS))
    val ids = HashSet<String>()
    for (entry in entries) {
      if (bots.size >= MAX_BOTS) break
      val bot = decodeBot(hubId, entry as? Map<*, *> ?: continue) ?: continue
      if (!ids.add(bot.id)) continue
      bots.add(bot)
    }
    return bots
  }

  fun find(hubId: String, botId: String): CachedBot? =
    list(hubId).firstOrNull { it.id == botId }

  /**
   * Replaces this Hub's whole cache with the page's list: writes the new avatars, drops the
   * ones the page stopped sending, and persists the list. Returns the stored list.
   */
  fun replace(hubId: String, bots: List<BotInfo>): List<CachedBot> {
    if (!Ids.isHub(hubId)) return emptyList()
    val previous = list(hubId)
    val seenAt = now()
    val kept = ArrayList<CachedBot>(minOf(bots.size, MAX_BOTS))
    val ids = HashSet<String>()
    for (bot in bots) {
      if (kept.size >= MAX_BOTS) break
      if (!Ids.isBot(bot.id) || !ids.add(bot.id)) continue
      val png = bot.avatarPng
      val written =
        if (png != null && Png.within(png, MAX_AVATAR_DIMENSION) && avatars.write(hubId, bot.id, png)) {
          avatars.existing(hubId, bot.id)
        } else {
          null
        }
      // An avatar the page withdrew (or one we refused) must not linger under the old name.
      if (written == null) avatars.delete(hubId, bot.id)
      kept.add(CachedBot(bot.id, cleanName(bot.name), written, seenAt))
    }
    for (bot in previous) {
      if (bot.id in ids) continue
      if (bot.avatarFile != null) avatars.delete(hubId, bot.id)
    }
    write(hubId, kept)
    return kept
  }

  /** Removes this Hub's bots and every avatar file, as when the Hub itself is removed. */
  fun clear(hubId: String) {
    if (!Ids.isHub(hubId)) return
    store.put(key(hubId), null)
    avatars.deleteHub(hubId)
  }

  private fun decodeBot(hubId: String, entry: Map<*, *>): CachedBot? {
    val id = entry["id"] as? String ?: return null
    if (!Ids.isBot(id)) return null
    val name = entry["name"] as? String ?: return null
    val clean = cleanName(name)
    if (clean.isEmpty()) return null
    val seenAt = entry["seenAt"] as? Long ?: 0L
    val stored = entry["avatarFile"] as? String
    // A path from the store is only trusted when it is the one this Hub's bot would use:
    // a corrupt entry must never point the widget at another file.
    val avatarFile = if (stored != null && stored == avatars.existing(hubId, id)) stored else null
    return CachedBot(id, clean, avatarFile, seenAt)
  }

  private fun write(hubId: String, bots: List<CachedBot>) {
    val entries =
      bots.map { bot ->
        linkedMapOf<String, Any?>(
          "id" to bot.id,
          "name" to bot.name,
          "avatarFile" to bot.avatarFile,
          "seenAt" to bot.seenAt,
        )
      }
    val document = linkedMapOf<String, Any?>("version" to VERSION, "bots" to entries)
    store.put(key(hubId), MiniJson.encode(document))
  }

  /** Collapses whitespace runs, drops controls and caps the length; blank stays blank. */
  private fun cleanName(raw: String): String {
    val out = StringBuilder(raw.length)
    var pendingSpace = false
    for (char in raw) {
      when {
        char.isWhitespace() -> pendingSpace = out.isNotEmpty()
        char.isISOControl() || char.code in 0x7f..0x9f -> Unit
        else -> {
          if (pendingSpace) out.append(' ')
          pendingSpace = false
          out.append(char)
        }
      }
    }
    val text = out.toString().trim()
    var end = minOf(text.length, MAX_NAME)
    // A lone half of a surrogate pair renders as a box in the widget.
    if (end < text.length && end > 0 && Character.isHighSurrogate(text[end - 1])) end--
    return text.substring(0, end).trimEnd()
  }
}

/** The IHDR fields of a PNG, without decoding it (AA-05). */
internal object Png {
  /**
   * Whether the image's header is a PNG whose width and height are both 1..[max].
   *
   * The signature is 8 bytes, then the first chunk's length (4) and type (4), so the IHDR
   * width and height are the eight bytes at 16..23. A length or a chunk type that is not
   * IHDR is refused: the fields would then not be the image size.
   */
  fun within(bytes: ByteArray, max: Int): Boolean {
    if (bytes.size < 24) return false
    if (!bytes.copyOfRange(12, 16).contentEquals(IHDR)) return false
    val width = readBigEndian(bytes, 16)
    val height = readBigEndian(bytes, 20)
    return width in 1..max && height in 1..max
  }

  private val IHDR = "IHDR".toByteArray(Charsets.US_ASCII)

  private fun readBigEndian(bytes: ByteArray, offset: Int): Int =
    ((bytes[offset].toInt() and 0xff) shl 24) or
      ((bytes[offset + 1].toInt() and 0xff) shl 16) or
      ((bytes[offset + 2].toInt() and 0xff) shl 8) or
      (bytes[offset + 3].toInt() and 0xff)
}
