package dev.bokybot.app.ui.wiki

import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.WikiPageMetaView
import dev.bokybot.app.protocol.WikiPageView
import dev.bokybot.app.protocol.WikiPendingWrite
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.HubSettingsRpcClient
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.ui.settings.settingsErrorText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

sealed interface WikiPane {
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

data class WikiUiState(
  val isLive: Boolean = false,
  val pages: List<WikiPageMetaView>? = null,
  val listLoading: Boolean = false,
  val listError: String? = null,
  val pendingWrites: List<WikiPendingWrite> = emptyList(),
  val showPendingSheet: Boolean = false,
  val pendingFullTexts: Map<String, String> = emptyMap(),
  val pendingLoadingTextIds: Set<String> = emptySet(),
  val pendingBusyId: String? = null,
  val pendingError: Pair<String, String>? = null,
  val query: String = "",
  val openFolders: Set<String> = emptySet(),
  val extraFolders: List<String> = emptyList(),
  val pane: WikiPane = WikiPane.Browse,
  val history: WikiHistoryStack = WikiHistoryStack(),
  val mutationBusy: Boolean = false,
  val newFolderInitialPrefix: String? = null,
  val renameFolderTarget: WikiFolderNode? = null,
) {
  val pendingCount: Int get() = pendingWrites.size

  val hasUnsavedDraft: Boolean
    get() = (pane as? WikiPane.Edit)?.let { it.draft.isDirty(it.initial) } == true
}

/**
 * Session-scoped state holder for the top-level Wiki tab and its pending-changes badge.
 *
 * Hoisted above tab switching so open pages, folder expansion, and unsaved drafts survive
 * switching tabs on the same authenticated `(hubId, userId)` session, while immediately
 * clearing all private Wiki content and invalidating in-flight RPCs on sign-out, account
 * switch, or Hub switch.
 */
class WikiController(
  private val scope: CoroutineScope,
  private val rpcProvider: () -> HubSettingsRpcClient,
  private val onToast: (String) -> Unit = {},
) {
  private val _state = MutableStateFlow(WikiUiState())
  val state: StateFlow<WikiUiState> = _state.asStateFlow()

  val hasUnsavedDraft: Boolean get() = _state.value.hasUnsavedDraft

  val pendingCount: Int get() = _state.value.pendingCount

  private var activeHubId: String? = null
  private var activeUserId: String? = null
  private var wasLiveForSession: Boolean = false
  private var autoExpandedForSession: Boolean = false

  private var hubSessionGeneration: Int = 0
  private var listGeneration: Int = 0
  private var pendingGeneration: Int = 0
  private var paneGeneration: Int = 0

  /**
   * Synchronizes the Wiki controller with the active Hub, authenticated user, and live
   * connection state. Clears all private data immediately when auth is lost (`AuthRequired`
   * or `Closed`) or when `(hubId, userId)` changes.
   */
  fun syncSession(
    hubId: String?,
    userId: String?,
    connectionState: ConnectionState,
  ) {
    val authLost =
      hubId == null ||
        connectionState is ConnectionState.AuthRequired ||
        connectionState == ConnectionState.Closed

    if (authLost) {
      val needsClear =
        activeHubId != hubId ||
          activeUserId != null ||
          wasLiveForSession ||
          autoExpandedForSession ||
          _state.value != WikiUiState(isLive = false)
      if (needsClear) {
        clearForSession(nextHubId = hubId, nextUserId = null)
      }
      return
    }

    if (hubId != activeHubId || userId != activeUserId) {
      clearForSession(nextHubId = hubId, nextUserId = userId)
    }

    val live = userId != null && connectionState == ConnectionState.Live
    if (_state.value.isLive != live) {
      _state.update { it.copy(isLive = live) }
    }

    if (live) {
      if (!wasLiveForSession) {
        wasLiveForSession = true
        refreshAll()
      }
    } else {
      wasLiveForSession = false
    }
  }

  private fun clearForSession(nextHubId: String?, nextUserId: String?) {
    hubSessionGeneration += 1
    listGeneration += 1
    pendingGeneration += 1
    paneGeneration += 1
    activeHubId = nextHubId
    activeUserId = nextUserId
    wasLiveForSession = false
    autoExpandedForSession = false
    _state.value = WikiUiState(isLive = false)
  }

  fun refreshAll() {
    if (!_state.value.isLive) return
    refreshList()
    refreshPending()
  }

  fun refreshList() {
    if (!_state.value.isLive) return
    val sessionGen = hubSessionGeneration
    val gen = ++listGeneration
    _state.update { it.copy(listLoading = true, listError = null) }
    scope.launch {
      try {
        val listResult = rpcProvider().wikiList()
        if (hubSessionGeneration != sessionGen || listGeneration != gen) return@launch
        val initialOpen =
          if (!autoExpandedForSession) {
            autoExpandedForSession = true
            buildWikiTree(listResult.pages, _state.value.extraFolders)
              .folders
              .filterNot { it.readOnly }
              .map { it.path }
              .toSet()
          } else {
            emptySet()
          }
        _state.update { current ->
          current.copy(
            pages = listResult.pages,
            openFolders = if (initialOpen.isNotEmpty()) current.openFolders + initialOpen else current.openFolders,
          )
        }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen || listGeneration != gen) return@launch
        _state.update { it.copy(listError = settingsErrorText(e)) }
      } finally {
        if (hubSessionGeneration == sessionGen && listGeneration == gen) {
          _state.update { it.copy(listLoading = false) }
        }
      }
    }
  }

