package dev.bokybot.app.ui.settings

import dev.bokybot.app.network.AuthApiException
import dev.bokybot.app.network.AuthApiResult
import dev.bokybot.app.network.AuthErrorCode
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.rpc.RpcCallException
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * The "Confirm it's you" sheet's state. [hasTotp] asks for the authenticator code too;
 * [busy] while a password proof is being checked; [error] is plain words (never a secret).
 */
data class StepUpPromptState(
  val reason: String,
  val hasTotp: Boolean = false,
  val busy: Boolean = false,
  val error: String? = null,
)

/**
 * Generalized step-up re-authentication (T1.02) for every Settings action.
 *
 * When an action fails with `ErrorCode.REAUTH_REQUIRED` (RPC) or `reauth_required` (HTTP), the
 * action is parked, [prompt] shows, and the person proves it's them with their password (+
 * TOTP) via `POST /api/auth/reauth`, or with a passkey through the Custom Tab re-auth flow
 * (the caller reports that with [onPasskeyConfirmed]). On success every parked action is
 * retried once; a second `reauth_required` is reported instead of looping. [cancel] drops the
 * parked actions and reports "Cancelled." to each so no spinner is left behind.
 *
 * All state lives in memory: a password or TOTP code is passed straight to [reauthWithPassword]
 * and never kept.
 */
class StepUpCoordinator(
  private val scope: CoroutineScope,
  private val reauthWithPassword: suspend (password: String, totp: String?) -> AuthApiResult<Unit>,
  private val hasTotp: suspend () -> Boolean? = { null },
) {
  companion object {
    const val CANCELLED = "Cancelled."
    const val STILL_REQUIRED = "Confirm it's you first."

    /** Whether [error] is the Hub asking for a recent sign-in (RPC `-32010` or HTTP `reauth_required`). */
    fun isReauthRequired(error: Throwable): Boolean =
      (error is RpcCallException && error.code == ErrorCode.REAUTH_REQUIRED) ||
        (error is AuthApiException && error.failure.code == AuthErrorCode.REAUTH_REQUIRED)
  }

  private class Parked(
    val retry: suspend () -> Unit,
    val onCancelled: () -> Unit,
  )

  private val lock = Any()
  private val parked = ArrayList<Parked>()
  private var knownHasTotp = false

  private val _prompt = MutableStateFlow<StepUpPromptState?>(null)
  val prompt: StateFlow<StepUpPromptState?> = _prompt.asStateFlow()

  /** True while actions wait for a step-up proof. */
  val isPending: Boolean get() = synchronized(lock) { parked.isNotEmpty() }

  /**
   * Runs [block]; on success calls [onSuccess]. If the Hub asks for step-up, parks the call,
   * shows the prompt, and retries it once after the person confirms. Other failures go to
   * [onError] as plain words ([settingsErrorText]).
   */
  fun <T> runWithStepUp(
    reason: String,
    block: suspend () -> T,
    onSuccess: (T) -> Unit,
    onError: (String) -> Unit,
  ): Job =
    scope.launch {
      try {
        onSuccess(block())
      } catch (e: CancellationException) {
        throw e
      } catch (e: Throwable) {
        if (!isReauthRequired(e)) {
          onError(settingsErrorText(e))
          return@launch
        }
        park(
          reason,
          Parked(
            retry = {
              try {
                onSuccess(block())
              } catch (c: CancellationException) {
                throw c
              } catch (again: Throwable) {
                onError(if (isReauthRequired(again)) STILL_REQUIRED else settingsErrorText(again))
              }
            },
            onCancelled = { onError(CANCELLED) },
          ),
        )
      }
    }

  /**
   * Parks [retry] behind a step-up prompt without running anything first (e.g. a screen that
   * already knows `recent == false` before a sensitive action).
   */
  fun requestStepUp(reason: String, retry: suspend () -> Unit, onCancelled: () -> Unit = {}) {
    park(reason, Parked(retry, onCancelled))
  }

  private fun park(reason: String, action: Parked) {
    synchronized(lock) { parked += action }
    _prompt.update { current ->
      current?.copy(reason = reason) ?: StepUpPromptState(reason = reason, hasTotp = knownHasTotp)
    }
    scope.launch {
      val totp =
        try {
          hasTotp()
        } catch (e: CancellationException) {
          throw e
        } catch (_: Throwable) {
          null
        }
      if (totp != null) {
        knownHasTotp = totp
        _prompt.update { state -> state?.let { it.copy(hasTotp = totp || it.hasTotp) } }
      }
    }
  }

  /** Confirms with the password (and TOTP code when the account has one). */
  fun submitPassword(password: String, totp: String?) {
    val current = _prompt.value ?: return
    if (current.busy) return
    if (password.isEmpty()) {
      _prompt.value = current.copy(error = "Enter your password.")
      return
    }
    _prompt.value = current.copy(busy = true, error = null)
    scope.launch {
      val result =
        try {
          reauthWithPassword(password, totp?.trim()?.takeIf { it.isNotEmpty() })
        } catch (e: CancellationException) {
          throw e
        } catch (_: Throwable) {
          AuthApiResult.Failure(AuthErrorCode.NETWORK, AuthErrorCode.NETWORK.wire)
        }
      when (result) {
        is AuthApiResult.Ok -> confirmed()
        is AuthApiResult.Failure -> {
          val needsTotp = result.code == AuthErrorCode.TOTP_REQUIRED
          if (needsTotp) knownHasTotp = true
          _prompt.update { state ->
            state?.let {
              it.copy(
                busy = false,
                hasTotp = it.hasTotp || needsTotp,
                error = result.displayText,
              )
            }
          }
        }
      }
    }
  }

  /** The passkey Custom Tab re-auth succeeded (`exchangeCode(..., reauthToken)` returned OK). */
  fun onPasskeyConfirmed() {
    confirmed()
  }

  /** The passkey Custom Tab re-auth failed or was refused; keep the prompt with [message]. */
  fun onPasskeyFailed(message: String) {
    _prompt.update { it?.copy(busy = false, error = message) }
  }

  /** Clears the prompt and drops every parked action (each is told "Cancelled."). */
  fun cancel() {
    val dropped = drain()
    _prompt.value = null
    dropped.forEach { runCatching { it.onCancelled() } }
  }

  private fun confirmed() {
    val toRetry = drain()
    _prompt.value = null
    toRetry.forEach { action -> scope.launch { action.retry() } }
  }

  private fun drain(): List<Parked> =
    synchronized(lock) {
      val copy = parked.toList()
      parked.clear()
      copy
    }
}
