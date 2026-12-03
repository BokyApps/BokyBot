package dev.bokybot.app

import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.PopupMenu
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.ListAdapter
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.appbar.MaterialToolbar
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import dev.bokybot.app.core.AddResult
import dev.bokybot.app.core.BotCache
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.Login
import dev.bokybot.app.push.Notifier
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.widget.BotShortcuts
import dev.bokybot.app.widget.FavouriteBotWidget
import dev.bokybot.app.widget.WidgetStores

/**
 * The launcher screen (AA-01): the Hubs this phone knows. With one Hub the app opens it
 * straight away and Back at its root returns here; with several this is the picker. Adding
 * uses the same https-only validation as the store, so a Hub list can never hold an origin
 * the WebView lock would not accept.
 */
class HubListActivity : AppCompatActivity() {
  private lateinit var store: HubStore
  private lateinit var botCache: BotCache
  private lateinit var adapter: HubAdapter
  private lateinit var empty: View
  private lateinit var list: RecyclerView

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setContentView(R.layout.activity_hub_list)
    Insets.applyEdgeToEdge(this, findViewById(R.id.root))

    store = HubStore(PrefsKeyValue(this), BuildConfig.DEBUG)
    botCache = WidgetStores.bots(this)
    empty = findViewById(R.id.empty_state)
    list = findViewById(R.id.hub_list)
    adapter = HubAdapter(onOpen = { openHub(it) }, onMenu = { hub, anchor -> showHubMenu(hub, anchor) })
    list.layoutManager = LinearLayoutManager(this)
    list.adapter = adapter

    findViewById<View>(R.id.add_hub).setOnClickListener { showAddDialog() }
    findViewById<MaterialToolbar>(R.id.toolbar).setOnMenuItemClickListener { item ->
      if (item.itemId == R.id.action_signin) {
        signIn()
        true
      } else {
        false
      }
    }