  fun refreshPending() {
    if (!_state.value.isLive) return
    val sessionGen = hubSessionGeneration
    val gen = ++pendingGeneration
    scope.launch {
      try {
        val pendingResult = rpcProvider().wikiPending()
        if (hubSessionGeneration != sessionGen || pendingGeneration != gen) return@launch
        _state.update { it.copy(pendingWrites = pendingResult.writes) }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (_: Exception) {
        // Pending review failing on an older Hub must never block browsing the wiki.
      }
    }
  }

  fun updateQuery(query: String) {
    _state.update { it.copy(query = query) }
  }

  fun toggleFolder(path: String) {
    _state.update { current ->
      val next = if (path in current.openFolders) current.openFolders - path else current.openFolders + path
      current.copy(openFolders = next)
    }
  }

  private fun revealFolder(folder: String) {
    val ancestors = wikiAncestorsOf(folder)
    if (ancestors.isEmpty()) return
    _state.update { current -> current.copy(openFolders = current.openFolders + ancestors) }
  }

  fun openNewFolderDialog(prefix: String = "") {
    if (!_state.value.isLive) return
    _state.update { it.copy(newFolderInitialPrefix = prefix) }
  }

  fun dismissNewFolderDialog() {
    _state.update { it.copy(newFolderInitialPrefix = null) }
  }

  fun addLocalFolder(path: String) {
    _state.update { current ->
      val nextExtra = if (path in current.extraFolders) current.extraFolders else current.extraFolders + path
      current.copy(
        extraFolders = nextExtra,
        openFolders = current.openFolders + wikiAncestorsOf(path),
        newFolderInitialPrefix = null,
      )
    }
    onToast("Folder added. Save a page in it to keep it.")
  }

  fun openRenameFolderDialog(node: WikiFolderNode) {
    if (!_state.value.isLive || node.readOnly) return
    _state.update { it.copy(renameFolderTarget = node) }
  }

  fun dismissRenameFolderDialog() {
    if (_state.value.mutationBusy) return
    _state.update { it.copy(renameFolderTarget = null) }
  }

  fun openPendingSheet() {
    _state.update { it.copy(showPendingSheet = true) }
  }

  fun dismissPendingSheet() {
    if (_state.value.pendingBusyId != null) return
    _state.update { it.copy(showPendingSheet = false) }
  }

  fun openWikiPage(slug: String) {
    _state.update { current -> current.copy(history = current.history.push(slug)) }
    readPageIntoPane(slug, keepExistingOnReload = false)
  }

  fun readPageIntoPane(slug: String, keepExistingOnReload: Boolean = false) {
    val sessionGen = hubSessionGeneration
    val gen = ++paneGeneration
    _state.update { current ->
      val currentRead = current.pane as? WikiPane.Read
      val nextPane =
        if (keepExistingOnReload && currentRead?.slug == slug) {
          currentRead.copy(loading = true, error = null)
        } else {
          WikiPane.Read(slug = slug, loading = true)
        }
      current.copy(pane = nextPane)
    }
    scope.launch {
      try {
        val result = rpcProvider().wikiRead(slug)
        if (hubSessionGeneration != sessionGen || paneGeneration != gen) return@launch
        _state.update { current ->
          current.copy(
            pane =
              WikiPane.Read(
                slug = result.page.slug,
                page = result.page,
                revision = result.revision,
                loading = false,
                error = null,
              ),
          )
        }
        revealFolder(wikiFolderOf(result.page))
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen || paneGeneration != gen) return@launch
        _state.update { current ->
          val existing = (current.pane as? WikiPane.Read)?.takeIf { it.slug == slug }
          current.copy(
            pane =
              WikiPane.Read(
                slug = slug,
                page = existing?.page,
                revision = existing?.revision,
                loading = false,
                error = settingsErrorText(e),
              ),
          )
        }
      }
    }
  }

