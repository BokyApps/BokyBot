package dev.bokybot.app.ui.settings

import dev.bokybot.app.protocol.AuditEntry
import dev.bokybot.app.protocol.ConfigProvenanceEntry
import dev.bokybot.app.protocol.Device
import dev.bokybot.app.protocol.SecretSourceView
import dev.bokybot.app.protocol.VaultItem
import dev.bokybot.app.protocol.VaultItemTypes
import dev.bokybot.app.ui.settings.sections.HeldReference
import dev.bokybot.app.ui.settings.sections.VaultCategory
import dev.bokybot.app.ui.settings.sections.displayValue
import dev.bokybot.app.ui.settings.sections.editable
import dev.bokybot.app.ui.settings.sections.folderRoots
import dev.bokybot.app.ui.settings.sections.heldInChats
import dev.bokybot.app.ui.settings.sections.matchesFilter
import dev.bokybot.app.ui.settings.sections.pairingCode
import dev.bokybot.app.ui.settings.sections.parseConfig
import dev.bokybot.app.ui.settings.sections.sortedDevices
import dev.bokybot.app.ui.settings.sections.sourceLabel
import dev.bokybot.app.ui.settings.sections.uptimeLabel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsCoreUiHelpersTest {
  @Test
  fun `pairing alphabets and ambiguous check code digits stay separate`() {
    assertEquals("BDFG-HJKL", pairingCode(" bdfg hJkl "))
    assertNull(pairingCode("12345678"))
    assertNull(pairingCode("a".repeat(40)))
    assertEquals("0112-3456", pairingCode("oil2 3456", check = true))
    assertNull(pairingCode("UUUU-3456", check = true))
    assertNull(pairingCode("BDFG-HJK"))
  }

  @Test
  fun `authenticator input accepts six ASCII digits and preserves leading zeros`() {
    assertEquals("001234", authenticatorDigits(" 00-12 34 5"))
    assertEquals("", authenticatorDigits("letters"))
  }

  @Test
  fun `online devices sort first with stable name ties`() {
    val devices = listOf(
      Device("3", name = "A"),
      Device("2", name = "Zed", status = "online"),
      Device("1", name = "zed", status = "online"),
      Device("4", name = "Beta", status = "online"),
    )
    assertEquals(listOf("4", "1", "2", "3"), sortedDevices(devices).map { it.id })
    assertEquals(listOf("/work files", "/Work"), folderRoots(" /work files\n\n/Work\r\n/work files "))
  }

  @Test
  fun `vault filters account for custom keys and passkeys`() {
    val custom = VaultItem("one", VaultItemTypes.API_KEY, service = "custom")
    assertTrue(VaultCategory.SECRETS.includes(custom))
    assertTrue(VaultCategory.KEYS.includes(custom))
    assertFalse(VaultCategory.SECRETS.includes(custom.copy(service = "other")))
    assertTrue(VaultCategory.LOGINS.includes(VaultItem("two", VaultItemTypes.PASSKEY)))
    assertTrue(VaultCategory.ALL.includes(VaultItem("three", "future")))
  }

  @Test
  fun `only well formed held references are extracted and deduplicated`() {
    val marker = "[secret held: Example, q_sample01]"
    val refs = heldInChats(sequenceOf(
      "before $marker after", marker, "[secret held: Example, vlt_sample01]",
      "[secret held: Example, q_1]", "[secret held: bad\nlabel, q_sample02]",
    ))
    assertEquals(listOf(HeldReference("q_sample01", "Example")), refs)
  }

  @Test
  fun `source previews omit URL details and file directories`() {
    assertEquals("example.org", sourceLabel(SecretSourceView("url", url = "https://example.org/a?b=c#d")))
    assertEquals("Website", sourceLabel(SecretSourceView("url", url = "invalid url")))
    assertEquals("file", sourceLabel(SecretSourceView("file", path = "/private/file")))
  }

  @Test
  fun `hidden and boot configuration cannot be edited or inadvertently shown`() {
    val hidden = ConfigProvenanceEntry("sample", redacted = true,
      value = JsonPrimitive("active"), pendingValue = JsonPrimitive("pending"))
    assertEquals("Hidden", hidden.displayValue())
    assertEquals("Hidden", hidden.displayValue(pending = true))
    assertFalse(hidden.editable())
    assertNull(parseConfig(hidden, "changed"))
    assertFalse(hidden.copy(redacted = false, layer = "bootstrap").editable())
    assertFalse(hidden.copy(redacted = false, source = "env").editable())
  }

  @Test
  fun `config input preserves types and never resets from invalid input`() {
    val flag = ConfigProvenanceEntry("subscriptionsOff", value = JsonPrimitive(false))
    assertEquals(JsonPrimitive(true), parseConfig(flag, "true"))
    assertNull(parseConfig(flag, "1"))
    assertNull(parseConfig(flag, "null"))
    assertEquals(JsonPrimitive("true"), parseConfig(flag.copy(value = JsonPrimitive("text")), "true"))
    val number = ConfigProvenanceEntry("fileMaxBytes", value = JsonPrimitive(20))
    assertNull(parseConfig(number, "-2"))
    assertNull(parseConfig(number, "1.5"))
    assertEquals(JsonPrimitive(30), parseConfig(number, "30"))
    val list = ConfigProvenanceEntry("runtimeDenyAccounts")
    assertNull(parseConfig(list, "[1]"))
    assertEquals(Json.parseToJsonElement("[]"), parseConfig(list, "[]"))
    val prices = ConfigProvenanceEntry("modelPrices")
    assertNull(parseConfig(prices, """{"model":{"input":2}}"""))
    val valid = """{"model":{"input":2,"output":1}}"""
    assertEquals(Json.parseToJsonElement(valid), parseConfig(prices, valid))
  }

  @Test
  fun `audit filter searches visible fields and excludes hashes`() {
    val entry = AuditEntry(1, kind = "change", status = "Allowed", argsHash = "internal")
    assertTrue(entry.matchesFilter(" allow "))
    assertTrue(entry.matchesFilter(""))
    assertFalse(entry.matchesFilter("internal"))
  }

  @Test
  fun `missing dates and clock skew never produce negative durations`() {
    assertEquals("Never", settingsDate(null))
    assertEquals("Never", settingsDate(0))
    assertEquals("Unknown", uptimeLabel(200, 100))
    assertEquals("1d 1h 1m", uptimeLabel(1, 90_060_001))
  }
}
