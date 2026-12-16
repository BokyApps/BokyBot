package dev.bokybot.app.ui.settings.sections

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MenuBook
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.bokybot.app.protocol.*
import dev.bokybot.app.ui.settings.SettingsController

internal fun validPageName(name: String) =
  name.matches(Regex("[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?"))

internal fun validWikiFolder(folder: String): Boolean {
  if (folder.isEmpty()) return true
  val names = folder.split('/')
  return names.size <= 4 && !names.first().equals("BokyBot", true) && names.all {
    it.length in 1..40 && it == it.trim() && it != "." && it != ".." &&
      it.none { char -> char == '\\' || char.isISOControl() || char.category == CharCategory.FORMAT }
  }
}

@Composable
fun MemorySettingsSection(
  settings: SettingsController,
  onShowToast: (String) -> Unit,
  onOpenWiki: (() -> Unit)? = null,
) {
  if (onOpenWiki != null) {
    AgentCard("Wiki") {
      AgentNote("Browse folders, read formatted Markdown pages, and follow [[wikilinks]] in the Wiki tab.")
      FilledTonalButton(onClick = onOpenWiki) {
        Icon(Icons.Outlined.MenuBook, contentDescription = null, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(8.dp))
        Text("Open Wiki")
      }
    }
  }
  AgentPanel(settings, onShowToast, listOf("Wiki Pages", "Pending Review", "Long-Term Recall")) { actions, tab ->
    when (tab) {
      0 -> WikiPages(actions)
      1 -> PendingChanges(actions)
      else -> LongTermRecall(actions)
    }
  }
}

@Composable
private fun WikiPages(actions: AgentActions) {
  var query by remember { mutableStateOf("") }
  var editing by remember { mutableStateOf<String?>(null) }
  var rename by remember { mutableStateOf<String?>(null) }
  AgentField("Search titles, folders and summaries", query) { query = it }
  Button({ editing = "" }) { Text("New page") }
  AgentData(actions, load = { wikiList().pages }) { pages ->
    val groups = pages.filter { page ->
      listOf(page.title, page.summary, page.slug, page.folder.orEmpty()).any { it.contains(query.trim(), true) }
    }.groupBy { it.folder.orEmpty() }.toSortedMap()
    if (groups.isEmpty()) AgentNote("No pages found.")
    groups.forEach { (folder, items) ->
      Text(folder.ifEmpty { "Top level" }, style = MaterialTheme.typography.titleMedium)
      if (folder.isNotEmpty() && items.none { it.platform == true }) {
        TextButton({ rename = folder }) { Text("Rename folder") }
      }
      items.forEach { page ->
        AgentCard(page.title.ifBlank { page.slug }, { editing = page.slug }) {
          AgentNote(page.summary)
          if (page.platform == true) AgentBadge("Read only")
        }
      }
    }
  }
  rename?.let { from ->
    var to by remember(from) { mutableStateOf(from) }
    AgentDialog(actions, "Rename folder", { rename = null }) {
      AgentField("Folder name", to) { to = it }
      AgentNote("Use / between folders. Pages in subfolders move too.")
      Button({
        actions.submit("Rename folder", call = { wikiRenameFolder(from, to) }) {
          actions.toast("Moved ${it.moved} pages.")
          rename = null
        }
      }, enabled = to.isNotBlank() && from != to && validWikiFolder(to)) { Text("Rename") }
    }
  }
  editing?.let { slug ->
    val close = { editing = null }
    AgentDialog(actions, if (slug.isEmpty()) "New page" else slug, close, "Close") {
      if (slug.isEmpty()) WikiEditor(actions, null, close)
      else AgentData(actions, slug, { wikiRead(slug) }) { WikiEditor(actions, it, close) }
    }
  }
}