  fun openNewPageEditor(
    slug: String = "",
    title: String = "",
    folder: String = "",
    fromPage: WikiPageView? = null,
    fromRevision: String? = null,
  ) {
    if (!_state.value.isLive) return
    paneGeneration += 1
    val draft = WikiDraft.forNew(slug = slug, title = title, folder = folder)
    _state.update { current ->
      current.copy(
        pane =
          WikiPane.Edit(
            draft = draft,
            initial = draft,
            fromPage = fromPage,
            fromRevision = fromRevision,
          ),
      )
    }
  }

  fun openExistingPageEditor(page: WikiPageView, revision: String) {
    if (!_state.value.isLive || page.platform == true) return
    paneGeneration += 1
    val draft = WikiDraft.forExisting(page, revision)
    _state.update { current ->
      current.copy(
        pane =
          WikiPane.Edit(
            draft = draft,
            initial = draft,
            fromPage = page,
            fromRevision = revision,
          ),
      )
    }
  }

  fun updateDraft(updated: WikiDraft) {
    _state.update { current ->
      val edit = current.pane as? WikiPane.Edit ?: return@update current
      current.copy(pane = edit.copy(draft = updated, error = null))
    }
  }

  fun cancelEdit() {
    val currentEdit = _state.value.pane as? WikiPane.Edit ?: return
    paneGeneration += 1
    val nextPane =
      if (currentEdit.fromPage != null && currentEdit.fromRevision != null) {
        WikiPane.Read(
          slug = currentEdit.fromPage.slug,
          page = currentEdit.fromPage,
          revision = currentEdit.fromRevision,
          loading = false,
        )
      } else {
        WikiPane.Browse
      }
    _state.update { it.copy(pane = nextPane) }
  }

  fun navigateBackFromReader() {
    val nextHistory = _state.value.history.pop()
    _state.update { it.copy(history = nextHistory) }
    val previousSlug = nextHistory.current
    if (previousSlug != null) {
      readPageIntoPane(previousSlug)
    } else {
      paneGeneration += 1
      _state.update { it.copy(pane = WikiPane.Browse) }
    }
  }

