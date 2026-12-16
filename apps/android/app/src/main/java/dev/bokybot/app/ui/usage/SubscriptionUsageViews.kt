package dev.bokybot.app.ui.usage

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.bokybot.app.protocol.SubscriptionAccountUsage
import dev.bokybot.app.protocol.UsageWindow
import kotlin.math.floor
import kotlin.math.min
import kotlinx.coroutines.delay

/*
 * Subscription usage, drawn as the website draws it (`SubscriptionUsage.tsx`, `styles.css`
 * `.hp-bar`): pixel hearts, ten-segment health bars draining green → amber → red, grouped by
 * brain in the Hub's order. Every value here is provider text, rendered as plain text only.
 */

// The web's `.hp-high` / `.hp-mid` / `.hp-low` and the bar's ink.
private val HpGreen = Color(0xFF3FBF5F)
private val HpAmber = Color(0xFFF2B632)
private val HpRed = Color(0xFFE5484D)
private val HpInk = Color(0xFF14161C)
private val HpTrack = Color(0xFF2A2D36)

// Percentage text in the same hues, at ≥ 4.5:1 (WCAG AA) on both surfaceContainerLow and
// surfaceContainerHigh: darker shades on light (5.2:1, 5.8:1, 6.3:1 on the higher container),
// and on dark the web's green and amber (6.0:1, 7.9:1) with a lighter red (6.3:1).
private val HpGreenTextLight = Color(0xFF156E2D)
private val HpAmberTextLight = Color(0xFF7A4F00)
private val HpRedTextLight = Color(0xFFA1201A)
private val HpRedTextDark = Color(0xFFFF8A8D)

/** The bar and heart colour for [level], as the web's `--hp-color`. */
fun hpColor(level: HpLevel): Color =
  when (level) {
    HpLevel.HIGH -> HpGreen
    HpLevel.MID -> HpAmber
    HpLevel.LOW -> HpRed
  }

/** The percentage text colour for [level], legible on the theme's surfaces (see above). */
@Composable
fun hpTextColor(level: HpLevel): Color {
  val dark = MaterialTheme.colorScheme.surface.luminance() < 0.5f
  return when (level) {
    HpLevel.HIGH -> if (dark) HpGreen else HpGreenTextLight
    HpLevel.MID -> if (dark) HpAmber else HpAmberTextLight
    HpLevel.LOW -> if (dark) HpRedTextDark else HpRedTextLight
  }
}

/** Wall-clock time that ticks every [stepMs], so reset countdowns stay current on screen. */
@Composable
private fun rememberNowMs(stepMs: Long = 30_000L): Long {
  val now by produceState(System.currentTimeMillis(), stepMs) {
    while (true) {
      delay(stepMs)
      value = System.currentTimeMillis()
    }
  }
  return now
}

/**
 * The 7×6 pixel heart (`PixelHeart`), or the 8×6 cracked one (`BrokenHeart`) once nothing is
 * left, drawn cell by cell on whole pixels so it stays crisp at any density.
 */
@Composable
fun PixelHeartIcon(leftPercent: Int, tint: Color, modifier: Modifier = Modifier) {
  val broken = leftPercent <= 0
  val cells = remember(broken) { heartCells(broken) }
  val columns = if (broken) BROKEN_HEART_COLUMNS else HEART_COLUMNS
  Canvas(modifier.size(width = if (broken) 12.dp else 11.dp, height = 10.dp)) {
    val raw = min(size.width / columns, size.height / HEART_ROWS_COUNT)
    val cell = if (raw >= 1f) floor(raw) else raw
    val left = floor((size.width - cell * columns) / 2f)
    val top = floor((size.height - cell * HEART_ROWS_COUNT) / 2f)
    cells.forEach { c ->
      drawRect(tint, topLeft = Offset(left + c.x * cell, top + c.y * cell), size = Size(cell, cell))
    }
  }
}

/**
 * A health bar of ten equal segments, each filled or drained on its own (`HpBar`): an ink frame
 * with a hard drop shadow, a dark track, and the life left in the band's colour with a sprite's
 * highlight along the top and a shade along the bottom.
 */
