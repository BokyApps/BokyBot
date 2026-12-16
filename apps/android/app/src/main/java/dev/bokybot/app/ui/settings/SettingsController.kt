package dev.bokybot.app.ui.settings

import dev.bokybot.app.core.Hub
import dev.bokybot.app.network.AuthApiException
import dev.bokybot.app.network.AuthApiResult
import dev.bokybot.app.network.AuthHttpClient
import dev.bokybot.app.network.AuthStateInfo
import dev.bokybot.app.network.CreateInviteResult
import dev.bokybot.app.network.InviteInfo
import dev.bokybot.app.network.MemberInfo
import dev.bokybot.app.network.PasskeyInfo
import dev.bokybot.app.network.TotpBeginResult
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.protocol.NotificationPreferencesPatch
import dev.bokybot.app.rpc.HubSettingsRpcClient
import dev.bokybot.app.rpc.HubTransportException
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.rpc.SettingsDecodeException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow

/**
 * The Settings sections, in the web's order (`SETTINGS_SECTIONS` in
 * `packages/ui/src/settings/SettingsPage.tsx`). [ownerOnly] sections are hidden from members,
 * as `boot.tsx` does.
 */
enum class SettingsSection(
  val id: String,
  val label: String,
  val blurb: String,
  val ownerOnly: Boolean,
) {
  BOTS("bots", "Bots", "Who your bots are and what they think with. Tap one to change it.", false),
  SECURITY("security", "Security and Approvals", "Choose your approval mode and see how Auto reviews high-risk actions.", false),
  BRAINS("brains", "Brains", "What your bots think with: subscriptions and API keys, and what they can make.", true),
  CONNECTORS("connectors", "Connectors", "Mail, calendars and apps your bots can use, saved in your Secret Vault.", false),
  MEMORY("memory", "Memory", "What your bots remember about you and about working with you.", false),
  DEVICES("devices", "Devices", "Where your bots can act.", false),
  REGISTRY("registry", "Registry", "Skills and instructions your bots can install from the signed index.", false),
  VAULT("vault", "Secret Vault", "API keys, logins, passkeys and cards your bots can use without ever seeing them.", false),
  PEOPLE("people", "You & people", "Your sign-in, this phone's notifications, and who else uses this Hub.", false),
  ADVANCED("advanced", "Advanced", "Features you can switch on and skills your bots drafted.", true),
  ;

  companion object {
    fun visibleFor(isOwner: Boolean): List<SettingsSection> = entries.filter { isOwner || !it.ownerOnly }

    fun fromId(id: String?): SettingsSection? = entries.firstOrNull { it.id == id }
  }
}

/** A Settings panel's load state. [Ready.refreshing] keeps the old value on screen while reloading. */
sealed interface SectionLoad<out T> {
  data object Idle : SectionLoad<Nothing>

  data object Loading : SectionLoad<Nothing>

  data class Ready<out T>(val value: T, val refreshing: Boolean = false) : SectionLoad<T>

  data class Failed(val message: String) : SectionLoad<Nothing>

  fun valueOrNull(): T? =
    when (this) {
      is Ready -> value
      else -> null
    }
}

/** Plain words for a Settings failure. Never includes a token, a secret or a raw payload. */
fun settingsErrorText(error: Throwable): String =
  when (error) {
    is AuthApiException -> error.failure.displayText
    is RpcCallException ->
      when (error.code) {
        ErrorCode.REAUTH_REQUIRED -> "Confirm it's you first."
        ErrorCode.FORBIDDEN, ErrorCode.PERMISSION_DENIED -> "Only the Hub's owner can do that."
        ErrorCode.NOT_FOUND -> "That no longer exists."
        ErrorCode.RATE_LIMITED -> "Too many tries. Wait a moment, then try again."
        ErrorCode.CONFLICT -> error.message.ifBlank { "That changed somewhere else. Reload and try again." }
        ErrorCode.UNAUTHENTICATED -> "You've been signed out. Sign in again."
        ErrorCode.METHOD_NOT_FOUND -> "This Hub doesn't support that yet. Update the Hub."
        ErrorCode.PAYLOAD_TOO_LARGE -> "That's too big for the Hub."
        // InvalidParams messages name the rule that failed (already token-scrubbed).
        else -> error.message.ifBlank { "Something went wrong. Try again." }
      }
    is HubTransportException -> "Not connected to the Hub. Try again when you're back online."
    is SettingsDecodeException -> "The Hub sent a reply this app can't read. Update the app."
    is IllegalArgumentException -> error.message ?: "That isn't valid."
    else -> "Something went wrong. Try again."
  }

