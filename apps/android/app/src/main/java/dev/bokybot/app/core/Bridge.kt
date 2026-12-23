package dev.bokybot.app.core

import java.util.Base64
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener

/**
 * The page ↔ native bridge, `BokyAndroid` version 1 (AA-01; `docs/design/android-app.md`).
 *
 * The page is remote content, so every field is untrusted: a message larger than
 * [Bridge.MAX_MESSAGE_BYTES], with a bad id, a bad avatar or an unknown shape is [Invalid],
 * and the caller drops it without a reply. Unknown *types* are [Unknown] and ignored, so a
 * later UI can speak first to an older app.
 */
sealed interface BridgeMessage {
  data object Hello : BridgeMessage

  data object Signin : BridgeMessage

  /** Step-up passkey re-auth via Custom Tab (`/app/login?reauth=1`) without reloading the WebView. */
  data object Reauth : BridgeMessage

  data object PushUnregister : BridgeMessage

  /** The page's `push.register`: the Hub's VAPID public key, already validated (AA-04). */
  data class PushRegister(val vapidKey: String) : BridgeMessage

  data object ShareReady : BridgeMessage

  data class Bots(val bots: List<BotInfo>) : BridgeMessage

  data class WidgetPin(val botId: String) : BridgeMessage

  /** `phoneControls.open`: the page asks for the native Phone Controls screen. */
  data object PhoneControlsOpen : BridgeMessage

  /** `theme.changed`: the page notifies the shell of its active theme backdrop and polarity. */
  data class ThemeChanged(
    val bgHex: String,
    val surfaceHex: String,
    val isDark: Boolean,
  ) : BridgeMessage

  /**
   * `conversation.active`: the page reports which conversation is visibly open in the foreground
   * (`null` when the user leaves the conversation, opens Settings/drawer, or backgrounds the page).
   * Native suppresses incoming notifications for that conversation and immediately clears any
   * existing notification for it.
   */
  data class ConversationActive(
    val conversationId: String?,
  ) : BridgeMessage

  /**
   * `notifications.clear`: the page asks native to immediately clear matching conversation or
   * approval notifications on this device (zero-latency local sync alongside Hub event sync).
   */
  data class NotificationsClear(
    val conversationId: String? = null,
    val approvalId: String? = null,
    val secretRequestId: String? = null,
    val browserHelpId: String? = null,
    val desktopHelpId: String? = null,
    val scope: String? = null,
  ) : BridgeMessage

  /** A well-formed message of a type this version does not know. Ignored, not an error. */
  data object Unknown : BridgeMessage

  /** Malformed, oversized or a bad field. Dropped without a reply. */
  data object Invalid : BridgeMessage
}

object Bridge {
  const val NAME = "BokyAndroid"
  const val VERSION = 1

  /** Every page → native message except shares (shares are AA-06 and get their own cap). */
  const val MAX_MESSAGE_BYTES = 64 * 1024
  const val MAX_BOTS = 64
  const val MAX_NAME = 80
  const val MAX_AVATAR_BYTES = 48 * 1024

  /**
   * What this version implements. Advertising a feature before it exists would make the
   * page wait for a reply that never comes. `phoneControls` tells the page it may offer a
   * "Phone controls" entry that calls `window.BokyAndroid.openPhoneControls()`.
   */
  val FEATURES = listOf("push", "signin", "reauth", "open", "widget", "share", "phoneControls", "notifications")

  /** The `push.error` reasons the design allows. Anything else is reported as `failed`. */
  val PUSH_ERROR_REASONS = setOf("no_distributor", "permission_denied", "failed")

  /** The `reauth.result` error reasons the page expects. Anything else is normalized to `failed`. */
  val REAUTH_ERROR_REASONS = setOf("cancelled", "invalid", "unavailable", "network", "failed")