@Composable
fun SubscriptionHpBar(leftPercent: Int, usedPercent: Int, label: String, modifier: Modifier = Modifier) {
  val left = leftPercent.coerceIn(0, 100)
  val fills = segmentFills(left)
  val color = hpColor(hpLevel(left))
  val shadow = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.22f)
  Canvas(
    modifier
      .fillMaxWidth()
      .height(9.dp)
      .semantics {
        contentDescription = "$label: $left% left, $usedPercent% used"
        progressBarRangeInfo = ProgressBarRangeInfo(left / 100f, 0f..1f)
      },
  ) {
    val px = 1.dp.toPx().coerceAtLeast(1f)
    val drop = floor(2.dp.toPx()).coerceAtLeast(1f)
    val gap = floor(2.dp.toPx()).coerceAtLeast(1f)
    val frame = floor(px)
    val w = size.width - drop
    val h = size.height - drop
    // Hard drop shadow, then the ink frame on top of it.
    drawRect(shadow, topLeft = Offset(drop, drop), size = Size(w, h))
    drawRect(HpInk, topLeft = Offset.Zero, size = Size(w, h))
    val innerW = w - frame * 2
    val innerH = h - frame * 2
    val segW = (innerW - gap * 9) / 10f
    if (segW <= 0f || innerH <= 0f) return@Canvas
    val line = min(frame, innerH / 3f)
    fills.forEachIndexed { i, fill ->
      val x = frame + i * (segW + gap)
      drawRect(HpTrack, topLeft = Offset(x, frame), size = Size(segW, innerH))
      if (fill > 0f) {
        val fw = segW * fill
        drawRect(color, topLeft = Offset(x, frame), size = Size(fw, innerH))
        drawRect(Color.White.copy(alpha = 0.4f), topLeft = Offset(x, frame), size = Size(fw, line))
        drawRect(Color.Black.copy(alpha = 0.25f), topLeft = Offset(x, frame + innerH - line), size = Size(fw, line))
      }
    }
  }
}

@Composable
private fun MutedText(text: String, modifier: Modifier = Modifier) {
  Text(
    text,
    modifier = modifier,
    style = MaterialTheme.typography.bodySmall,
    color = MaterialTheme.colorScheme.onSurfaceVariant,
  )
}

/** One limit: its name and reset on the left, the heart and share left on the right, the bar under. */
@Composable
private fun UsageWindowRow(title: String, window: UsageWindow, nowMs: Long) {
  val left = leftPercentInt(window.usedPercent)
  val used = usedPercentInt(window.usedPercent)
  val level = hpLevel(left)
  val resets = formatResetsIn(window.resetsAt, nowMs)
  Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Text(
        text = window.name + (resets?.let { " · resets in $it" } ?: ""),
        modifier = Modifier.weight(1f),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Spacer(Modifier.width(8.dp))
      PixelHeartIcon(left, hpColor(level))
      Spacer(Modifier.width(4.dp))
      Text(
        text = "$left% left",
        style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
        color = hpTextColor(level),
        fontWeight = FontWeight.Medium,
      )
    }
    SubscriptionHpBar(left, used, label = "$title ${window.name}")
  }
}

/** One brain's heading and its limits, as the web's panel groups them. */
@Composable
private fun UsageAccountBlock(subscriptionId: String, account: SubscriptionAccountUsage, nowMs: Long) {
  val title = brainTitle(subscriptionId, account.label)
  Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(
      title,
      modifier = Modifier.semantics { heading() },
      style = MaterialTheme.typography.titleSmall,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    when {
      account.unavailable == true -> MutedText("Usage unavailable")
      account.windows.isEmpty() -> MutedText("No usage limits reported")
      else ->
        account.windows.forEachIndexed { index, window ->
          // Index keys: a provider may repeat a window name.
          key(index) { UsageWindowRow(title, window, nowMs) }
        }
    }
  }
}

@Composable
private fun UsageErrorBanner(message: String, onRetry: () -> Unit, retryEnabled: Boolean) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.errorContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Row(Modifier.padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
      Text(
        message,
        modifier = Modifier.weight(1f),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onErrorContainer,
      )
      TextButton(onClick = onRetry, enabled = retryEnabled) { Text("Retry") }
    }
  }
}

