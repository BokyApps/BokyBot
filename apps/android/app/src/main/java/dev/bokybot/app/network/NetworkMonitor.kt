package dev.bokybot.app.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities

/**
 * Monitors Android default network changes via [ConnectivityManager.NetworkCallback] and
 * invokes [onNetworkRestored] whenever connectivity becomes available/switches so active
 * WebSocket connections recover immediately instead of waiting for backoff timers.
 */
class NetworkMonitor(
  context: Context,
  private val onNetworkRestored: () -> Unit,
) {
  private val manager =
    context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

  @Volatile
  private var registered = false

  @Volatile
  private var sawFirstCallback = false

  private val callback =
    object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        if (!sawFirstCallback) {
          sawFirstCallback = true
          return
        }
        onNetworkRestored()
      }

      override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
        if (networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
          networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        ) {
          if (sawFirstCallback) {
            onNetworkRestored()
          } else {
            sawFirstCallback = true
          }
        }
      }
    }

  fun start() {
    if (registered) return
    val cm = manager ?: return
    try {
      cm.registerDefaultNetworkCallback(callback)
      registered = true
    } catch (_: Exception) {
      // Ignore OEM security/too-many-requests exceptions.
    }
  }

  fun stop() {
    if (!registered) return
    val cm = manager ?: return
    try {
      cm.unregisterNetworkCallback(callback)
    } catch (_: Exception) {
      // Already unregistered.
    } finally {
      registered = false
      sawFirstCallback = false
    }
  }
}
