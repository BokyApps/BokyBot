package dev.bokybot.app.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.appbar.MaterialToolbar
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.HubListActivity
import dev.bokybot.app.Insets
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.R
import dev.bokybot.app.core.BotCache
import dev.bokybot.app.core.CachedBot
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore

/**
 * The widget's configure activity (AA-05): every cached bot, grouped by Hub, so a widget
 * added from the launcher's picker can name its bot. The page's own "Add to home screen"
 * uses `widget.pin` and never lands here.
 *
 * The incoming widget id is untrusted, even though only the launcher sends the action: it
 * is accepted only when [AppWidgetManager.getAppWidgetInfo] says that id is one of this
 * app's widgets. Anything else finishes with `RESULT_CANCELED`, so a forged start cannot
 * conjure a widget or write another widget's state.
 */
class WidgetConfigActivity : AppCompatActivity() {
  companion object {
    /** How large the list's avatar bitmap is decoded and drawn. */
    private const val AVATAR_DP = 40

    private const val TYPE_HEADER = 0

    private const val TYPE_BOT = 1
  }

  private var widgetId = AppWidgetManager.INVALID_APPWIDGET_ID

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // A configure activity that is backed out of must not add the widget.
    setResult(RESULT_CANCELED)
    setContentView(R.layout.activity_widget_config)
    Insets.applyEdgeToEdge(this, findViewById(R.id.root))

    widgetId = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
    if (!ownsWidget()) {
      finish()
      return
    }

    findViewById<MaterialToolbar>(R.id.toolbar).setNavigationOnClickListener { finish() }

    val cache = WidgetStores.bots(this)
    val hubs = HubStore(PrefsKeyValue(this), BuildConfig.DEBUG).list()
    val items = rows(hubs, cache)

    val empty = findViewById<View>(R.id.empty_state)
    val list = findViewById<RecyclerView>(R.id.bot_list)
    if (items.isEmpty()) {
      empty.visibility = View.VISIBLE
      list.visibility = View.GONE
      findViewById<View>(R.id.open_hubs).setOnClickListener {
        startActivity(Intent(this, HubListActivity::class.java))
        finish()
      }
      return
    }
    list.layoutManager = LinearLayoutManager(this)
    list.adapter = BotAdapter(items) { hub, bot -> pick(hub, bot) }
  }

  private fun ownsWidget(): Boolean {
    if (widgetId <= 0) return false
    val info = AppWidgetManager.getInstance(this).getAppWidgetInfo(widgetId) ?: return false
    return info.provider == ComponentName(this, FavouriteBotWidget::class.java)
  }

  private fun rows(hubs: List<Hub>, cache: BotCache): List<Row> {
    val rows = ArrayList<Row>()
    for (hub in hubs) {
      val bots = cache.list(hub.id)
      if (bots.isEmpty()) continue
      rows.add(Row.Header(hub))
      bots.forEach { rows.add(Row.BotRow(hub, it)) }
    }
    return rows
  }

  private fun pick(hub: Hub, bot: CachedBot) {
    if (!WidgetStores.widgets(this).save(widgetId, hub.id, bot.id)) {
      finish()
      return
    }
    FavouriteBotWidget.update(this, widgetId)
    setResult(
      RESULT_OK,
      Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId),
    )
    finish()
  }

  private sealed interface Row {
    data class Header(val hub: Hub) : Row

    data class BotRow(val hub: Hub, val bot: CachedBot) : Row
  }

  private inner class BotAdapter(
    private val rows: List<Row>,
    private val onPick: (Hub, CachedBot) -> Unit,
  ) : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
    override fun getItemCount(): Int = rows.size

    override fun getItemViewType(position: Int): Int =
      when (rows[position]) {
        is Row.Header -> TYPE_HEADER
        is Row.BotRow -> TYPE_BOT
      }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
      val inflater = LayoutInflater.from(parent.context)
      return if (viewType == TYPE_HEADER) {
        HeaderHolder(inflater.inflate(R.layout.item_widget_hub_header, parent, false))
      } else {
        BotHolder(inflater.inflate(R.layout.item_widget_bot, parent, false))
      }
    }

    override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
      when (val row = rows[position]) {
        is Row.Header -> (holder as HeaderHolder).bind(row.hub)
        is Row.BotRow -> (holder as BotHolder).bind(row.hub, row.bot)
      }
    }

    private inner class HeaderHolder(view: View) : RecyclerView.ViewHolder(view) {
      private val header: TextView = view.findViewById(R.id.hub_header)

      fun bind(hub: Hub) {
        header.text = hub.name
      }
    }

    private inner class BotHolder(view: View) : RecyclerView.ViewHolder(view) {
      private val avatar: ImageView = view.findViewById(R.id.bot_avatar)
      private val name: TextView = view.findViewById(R.id.bot_name)
      private val hub: TextView = view.findViewById(R.id.bot_hub)

      init {
        view.setOnClickListener {
          val position = bindingAdapterPosition
          if (position == RecyclerView.NO_POSITION) return@setOnClickListener
          val row = rows[position]
          if (row is Row.BotRow) onPick(row.hub, row.bot)
        }
      }

      fun bind(hub: Hub, bot: CachedBot) {
        name.text = bot.name
        this.hub.text = hub.name
        val density = itemView.resources.displayMetrics.density
        val size = (AVATAR_DP * density).toInt().coerceAtLeast(1)
        val bitmap = AvatarImages.load(bot.avatarFile, size)
        avatar.setImageBitmap(
          if (bitmap != null) AvatarImages.circle(bitmap, size) else AvatarImages.initial(itemView.context, bot.name, size),
        )
        avatar.contentDescription = bot.name
      }
    }
  }
}
