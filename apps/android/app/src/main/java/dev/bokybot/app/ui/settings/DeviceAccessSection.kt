package dev.bokybot.app.ui.settings

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.bokybot.app.node.DeviceAccessLevel
import dev.bokybot.app.node.DeviceAccessSnapshot
import dev.bokybot.app.node.NodeConnectionStatus
import dev.bokybot.app.node.RootStatus
import dev.bokybot.app.node.SafFolderGrant
import dev.bokybot.app.node.ShizukuStatus
import dev.bokybot.app.node.ToolAuditEntry
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class DeviceAccessActions(
  val onSelectLevel: (DeviceAccessLevel) -> Unit,
  val onPairNow: () -> Unit,
  val onReconnectNode: () -> Unit,
  val onStopNode: () -> Unit,
  val onUnpairDevice: () -> Unit,
  val onPickSafFolder: () -> Unit,
  val onRemoveSafFolder: (String) -> Unit,
  val onSetAllFilesToggle: (Boolean) -> Unit,
  val onRequestShizukuPermission: () -> Unit,
  val onReconnectShizuku: () -> Unit,
  val onOpenManageAllFilesSettings: () -> Unit,
  val onOpenUsageAccessSettings: () -> Unit,
  val onOpenNotificationListenerSettings: () -> Unit,
  val onOpenAccessibilitySettings: () -> Unit,
  val onOpenAppDetailsSettings: () -> Unit,
  val onClearAuditLog: () -> Unit,
  val onSignInForReauth: (String?) -> Unit = {},
  val onOpenVerificationUri: (String) -> Unit = {},
)

@Composable
fun DeviceAccessSection(
  snapshot: DeviceAccessSnapshot,
  actions: DeviceAccessActions,
  modifier: Modifier = Modifier,
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    modifier = modifier.fillMaxWidth(),
  ) {
    Column(
      modifier = Modifier.padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      if (!snapshot.isSupportedFlavor) {
        PlayFlavorDeviceAccessContent()
      } else {
        SupportedDeviceAccessContent(
          snapshot = snapshot,
          actions = actions,
        )
      }
    }
  }
}

@Composable
private fun PlayFlavorDeviceAccessContent() {
  Row(
    modifier = Modifier.fillMaxWidth(),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    Text(
      text = "Device Access",
      style = MaterialTheme.typography.labelLarge,
      color = MaterialTheme.colorScheme.primary,
    )
    StatusBadge(
      label = "Level 1",
      containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
      contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
    )
  }

  AccessLevelOptionCard(
    level = DeviceAccessLevel.LEVEL_1_NONE,
    selected = true,
    isDefault = true,
    warningText = null,
    hintText = null,
    onClick = {},
  )

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.surfaceContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Row(
      modifier = Modifier.padding(12.dp),
      verticalAlignment = Alignment.Top,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Icon(
        imageVector = Icons.Outlined.Security,
        contentDescription = null,
        tint = MaterialTheme.colorScheme.primary,
        modifier = Modifier.size(18.dp),
      )
      Text(
        text =
          "Device Access Levels 2–4 (local file access, diagnostics, Shizuku UID 2000 shell, " +
            "Accessibility UI control, and root) are available in the direct-download FOSS APK " +
            "(bokybot-foss.apk).",
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    }
  }
}

