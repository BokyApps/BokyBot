package dev.bokybot.app.ui.chat

import dev.bokybot.app.protocol.Approval
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ApprovalCardBossWarningTest {
  private fun approval(bossReason: String?) =
    Approval(
      id = "apr_1",
      runId = "run_1",
      conversationId = "cnv_1",
      callId = "call_1",
      tool = "shell",
      risk = "destructive",
      summary = "rm -rf build",
      argsHash = "h",
      status = "pending",
      bossReason = bossReason,
    )

  @Test
  fun `the callout heading matches the web card`() {
    assertEquals("Why Boss thinks you should deny this", BOSS_REASON_HEADING)
  }

  @Test
  fun `no callout without Boss's reason`() {
    assertNull(bossWarning(approval(null)))
    assertNull(bossWarning(approval("")))
    assertNull(bossWarning(approval("   \n ")))
  }

  @Test
  fun `Boss's reason is shown trimmed`() {
    assertEquals(
      "This deletes your only backup. Check the path first.",
      bossWarning(approval("  This deletes your only backup. Check the path first.\n")),
    )
  }

  @Test
  fun `hidden characters in Boss's reason are shown escaped`() {
    assertEquals("Safe\\u{202e}txt\\u{200b} now", bossWarning(approval("Safe\u202Etxt\u200B now")))
    assertEquals("line one\\u{000a}line two", bossWarning(approval("line one\nline two")))
    assertEquals("a\\u{00a0}b\\u{fe0f}", bossWarning(approval("a\u00A0b\uFE0F")))
  }
}
