package dev.bokybot.app.ui.usage

import dev.bokybot.app.protocol.SubscriptionAccountUsage
import dev.bokybot.app.protocol.SubscriptionUsage
import dev.bokybot.app.protocol.UsageWindow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SubscriptionUsageFormatTest {
  private val minute = 60_000L
  private val hour = 60 * minute
  private val day = 24 * hour

  @Test
  fun `every known subscription keeps the web's label`() {
    assertEquals("Claude Code", subscriptionLabel("claude-code"))
    assertEquals("Codex", subscriptionLabel("codex"))
    assertEquals("Grok", subscriptionLabel("grok"))
    assertEquals("Antigravity", subscriptionLabel("antigravity"))
    assertEquals("OpenCode Go", subscriptionLabel("opencode-go"))
    assertEquals("Command Code", subscriptionLabel("commandcode"))
  }

  @Test
  fun `an unknown subscription id is title-cased and a blank one has a fallback`() {
    assertEquals("New Provider", subscriptionLabel("new-provider"))
    assertEquals("Some Thing", subscriptionLabel("some_thing"))
    assertEquals("Subscription", subscriptionLabel(""))
    assertEquals("Subscription", subscriptionLabel("  "))
  }

  @Test
  fun `brain title adds the account unless it repeats the name`() {
    assertEquals("Codex – me@example.com", brainTitle("codex", "me@example.com"))
    assertEquals("Codex – me@example.com", brainTitle("codex", "  me@example.com  "))
    assertEquals("Codex", brainTitle("codex", "Codex"))
    assertEquals("Codex", brainTitle("codex", " Codex "))
    assertEquals("Claude Code", brainTitle("claude-code", ""))
    assertEquals("Claude Code", brainTitle("claude-code", "   "))
  }

  @Test
  fun `percentages are clamped and rounded, non-finite reads zero used`() {
    assertEquals(0, usedPercentInt(Double.NaN))
    assertEquals(0, usedPercentInt(Double.POSITIVE_INFINITY))
    assertEquals(0, usedPercentInt(Double.NEGATIVE_INFINITY))
    assertEquals(0, usedPercentInt(-5.0))
    assertEquals(100, usedPercentInt(105.0))
    assertEquals(43, usedPercentInt(42.5))
    assertEquals(42, usedPercentInt(42.4))

    assertEquals(100, leftPercentInt(Double.NaN))
    assertEquals(100, leftPercentInt(Double.POSITIVE_INFINITY))
    assertEquals(100, leftPercentInt(-5.0))
    assertEquals(0, leftPercentInt(105.0))
    assertEquals(58, leftPercentInt(42.0))
  }

  @Test
  fun `hp level boundaries match the web`() {
    assertEquals(HpLevel.LOW, hpLevel(0))
    assertEquals(HpLevel.LOW, hpLevel(20))
    assertEquals(HpLevel.MID, hpLevel(21))
    assertEquals(HpLevel.MID, hpLevel(50))
    assertEquals(HpLevel.HIGH, hpLevel(51))
    assertEquals(HpLevel.HIGH, hpLevel(100))
  }

  @Test
  fun `ten segments fill from the left`() {
    assertEquals(List(10) { 0f }, segmentFills(0))
    assertEquals(listOf(1f, 1f, 0.5f, 0f, 0f, 0f, 0f, 0f, 0f, 0f), segmentFills(25))
    assertEquals(List(5) { 1f } + List(5) { 0f }, segmentFills(50))
    assertEquals(List(10) { 1f }, segmentFills(100))
    assertEquals(10, segmentFills(73).size)
  }

  @Test
  fun `resets in follows the web formula`() {
    val now = 1_700_000_000_000L
    assertNull(formatResetsIn(null, now))
    assertNull(formatResetsIn(0L, now))
    assertNull(formatResetsIn(-1L, now))
    assertEquals("0 min", formatResetsIn(now - 5 * minute, now))
    assertEquals("42 min", formatResetsIn(now + 42 * minute, now))
    assertEquals("1 min", formatResetsIn(now + 30_000L, now))
    assertEquals("59 min", formatResetsIn(now + 59 * minute, now))
    assertEquals("3 h", formatResetsIn(now + 3 * hour, now))
    assertEquals("2 h 10 min", formatResetsIn(now + 2 * hour + 10 * minute, now))
    assertEquals("2 d", formatResetsIn(now + 2 * day, now))
    assertEquals("3 d 4 h", formatResetsIn(now + 3 * day + 4 * hour, now))
  }

  @Test
  fun `updated ago reads plainly`() {
    val now = 1_700_000_000_000L
    assertNull(formatUpdatedAgo(null, now))
    assertNull(formatUpdatedAgo(0L, now))
    assertEquals("Updated just now", formatUpdatedAgo(now - 20_000L, now))
    assertEquals("Updated just now", formatUpdatedAgo(now + 5_000L, now))
    assertEquals("Updated 4 min ago", formatUpdatedAgo(now - 4 * minute, now))
    assertEquals("Updated 2 h ago", formatUpdatedAgo(now - 2 * hour - 5 * minute, now))
    assertEquals("Updated 1 d ago", formatUpdatedAgo(now - day, now))
  }

  @Test
  fun `ticker entries name the account only when a subscription has several`() {
    val subs =
      listOf(
        SubscriptionUsage(
          id = "claude-code",
          accounts =
            listOf(
              SubscriptionAccountUsage(
                label = "solo@example.com",
                windows = listOf(UsageWindow("5-hour", 30.0), UsageWindow("Weekly", 85.0)),
              ),
            ),
        ),
        SubscriptionUsage(
          id = "codex",
          accounts =
            listOf(
              SubscriptionAccountUsage(label = "a@example.com", windows = listOf(UsageWindow("Weekly", 60.0))),
              SubscriptionAccountUsage(label = " ", windows = listOf(UsageWindow("Weekly", 100.0))),
            ),
        ),
      )
    assertEquals(
      listOf(
        UsageTickerEntry("Claude Code · 5-hour", 70, HpLevel.HIGH),
        UsageTickerEntry("Claude Code · Weekly", 15, HpLevel.LOW),
        UsageTickerEntry("Codex (a@example.com) · Weekly", 40, HpLevel.MID),
        UsageTickerEntry("Codex · Weekly", 0, HpLevel.LOW),
      ),
      usageTickerEntries(subs),
    )
  }

  @Test
  fun `empty or unavailable accounts add no ticker entries`() {
    assertEquals(emptyList<UsageTickerEntry>(), usageTickerEntries(emptyList()))
    val subs =
      listOf(
        SubscriptionUsage(id = "grok", accounts = listOf(SubscriptionAccountUsage("x", unavailable = true))),
        SubscriptionUsage(id = "antigravity"),
      )
    assertEquals(emptyList<UsageTickerEntry>(), usageTickerEntries(subs))
    assertTrue(hasUsageAccounts(subs))
    assertFalse(hasUsageAccounts(listOf(SubscriptionUsage(id = "antigravity"))))
  }

  @Test
  fun `heart sprites match the web's pixels`() {
    val heart = heartCells(broken = false)
    assertEquals(27, heart.size)
    assertTrue(heart.all { it.x in 0 until HEART_COLUMNS && it.y in 0 until HEART_ROWS_COUNT })
    assertEquals(setOf(1, 2, 4, 5), heart.filter { it.y == 0 }.map { it.x }.toSet())
    assertEquals(listOf(HeartCell(3, 5)), heart.filter { it.y == 5 })

    val broken = heartCells(broken = true)
    assertEquals(heart.size, broken.size)
    assertTrue(broken.all { it.x in 0 until BROKEN_HEART_COLUMNS })
    // Row 1 cracks at column 4: 0..3 stay, 4..6 move one right, leaving column 4 empty.
    assertEquals(listOf(0, 1, 2, 3, 5, 6, 7), broken.filter { it.y == 1 }.map { it.x })
    // The tip (column 3) sits left of row 5's crack at column 4, so it stays put.
    assertEquals(listOf(HeartCell(3, 5)), broken.filter { it.y == 5 })
  }
}