@Composable
private fun SupportedDeviceAccessContent(
  snapshot: DeviceAccessSnapshot,
  actions: DeviceAccessActions,
) {
  var confirmUnpair by remember { mutableStateOf(false) }
  var checklistExpandedWhenLevel1 by rememberSaveable { mutableStateOf(false) }
  var restrictedGuideExpanded by rememberSaveable { mutableStateOf(false) }
  var showAllAuditLog by rememberSaveable { mutableStateOf(false) }

  DeviceAccessHeaderBlock(
    snapshot = snapshot,
    actions = actions,
    onRequestUnpair = { confirmUnpair = true },
  )

  HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

  Text(
    text = "Access Level",
    style = MaterialTheme.typography.labelLarge,
    color = MaterialTheme.colorScheme.primary,
  )

  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    DeviceAccessLevel.entries.forEach { level ->
      val rootMissing = level == DeviceAccessLevel.LEVEL_4_FULL_ROOT && !snapshot.rootStatus.detected
      val warningText =
        if (rootMissing) "Root not detected — Level 4 requires a rooted device" else null
      val hintText =
        when {
          level == DeviceAccessLevel.LEVEL_3_SHIZUKU && !snapshot.shizukuStatus.isReady ->
            "Requires Shizuku running & permitted (downgrades to Level 2 if unavailable)"
          else -> null
        }
      AccessLevelOptionCard(
        level = level,
        selected = snapshot.selectedLevel == level,
        isDefault = level == DeviceAccessLevel.LEVEL_1_NONE,
        warningText = warningText,
        hintText = hintText,
        muted = rootMissing,
        onClick = { actions.onSelectLevel(level) },
      )
    }
  }

  HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

  val showChecklist = snapshot.selectedLevel.levelNumber >= 2 || checklistExpandedWhenLevel1
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .then(
          if (snapshot.selectedLevel == DeviceAccessLevel.LEVEL_1_NONE) {
            Modifier.clickable { checklistExpandedWhenLevel1 = !checklistExpandedWhenLevel1 }
          } else {
            Modifier
          },
        ),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    Text(
      text = "Readiness & Permissions",
      style = MaterialTheme.typography.labelLarge,
      color = MaterialTheme.colorScheme.primary,
    )
    if (snapshot.selectedLevel == DeviceAccessLevel.LEVEL_1_NONE) {
      Icon(
        imageVector =
          if (checklistExpandedWhenLevel1) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
        contentDescription =
          if (checklistExpandedWhenLevel1) "Collapse permissions" else "Expand permissions",
        tint = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.size(20.dp),
      )
    }
  }

  AnimatedVisibility(visible = showChecklist) {
    ReadinessChecklistBlock(
      snapshot = snapshot,
      actions = actions,
      restrictedGuideExpanded = restrictedGuideExpanded,
      onToggleRestrictedGuide = { restrictedGuideExpanded = !restrictedGuideExpanded },
    )
  }

  HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

  ActiveToolsBlock(activeTools = snapshot.activeTools)

  HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

  AuditLogBlock(
    entries = snapshot.auditLog,
    showAll = showAllAuditLog,
    onToggleShowAll = { showAllAuditLog = !showAllAuditLog },
    onClear = actions.onClearAuditLog,
  )

  if (confirmUnpair) {
    AlertDialog(
      onDismissRequest = { confirmUnpair = false },
      title = { Text("Unpair this phone?") },
      text = {
        Text(
          "This removes the device key from this Hub and stops the local Device Access node. " +
            "You can pair again later.",
        )
      },
      confirmButton = {
        Button(
          colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
          onClick = {
            confirmUnpair = false
            actions.onUnpairDevice()
          },
        ) {
          Text("Unpair")
        }
      },
      dismissButton = {
        TextButton(onClick = { confirmUnpair = false }) { Text("Cancel") }
      },
    )
  }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DeviceAccessHeaderBlock(
  snapshot: DeviceAccessSnapshot,
  actions: DeviceAccessActions,
  onRequestUnpair: () -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth(),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    Text(
      text = "Device Access",
      style = MaterialTheme.typography.labelLarge,
      color = MaterialTheme.colorScheme.primary,
    )
    val badge = connectionBadgeStyle(snapshot.connectionStatus)
    StatusBadge(
      label = badge.label,
      containerColor = badge.containerColor,
      contentColor = badge.contentColor,
    )
  }

  Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Text(
      text = "Effective level: Level ${snapshot.effectiveLevel.levelNumber} — ${shortLevelName(snapshot.effectiveLevel)}",
      style = MaterialTheme.typography.bodyMedium,
      fontWeight = FontWeight.SemiBold,
    )

    val deviceSummary =
      if (snapshot.pairedDeviceId != null) {
        val name = snapshot.pairedDeviceName?.takeIf { it.isNotBlank() } ?: "This phone"
        "Paired device: $name (${snapshot.pairedDeviceId})"
      } else if (snapshot.activeHubName != null) {
        "Not paired with ${snapshot.activeHubName}"
      } else {
        "Add and sign in to a Hub to pair this phone"
      }
    Text(
      text = deviceSummary,
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )

    Text(
      text = "Foreground service: ${if (snapshot.fgsRunning) "Running" else "Stopped"}",
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
  }

  val isDowngraded =
    snapshot.selectedLevel != snapshot.effectiveLevel &&
      snapshot.selectedLevel != DeviceAccessLevel.LEVEL_1_NONE
  if (isDowngraded) {
    val downgradeMessage =
      if (snapshot.effectiveLevel == DeviceAccessLevel.LEVEL_1_NONE) {
        "Selected Level ${snapshot.selectedLevel.levelNumber} is suspended while the foreground service is stopped."
      } else {
        buildString {
          append("Downgraded from Level ${snapshot.selectedLevel.levelNumber} → Level ${snapshot.effectiveLevel.levelNumber}")
          if (snapshot.shizukuNeedsReconnect) {
            append(" (Shizuku disconnected)")
          } else if (snapshot.selectedLevel == DeviceAccessLevel.LEVEL_4_FULL_ROOT && !snapshot.rootStatus.detected) {
            append(" (Root not detected)")
          }
        }
      }
    Surface(
      shape = RoundedCornerShape(10.dp),
      color = MaterialTheme.colorScheme.secondaryContainer,
      modifier = Modifier.fillMaxWidth(),
    ) {
      Row(
        modifier = Modifier.padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Icon(
          imageVector = Icons.Outlined.WarningAmber,
          contentDescription = null,
          tint = MaterialTheme.colorScheme.onSecondaryContainer,
          modifier = Modifier.size(18.dp),
        )
        Text(
          text = downgradeMessage,
          style = MaterialTheme.typography.bodySmall,
          fontWeight = FontWeight.Medium,
          color = MaterialTheme.colorScheme.onSecondaryContainer,
        )
      }
    }
  }

  snapshot.activeToolCall?.let { runningTool ->
    Surface(
      shape = RoundedCornerShape(10.dp),
      color = MaterialTheme.colorScheme.primaryContainer,
      modifier = Modifier.fillMaxWidth(),
    ) {
      Row(
        modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        CircularProgressIndicator(
          modifier = Modifier.size(14.dp),
          strokeWidth = 2.dp,
          color = MaterialTheme.colorScheme.onPrimaryContainer,
        )
        Text(
          text = "Running tool: $runningTool",
          style = MaterialTheme.typography.labelMedium,
          color = MaterialTheme.colorScheme.onPrimaryContainer,
        )
      }
    }
  }

  val errorMessage =
    listOfNotNull(
      (snapshot.connectionStatus as? NodeConnectionStatus.Error)?.message?.takeIf { it.isNotBlank() },
      snapshot.lastActionError?.takeIf { it.isNotBlank() },
    ).distinct().joinToString("\n")
  if (errorMessage.isNotEmpty()) {
    Surface(
      shape = RoundedCornerShape(10.dp),
      color = MaterialTheme.colorScheme.errorContainer,
      modifier = Modifier.fillMaxWidth(),
    ) {
      Row(
        modifier = Modifier.padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Icon(
          imageVector = Icons.Outlined.ErrorOutline,
          contentDescription = null,
          tint = MaterialTheme.colorScheme.onErrorContainer,
          modifier = Modifier.size(18.dp),
        )
        Text(
          text = errorMessage,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onErrorContainer,
        )
      }
    }
  }

  val reauthStatus = snapshot.connectionStatus as? NodeConnectionStatus.PairingNeedsReauth
  if (reauthStatus != null) {
    Surface(
      shape = RoundedCornerShape(12.dp),
      color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.7f),
      modifier = Modifier.fillMaxWidth(),
    ) {
      Column(
        modifier = Modifier.padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(
          text = "Re-authenticate & Pair",
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          color = MaterialTheme.colorScheme.onErrorContainer,
        )
        Text(
          text = "Fresh passkey verification is needed to finish pairing this phone.",
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onErrorContainer,
        )
        Text(
          text = buildAnnotatedString {
            append("User code: ")
            withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(reauthStatus.userCode) }
          },
          style = MaterialTheme.typography.bodySmall,
          fontWeight = FontWeight.Bold,
          color = MaterialTheme.colorScheme.onErrorContainer,
        )
        Text(
          text = buildAnnotatedString {
            append("Check code: ")
            withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(reauthStatus.checkCode) }
          },
          style = MaterialTheme.typography.bodySmall,
          fontWeight = FontWeight.Bold,
          color = MaterialTheme.colorScheme.onErrorContainer,
        )
        FlowRow(
          horizontalArrangement = Arrangement.spacedBy(8.dp),
          verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          if (snapshot.activeHubId != null) {
            Button(onClick = { actions.onSignInForReauth(reauthStatus.userCode) }) {
              Text("Sign in with passkey")
            }
          }
          OutlinedButton(onClick = actions.onPairNow) {
            Text("Retry pairing")
          }
          if (reauthStatus.verificationUri.isNotBlank()) {
            TextButton(onClick = { actions.onOpenVerificationUri(reauthStatus.verificationUri) }) {
              Text("Open approval page")
              Spacer(Modifier.width(4.dp))
              Icon(
                imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
              )
            }
          }
        }
      }
    }
  }

  val isConnectingOrRunning =
    snapshot.fgsRunning ||
      snapshot.connectionStatus is NodeConnectionStatus.Connecting ||
      snapshot.connectionStatus is NodeConnectionStatus.Reconnecting ||
      snapshot.connectionStatus is NodeConnectionStatus.Pairing

  FlowRow(
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    if (snapshot.pairedDeviceId == null && reauthStatus == null) {
      if (snapshot.activeHubId != null && !snapshot.hasSessionToken) {
        Button(onClick = { actions.onSignInForReauth(null) }) {
          Text("Sign in to pair")
        }
      } else {
        Button(
          onClick = actions.onPairNow,
          enabled =
            snapshot.activeHubId != null &&
              snapshot.hasSessionToken &&
              snapshot.connectionStatus != NodeConnectionStatus.Pairing,
        ) {
          Text(
            if (snapshot.connectionStatus == NodeConnectionStatus.Pairing) "Pairing…"
            else "Pair This Phone",
          )
        }
      }
    }

    if (snapshot.selectedLevel.levelNumber >= 2) {
      if (isConnectingOrRunning) {
        OutlinedButton(onClick = actions.onStopNode) {
          Text("Stop Node")
        }
        if (snapshot.pairedDeviceId != null) {
          OutlinedButton(onClick = actions.onReconnectNode) {
            Icon(
              imageVector = Icons.Outlined.Refresh,
              contentDescription = null,
              modifier = Modifier.size(16.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text("Reconnect")
          }
        }
      } else if (snapshot.pairedDeviceId != null) {
        Button(onClick = actions.onReconnectNode) {
          Icon(
            imageVector = Icons.Outlined.Refresh,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
          )
          Spacer(Modifier.width(6.dp))
          Text("Reconnect")
        }
      }
    }

    if (snapshot.pairedDeviceId != null) {
      TextButton(onClick = onRequestUnpair) {
        Text("Unpair", color = MaterialTheme.colorScheme.error)
      }
    }
  }
}

@Composable
private fun AccessLevelOptionCard(
  level: DeviceAccessLevel,
  selected: Boolean,
  isDefault: Boolean,
  warningText: String?,
  hintText: String?,
  muted: Boolean = false,
  onClick: () -> Unit,
) {
  val borderColor =
    when {
      selected -> MaterialTheme.colorScheme.primary
      warningText != null -> MaterialTheme.colorScheme.error.copy(alpha = 0.4f)
      else -> MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f)
    }
  val containerColor =
    if (selected) MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.3f)
    else MaterialTheme.colorScheme.surfaceContainer

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = containerColor,
    modifier =
      Modifier
        .fillMaxWidth()
        .border(
          width = if (selected) 1.5.dp else 1.dp,
          color = borderColor,
          shape = RoundedCornerShape(12.dp),
        )
        .clickable(onClick = onClick),
  ) {
    Row(
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 10.dp),
      verticalAlignment = Alignment.Top,
    ) {
      RadioButton(
        selected = selected,
        onClick = onClick,
        modifier = Modifier.padding(top = 2.dp),
      )
      Spacer(Modifier.width(6.dp))
      Column(
        modifier = Modifier.weight(1f),
        verticalArrangement = Arrangement.spacedBy(2.dp),
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          Text(
            text = level.title,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.SemiBold,
            color =
              if (muted && !selected) MaterialTheme.colorScheme.onSurfaceVariant
              else MaterialTheme.colorScheme.onSurface,
          )
          if (isDefault) {
            StatusBadge(
              label = "Default",
              containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
              contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          }
        }
        Text(
          text = level.subtitle,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (!warningText.isNullOrBlank()) {
          Text(
            text = warningText,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.error,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.padding(top = 2.dp),
          )
        } else if (!hintText.isNullOrBlank()) {
          Text(
            text = hintText,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(top = 2.dp),
          )
        }
      }
    }
  }
}

