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

  private val availability = NetworkAvailability<Network>()

  private val callback =
    object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        availability.available(network)
      }

      override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
        val usable = networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
          networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        if (availability.capabilities(network, usable)) onNetworkRestored()
      }

      override fun onLost(network: Network) {
        availability.lost(network)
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
      availability.reset()
    }
  }
}

/** Ignores bandwidth/signal updates; wakes once on a validated handover or restoration. */
internal class NetworkAvailability<T> {
  private var current: T? = null
  private var usable = false

  @Synchronized fun available(network: T) {
    if (current != network) {
      current = network
      usable = false
    }
  }

  @Synchronized fun capabilities(network: T, isUsable: Boolean): Boolean {
    if (network != current) return false
    val restored = isUsable && !usable
    usable = isUsable
    return restored
  }

  @Synchronized fun lost(network: T) {
    if (current == network) {
      current = null
      usable = false
    }
  }

  @Synchronized fun reset() {
    current = null
    usable = false
  }
}
