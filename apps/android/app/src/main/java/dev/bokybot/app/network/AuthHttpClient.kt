package dev.bokybot.app.network

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.JsonDepth
import dev.bokybot.app.core.Login
import dev.bokybot.app.protocol.RpcFrameCodec
import java.io.IOException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

// ── Account & People wire models (`packages/ui/src/settings/auth-api.ts`,
//    `packages/hub/src/accounts/index.ts`) ──────────────────────────────────────────

/** `GET /api/auth/state`. `role`: `owner` | `member`. */
@Serializable
data class AuthStateInfo(
  val claimed: Boolean = false,
  val signedIn: Boolean = false,
  val loginName: String? = null,
  val avatar: String? = null,
  val totp: Boolean? = null,
  /** Signed in or re-authenticated in the last few minutes: sensitive changes are allowed. */
  val recent: Boolean? = null,
  val role: String? = null,
) {
  val isOwner: Boolean get() = role == "owner"
}

@Serializable
data class PasskeyInfo(
  val id: String,
  val label: String? = null,
  val createdAt: Long = 0L,
  val lastUsedAt: Long? = null,
)

/** `status`: `open` | `used` | `revoked` | `expired`. */
@Serializable
data class InviteInfo(
  val inviteId: String,
  val createdAt: Long = 0L,
  val expiresAt: Long = 0L,
  val status: String = "open",
  val usedBy: String? = null,
)

@Serializable
data class MemberInfo(
  val userId: String,
  val loginName: String = "",
  val avatar: String? = null,
  val role: String = "member",
  val disabled: Boolean = false,
  val createdAt: Long = 0L,
)

/** A new TOTP seed, shown once (QR + text) until `totp/enable` confirms it. */
@Serializable
data class TotpBeginResult(
  val secret: String,
  val uri: String,
) {
  override fun toString(): String = "TotpBeginResult(<redacted>)"
}

/** A new invite. [link] carries the one-time token in its fragment: show once, never log. */
@Serializable
data class CreateInviteResult(
  val inviteId: String = "",
  val link: String,
  val expiresAt: Long = 0L,
) {
  override fun toString(): String = "CreateInviteResult(inviteId=$inviteId, link=<redacted>, expiresAt=$expiresAt)"
}

@Serializable
private data class PasskeysEnvelope(val passkeys: List<PasskeyInfo> = emptyList())

@Serializable
private data class InvitesEnvelope(val invites: List<InviteInfo> = emptyList())

@Serializable
private data class MembersEnvelope(val members: List<MemberInfo> = emptyList())

/** The Hub's `{ error }` codes (`AUTH_ERROR` in auth-api.ts), plus client-side failures. */
enum class AuthErrorCode(val wire: String) {
  INVALID("invalid"),
  CLAIMED("claimed"),
  TOTP_REQUIRED("totp_required"),
  RATE_LIMITED("rate_limited"),
  REAUTH_REQUIRED("reauth_required"),
  SIGNED_OUT("signed_out"),
  NO_PASSKEYS("no_passkeys"),
  NO_WEBAUTHN("no_webauthn"),
  CANCELLED("cancelled"),
  LIMIT("limit"),
  BAD_INVITE("bad_invite"),
  TAKEN("taken"),
  OWNER_ONLY("owner_only"),
  ORIGIN("origin"),

  /** The Hub's 404 code for an unknown passkey / invite. */
  NOT_FOUND("unknown"),

  /** Client-side: the Hub address is not a valid origin. */
  BAD_ORIGIN("bad_origin"),

  /** Client-side: no reply (offline, DNS, TLS, timeout). */
  NETWORK("network"),

  /** Client-side: a success reply this build can't read (too big, not JSON, wrong shape). */
  BAD_RESPONSE("bad_response"),

  /** An HTTP failure without a Hub error body (`http_<status>`), incl. a refused redirect. */
  HTTP("http"),

  /** A code this build doesn't know yet; see [AuthApiResult.Failure.wireCode]. */
  OTHER("other"),
  ;