    refresh()
    // AA-01: one Hub opens on a launcher start; the list stays underneath so Back returns
    // to it. A recreate (rotation, process death) and a Back from the Hub do not re-open it.
    if (savedInstanceState == null && isLauncherLaunch()) {
      val hubs = store.list()
      if (hubs.size == 1) openHub(hubs[0])
    }
  }

  override fun onResume() {
    super.onResume()
    if (::adapter.isInitialized) refresh()
  }

  private fun isLauncherLaunch(): Boolean =
    intent?.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)

  private fun refresh() {
    val hubs = store.list()
    adapter.submitList(hubs)
    empty.visibility = if (hubs.isEmpty()) View.VISIBLE else View.GONE
  }

  private fun openHub(hub: Hub, signIn: Boolean = false) {
    store.setLastOpened(hub.id)
    val intent =
      Intent(this, HubActivity::class.java).putExtra(HubActivity.EXTRA_HUB_ID, hub.id)
    if (signIn) intent.putExtra(HubActivity.EXTRA_SIGN_IN, true)
    startActivity(intent)
  }

  private fun showAddDialog() {
    val view = layoutInflater.inflate(R.layout.dialog_add_hub, null)
    val urlLayout = view.findViewById<TextInputLayout>(R.id.url_layout)
    val url = view.findViewById<TextInputEditText>(R.id.url)
    val name = view.findViewById<TextInputEditText>(R.id.name)

    val dialog =
      MaterialAlertDialogBuilder(this)
        .setTitle(R.string.add_hub)
        .setView(view)
        .setNegativeButton(R.string.cancel, null)
        .setPositiveButton(R.string.save, null)
        .create()
    dialog.setOnShowListener {
      dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        urlLayout.error = null
        when (val result = store.add(url.text?.toString().orEmpty(), name.text?.toString().orEmpty())) {
          is AddResult.Added -> {
            dialog.dismiss()
            refresh()
          }
          AddResult.Duplicate -> urlLayout.error = getString(R.string.hub_duplicate_error)
          AddResult.SameHost -> urlLayout.error = getString(R.string.hub_same_host_error)
          AddResult.Full -> urlLayout.error = getString(R.string.hub_limit_error)
          is AddResult.InvalidUrl -> urlLayout.error = getString(R.string.hub_address_error)
        }
      }
    }
    dialog.show()
    url.requestFocus()
  }

  private fun showHubMenu(hub: Hub, anchor: View) {
    val popup = PopupMenu(this, anchor)
    popup.menuInflater.inflate(R.menu.menu_hub_row, popup.menu)
    popup.setOnMenuItemClickListener { item ->
      when (item.itemId) {
        R.id.action_rename -> {
          showRenameDialog(hub)
          true
        }
        R.id.action_remove -> {
          confirmRemove(hub)
          true
        }
        else -> false
      }
    }
    popup.show()
  }

  private fun showRenameDialog(hub: Hub) {
    val input =
      TextInputEditText(this).apply {
        setText(hub.name)
        setSelection(text?.length ?: 0)
      }
    val layout =
      TextInputLayout(this).apply {
        hint = getString(R.string.hub_name)
        addView(input)
      }
    val container =
      FrameLayout(this).apply {
        val padding = dp(24)
        setPadding(padding, dp(8), padding, 0)
        addView(layout)
      }
    val dialog =
      MaterialAlertDialogBuilder(this)
        .setTitle(R.string.rename_hub)
        .setView(container)
        .setNegativeButton(R.string.cancel, null)
        .setPositiveButton(R.string.save, null)
        .create()
    dialog.setOnShowListener {
      dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        layout.error = null
        if (store.rename(hub.id, input.text?.toString().orEmpty())) {
          dialog.dismiss()
          refresh()
          // AA-05: a home-screen widget draws the Hub's name, so it is redrawn too.
          FavouriteBotWidget.updateAll(this)
        } else {
          layout.error = getString(R.string.hub_name_required)
        }
      }
    }
    dialog.show()
    input.requestFocus()
  }

  private fun confirmRemove(hub: Hub) {
    MaterialAlertDialogBuilder(this)
      .setTitle(getString(R.string.remove_hub, hub.name))
      .setMessage(R.string.remove_hub_body)
      .setNegativeButton(R.string.cancel, null)
      .setPositiveButton(R.string.remove) { _, _ -> removeHub(hub) }
      .show()
  }

  private fun removeHub(hub: Hub) {
    // AA-04: a removed Hub must stop receiving pushes and lose its notices, before the
    // cookies go, because the distributor needs no session to answer.
    PushRegistry.unregister(this, hub)
    Notifier(this).cancelHub(hub)
    // AA-06: a share staged for this Hub can never be delivered now; its files go too.
    PendingShares.drop(hub.id)
    PendingSignIn(this).clearIfHub(hub.id)
    clearCookies(hub.origin)
    WebStorage.getInstance().deleteOrigin(hub.origin)
    store.remove(hub.id)
    // AA-05/AA-09: the Hub's bot cache, avatars, cached transcripts, widget targets and
    // shortcuts go with it, so no private chat lines survive Hub removal.
    botCache.clear(hub.id)
    WidgetStores.transcripts(this).forgetHub(hub.id)
    WidgetStores.widgets(this).forgetHub(hub.id)
    BotShortcuts(this).clear(hub.id)
    FavouriteBotWidget.updateAll(this)
    refresh()
  }

  /**
   * Removes the Hub's cookies and page storage. `CookieManager` has no clear-origin
   * call, so each cookie the jar names for the origin is expired, and the session cookie
   * with it even if the jar hides it (`HttpOnly`).
   */
  private fun clearCookies(origin: String) {
    val manager = CookieManager.getInstance()
    val existing = manager.getCookie(origin)
    if (!existing.isNullOrEmpty()) {
      for (part in existing.split(";")) {
        val name = part.substringBefore('=').trim()
        if (name.isEmpty()) continue
        manager.setCookie(
          origin,
          "$name=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
        )
      }
    }
    manager.setCookie(origin, "${Login.SESSION_COOKIE}=; Path=/; Max-Age=0")
    manager.flush()
  }

  private fun signIn() {
    val hubs = store.list()
    when {
      hubs.isEmpty() -> toast(getString(R.string.no_hub))
      hubs.size == 1 -> openHub(hubs[0], signIn = true)
      else -> {
        val names = hubs.map { "${it.name} (${it.origin})" }.toTypedArray()
        MaterialAlertDialogBuilder(this)
          .setTitle(R.string.choose_hub)
          .setItems(names) { _, which ->
            hubs.getOrNull(which)?.let { openHub(it, signIn = true) }
          }
          .setNegativeButton(R.string.cancel, null)
          .show()
      }
    }
  }

  private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

  private fun toast(message: String) {
    Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
  }

  private class HubAdapter(
    private val onOpen: (Hub) -> Unit,
    private val onMenu: (Hub, View) -> Unit,
  ) : ListAdapter<Hub, HubAdapter.Holder>(Diff) {
    private object Diff : DiffUtil.ItemCallback<Hub>() {
      override fun areItemsTheSame(oldItem: Hub, newItem: Hub): Boolean = oldItem.id == newItem.id

      override fun areContentsTheSame(oldItem: Hub, newItem: Hub): Boolean = oldItem == newItem
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder =
      Holder(LayoutInflater.from(parent.context).inflate(R.layout.item_hub, parent, false))

    override fun onBindViewHolder(holder: Holder, position: Int) = holder.bind(getItem(position))

    inner class Holder(view: View) : RecyclerView.ViewHolder(view) {
      private val name: TextView = view.findViewById(R.id.hub_name)
      private val origin: TextView = view.findViewById(R.id.hub_origin)
      private val menu: View = view.findViewById(R.id.hub_menu)

      init {
        view.setOnClickListener { withHub { onOpen(it) } }
        view.setOnLongClickListener {
          withHub { onMenu(it, menu) }
          true
        }
        menu.setOnClickListener { withHub { onMenu(it, menu) } }
      }

      fun bind(hub: Hub) {
        name.text = hub.name
        origin.text = hub.origin
      }

      private fun withHub(action: (Hub) -> Unit) {
        val position = bindingAdapterPosition
        if (position != RecyclerView.NO_POSITION) action(getItem(position))
      }
    }
  }
}