  /**
   * Injected at document start into the Hub's top frame only (pinned to the Hub origin by
   * `WebViewCompat.addDocumentStartJavaScript`). It adds a convenience method on the
   * `BokyAndroid` object the WebMessageListener installed; it carries no data of its own.
   */
  const val DOCUMENT_START_SCRIPT =
    "(function(){try{if(window===window.top&&window.BokyAndroid&&" +
      "typeof window.BokyAndroid.postMessage==='function'&&" +
      "!window.BokyAndroid.openPhoneControls){" +
      "window.BokyAndroid.openPhoneControls=function(){" +
      "window.BokyAndroid.postMessage(JSON.stringify({type:'phoneControls.open'}));};}" +
      "}catch(e){}})();"

  /** A Hub id: a three-letter kind, an underscore, then 1–64 base64url-ish characters. */
  private val ID = Regex("^[a-z]{3}_[A-Za-z0-9_-]{1,64}$")

  private val BASE64 = Regex("^[A-Za-z0-9+/_-]+={0,2}$")

  /** A Web Push key from the distributor: p256dh and auth are unpadded base64url. */
  private val WEB_PUSH_KEY = Regex("^[A-Za-z0-9_-]{8,256}$")

  /** An endpoint is a printable http(s) URL, capped so a reply stays small. */
  private val ENDPOINT = Regex("^https?://[!-~]{1,2048}$")