  /** Plain words for the person (never the value they typed). */
  val userMessage: String
    get() =
      when (this) {
        INVALID -> "That didn't work. Check what you typed and try again."
        CLAIMED -> "Someone has just set up this Hub. Sign in instead."
        TOTP_REQUIRED -> "Enter the 6-digit code from your authenticator app."
        RATE_LIMITED -> "Too many tries. Wait a few minutes, then try again."
        REAUTH_REQUIRED -> "Confirm it's you first."
        SIGNED_OUT -> "You've been signed out. Sign in again."
        NO_PASSKEYS -> "Passkeys need the Hub's name (localhost or a domain), not an IP address."
        NO_WEBAUTHN -> "This device can't use passkeys here."
        CANCELLED -> "Cancelled."
        LIMIT -> "You have the most allowed. Remove one first."
        BAD_INVITE -> "This invite link doesn't work any more. Ask for a new one."
        TAKEN -> "That login name is taken. Pick another."
        OWNER_ONLY -> "Only the Hub's owner can do that."
        ORIGIN -> "The Hub refused this request from the app."
        NOT_FOUND -> "That no longer exists."
        BAD_ORIGIN -> "The Hub address is not valid."
        NETWORK -> "Couldn't reach the Hub. Check your connection and try again."
        BAD_RESPONSE -> "The Hub sent a reply this app can't read."
        HTTP, OTHER -> "Something went wrong. Try again."
      }

  companion object {
    fun fromWire(code: String?): AuthErrorCode {
      if (code == null) return OTHER
      entries.firstOrNull { it.wire == code && it != OTHER && it != HTTP }?.let { return it }
      return if (code.startsWith("http_")) HTTP else OTHER
    }
  }
}

/** The result of an Account/People call: a value, or the Hub's (sanitized) refusal. */
sealed interface AuthApiResult<out T> {
  data class Ok<out T>(val value: T) : AuthApiResult<T>

  data class Failure(
    val code: AuthErrorCode,
    /** The raw `error` string (or `http_<status>`), for codes this build doesn't map. */
    val wireCode: String,
    /** The Hub's `message`, at most 200 characters, never containing the session token. */
    val message: String? = null,
    val httpStatus: Int? = null,
  ) : AuthApiResult<Nothing> {
    /** What to show: the Hub's message only where it names a rule, as the web UI does. */
    val displayText: String
      get() = if (code == AuthErrorCode.INVALID && message?.contains(':') == true) message else code.userMessage
  }

  val isOk: Boolean get() = this is Ok

  fun valueOrNull(): T? =
    when (this) {
      is Ok -> value
      is Failure -> null
    }

  /** The value, or throws [AuthApiException] (so step-up retry logic can catch it). */
  fun getOrThrow(): T =
    when (this) {
      is Ok -> value
      is Failure -> throw AuthApiException(this)
    }
}

/** A thrown [AuthApiResult.Failure]. The message is the user-facing text, never a secret. */
class AuthApiException(val failure: AuthApiResult.Failure) : IOException(failure.displayText) {
  val isReauthRequired: Boolean get() = failure.code == AuthErrorCode.REAUTH_REQUIRED
}

/**
 * Native HTTP auth client: PKCE code exchange (`POST /api/auth/app/exchange`), Bearer
 * sign-out (`POST /api/auth/logout`), and the Account & People routes Settings needs
 * (`/api/auth/state`, `reauth`, `logout-everywhere`, `password`, `totp/begin`, `totp/enable`,
 * `passkeys`, `passkey/remove`, `invites`, `members`).
 *
 * Every request: validates the Hub origin (honouring [allowLoopbackHttp]), never follows a
 * redirect (so the Bearer header can't hop hosts), sends no cookies, bounds the reply body,
 * and never puts the session token into a result or error message.
 *
 * NOTE (Hub, 2026-12): the Hub currently honours `Authorization: Bearer` only on `state`,
 * `reauth`, `logout` and `app/exchange`; the other routes read the session cookie and refuse a
 * Bearer-only POST with `origin` (403) or `signed_out` (401). Those surface as typed
 * [AuthApiResult.Failure]s until the Hub adds them to its Bearer route set.
 */
