package dev.bokybot.app.push

import dev.bokybot.app.BuildConfig
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.core.Bridge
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
      // A registration without Web Push keys cannot be subscribed to; fail the pending page
      // instead of letting it time out.
      PushBridge.complete(hub.id, Bridge.pushError("failed"))
      return
    }
    val info = PushEndpointInfo(endpoint.url, keys.pubKey, keys.auth)
    PushRegistry.saveEndpoint(this, hub.id, info)
    // A page that called push.register is waiting; no page means nobody needs the endpoint now.
    val reply = Bridge.pushEndpoint(info.url, info.p256dh, info.auth) ?: return
    PushBridge.complete(hub.id, reply)
  }

  override fun onRegistrationFailed(reason: FailedReason, instance: String) {
    val hub = hub(instance) ?: return
    PushRegistry.clearEndpoint(this, hub.id)
    // The connector's FailedReason is always specific (INTERNAL_ERROR, NETWORK,
    // ACTION_REQUIRED, VAPID_REQUIRED) and never "no distributor": a missing distributor
    // is PushRegistry's own answer (`tryUseCurrentOrDefaultDistributor` returned false),
    // which reaches the page as `push.error no_distributor` before a registration could be
    // attempted. Here the page's vocabulary has one word for all of these — "failed" — and
    // the pending wait is completed either way, so no page hangs on a reason it cannot see.
    PushBridge.complete(hub.id, Bridge.pushError("failed"))
  }

  override fun onUnregistered(instance: String) {
    val hub = hub(instance) ?: return
    PushRegistry.clearEndpoint(this, hub.id)
    PushBridge.complete(hub.id, Bridge.pushUnregistered())
  }

  override fun onMessage(message: PushMessage, instance: String) {
    val hub = hub(instance) ?: return
    // The page's own socket already shows the reply while it is in front.
    if (ForegroundHub.isForeground(hub.id)) return
    // Only the connector's decrypted plaintext may become a preview; a message it could not
    // decrypt falls back to the content-free notice rather than being parsed as if it were.
    val payload = if (message.decrypted) PushPayload.parse(message.content) else PushPayload.Wake
    val multipleHubs = hubs().size > 1
    Notifier(this).show(hub, payload, multipleHubs)
  }

  private fun hub(instance: String): Hub? = hubs().firstOrNull { it.id == instance }

  private fun hubs(): List<Hub> = HubStore(PrefsKeyValue(this), BuildConfig.DEBUG).list()
}
