package dev.bokybot.app.ui.usage

import dev.bokybot.app.protocol.SubscriptionUsage
import java.util.Locale
import kotlin.math.max

/*
 * Pure formatting for subscription usage, 1-for-1 with the website's
 * `packages/ui/src/brains/SubscriptionUsage.tsx` (`SUBSCRIPTION_LABEL`, `brainTitle`,
 * `resetsIn`, `hpLevel`, `segmentFill`, `usageEntries`). No Android types, so every rule is
 * covered by JVM unit tests.
 *
 * Names, labels and numbers came from providers through the Hub: they are only ever rendered
 * as plain text.
 */

/** How often the app asks the Hub again; the Hub caches for as long (`USAGE_POLL_MS`). */
const val USAGE_POLL_MS: Long = 5 * 60_000L

/** How long the closed top-bar chip shows each limit before the next (`USAGE_CYCLE_MS`). */
const val USAGE_CYCLE_MS: Long = 1_500L

/** The web's `SUBSCRIPTION_LABEL`, keyed by the Hub's `SubscriptionId`. */
private val SUBSCRIPTION_LABELS: Map<String, String> =
  mapOf(
    "claude-code" to "Claude Code",
    "codex" to "Codex",
    "grok" to "Grok",
    "antigravity" to "Antigravity",
    "opencode-go" to "OpenCode Go",
    "commandcode" to "Command Code",
  )

/**
 * A subscription's display name. A future id this build doesn't know is title-cased
 * ("new-provider" -> "New Provider") instead of shown raw; a blank one reads "Subscription".
 */
fun subscriptionLabel(id: String): String {
  SUBSCRIPTION_LABELS[id]?.let { return it }
  val words = id.trim().split('-', '_', ' ', '\t').filter { it.isNotBlank() }
  if (words.isEmpty()) return "Subscription"
  return words.joinToString(" ") { word ->
    word.replaceFirstChar { if (it.isLowerCase()) it.titlecase(Locale.ROOT) else it.toString() }
  }
}

/**
 * A brain's name as its Brains card shows it: the harness, then the account. A label that only
 * repeats the subscription's name (an account with no email) adds nothing.
 */
fun brainTitle(subscriptionId: String, accountLabel: String): String {
  val name = subscriptionLabel(subscriptionId)
  val label = accountLabel.trim()
  return if (label.isNotEmpty() && label != name) "$name – $label" else name
}

/** A window's used percentage as a whole number in 0..100; anything not finite reads 0. */
fun usedPercentInt(usedPercent: Double): Int {
  if (!usedPercent.isFinite()) return 0
  return Math.round(usedPercent.coerceIn(0.0, 100.0)).toInt()
}

/** What's left of a window, in whole percent, 0..100. */
fun leftPercentInt(usedPercent: Double): Int = (100 - usedPercentInt(usedPercent)).coerceIn(0, 100)

/** A health bar's colour band: green, then amber at half, red at a fifth (`hpLevel`). */
enum class HpLevel { HIGH, MID, LOW }

fun hpLevel(leftPercent: Int): HpLevel =
  when {
    leftPercent > 50 -> HpLevel.HIGH
    leftPercent > 20 -> HpLevel.MID
    else -> HpLevel.LOW
  }

/** How full each of the ten bar segments is, 0f..1f, for [leftPercent] left (`segmentFill`). */
fun segmentFills(leftPercent: Int): List<Float> =
  List(10) { i -> ((leftPercent - i * 10) / 10f).coerceIn(0f, 1f) }

/**
 * "42 min", "2 h 10 min", "3 h", "3 d 4 h", "2 d": how long until a window resets (`resetsIn`).
 * Null when the Hub gave no reset time.
 */
fun formatResetsIn(resetsAtMillis: Long?, nowMillis: Long): String? {
  if (resetsAtMillis == null || resetsAtMillis <= 0L) return null
  val min = max(0L, Math.round((resetsAtMillis - nowMillis) / 60_000.0))
  if (min < 60) return "$min min"
  val h = min / 60
  if (h < 24) return if (min % 60 != 0L) "$h h ${min % 60} min" else "$h h"
  val d = h / 24
  return if (h % 24 != 0L) "$d d ${h % 24} h" else "$d d"
}

/** "Updated just now", "Updated 4 min ago", "Updated 2 h ago": how fresh the shown numbers are. */
fun formatUpdatedAgo(updatedAtMillis: Long?, nowMillis: Long): String? {
  if (updatedAtMillis == null || updatedAtMillis <= 0L) return null
  val min = max(0L, (nowMillis - updatedAtMillis) / 60_000L)
  return when {
    min < 1 -> "Updated just now"
    min < 60 -> "Updated $min min ago"
    min < 24 * 60 -> "Updated ${min / 60} h ago"
    else -> "Updated ${min / (24 * 60)} d ago"
  }
}

/** One limit as the closed top-bar chip shows it: "Codex · Weekly", and its share left. */
data class UsageTickerEntry(
  val label: String,
  val leftPercent: Int,
  val level: HpLevel,
)

/**
 * Every limit in the Hub's order (`usageEntries`): "Codex · Weekly", with the account too when a
 * subscription has several ("Codex (me@x.com) · Weekly"). Accounts with no windows (including
 * unavailable ones) add nothing.
 */
fun usageTickerEntries(subscriptions: List<SubscriptionUsage>): List<UsageTickerEntry> =
  subscriptions.flatMap { subscription ->
    val name = subscriptionLabel(subscription.id)
    val many = subscription.accounts.size > 1
    subscription.accounts.flatMap { account ->
      val label = account.label.trim()
      val suffix = if (many && label.isNotEmpty()) " ($label)" else ""
      account.windows.map { window ->
        val left = leftPercentInt(window.usedPercent)
        UsageTickerEntry("$name$suffix · ${window.name}", left, hpLevel(left))
      }
    }
  }

/** Whether the Hub reported at least one account worth a heading. */
fun hasUsageAccounts(subscriptions: List<SubscriptionUsage>): Boolean =
  subscriptions.any { it.accounts.isNotEmpty() }

/** A pixel of a heart sprite: column [x], row [y]. */
data class HeartCell(val x: Int, val y: Int)

/** The heart's pixels, row by row, as `[first column, last column]` runs (`HEART_ROWS`). */
private val HEART_ROWS: List<List<IntRange>> =
  listOf(
    listOf(1..2, 4..5),
    listOf(0..6),
    listOf(0..6),
    listOf(1..5),
    listOf(2..4),
    listOf(3..3),
  )

/** Where the crack runs on each row: cells from here on are the right half. A zigzag. */
private val CRACK = intArrayOf(3, 4, 3, 4, 3, 4)

const val HEART_COLUMNS = 7
const val BROKEN_HEART_COLUMNS = 8
const val HEART_ROWS_COUNT = 6

/**
 * The 7×6 pixel heart, or, when [broken], the same heart split along a zigzag crack with its
 * right half pushed off by a pixel (8×6), as `PixelHeart` / `BrokenHeart` draw it.
 */
fun heartCells(broken: Boolean): List<HeartCell> =
  HEART_ROWS.flatMapIndexed { y, runs ->
    runs.flatMap { run ->
      run.map { x -> HeartCell(if (broken && x >= CRACK[y]) x + 1 else x, y) }
    }
  }
