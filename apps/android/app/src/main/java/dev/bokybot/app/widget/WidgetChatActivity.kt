package dev.bokybot.app.widget

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.widget.doAfterTextChanged
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.MainActivity
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.R
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.Login
import dev.bokybot.app.security.HubSecrets
import java.security.SecureRandom
import java.util.concurrent.Executors

/**
 * The widget's chat overlay (AA-09): a floating card over the home screen, with the bot's
 * newest messages and a composer. A home-screen `RemoteViews` layout cannot host an
 * editable `EditText`, so this activity is where typing happens.
 *
 * The Hub's session Bearer token is read from the Keystore-backed [HubSecrets] store, so
 * nothing here stores or logs credentials. The POST carries `Authorization: Bearer <token>`
 * and `X-Boky-Widget: 1`, and a reply arrives by polling GET until the Hub says no run is
 * going. Every transcript change is cached in [WidgetTranscriptStore] and pushed to the
 * home-screen widget.
 */
class WidgetChatActivity : AppCompatActivity() {
  companion object {
    /** The Hub whose bot this is (`MainActivity.EXTRA_HUB_ID`). */
    const val EXTRA_HUB_ID = "dev.bokybot.app.extra.HUB_ID"

    /** The bot to chat with (a `dev.bokybot.app.widget.FavouriteBotWidget` target). */
    const val EXTRA_BOT_ID = "dev.bokybot.app.extra.BOT_ID"

    /** The widget this card was opened from, so its transcript can be redrawn. */
    const val EXTRA_WIDGET_ID = "dev.bokybot.app.extra.WIDGET_ID"

    private const val POLL_INTERVAL_MS = 1_500L
    private const val POLL_TIMEOUT_MS = 90_000L
  }

  private val io = Executors.newSingleThreadExecutor()
  private val main = Handler(Looper.getMainLooper())
  private val random = SecureRandom()

  /** Review round 1: the draft's id bookkeeping, so a retry of the same words dedupes. */
  private val tracker = DraftTracker { HubStore.randomId(random) }

  /** A send is on the wire: the composer is locked until its answer. */
  private var sending = false

  private lateinit var hub: Hub
  private var botId: String? = null
  private var widgetId: Int = 0
  private var client: WidgetChatClient? = null
  private var adapter: LinesAdapter? = null
  private var thinking: View? = null
  private var errorText: TextView? = null
  private var signIn: Button? = null
  private var input: EditText? = null
  private var pollStartedAt = 0L

  private class Line(val sender: String, val text: String, val mine: Boolean)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setContentView(R.layout.activity_widget_chat)
    widgetId = intent.getIntExtra(EXTRA_WIDGET_ID, 0)
    botId = intent.getStringExtra(EXTRA_BOT_ID)?.takeIf { it.isNotEmpty() }
    val hubs = HubStore(PrefsKeyValue(this), BuildConfig.DEBUG).list()
    hub = intent.getStringExtra(EXTRA_HUB_ID)?.let { id -> hubs.firstOrNull { it.id == id } }
      ?: run {
        finish()
        return
      }
    val botId = botId
    if (botId == null || WidgetStores.bots(this).find(hub.id, botId) == null) {
      finish()
      return
    }

    val avatar = findViewById<ImageView>(R.id.widget_chat_avatar)
    val title = findViewById<TextView>(R.id.widget_chat_title)
    val bot = WidgetStores.bots(this).find(hub.id, botId)
    title.text = bot?.name ?: botId
    val bitmap = bot?.avatarFile?.let { AvatarImages.load(it) }
    avatar.setImageBitmap(
      bitmap?.let { AvatarImages.circle(it) } ?: AvatarImages.initial(this, title.text.toString()),
    )

    adapter = LinesAdapter()
    findViewById<RecyclerView>(R.id.widget_chat_list).apply {
      layoutManager = LinearLayoutManager(this@WidgetChatActivity)
      adapter = this@WidgetChatActivity.adapter
    }
    thinking = findViewById(R.id.widget_chat_thinking)
    errorText = findViewById(R.id.widget_chat_error)
    signIn = findViewById(R.id.widget_chat_sign_in)
    input = findViewById(R.id.widget_chat_input)
    // Review round 2: the person's own edit breaks the retry chain — typing B, or
    // clearing, and then typing A again is a new message with a fresh id, never a
    // dedupe of the one that was never answered. The composer is locked while a send is
    // in flight, and the one other programmatic change (the clear after an acknowledged
    // send) is preceded by succeed(), so this listener only ever sees a person's edit.
    input?.doAfterTextChanged {
      if (sending) return@doAfterTextChanged
      tracker.clear()
    }

