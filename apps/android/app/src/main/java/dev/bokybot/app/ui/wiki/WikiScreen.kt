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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.WikiPageMetaView
import dev.bokybot.app.protocol.WikiPageView
import dev.bokybot.app.protocol.WikiPendingWrite
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.ui.components.ConnectionBanner
import dev.bokybot.app.ui.settings.SettingsController
import dev.bokybot.app.ui.settings.settingsErrorText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private sealed interface WikiPane {
  data object Browse : WikiPane

  data class Read(
    val slug: String,
    val page: WikiPageView? = null,
    val revision: String? = null,
    val loading: Boolean = true,
    val error: String? = null,
  ) : WikiPane

  data class Edit(
    val draft: WikiDraft,
    val initial: WikiDraft,
    val fromPage: WikiPageView? = null,
    val fromRevision: String? = null,
    val error: String? = null,
  ) : WikiPane
}

@Composable
fun WikiScreen(
  hub: Hub?,
  connectionState: ConnectionState,
  settings: SettingsController,
  onOpenExternalUrl: (String) -> Unit,
  onPendingCountChanged: (Int) -> Unit,
  onShowToast: (String) -> Unit,
  onSignIn: () -> Unit,
  onRetryConnection: () -> Unit,
  onTrustNewKey: (String?) -> Unit,
  modifier: Modifier = Modifier,
) {
  val scope = rememberCoroutineScope()
  val latestPendingCallback by rememberUpdatedState(onPendingCountChanged)
  val latestToast by rememberUpdatedState(onShowToast)

  val hubId = hub?.id
  val isLive = hub != null && connectionState == ConnectionState.Live

  var hubSessionGeneration by remember { mutableIntStateOf(0) }
  var listGeneration by remember { mutableIntStateOf(0) }
  var paneGeneration by remember { mutableIntStateOf(0) }

  var pages by remember { mutableStateOf<List<WikiPageMetaView>?>(null) }
  var listLoading by remember { mutableStateOf(false) }
  var listError by remember { mutableStateOf<String?>(null) }

  var pendingWrites by remember { mutableStateOf<List<WikiPendingWrite>>(emptyList()) }
  var showPendingSheet by remember { mutableStateOf(false) }
  var pendingFullTexts by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
  var pendingLoadingTextIds by remember { mutableStateOf<Set<String>>(emptySet()) }
  var pendingBusyId by remember { mutableStateOf<String?>(null) }
  var pendingError by remember { mutableStateOf<Pair<String, String>?>(null) }

  var query by remember { mutableStateOf("") }
  var openFolders by remember { mutableStateOf<Set<String>>(emptySet()) }
  var autoExpandedForHub by remember { mutableStateOf(false) }
  var extraFolders by remember { mutableStateOf<List<String>>(emptyList()) }

  var pane by remember { mutableStateOf<WikiPane>(WikiPane.Browse) }
  var history by remember { mutableStateOf(WikiHistoryStack()) }
  var mutationBusy by remember { mutableStateOf(false) }

  var newFolderInitialPrefix by remember { mutableStateOf<String?>(null) }
  var renameFolderTarget by remember { mutableStateOf<WikiFolderNode?>(null) }

  fun revealFolder(folder: String) {
    val ancestors = wikiAncestorsOf(folder)
    if (ancestors.isEmpty()) return
    openFolders = openFolders + ancestors
  }

  fun refreshListAndPending() {
    if (!isLive) return
    val gen = ++listGeneration
    listLoading = true
    listError = null
    scope.launch {
      try {
        val listResult = settings.rpc().wikiList()
        if (listGeneration != gen) return@launch
        pages = listResult.pages
        if (!autoExpandedForHub) {
          autoExpandedForHub = true
          val initialOpen =
            buildWikiTree(listResult.pages, extraFolders)
              .folders
              .filterNot { it.readOnly }
              .map { it.path }
              .toSet()
          if (initialOpen.isNotEmpty()) {
            openFolders = openFolders + initialOpen
          }
        }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (listGeneration != gen) return@launch
        listError = settingsErrorText(e)
      } finally {
        if (listGeneration == gen) {
          listLoading = false
        }
      }
    }
    scope.launch {
      try {
        val pendingResult = settings.rpc().wikiPending()
        if (listGeneration != gen) return@launch
        pendingWrites = pendingResult.writes
        latestPendingCallback(pendingResult.writes.size)
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (_: Exception) {
        // Pending review failing on an older Hub must never block browsing the wiki.
      }
    }
  }

  fun readPageIntoPane(slug: String, keepExistingOnReload: Boolean = false) {
    val gen = ++paneGeneration
    val currentRead = pane as? WikiPane.Read
    pane =
      if (keepExistingOnReload && currentRead?.slug == slug) {
        currentRead.copy(loading = true, error = null)
      } else {
        WikiPane.Read(slug = slug, loading = true)
      }
    scope.launch {
      try {
        val result = settings.rpc().wikiRead(slug)
        if (paneGeneration != gen) return@launch
        pane =
          WikiPane.Read(
            slug = result.page.slug,
            page = result.page,
            revision = result.revision,
            loading = false,
            error = null,
          )
        revealFolder(wikiFolderOf(result.page))
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (paneGeneration != gen) return@launch
        val existing = (pane as? WikiPane.Read)?.takeIf { it.slug == slug }
        pane =
          WikiPane.Read(
            slug = slug,
            page = existing?.page,
            revision = existing?.revision,
            loading = false,
            error = settingsErrorText(e),
          )
      }
    }
  }

  fun openWikiPage(slug: String) {
    history = history.push(slug)
    readPageIntoPane(slug)
  }

  fun openNewPageEditor(
    slug: String = "",
    title: String = "",
    folder: String = "",
    fromPage: WikiPageView? = null,
    fromRevision: String? = null,
  ) {
    paneGeneration += 1
    val draft = WikiDraft.forNew(slug = slug, title = title, folder = folder)
    pane =
      WikiPane.Edit(
        draft = draft,
        initial = draft,
        fromPage = fromPage,
        fromRevision = fromRevision,
      )
  }

  fun openExistingPageEditor(page: WikiPageView, revision: String) {
    if (page.platform == true) return
    paneGeneration += 1
    val draft = WikiDraft.forExisting(page, revision)
    pane =
      WikiPane.Edit(
        draft = draft,
        initial = draft,
        fromPage = page,
        fromRevision = revision,
      )
  }

  fun navigateBackFromReader() {
    val nextHistory = history.pop()
    history = nextHistory
    val previousSlug = nextHistory.current
    if (previousSlug != null) {
      readPageIntoPane(previousSlug)
    } else {
      paneGeneration += 1
      pane = WikiPane.Browse
    }
  }

  fun saveActiveDraft() {
    val current = pane as? WikiPane.Edit ?: return
    if (mutationBusy) return
    val validation = current.draft.validationError()
    if (validation != null) {
      pane = current.copy(error = validation)
      return
    }
    val input = current.draft.toWriteInput()
    val sessionGen = hubSessionGeneration
    val gen = ++paneGeneration
    mutationBusy = true
    pane = current.copy(error = null)
    scope.launch {
      try {
        val result = settings.rpc().wikiWrite(input)
        if (hubSessionGeneration != sessionGen || paneGeneration != gen) return@launch
        latestToast("Saved.")
        revealFolder(input.folder.orEmpty())
        refreshListAndPending()
        history = history.push(result.slug)
        readPageIntoPane(result.slug)
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen || paneGeneration != gen) return@launch
        val message =
          if (e is RpcCallException && e.code == ErrorCode.CONFLICT) {
            if (current.draft.isNew) {
              "A page with link name \"${input.slug}\" already exists. Change the link name or edit the existing page."
            } else {
              "This page changed on the Hub since you opened it. Your draft is still here—copy any edits you want to keep, then reload the page."
            }
          } else {
            settingsErrorText(e)
          }
        // Keep the user's draft intact on every failure (including Conflict).
        val latest = pane as? WikiPane.Edit
        if (latest != null) {
          pane = latest.copy(error = message)
        }
        if (e is RpcCallException && e.code == ErrorCode.CONFLICT && current.draft.isNew) {
          refreshListAndPending()
        }
      } finally {
        if (hubSessionGeneration == sessionGen) {
          mutationBusy = false
        }
      }
    }
  }

  fun deletePage(slug: String, revision: String) {
    if (mutationBusy) return
    val sessionGen = hubSessionGeneration
    val gen = ++paneGeneration
    mutationBusy = true
    scope.launch {
      try {
        settings.rpc().wikiDelete(slug, revision)
        if (hubSessionGeneration != sessionGen || paneGeneration != gen) return@launch
        latestToast("Deleted.")
        val nextHistory = history.removeSlug(slug)
        history = nextHistory
        refreshListAndPending()
        val nextSlug = nextHistory.current
        if (nextSlug != null) {
          readPageIntoPane(nextSlug)
        } else {
          pane = WikiPane.Browse
        }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen || paneGeneration != gen) return@launch
        val message =
          if (e is RpcCallException && e.code == ErrorCode.CONFLICT) {
            "This page changed on the Hub since you opened it, so it was not deleted. Refresh to see the latest version."
          } else {
            settingsErrorText(e)
          }
        when (val current = pane) {
          is WikiPane.Read -> pane = current.copy(error = message)
          is WikiPane.Edit -> pane = current.copy(error = message)
          WikiPane.Browse -> latestToast(message)
        }
      } finally {
        if (hubSessionGeneration == sessionGen) {
          mutationBusy = false
        }
      }
    }
  }

  fun renameFolder(from: String, to: String) {
    if (mutationBusy) return
    val sessionGen = hubSessionGeneration
    mutationBusy = true
    scope.launch {
      try {
        val result = settings.rpc().wikiRenameFolder(from, to)
        if (hubSessionGeneration != sessionGen) return@launch
        extraFolders = extraFolders.map { wikiRemapFolderPath(it, from, to) }.distinct()
        openFolders = openFolders.map { wikiRemapFolderPath(it, from, to) }.toSet() + wikiAncestorsOf(to)
        latestToast(
          if (result.moved == 1) "Folder renamed; 1 page moved."
          else "Folder renamed; ${result.moved} pages moved.",
        )
        renameFolderTarget = null
        refreshListAndPending()
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
        latestToast(settingsErrorText(e))
      } finally {
        if (hubSessionGeneration == sessionGen) {
          mutationBusy = false
        }
      }
    }
  }

  fun readPendingFullText(write: WikiPendingWrite) {
    if (write.id in pendingFullTexts || write.id in pendingLoadingTextIds) return
    val sessionGen = hubSessionGeneration
    pendingLoadingTextIds = pendingLoadingTextIds + write.id
    scope.launch {
      try {
        val result = settings.rpc().wikiPendingText(write.id)
        if (hubSessionGeneration != sessionGen) return@launch
        pendingFullTexts = pendingFullTexts + (write.id to result.text)
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
        pendingError = write.id to settingsErrorText(e)
      } finally {
        if (hubSessionGeneration == sessionGen) {
          pendingLoadingTextIds = pendingLoadingTextIds - write.id
        }
      }
    }
  }

  fun decidePendingWrite(write: WikiPendingWrite, approve: Boolean) {
    if (pendingBusyId != null) return
    val sessionGen = hubSessionGeneration
    pendingBusyId = write.id
    pendingError = null
    scope.launch {
      try {
        if (approve) {
          settings.rpc().wikiApprove(write.id)
          if (hubSessionGeneration != sessionGen) return@launch
          latestToast(if (write.kind == "write") "Approved and saved." else "Approved and kept.")
          pendingWrites = pendingWrites.filterNot { it.id == write.id }
          latestPendingCallback(pendingWrites.size)
          refreshListAndPending()
          val currentRead = pane as? WikiPane.Read
          if (currentRead != null && currentRead.slug == write.slug) {
            readPageIntoPane(currentRead.slug, keepExistingOnReload = true)
          }
        } else {
          val result = settings.rpc().wikiDiscard(write.id)
          if (hubSessionGeneration != sessionGen) return@launch
          latestToast(if (result.discarded) "Discarded." else "That change was already decided.")
          pendingWrites = pendingWrites.filterNot { it.id == write.id }
          latestPendingCallback(pendingWrites.size)
        }
        if (pendingWrites.isEmpty()) {
          showPendingSheet = false
        }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
        if (e is RpcCallException && e.code == ErrorCode.NOT_FOUND) {
          pendingWrites = pendingWrites.filterNot { it.id == write.id }
          latestPendingCallback(pendingWrites.size)
          latestToast("That change is no longer waiting.")
        } else if (e is RpcCallException && e.code == ErrorCode.CONFLICT) {
          pendingError =
            write.id to
              "This page changed since the bot saved this proposal, so nothing was applied. Check the page, then discard this if no longer needed."
        } else {
          pendingError = write.id to settingsErrorText(e)
        }
      } finally {
        if (hubSessionGeneration == sessionGen) {
          pendingBusyId = null
        }
      }
    }
  }

  LaunchedEffect(hubId) {
    hubSessionGeneration += 1
    listGeneration += 1
    paneGeneration += 1
    pages = null
    listLoading = false
    listError = null
    pendingWrites = emptyList()
    pendingFullTexts = emptyMap()
    pendingLoadingTextIds = emptySet()
    pendingBusyId = null
    pendingError = null
    showPendingSheet = false
    query = ""
    openFolders = emptySet()
    autoExpandedForHub = false
    extraFolders = emptyList()
    pane = WikiPane.Browse
    history = WikiHistoryStack()
    mutationBusy = false
    newFolderInitialPrefix = null
    renameFolderTarget = null
    latestPendingCallback(0)
  }

  LaunchedEffect(hubId, isLive) {
    if (isLive) {
      refreshListAndPending()
    }
  }

  val loadedPages = pages.orEmpty()
  val tree = remember(loadedPages, extraFolders, query) { buildWikiTree(loadedPages, extraFolders, query) }
  val rows = remember(tree, openFolders, query) { flattenWikiTree(tree, openFolders, query) }
  val availableFolders = remember(loadedPages, extraFolders) { wikiAllFolders(loadedPages, extraFolders) }
  val knownSlugs =
    remember(loadedPages, pane) {
      buildSet {
        loadedPages.forEach { add(it.slug) }
        when (val current = pane) {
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

    when (val currentPane = pane) {
      WikiPane.Browse -> {
        WikiBrowsePane(
          pages = pages,
          rows = rows,
          query = query,
          isLive = isLive,
          loading = listLoading,
          error = listError,
          pendingCount = pendingWrites.size,
          onQueryChange = { query = it },
          onRefresh = { refreshListAndPending() },
          onNewPage = { folder -> openNewPageEditor(folder = folder) },
          onNewFolder = { newFolderInitialPrefix = "" },
          onOpenPending = { showPendingSheet = true },
          onToggleFolder = { path ->
            openFolders = if (path in openFolders) openFolders - path else openFolders + path
          },
          onRenameFolder = { node -> renameFolderTarget = node },
          onOpenPage = { slug -> openWikiPage(slug) },
        )
      }

      is WikiPane.Read -> {
        val backlinks = remember(loadedPages, currentPane.slug) { wikiBacklinksOf(loadedPages, currentPane.slug) }
        WikiReaderPane(
          slug = currentPane.slug,
          page = currentPane.page,
          revision = currentPane.revision,
          loading = currentPane.loading,
          error = currentPane.error,
          busy = mutationBusy,
          knownSlugs = knownSlugs,
          backlinks = backlinks,
          onBack = { navigateBackFromReader() },
          onRetry = { readPageIntoPane(currentPane.slug) },
          onRefresh = { readPageIntoPane(currentPane.slug, keepExistingOnReload = true) },
          onEdit = { page, revision -> openExistingPageEditor(page, revision) },
          onDelete = { page, revision -> deletePage(page.slug, revision) },
          onOpenWikiPage = { slug -> openWikiPage(slug) },
          onCreateWikiPage = { targetSlug, label ->
            openNewPageEditor(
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
        val existingRevision = currentPane.draft.base
        WikiEditorPane(
          draft = currentPane.draft,
          initial = currentPane.initial,
          availableFolders = availableFolders,
          knownSlugs = knownSlugs,
          busy = mutationBusy,
          error = currentPane.error,
          onDraftChange = { updated ->
            pane = currentPane.copy(draft = updated, error = null)
          },
          onSave = { saveActiveDraft() },
          onDelete =
            if (!currentPane.draft.isNew && existingRevision != null) {
              { deletePage(currentPane.draft.slug, existingRevision) }
            } else {
              null
            },
          onCancel = {
            paneGeneration += 1
            pane =
              if (currentPane.fromPage != null && currentPane.fromRevision != null) {
                WikiPane.Read(
                  slug = currentPane.fromPage.slug,
                  page = currentPane.fromPage,
                  revision = currentPane.fromRevision,
                  loading = false,
                )
              } else {
                WikiPane.Browse
              }
          },
          onOpenExternalUrl = onOpenExternalUrl,
        )
      }
    }
  }

  if (showPendingSheet) {
    WikiPendingSheet(
      writes = pendingWrites,
      fullTexts = pendingFullTexts,
      loadingTextIds = pendingLoadingTextIds,
      busyId = pendingBusyId,
      error = pendingError,
      onReadFullText = { write -> readPendingFullText(write) },
      onApprove = { decidePendingWrite(it, approve = true) },
      onDiscard = { decidePendingWrite(it, approve = false) },
      onDismiss = { showPendingSheet = false },
    )
  }

  newFolderInitialPrefix?.let { prefix ->
    NewWikiFolderDialog(
      initialValue = prefix,
      onDismiss = { newFolderInitialPrefix = null },
      onCreate = { path ->
        if (path !in extraFolders) {
          extraFolders = extraFolders + path
        }
        revealFolder(path)
        newFolderInitialPrefix = null
        latestToast("Folder added. Save a page in it to keep it.")
      },
    )
  }

  renameFolderTarget?.let { target ->
    RenameWikiFolderDialog(
      node = target,
      busy = mutationBusy,
      onDismiss = { if (!mutationBusy) renameFolderTarget = null },
      onRename = { newPath -> renameFolder(target.path, newPath) },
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
              TextButton(onClick = onRefresh) {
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
            onClick = {
              menuExpanded = false
              onNewPageInFolder()
            },
          )
          DropdownMenuItem(
            text = { Text("Rename folder") },
            leadingIcon = { Icon(Icons.Outlined.Edit, contentDescription = null) },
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
        enabled = trimmed.isNotEmpty() && error == null,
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
          enabled = !busy,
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
        enabled = !busy && trimmed.isNotEmpty() && trimmed != node.path && error == null,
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
