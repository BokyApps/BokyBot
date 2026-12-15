package dev.bokybot.app.ui.settings

import dev.bokybot.app.network.AuthApiException
import dev.bokybot.app.network.AuthApiResult
import dev.bokybot.app.network.AuthErrorCode
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.rpc.HubTransportException
import dev.bokybot.app.rpc.RpcCallException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class StepUpCoordinatorTest {
  private fun reauthRequired() = RpcCallException(ErrorCode.REAUTH_REQUIRED, "confirm it's you")

  private class Outcome<T> {
    val successes = mutableListOf<T>()
    val errors = mutableListOf<String>()
  }

  private fun TestScope.coordinator(
    passwordResult: (String, String?) -> AuthApiResult<Unit> = { _, _ -> AuthApiResult.Ok(Unit) },
    hasTotp: Boolean? = false,
    seenPasswords: MutableList<Pair<String, String?>> = mutableListOf(),
  ) = StepUpCoordinator(
    scope = this,
    reauthWithPassword = { pw, totp ->
      seenPasswords += pw to totp
      passwordResult(pw, totp)
    },
    hasTotp = { hasTotp },
  )

  @Test
  fun `success needs no prompt`() = runTest {
    val c = coordinator()
    val out = Outcome<Int>()
    c.runWithStepUp<Int>("x", { 42 }, { out.successes += it }, { out.errors += it })
    advanceUntilIdle()
    assertEquals(listOf(42), out.successes)
    assertNull(c.prompt.value)
  }

  @Test
  fun `non step-up failures report plain words without a prompt`() = runTest {
    val c = coordinator()
    val out = Outcome<Unit>()
    c.runWithStepUp<Unit>("x", { throw HubTransportException("not connected") }, { out.successes += it }, { out.errors += it })
    advanceUntilIdle()
    assertEquals(1, out.errors.size)
    assertTrue(out.errors.single().contains("Not connected"))
    assertNull(c.prompt.value)
  }

  @Test
  fun `reauth required parks the action and retries once after the password proof`() = runTest {
    var attempts = 0
    val seen = mutableListOf<Pair<String, String?>>()
    val c = coordinator(seenPasswords = seen)
    val out = Outcome<String>()
    c.runWithStepUp<String>(
      "Reveal this secret",
      {
        attempts++
        if (attempts == 1) throw reauthRequired()
        "revealed"
      },
      { out.successes += it },
      { out.errors += it },
    )
    advanceUntilIdle()
    val prompt = c.prompt.value
    assertNotNull(prompt)
    assertEquals("Reveal this secret", prompt!!.reason)
    assertTrue(c.isPending)

    c.submitPassword("pw", " 123456 ")
    advanceUntilIdle()
    assertEquals(listOf("pw" to "123456"), seen)
    assertEquals(2, attempts)
    assertEquals(listOf("revealed"), out.successes)
    assertTrue(out.errors.isEmpty())
    assertNull(c.prompt.value)
    assertFalse(c.isPending)
  }

  @Test
  fun `http reauth_required also triggers step-up`() = runTest {
    var attempts = 0
    val c = coordinator()
    val out = Outcome<Unit>()
    c.runWithStepUp<Unit>(
      "Add a passkey",
      {
        attempts++
        if (attempts == 1) {
          throw AuthApiException(AuthApiResult.Failure(AuthErrorCode.REAUTH_REQUIRED, "reauth_required", httpStatus = 403))
        }
      },
      { out.successes += it },
      { out.errors += it },
    )
    advanceUntilIdle()
    assertNotNull(c.prompt.value)
    c.onPasskeyConfirmed()
    advanceUntilIdle()
    assertEquals(2, attempts)
    assertEquals(1, out.successes.size)
  }

  @Test
  fun `wrong password keeps the prompt with an error and the action parked`() = runTest {
    val c = coordinator(passwordResult = { _, _ -> AuthApiResult.Failure(AuthErrorCode.INVALID, "invalid", httpStatus = 401) })
    val out = Outcome<Unit>()
    c.runWithStepUp<Unit>("x", { throw reauthRequired() }, { out.successes += it }, { out.errors += it })
    advanceUntilIdle()
    c.submitPassword("wrong", null)
    advanceUntilIdle()
    val prompt = c.prompt.value!!
    assertFalse(prompt.busy)
    assertEquals(AuthErrorCode.INVALID.userMessage, prompt.error)
    assertTrue(c.isPending)
    assertTrue(out.errors.isEmpty())
  }

  @Test
  fun `totp_required switches the prompt to ask for the code`() = runTest {
    val c = coordinator(passwordResult = { _, totp ->
      if (totp == null) AuthApiResult.Failure(AuthErrorCode.TOTP_REQUIRED, "totp_required") else AuthApiResult.Ok(Unit)
    })
    c.runWithStepUp<Unit>("x", { throw reauthRequired() }, {}, {})
    advanceUntilIdle()
    assertFalse(c.prompt.value!!.hasTotp)
    c.submitPassword("pw", null)
    advanceUntilIdle()
    assertTrue(c.prompt.value!!.hasTotp)
  }

  @Test
  fun `known totp shows on the prompt from the auth state`() = runTest {
    val c = coordinator(hasTotp = true)
    c.runWithStepUp<Unit>("x", { throw reauthRequired() }, {}, {})
    advanceUntilIdle()
    assertTrue(c.prompt.value!!.hasTotp)
  }

  @Test
  fun `empty password is refused locally`() = runTest {
    val seen = mutableListOf<Pair<String, String?>>()
    val c = coordinator(seenPasswords = seen)
    c.runWithStepUp<Unit>("x", { throw reauthRequired() }, {}, {})
    advanceUntilIdle()
    c.submitPassword("", null)
    advanceUntilIdle()
    assertTrue(seen.isEmpty())
    assertNotNull(c.prompt.value!!.error)
  }

  @Test
  fun `cancel drops every parked action and reports cancelled`() = runTest {
    val c = coordinator()
    val out = Outcome<Unit>()
    c.runWithStepUp<Unit>("a", { throw reauthRequired() }, { out.successes += it }, { out.errors += it })
    c.runWithStepUp<Unit>("b", { throw reauthRequired() }, { out.successes += it }, { out.errors += it })
    advanceUntilIdle()
    assertEquals("b", c.prompt.value!!.reason)
    c.cancel()
    advanceUntilIdle()
    assertNull(c.prompt.value)
    assertEquals(listOf(StepUpCoordinator.CANCELLED, StepUpCoordinator.CANCELLED), out.errors)
    assertTrue(out.successes.isEmpty())
  }

  @Test
  fun `a second reauth after confirming is reported instead of looping`() = runTest {
    val c = coordinator()
    val out = Outcome<Unit>()
    var attempts = 0
    c.runWithStepUp<Unit>(
      "x",
      {
        attempts++
        throw reauthRequired()
      },
      { out.successes += it },
      { out.errors += it },
    )
    advanceUntilIdle()
    c.submitPassword("pw", null)
    advanceUntilIdle()
    assertEquals(2, attempts)
    assertEquals(listOf(StepUpCoordinator.STILL_REQUIRED), out.errors)
    assertNull(c.prompt.value)
  }

  @Test
  fun `passkey failure keeps the prompt open`() = runTest {
    val c = coordinator()
    c.runWithStepUp<Unit>("x", { throw reauthRequired() }, {}, {})
    advanceUntilIdle()
    c.onPasskeyFailed("Sign-in was refused")
    assertEquals("Sign-in was refused", c.prompt.value!!.error)
    assertTrue(c.isPending)
  }

  @Test
  fun `isReauthRequired recognizes only step-up errors`() {
    assertTrue(StepUpCoordinator.isReauthRequired(reauthRequired()))
    assertFalse(StepUpCoordinator.isReauthRequired(RpcCallException(ErrorCode.FORBIDDEN, "no")))
    assertFalse(StepUpCoordinator.isReauthRequired(AuthApiException(AuthApiResult.Failure(AuthErrorCode.INVALID, "invalid"))))
  }
}