    findViewById<View>(R.id.widget_chat_open_full).setOnClickListener { openFullChat(botId) }
    findViewById<View>(R.id.widget_chat_close).setOnClickListener { finish() }
    findViewById<ImageButton>(R.id.widget_chat_send).setOnClickListener { send() }
    findViewById<View>(R.id.widget_chat_root).setOnClickListener { finish() }
    // The card itself consumes taps (clickable in the layout), so only the dimmed area
    // around it closes the overlay.

    // The Hub's address is already canonical (it came from the Hub list), but the client
    // re-validates it: a release build refuses cleartext, and nothing here ever rebuilds a
    // URL from an intent's extras.
    val sessionToken = sessionToken()
    client = WidgetChatClient(hub.origin, sessionToken, WidgetHttpConnection(), BuildConfig.DEBUG)
    if (client?.valid != true) {
      say(getString(R.string.widget_chat_refused))
      return
    }
    if (!Login.isValidToken(sessionToken)) {
      render(WidgetChatClient.ChatState.SignedOut)
      return
    }
    fetch()
  }

  override fun onDestroy() {
    main.removeCallbacksAndMessages(null)
    io.shutdownNow()
    super.onDestroy()
  }

  /** The Hub's encrypted session token from [HubSecrets]. */
  private fun sessionToken(): String? = HubSecrets.get(this).getSessionToken(hub.id)

  private fun currentClient(): WidgetChatClient? {
    val token = sessionToken() ?: return null
    val created = WidgetChatClient(hub.origin, token, WidgetHttpConnection(), BuildConfig.DEBUG)
    client = created
    return created.takeIf { it.valid }
  }

  private fun transcriptStore(): WidgetTranscriptStore =
    WidgetStores.transcripts(this)

  private fun hubStillExists(): Boolean =
    HubStore(PrefsKeyValue(this), BuildConfig.DEBUG).list().any { it.id == hub.id }

  /** Reads the Hub's answer into the cache, the list and the home-screen widget. */
  private fun fetch() {
    val botId = botId ?: return
    if (!hubStillExists()) {
      finish()
      return
    }
    val client = currentClient()
    if (client == null) {
      render(WidgetChatClient.ChatState.SignedOut)
      return
    }
    val epoch = transcriptStore().epoch(hub.id)
    io.execute {
      val state = client.fetch(botId)
      main.post {
        if (isFinishing || isDestroyed) return@post
        render(state, epoch)
      }
    }
  }

  private fun render(state: WidgetChatClient.ChatState, expectedEpoch: Long? = null) {
    val botId = botId ?: return
    when (state) {
      is WidgetChatClient.ChatState.Chat -> {
        if (!hubStillExists()) {
          finish()
          return
        }
        if (!Login.isValidToken(sessionToken())) {
          render(WidgetChatClient.ChatState.SignedOut)
          return
        }
        val transcript =
          BotTranscript(
            botName = state.botName,
            conversationId = state.conversationId,
            signedOut = false,
            running = state.running,
            messages = state.messages.map { m ->
              StoredLine(m.id, m.role, m.text, m.at)
            },
          )
        val epoch = expectedEpoch ?: transcriptStore().epoch(hub.id)
        if (!transcriptStore().saveIfCurrent(hub.id, botId, epoch, transcript)) {
          // Concurrent sign-out or Hub removal bumped the epoch while this fetch was in flight;
          // do not overwrite the wipe, restore stale lines, or redraw the home widget.
          if (!hubStillExists()) {
            finish()
          } else if (
            transcriptStore().transcript(hub.id, botId)?.signedOut == true ||
            !Login.isValidToken(sessionToken())
          ) {
            showSignedOutUi()
          }
          return
        }
        thinking?.visibility = if (state.running) View.VISIBLE else View.GONE
        errorText?.visibility = View.GONE
        signIn?.visibility = View.GONE
        showLines(state.messages.map { it.toLine() })
        if (state.running) {
          // A run is going: keep polling until the Hub says it is done, with a bound so a
          // card left open never polls forever.
          if (pollStartedAt == 0L) pollStartedAt = System.currentTimeMillis()
          scheduleNextPoll()
        } else {
          pollStartedAt = 0L
        }
        redrawHomeWidget(botId)
      }
      WidgetChatClient.ChatState.SignedOut -> {
        if (!hubStillExists()) {
          finish()
          return
        }
        // Review round 1 + SEC-G5: a 401 or missing token wipes every bot's cached
        // transcript for this Hub — the session is Hub-wide, so neither this card nor
        // any other widget for this Hub may keep private words once the session is gone.
        HubSecrets.get(this).clearSessionToken(hub.id)
        transcriptStore().markHubSignedOut(hub.id, botId)
        FavouriteBotWidget.updateHub(this, hub.id)
        showSignedOutUi()
      }
      WidgetChatClient.ChatState.Missing,
      WidgetChatClient.ChatState.Unusable,
      -> {
        if (!hubStillExists()) {
          finish()
          return
        }
        if (!Login.isValidToken(sessionToken())) {
          render(WidgetChatClient.ChatState.SignedOut)
          return
        }
        if (expectedEpoch != null && transcriptStore().epoch(hub.id) != expectedEpoch) {
          if (transcriptStore().transcript(hub.id, botId)?.signedOut == true) {
            showSignedOutUi()
          }
          return
        }
        say(getString(R.string.widget_chat_unreachable, hub.name))
        showLines(cachedLines().map { it.toLine() })
        redrawHomeWidget(botId)
      }
    }
  }

  private fun showSignedOutUi() {
    thinking?.visibility = View.GONE
    showLines(emptyList())
    val button = signIn ?: return
    button.text = getString(R.string.widget_chat_sign_in_button, hub.name)
    button.visibility = View.VISIBLE
    button.setOnClickListener {
      startActivity(
        Intent(this, MainActivity::class.java)
          .putExtra(MainActivity.EXTRA_HUB_ID, hub.id)
          .putExtra(MainActivity.EXTRA_SIGN_IN, true)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
      )
      finish()
    }
  }

  private fun cachedLines(): List<StoredLine> {
    val botId = botId ?: return emptyList()
    return transcriptStore().transcript(hub.id, botId)?.messages ?: emptyList()
  }

  private fun showLines(lines: List<Line>) {
    adapter?.submit(lines)
    val list = findViewById<RecyclerView>(R.id.widget_chat_list)
    val count = adapter?.itemCount ?: 0
    if (count > 0) list.scrollToPosition(count - 1)
  }

  /** The chat reads top-down like the chat page: oldest first, newest at the bottom. */
  private fun WidgetChatClient.Message.toLine(): Line =
    Line(
      if (role == "user") getString(R.string.widget_chat_you) else title(),
      text,
      role == "user",
    )

  private fun StoredLine.toLine(): Line =
    Line(
      if (role == "user") getString(R.string.widget_chat_you) else title(),
      text,
      role == "user",
    )

  private fun title(): String =
    findViewById<TextView>(R.id.widget_chat_title).text.toString()

  private fun say(message: String) {
    val view = errorText ?: return
    view.text = message
    view.visibility = View.VISIBLE
  }

  private fun send() {
    val botId = botId ?: return
    val view = input ?: return
    val text = view.text?.toString() ?: return
    if (text.isBlank() || sending) return
    if (!hubStillExists()) {
      finish()
      return
    }
    val client = currentClient()
    if (client == null) {
      render(WidgetChatClient.ChatState.SignedOut)
      return
    }
    // Review round 1: the draft survives until the Hub acknowledges the send, and a retry
    // of the same words reuses the same client id, so an uncertain send can never double.
    val trimmed = text.trim()
    val clientMessageId = tracker.begin(trimmed)
    val epoch = transcriptStore().epoch(hub.id)
    sending = true
    view.isEnabled = false
    findViewById<ImageButton>(R.id.widget_chat_send).isEnabled = false
    errorText?.visibility = View.GONE
    thinking?.visibility = View.VISIBLE
    // The optimistic bubble: the person's words appear at once; it is removed again if
    // the send fails and the words return to the composer.
    val optimistic =
      Line(
        getString(R.string.widget_chat_you),
        trimmed,
        true,
      )
    adapter?.append(optimistic)
    io.execute {
      val result = client.send(botId, text, clientMessageId)
      main.post {
        if (isFinishing || isDestroyed) return@post
        sending = false
        view.isEnabled = true
        findViewById<ImageButton>(R.id.widget_chat_send).isEnabled = true
        when (result) {
          is WidgetChatClient.SendResult.Sent -> {
            // Acknowledged: the words are on their way; the composer starts clean.
            tracker.succeed()
            view.setText("")
            if (!hubStillExists()) {
              finish()
              return@post
            }
            if (!Login.isValidToken(sessionToken())) {
              adapter?.remove(optimistic)
              render(WidgetChatClient.ChatState.SignedOut)
              return@post
            }
            if (!storeOptimistic(trimmed, epoch)) {
              adapter?.remove(optimistic)
              thinking?.visibility = View.GONE
              if (!hubStillExists()) {
                finish()
              } else if (transcriptStore().transcript(hub.id, botId)?.signedOut == true) {
                showSignedOutUi()
              }
              return@post
            }
            fetch()
          }
          // A refusal the person can act on: the bubble goes, the draft stays.
          WidgetChatClient.SendResult.SignedOut -> {
            adapter?.remove(optimistic)
            thinking?.visibility = View.GONE
            render(WidgetChatClient.ChatState.SignedOut)
          }
          WidgetChatClient.SendResult.Busy -> {
            adapter?.remove(optimistic)
            thinking?.visibility = View.GONE
            say(getString(R.string.widget_chat_busy))
          }
          else -> {
            // Network or refused: the draft is untouched in the composer, and the
            // tracker keeps the id so a retry of the same words dedupes on the Hub.
            adapter?.remove(optimistic)
            thinking?.visibility = View.GONE
            say(getString(R.string.widget_chat_send_failed))
          }
        }
      }
    }
  }

  /** Keeps the person's own words on the home-screen widget even before the poll lands. */
  private fun storeOptimistic(text: String, expectedEpoch: Long): Boolean {
    val botId = botId ?: return false
    val store = transcriptStore()
    val cached = store.transcript(hub.id, botId)
    val lines = ArrayList(cached?.messages ?: emptyList())
    lines.add(
      StoredLine(
        "msg_${HubStore.randomId(random)}",
        "user",
        text,
        System.currentTimeMillis(),
      ),
    )
    val saved =
      store.saveIfCurrent(
        hub.id,
        botId,
        expectedEpoch,
        BotTranscript(
          botName = cached?.botName,
          conversationId = cached?.conversationId,
          signedOut = false,
          running = true,
          messages = lines.takeLast(WidgetTranscriptStore.MAX_MESSAGES),
        ),
      )
    if (!saved) return false
    redrawHomeWidget(botId)
    return true
  }

  /** One more poll, unless the run has taken implausibly long (the widget gives up). */
  private fun scheduleNextPoll() {
    if (System.currentTimeMillis() - pollStartedAt > POLL_TIMEOUT_MS) {
      thinking?.visibility = View.GONE
      return
    }
    main.postDelayed({ fetch() }, POLL_INTERVAL_MS)
  }

  private fun redrawHomeWidget(botId: String) {
    if (widgetId > 0) FavouriteBotWidget.update(this, widgetId)
    else FavouriteBotWidget.updateHub(this, hub.id)
  }

  private fun openFullChat(botId: String) {
    val fragment = DeepLink.bot(botId) ?: return
    startActivity(
      Intent(this, MainActivity::class.java)
        .putExtra(MainActivity.EXTRA_HUB_ID, hub.id)
        .putExtra(MainActivity.EXTRA_FRAGMENT, fragment)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
    )
    finish()
  }

  /** The overlay's transcript: oldest first, newest at the bottom, like the chat page. */
  private inner class LinesAdapter : RecyclerView.Adapter<LinesAdapter.Holder>() {
    private val lines = ArrayList<Line>()

    fun submit(next: List<Line>) {
      lines.clear()
      lines.addAll(next)
      notifyDataSetChanged()
    }

    fun append(line: Line) {
      lines.add(line)
      notifyItemInserted(lines.size - 1)
    }

    /** Takes back an optimistic bubble whose send failed; the words return to the composer. */
    fun remove(line: Line) {
      val index = lines.indexOfLast { it === line }
      if (index < 0) return
      lines.removeAt(index)
      notifyItemRemoved(index)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder =
      Holder(
        LayoutInflater.from(parent.context)
          .inflate(R.layout.item_widget_chat_message, parent, false),
      )

    override fun onBindViewHolder(holder: Holder, position: Int) {
      val line = lines[position] ?: return
      holder.bind(line)
    }

    override fun getItemCount(): Int = lines.size

    inner class Holder(view: View) : RecyclerView.ViewHolder(view) {
      private val sender: TextView = view.findViewById(R.id.message_sender)
      private val text: TextView = view.findViewById(R.id.message_text)

      fun bind(line: Line) {
        sender.text = line.sender
        text.text = line.text
      }
    }
  }
}
