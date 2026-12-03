package dev.bokybot.app.widget

import dev.bokybot.app.core.Ids
import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.core.MiniJson

/** One cached line of the transcript. */
data class StoredLine(val id: String, val role: String, val text: String, val at: Long)

/**
 * What the home-screen widget draws for one bot (AA-09): the newest lines of its chat, the
 * bot's name as the Hub sent it, and whether the last fetch was signed out (so the widget
 * can say "sign in" instead of an empty transcript).
 */
data class BotTranscript(
  val botName: String?,
  val conversationId: String?,
  val signedOut: Boolean,
  val running: Boolean,
  val messages: List<StoredLine>,
)

/**
 * The widget's transcript cache, one document per (hub, bot) pair (AA-09), persisted
 * through a [KeyValue] like [WidgetStore] keeps its targets.
 *
 * The Hub is the source of truth; this is only what a widget draws between refreshes, so
 * a corrupt entry is dropped (never crashes, never keeps a stale bot) and the cap keeps
 * the document small however long the chat runs.
 */
class WidgetTranscriptStore(private val store: KeyValue) {
  companion object {
    /** More cached pairs than the widget store keeps targets. */
    const val MAX_BOTS = 128

    /** The widget draws 5; a few more keep the overlay's list smooth on open. */
    const val MAX_MESSAGES = 20

    /** One line is truncated to this: it is a preview, not the chat. */
    const val MAX_TEXT_CHARS = 2_000

    private const val KEY = "widget.transcripts"
    private const val VERSION = 1L

    // Synchronizes read-modify-write and epoch checks across all WidgetTranscriptStore
    // wrappers backed by SharedPreferences (refresh workers, overlay activity, Hub screens).
    private val lock = Any()
  }

  /**
   * Current invalidation epoch for [hubId]. Bumped atomically on every [markHubSignedOut]
   * and [forgetHub] so in-flight refreshes started before a sign-out or Hub removal cannot
   * restore wiped transcripts or recreate deleted entries via [saveIfCurrent].
   */
  fun epoch(hubId: String): Long {
    if (!Ids.isHub(hubId)) return 0L
    synchronized(lock) {
      return readDocument().epochs[hubId] ?: 0L
    }
  }

  fun transcript(hubId: String, botId: String): BotTranscript? {
    if (!Ids.isHub(hubId) || !Ids.isBot(botId)) return null
    synchronized(lock) {
      for (entry in readDocument().entries) {
        if (entry.hubId == hubId && entry.botId == botId) return entry.transcript
      }
      return null
    }
  }

  fun save(hubId: String, botId: String, transcript: BotTranscript) {
    if (!Ids.isHub(hubId) || !Ids.isBot(botId)) return
    synchronized(lock) {
      writeEntry(readDocument(), hubId, botId, transcript)
    }
  }

  /**
   * Atomically saves [transcript] only if [hubId]'s invalidation epoch still matches
   * [expectedEpoch]. Returns `true` if written, or `false` if a concurrent sign-out or Hub
   * removal bumped the epoch since the caller captured it.
   */
  fun saveIfCurrent(
    hubId: String,
    botId: String,
    expectedEpoch: Long,
    transcript: BotTranscript,
  ): Boolean {
    if (!Ids.isHub(hubId) || !Ids.isBot(botId)) return false
    synchronized(lock) {
      val doc = readDocument()
      val currentEpoch = doc.epochs[hubId] ?: 0L
      if (currentEpoch != expectedEpoch) return false
      writeEntry(doc, hubId, botId, transcript)
      return true
    }
  }

  /**
   * Forgets every pair of one Hub, as when the Hub is removed, and bumps its invalidation
   * epoch so any in-flight refresh for this Hub cannot recreate deleted entries.
   */
  fun forgetHub(hubId: String) {
    if (!Ids.isHub(hubId)) return
    synchronized(lock) {
      val doc = readDocument()
      val kept = doc.entries.filter { it.hubId != hubId }
      writeDocument(kept, bumpEpoch(doc.epochs, hubId))
    }
  }

  /**
   * Wipes cached messages for every bot belonging to [hubId] and marks them signed out.
   * The Hub's session cookie is Hub-wide, so signing out or receiving 401 on one bot means
   * no widget for this Hub may keep private transcript lines. Always bumps [hubId]'s
   * invalidation epoch so concurrent in-flight 200 responses cannot overwrite the wipe.
   * When [botId] is provided and valid, ensures an explicit signed-out record exists for
   * `(hubId, botId)`. Returns `true` if any stored entry changed.
   */
  fun markHubSignedOut(hubId: String, botId: String? = null): Boolean {
    if (!Ids.isHub(hubId)) return false
    val validBot = botId?.takeIf { Ids.isBot(it) }
    synchronized(lock) {
      val doc = readDocument()
      val existing = doc.entries
      val signedOut =
        BotTranscript(null, null, signedOut = true, running = false, messages = emptyList())
      var changed = false
      var sawBot = false
      val updated = ArrayList<Entry>(existing.size + 1)
      for (entry in existing) {
        if (entry.hubId != hubId) {
          updated.add(entry)
          continue
        }
        if (entry.botId == validBot) sawBot = true
        if (entry.transcript != signedOut) {
          changed = true
          updated.add(Entry(entry.hubId, entry.botId, signedOut))
        } else {
          updated.add(entry)
        }
      }
      if (validBot != null && !sawBot) {
        updated.add(Entry(hubId, validBot, signedOut))
        while (updated.size > MAX_BOTS) updated.removeAt(0)
        changed = true
      }
      writeDocument(updated, bumpEpoch(doc.epochs, hubId))
      return changed
    }
  }

