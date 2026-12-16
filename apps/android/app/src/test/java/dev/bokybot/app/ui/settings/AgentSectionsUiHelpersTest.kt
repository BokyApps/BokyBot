package dev.bokybot.app.ui.settings

import dev.bokybot.app.protocol.*
import dev.bokybot.app.ui.settings.sections.*
import org.junit.Assert.*
import org.junit.Test

class AgentSectionsUiHelpersTest {
  @Test
  fun `only ready API and supported harness brains may review approvals`() {
    fun harness(id: String) = BrainView(id, BrainRef.harness(id, "default"), ready = true)
    for (id in listOf("claude-code", "codex", "grok")) assertTrue(harness(id).canReviewApprovals())
    for (id in listOf("antigravity", "opencode", "unknown")) assertFalse(harness(id).canReviewApprovals())
    assertFalse(harness("grok").copy(ready = false).canReviewApprovals())
    assertTrue(BrainView("api", BrainRef.api("test"), ready = true).canReviewApprovals())
    assertTrue(APPROVAL_BRAIN_NOTE.contains("Google's Terms of Service"))
  }

  @Test
  fun `reordering uses visible ids and cannot move past either end`() {
    val bots = listOf("a", "b", "c").map { Bot(it, name = it) }
    assertEquals(listOf("b", "a", "c"), botOrder(bots, 0, 1))
    assertEquals(listOf("a", "c", "b"), botOrder(bots, 2, 1))
    assertEquals(listOf("a", "b", "c"), botOrder(bots, 0, -1))
    assertEquals(emptyList<String>(), botOrder(emptyList(), 0, 1))
  }

  @Test
  fun `renaming a bot keeps its brain access and check-ins intact`() {
    val old = Bot(
      "a", name = "First", model = ModelRef("provider", "model"), reasoningEffort = "high",
      repos = emptyList(), allowedDevices = AllOrList.All, sandbox = BotSandbox("host"),
      tools = listOf("read"), proactive = BotProactive("follow_ups"),
    )
    val update = botChanges(old, old.copy(name = " Second "), BotBrain.api("provider", "model", "high"), null, "high")
    assertEquals(BotUpdate(BotFieldsInput(name = "Second")), update)
  }

  @Test
  fun `switching from a runtime to a provider replaces the entire brain`() {
    val old = Bot("a", name = "First", brain = BotBrain.harness("local", "default"))
    val next = BotBrain.api("provider", "model", "medium")
    val patch = botChanges(old, old, next, null, "medium")
    assertEquals(Patch.Set(next), patch.brain)
    assertNull(patch.fields.model)
    assertEquals(Patch.Keep, patch.reasoningEffort)
  }

  @Test
  fun `choosing a preset clears an old effort without sending a competing brain`() {
    val old = Bot("a", name = "First", model = ModelRef("provider", "model"), reasoningEffort = "low")
    val patch = botChanges(old, old, null, "preset", null)
    assertEquals("preset", patch.fields.modelPresetId)
    assertNull(patch.fields.model)
    assertEquals(Patch.Keep, patch.brain)
    assertEquals(Patch.Clear, patch.reasoningEffort)
  }

  @Test
  fun `daily limits respect monthly target and wire bounds`() {
    assertEquals(32L, dailyBudget(1000, 31))
    assertEquals(100L, dailyBudget(2900, 29))
    assertNull(dailyBudget(-1, 30))
    assertNull(dailyBudget(12, 30))
    assertNull(dailyBudget(Long.MAX_VALUE, 30))
    assertNull(dailyBudget(100, 0))
  }

  @Test
  fun `bridge setup retains proxy prefix and strips query and fragment`() {
    assertEquals("https://hub.example:8443/prefix", bridgeOrigin("wss://hub.example:8443/prefix/ws/client?q=1#part"))
    assertEquals("http://localhost", bridgeOrigin("ws://localhost/ws/client"))
    assertEquals("https://hub.example", bridgeOrigin("https://hub.example/"))
    assertNull(bridgeOrigin(null))
    assertNull(bridgeOrigin("file:///tmp"))
  }

  @Test
  fun `only HTTPS sign-in links without user information can open`() {
    assertNull(webAddress("javascript:void(0)", httpsOnly = true))
    assertNull(webAddress("http://hub.example", httpsOnly = true))
    assertNull(webAddress("https://user@hub.example"))
    assertNull(webAddress("https://hub.example:99999"))
    assertNotNull(webAddress("https://hub.example/path", httpsOnly = true))
    assertNotNull(webAddress("http://localhost:8080"))
  }

  @Test
  fun `webhook summaries omit private parameters and reject malformed URLs`() {
    assertEquals("https://example.org/hook", webhookLabel("https://example.org/hook?x=1#part"))
    assertEquals("Webhook configured", webhookLabel("https://user@example.org/hook"))
    assertEquals(Patch.Clear, "  ".textPatch())
    assertEquals(Patch.Set("value"), " value ".textPatch())
  }

  @Test
  fun `bot access starts empty and toggles only the selected id`() {
    val initial = emptyList<String>()
    assertEquals(listOf("b"), initial.toggle("a").toggle("b").toggle("a"))
    assertTrue(initial.isEmpty())
  }

  @Test
  fun `quick test quotes shell metacharacters and apostrophes`() {
    assertEquals("'a'\\''b; echo c'", shellWord("a'b; echo c"))
  }

  @Test
  fun `wiki names follow hub bounds and folders cannot enter the platform tree`() {
    assertTrue(validPageName("a"))
    assertTrue(validPageName("a-b2"))
    assertFalse(validPageName("a-"))
    assertFalse(validPageName("a".repeat(81)))
    assertTrue(validWikiFolder(""))
    assertTrue(validWikiFolder("Home/Project notes"))
    listOf("Home//Other", "a/b/c/d/e", "a/../b", " a", "a\\b", "BokyBot/Docs", "a".repeat(41)).forEach {
      assertFalse(it, validWikiFolder(it))
    }
  }

  @Test
  fun `registry search includes descriptions version and install state`() {
    val item = RegistryEntryView("notes", description = "Project files", version = "2.1")
    assertTrue(item.matchesRegistry(" FILES ", false))
    assertTrue(item.matchesRegistry("2.1", false))
    assertFalse(item.matchesRegistry("", true))
    assertTrue(item.copy(installed = true).matchesRegistry("NOTES", true))
    assertFalse(item.matchesRegistry("missing", false))
  }

  @Test
  fun `tool safety changes are sent only when they change`() {
    val old = Bot("a", name = "A", safetyPreset = "balanced")
    assertEquals(Patch.Keep, botChanges(old, old, null, null, null).safetyPreset)
    assertEquals(
      Patch.Set("full_access"),
      botChanges(old, old.copy(safetyPreset = ApprovalModeValues.safetyPreset("yolo")), null, null, null).safetyPreset,
    )
    assertEquals(Patch.Clear, botChanges(old, old.copy(safetyPreset = null), null, null, null).safetyPreset)
    assertEquals(Patch.Keep, botChanges(null, Bot("", name = "New"), null, null, null).safetyPreset)
    assertEquals(
      Patch.Set("cautious"),
      botChanges(null, Bot("", name = "New", safetyPreset = "cautious"), null, null, null).safetyPreset,
    )
  }

  @Test
  fun `switching approval mode explains what the new mode does`() {
    assertTrue(approvalModeConfirmation("yolo").contains("no approvals at all"))
    assertTrue(approvalModeConfirmation("auto").contains("Approval brain reviews high-risk actions"))
    assertTrue(approvalModeConfirmation("manual").contains("ask you before running actions"))
  }
}
