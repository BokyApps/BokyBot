package dev.bokybot.app.ui.wiki

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.MenuBook
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.bokybot.app.protocol.WikiPageMetaView
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.ui.components.ConnectionBanner

@Composable
fun WikiScreen(
  controller: WikiController,
  connectionState: ConnectionState,
  onOpenExternalUrl: (String) -> Unit,
  onSignIn: () -> Unit,
  onRetryConnection: () -> Unit,
  onTrustNewKey: (String?) -> Unit,
  modifier: Modifier = Modifier,
) {
  val state by controller.state.collectAsStateWithLifecycle()

  val loadedPages = state.pages.orEmpty()
  val tree =
    remember(loadedPages, state.extraFolders, state.query) {
      buildWikiTree(loadedPages, state.extraFolders, state.query)
    }
  val rows =
    remember(tree, state.openFolders, state.query) {
      flattenWikiTree(tree, state.openFolders, state.query)
    }
  val availableFolders =
    remember(loadedPages, state.extraFolders) {
      wikiAllFolders(loadedPages, state.extraFolders)
    }
  val knownSlugs =
    remember(loadedPages, state.pane) {
      buildSet {
        loadedPages.forEach { add(it.slug) }
        when (val current = state.pane) {
          is WikiPane.Read -> current.page?.slug?.let { add(it) }
          is WikiPane.Edit -> current.draft.resolvedSlug().takeIf { it.isNotEmpty() }?.let { add(it) }
          WikiPane.Browse -> Unit
        }
      }
    }

  Column(modifier = modifier.fillMaxSize()) {
    ConnectionBanner(
      state = connectionState,
      onSignIn = onSignIn,
      onRetry = onRetryConnection,
      onTrustNewKey = onTrustNewKey,
    )

    when (val currentPane = state.pane) {
      WikiPane.Browse -> {
        WikiBrowsePane(
          pages = state.pages,
          rows = rows,
          query = state.query,
          isLive = state.isLive,
          loading = state.listLoading,
          error = state.listError,
          pendingCount = state.pendingCount,
          onQueryChange = { controller.updateQuery(it) },
          onRefresh = { controller.refreshAll() },
          onNewPage = { folder -> controller.openNewPageEditor(folder = folder) },
          onNewFolder = { controller.openNewFolderDialog("") },
          onOpenPending = { controller.openPendingSheet() },
          onToggleFolder = { path -> controller.toggleFolder(path) },
          onRenameFolder = { node -> controller.openRenameFolderDialog(node) },
          onOpenPage = { slug -> controller.openWikiPage(slug) },
        )
      }

      is WikiPane.Read -> {
        val backlinks =
          remember(loadedPages, currentPane.slug) {
            wikiBacklinksOf(loadedPages, currentPane.slug)
          }
        WikiReaderPane(
          slug = currentPane.slug,
          page = currentPane.page,
          revision = currentPane.revision,
          isLive = state.isLive,
          loading = currentPane.loading,
          error = currentPane.error,
          busy = state.mutationBusy,
          knownSlugs = knownSlugs,
          backlinks = backlinks,
          onBack = { controller.navigateBackFromReader() },
          onRetry = { controller.readPageIntoPane(currentPane.slug) },
          onRefresh = { controller.readPageIntoPane(currentPane.slug, keepExistingOnReload = true) },
          onEdit = { page, revision -> controller.openExistingPageEditor(page, revision) },
          onDelete = { slug, revision -> controller.deletePage(slug, revision) },
          onOpenWikiPage = { slug -> controller.openWikiPage(slug) },
          onCreateWikiPage = { targetSlug, label ->
            controller.openNewPageEditor(
              slug = targetSlug,
              title = label,
              folder = currentPane.page?.let { if (it.platform == true) "" else wikiFolderOf(it) }.orEmpty(),
              fromPage = currentPane.page,
              fromRevision = currentPane.revision,
            )
          },
          onOpenExternalUrl = onOpenExternalUrl,
        )
      }

      is WikiPane.Edit -> {
        WikiEditorPane(
          draft = currentPane.draft,
          initial = currentPane.initial,
          availableFolders = availableFolders,
          knownSlugs = knownSlugs,
          isLive = state.isLive,
          busy = state.mutationBusy,
          error = currentPane.error,
          onDraftChange = { updated -> controller.updateDraft(updated) },
          onSave = { controller.saveActiveDraft() },
          onDelete =
            if (!currentPane.draft.isNew && currentPane.draft.base != null) {
              { slug, revision -> controller.deletePage(slug, revision) }
            } else {
              null
            },
          onCancel = { controller.cancelEdit() },
          onOpenExternalUrl = onOpenExternalUrl,
        )
      }
    }
  }

  if (state.showPendingSheet) {
    WikiPendingSheet(
      writes = state.pendingWrites,
      fullTexts = state.pendingFullTexts,
      loadingTextIds = state.pendingLoadingTextIds,
      isLive = state.isLive,
      busyId = state.pendingBusyId,
      error = state.pendingError,
      onReadFullText = { write -> controller.readPendingFullText(write) },
      onApprove = { write -> controller.decidePendingWrite(write, approve = true) },
      onDiscard = { write -> controller.decidePendingWrite(write, approve = false) },
      onDismiss = { controller.dismissPendingSheet() },
    )
  }

  state.newFolderInitialPrefix?.let { prefix ->
    NewWikiFolderDialog(
      initialValue = prefix,
      isLive = state.isLive,
      onDismiss = { controller.dismissNewFolderDialog() },
      onCreate = { path -> controller.addLocalFolder(path) },
    )
  }

  state.renameFolderTarget?.let { target ->
    RenameWikiFolderDialog(
      node = target,
      isLive = state.isLive,
      busy = state.mutationBusy,
      onDismiss = { controller.dismissRenameFolderDialog() },
      onRename = { newPath -> controller.renameFolder(target.path, newPath) },
    )
  }
}