class AuthHttpClient(
  baseClient: OkHttpClient,
  private val allowLoopbackHttp: Boolean = false,
  private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
  companion object {
    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    private const val MAX_EXCHANGE_BYTES = 16 * 1024L

    /** Members/invites/passkeys lists are small; this is a generous ceiling. */
    internal const val MAX_REPLY_BYTES = 256 * 1024L
    private const val MAX_MESSAGE_CHARS = 200

    const val REAUTH_PATH = "/api/auth/reauth"
    const val LOGOUT_EVERYWHERE_PATH = "/api/auth/logout-everywhere"
    const val PASSWORD_PATH = "/api/auth/password"
    const val TOTP_BEGIN_PATH = "/api/auth/totp/begin"
    const val TOTP_ENABLE_PATH = "/api/auth/totp/enable"
    const val PASSKEYS_PATH = "/api/auth/passkeys"
    const val PASSKEY_REMOVE_PATH = "/api/auth/passkey/remove"
    const val INVITES_PATH = "/api/auth/invites"
    const val INVITES_REVOKE_PATH = "/api/auth/invites/revoke"
    const val MEMBERS_PATH = "/api/auth/members"
    const val MEMBERS_DISABLE_PATH = "/api/auth/members/disable"

    /** Removes every occurrence of [token] from [text]. */
    internal fun scrub(text: String, token: String?): String =
      if (token.isNullOrEmpty()) text else text.replace(token, "[redacted]")
  }

  sealed interface ExchangeResult {
    data class Success(val token: String) : ExchangeResult {
      override fun toString(): String = "Success(token=<redacted>)"
    }

    data object Invalid : ExchangeResult

    data class Network(val message: String?) : ExchangeResult
  }

  private val client =
    baseClient.newBuilder()
      .followRedirects(false)
      .followSslRedirects(false)
      .build()

  private val json = RpcFrameCodec.JsonFormat

  suspend fun exchangeCode(
    origin: String,
    code: String,
    verifier: String,
    reauthToken: String? = null,
  ): ExchangeResult =
    withContext(ioDispatcher) {
      val base =
        (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
          ?: return@withContext ExchangeResult.Invalid
      val bearer = Login.bearerHeader(reauthToken)
      if (reauthToken != null && bearer == null) return@withContext ExchangeResult.Invalid
      val payload =
        Login.exchangeBody(code, verifier, reauth = bearer != null)
          ?: return@withContext ExchangeResult.Invalid
      val request =
        Request.Builder()
          .url(base + Login.EXCHANGE_PATH)
          .post(payload.toRequestBody(JSON_MEDIA_TYPE))
          .header("Accept", "application/json")
          .apply { if (bearer != null) header("Authorization", bearer) }
          .build()
      try {
        client.newCall(request).execute().use { response ->
          if (response.code != 200) {
            return@withContext if (response.code == 400 || response.code == 401 || response.code == 403) {
              ExchangeResult.Invalid
            } else {
              ExchangeResult.Network("HTTP ${response.code}")
            }
          }
          val body = response.body ?: return@withContext ExchangeResult.Invalid
          val source = body.source()
          if (!source.request(MAX_EXCHANGE_BYTES + 1)) {
            val text = source.buffer.readUtf8()
            val token = Login.parseToken(text)
            if (token != null && (reauthToken == null || token == reauthToken)) {
              ExchangeResult.Success(token)
            } else {
              ExchangeResult.Invalid
            }
          } else {
            ExchangeResult.Invalid
          }
        }
      } catch (e: IOException) {
        ExchangeResult.Network(e.message)
      }
    }

  suspend fun logout(
    origin: String,
    token: String?,
  ): Boolean =
    withContext(ioDispatcher) {
      val base =
        (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
          ?: return@withContext false
      val bearer = Login.bearerHeader(token) ?: return@withContext true
      val request =
        Request.Builder()
          .url(base + Login.LOGOUT_PATH)
          .post("{}".toRequestBody(JSON_MEDIA_TYPE))
          .header("Authorization", bearer)
          .header("Accept", "application/json")
          .build()
      try {
        client.newCall(request).execute().use { response ->
          response.code in 200..299 || response.code == 401
        }
      } catch (_: IOException) {
        false
      }
    }

  // ── Account ──────────────────────────────────────────────────────────────────────

  /** `GET /api/auth/state` for this session (role, TOTP, whether a recent proof exists). */
  suspend fun authState(origin: String, token: String?): AuthApiResult<AuthStateInfo> =
    request(origin, token, "GET", Login.AUTH_STATE_PATH, null).decode(AuthStateInfo.serializer())

  /** Step-up with the password (and the TOTP code when the account has one). */
  suspend fun reauth(
    origin: String,
    token: String?,
    password: String,
    totp: String? = null,
  ): AuthApiResult<Unit> =
    request(
      origin,
      token,
      "POST",
      REAUTH_PATH,
      buildJsonObject {
        put("password", password)
        totp?.trim()?.takeIf { it.isNotEmpty() }?.let { put("totp", it) }
      },
    ).unit()

  suspend fun logoutEverywhere(origin: String, token: String?): AuthApiResult<Unit> =
    request(origin, token, "POST", LOGOUT_EVERYWHERE_PATH, JsonObject(emptyMap())).unit()

  suspend fun changePassword(
    origin: String,
    token: String?,
    current: String,
    next: String,
  ): AuthApiResult<Unit> =
    request(
      origin,
      token,
      "POST",
      PASSWORD_PATH,
      buildJsonObject {
        put("current", current)
        put("next", next)
      },
    ).unit()

  /** Needs a recent proof (`reauth_required` otherwise). */
  suspend fun totpBegin(origin: String, token: String?): AuthApiResult<TotpBeginResult> =
    request(origin, token, "POST", TOTP_BEGIN_PATH, JsonObject(emptyMap())).decode(TotpBeginResult.serializer())

  suspend fun totpEnable(origin: String, token: String?, code: String): AuthApiResult<Unit> =
    request(origin, token, "POST", TOTP_ENABLE_PATH, buildJsonObject { put("code", code.trim()) }).unit()

  suspend fun passkeys(origin: String, token: String?): AuthApiResult<List<PasskeyInfo>> =
    when (val r = request(origin, token, "GET", PASSKEYS_PATH, null).decode(PasskeysEnvelope.serializer())) {
      is AuthApiResult.Ok -> AuthApiResult.Ok(r.value.passkeys)
      is AuthApiResult.Failure -> r
    }

  /** Needs a recent proof. */
  suspend fun removePasskey(origin: String, token: String?, id: String): AuthApiResult<Unit> =
    request(origin, token, "POST", PASSKEY_REMOVE_PATH, buildJsonObject { put("id", id) }).unit()

  // ── People (owner) ─────────────────────────────────────────────────────────────

  suspend fun invites(origin: String, token: String?): AuthApiResult<List<InviteInfo>> =
    when (val r = request(origin, token, "GET", INVITES_PATH, null).decode(InvitesEnvelope.serializer())) {
      is AuthApiResult.Ok -> AuthApiResult.Ok(r.value.invites)
      is AuthApiResult.Failure -> r
    }

  /**
   * Owner + recent proof. The Hub builds the link from the request's `Origin`, which a native
   * app doesn't send, so a relative `/invite#token=…` is made absolute against the Hub origin.
   */
  suspend fun createInvite(origin: String, token: String?): AuthApiResult<CreateInviteResult> {
    val base = validOrigin(origin)
    return when (val r = request(origin, token, "POST", INVITES_PATH, JsonObject(emptyMap())).decode(CreateInviteResult.serializer())) {
      is AuthApiResult.Ok -> AuthApiResult.Ok(r.value.copy(link = absoluteInviteLink(r.value.link, base)))
      is AuthApiResult.Failure -> r
    }
  }

  suspend fun revokeInvite(origin: String, token: String?, inviteId: String): AuthApiResult<Unit> =
    request(origin, token, "POST", INVITES_REVOKE_PATH, buildJsonObject { put("inviteId", inviteId) }).unit()

  suspend fun members(origin: String, token: String?): AuthApiResult<List<MemberInfo>> =
    when (val r = request(origin, token, "GET", MEMBERS_PATH, null).decode(MembersEnvelope.serializer())) {
      is AuthApiResult.Ok -> AuthApiResult.Ok(r.value.members)
      is AuthApiResult.Failure -> r
    }

  /** Owner + recent proof. */
  suspend fun setMemberDisabled(
    origin: String,
    token: String?,
    userId: String,
    disabled: Boolean,
  ): AuthApiResult<Unit> =
    request(
      origin,
      token,
      "POST",
      MEMBERS_DISABLE_PATH,
      buildJsonObject {
        put("userId", userId)
        put("disabled", disabled)
      },
    ).unit()

  // ── Plumbing ─────────────────────────────────────────────────────────────────────

  private fun validOrigin(origin: String): String? =
    (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin

  private fun absoluteInviteLink(link: String, base: String?): String =
    if (base != null && link.startsWith("/") && !link.startsWith("//")) base + link else link

  /** A success reply's body (null when empty or not a JSON object). */
  private class Reply(val body: JsonObject?)

  private suspend fun request(
    origin: String,
    token: String?,
    method: String,
    path: String,
    body: JsonObject?,
  ): AuthApiResult<Reply> {
    val base = validOrigin(origin) ?: return AuthApiResult.Failure(AuthErrorCode.BAD_ORIGIN, AuthErrorCode.BAD_ORIGIN.wire)
    val bearer = Login.bearerHeader(token) ?: return AuthApiResult.Failure(AuthErrorCode.SIGNED_OUT, AuthErrorCode.SIGNED_OUT.wire)
    val builder =
      Request.Builder()
        .url(base + path)
        .header("Authorization", bearer)
        .header("Accept", "application/json")
    when (method) {
      "GET" -> builder.get()
      else -> builder.post((body ?: JsonObject(emptyMap())).toString().toRequestBody(JSON_MEDIA_TYPE))
    }
    return withContext(ioDispatcher) {
      try {
        client.newCall(builder.build()).execute().use { response ->
          val status = response.code
          val source = response.body?.source()
          val tooBig = source?.request(MAX_REPLY_BYTES + 1) == true
          val text = if (source == null || tooBig) null else source.buffer.readUtf8()
          val parsed = text?.let { parseObject(it) }
          when {
            status in 200..299 ->
              if (tooBig) {
                AuthApiResult.Failure(AuthErrorCode.BAD_RESPONSE, AuthErrorCode.BAD_RESPONSE.wire, httpStatus = status)
              } else {
                AuthApiResult.Ok(Reply(parsed))
              }
            else -> {
              val wire = (parsed?.get("error") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                ?.filter { it in 'a'..'z' || it in '0'..'9' || it == '_' }?.take(64)?.takeIf { it.isNotEmpty() }
                ?: "http_$status"
              val message = (parsed?.get("message") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                ?.let { scrub(it, token).take(MAX_MESSAGE_CHARS) }
              AuthApiResult.Failure(AuthErrorCode.fromWire(wire), wire, message, status)
            }
          }
        }
      } catch (e: IOException) {
        AuthApiResult.Failure(
          AuthErrorCode.NETWORK,
          AuthErrorCode.NETWORK.wire,
          e.message?.let { scrub(it, token).take(MAX_MESSAGE_CHARS) },
        )
      }
    }
  }

  private fun parseObject(text: String): JsonObject? {
    if (text.isBlank() || !JsonDepth.within(text, max = 32)) return null
    return try {
      json.parseToJsonElement(text) as? JsonObject
    } catch (_: IllegalArgumentException) {
      null
    } catch (_: StackOverflowError) {
      null
    }
  }

  private fun AuthApiResult<Reply>.unit(): AuthApiResult<Unit> =
    when (this) {
      is AuthApiResult.Ok -> AuthApiResult.Ok(Unit)
      is AuthApiResult.Failure -> this
    }

  private fun <T> AuthApiResult<Reply>.decode(serializer: KSerializer<T>): AuthApiResult<T> =
    when (this) {
      is AuthApiResult.Failure -> this
      is AuthApiResult.Ok -> {
        val obj = value.body
        if (obj == null) {
          AuthApiResult.Failure(AuthErrorCode.BAD_RESPONSE, AuthErrorCode.BAD_RESPONSE.wire)
        } else {
          try {
            AuthApiResult.Ok(json.decodeFromJsonElement(serializer, obj))
          } catch (_: IllegalArgumentException) {
            // SerializationException text can quote the body (a TOTP seed, an invite token).
            AuthApiResult.Failure(AuthErrorCode.BAD_RESPONSE, AuthErrorCode.BAD_RESPONSE.wire)
          }
        }
      }
    }
}
