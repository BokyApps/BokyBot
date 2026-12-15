package dev.bokybot.app.node

import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.security.AesGcmSecretCipher

/** Keeps the pending proof key available if Android reclaims the process in the browser. */
internal class AndroidPairingRequests(
  private val prefs: KeyValue,
  private val cipher: AesGcmSecretCipher,
) {
  fun load(hubId: String): NodePairingClient.PendingPairing? {
    val key = requestKey(hubId)
    val raw = prefs.get(key) ?: return null
    val json = cipher.decrypt(raw, key.toByteArray(Charsets.UTF_8)) ?: return null
    return runCatching {
      RpcFrameCodec.JsonFormat.decodeFromString(NodePairingClient.PendingPairing.serializer(), json)
    }.getOrNull()?.takeIf { it.hubId == hubId }
  }

  fun save(pending: NodePairingClient.PendingPairing): Boolean {
    val key = requestKey(pending.hubId)
    val json = RpcFrameCodec.JsonFormat.encodeToString(NodePairingClient.PendingPairing.serializer(), pending)
    val encoded = cipher.encrypt(json, key.toByteArray(Charsets.UTF_8)) ?: return false
    prefs.put(key, encoded)
    return true
  }

  fun clear(hubId: String) {
    prefs.put(requestKey(hubId), null)
    prefs.put(browserKey(hubId), null)
  }

  fun openedApprovalPage(pending: NodePairingClient.PendingPairing) {
    prefs.put(browserKey(pending.hubId), pending.userCode)
  }

  fun awaitsBrowserApproval(pending: NodePairingClient.PendingPairing): Boolean =
    prefs.get(browserKey(pending.hubId)) == pending.userCode

  private fun requestKey(hubId: String) = "device_access.pending_pairing.$hubId"

  private fun browserKey(hubId: String) = "device_access.browser_pairing.$hubId"
}
