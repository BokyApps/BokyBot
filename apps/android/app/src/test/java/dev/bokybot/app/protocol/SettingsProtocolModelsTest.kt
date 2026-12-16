package dev.bokybot.app.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsProtocolModelsTest {
  private val json = RpcFrameCodec.JsonFormat

  @Test
  fun `old cached bot JSON still decodes after the settings fields were added`() {
    val cached = """{"id":"bot_1","name":"Boss","avatar":"preset:boss","tools":["fs_read"],"primary":true}"""
    val bot = json.decodeFromString(Bot.serializer(), cached)
    assertEquals("bot_1", bot.id)
    assertTrue(bot.primary)
    assertNull(bot.brain)
    assertNull(bot.allowedDevices)
    assertNull(bot.sandbox)
  }

  @Test
  fun `bot decodes every settings field from the Hub shape`() {
    val raw =
      """
      {"id":"bot_1","userId":"usr_1","name":"Coder","avatar":"preset:px1-abc","instructions":"Be brief",
       "personality":"dry","reasoningEffort":"high",
       "brain":{"kind":"harness","runtimeId":"claude-code","accountId":"main","model":"opus"},
       "backupBrain":{"kind":"api","providerId":"prv_1","model":"gpt-5"},
       "capabilities":{"web_search":{"source":{"kind":"vault","itemId":"vlt_x"},"model":"tavily"},
                       "x_search":{"providerId":"prv_2","model":"grok-4"}},
       "tools":["fs_read"],"skills":["git"],"allowedDevices":"all",
       "repos":[{"accountId":"gac_1","provider":"github","baseUrl":"https://api.github.com","owner":"o","name":"r","permission":"branch_pr"}],
       "visibility":"shared","sharedWith":["usr_2"],"createdAt":1,"updatedAt":2,"sharedMemory":true,
       "safetyPreset":"balanced","sandbox":{"mode":"scoped","paths":[{"device":"dev_1","path":"/srv/x","ro":false}]},
       "proactive":{"mode":"follow_ups","maxPerDay":3},"someFutureField":{"x":1}}
      """.trimIndent()
    val bot = json.decodeFromString(Bot.serializer(), raw)
    assertEquals("harness:claude-code:main", bot.brain?.brainId)
    assertEquals("api:prv_1", bot.backupBrain?.brainId)
    assertEquals("tavily", bot.capabilities?.webSearch?.model)
    assertEquals("vault", bot.capabilities?.webSearch?.source?.kind)
    assertEquals("grok-4", bot.capabilities?.get(CapabilitySlots.X_SEARCH)?.model)
    assertEquals(AllOrList.All, bot.allowedDevices)
    assertEquals("branch_pr", bot.repos?.single()?.permission)
    assertEquals(BotSandbox.MODE_SCOPED, bot.sandbox?.mode)
    assertFalse(bot.sandbox!!.paths.single().ro)
    assertEquals(BotProactive.MODE_FOLLOW_UPS, bot.proactive?.mode)
    assertEquals(true, bot.sharedMemory)
  }

  @Test
  fun `allOrList round-trips both wire forms`() {
    assertEquals(JsonPrimitive("all"), json.encodeToJsonElement(AllOrListSerializer, AllOrList.All))
    assertEquals(
      JsonArray(listOf(JsonPrimitive("dev_1"), JsonPrimitive("dev_2"))),
      json.encodeToJsonElement(AllOrListSerializer, AllOrList.Only(listOf("dev_1", "dev_2"))),
    )
    assertEquals(AllOrList.Only(listOf("bot_1")), json.decodeFromString(AllOrListSerializer, """["bot_1"]"""))
    assertEquals(AllOrList.All, json.decodeFromString(AllOrListSerializer, "\"all\""))
  }

  @Test
  fun `capability selections map snake case slots`() {
    val encoded =
      json.encodeToJsonElement(
        CapabilitySelections.serializer(),
        CapabilitySelections(xSearch = CapabilitySelection(providerId = "prv_1", model = "grok")),
      ).jsonObject
    assertTrue(encoded.containsKey("x_search"))
    assertFalse(encoded.containsKey("xSearch"))
    assertFalse("absent slots are omitted, not null", encoded.containsKey("stt"))
  }

  @Test
  fun `bridge summary and one-time secrets decode and never print`() {
    val raw =
      """
      {"app":{"id":"ext_1","userId":"usr_1","name":"Zapier","slug":"zapier","enabled":true,"botIds":["bot_1"],
              "tokenPrefix":"boky_ext_ab","webhookUrl":null,"hasWebhookSecret":true,"allowPrivateWebhook":false,
              "pendingOutboxCount":2,"createdAt":1,"updatedAt":2,"lastSeenAt":null},
       "token":"boky_ext_SECRETSECRETSECRETSECRETSECRETSECRETSECRET1",
       "webhookSecret":"WHSECRETWHSECRETWHSECRETWHSECRETWHSECRET123"}
      """.trimIndent()
    val res = json.decodeFromString(BridgeCreateResult.serializer(), raw)
    assertEquals(listOf("bot_1"), res.app.botIds)
    assertNull(res.app.webhookUrl)
    assertNull(res.app.lastSeenAt)
    assertEquals(2, res.app.pendingOutboxCount)
    val printed = res.toString()
    assertFalse(printed.contains("SECRET"))
    assertFalse(printed.contains("WHSECRET"))
  }

  @Test
  fun `vault item decodes bots union and vault values never print`() {
    val item =
      json.decodeFromString(
        VaultItem.serializer(),
        """{"id":"vlt_1","type":"api_key","name":"Tavily","bots":["bot_1"],"status":"active","source":"settings","createdAt":1,"updatedAt":2}""",
      )
    assertEquals(AllOrList.Only(listOf("bot_1")), item.bots)

    val revealed =
      json.decodeFromString(
        VaultRevealResult.serializer(),
        """{"values":{"type":"login","username":"me","password":"hunter2-TOPSECRET"},"totp":{"code":"123456","period":30,"validUntil":5}}""",
      )
    assertEquals("hunter2-TOPSECRET", revealed.values.password)
    assertFalse(revealed.toString().contains("TOPSECRET"))
    assertFalse(revealed.values.toString().contains("TOPSECRET"))
    assertFalse(revealed.totp.toString().contains("123456"))
  }

  @Test
  fun `vault values encode only the fields of their type`() {
    val encoded = json.encodeToJsonElement(VaultValues.serializer(), VaultValues.apiKey("k-123")).jsonObject
    assertEquals(setOf("type", "key"), encoded.keys)
  }

  @Test
  fun `hub config entries keep every ConfigSettingValue shape`() {
    val raw =
      """
      {"restartRequired":true,"entries":[
        {"key":"logLevel","env":"BOKY_LOG_LEVEL","layer":"runtime","source":"settings","redacted":false,"value":"debug","restartRequired":false},
        {"key":"subscriptionsOff","env":"X","layer":"runtime","source":"default","redacted":false,"value":["xai"],"restartRequired":false},
        {"key":"modelPrices","env":"Y","layer":"runtime","source":"env","redacted":false,"value":{"gpt":{"input":1,"output":2}},"restartRequired":true,"pendingSource":"settings","pendingValue":null},
        {"key":"pushSubject","env":"Z","layer":"bootstrap","source":"default","redacted":true,"value":null,"restartRequired":false}
      ]}
      """.trimIndent()
    val diag = json.decodeFromString(HubConfigDiagnostics.serializer(), raw)
    assertTrue(diag.restartRequired)
    assertEquals(JsonPrimitive("debug"), diag.entries[0].value)
    assertTrue(diag.entries[1].value is JsonArray)
    assertTrue(diag.entries[2].value is JsonObject)
    assertTrue(diag.entries[3].value == null || diag.entries[3].value == JsonNull)
  }

  @Test
  fun `sign-in poll and runtime views tolerate missing optional fields`() {
    val ok = json.decodeFromString(SignInPollResult.serializer(), """{"status":"ok","provider":{"id":"prv_1","name":"xAI","mine":true,"hasKey":false}}""")
    assertEquals(SignInPollResult.OK, ok.status)
    assertEquals("prv_1", ok.provider?.id)
    val failed = json.decodeFromString(SignInPollResult.serializer(), """{"status":"failed","error":{"code":"x","message":"nope"}}""")
    assertEquals("nope", failed.error?.message)

    val scan = json.decodeFromString(RuntimeScanResult.serializer(), """{"harnesses":[{"id":"codex","found":"system","tooOld":false,"signIn":"signed-in","adapter":"ready"}]}""")
    assertEquals("ready", scan.harnesses.single().adapter)
    assertNull(scan.harnesses.single().accounts)
  }

  @Test
  fun `notification preferences and hub settings decode exactly`() {
    val prefs = json.decodeFromString(NotificationPreferencesResult.serializer(), """{"preferences":{"messages":true,"approvals":false,"errors":true,"routines":true,"tasks":true}}""")
    assertFalse(prefs.preferences.approvals)
    assertTrue(prefs.preferences.tasks)
    val hub = json.decodeFromString(HubSettings.serializer(), """{"features":{"sharing":true,"routines":false,"projects":true,"devices":true},"runtimeSandbox":true}""")
    assertTrue(hub.features.sharing)
    assertTrue(hub.runtimeSandbox)
  }

  @Test
  fun `git repo summary maps the private keyword`() {
    val repo =
      json.decodeFromString(
        GitRepoSummary.serializer(),
        """{"accountId":"gac_1","provider":"github","owner":"o","name":"r","fullName":"o/r","defaultBranch":"main","private":true,"htmlUrl":"h","cloneUrl":"c"}""",
      )
    assertTrue(repo.isPrivate)
  }

  @Test
  fun `quarantine legacy secret keeps its use`() {
    val res = json.decodeFromString(SecretListResult.serializer(), """{"secrets":[{"handle":"vlt_1","label":"GitHub","use":{"kind":"http","host":"api.github.com"},"botId":"bot_1","createdAt":1}]}""")
    assertEquals(SecretUse.Http("api.github.com"), res.secrets.single().use)
  }

  @Test
  fun `full device decodes with default policy`() {
    val res = json.decodeFromString(DeviceResult.serializer(), """{"device":{"id":"dev_1","userId":"usr_1","name":"Laptop","kind":"desktop","status":"online","createdAt":1}}""")
    assertEquals(PolicyModeValues.ASK, res.device.policy.write)
    assertEquals(emptyList<String>(), res.device.sharedWith)
  }

  @Test
  fun `approval modes are paranoid auto and yolo in picker order with auto as default`() {
    assertEquals(listOf("paranoid", "auto", "yolo"), ApprovalModeValues.ALL)
    assertEquals(ApprovalModeValues.AUTO, ApprovalModeValues.DEFAULT)
    assertEquals(listOf("Paranoid", "Auto", "Yolo"), ApprovalModeValues.ALL.map(ApprovalModeValues::label))
    assertEquals(
      "Ask me before running actions (strict checks).",
      ApprovalModeValues.description(ApprovalModeValues.PARANOID),
    )
    assertEquals(
      "Boss approves automatically, including destructive actions; only asks you in plain English " +
        "if Boss thinks it should be denied.",
      ApprovalModeValues.description(ApprovalModeValues.AUTO),
    )
    assertEquals("No approvals at all.", ApprovalModeValues.description(ApprovalModeValues.YOLO))
  }

  @Test
  fun `legacy approval mode names map to the three modes like the Hub`() {
    val cases = mapOf(
      "manual" to "paranoid", "cautious" to "paranoid", "ask" to "paranoid", " Manual " to "paranoid",
      "smart" to "auto", "SMART" to "auto",
      "off" to "yolo", "bypass" to "yolo",
      "paranoid" to "paranoid", "auto" to "auto", "yolo" to "yolo",
    )
    cases.forEach { (raw, mode) -> assertEquals(raw, mode, ApprovalModeValues.normalize(raw)) }
    assertNull(ApprovalModeValues.normalize("custom"))
    assertNull(ApprovalModeValues.normalize("toString"))
    assertNull(ApprovalModeValues.normalize(null))
    assertEquals("Paranoid", ApprovalModeValues.label("manual"))
    assertEquals("Auto", ApprovalModeValues.label("smart"))
  }

  @Test
  fun `a cached profile with a legacy approval mode still decodes`() {
    val user = json.decodeFromString(User.serializer(), """{"id":"usr_1","displayName":"Sam","approvalMode":"smart"}""")
    assertEquals(ApprovalModeValues.AUTO, ApprovalModeValues.normalize(user.approvalMode))
  }

  @Test
  fun `each mode's device policy matches the Hub and reads back as that mode`() {
    val paranoid = ApprovalModeValues.policy(ApprovalModeValues.PARANOID)
    assertEquals(DevicePolicy(), paranoid)
    val auto = ApprovalModeValues.policy(ApprovalModeValues.AUTO)
    assertEquals(PolicyModeValues.AUTO, auto.write)
    assertEquals(PolicyModeValues.AUTO, auto.exec)
    assertEquals(PolicyModeValues.ASK, auto.destructive)
    assertEquals(true, auto.judge)
    val yolo = ApprovalModeValues.policy(ApprovalModeValues.YOLO)
    assertEquals(PolicyModeValues.AUTO, yolo.destructive)
    assertEquals(setOf("write", "exec", "destructive"), yolo.autoWhenTainted.toSet())
    ApprovalModeValues.ALL.forEach { assertEquals(it, ApprovalModeValues.modeOf(ApprovalModeValues.policy(it))) }
    assertEquals(
      ApprovalModeValues.YOLO,
      ApprovalModeValues.modeOf(yolo.copy(autoWhenTainted = yolo.autoWhenTainted.reversed())),
    )
    assertNull(ApprovalModeValues.modeOf(auto.copy(judge = null)))
    assertNull(ApprovalModeValues.modeOf(paranoid.copy(exec = PolicyModeValues.DENY)))
  }

  @Test
  fun `bot safety presets keep their wire names and map to the three modes`() {
    assertEquals("cautious", ApprovalModeValues.safetyPreset(ApprovalModeValues.PARANOID))
    assertEquals("balanced", ApprovalModeValues.safetyPreset(ApprovalModeValues.AUTO))
    assertEquals("full_access", ApprovalModeValues.safetyPreset(ApprovalModeValues.YOLO))
    ApprovalModeValues.ALL.forEach {
      assertEquals(it, ApprovalModeValues.fromSafetyPreset(ApprovalModeValues.safetyPreset(it)))
    }
    assertNull(ApprovalModeValues.fromSafetyPreset(null))
    assertNull(ApprovalModeValues.fromSafetyPreset("unknown"))
  }

  @Test
  fun `approval decodes Boss's reason and older approvals without one`() {
    val base =
      """"id":"apr_1","runId":"run_1","conversationId":"cnv_1","callId":"call_1","tool":"shell",""" +
        """"risk":"destructive","summary":"rm -rf build","argsHash":"h","status":"pending""""
    val withReason = json.decodeFromString(
      Approval.serializer(),
      """{$base,"bossReason":"This deletes your only backup."}""",
    )
    assertEquals("This deletes your only backup.", withReason.bossReason)
    val without = json.decodeFromString(Approval.serializer(), "{$base}")
    assertNull(without.bossReason)
    val roundTrip = json.decodeFromString(Approval.serializer(), json.encodeToString(Approval.serializer(), withReason))
    assertEquals(withReason, roundTrip)
  }
}