/** The spinner while reading, else how fresh the numbers are. */
@Composable
private fun UsageStatus(state: SubscriptionUsageUiState, nowMs: Long) {
  if (state.busy) {
    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
  } else {
    formatUpdatedAgo(state.lastUpdatedAtMs, nowMs)?.let {
      Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
    }
  }
}

@Composable
private fun UsageRefreshButton(busy: Boolean, online: Boolean, onRefresh: () -> Unit) {
  IconButton(onClick = onRefresh, enabled = online && !busy) {
    Icon(Icons.Outlined.Refresh, contentDescription = "Refresh usage")
  }
}

/** The bars themselves, with the error banner and the empty and loading states. */
@Composable
private fun SubscriptionUsageBody(
  state: SubscriptionUsageUiState,
  online: Boolean,
  onRefresh: () -> Unit,
  nowMs: Long,
) {
  Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
    state.error?.let { UsageErrorBanner(it, onRefresh, retryEnabled = online && !state.busy) }
    when {
      hasUsageAccounts(state.subscriptions) -> {
        val blocks =
          remember(state.subscriptions) {
            state.subscriptions.flatMapIndexed { si, subscription ->
              // Two slots may share a label (one login in two slots): the indexes tell them apart.
              subscription.accounts.mapIndexed { ai, account -> Triple("${subscription.id}:$si:$ai", subscription.id, account) }
            }
          }
        blocks.forEachIndexed { index, (blockKey, subscriptionId, account) ->
          key(blockKey) {
            if (index > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
            UsageAccountBlock(subscriptionId, account, nowMs)
          }
        }
      }
      state.loaded -> MutedText("No active subscription usage reported.")
      state.loading -> MutedText("Loading usage…")
      state.error == null -> MutedText("Usage appears here once connected to the Hub.")
    }
  }
}

/**
 * The full usage panel: a "Subscription usage" header with freshness and Refresh, then every
 * brain's bars in the Hub's order. Used in the top-bar sheet and Brains › Usage.
 */
@Composable
fun SubscriptionUsageContent(
  state: SubscriptionUsageUiState,
  online: Boolean,
  onRefresh: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val nowMs = rememberNowMs()
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Text(
        "Subscription usage",
        modifier = Modifier.weight(1f).semantics { heading() },
        style = MaterialTheme.typography.titleMedium,
      )
      UsageStatus(state, nowMs)
      UsageRefreshButton(state.busy, online, onRefresh)
    }
    SubscriptionUsageBody(state, online, onRefresh, nowMs)
  }
}

/** [SubscriptionUsageContent] in an outlined card, matching the Settings sections' cards. */
@Composable
fun SubscriptionUsageCard(
  state: SubscriptionUsageUiState,
  online: Boolean,
  onRefresh: () -> Unit,
  modifier: Modifier = Modifier,
) {
  OutlinedCard(modifier.fillMaxWidth()) {
    SubscriptionUsageContent(state, online, onRefresh, Modifier.padding(start = 16.dp, end = 4.dp, top = 8.dp, bottom = 16.dp))
  }
}

