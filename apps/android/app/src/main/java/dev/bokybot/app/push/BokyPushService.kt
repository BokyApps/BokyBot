package dev.bokybot.app.push

import dev.bokybot.app.BuildConfig
import dev.bokybot.app.BokyApp
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.PushPayload
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * UnifiedPush's entrypoint into the app (AA-04). The connector binds this service with its
 * `org.unifiedpush.android.connector.PUSH_EVENT` filter, so a push arrives with no screen
 * open; the manifest keeps it unexported.
 *
 * The instance name is the Hub id ([PushRegistry]), so an event always says which Hub it is
 * for. An unknown instance — one left over after the Hub was removed — is ignored.
 */
class BokyPushService : PushService() {
  override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
    val hub = hub(instance) ?: return
    val keys = endpoint.pubKeySet
    if (keys == null) {
      // A registration without Web Push keys cannot be subscribed to; fail the pending caller
      // instead of letting it time out.
      PushBridge.complete(hub.id, PushRegistrationResult.Failed)
      return
    }
    val info = PushEndpointInfo(endpoint.url, keys.pubKey, keys.auth)
    PushRegistry.saveEndpoint(this, hub.id, info)
    PushBridge.complete(hub.id, PushRegistrationResult.Endpoint(info))
  }

  override fun onRegistrationFailed(reason: FailedReason, instance: String) {
    val hub = hub(instance) ?: return
    PushRegistry.clearEndpoint(this, hub.id)
    PushBridge.complete(hub.id, PushRegistrationResult.Failed)
  }

  override fun onUnregistered(instance: String) {
    val hub = hub(instance) ?: return
    PushRegistry.clearEndpoint(this, hub.id)
    PushBridge.complete(hub.id, PushRegistrationResult.Unregistered)
  }

  override fun onMessage(message: PushMessage, instance: String) {
    val hub = hub(instance) ?: return
    val container = (application as BokyApp).container
    if (container.secretStore.getSessionToken(hub.id) == null) return
    // Only the connector's decrypted plaintext may become a preview; a message it could not
    // decrypt falls back to the content-free notice rather than being parsed as if it were.
    val payload = if (message.decrypted) PushPayload.parse(message.content) else PushPayload.Wake
    val multipleHubs = hubs().size > 1
    container.notifier.show(hub, payload, multipleHubs)
  }

  private fun hub(instance: String): Hub? = hubs().firstOrNull { it.id == instance }

  private fun hubs(): List<Hub> = HubStore(PrefsKeyValue(this), BuildConfig.DEBUG).list()
}
