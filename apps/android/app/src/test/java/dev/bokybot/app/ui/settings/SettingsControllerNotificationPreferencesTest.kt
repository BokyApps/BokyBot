package dev.bokybot.app.ui.settings

import dev.bokybot.app.network.AuthHttpClient
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.protocol.NotificationPreferencesPatch
import dev.bokybot.app.rpc.HubSettingsRpcClient
import dev.bokybot.app.rpc.SettingsRpcTransport
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Test

class SettingsControllerNotificationPreferencesTest {
  @Test fun `get and set answers reach the cache of the Hub that was active when the call began`() = runTest {
    var hubPrefs = NotificationPreferences()
    val transport = SettingsRpcTransport { method, params ->
      if (method == "push.preferences.set") {
        hubPrefs = hubPrefs.copy(tasks = params["tasks"]?.jsonPrimitive?.boolean ?: hubPrefs.tasks)
      }
      buildJsonObject {
        putJsonObject("preferences") {
          put("messages", hubPrefs.messages); put("approvals", hubPrefs.approvals); put("errors", hubPrefs.errors)
          put("routines", hubPrefs.routines); put("tasks", hubPrefs.tasks)
        }
      }
    }
    val cached = mutableListOf<Pair<String, NotificationPreferences>>()
    var activeHub = "hub_a"
    val controller = SettingsController(
      rpcProvider = { HubSettingsRpcClient(transport) },
      account = SettingsAccountApi(AuthHttpClient(OkHttpClient(), false), { null }, { null }),
      stepUp = StepUpCoordinator(this, { _, _ -> error("no step-up") }, { false }),
      notificationPreferencesSink = { onlyIfUnchanged ->
        val bound = activeHub
        ({ prefs -> cached += "$bound:$onlyIfUnchanged" to prefs })
      },
    )
    assertEquals(NotificationPreferences(), controller.notificationPreferences())
    val after = controller.setNotificationPreferences(NotificationPreferencesPatch(tasks = true))
    assertEquals(true, after.tasks)
    activeHub = "hub_b"
    controller.setNotificationPreferences(NotificationPreferencesPatch(tasks = false))
    assertEquals(
      listOf(
        "hub_a:true" to NotificationPreferences(),
        "hub_a:false" to NotificationPreferences(tasks = true),
        "hub_b:false" to NotificationPreferences(tasks = false),
      ),
      cached,
    )
  }
}
