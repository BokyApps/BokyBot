package dev.bokybot.app.core

/** Which bot one widget on the home screen shows (AA-05). */
data class WidgetState(val hubId: String, val botId: String)

/** What a widget should draw, after checking the bot is still cached. */
sealed interface WidgetTarget {
  /** The widget's bot, its Hub and the Hub's display name, ready to draw. */
  data class Bot(val hub: Hub, val bot: CachedBot) : WidgetTarget

  /** The Hub was removed, or its page stopped sending that bot. */
  data object Gone : WidgetTarget

  /** The widget was never configured, or its state did not decode. */
  data object Unset : WidgetTarget
}

/**
 * The per-widget target, one `{hubId, botId}` per app widget id (AA-05), persisted through a
 * [KeyValue] as one document.
 *
 * The state is only a pair of ids: the name, the avatar and the Hub name are read from
 * [BotCache] and [HubStore] on every draw, so a rename reaches a widget without touching
 * this store. A pair that no longer resolves is [WidgetTarget.Gone], never a stale label.
 */
class WidgetStore(private val store: KeyValue) {
  companion object {
    const val MAX_WIDGETS = 128

    private const val KEY = "widget.targets"
    private const val VERSION = 1L
  }

  fun load(widgetId: Int): WidgetState? = widgets()[widgetId]

  /** Saves the target for one widget id. A malformed id or widget id is refused. */
  fun save(widgetId: Int, hubId: String, botId: String): Boolean {
    if (widgetId <= 0 || !Ids.isHub(hubId) || !Ids.isBot(botId)) return false
    val all = widgets().toMutableMap()
    if (all.size >= MAX_WIDGETS && !all.containsKey(widgetId)) return false
    all[widgetId] = WidgetState(hubId, botId)
    write(all)
    return true
  }

  fun forget(widgetId: Int) {
    val all = widgets()
    if (!all.containsKey(widgetId)) return
    write(all - widgetId)
  }

  /** Forgets every widget of one Hub, as when the Hub is removed. */
  fun forgetHub(hubId: String) {
    val all = widgets()
    if (all.values.none { it.hubId == hubId }) return
    write(all.filterValues { it.hubId != hubId })
  }

  /** Every configured widget, so a Hub's change can reach all of its widgets. */
  fun widgets(): Map<Int, WidgetState> {
    val text = store.get(KEY) ?: return emptyMap()
    val document = MiniJson.decode(text) as? Map<*, *> ?: return emptyMap()
    if ((document["version"] as? Long) != VERSION) return emptyMap()
    val entries = document["widgets"] as? List<*> ?: return emptyMap()
    val result = LinkedHashMap<Int, WidgetState>(entries.size)
    for (entry in entries) {
      if (result.size >= MAX_WIDGETS) break
      val map = entry as? Map<*, *> ?: continue
      val widgetId = (map["widgetId"] as? Long)?.toInt() ?: continue
      val hubId = map["hubId"] as? String ?: continue
      val botId = map["botId"] as? String ?: continue
      if (widgetId <= 0 || result.containsKey(widgetId)) continue
      if (!Ids.isHub(hubId) || !Ids.isBot(botId)) continue
      result[widgetId] = WidgetState(hubId, botId)
    }
    return result
  }

  fun widgetsFor(hubId: String): Set<Int> =
    widgets().filterValues { it.hubId == hubId }.keys.toSet()

  /** Resolves a widget id against the Hub list and the cache, for the draw. */
  fun resolve(widgetId: Int, hubs: List<Hub>, cache: BotCache): WidgetTarget {
    val state = load(widgetId) ?: return WidgetTarget.Unset
    val hub = hubs.firstOrNull { it.id == state.hubId } ?: return WidgetTarget.Gone
    val bot = cache.find(hub.id, state.botId) ?: return WidgetTarget.Gone
    return WidgetTarget.Bot(hub, bot)
  }

  private fun write(all: Map<Int, WidgetState>) {
    val entries =
      all.entries
        .sortedBy { it.key }
        .take(MAX_WIDGETS)
        .map { (widgetId, state) ->
          linkedMapOf<String, Any?>(
            "widgetId" to widgetId.toLong(),
            "hubId" to state.hubId,
            "botId" to state.botId,
          )
        }
    val document = linkedMapOf<String, Any?>("version" to VERSION, "widgets" to entries)
    store.put(KEY, MiniJson.encode(document))
  }
}
