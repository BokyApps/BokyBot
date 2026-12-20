package dev.bokybot.app.core

import java.security.SecureRandom
import java.util.Base64

/** A tiny string store, so the Hub list is testable without Android's SharedPreferences. */
interface KeyValue {
  fun get(key: String): String?

  fun put(key: String, value: String?)
}

/** One Hub: its normalized origin is the canonical identifier for API, WebSocket, and cache storage. */
data class Hub(val id: String, val origin: String, val name: String)

sealed interface AddResult {
  data class Added(val hub: Hub) : AddResult

  data object Duplicate : AddResult

  /**
   * Another Hub already uses this hostname on a different port or scheme. The WebView's one
   * cookie jar shares cookies across ports of a host (RFC 6265 §8.5), so two such Hubs would
   * overwrite (and could read) each other's `boky_session`; only one is allowed.
   */
  data class SameHost(val existing: Hub) : AddResult

  data class InvalidUrl(val problem: HubUrl.Problem) : AddResult

  data object Full : AddResult
}

/**
 * The Hub list (AA-01): up to [MAX_HUBS] origins with a display name, persisted as one JSON
 * document through a [KeyValue]. The storage format is fixed and decoded defensively: a
 * corrupt entry is skipped (never crashes the app, never keeps an invalid origin) and a
 * corrupt document is an empty list.
 */
class HubStore(
  private val store: KeyValue,
  private val allowLoopbackHttp: Boolean = false,
  private val newId: () -> String = { randomId() },
) {
  companion object {
    const val MAX_HUBS = 20
    const val MAX_NAME = 60

    private const val KEY_HUBS = "hubs.list"
    private const val KEY_LAST = "hubs.lastOpenedId"
    private const val VERSION = 1

    private val ID = Regex("^[A-Za-z0-9_-]{16}$")

    /** 12 random bytes as unpadded base64url: 16 characters, 96 bits. */
    /** The lowercase hostname of a canonical origin (`scheme://host[:port]`), port dropped. */
    fun hostOf(origin: String): String =
      origin.substringAfter("://").substringBefore('/').substringBeforeLast(':').lowercase(java.util.Locale.ROOT)

    fun randomId(random: SecureRandom = SecureRandom()): String {
      val bytes = ByteArray(12)
      random.nextBytes(bytes)
      return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }
  }

  /** The stored Hubs, in the order they were added, with invalid entries dropped. */
  fun list(): List<Hub> {
    val text = store.get(KEY_HUBS) ?: return emptyList()
    val document = MiniJson.decode(text) as? Map<*, *> ?: return emptyList()
    if ((document["version"] as? Long) != VERSION.toLong()) return emptyList()
    val entries = document["hubs"] as? List<*> ?: return emptyList()
    val hubs = ArrayList<Hub>(entries.size)
    val origins = HashSet<String>()
    for (entry in entries) {
      val hub = decodeHub(entry as? Map<*, *> ?: continue) ?: continue
      if (hubs.size >= MAX_HUBS) break
      if (!origins.add(hub.origin)) continue
      hubs.add(hub)
    }
    return hubs
  }

  /**
   * Adds a Hub by its address. A bare host means https; duplicates of an origin, and a second
   * Hub on an already used hostname (any port or scheme), are refused.
   */
  fun add(input: String, name: String = ""): AddResult {
    val hubs = ArrayList(list())
    val origin =
      when (val parsed = HubUrl.parseHubOrigin(input, allowLoopbackHttp)) {
        is HubUrl.Result.Invalid -> return AddResult.InvalidUrl(parsed.problem)
        is HubUrl.Result.Valid -> parsed.origin
      }
    if (hubs.any { it.origin == origin }) return AddResult.Duplicate
    val host = hostOf(origin)
    hubs.firstOrNull { hostOf(it.origin) == host }?.let { return AddResult.SameHost(it) }
    if (hubs.size >= MAX_HUBS) return AddResult.Full
    val id = freshId(hubs)
    val display = cleanName(name) ?: defaultName(origin)
    val hub = Hub(id, origin, display)
    hubs.add(hub)
    write(hubs)
    return AddResult.Added(hub)
  }

  /** Renames a Hub. A blank name is refused: the list would show an unnamed row. */
  fun rename(id: String, name: String): Boolean {
    val display = cleanName(name) ?: return false
    val hubs = ArrayList(list())
    val index = hubs.indexOfFirst { it.id == id }
    if (index < 0) return false
    hubs[index] = hubs[index].copy(name = display)
    write(hubs)
    return true
  }

  /** Removes a Hub. The caller also clears its cookies and page storage. */
  fun remove(id: String): Boolean {
    val hubs = ArrayList(list())
    if (!hubs.removeAll { it.id == id }) return false
    if (store.get(KEY_LAST) == id) store.put(KEY_LAST, null)
    write(hubs)
    return true
  }

  fun lastOpenedId(): String? {
    val id = store.get(KEY_LAST) ?: return null
    return if (list().any { it.id == id }) id else null
  }

  fun setLastOpened(id: String) {
    if (list().none { it.id == id }) return
    store.put(KEY_LAST, id)
  }

  private fun freshId(hubs: List<Hub>): String {
    repeat(8) {
      val id = newId()
      if (ID.matches(id) && hubs.none { it.id == id }) return id
    }
    // A generator that cannot produce a fresh 96-bit id is broken; refuse to make one up.
    throw IllegalStateException("could not allocate a Hub id")
  }

  private fun decodeHub(entry: Map<*, *>): Hub? {
    val id = entry["id"] as? String ?: return null
    val origin = entry["origin"] as? String ?: return null
    val name = entry["name"] as? String ?: return null
    if (!ID.matches(id)) return null
    val parsed = HubUrl.parseHubOrigin(origin, allowLoopbackHttp)
    if (parsed !is HubUrl.Result.Valid || parsed.origin != origin) return null
    val display = cleanName(name) ?: return null
    return Hub(id, origin, display)
  }

  private fun write(hubs: List<Hub>) {
    val entries =
      hubs.map { hub ->
        linkedMapOf<String, Any?>("id" to hub.id, "origin" to hub.origin, "name" to hub.name)
      }
    val document = linkedMapOf<String, Any?>("version" to VERSION, "hubs" to entries)
    store.put(KEY_HUBS, MiniJson.encode(document))
  }

  private fun defaultName(origin: String): String =
    origin.substringAfter("://", origin).take(MAX_NAME)

  /** Collapses whitespace runs, drops controls and caps the length; blank is `null`. */
  private fun cleanName(raw: String): String? {
    val out = StringBuilder(raw.length)
    var pendingSpace = false
    for (char in raw) {
      when {
        char.isISOControl() || char.code in 0x7f..0x9f -> Unit
        char.isWhitespace() -> pendingSpace = out.isNotEmpty()
        else -> {
          if (pendingSpace) out.append(' ')
          pendingSpace = false
          out.append(char)
        }
      }
    }
    val text = out.toString().trim()
    if (text.isEmpty()) return null
    var end = minOf(text.length, MAX_NAME)
    // Do not split a surrogate pair in half: a lone half renders as a box in the list.
    if (end < text.length && end > 0 && Character.isHighSurrogate(text[end - 1])) end--
    return text.substring(0, end).trimEnd().ifEmpty { null }
  }
}
