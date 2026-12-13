package dev.bokybot.app.push

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.core.VapidKey
import org.unifiedpush.android.connector.UnifiedPush

/** The endpoint and Web Push keys a distributor assigned to one Hub instance. */
data class PushEndpointInfo(val url: String, val p256dh: String, val auth: String)

/**
 * One UnifiedPush instance per Hub (AA-04; the design's "Decisions" 2 and 4). The instance
 * name is the Hub's own id, so each Hub has its own endpoint, key pair and subscription, and
 * removing a Hub unregisters only that Hub.
 *
 * `play` embeds the FOSS FCM distributor, so `tryUseCurrentOrDefaultDistributor` finds it when
 * no external distributor is installed; `foss` has none of its own, so without ntfy (or
 * another distributor) the page gets `push.error no_distributor`.
 */
object PushRegistry {
  /** No distributor applied, so a registration cannot be attempted. */
  enum class Failure(val reason: String) {
    NO_DISTRIBUTOR("no_distributor"),
    PERMISSION_DENIED("permission_denied"),
    FAILED("failed"),
  }

  /**
   * Asks the person for `POST_NOTIFICATIONS` through the calling activity, which owns the
   * result plumbing. A refusal means no registration: an endpoint that can never show a
   * notice would just be a wake-up the person asked not to receive.
   */
  fun interface PermissionPrompt {
    fun request(onResult: (Boolean) -> Unit)
  }

  /**
   * Registers this Hub's instance. Success is reported later by [BokyPushService.onNewEndpoint]
   * through [PushBridge], because the distributor answers asynchronously; only a failure is
   * returned here.
   */
  fun register(
    activity: Activity,
    hub: Hub,
    vapidKey: String,
    prompt: PermissionPrompt,
    onRegistering: () -> Unit,
    onFailure: (Failure) -> Unit,
  ) {
    // The bridge refuses a bad key already; this keeps the contract true for any other caller.
    if (!VapidKey.isValid(vapidKey)) {
      onFailure(Failure.FAILED)
      return
    }
    val needsPermission =
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) !=
        PackageManager.PERMISSION_GRANTED
    if (needsPermission) {
      prompt.request { granted ->
        if (granted) useDistributor(activity, hub, vapidKey, onRegistering, onFailure) else onFailure(Failure.PERMISSION_DENIED)
      }
    } else {
      useDistributor(activity, hub, vapidKey, onRegistering, onFailure)
    }
  }

  /** Forgets this Hub's instance and its stored endpoint. Safe when it was never registered. */
  fun unregister(context: Context, hub: Hub) {
    try {
      UnifiedPush.unregister(context, hub.id)
    } catch (_: Exception) {
      // A distributor that is already gone is not a reason to keep our own state.
    }
    store(context).clear(hub.id)
    PushBridge.clear(hub.id)
  }

  fun saveEndpoint(context: Context, hubId: String, endpoint: PushEndpointInfo) {
    store(context).save(hubId, endpoint)
  }

  fun endpoint(context: Context, hubId: String): PushEndpointInfo? = store(context).get(hubId)

  fun hasDistributor(context: Context): Boolean =
    try { UnifiedPush.getDistributors(context).isNotEmpty() } catch (_: Exception) { false }

  fun clearEndpoint(context: Context, hubId: String) {
    store(context).clear(hubId)
  }

  private fun useDistributor(
    activity: Activity,
    hub: Hub,
    vapidKey: String,
    onRegistering: () -> Unit,
    onFailure: (Failure) -> Unit,
  ) {
    try {
      // The Activity overload: it may need to open the distributor picker for the person.
      UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { ok ->
        if (!ok) {
          onFailure(Failure.NO_DISTRIBUTOR)
          return@tryUseCurrentOrDefaultDistributor
        }
        try {
          // The embedded FCM distributor refuses a registration without a VAPID key, which
          // is why the page sends the Hub's push.config key with every push.register.
          onRegistering()
          UnifiedPush.register(activity, hub.id, hub.name, vapidKey)
        } catch (_: Exception) {
          // VapidNotValidException is unreachable after the check above; anything else here
          // is a distributor that could not accept the registration.
          onFailure(Failure.FAILED)
        }
      }
    } catch (_: Exception) {
      onFailure(Failure.FAILED)
    }
  }

  private fun store(context: Context): PushStore =
    PushStore(PrefsKeyValue(context.applicationContext, "push"))
}

/**
 * The endpoint and keys per Hub, in app-private preferences. They are not secret from the
 * phone's owner (the public key is public), but they are kept out of the page and the logs.
 */
internal class PushStore(private val store: KeyValue) {
  fun save(hubId: String, endpoint: PushEndpointInfo) {
    store.put(key(hubId, "endpoint"), endpoint.url)
    store.put(key(hubId, "p256dh"), endpoint.p256dh)
    store.put(key(hubId, "auth"), endpoint.auth)
  }

  fun get(hubId: String): PushEndpointInfo? {
    val url = store.get(key(hubId, "endpoint")) ?: return null
    val p256dh = store.get(key(hubId, "p256dh")) ?: return null
    val auth = store.get(key(hubId, "auth")) ?: return null
    return PushEndpointInfo(url, p256dh, auth)
  }

  fun clear(hubId: String) {
    for (name in NAMES) store.put(key(hubId, name), null)
  }

  private fun key(hubId: String, name: String): String = "push.$hubId.$name"

  private companion object {
    val NAMES = listOf("endpoint", "p256dh", "auth")
  }
}