  private val PNG_MAGIC = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)

  private val HEX_COLOR = Regex("^#[0-9a-fA-F]{6}$")

  /** Parses one page message. Never throws; bad input is [BridgeMessage.Invalid]. */
  fun parse(raw: String): BridgeMessage {
    // Each UTF-16 unit is at least one UTF-8 byte: a string longer than the cap in chars is
    // over it in bytes too, and is refused before a (possibly huge) byte copy is made.
    if (raw.length > MAX_MESSAGE_BYTES) return BridgeMessage.Invalid
    if (raw.toByteArray(Charsets.UTF_8).size > MAX_MESSAGE_BYTES) return BridgeMessage.Invalid
    // `org.json` recurses once per container; 60 KB of `[` is a StackOverflowError, which
    // an `Error` slips past the JSONException catch below and takes the shell down.
    if (!JsonDepth.within(raw)) return BridgeMessage.Invalid
    val object0 =
      try {
        val tokener = JSONTokener(raw)
        val parsed = JSONObject(tokener)
        // JSONObject(JSONTokener) is lenient about trailing bytes on both Android and Maven's
        // org.json; two messages in one string must not be read as the first one. `nextClean`
        // is inside the try because an unterminated comment at the end throws.
        if (tokener.nextClean() != '\u0000') return BridgeMessage.Invalid
        parsed
      } catch (_: JSONException) {
        return BridgeMessage.Invalid
      } catch (_: StackOverflowError) {
        return BridgeMessage.Invalid
      }
    val type = object0.opt("type") as? String ?: return BridgeMessage.Invalid
    return when (type) {
      "hello" -> BridgeMessage.Hello
      "signin" -> BridgeMessage.Signin
      "reauth" -> BridgeMessage.Reauth
      "push.register" -> pushRegister(object0)
      "push.unregister" -> BridgeMessage.PushUnregister
      "share.ready" -> BridgeMessage.ShareReady
      "bots" -> bots(object0)
      "widget.pin" -> widgetPin(object0)
      "phoneControls.open" -> BridgeMessage.PhoneControlsOpen
      "theme.changed" -> themeChanged(object0)
      "conversation.active" -> conversationActive(object0)
      "notifications.clear" -> notificationsClear(object0)
      else -> BridgeMessage.Unknown
    }
  }

  /** The `hello` reply. Features are what this build can answer, see [FEATURES]. */
  fun helloReply(): String =
    JSONObject()
      .put("type", "hello")
      .put("version", VERSION)
      .put("features", JSONArray(FEATURES))
      .toString()

  /**
   * `open` for a notification or widget tap: exactly one of the two ids, and it must be a
   * Hub-shaped id. `null` means the caller must not send anything.
   */
  fun open(conversationId: String? = null, botId: String? = null): String? {
    if ((conversationId == null) == (botId == null)) return null
    val target = conversationId ?: botId ?: return null
    if (!ID.matches(target)) return null
    val message = JSONObject().put("type", "open")
    if (conversationId != null) message.put("conversationId", conversationId) else message.put("botId", target)
    return message.toString()
  }

  /** `open` for one conversation (a notification tap). */
  fun openConversation(conversationId: String): String? = open(conversationId = conversationId)

  /** `open` for one bot's chat (a widget or shortcut tap). */
  fun openBot(botId: String): String? = open(botId = botId)

  /** The `open` message a validated deep-link fragment asks for, or `null`. */
  fun openForFragment(fragment: String): String? {
    if (!DeepLink.valid(fragment)) return null
    DeepLink.conversationOf(fragment)?.let { return openConversation(it) }
    DeepLink.botOf(fragment)?.let { return openBot(it) }
    return null
  }

  /** The `push.endpoint` reply for the pending `push.register`. */
  fun pushEndpoint(endpoint: String, p256dh: String, auth: String): String? {
    if (!ENDPOINT.matches(endpoint)) return null
    if (!WEB_PUSH_KEY.matches(p256dh) || !WEB_PUSH_KEY.matches(auth)) return null
    val keys = JSONObject().put("p256dh", p256dh).put("auth", auth)
    return JSONObject().put("type", "push.endpoint").put("endpoint", endpoint).put("keys", keys).toString()
  }

  /** A `push.error` reply, limited to the design's three reasons. */
  fun pushError(reason: String): String =
    JSONObject()
      .put("type", "push.error")
      .put("reason", if (reason in PUSH_ERROR_REASONS) reason else "failed")
      .toString()

  fun pushUnregistered(): String = JSONObject().put("type", "push.unregistered").toString()

  /** The reply to `widget.pin` (AA-05): was the pin request shown, or refused? */
  fun widgetResult(ok: Boolean): String =
    JSONObject().put("type", "widget.result").put("ok", ok).toString()

  /** The reply to `reauth`: whether Custom Tab passkey step-up succeeded, or why it didn't. */
  fun reauthResult(ok: Boolean, reason: String? = null): String {
    val obj = JSONObject().put("type", "reauth.result").put("ok", ok)
    if (!ok) {
      obj.put("reason", if (reason != null && reason in REAUTH_ERROR_REASONS) reason else "failed")
    }
    return obj.toString()
  }

  private fun pushRegister(message: JSONObject): BridgeMessage {
    val vapidKey = message.opt("vapidKey") as? String ?: return BridgeMessage.Invalid
    if (!VapidKey.isValid(vapidKey)) return BridgeMessage.Invalid
    return BridgeMessage.PushRegister(vapidKey)
  }

  private fun bots(message: JSONObject): BridgeMessage {
    val array = message.opt("bots") as? JSONArray ?: return BridgeMessage.Invalid
    if (array.length() > MAX_BOTS) return BridgeMessage.Invalid
    val bots = ArrayList<BotInfo>(array.length())
    val ids = HashSet<String>()
    for (index in 0 until array.length()) {
      val entry = array.opt(index) as? JSONObject ?: return BridgeMessage.Invalid
      val id = entry.opt("id") as? String ?: return BridgeMessage.Invalid
      if (!ID.matches(id) || !ids.add(id)) return BridgeMessage.Invalid
      val rawName = entry.opt("name") as? String ?: return BridgeMessage.Invalid
      if (rawName.any { it.isISOControl() || it.code in 0x7f..0x9f }) return BridgeMessage.Invalid
      val name = rawName.trim()
      if (name.isEmpty() || name.length > MAX_NAME) return BridgeMessage.Invalid
      val avatar =
        if (entry.opt("avatarPng") == null || entry.opt("avatarPng") == JSONObject.NULL) {
          null
        } else {
          val text = entry.opt("avatarPng") as? String ?: return BridgeMessage.Invalid
          decodeAvatar(text) ?: return BridgeMessage.Invalid
        }
      bots.add(BotInfo(id, name, avatar))
    }
    return BridgeMessage.Bots(bots)
  }

  private fun decodeAvatar(text: String): ByteArray? {
    if (text.isEmpty() || text.length > MAX_AVATAR_BYTES * 2 || !BASE64.matches(text)) return null
    val bytes =
      try {
        if (text.any { it == '-' || it == '_' }) {
          Base64.getUrlDecoder().decode(text)
        } else {
          Base64.getDecoder().decode(text)
        }
      } catch (_: IllegalArgumentException) {
        return null
      }
    if (bytes.size > MAX_AVATAR_BYTES || bytes.size < PNG_MAGIC.size) return null
    if (!PNG_MAGIC.indices.all { bytes[it] == PNG_MAGIC[it] }) return null
    return bytes
  }

  private fun widgetPin(message: JSONObject): BridgeMessage {
    val botId = message.opt("botId") as? String ?: return BridgeMessage.Invalid
    if (!ID.matches(botId)) return BridgeMessage.Invalid
    return BridgeMessage.WidgetPin(botId)
  }

  private fun themeChanged(message: JSONObject): BridgeMessage {
    val bg = message.opt("bg") as? String ?: return BridgeMessage.Invalid
    val surface = message.opt("surface") as? String ?: return BridgeMessage.Invalid
    val isDark = message.opt("isDark") as? Boolean ?: return BridgeMessage.Invalid
    if (!HEX_COLOR.matches(bg) || !HEX_COLOR.matches(surface)) return BridgeMessage.Invalid
    return BridgeMessage.ThemeChanged(bg, surface, isDark)
  }

  private fun optionalId(message: JSONObject, key: String, prefix: String? = null): Pair<Boolean, String?> {
    if (!message.has(key) || message.isNull(key)) return true to null
    val value = message.opt(key) as? String ?: return false to null
    if (!ID.matches(value)) return false to null
    if (prefix != null && !value.startsWith(prefix)) return false to null
    return true to value
  }

  private fun conversationActive(message: JSONObject): BridgeMessage {
    val (ok, conversationId) = optionalId(message, "conversationId", "cnv_")
    if (!ok) return BridgeMessage.Invalid
    return BridgeMessage.ConversationActive(conversationId)
  }

  private fun notificationsClear(message: JSONObject): BridgeMessage {
    val (convOk, conversationId) = optionalId(message, "conversationId", "cnv_")
    val (aprOk, approvalId) = optionalId(message, "approvalId", "apr_")
    val (srqOk, secretRequestId) = optionalId(message, "secretRequestId", "srq_")
    val (bhpOk, browserHelpId) = optionalId(message, "browserHelpId", "bhp_")
    val (dhfOk, desktopHelpId) = optionalId(message, "desktopHelpId", "dhf_")
    if (!convOk || !aprOk || !srqOk || !bhpOk || !dhfOk) return BridgeMessage.Invalid
    val scope =
      if (!message.has("scope") || message.isNull("scope")) {
        null
      } else {
        val raw = message.opt("scope") as? String ?: return BridgeMessage.Invalid
        if (raw != "conversation" && raw != "approval" && raw != "all") return BridgeMessage.Invalid
        raw
      }
    if (conversationId == null && approvalId == null && secretRequestId == null &&
      browserHelpId == null && desktopHelpId == null
    ) {
      return BridgeMessage.Invalid
    }
    return BridgeMessage.NotificationsClear(
      conversationId = conversationId,
      approvalId = approvalId,
      secretRequestId = secretRequestId,
      browserHelpId = browserHelpId,
      desktopHelpId = desktopHelpId,
      scope = scope,
    )
  }
}