@Composable
private fun ReadinessChecklistBlock(
  snapshot: DeviceAccessSnapshot,
  actions: DeviceAccessActions,
  restrictedGuideExpanded: Boolean,
  onToggleRestrictedGuide: () -> Unit,
) {
  Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
    // SAF Folders
    SafFoldersSection(
      folders = snapshot.safFolders,
      onPickSafFolder = actions.onPickSafFolder,
      onRemoveSafFolder = actions.onRemoveSafFolder,
    )

    // Optional All-Files (/sdcard)
    Surface(
      shape = RoundedCornerShape(12.dp),
      color = MaterialTheme.colorScheme.surfaceContainer,
      modifier = Modifier.fillMaxWidth(),
    ) {
      Column(
        modifier = Modifier.padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Column(modifier = Modifier.weight(1f)) {
            Text(
              text = "All-Files Access (/sdcard)",
              style = MaterialTheme.typography.bodyMedium,
              fontWeight = FontWeight.Medium,
            )
            Text(
              text =
                when {
                  snapshot.allFilesToggleEnabled && snapshot.allFilesPermissionGranted ->
                    "Enabled & granted — /sdcard accessible"
                  snapshot.allFilesToggleEnabled ->
                    "Toggled on — grant Manage All Files permission in Settings"
                  snapshot.allFilesPermissionGranted ->
                    "Permission granted (currently toggled off)"
                  else ->
                    "Optional: expose /storage/emulated/0 in addition to SAF folders"
                },
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          }
          Switch(
            checked = snapshot.allFilesToggleEnabled,
            onCheckedChange = actions.onSetAllFilesToggle,
          )
        }
        if (snapshot.allFilesToggleEnabled && !snapshot.allFilesPermissionGranted) {
          OutlinedButton(onClick = actions.onOpenManageAllFilesSettings) {
            Text("Grant Manage All Files")
          }
        }
      }
    }

    // Optional Diagnostics Permissions
    PermissionChecklistRow(
      title = "Usage Access (optional diagnostics)",
      statusText = if (snapshot.usageStatsGranted) "Granted" else "Not granted",
      granted = snapshot.usageStatsGranted,
      actionLabel = if (snapshot.usageStatsGranted) null else "Grant",
      onAction = actions.onOpenUsageAccessSettings,
    )

    PermissionChecklistRow(
      title = "Notification Summaries (optional diagnostics)",
      statusText = if (snapshot.notificationListenerEnabled) "Enabled" else "Disabled",
      granted = snapshot.notificationListenerEnabled,
      actionLabel = if (snapshot.notificationListenerEnabled) null else "Enable",
      onAction = actions.onOpenNotificationListenerSettings,
    )

    // Shizuku (Level 3+)
    ShizukuReadinessCard(
      status = snapshot.shizukuStatus,
      needsReconnect = snapshot.shizukuNeedsReconnect,
      onGrantPermission = actions.onRequestShizukuPermission,
      onReconnect = actions.onReconnectShizuku,
    )

    // Accessibility & Root (Level 4)
    AccessibilityAndRootCard(
      rootStatus = snapshot.rootStatus,
      accessibilityEnabled = snapshot.accessibilityEnabled,
      restrictedGuideExpanded = restrictedGuideExpanded,
      onToggleRestrictedGuide = onToggleRestrictedGuide,
      onOpenAccessibilitySettings = actions.onOpenAccessibilitySettings,
      onOpenAppDetailsSettings = actions.onOpenAppDetailsSettings,
    )
  }
}

