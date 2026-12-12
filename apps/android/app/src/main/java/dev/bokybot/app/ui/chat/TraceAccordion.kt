package dev.bokybot.app.ui.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.TraceStep

private sealed interface TraceDisplayItem {
  data class ToolPair(
    val call: TraceStep,
    val result: TraceStep?,
  ) : TraceDisplayItem

  data class Reasoning(val step: TraceStep) : TraceDisplayItem

  data class Note(val step: TraceStep) : TraceDisplayItem

  data class OrphanResult(val step: TraceStep) : TraceDisplayItem
}

@Composable
fun TraceAccordion(
  run: Run?,
  steps: List<TraceStep>,
  modifier: Modifier = Modifier,
  runId: String? = run?.id,
  isLoading: Boolean = false,
  hasLoaded: Boolean = steps.isNotEmpty(),
  onLoadSteps: (() -> Unit)? = null,
) {
  val canLoadOnDemand = runId != null && onLoadSteps != null
  if (steps.isEmpty() && !canLoadOnDemand) return
  var expanded by remember(runId ?: run?.id) { mutableStateOf(false) }

  val items = remember(steps) {
    val resultsByCall = HashMap<String, TraceStep>()
    for (step in steps) {
      if (step.kind == "tool_result" && step.callId != null) {
        resultsByCall[step.callId] = step
      }
    }
    val pairedCallIds = HashSet<String>()
    val list = ArrayList<TraceDisplayItem>(steps.size)
    for (step in steps) {
      when (step.kind) {
        "tool_call" -> {
          val cid = step.callId
          val res = if (cid != null) resultsByCall[cid] else null
          if (cid != null) pairedCallIds.add(cid)
          list.add(TraceDisplayItem.ToolPair(step, res))
        }
        "tool_result" -> {
          if (step.callId == null || step.callId !in pairedCallIds) {
            list.add(TraceDisplayItem.OrphanResult(step))
          }
        }
        "reasoning" -> list.add(TraceDisplayItem.Reasoning(step))
        "note" -> list.add(TraceDisplayItem.Note(step))
      }
    }
    list
  }

  val toolCount = steps.count { it.kind == "tool_call" }
  val activeTool =
    items
      .filterIsInstance<TraceDisplayItem.ToolPair>()
      .lastOrNull { it.result == null }
      ?.call
      ?.tool
  val summaryLabel =
    when {
      isLoading -> "Loading trace…"
      activeTool != null -> "Running $activeTool…"
      toolCount > 0 -> "$toolCount tool ${if (toolCount == 1) "step" else "steps"}"
      steps.isNotEmpty() -> "Reasoning & trace"
      hasLoaded -> "No trace steps"
      else -> "Reasoning & trace"
    }

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    modifier = modifier.fillMaxWidth(),
  ) {
    Column {
      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .clickable {
              val nextExpanded = !expanded
              expanded = nextExpanded
              if (nextExpanded && steps.isEmpty() && !hasLoaded && !isLoading) {
                onLoadSteps?.invoke()
              }
            }
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        if (isLoading || (activeTool != null && run?.isActive == true)) {
          CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
        } else {
          Icon(
            imageVector = Icons.Outlined.Build,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
        Spacer(Modifier.width(8.dp))
        Text(
          text = summaryLabel,
          style = MaterialTheme.typography.labelMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.weight(1f),
        )
        Icon(
          imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
          contentDescription = if (expanded) "Collapse trace" else "Expand trace",
          modifier = Modifier.size(18.dp),
          tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }

      AnimatedVisibility(visible = expanded) {
        Column(
          modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
          verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
          if (isLoading && items.isEmpty()) {
            Text(
              text = "Loading trace steps…",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          } else if (items.isEmpty()) {
            Text(
              text = "No tool calls or reasoning steps recorded for this reply.",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          } else {
            items.forEach { item ->
              when (item) {
                is TraceDisplayItem.ToolPair -> ToolStepCard(call = item.call, result = item.result)
                is TraceDisplayItem.Reasoning -> ReasoningStepCard(step = item.step)
                is TraceDisplayItem.Note -> NoteStepCard(step = item.step)
                is TraceDisplayItem.OrphanResult -> ResultOnlyCard(step = item.step)
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ToolStepCard(call: TraceStep, result: TraceStep?) {
  var showDetails by remember(call.id) { mutableStateOf(false) }
  val status = result?.status ?: "running"
  val isError = status == "error" || status == "denied" || status == "timeout"

  Surface(
    shape = RoundedCornerShape(10.dp),
    color = MaterialTheme.colorScheme.surfaceContainer,
    modifier = Modifier.fillMaxWidth().clickable { showDetails = !showDetails },
  ) {
    Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        when (status) {
          "running" -> CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
          "ok" -> Icon(
            Icons.Outlined.CheckCircle,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.tertiary,
            modifier = Modifier.size(16.dp),
          )
          else -> Icon(
            Icons.Outlined.ErrorOutline,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.error,
            modifier = Modifier.size(16.dp),
          )
        }
        Spacer(Modifier.width(8.dp))
        Text(
          text = call.tool ?: "tool",
          style = MaterialTheme.typography.labelLarge.copy(fontFamily = FontFamily.Monospace),
          fontWeight = FontWeight.SemiBold,
          modifier = Modifier.weight(1f),
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        call.risk?.let { risk ->
          Text(
            text = risk,
            style = MaterialTheme.typography.labelSmall,
            color =
              if (risk == "destructive") MaterialTheme.colorScheme.error
              else MaterialTheme.colorScheme.onSurfaceVariant,
          )
          Spacer(Modifier.width(6.dp))
        }
        Text(
          text = status,
          style = MaterialTheme.typography.labelSmall,
          color = if (isError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }

      AnimatedVisibility(visible = showDetails) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 4.dp)) {
          val argsStr = call.args?.toString().orEmpty()
          if (argsStr.isNotEmpty() && argsStr != "{}") {
            Text("Input", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Surface(shape = RoundedCornerShape(6.dp), color = MaterialTheme.colorScheme.surface) {
              Text(
                text = argsStr.take(4_000),
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                modifier = Modifier.fillMaxWidth().padding(8.dp),
              )
            }
          }
          val outputStr = result?.output.orEmpty()
          if (outputStr.isNotEmpty()) {
            val label = if (result?.truncated == true) "Output (truncated)" else "Output"
            Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Surface(shape = RoundedCornerShape(6.dp), color = MaterialTheme.colorScheme.surface) {
              Text(
                text = outputStr.take(6_000),
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                modifier = Modifier.fillMaxWidth().padding(8.dp),
              )
            }
          }
          result?.error?.let { err ->
            Text(
              text = "${err.code}: ${err.message}",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.error,
            )
          }
        }
      }
    }
  }
}

@Composable
private fun ReasoningStepCard(step: TraceStep) {
  val text = step.text?.trim().orEmpty()
  if (text.isEmpty()) return
  Row(
    modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
    verticalAlignment = Alignment.Top,
  ) {
    Icon(
      Icons.Outlined.Psychology,
      contentDescription = null,
      modifier = Modifier.size(16.dp).padding(top = 2.dp),
      tint = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    Spacer(Modifier.width(8.dp))
    Text(
      text = text.take(4_000),
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
  }
}

@Composable
private fun NoteStepCard(step: TraceStep) {
  val text = step.text?.trim().orEmpty()
  if (text.isEmpty()) return
  val color =
    when (step.level) {
      "error" -> MaterialTheme.colorScheme.error
      "warn" -> MaterialTheme.colorScheme.tertiary
      else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
  Text(
    text = text,
    style = MaterialTheme.typography.bodySmall,
    color = color,
  )
}

@Composable
private fun ResultOnlyCard(step: TraceStep) {
  val text = step.output?.trim().orEmpty()
  if (text.isEmpty()) return
  Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.surfaceContainer) {
    Text(
      text = text.take(4_000),
      style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
      modifier = Modifier.fillMaxWidth().padding(8.dp),
    )
  }
}
