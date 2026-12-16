package dev.bokybot.app.rpc

import dev.bokybot.app.protocol.AllOrList
import dev.bokybot.app.protocol.BotBrain
import dev.bokybot.app.protocol.BotFieldsInput
import dev.bokybot.app.protocol.BotSandbox
import dev.bokybot.app.protocol.BotUpdate
import dev.bokybot.app.protocol.BridgeCreateInput
import dev.bokybot.app.protocol.BridgeUpdateInput
import dev.bokybot.app.protocol.ConnectorConnectInput
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.GitAccountUpdateInput
import dev.bokybot.app.protocol.NotificationPreferencesPatch
import dev.bokybot.app.protocol.Patch
import dev.bokybot.app.protocol.ProviderAddInput
import dev.bokybot.app.protocol.PurelymailInput
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.SandboxPath
import dev.bokybot.app.protocol.SecretUse
import dev.bokybot.app.protocol.VaultItemFields
import dev.bokybot.app.protocol.VaultItemTypes
import dev.bokybot.app.protocol.VaultItemUpdateFields
import dev.bokybot.app.protocol.VaultValues
import dev.bokybot.app.protocol.WikiWriteInput
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class HubSettingsRpcClientTest {
  private class Recorder(var reply: (String, JsonObject) -> JsonObject = { _, _ -> JsonObject(emptyMap()) }) : SettingsRpcTransport {
    val calls = mutableListOf<Pair<String, JsonObject>>()

    override suspend fun call(method: String, params: JsonObject): JsonObject {
      calls += method to params
      return reply(method, params)
    }

    val last: Pair<String, JsonObject> get() = calls.last()
  }

  private val ok = buildJsonObject { put("ok", true) }
  private val removed = buildJsonObject { put("removed", true) }

  private fun appJson(id: String = "ext_1") =
    buildJsonObject {
      put("id", id)
      put("userId", "usr_1")
      put("name", "Zapier")
      put("slug", "zapier")
      put("enabled", true)
      put("botIds", JsonArray(listOf(JsonPrimitive("bot_1"))))
      put("tokenPrefix", "boky_ext_ab")
      put("webhookUrl", JsonNull)
      put("hasWebhookSecret", false)
      put("allowPrivateWebhook", false)
      put("pendingOutboxCount", 0)
      put("createdAt", 1L)
      put("updatedAt", 1L)
      put("lastSeenAt", JsonNull)
    }

  private fun botJson() =
    buildJsonObject {
      putJsonObject("bot") {
        put("id", "bot_1")
        put("name", "Coder")
      }
    }

  @Test
  fun `bot update sends patches - keep omits, clear sends null, set sends value`() = runTest {
    val rec = Recorder { _, _ -> botJson() }
    val client = HubSettingsRpcClient(rec)
    client.updateBot(
      "bot_1",
      BotUpdate(
        fields =
          BotFieldsInput(
            name = "Coder",
            allowedDevices = AllOrList.Only(listOf("dev_1")),
            sandbox = BotSandbox(BotSandbox.MODE_SCOPED, listOf(SandboxPath("dev_1", "/srv", ro = true))),
          ),
        reasoningEffort = Patch.Clear,
        brain = Patch.Set(BotBrain.harness("codex", "main", model = "gpt-5")),
      ),
    )
    val (method, params) = rec.last
    assertEquals("bot.update", method)
    assertEquals("bot_1", params["botId"]!!.jsonPrimitive.content)
    assertEquals(JsonNull, params["reasoningEffort"])
    assertFalse("Keep must omit the key", params.containsKey("backupBrain"))
    assertFalse(params.containsKey("proactive"))
    val brain = params["brain"]!!.jsonObject
    assertEquals("harness", brain["kind"]!!.jsonPrimitive.content)
    assertEquals("codex", brain["runtimeId"]!!.jsonPrimitive.content)
    assertFalse("null brain fields are omitted", brain.containsKey("providerId"))
    assertEquals(listOf("dev_1"), params["allowedDevices"]!!.jsonArray.map { it.jsonPrimitive.content })
    assertEquals("scoped", params["sandbox"]!!.jsonObject["mode"]!!.jsonPrimitive.content)
    assertEquals(1, params["sandbox"]!!.jsonObject["paths"]!!.jsonArray.size)
  }

  @Test
  fun `sandboxed bot sandbox carries no paths key`() = runTest {
    val rec = Recorder { _, _ -> botJson() }
    HubSettingsRpcClient(rec).createBot(BotUpdate(fields = BotFieldsInput(name = "Boss", sandbox = BotSandbox())))
    val (method, params) = rec.last
    assertEquals("bot.create", method)
    assertEquals(setOf("mode"), params["sandbox"]!!.jsonObject.keys)
    assertFalse(params.containsKey("botId"))
  }

  @Test(expected = IllegalArgumentException::class)
  fun `create bot without a name is refused locally`() = runTest {
    HubSettingsRpcClient(Recorder()).createBot(BotUpdate())
  }

  @Test
  fun `bridge methods use exact bridge ts keys`() = runTest {
    val rec =
      Recorder { method, _ ->
        when (method) {
          "bridge.create" ->
            buildJsonObject {
              put("app", appJson())
              put("token", "boky_ext_" + "a".repeat(43))
            }
          "bridge.update" -> buildJsonObject { put("app", appJson()) }
          "bridge.rotateToken" ->
            buildJsonObject {
              put("app", appJson())
              put("token", "boky_ext_" + "b".repeat(43))
            }
          "bridge.delete" -> ok
          "bridge.testWebhook" ->
            buildJsonObject {
              put("ok", false)
              put("status", 502)
              put("latencyMs", 12)
              put("error", "bad gateway")
            }
          else -> buildJsonObject { put("apps", JsonArray(listOf(appJson()))) }
        }
      }
    val client = HubSettingsRpcClient(rec)

    val created = client.createBridgeApp(BridgeCreateInput(name = "Zapier", botIds = listOf("bot_1"), generateWebhookSecret = true))
    assertEquals("bridge.create", rec.last.first)
    assertEquals(setOf("name", "botIds", "generateWebhookSecret"), rec.last.second.keys)
    assertTrue(created.token.startsWith("boky_ext_"))

    client.updateBridgeApp(BridgeUpdateInput(id = "ext_1", webhookUrl = Patch.Clear, enabled = false))
    assertEquals(JsonNull, rec.last.second["webhookUrl"])
    assertEquals(false, rec.last.second["enabled"]!!.jsonPrimitive.content.toBoolean())
    assertFalse(rec.last.second.containsKey("botIds"))

    client.rotateBridgeToken("ext_1")
    assertEquals("bridge.rotateToken" to buildJsonObject { put("id", "ext_1") }, rec.last)

    assertTrue(client.deleteBridgeApp("ext_1").ok)
    val test = client.testBridgeWebhook("ext_1")
    assertEquals(502, test.status)
    assertEquals(1, client.listBridgeApps().apps.size)
  }

  @Test
  fun `secret-bearing params reach the transport but never echo back`() = runTest {
    val rec =
      Recorder { method, _ ->
        when (method) {
          "vault.add" ->
            buildJsonObject {
              putJsonObject("item") {
                put("id", "vlt_1")
                put("type", "api_key")
                put("name", "Tavily")
                put("bots", "all")
              }
            }
          else -> buildJsonObject { putJsonObject("provider") { put("id", "prv_1"); put("name", "OpenRouter") } }
        }
      }
    val client = HubSettingsRpcClient(rec)
    client.vaultAdd(VaultItemTypes.API_KEY, VaultItemFields(name = "Tavily", bots = AllOrList.All), VaultValues.apiKey("tvly-key"))
    val params = rec.last.second
    assertEquals("vault.add", rec.last.first)
    assertEquals("tvly-key", params["values"]!!.jsonObject["key"]!!.jsonPrimitive.content)
    assertEquals("all", params["fields"]!!.jsonObject["bots"]!!.jsonPrimitive.content)
    assertFalse(params.containsKey("expiresIn"))

    client.addProvider(ProviderAddInput(name = "OpenRouter", kind = "openai-compatible", baseUrl = "https://openrouter.ai/api/v1", apiKey = "sk-or-x"))
    assertEquals(setOf("name", "kind", "baseUrl", "apiKey", "allowPrivateHost"), rec.last.second.keys)
    assertFalse(ProviderAddInput("n", "anthropic", apiKey = "sk-ant-SECRET").toString().contains("SECRET"))
  }

  @Test(expected = IllegalArgumentException::class)
  fun `vault add refuses a values type that differs from the item type`() = runTest {
    HubSettingsRpcClient(Recorder()).vaultAdd(VaultItemTypes.LOGIN, VaultItemFields(name = "x"), VaultValues.apiKey("k"))
  }

  @Test
  fun `vault update clears nullable fields and expiry`() = runTest {
    val rec = Recorder { _, _ -> buildJsonObject { putJsonObject("item") { put("id", "vlt_1"); put("type", "login") } } }
    HubSettingsRpcClient(rec).vaultUpdate(
      "vlt_1",
      fields = VaultItemUpdateFields(name = "Bank", device = Patch.Clear, hosts = Patch.Set(listOf("bank.example"))),
      expiresInSeconds = Patch.Clear,
    )
    val params = rec.last.second
    assertEquals(JsonNull, params["expiresIn"])
    val fields = params["fields"]!!.jsonObject
    assertEquals(JsonNull, fields["device"])
    assertEquals(listOf("bank.example"), fields["hosts"]!!.jsonArray.map { it.jsonPrimitive.content })
    assertFalse(fields.containsKey("sshItem"))
    assertFalse(params.containsKey("values"))
  }

  @Test
  fun `nullable setters send explicit null`() = runTest {
    val rec =
      Recorder { method, _ ->
        when (method) {
          "brain.approval.set" -> buildJsonObject { put("brain", JsonNull) }
          "reasoning.default.set" -> buildJsonObject { put("effort", JsonNull) }
          "capability.set" -> buildJsonObject { putJsonObject("selections") {} }
          else -> buildJsonObject { put("dailyTokens", JsonNull) }
        }
      }
    val client = HubSettingsRpcClient(rec)
    client.setApprovalBrain(null)
    assertEquals(JsonNull, rec.last.second["brain"])
    client.setDefaultReasoning(null)
    assertEquals(JsonNull, rec.last.second["effort"])
    client.setCapability("tts", null)
    assertEquals(JsonNull, rec.last.second["selection"])
    client.setUsageBudget("usr_2", null)
    assertEquals(JsonNull, rec.last.second["dailyTokens"])
  }

  @Test
  fun `strict schemas get only their keys`() = runTest {
    val rec =
      Recorder { method, _ ->
        when (method) {
          "wiki.write" ->
            buildJsonObject {
              put("slug", "home")
              put("revision", "sha256:" + "0".repeat(64))
              put("created", true)
            }
          "recipe.list" -> buildJsonObject { put("recipes", JsonArray(emptyList())) }
          "push.preferences.set" ->
            buildJsonObject {
              putJsonObject("preferences") {
                put("messages", true)
                put("approvals", true)
                put("errors", true)
                put("routines", true)
                put("tasks", true)
              }
            }
          else -> JsonObject(emptyMap())
        }
      }
    val client = HubSettingsRpcClient(rec)
    client.wikiWrite(WikiWriteInput(slug = "home", title = "Home", summary = "", body = "Hi"))
    assertEquals(setOf("slug", "title", "summary", "body"), rec.last.second.keys)
    client.listRecipes()
    assertEquals(JsonObject(emptyMap()), rec.last.second)
    val prefs = client.pushPreferencesSet(NotificationPreferencesPatch(tasks = true))
    assertEquals(setOf("tasks"), rec.last.second.keys)
    assertTrue(prefs.preferences.tasks)
  }

  @Test
  fun `connector, git, purelymail and quarantine params match their schemas`() = runTest {
    val rec =
      Recorder { method, _ ->
        when (method) {
          "connector.connect" ->
            buildJsonObject {
              putJsonObject("connector") {
                put("id", "con_1")
                put("kind", "email")
              }
            }
          "git.account.update" ->
            buildJsonObject {
              putJsonObject("account") {
                put("id", "gac_1")
                put("provider", "github")
                put("label", "Work")
              }
            }
          "botEmail.purelymail.test" -> buildJsonObject { put("ok", true) }
          "secret.keep" -> buildJsonObject { put("status", "kept") }
          else -> removed
        }
      }
    val client = HubSettingsRpcClient(rec)

    client.connectConnector(ConnectorConnectInput.Calendar(url = "https://cal.example/secret.ics"))
    assertEquals(setOf("kind", "url"), rec.last.second.keys)
    assertEquals("calendar", rec.last.second["kind"]!!.jsonPrimitive.content)

    client.updateGitAccount(GitAccountUpdateInput(id = "gac_1", username = Patch.Clear))
    assertEquals(JsonNull, rec.last.second["username"])
    assertFalse(rec.last.second.containsKey("email"))
    assertFalse(rec.last.second.containsKey("token"))

    client.purelymailTest(PurelymailInput(address = "bot@x.test", password = "pw", displayName = "ignored", apiKeyVaultItemId = "vlt_1"))
    assertEquals(setOf("address", "password"), rec.last.second.keys)

    val status = client.secretKeep("qrn_1", SecretUse.Http("api.github.com"), label = "GitHub")
    assertEquals("kept", status.status)
    val use = rec.last.second["use"]!!.jsonObject
    assertEquals("http", use["kind"]!!.jsonPrimitive.content)
    assertEquals("api.github.com", use["host"]!!.jsonPrimitive.content)
  }

  @Test
  fun `device and desktop calls carry the hub's literal confirmations`() = runTest {
    val desktop =
      buildJsonObject {
        putJsonObject("desktop") {
          put("deviceId", "dev_1")
          put("online", true)
          put("runtime", JsonNull)
          put("boxes", JsonArray(emptyList()))
        }
      }
    val rec = Recorder { _, _ -> desktop }
    val client = HubSettingsRpcClient(rec)
    client.desktopDelete("dev_1", "dbx_1")
    assertEquals(JsonPrimitive(true), rec.last.second["confirm"])
    rec.reply = { _, _ -> buildJsonObject { put("deleted", 3) } }
    client.vaultPurge(HubSettingsRpcClient.VAULT_PURGE_CONFIRM)
    assertEquals("PURGE", rec.last.second["confirm"]!!.jsonPrimitive.content)
  }

  @Test
  fun `hub errors propagate unchanged for step-up handling`() = runTest {
    val client = HubSettingsRpcClient { _, _ -> throw RpcCallException(ErrorCode.REAUTH_REQUIRED, "confirm it's you") }
    try {
      client.vaultReveal("vlt_1")
      fail("expected RpcCallException")
    } catch (e: RpcCallException) {
      assertEquals(ErrorCode.REAUTH_REQUIRED, e.code)
    }
  }

  @Test
  fun `undecodable reply names only the method, never the payload`() = runTest {
    val client = HubSettingsRpcClient { _, _ -> buildJsonObject { put("values", "SUPERSECRET-not-an-object") } }
    try {
      client.vaultReveal("vlt_1")
      fail("expected SettingsDecodeException")
    } catch (e: SettingsDecodeException) {
      assertEquals("vault.reveal", e.method)
      assertFalse(e.message!!.contains("SUPERSECRET"))
    }
  }

  @Test
  fun `all wiki rpc methods match protocol strict params and decode results`() = runTest {
    val rev = "sha256:" + "a".repeat(64)
    val rec =
      Recorder { method, _ ->
        when (method) {
          "wiki.list" ->
            buildJsonObject {
              put(
                "pages",
                JsonArray(
                  listOf(
                    buildJsonObject {
                      put("slug", "home")
                      put("title", "Home")
                      put("summary", "Start")
                      put("updated", "2026-12-15")
                      put("folder", "Projects")
                      put("links", JsonArray(listOf(JsonPrimitive("notes"))))
                    },
                  ),
                ),
              )
            }
          "wiki.read" ->
            buildJsonObject {
              putJsonObject("page") {
                put("slug", "home")
                put("title", "Home")
                put("summary", "Start")
                put("updated", "2026-12-15")
                put("folder", "Projects")
                put("body", "See [[notes]]")
                put("sources", JsonArray(listOf(JsonPrimitive("raw/src_1"))))
              }
              put("revision", rev)
            }
          "wiki.write" ->
            buildJsonObject {
              put("slug", "home")
              put("revision", rev)
              put("created", false)
            }
          "wiki.delete" -> ok
          "wiki.folder.rename" -> buildJsonObject { put("moved", 3) }
          "wiki.pending" ->
            buildJsonObject {
              put(
                "writes",
                JsonArray(
                  listOf(
                    buildJsonObject {
                      put("id", "wwr_123456")
                      put("botId", "bot_123456")
                      put("kind", "write")
                      put("reason", "tainted")
                      put("taintSources", JsonArray(listOf(JsonPrimitive("web"))))
                      put("slug", "home")
                      put("title", "Home")
                      put("folder", "Projects")
                      put("base", rev)
                      put("preview", "Draft body")
                      put("length", 42)
                      put("createdAt", 1_700_000_000_000L)
                    },
                  ),
                ),
              )
            }
          "wiki.pendingText" -> buildJsonObject { put("text", "Full proposed body") }
          "wiki.approve" -> buildJsonObject { put("approved", true) }
          "wiki.discard" -> buildJsonObject { put("discarded", true) }
          else -> JsonObject(emptyMap())
        }
      }
    val client = HubSettingsRpcClient(rec)

    val listed = client.wikiList()
    assertEquals("wiki.list" to JsonObject(emptyMap()), rec.last)
    assertEquals(1, listed.pages.size)
    assertEquals(listOf("notes"), listed.pages.single().links)

    val read = client.wikiRead("home")
    assertEquals("wiki.read" to buildJsonObject { put("slug", "home") }, rec.last)
    assertEquals(rev, read.revision)
    assertEquals(listOf("raw/src_1"), read.page.sources)

    // Create into a folder (no base).
    client.wikiWrite(
      WikiWriteInput(
        slug = "home",
        title = "Home",
        summary = "Start",
        body = "Hello",
        base = null,
        folder = "Projects",
      ),
    )
    assertEquals("wiki.write", rec.last.first)
    assertEquals(setOf("slug", "title", "summary", "body", "folder"), rec.last.second.keys)
    assertEquals("Projects", rec.last.second["folder"]!!.jsonPrimitive.content)

    // Edit and move page explicitly to top level (`folder = ""` must be sent, not omitted).
    val updated =
      client.wikiWrite(
        WikiWriteInput(
          slug = "home",
          title = "Home",
          summary = "Start",
          body = "Updated",
          base = rev,
          folder = "",
        ),
      )
    assertFalse(updated.created)
    assertEquals(setOf("slug", "title", "summary", "body", "base", "folder"), rec.last.second.keys)
    assertEquals("", rec.last.second["folder"]!!.jsonPrimitive.content)
    assertEquals(rev, rec.last.second["base"]!!.jsonPrimitive.content)

    assertTrue(client.wikiDelete("home", rev).ok)
    assertEquals("wiki.delete", rec.last.first)
    assertEquals(setOf("slug", "base"), rec.last.second.keys)

    val renamed = client.wikiRenameFolder("Projects", "Work")
    assertEquals("wiki.folder.rename", rec.last.first)
    assertEquals(setOf("from", "to"), rec.last.second.keys)
    assertEquals(3, renamed.moved)

    val pending = client.wikiPending()
    assertEquals("wiki.pending" to JsonObject(emptyMap()), rec.last)
    assertEquals(1, pending.writes.size)
    val write = pending.writes.single()
    assertEquals("wwr_123456", write.id)
    assertEquals("bot_123456", write.botId)
    assertEquals("tainted", write.reason)
    assertEquals(listOf("web"), write.taintSources)
    assertEquals("Projects", write.folder)
    assertEquals(rev, write.base)

    val full = client.wikiPendingText("wwr_123456")
    assertEquals("wiki.pendingText" to buildJsonObject { put("id", "wwr_123456") }, rec.last)
    assertEquals("Full proposed body", full.text)

    assertTrue(client.wikiApprove("wwr_123456").approved)
    assertEquals("wiki.approve" to buildJsonObject { put("id", "wwr_123456") }, rec.last)

    assertTrue(client.wikiDiscard("wwr_123456").discarded)
    assertEquals("wiki.discard" to buildJsonObject { put("id", "wwr_123456") }, rec.last)
  }

  @Test
  fun `usage subscriptions sends empty params by default and refresh only when asked`() = runTest {
    val rec = Recorder { _, _ -> buildJsonObject { put("subscriptions", JsonArray(emptyList())) } }
    val client = HubSettingsRpcClient(rec)

    client.usageSubscriptions()
    assertEquals("usage.subscriptions", rec.last.first)
    assertEquals(JsonObject(emptyMap()), rec.last.second)

    client.usageSubscriptions(null)
    assertEquals(JsonObject(emptyMap()), rec.last.second)

    client.usageSubscriptions(true)
    assertEquals(buildJsonObject { put("refresh", true) }, rec.last.second)
    assertEquals("""{"refresh":true}""", rec.last.second.toString())

    client.usageSubscriptions(false)
    assertEquals(buildJsonObject { put("refresh", false) }, rec.last.second)
    assertEquals(4, rec.calls.size)
  }

  @Test
  fun `usage subscriptions decodes the Hub's reply`() = runTest {
    val client =
      HubSettingsRpcClient { _, _ ->
        RpcFrameCodec.JsonFormat.parseToJsonElement(
          """{"subscriptions":[{"id":"codex","checkedAt":5,"accounts":[{"label":"me","windows":[{"name":"Weekly","usedPercent":25,"resetsAt":99}]}]}]}""",
        ).jsonObject
      }
    val res = client.usageSubscriptions(true)
    val window = res.subscriptions.single().accounts.single().windows.single()
    assertEquals("codex", res.subscriptions.single().id)
    assertEquals("Weekly", window.name)
    assertEquals(25.0, window.usedPercent, 0.0)
    assertEquals(99L, window.resetsAt)
  }
}