/**
 * The top bar's compact usage pill (the web's closed `UsageButton`): the heart and share left of
 * one limit at a time, stepping every [cycleMs]. Tapping opens the full panel in a bottom sheet.
 * Shows nothing for a member or with nothing to show.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SubscriptionUsageTopBarChip(
  state: SubscriptionUsageUiState,
  isOwner: Boolean,
  online: Boolean,
  onRefresh: () -> Unit,
  modifier: Modifier = Modifier,
  cycleMs: Long = USAGE_CYCLE_MS,
) {
  var open by rememberSaveable { mutableStateOf(false) }
  val entries = remember(state.subscriptions) { usageTickerEntries(state.subscriptions) }
  if (!isOwner || entries.isEmpty()) return
  var shown by remember { mutableIntStateOf(0) }
  LaunchedEffect(entries.size, cycleMs) {
    if (entries.size < 2) return@LaunchedEffect
    while (true) {
      delay(cycleMs)
      shown = (shown + 1) % entries.size
    }
  }
  val current = entries[shown % entries.size]
  val lowest = entries.minOf { it.leftPercent }
  Surface(
    onClick = { open = true },
    // A fixed name: the pill's text changes every 1.5 s, too often to announce.
    modifier = modifier.semantics { contentDescription = "Subscription usage, lowest $lowest% left" },
    shape = RoundedCornerShape(50),
    color = MaterialTheme.colorScheme.surfaceContainerHigh,
    border = BorderStroke(1.dp, hpColor(current.level).copy(alpha = 0.55f)),
  ) {
    Row(
      Modifier.padding(horizontal = 10.dp, vertical = 6.dp).clearAndSetSemantics {},
      verticalAlignment = Alignment.CenterVertically,
    ) {
      PixelHeartIcon(current.leftPercent, hpColor(current.level))
      Spacer(Modifier.width(6.dp))
      // Which limit is on show ("Codex · Weekly"), as the web's button names it.
      Text(
        current.label,
        modifier = Modifier.widthIn(max = 140.dp),
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurface,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Spacer(Modifier.width(6.dp))
      Text(
        "${current.leftPercent}%",
        style = MaterialTheme.typography.labelLarge.copy(fontFeatureSettings = "tnum"),
        color = hpTextColor(current.level),
        maxLines = 1,
      )
    }
  }
  if (open) {
    ModalBottomSheet(
      onDismissRequest = { open = false },
      sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
      SubscriptionUsageContent(
        state = state,
        online = online,
        onRefresh = onRefresh,
        modifier =
          Modifier
            .verticalScroll(rememberScrollState())
            .padding(start = 16.dp, end = 8.dp, bottom = 24.dp),
      )
    }
  }
}

/**
 * The Settings root's usage card for the owner: collapsed, one line with the lowest limit's
 * heart; expanded, every brain's bars. The first read and any failure (with Retry) show here too;
 * it hides only when there is nothing to say: no account reported, or nothing read yet.
 */
@Composable
fun SubscriptionUsageSettingsCard(
  state: SubscriptionUsageUiState,
  online: Boolean,
  onRefresh: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val hasAccounts = hasUsageAccounts(state.subscriptions)
  val firstRead = state.loading && !state.loaded
  if (!hasAccounts && !firstRead && state.error == null) return
  var expanded by rememberSaveable { mutableStateOf(false) }
  val nowMs = rememberNowMs()
  val entries = remember(state.subscriptions) { usageTickerEntries(state.subscriptions) }
  val lowest = entries.minByOrNull { it.leftPercent }
  // Without bars there is nothing to collapse: loading or the error shows straight away.
  val showBody = expanded || !hasAccounts
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f)),
    modifier = modifier.fillMaxWidth(),
  ) {
    Column(Modifier.padding(start = 14.dp, end = 4.dp, top = 6.dp, bottom = if (showBody) 14.dp else 6.dp)) {
      Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Row(
          Modifier
            .weight(1f)
            .clickable(
              enabled = hasAccounts,
              onClickLabel = if (expanded) "Hide usage" else "Show usage",
            ) { expanded = !expanded }
            .padding(vertical = 6.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Column(Modifier.weight(1f)) {
            Text("Subscription usage", style = MaterialTheme.typography.titleMedium)
            if (lowest != null) {
              Row(verticalAlignment = Alignment.CenterVertically) {
                PixelHeartIcon(lowest.leftPercent, hpColor(lowest.level))
                Spacer(Modifier.width(6.dp))
                Text(
                  "${lowest.label} · ${lowest.leftPercent}% left",
                  style = MaterialTheme.typography.bodySmall,
                  color = MaterialTheme.colorScheme.onSurfaceVariant,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis,
                )
              }
            } else if (hasAccounts) {
              MutedText(formatUpdatedAgo(state.lastUpdatedAtMs, nowMs) ?: "Tap to see each brain")
            }
          }
          if (hasAccounts) {
            Icon(
              if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
              contentDescription = null,
              tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          }
        }
        UsageRefreshButton(state.busy, online, onRefresh)
      }
      if (showBody) {
        Column(Modifier.padding(end = 10.dp, top = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
          Row(verticalAlignment = Alignment.CenterVertically) { UsageStatus(state, nowMs) }
          SubscriptionUsageBody(state, online, onRefresh, nowMs)
        }
      } else {
        state.error?.let {
          Text(
            it,
            modifier = Modifier.padding(end = 10.dp, bottom = 6.dp),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
          )
        }
      }
    }
  }
}
