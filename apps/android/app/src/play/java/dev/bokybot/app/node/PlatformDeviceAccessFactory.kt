package dev.bokybot.app.node

import android.content.Context
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.security.HubSecretStore
import okhttp3.OkHttpClient

object PlatformDeviceAccessFactory {
  @Suppress("UNUSED_PARAMETER")
  fun create(
    context: Context,
    prefs: KeyValue,
    hubStore: HubStore,
    secretStore: HubSecretStore,
    baseHttpClient: OkHttpClient,
    allowLoopbackHttp: Boolean,
  ): DeviceAccessController = PlayDeviceAccessController()
}