/**
 * Account & People calls bound to the active Hub's origin and session token, throwing
 * [AuthApiException] on refusal so they compose with [StepUpCoordinator.runWithStepUp].
 * The token is read per call and never stored here.
 */
class SettingsAccountApi(
  private val http: AuthHttpClient,
  private val activeHub: () -> Hub?,
  private val tokenFor: (hubId: String) -> String?,
) {
  private fun target(): Pair<String, String?> {
    val hub = activeHub() ?: throw HubTransportException("no active Hub")
    return hub.origin to tokenFor(hub.id)
  }

  suspend fun state(): AuthStateInfo = target().let { (o, t) -> http.authState(o, t) }.getOrThrow()

  /** Raw result: the step-up sheet shows the failure inline instead of throwing. */
  suspend fun reauth(password: String, totp: String?): AuthApiResult<Unit> =
    target().let { (o, t) -> http.reauth(o, t, password, totp) }

  suspend fun logoutEverywhere() = target().let { (o, t) -> http.logoutEverywhere(o, t) }.getOrThrow()

  suspend fun changePassword(current: String, next: String) =
    target().let { (o, t) -> http.changePassword(o, t, current, next) }.getOrThrow()

  suspend fun totpBegin(): TotpBeginResult = target().let { (o, t) -> http.totpBegin(o, t) }.getOrThrow()

  suspend fun totpEnable(code: String) = target().let { (o, t) -> http.totpEnable(o, t, code) }.getOrThrow()

  suspend fun passkeys(): List<PasskeyInfo> = target().let { (o, t) -> http.passkeys(o, t) }.getOrThrow()

  suspend fun removePasskey(id: String) = target().let { (o, t) -> http.removePasskey(o, t, id) }.getOrThrow()

  suspend fun invites(): List<InviteInfo> = target().let { (o, t) -> http.invites(o, t) }.getOrThrow()

  suspend fun createInvite(): CreateInviteResult = target().let { (o, t) -> http.createInvite(o, t) }.getOrThrow()

  suspend fun revokeInvite(inviteId: String) = target().let { (o, t) -> http.revokeInvite(o, t, inviteId) }.getOrThrow()

  suspend fun members(): List<MemberInfo> = target().let { (o, t) -> http.members(o, t) }.getOrThrow()

  suspend fun setMemberDisabled(userId: String, disabled: Boolean) =
    target().let { (o, t) -> http.setMemberDisabled(o, t, userId, disabled) }.getOrThrow()
}

/**
 * What a Settings screen needs, in one place: the typed RPC client for the live session
 * ([rpc], null while disconnected), the bound Account/People HTTP API ([account]), and the
 * step-up coordinator ([stepUp]). Pass 2 Compose screens call, e.g.:
 *
 * ```
 * controller.run("Reveal this secret", { rpc().vaultReveal(id) }, onSuccess = { … }, onError = { … })
 * ```
 */
class SettingsController(
  private val rpcProvider: () -> HubSettingsRpcClient?,
  val account: SettingsAccountApi,
  val stepUp: StepUpCoordinator,
  /**
   * Bound to the active Hub *before* a call: where that Hub's answered notification
   * categories go, so local notifications follow them at once (and a Hub switch mid-call
   * can't file one Hub's answer under another).
   */
  private val notificationPreferencesSink: (onlyIfUnchanged: Boolean) -> (NotificationPreferences) -> Unit = { { } },
  /** Live updates from `push.preferences.changed` (or reconnect refresh) for the active Hub. */
  val liveNotificationPreferences: Flow<NotificationPreferences> = emptyFlow(),
) {
  /** The live settings client, or [HubTransportException] when not connected. */
  fun rpc(): HubSettingsRpcClient = rpcProvider() ?: throw HubTransportException("not connected")

  /** `push.preferences.get`, cached for local notifications (unless superseded by a newer event). */
  suspend fun notificationPreferences(): NotificationPreferences {
    val sink = notificationPreferencesSink(true)
    return rpc().pushPreferencesGet().preferences.also(sink)
  }

  /** `push.preferences.set`; the Hub's merged answer is cached for local notifications. */
  suspend fun setNotificationPreferences(patch: NotificationPreferencesPatch): NotificationPreferences {
    val sink = notificationPreferencesSink(false)
    return rpc().pushPreferencesSet(patch).preferences.also(sink)
  }

  /** [StepUpCoordinator.runWithStepUp] with this controller's coordinator. */
  fun <T> run(
    reason: String,
    block: suspend () -> T,
    onSuccess: (T) -> Unit,
    onError: (String) -> Unit,
  ) = stepUp.runWithStepUp(reason, block, onSuccess, onError)
}