  fun saveActiveDraft() {
    val snapshot = _state.value
    if (!snapshot.isLive || snapshot.mutationBusy) return
    val current = snapshot.pane as? WikiPane.Edit ?: return
    val validation = current.draft.validationError()
    if (validation != null) {
      _state.update { state ->
        val edit = state.pane as? WikiPane.Edit ?: return@update state
        state.copy(pane = edit.copy(error = validation))
      }
      return
    }
    val input = current.draft.toWriteInput()
    val sessionGen = hubSessionGeneration
    val gen = ++paneGeneration
    _state.update { state ->
      val edit = state.pane as? WikiPane.Edit
      state.copy(
        mutationBusy = true,
        pane = edit?.copy(error = null) ?: state.pane,
      )
    }
    scope.launch {
      try {
        val result = rpcProvider().wikiWrite(input)
        if (hubSessionGeneration != sessionGen) return@launch
        onToast("Saved.")
        revealFolder(input.folder.orEmpty())
        refreshAll()
        if (paneGeneration == gen) {
          _state.update { it.copy(history = it.history.push(result.slug)) }
          readPageIntoPane(result.slug)
        }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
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
        if (paneGeneration == gen) {
          _state.update { state ->
            val latest = state.pane as? WikiPane.Edit ?: return@update state
            state.copy(pane = latest.copy(error = message))
          }
        } else {
          onToast(message)
        }
        if (e is RpcCallException && e.code == ErrorCode.CONFLICT && current.draft.isNew) {
          refreshAll()
        }
      } finally {
        if (hubSessionGeneration == sessionGen) {
          _state.update { it.copy(mutationBusy = false) }
        }
      }
    }
  }

  fun deletePage(slug: String, revision: String) {
    val snapshot = _state.value
    if (!snapshot.isLive || snapshot.mutationBusy) return
    val sessionGen = hubSessionGeneration
    val gen = ++paneGeneration
    _state.update { it.copy(mutationBusy = true) }
    scope.launch {
      try {
        rpcProvider().wikiDelete(slug, revision)
        if (hubSessionGeneration != sessionGen) return@launch
        onToast("Deleted.")
        // Always update local pages, history, and trigger refresh even if the user navigated
        // to another pane while delete was in flight.
        val nextHistory = _state.value.history.removeSlug(slug)
        _state.update { current ->
          val activeRead = current.pane as? WikiPane.Read
          val nextPane =
            if (paneGeneration != gen && activeRead != null && activeRead.slug == slug) {
              WikiPane.Browse
            } else {
              current.pane
            }
          current.copy(
            pages = current.pages?.filterNot { it.slug == slug },
            history = nextHistory,
            pane = nextPane,
          )
        }
        refreshAll()
        if (paneGeneration == gen) {
          val nextSlug = nextHistory.current
          if (nextSlug != null) {
            readPageIntoPane(nextSlug)
          } else {
            _state.update { it.copy(pane = WikiPane.Browse) }
          }
        }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
        val message =
          if (e is RpcCallException && e.code == ErrorCode.CONFLICT) {
            "This page changed on the Hub since you opened it, so it was not deleted. Refresh to see the latest version."
          } else {
            settingsErrorText(e)
          }
        if (paneGeneration == gen) {
          _state.update { current ->
            when (val active = current.pane) {
              is WikiPane.Read -> current.copy(pane = active.copy(error = message))
              is WikiPane.Edit -> current.copy(pane = active.copy(error = message))
              WikiPane.Browse -> current
            }
          }
          if (_state.value.pane == WikiPane.Browse) {
            onToast(message)
          }
        } else {
          onToast(message)
        }
      } finally {
        if (hubSessionGeneration == sessionGen) {
          _state.update { it.copy(mutationBusy = false) }
        }
      }
    }
  }

  fun renameFolder(from: String, to: String) {
    val snapshot = _state.value
    if (!snapshot.isLive || snapshot.mutationBusy) return
    val sessionGen = hubSessionGeneration
    _state.update { it.copy(mutationBusy = true) }
    scope.launch {
      try {
        val result = rpcProvider().wikiRenameFolder(from, to)
        if (hubSessionGeneration != sessionGen) return@launch
        _state.update { current ->
          current.copy(
            extraFolders = current.extraFolders.map { wikiRemapFolderPath(it, from, to) }.distinct(),
            openFolders = current.openFolders.map { wikiRemapFolderPath(it, from, to) }.toSet() + wikiAncestorsOf(to),
            renameFolderTarget = null,
          )
        }
        onToast(
          if (result.moved == 1) "Folder renamed; 1 page moved."
          else "Folder renamed; ${result.moved} pages moved.",
        )
        refreshAll()
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
        onToast(settingsErrorText(e))
      } finally {
        if (hubSessionGeneration == sessionGen) {
          _state.update { it.copy(mutationBusy = false) }
        }
      }
    }
  }

