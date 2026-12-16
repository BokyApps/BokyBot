package dev.bokybot.app.ui.wiki

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.bokybot.app.ui.markdown.MarkdownText

@Composable
fun WikiEditorPane(
  draft: WikiDraft,
  initial: WikiDraft,
  availableFolders: List<String>,
  knownSlugs: Set<String>,
  isLive: Boolean,
  busy: Boolean,
  error: String?,
  onDraftChange: (WikiDraft) -> Unit,
  onSave: () -> Unit,
  onDelete: ((slug: String, revision: String) -> Unit)?,
  onCancel: () -> Unit,
  onOpenExternalUrl: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  var previewMode by remember { mutableStateOf(false) }
  var folderMenuExpanded by remember { mutableStateOf(false) }
  var showDiscardConfirm by remember { mutableStateOf(false) }
  var pendingDelete by remember { mutableStateOf<Pair<String, String>?>(null) }

  LaunchedEffect(draft.slug, draft.base) {
    pendingDelete = null
  }

  val isDirty = draft.isDirty(initial)
  val validationError = draft.validationError()

  fun requestClose() {
    if (busy) return
    if (isDirty) {
      showDiscardConfirm = true
    } else {
      onCancel()
    }
  }

  BackHandler(onBack = { requestClose() })

  Column(modifier = modifier.fillMaxSize().imePadding()) {
    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .padding(horizontal = 8.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      IconButton(onClick = { requestClose() }, enabled = !busy) {
        Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back")
      }
      Text(
        text = if (draft.isNew) "New page" else "Edit page",
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.weight(1f),
      )
      Button(
        onClick = onSave,
        enabled = isLive && !busy && validationError == null,
      ) {
        Text(if (busy) "Saving…" else "Save")
      }
    }

    if (busy) {
      LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
    }

    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      FilterChip(
        selected = !previewMode,
        onClick = { previewMode = false },
        label = { Text("Write") },
        leadingIcon = {
          Icon(Icons.Outlined.Edit, contentDescription = null, modifier = Modifier.size(16.dp))
        },
      )
      FilterChip(
        selected = previewMode,
        onClick = { previewMode = true },
        label = { Text("Preview") },
        leadingIcon = {
          Icon(Icons.Outlined.Visibility, contentDescription = null, modifier = Modifier.size(16.dp))
        },
      )
    }

    if (error != null) {
      Surface(
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.errorContainer,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
      ) {
        Text(
          text = error,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onErrorContainer,
          modifier = Modifier.padding(12.dp),
        )
      }
    }

    Column(
      modifier =
        Modifier
          .fillMaxSize()
          .verticalScroll(rememberScrollState())
          .padding(horizontal = 16.dp, vertical = 10.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      if (previewMode) {
        val trimmedFolder = draft.folder.trim()
        if (trimmedFolder.isNotEmpty()) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = MaterialTheme.colorScheme.surfaceContainerHigh,
          ) {
            Row(
              modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
              Icon(
                imageVector = Icons.Outlined.Folder,
                contentDescription = null,
                modifier = Modifier.size(15.dp),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
              )
              Text(
                text = trimmedFolder,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
            }
          }
        }
        Text(
          text = draft.title.trim().ifEmpty { "Untitled page" },
          style = MaterialTheme.typography.headlineSmall,
          fontWeight = FontWeight.SemiBold,
        )
        if (draft.summary.isNotBlank()) {
          Text(
            text = draft.summary.trim(),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        if (draft.body.isBlank()) {
          Text(
            text = "Nothing to preview yet.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        } else {
          val previewKnown =
            remember(knownSlugs, draft.slug, draft.title) {
              val currentSlug = draft.resolvedSlug()
              if (currentSlug.isNotEmpty()) knownSlugs + currentSlug else knownSlugs
            }
          MarkdownText(
            markdown = draft.body,
            onOpenExternalUrl = onOpenExternalUrl,
            knownWikiSlugs = previewKnown,
            onOpenWikiPage = {},
            onCreateWikiPage = { _, _ -> },
            modifier = Modifier.fillMaxWidth(),
          )
        }
      } else {
        OutlinedTextField(
          value = draft.title,
          onValueChange = { onDraftChange(draft.withTitle(it)) },
          label = { Text("Title") },
          singleLine = true,
          enabled = !busy,
          supportingText = { Text("${draft.title.length} / $WIKI_MAX_TITLE_LENGTH") },
          modifier = Modifier.fillMaxWidth(),
        )

        if (draft.isNew) {
          val resolved = draft.resolvedSlug()
          val slugInvalid = resolved.isNotEmpty() && !isValidWikiSlug(resolved)
          OutlinedTextField(
            value = draft.slug,
            onValueChange = { onDraftChange(draft.withManualSlug(it)) },
            label = { Text("Page link name") },
            placeholder = { Text(wikiSlugOf(draft.title).ifEmpty { "my-page-name" }) },
            singleLine = true,
            enabled = !busy,
            isError = slugInvalid,
            supportingText = {
              Text(
                if (slugInvalid) {
                  "Use lowercase letters, numbers, and hyphens, up to 80 characters."
                } else if (resolved.isNotEmpty()) {
                  "Link with [[$resolved]]"
                } else {
                  "Auto-filled from title."
                },
              )
            },
            modifier = Modifier.fillMaxWidth(),
          )
        }

        val folderErr = wikiFolderError(draft.folder.trim())
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
          if (availableFolders.isNotEmpty()) {
            Box {
              OutlinedButton(
                onClick = { folderMenuExpanded = true },
                enabled = !busy,
              ) {
                Icon(Icons.Outlined.Folder, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(draft.folder.trim().ifEmpty { "Top level" })
                Spacer(Modifier.width(4.dp))
                Icon(Icons.Outlined.KeyboardArrowDown, contentDescription = null, modifier = Modifier.size(18.dp))
              }
              DropdownMenu(
                expanded = folderMenuExpanded,
                onDismissRequest = { folderMenuExpanded = false },
              ) {
                DropdownMenuItem(
                  text = { Text("Top level") },
                  onClick = {
                    folderMenuExpanded = false
                    onDraftChange(draft.copy(folder = ""))
                  },
                )
                availableFolders.forEach { folder ->
                  DropdownMenuItem(
                    text = { Text(folder) },
                    onClick = {
                      folderMenuExpanded = false
                      onDraftChange(draft.copy(folder = folder))
                    },
                  )
                }
              }
            }
          }

          OutlinedTextField(
            value = draft.folder,
            onValueChange = { onDraftChange(draft.copy(folder = it)) },
            label = { Text("Folder (optional)") },
            placeholder = { Text("e.g. Projects/BokyApps") },
            singleLine = true,
            enabled = !busy,
            isError = folderErr != null,
            supportingText = {
              Text(folderErr ?: "Leave blank for top level. Use / for subfolders.")
            },
            modifier = Modifier.fillMaxWidth(),
          )
        }

        OutlinedTextField(
          value = draft.summary,
          onValueChange = { onDraftChange(draft.copy(summary = it.take(WIKI_MAX_SUMMARY_LENGTH))) },
          label = { Text("Summary") },
          singleLine = true,
          enabled = !busy,
          supportingText = { Text("${draft.summary.length} / $WIKI_MAX_SUMMARY_LENGTH") },
          modifier = Modifier.fillMaxWidth(),
        )

        OutlinedTextField(
          value = draft.body,
          onValueChange = { onDraftChange(draft.copy(body = it)) },
          label = { Text("Body (Markdown)") },
          placeholder = { Text("Write notes in Markdown. Link pages with [[page-name]].") },
          minLines = 10,
          enabled = !busy,
          isError = draft.body.length > WIKI_MAX_BODY_LENGTH,
          supportingText = { Text("${draft.body.length} / $WIKI_MAX_BODY_LENGTH") },
          modifier = Modifier.fillMaxWidth(),
        )

        val existingBase = draft.base
        if (onDelete != null && !draft.isNew && existingBase != null) {
          HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
          TextButton(
            onClick = { pendingDelete = draft.slug to existingBase },
            enabled = isLive && !busy,
          ) {
            Icon(
              imageVector = Icons.Outlined.DeleteOutline,
              contentDescription = null,
              tint = MaterialTheme.colorScheme.error,
              modifier = Modifier.size(18.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text("Delete page", color = MaterialTheme.colorScheme.error)
          }
        }
      }

      Spacer(Modifier.height(16.dp))
    }
  }

  if (showDiscardConfirm) {
    AlertDialog(
      onDismissRequest = { showDiscardConfirm = false },
      title = { Text("Discard unsaved changes?") },
      text = { Text("Your edits to this page have not been saved.") },
      confirmButton = {
        Button(
          colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
          onClick = {
            showDiscardConfirm = false
            onCancel()
          },
        ) {
          Text("Discard")
        }
      },
      dismissButton = {
        TextButton(onClick = { showDiscardConfirm = false }) {
          Text("Keep editing")
        }
      },
    )
  }

  pendingDelete?.let { (targetSlug, targetRevision) ->
    if (onDelete != null) {
      AlertDialog(
        onDismissRequest = { pendingDelete = null },
        title = { Text("Delete page?") },
        text = {
          Text("Permanently delete \"${draft.title.ifBlank { targetSlug }}\"? This cannot be undone.")
        },
        confirmButton = {
          Button(
            enabled = isLive && !busy,
            colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
            onClick = {
              pendingDelete = null
              onDelete(targetSlug, targetRevision)
            },
          ) {
            Text("Delete")
          }
        },
        dismissButton = {
          TextButton(onClick = { pendingDelete = null }) {
            Text("Cancel")
          }
        },
      )
    }
  }
}