@Composable
private fun WikiEditor(actions: AgentActions, read: WikiReadResult?, close: () -> Unit) {
  val page = read?.page
  if (page?.platform == true) {
    Text(page.title)
    AgentNote(page.summary)
    Text(page.body)
    return
  }
  var title by remember { mutableStateOf(page?.title.orEmpty()) }
  var slug by remember { mutableStateOf(page?.slug.orEmpty()) }
  var folder by remember { mutableStateOf(page?.folder.orEmpty()) }
  var summary by remember { mutableStateOf(page?.summary.orEmpty()) }
  var body by remember { mutableStateOf(page?.body.orEmpty()) }
  AgentField("Title", title) { title = it.take(120) }
  if (read == null) {
    AgentField("Page link name", slug) { slug = it }
    if (!validPageName(slug)) AgentNote("Use lowercase letters, numbers and hyphens, up to 80 characters.")
  }
  AgentField("Folder (optional)", folder) { folder = it }
  if (!validWikiFolder(folder)) AgentNote("Choose up to four folders, each up to 40 characters, outside BokyBot.")
  AgentField("Summary", summary) { summary = it.take(200) }
  AgentField("Page text (Markdown)", body, lines = 6) { body = it }
  AgentNote("${body.length} / 32000")
  Button({
    val input = WikiWriteInput(slug, title.trim(), summary, body, read?.revision, folder)
    actions.submit("Save wiki page", call = { wikiWrite(input) }) { close() }
  }, enabled = title.isNotBlank() && validPageName(slug) && validWikiFolder(folder) && body.length <= 32000) {
    Text("Save page")
  }
  if (read != null) {
    AgentConfirm(actions, "Delete page", "Permanently delete ${read.page.title}?") {
      actions.submit("Delete wiki page", call = { wikiDelete(read.page.slug, read.revision) }) { close() }
    }
  }
}

@Composable
private fun PendingChanges(actions: AgentActions) {
  Text("Wiki", style = MaterialTheme.typography.titleMedium)
  AgentData(actions, load = { wikiPending().writes }) { writes ->
    if (writes.isEmpty()) AgentNote("No wiki changes to review.")
    writes.forEach { proposal ->
      key(proposal.id) {
        var open by remember { mutableStateOf(false) }
        AgentCard(proposal.title, { open = true }) {
          AgentNote("${proposal.kind} · ${proposal.reason} · ${proposal.botId}")
          Text(proposal.preview)
          TextButton({ open = true }) { Text("Review full text") }
        }
        if (open) AgentDialog(actions, proposal.title, { open = false }, "Close") {
          AgentNote(listOfNotNull(proposal.folder, proposal.slug, proposal.summary, proposal.url).joinToString("\n"))
          if (proposal.taintSources.isNotEmpty()) AgentNote(proposal.taintSources.joinToString())
          AgentData(actions, proposal.id, { wikiPendingText(proposal.id) }) { full ->
            Text(full.text)
            Button({
              actions.submit("Approve wiki change", call = { wikiApprove(proposal.id) }) { open = false }
            }) { Text("Approve") }
          }
          AgentConfirm(actions, "Discard", "Discard this proposal?") {
            actions.submit("Discard wiki change", call = { wikiDiscard(proposal.id) }) { open = false }
          }
        }
      }
    }
  }
  Text("Memory", style = MaterialTheme.typography.titleMedium)
  AgentData(actions, load = { memoryPending().writes }) { writes ->
    if (writes.isEmpty()) AgentNote("No memory changes to review.")
    writes.forEach { proposal ->
      key(proposal.id) {
        AgentCard("${proposal.action} · ${proposal.target}") {
          AgentNote("${proposal.botId} · ${proposal.reason} · ${agentDate(proposal.createdAt)}")
          if (proposal.taintSources.isNotEmpty()) AgentNote(proposal.taintSources.joinToString())
          proposal.current?.let { AgentNote("Current"); Text(it) }
          proposal.text?.let { AgentNote("Proposed"); Text(it) }
          AgentRow {
            Button({ actions.submit("Approve memory", call = { memoryApprove(proposal.id) }) }) { Text("Approve") }
            AgentConfirm(actions, "Reject", "Drop this change?") {
              actions.submit("Reject memory", call = { memoryReject(proposal.id) })
            }
          }
        }
      }
    }
  }
}