  fun readPendingFullText(write: WikiPendingWrite) {
    val snapshot = _state.value
    if (!snapshot.isLive || write.id in snapshot.pendingFullTexts || write.id in snapshot.pendingLoadingTextIds) return
    val sessionGen = hubSessionGeneration
    _state.update { it.copy(pendingLoadingTextIds = it.pendingLoadingTextIds + write.id) }
    scope.launch {
      try {
        val result = rpcProvider().wikiPendingText(write.id)
        if (hubSessionGeneration != sessionGen) return@launch
        _state.update { it.copy(pendingFullTexts = it.pendingFullTexts + (write.id to result.text)) }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
        _state.update { it.copy(pendingError = write.id to settingsErrorText(e)) }
      } finally {
        if (hubSessionGeneration == sessionGen) {
          _state.update { it.copy(pendingLoadingTextIds = it.pendingLoadingTextIds - write.id) }
        }
      }
    }
  }

  fun decidePendingWrite(write: WikiPendingWrite, approve: Boolean) {
    val snapshot = _state.value
    if (!snapshot.isLive || snapshot.pendingBusyId != null) return
    val sessionGen = hubSessionGeneration
    // Invalidate any earlier in-flight wikiPending() so it can never restore a decided item.
    pendingGeneration += 1
    _state.update { it.copy(pendingBusyId = write.id, pendingError = null) }
    scope.launch {
      try {
        if (approve) {
          rpcProvider().wikiApprove(write.id)
          if (hubSessionGeneration != sessionGen) return@launch
          onToast(if (write.kind == "write") "Approved and saved." else "Approved and kept.")
          _state.update { current ->
            val remaining = current.pendingWrites.filterNot { it.id == write.id }
            current.copy(
              pendingWrites = remaining,
              showPendingSheet = if (remaining.isEmpty()) false else current.showPendingSheet,
            )
          }
          refreshAll()
          val currentRead = _state.value.pane as? WikiPane.Read
          if (currentRead != null && currentRead.slug == write.slug) {
            readPageIntoPane(currentRead.slug, keepExistingOnReload = true)
          }
        } else {
          val result = rpcProvider().wikiDiscard(write.id)
          if (hubSessionGeneration != sessionGen) return@launch
          onToast(if (result.discarded) "Discarded." else "That change was already decided.")
          _state.update { current ->
            val remaining = current.pendingWrites.filterNot { it.id == write.id }
            current.copy(
              pendingWrites = remaining,
              showPendingSheet = if (remaining.isEmpty()) false else current.showPendingSheet,
            )
          }
        }
      } catch (cancel: CancellationException) {
        throw cancel
      } catch (e: Exception) {
        if (hubSessionGeneration != sessionGen) return@launch
        if (e is RpcCallException && e.code == ErrorCode.NOT_FOUND) {
          _state.update { current ->
            val remaining = current.pendingWrites.filterNot { it.id == write.id }
            current.copy(
              pendingWrites = remaining,
              showPendingSheet = if (remaining.isEmpty()) false else current.showPendingSheet,
            )
          }
          onToast("That change is no longer waiting.")
        } else if (e is RpcCallException && e.code == ErrorCode.CONFLICT) {
          _state.update {
            it.copy(
              pendingError =
                write.id to
                  "This page changed since the bot saved this proposal, so nothing was applied. Check the page, then discard this if no longer needed.",
            )
          }
        } else {
          _state.update { it.copy(pendingError = write.id to settingsErrorText(e)) }
        }
      } finally {
        if (hubSessionGeneration == sessionGen) {
          _state.update { it.copy(pendingBusyId = null) }
        }
      }
    }
  }
}