  private data class Entry(val hubId: String, val botId: String, val transcript: BotTranscript)

  private data class Document(
    val entries: List<Entry>,
    val epochs: LinkedHashMap<String, Long>,
  )

  private fun writeEntry(
    doc: Document,
    hubId: String,
    botId: String,
    transcript: BotTranscript,
  ) {
    val kept =
      doc.entries.filter { !(it.hubId == hubId && it.botId == botId) }.toMutableList()
    kept.add(Entry(hubId, botId, transcript))
    // The newest pair wins the head of the document; over the cap, the oldest goes.
    while (kept.size > MAX_BOTS) kept.removeAt(0)
    writeDocument(kept, doc.epochs)
  }

  private fun bumpEpoch(
    epochs: LinkedHashMap<String, Long>,
    hubId: String,
  ): LinkedHashMap<String, Long> {
    val next = LinkedHashMap<String, Long>(epochs.size + 1)
    for ((id, value) in epochs) {
      if (id != hubId) next[id] = value
    }
    val current = epochs[hubId] ?: 0L
    next[hubId] = if (current == Long.MAX_VALUE) 1L else current + 1L
    while (next.size > MAX_BOTS) {
      val oldest = next.keys.firstOrNull() ?: break
      next.remove(oldest)
    }
    return next
  }

  private fun readDocument(): Document {
    val text = store.get(KEY) ?: return Document(emptyList(), LinkedHashMap())
    val document = MiniJson.decode(text) as? Map<*, *> ?: return Document(emptyList(), LinkedHashMap())
    if ((document["version"] as? Long) != VERSION) return Document(emptyList(), LinkedHashMap())
    val epochs = LinkedHashMap<String, Long>()
    val rawEpochs = document["epochs"] as? Map<*, *>
    if (rawEpochs != null) {
      for ((rawId, rawValue) in rawEpochs) {
        if (epochs.size >= MAX_BOTS) break
        val id = rawId as? String ?: continue
        val value = rawValue as? Long ?: continue
        if (!Ids.isHub(id) || value <= 0L) continue
        epochs[id] = value
      }
    }
    val rows = document["transcripts"] as? List<*> ?: return Document(emptyList(), epochs)
    val result = ArrayList<Entry>(rows.size)
    for (row in rows) {
      if (result.size >= MAX_BOTS) break
      val map = row as? Map<*, *> ?: continue
      val hubId = map["hubId"] as? String ?: continue
      val botId = map["botId"] as? String ?: continue
      if (!Ids.isHub(hubId) || !Ids.isBot(botId)) continue
      val transcript = decode(map) ?: continue
      result.add(Entry(hubId, botId, transcript))
    }
    return Document(result, epochs)
  }

  private fun decode(map: Map<*, *>): BotTranscript? {
    val signedOut = map["signedOut"] as? Boolean ?: return null
    val running = map["running"] as? Boolean ?: return null
    val botName = map["botName"] as? String
    val rawConversation = map["conversationId"]
    if (rawConversation != null && rawConversation !is String) return null
    val rows = map["messages"] as? List<*> ?: return null
    val messages = ArrayList<StoredLine>(rows.size)
    for (row in rows) {
      if (messages.size >= MAX_MESSAGES) break
      val line = row as? Map<*, *> ?: continue
      val id = line["id"] as? String ?: continue
      val role = line["role"] as? String ?: continue
      if (role != "user" && role != "assistant") continue
      val text = (line["text"] as? String ?: continue).take(MAX_TEXT_CHARS)
      val at = line["at"] as? Long ?: continue
      messages.add(StoredLine(id, role, text, at))
    }
    return BotTranscript(botName, rawConversation as String?, signedOut, running, messages)
  }

  private fun writeDocument(entries: List<Entry>, epochs: Map<String, Long>) {
    val rows =
      entries.take(MAX_BOTS).map { entry ->
        linkedMapOf<String, Any?>(
          "hubId" to entry.hubId,
          "botId" to entry.botId,
          "botName" to entry.transcript.botName,
          "conversationId" to entry.transcript.conversationId,
          "signedOut" to entry.transcript.signedOut,
          "running" to entry.transcript.running,
          "messages" to
            // The newest lines are the ones a widget draws; past the cap the oldest go.
            entry.transcript.messages.takeLast(MAX_MESSAGES).map { line ->
              linkedMapOf<String, Any?>(
                "id" to line.id,
                "role" to line.role,
                "text" to line.text.take(MAX_TEXT_CHARS),
                "at" to line.at,
              )
            },
        )
      }
    val document =
      linkedMapOf<String, Any?>(
        "version" to VERSION,
        "epochs" to epochs,
        "transcripts" to rows,
      )
    store.put(KEY, MiniJson.encode(document))
  }
}