@Composable
private fun SafFoldersSection(
  folders: List<SafFolderGrant>,
  onPickSafFolder: () -> Unit,
  onRemoveSafFolder: (String) -> Unit,
) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.surfaceContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Column(
      modifier = Modifier.padding(12.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Text(
          text = "SAF Folders",
          style = MaterialTheme.typography.bodyMedium,
          fontWeight = FontWeight.Medium,
        )
        TextButton(onClick = onPickSafFolder) {
          Icon(
            imageVector = Icons.Outlined.Add,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
          )
          Spacer(Modifier.width(4.dp))
          Text("Add Folder")
        }
      }

      if (folders.isEmpty()) {
        Text(
          text = "No folders granted yet. Add a folder to expose it under /<slug>.",
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      } else {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
          folders.forEach { folder ->
            Row(
              modifier = Modifier.fillMaxWidth(),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Column(modifier = Modifier.weight(1f)) {
                Text(
                  text = folder.displayName,
                  style = MaterialTheme.typography.bodySmall,
                  fontWeight = FontWeight.Medium,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis,
                )
                Text(
                  text = "/${folder.slug}",
                  style = MaterialTheme.typography.labelSmall,
                  color = MaterialTheme.colorScheme.onSurfaceVariant,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis,
                )
              }
              IconButton(
                onClick = { onRemoveSafFolder(folder.uriString) },
                modifier = Modifier.size(32.dp),
              ) {
                Icon(
                  imageVector = Icons.Outlined.Close,
                  contentDescription = "Remove ${folder.displayName}",
                  modifier = Modifier.size(16.dp),
                )
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun PermissionChecklistRow(
  title: String,
  statusText: String,
  granted: Boolean,
  actionLabel: String?,
  onAction: () -> Unit,
) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.surfaceContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Row(
      modifier = Modifier.padding(12.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Icon(
        imageVector = if (granted) Icons.Outlined.CheckCircle else Icons.Outlined.Security,
        contentDescription = null,
        tint =
          if (granted) MaterialTheme.colorScheme.tertiary
          else MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.size(18.dp),
      )
      Column(modifier = Modifier.weight(1f)) {
        Text(
          text = title,
          style = MaterialTheme.typography.bodyMedium,
          fontWeight = FontWeight.Medium,
        )
        Text(
          text = statusText,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
      if (actionLabel != null) {
        OutlinedButton(onClick = onAction) {
          Text(actionLabel)
        }
      }
    }
  }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ShizukuReadinessCard(
  status: ShizukuStatus,
  needsReconnect: Boolean,
  onGrantPermission: () -> Unit,
  onReconnect: () -> Unit,
) {
  val statusLabel =
    when {
      status.isReady -> "Ready (UID 2000)"
      !status.installed -> "Not installed"
      !status.binderAlive && needsReconnect -> "Disconnected — downgraded to Level 2"
      !status.binderAlive -> "Not running"
      !status.permissionGranted -> "Permission needed"
      !status.serviceBound && needsReconnect -> "Disconnected — downgraded to Level 2"
      else -> "Service not bound"
    }

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.surfaceContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Column(
      modifier = Modifier.padding(12.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Icon(
          imageVector =
            when {
              status.isReady -> Icons.Outlined.CheckCircle
              needsReconnect -> Icons.Outlined.WarningAmber
              else -> Icons.Outlined.Security
            },
          contentDescription = null,
          tint =
            when {
              status.isReady -> MaterialTheme.colorScheme.tertiary
              needsReconnect -> MaterialTheme.colorScheme.error
              else -> MaterialTheme.colorScheme.onSurfaceVariant
            },
          modifier = Modifier.size(18.dp),
        )
        Column(modifier = Modifier.weight(1f)) {
          Text(
            text = "Shizuku (Level 3+)",
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
          )
          Text(
            text = statusLabel,
            style = MaterialTheme.typography.bodySmall,
            color =
              if (needsReconnect && !status.isReady) MaterialTheme.colorScheme.error
              else MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
      }

      if (!status.isReady) {
        FlowRow(
          horizontalArrangement = Arrangement.spacedBy(8.dp),
          verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          if (status.binderAlive && !status.permissionGranted) {
            Button(onClick = onGrantPermission) {
              Text("Grant Shizuku")
            }
          }
          if (status.installed || needsReconnect) {
            OutlinedButton(onClick = onReconnect) {
              Icon(
                imageVector = Icons.Outlined.Refresh,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
              )
              Spacer(Modifier.width(6.dp))
              Text("Reconnect Shizuku")
            }
          }
        }
      }
    }
  }
}

@Composable
private fun AccessibilityAndRootCard(
  rootStatus: RootStatus,
  accessibilityEnabled: Boolean,
  restrictedGuideExpanded: Boolean,
  onToggleRestrictedGuide: () -> Unit,
  onOpenAccessibilitySettings: () -> Unit,
  onOpenAppDetailsSettings: () -> Unit,
) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.surfaceContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Column(
      modifier = Modifier.padding(12.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Text(
        text = "Accessibility & Root (Level 4)",
        style = MaterialTheme.typography.bodyMedium,
        fontWeight = FontWeight.Medium,
      )

      // Root status
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Icon(
          imageVector =
            if (rootStatus.detected) Icons.Outlined.CheckCircle else Icons.Outlined.WarningAmber,
          contentDescription = null,
          tint =
            if (rootStatus.detected) MaterialTheme.colorScheme.tertiary
            else MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.size(16.dp),
        )
        Column(modifier = Modifier.weight(1f)) {
          Text(
            text =
              if (rootStatus.detected) {
                "Root detected${rootStatus.suPath?.let { " ($it)" } ?: ""}"
              } else {
                "Root not detected"
              },
            style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.Medium,
          )
          Text(
            text = rootStatus.detail,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
      }

      // Accessibility status
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Icon(
          imageVector =
            if (accessibilityEnabled) Icons.Outlined.CheckCircle else Icons.Outlined.Security,
          contentDescription = null,
          tint =
            if (accessibilityEnabled) MaterialTheme.colorScheme.tertiary
            else MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.size(16.dp),
        )
        Column(modifier = Modifier.weight(1f)) {
          Text(
            text = "Accessibility Service",
            style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.Medium,
          )
          Text(
            text = if (accessibilityEnabled) "Enabled" else "Disabled",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
        OutlinedButton(onClick = onOpenAccessibilitySettings) {
          Text("Open Accessibility Settings")
        }
      }

      // Expandable "Allow restricted settings" guide
      Surface(
        shape = RoundedCornerShape(8.dp),
        color = MaterialTheme.colorScheme.surface,
        modifier = Modifier.fillMaxWidth(),
      ) {
        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Row(
            modifier =
              Modifier
                .fillMaxWidth()
                .clickable(onClick = onToggleRestrictedGuide),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
          ) {
            Text(
              text = "Allow restricted settings guide",
              style = MaterialTheme.typography.labelMedium,
              color = MaterialTheme.colorScheme.primary,
              modifier = Modifier.weight(1f),
            )
            Icon(
              imageVector =
                if (restrictedGuideExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
              contentDescription =
                if (restrictedGuideExpanded) "Hide guide" else "Show guide",
              tint = MaterialTheme.colorScheme.primary,
              modifier = Modifier.size(18.dp),
            )
          }

          AnimatedVisibility(visible = restrictedGuideExpanded) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
              Text(
                text =
                  "On Android 13–16 sideloaded APKs, Android blocks Accessibility until " +
                    "restricted settings are allowed:\n" +
                    "1. Open App Info below.\n" +
                    "2. Tap Settings → Apps → BokyBot → ⋮ (top right) → Allow restricted settings.\n" +
                    "3. Return here and enable BokyBot in Accessibility Settings.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
              OutlinedButton(onClick = onOpenAppDetailsSettings) {
                Text("Open App Info")
              }
            }
          }
        }
      }
    }
  }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ActiveToolsBlock(activeTools: List<String>) {
  Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(
      text = "Active Tools",
      style = MaterialTheme.typography.labelLarge,
      color = MaterialTheme.colorScheme.primary,
    )
    val summaryTools = remember(activeTools) { summarizeActiveTools(activeTools) }
    if (summaryTools.isEmpty()) {
      Text(
        text = "None exposed (Level 1 or node stopped)",
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    } else {
      FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        summaryTools.forEach { toolLabel ->
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = MaterialTheme.colorScheme.surfaceContainerHigh,
          ) {
            Text(
              text = toolLabel,
              style = MaterialTheme.typography.labelSmall,
              color = MaterialTheme.colorScheme.onSurface,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            )
          }
        }
      }
    }
  }
}

@Composable
private fun AuditLogBlock(
  entries: List<ToolAuditEntry>,
  showAll: Boolean,
  onToggleShowAll: () -> Unit,
  onClear: () -> Unit,
) {
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Text(
        text = "Local Tool Audit Log",
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.primary,
      )
      TextButton(
        onClick = onClear,
        enabled = entries.isNotEmpty(),
      ) {
        Text("Clear")
      }
    }

    if (entries.isEmpty()) {
      Text(
        text = "No device tool calls recorded yet.",
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    } else {
      val visible = if (showAll) entries else entries.take(5)
      Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        visible.forEach { entry ->
          AuditLogRow(entry = entry)
        }
      }
      if (entries.size > 5) {
        TextButton(onClick = onToggleShowAll) {
          Text(if (showAll) "Show recent 5" else "Show all (${entries.size})")
        }
      }
    }
  }
}

@Composable
private fun AuditLogRow(entry: ToolAuditEntry) {
  val isOk = entry.status.equals("ok", ignoreCase = true) || entry.status.equals("success", ignoreCase = true)
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = MaterialTheme.colorScheme.surfaceContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Column(
      modifier = Modifier.padding(10.dp),
      verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
          modifier = Modifier.weight(1f),
        ) {
          Text(
            text = formatAuditTime(entry.timestampMs),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
          Text(
            text = entry.tool,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          StatusBadge(
            label = entry.status,
            containerColor =
              if (isOk) MaterialTheme.colorScheme.tertiaryContainer
              else MaterialTheme.colorScheme.errorContainer,
            contentColor =
              if (isOk) MaterialTheme.colorScheme.onTertiaryContainer
              else MaterialTheme.colorScheme.onErrorContainer,
          )
          Text(
            text = "${entry.durationMs}ms",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
      }
      if (entry.summary.isNotBlank()) {
        Text(
          text = entry.summary,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
  }
}

@Composable
private fun StatusBadge(
  label: String,
  containerColor: Color,
  contentColor: Color,
) {
  Surface(
    shape = RoundedCornerShape(6.dp),
    color = containerColor,
  ) {
    Text(
      text = label,
      style = MaterialTheme.typography.labelSmall,
      fontWeight = FontWeight.Medium,
      color = contentColor,
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
    )
  }
}

private data class ConnectionBadgeStyle(
  val label: String,
  val containerColor: Color,
  val contentColor: Color,
)

@Composable
private fun connectionBadgeStyle(status: NodeConnectionStatus): ConnectionBadgeStyle =
  when (status) {
    NodeConnectionStatus.Connected ->
      ConnectionBadgeStyle(
        label = "Connected",
        containerColor = MaterialTheme.colorScheme.tertiaryContainer,
        contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
      )
    NodeConnectionStatus.Connecting ->
      ConnectionBadgeStyle(
        label = "Connecting…",
        containerColor = MaterialTheme.colorScheme.secondaryContainer,
        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
      )
    NodeConnectionStatus.Pairing ->
      ConnectionBadgeStyle(
        label = "Pairing…",
        containerColor = MaterialTheme.colorScheme.secondaryContainer,
        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
      )
    is NodeConnectionStatus.PairingNeedsReauth ->
      ConnectionBadgeStyle(
        label = "Re-auth needed",
        containerColor = MaterialTheme.colorScheme.errorContainer,
        contentColor = MaterialTheme.colorScheme.onErrorContainer,
      )
    is NodeConnectionStatus.Reconnecting ->
      ConnectionBadgeStyle(
        label = "Reconnecting (${status.attempt})…",
        containerColor = MaterialTheme.colorScheme.secondaryContainer,
        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
      )
    NodeConnectionStatus.Unpaired ->
      ConnectionBadgeStyle(
        label = "Unpaired",
        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    NodeConnectionStatus.Stopped ->
      ConnectionBadgeStyle(
        label = "Stopped",
        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    is NodeConnectionStatus.Error ->
      ConnectionBadgeStyle(
        label = "Error",
        containerColor = MaterialTheme.colorScheme.errorContainer,
        contentColor = MaterialTheme.colorScheme.onErrorContainer,
      )
  }

private fun shortLevelName(level: DeviceAccessLevel): String =
  when (level) {
    DeviceAccessLevel.LEVEL_1_NONE -> "No access"
    DeviceAccessLevel.LEVEL_2_BASIC -> "Basic"
    DeviceAccessLevel.LEVEL_3_SHIZUKU -> "Shizuku"
    DeviceAccessLevel.LEVEL_4_FULL_ROOT -> "Full Control + Root"
  }

private fun summarizeActiveTools(tools: List<String>): List<String> {
  if (tools.isEmpty()) return emptyList()
  val filesTools = tools.filter { it.startsWith("files_") }
  val guiTools = tools.filter { it.startsWith("gui_") }
  val out = ArrayList<String>(tools.size)
  var addedFiles = false
  var addedGui = false
  for (tool in tools) {
    when {
      tool.startsWith("files_") -> {
        if (filesTools.size > 1) {
          if (!addedFiles) {
            out.add("files_*")
            addedFiles = true
          }
        } else {
          out.add(tool)
        }
      }
      tool.startsWith("gui_") -> {
        if (guiTools.size > 1) {
          if (!addedGui) {
            out.add("gui_*")
            addedGui = true
          }
        } else {
          out.add(tool)
        }
      }
      else -> out.add(tool)
    }
  }
  return out
}

private fun formatAuditTime(timestampMs: Long): String {
  if (timestampMs <= 0L) return "--:--:--"
  return SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(timestampMs))
}