@Composable
private fun LongTermRecall(actions: AgentActions) {
  var search by remember { mutableStateOf("") }
  var query by remember { mutableStateOf("") }
  var bot by remember { mutableStateOf("") }
  var cursors by remember(query, bot) { mutableStateOf(emptyList<String>()) }
  AgentField("Search memories", search) { search = it.take(200) }
  Button({ query = search.trim(); cursors = emptyList(); actions.refresh() }) { Text("Search") }
  AgentData(actions, Triple(query, bot, cursors), {
    recallList(query.optional(), bot.optional(), cursors.lastOrNull())
  }) { data ->
    val names = data.bots.orEmpty().associate { it.id to it.name }
    if (names.isNotEmpty() || bot.isNotEmpty()) {
      AgentPick("Bot", bot, listOf("") + names.keys, { names[it] ?: it.ifBlank { "All bots" } }) { bot = it }
    }
    AgentNote(when {
      data.provider == null -> "Long-term recall is off."
      !data.editable -> "This service doesn't support editing memories."
      data.memories.isEmpty() -> "No memories found."
      else -> "${data.provider} · ${data.total ?: data.memories.size} memories"
    })
    data.memories.forEach { memory ->
      key(memory.id) {
        var edit by remember { mutableStateOf(false) }
        AgentCard(names[memory.botId] ?: memory.kind) {
          AgentNote(listOfNotNull(memory.createdAt, memory.source).joinToString(" · "))
          Text(memory.content)
          if (data.editable) AgentRow {
            TextButton({ edit = true }) { Text("Edit") }
            AgentConfirm(actions, "Forget", "Permanently forget this memory?") {
              actions.submit("Forget memory", call = { recallForget(memory.id) }) { cursors = emptyList() }
            }
          }
        }
        if (edit) AgentDialog(actions, "Edit memory", { edit = false }) {
          var draft by remember { mutableStateOf(memory.content) }
          AgentField("Memory", draft, lines = 5) { draft = it }
          Button({
            actions.submit("Save memory", call = { recallUpdate(memory.id, draft) }) { edit = false }
          }, enabled = draft.isNotBlank() && draft.length <= 4000) { Text("Save") }
        }
      }
    }
    AgentRow {
      if (cursors.isNotEmpty()) TextButton({ cursors = cursors.dropLast(1) }) { Text("Previous") }
      data.nextCursor?.let { next -> TextButton({ cursors = cursors + next }) { Text("Next") } }
    }
  }
  Text("Saved notes", style = MaterialTheme.typography.titleMedium)
  AgentData(actions, load = { memoryList() }) { docs ->
    MemoryNotes(actions, "About you", docs.user, null, false)
    docs.bots.forEach { botDoc ->
      key(botDoc.botId) {
        MemoryNotes(actions, botDoc.name, MemoryDoc(botDoc.content, botDoc.base), botDoc.botId, botDoc.shared)
      }
    }
  }
}

@Composable
private fun MemoryNotes(actions: AgentActions, name: String, doc: MemoryDoc, botId: String?, shared: Boolean) {
  var open by remember { mutableStateOf(false) }
  AgentCard(name, { open = true }) {
    AgentNote(doc.content.take(120).ifBlank { "No notes yet." })
    if (shared) AgentBadge("Shared · Read only")
  }
  if (open) AgentDialog(actions, name, { open = false }, "Close") {
    if (shared) Text(doc.content)
    else {
      var draft by remember { mutableStateOf(doc.content) }
      AgentField("Notes", draft, lines = 6) { draft = it }
      fun save() {
        actions.submit("Save notes", call = {
          if (botId == null) memorySetUser(doc.base, draft) else memorySetBot(botId, doc.base, draft)
        }) { open = false }
      }
      if (draft.isBlank()) AgentConfirm(actions, "Clear notes", "Remove all notes for $name?") { save() }
      else Button({ save() }) { Text("Save") }
    }
  }
}