@Composable
private fun WikiBrowsePane(
  pages: List<WikiPageMetaView>?,
  rows: List<WikiTreeRow>,
  query: String,
  isLive: Boolean,
  loading: Boolean,
  error: String?,
  pendingCount: Int,
  onQueryChange: (String) -> Unit,
  onRefresh: () -> Unit,
  onNewPage: (folder: String) -> Unit,
  onNewFolder: () -> Unit,
  onOpenPending: () -> Unit,
  onToggleFolder: (path: String) -> Unit,
  onRenameFolder: (WikiFolderNode) -> Unit,
  onOpenPage: (slug: String) -> Unit,
) {
  Column(modifier = Modifier.fillMaxSize()) {
    Column(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      OutlinedTextField(
        value = query,
        onValueChange = onQueryChange,
        placeholder = { Text("Search wiki pages, folders…") },
        leadingIcon = { Icon(Icons.Outlined.Search, contentDescription = null) },
        trailingIcon =
          if (query.isNotEmpty()) {
            {
              IconButton(onClick = { onQueryChange("") }) {
                Icon(Icons.Outlined.Close, contentDescription = "Clear search")
              }
            }
          } else {
            null
          },
        singleLine = true,
        shape = RoundedCornerShape(14.dp),
        modifier = Modifier.fillMaxWidth(),
      )

      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Button(
          onClick = { onNewPage("") },
          enabled = isLive,
        ) {
          Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(18.dp))
          Spacer(Modifier.width(6.dp))
          Text("New page")
        }
        OutlinedButton(
          onClick = onNewFolder,
          enabled = isLive,
        ) {
          Icon(Icons.Outlined.CreateNewFolder, contentDescription = null, modifier = Modifier.size(18.dp))
          Spacer(Modifier.width(6.dp))
          Text("New folder")
        }
        Spacer(Modifier.weight(1f))
        IconButton(
          onClick = onRefresh,
          enabled = isLive && !loading,
        ) {
          Icon(Icons.Outlined.Refresh, contentDescription = "Refresh wiki")
        }
      }

      if (pendingCount > 0) {
        Surface(
          shape = RoundedCornerShape(14.dp),
          color = MaterialTheme.colorScheme.tertiaryContainer,
          border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f)),
          modifier = Modifier.fillMaxWidth(),
        ) {
          Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
          ) {
            Icon(
              imageVector = Icons.Outlined.WarningAmber,
              contentDescription = null,
              tint = MaterialTheme.colorScheme.onTertiaryContainer,
              modifier = Modifier.size(20.dp),
            )
            Text(
              text =
                if (pendingCount == 1) "1 pending wiki change"
                else "$pendingCount pending wiki changes",
              style = MaterialTheme.typography.titleSmall,
              color = MaterialTheme.colorScheme.onTertiaryContainer,
              modifier = Modifier.weight(1f),
            )
            FilledTonalButton(onClick = onOpenPending) {
              Text("Review")
            }
          }
        }
      }
    }

    if (loading) {
      LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
    }

    when {
      !isLive && pages == null -> {
        WikiCenteredState(
          icon = Icons.Outlined.MenuBook,
          title = "Connect to browse your wiki",
          body = "Sign in or reconnect to your Hub to read and edit wiki pages.",
        )
      }

      loading && pages == null -> {
        Box(
          modifier = Modifier.fillMaxSize().padding(24.dp),
          contentAlignment = Alignment.Center,
        ) {
          Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
          ) {
            CircularProgressIndicator()
            Text(
              text = "Loading wiki…",
              style = MaterialTheme.typography.bodyMedium,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          }
        }
      }

      error != null && pages == null -> {
        WikiCenteredState(
          icon = Icons.Outlined.ErrorOutline,
          title = "Couldn't load wiki",
          body = error,
          actionLabel = "Retry",
          onAction = onRefresh,
        )
      }

      rows.isEmpty() && query.isNotBlank() -> {
        WikiCenteredState(
          icon = Icons.Outlined.Search,
          title = "No pages match your search",
          body = "Try another title, summary, or folder name.",
          actionLabel = "Clear search",
          onAction = { onQueryChange("") },
        )
      }

      rows.isEmpty() -> {
        WikiCenteredState(
          icon = Icons.Outlined.MenuBook,
          title = "Your wiki is empty",
          body = "Create notes, project docs, and guides linked with [[wikilinks]].",
          actionLabel = if (isLive) "New page" else null,
          onAction = { onNewPage("") },
        )
      }

      else -> {
        if (error != null) {
          Surface(
            color = MaterialTheme.colorScheme.errorContainer,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
            shape = RoundedCornerShape(10.dp),
          ) {
            Row(
              modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(
                text = error,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onErrorContainer,
                modifier = Modifier.weight(1f),
              )
              TextButton(onClick = onRefresh, enabled = isLive) {
                Text("Retry")
              }
            }
          }
        }

        LazyColumn(
          modifier = Modifier.fillMaxSize(),
          contentPadding = PaddingValues(bottom = 24.dp),
        ) {
          items(
            items = rows,
            key = { row ->
              when (row) {
                is WikiTreeRow.FolderRow -> "folder:${row.node.path}"
                is WikiTreeRow.PageRow -> "page:${row.page.slug}"
              }
            },
          ) { row ->
            when (row) {
              is WikiTreeRow.FolderRow -> {
                WikiFolderTreeRow(
                  row = row,
                  isLive = isLive,
                  onToggle = { onToggleFolder(row.node.path) },
                  onNewPageInFolder = { onNewPage(row.node.path) },
                  onRenameFolder = { onRenameFolder(row.node) },
                )
              }

              is WikiTreeRow.PageRow -> {
                WikiPageTreeRow(
                  row = row,
                  onOpen = { onOpenPage(row.page.slug) },
                )
                HorizontalDivider(
                  color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f),
                  modifier = Modifier.padding(start = (16 + row.depth.coerceAtMost(4) * 16 + 32).dp),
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
private fun WikiFolderTreeRow(
  row: WikiTreeRow.FolderRow,
  isLive: Boolean,
  onToggle: () -> Unit,
  onNewPageInFolder: () -> Unit,
  onRenameFolder: () -> Unit,
) {
  var menuExpanded by remember { mutableStateOf(false) }
  val indentDp = (12 + row.depth.coerceAtMost(4) * 16).dp

  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(onClick = onToggle)
        .padding(start = indentDp, end = 8.dp, top = 10.dp, bottom = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Icon(
      imageVector = if (row.expanded) Icons.Outlined.ExpandMore else Icons.Outlined.ChevronRight,
      contentDescription = if (row.expanded) "Collapse folder" else "Expand folder",
      tint = MaterialTheme.colorScheme.onSurfaceVariant,
      modifier = Modifier.size(20.dp),
    )
    Spacer(Modifier.width(4.dp))
    Icon(
      imageVector = if (row.expanded) Icons.Outlined.FolderOpen else Icons.Outlined.Folder,
      contentDescription = null,
      tint =
        if (row.node.readOnly) MaterialTheme.colorScheme.onSurfaceVariant
        else MaterialTheme.colorScheme.primary,
      modifier = Modifier.size(20.dp),
    )
    Spacer(Modifier.width(10.dp))
    Text(
      text = row.node.name,
      style = MaterialTheme.typography.titleSmall,
      fontWeight = FontWeight.SemiBold,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.weight(1f),
    )
    if (row.node.readOnly) {
      Surface(
        shape = RoundedCornerShape(6.dp),
        color = MaterialTheme.colorScheme.secondaryContainer,
        modifier = Modifier.padding(end = 6.dp),
      ) {
        Text(
          text = "Docs",
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSecondaryContainer,
          modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
      }
    }
    Surface(
      shape = RoundedCornerShape(10.dp),
      color = MaterialTheme.colorScheme.surfaceContainerHigh,
    ) {
      Text(
        text = row.node.count.toString(),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
      )
    }
    if (!row.node.readOnly) {
      Box {
        IconButton(
          onClick = { menuExpanded = true },
          enabled = isLive,
          modifier = Modifier.size(36.dp),
        ) {
          Icon(
            imageVector = Icons.Outlined.MoreVert,
            contentDescription = "Folder actions",
            modifier = Modifier.size(18.dp),
          )
        }
        DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
          DropdownMenuItem(
            text = { Text("New page in folder") },
            leadingIcon = { Icon(Icons.Outlined.Add, contentDescription = null) },
            enabled = isLive,
            onClick = {
              menuExpanded = false
              onNewPageInFolder()
            },
          )
          DropdownMenuItem(
            text = { Text("Rename folder") },
            leadingIcon = { Icon(Icons.Outlined.Edit, contentDescription = null) },
            enabled = isLive,
            onClick = {
              menuExpanded = false
              onRenameFolder()
            },
          )
        }
      }
    } else {
      Spacer(Modifier.width(8.dp))
    }
  }
}

@Composable
private fun WikiPageTreeRow(
  row: WikiTreeRow.PageRow,
  onOpen: () -> Unit,
) {
  val page = row.page
  val indentDp = (16 + row.depth.coerceAtMost(4) * 16).dp

  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(onClick = onOpen)
        .padding(start = indentDp, end = 16.dp, top = 10.dp, bottom = 10.dp),
    verticalAlignment = Alignment.Top,
  ) {
    Icon(
      imageVector = Icons.Outlined.Description,
      contentDescription = null,
      tint = MaterialTheme.colorScheme.onSurfaceVariant,
      modifier = Modifier.padding(top = 2.dp).size(18.dp),
    )
    Spacer(Modifier.width(12.dp))
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        Text(
          text = page.title.ifBlank { page.slug },
          style = MaterialTheme.typography.bodyLarge,
          fontWeight = FontWeight.Medium,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f, fill = false),
        )
        if (page.platform == true) {
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = MaterialTheme.colorScheme.secondaryContainer,
          ) {
            Row(
              modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
              Icon(
                imageVector = Icons.Outlined.Lock,
                contentDescription = null,
                modifier = Modifier.size(11.dp),
                tint = MaterialTheme.colorScheme.onSecondaryContainer,
              )
              Text(
                text = "Read only",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSecondaryContainer,
              )
            }
          }
        }
      }
      if (page.summary.isNotBlank()) {
        Text(
          text = page.summary,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis,
        )
      }
      if (page.updated.isNotBlank()) {
        Text(
          text = page.updated,
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
    }
  }
}

@Composable
private fun WikiCenteredState(
  icon: androidx.compose.ui.graphics.vector.ImageVector,
  title: String,
  body: String,
  actionLabel: String? = null,
  onAction: (() -> Unit)? = null,
) {
  Box(
    modifier = Modifier.fillMaxSize().padding(24.dp),
    contentAlignment = Alignment.Center,
  ) {
    Column(
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Icon(
        imageVector = icon,
        contentDescription = null,
        modifier = Modifier.size(44.dp),
        tint = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      Spacer(Modifier.height(4.dp))
      Text(title, style = MaterialTheme.typography.titleMedium)
      Text(
        text = body,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      if (actionLabel != null && onAction != null) {
        Spacer(Modifier.height(4.dp))
        Button(onClick = onAction) {
          Text(actionLabel)
        }
      }
    }
  }
}

@Composable
private fun NewWikiFolderDialog(
  initialValue: String,
  isLive: Boolean,
  onDismiss: () -> Unit,
  onCreate: (String) -> Unit,
) {
  var path by remember(initialValue) { mutableStateOf(initialValue) }
  val trimmed = path.trim()
  val error = if (trimmed.isEmpty()) null else wikiFolderError(trimmed)

  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("New folder") },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
          value = path,
          onValueChange = { path = it },
          label = { Text("Folder path") },
          placeholder = { Text("e.g. Projects or Projects/BokyApps") },
          singleLine = true,
          isError = error != null,
          supportingText = {
            Text(error ?: "Use / to nest folders up to 4 levels deep.")
          },
          modifier = Modifier.fillMaxWidth(),
        )
      }
    },
    confirmButton = {
      Button(
        onClick = { onCreate(trimmed) },
        enabled = isLive && trimmed.isNotEmpty() && error == null,
      ) {
        Text("Add folder")
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text("Cancel")
      }
    },
  )
}

@Composable
private fun RenameWikiFolderDialog(
  node: WikiFolderNode,
  isLive: Boolean,
  busy: Boolean,
  onDismiss: () -> Unit,
  onRename: (String) -> Unit,
) {
  var targetPath by remember(node.path) { mutableStateOf(node.path) }
  val trimmed = targetPath.trim()
  val error = if (trimmed.isEmpty()) "Enter a folder path." else wikiFolderError(trimmed)

  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Rename folder") },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
          value = targetPath,
          onValueChange = { targetPath = it },
          label = { Text("Folder path") },
          singleLine = true,
          enabled = isLive && !busy,
          isError = error != null,
          supportingText = {
            Text(error ?: "All pages in this folder and its subfolders will move.")
          },
          modifier = Modifier.fillMaxWidth(),
        )
      }
    },
    confirmButton = {
      Button(
        onClick = { onRename(trimmed) },
        enabled = isLive && !busy && trimmed.isNotEmpty() && trimmed != node.path && error == null,
      ) {
        Text(if (busy) "Renaming…" else "Rename")
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss, enabled = !busy) {
        Text("Cancel")
      }
    },
  )
}
