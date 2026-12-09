package dev.bokybot.app.rpc

import dev.bokybot.app.security.HubSecretFormats
import dev.bokybot.app.security.HubSecretStore

/**
 * Fail-closed TOFU (trust-on-first-use) verification of `hello.hubKeyId` against the Hub's
 * encrypted pin in [HubSecretStore], executed before `client.auth` ever sends a token.
 */
object HubKeyPinning {
  sealed interface Result {
    data class Pinned(val keyId: String) : Result

    data class Matched(val keyId: String) : Result

    data object NoKey : Result

    data class Mismatch(
      val pinnedKeyId: String,
      val offeredKeyId: String?,
    ) : Result

    data class InvalidOfferedKey(val offeredKeyId: String) : Result

    data object PinStorageFailed : Result
  }

  fun verify(
    store: HubSecretStore,
    hubId: String,
    offeredKeyId: String?,
  ): Result {
    if (offeredKeyId != null && !HubSecretFormats.isValidKeyFingerprint(offeredKeyId)) {
      return Result.InvalidOfferedKey(offeredKeyId)
    }
    val pinned = store.getPinnedHubKeyId(hubId)
    if (offeredKeyId == null) {
      return if (pinned == null) Result.NoKey else Result.Mismatch(pinned, null)
    }
    if (pinned == null) {
      return if (store.setPinnedHubKeyId(hubId, offeredKeyId)) {
        Result.Pinned(offeredKeyId)
      } else {
        Result.PinStorageFailed
      }
    }
    return if (pinned == offeredKeyId) {
      Result.Matched(pinned)
    } else {
      Result.Mismatch(pinned, offeredKeyId)
    }
  }

  /** Explicit user re-trust action when a Hub's identity key has legitimately rotated. */
  fun trustNewKey(
    store: HubSecretStore,
    hubId: String,
    newKeyId: String?,
  ): Boolean {
    if (newKeyId == null) {
      store.clearPinnedHubKeyId(hubId)
      return true
    }
    return store.setPinnedHubKeyId(hubId, newKeyId)
  }
}
