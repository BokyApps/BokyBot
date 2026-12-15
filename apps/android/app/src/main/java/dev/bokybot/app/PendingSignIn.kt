package dev.bokybot.app

import android.content.Context
import android.content.SharedPreferences

/**
 * The sign-in attempt that is waiting in the Custom Tab (AA-01). It lives in memory while
 * the activity does, but the browser may be the last thing the process remembers: keeping
 * the state and the PKCE verifier here lets the callback complete after a process death, and
 * it is cleared the moment it is used. App-private storage; the token is not here.
 */
class PendingSignIn(context: Context) {
  private val prefs: SharedPreferences =
    context.applicationContext.getSharedPreferences("signin", Context.MODE_PRIVATE)

  fun save(
    hubId: String,
    state: String,
    verifier: String,
    startedAt: Long = System.currentTimeMillis(),
    pairingUserCode: String? = null,
    stepUp: Boolean = false,
  ) {
    prefs
      .edit()
      .putString(KEY_HUB, hubId)
      .putString(KEY_STATE, state)
      .putString(KEY_VERIFIER, verifier)
      .putLong(KEY_STARTED, startedAt)
      .putString(KEY_PAIRING_CODE, pairingUserCode)
      .putBoolean(KEY_STEP_UP, stepUp)
      .apply()
  }

  fun hubId(now: Long = System.currentTimeMillis()): String? {
    val hubId = prefs.getString(KEY_HUB, null) ?: return null
    val started = prefs.getLong(KEY_STARTED, 0)
    if (started <= 0 || now - started > MAX_AGE_MS) {
      clear()
      return null
    }
    return hubId
  }

  fun clearIfHub(hubId: String) {
    if (prefs.getString(KEY_HUB, null) == hubId) clear()
  }

  /** The attempt, or null when this is another Hub's attempt or it has expired. */
  fun read(hubId: String, now: Long = System.currentTimeMillis()): Attempt? {
    if (prefs.getString(KEY_HUB, null) != hubId) return null
    val state = prefs.getString(KEY_STATE, null) ?: return null
    val verifier = prefs.getString(KEY_VERIFIER, null) ?: return null
    val started = prefs.getLong(KEY_STARTED, 0)
    if (started <= 0 || now - started > MAX_AGE_MS) {
      // The Hub's one-time code lives five minutes; an older attempt can never complete.
      clear()
      return null
    }
    return Attempt(
      state,
      verifier,
      started,
      prefs.getString(KEY_PAIRING_CODE, null),
      stepUp = prefs.getBoolean(KEY_STEP_UP, false),
    )
  }

  fun clear() {
    prefs.edit().remove(KEY_HUB).remove(KEY_STATE).remove(KEY_VERIFIER).remove(KEY_STARTED)
      .remove(KEY_PAIRING_CODE).remove(KEY_STEP_UP).apply()
  }

  /**
   * [pairingUserCode]: a device-pairing re-auth to resume. [stepUp]: a Settings step-up
   * (passkey) re-auth to confirm. Either way the code is exchanged with the current token
   * (`reauth: true`) instead of starting a new session.
   */
  data class Attempt(
    val state: String,
    val verifier: String,
    val startedAt: Long,
    val pairingUserCode: String?,
    val stepUp: Boolean = false,
  ) {
    val isReauth: Boolean get() = pairingUserCode != null || stepUp
  }

  companion object {
    /** Matches the Hub's `APP_CODE_TTL_MS`; a callback after this cannot be exchanged. */
    const val MAX_AGE_MS = 5 * 60_000L

    private const val KEY_HUB = "hub"
    private const val KEY_STATE = "state"
    private const val KEY_VERIFIER = "verifier"
    private const val KEY_STARTED = "started"
    private const val KEY_PAIRING_CODE = "pairing_code"
    private const val KEY_STEP_UP = "step_up"
  }
}
