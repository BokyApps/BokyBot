package dev.bokybot.app.ui.wiki

import dev.bokybot.app.protocol.WikiPageView
import dev.bokybot.app.protocol.WikiPendingWrite
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.HubSettingsRpcClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class WikiStateTest {
  @Test
  fun `WikiDraft auto-generates slug from title until manually customized`() {
    val initial = WikiDraft.forNew(folder = "Projects")
    assertTrue(initial.isNew)
    assertFalse(initial.slugCustomized)

    val titled = initial.withTitle("Home Server Notes")
    assertEquals("home-server-notes", titled.slug)
    assertEquals("home-server-notes", titled.resolvedSlug())

    val retitled = titled.withTitle("Home Lab")
    assertEquals("home-lab", retitled.slug)

    val manual = retitled.withManualSlug("custom-lab")
    assertTrue(manual.slugCustomized)
    assertEquals("custom-lab", manual.resolvedSlug())

    val afterTitleChange = manual.withTitle("Completely New Title")
    assertEquals("custom-lab", afterTitleChange.slug)
    assertEquals("custom-lab", afterTitleChange.resolvedSlug())
  }

  @Test
  fun `WikiDraft detects dirty changes and validates bounds`() {
    val initial = WikiDraft.forNew(slug = "todo", title = "Todo", folder = "Work")
    assertTrue(initial.slugCustomized)
    assertFalse(initial.isDirty(initial))
    assertNull(initial.validationError())

    assertTrue(initial.copy(body = "Hello").isDirty(initial))
    assertTrue(initial.copy(folder = "").isDirty(initial))

    assertNotNull(WikiDraft.forNew(title = "").validationError())
    assertNotNull(WikiDraft.forNew(title = "!!!").validationError())
    assertNotNull(WikiDraft.forNew(slug = "Bad_Slug", title = "Valid Title").validationError())
    assertNotNull(WikiDraft.forNew(title = "Valid", folder = "BokyBot/Docs").validationError())
    assertNotNull(WikiDraft.forNew(title = "Valid").copy(summary = "x".repeat(201)).validationError())
    assertNotNull(WikiDraft.forNew(title = "Valid").copy(body = "x".repeat(32_001)).validationError())

    val input = initial.copy(title = "  Todo  ", summary = "  Daily list  ", folder = "  ").toWriteInput()
    assertEquals("todo", input.slug)
    assertEquals("Todo", input.title)
    assertEquals("Daily list", input.summary)
    assertEquals("", input.folder)
    assertNull(input.base)
  }

  @Test
  fun `WikiDraft for existing page locks slug and carries base revision`() {
    val rev = "sha256:" + "a".repeat(64)
    val page =
      WikiPageView(
        slug = "home",
        title = "Home",
        summary = "Start here",
        folder = "General",
        body = "Hello [[projects]]",
      )
    val draft = WikiDraft.forExisting(page, rev)
    assertFalse(draft.isNew)
    assertEquals("home", draft.resolvedSlug())
    assertEquals("home", draft.withManualSlug("other").resolvedSlug())
    assertEquals("home", draft.withTitle("Updated Home").resolvedSlug())
    assertEquals(rev, draft.toWriteInput().base)
  }

  @Test
  fun `WikiHistoryStack pushes, deduplicates, pops, and removes deleted slugs`() {
    val empty = WikiHistoryStack()
    assertNull(empty.current)
    assertFalse(empty.canPop)

    val s1 = empty.push("home").push("home").push("projects").push("bokyapps")
    assertEquals(listOf("home", "projects", "bokyapps"), s1.entries)
    assertEquals("bokyapps", s1.current)
    assertTrue(s1.canPop)

    val s2 = s1.pop()
    assertEquals("projects", s2.current)
    assertEquals(empty, empty.push("only").pop())

    val withRepeat = WikiHistoryStack(listOf("home", "deleted", "home"))
    assertEquals(listOf("home"), withRepeat.removeSlug("deleted").entries)
    assertEquals(emptyList<String>(), s1.clear().entries)
  }

  @Test
  fun `pending wiki heading and reason match web parity`() {
    val write =
      WikiPendingWrite(
        id = "wwr_123456",
        botId = "bot_123456",
        kind = "write",
        reason = "tainted",
        slug = "server",
        title = "Home Server",
        preview = "Body",
        length = 4,
      )
    assertEquals("Home Server", pendingWikiHeading(write))
    assertTrue(pendingWikiReason(write).contains("outside your chat"))

    val ingest = write.copy(kind = "ingest", reason = "unattended", title = "Release Notes")
    assertEquals("New source: Release Notes", pendingWikiHeading(ingest))
    assertTrue(pendingWikiReason(ingest).contains("nobody was watching"))
  }

  private fun pageMetaJson(slug: String, title: String, folder: String? = null) =
    buildJsonObject {
      put("slug", slug)
      put("title", title)
      put("summary", "")
      put("updated", "2026-12-15")
      if (folder != null) put("folder", folder)
    }

  private fun pendingWriteJson(id: String, slug: String = "home") =
    buildJsonObject {
      put("id", id)
      put("botId", "bot_123456")
      put("kind", "write")
      put("reason", "tainted")
      put("taintSources", JsonArray(listOf(JsonPrimitive("web"))))
      put("slug", slug)
      put("title", "Proposed $slug")
      put("preview", "Preview")
      put("length", 7)
      put("createdAt", 1_700_000_000_000L)
    }

  @Test
  fun `WikiController clears private data on AuthRequired, Closed, and account switch and drops stale RPCs`() = runTest {
    val rev = "sha256:" + "a".repeat(64)
    val delayedRead = CompletableDeferred<JsonObject>()
    val client =
      HubSettingsRpcClient { method, _ ->
        when (method) {
          "wiki.list" -> buildJsonObject { put("pages", JsonArray(listOf(pageMetaJson("secret", "Secret Note", "Private")))) }
          "wiki.pending" -> buildJsonObject { put("writes", JsonArray(listOf(pendingWriteJson("wwr_123456", "secret")))) }
          "wiki.read" -> delayedRead.await()
          else -> JsonObject(emptyMap())
        }
      }

    val controller = WikiController(scope = this, rpcProvider = { client })
    controller.syncSession(hubId = "hub_1", userId = "usr_1", connectionState = ConnectionState.Live)
    advanceUntilIdle()

    assertEquals(1, controller.state.value.pages?.size)
    assertEquals(1, controller.pendingCount)

    // Open a draft + local folder, then trigger an in-flight read and lose auth.
    controller.addLocalFolder("LocalSecret")
    controller.openNewPageEditor(title = "Draft")
    controller.updateDraft((controller.state.value.pane as WikiPane.Edit).draft.copy(body = "Top secret"))
    assertTrue(controller.hasUnsavedDraft)

    controller.openWikiPage("secret")
    controller.syncSession(hubId = "hub_1", userId = "usr_1", connectionState = ConnectionState.AuthRequired("expired"))

    assertNull(controller.state.value.pages)
    assertEquals(0, controller.pendingCount)
    assertEquals(WikiPane.Browse, controller.state.value.pane)
    assertTrue(controller.state.value.extraFolders.isEmpty())
    assertFalse(controller.hasUnsavedDraft)
    assertFalse(controller.state.value.isLive)

    // Stale read completing after sign-out must NOT repopulate private data.
    delayedRead.complete(
      buildJsonObject {
        putJsonObject("page") {
          put("slug", "secret")
          put("title", "Secret Note")
          put("summary", "")
          put("updated", "2026-12-15")
          put("body", "Leaked")
          put("sources", JsonArray(emptyList()))
        }
        put("revision", rev)
      },
    )
    advanceUntilIdle()
    assertEquals(WikiPane.Browse, controller.state.value.pane)
    assertNull(controller.state.value.pages)

    // Re-authenticate as usr_1, then switch to usr_2 on the same hub: usr_1 data must clear immediately.
    controller.syncSession(hubId = "hub_1", userId = "usr_1", connectionState = ConnectionState.Live)
    advanceUntilIdle()
    assertEquals(1, controller.state.value.pages?.size)
    controller.syncSession(hubId = "hub_1", userId = "usr_2", connectionState = ConnectionState.Connecting)
    assertNull(controller.state.value.pages)
    assertEquals(0, controller.pendingCount)
    assertEquals(WikiPane.Browse, controller.state.value.pane)

    // Closed connection also wipes state.
    controller.syncSession(hubId = "hub_1", userId = "usr_2", connectionState = ConnectionState.Live)
    advanceUntilIdle()
    assertEquals(1, controller.state.value.pages?.size)
    controller.syncSession(hubId = "hub_1", userId = "usr_2", connectionState = ConnectionState.Closed)
    assertNull(controller.state.value.pages)
    assertEquals(0, controller.pendingCount)
  }

  @Test
  fun `WikiController preserves draft during transient reconnect while disabling mutations`() = runTest {
    val writesSent = mutableListOf<String>()
    val client =
      HubSettingsRpcClient { method, _ ->
        when (method) {
          "wiki.list" -> buildJsonObject { put("pages", JsonArray(emptyList())) }
          "wiki.pending" -> buildJsonObject { put("writes", JsonArray(emptyList())) }
          "wiki.write" -> {
            writesSent += method
            buildJsonObject {
              put("slug", "draft")
              put("revision", "sha256:" + "0".repeat(64))
              put("created", true)
            }
          }
          else -> JsonObject(emptyMap())
        }
      }

    val controller = WikiController(scope = this, rpcProvider = { client })
    controller.syncSession(hubId = "hub_1", userId = "usr_1", connectionState = ConnectionState.Live)
    advanceUntilIdle()

    controller.openNewPageEditor(title = "Draft")
    controller.updateDraft((controller.state.value.pane as WikiPane.Edit).draft.copy(body = "Unsaved text"))
    assertTrue(controller.hasUnsavedDraft)

    // Transient disconnect keeps draft intact, but blocks mutations.
    controller.syncSession(hubId = "hub_1", userId = "usr_1", connectionState = ConnectionState.Reconnecting(attempt = 1, retryAtMs = 1_000L))
    assertFalse(controller.state.value.isLive)
    assertTrue(controller.hasUnsavedDraft)
    controller.saveActiveDraft()
    advanceUntilIdle()
    assertTrue("Mutations must be blocked while not Live", writesSent.isEmpty())
  }

  @Test
  fun `WikiController completes deletion bookkeeping even when user navigates away mid-delete`() = runTest {
    val rev = "sha256:" + "b".repeat(64)
    val deleteGate = CompletableDeferred<JsonObject>()
    var listCalls = 0
    val client =
      HubSettingsRpcClient { method, params ->
        when (method) {
          "wiki.list" -> {
            listCalls += 1
            val pages =
              if (listCalls == 1) listOf(pageMetaJson("old-page", "Old"), pageMetaJson("other-page", "Other"))
              else listOf(pageMetaJson("other-page", "Other"))
            buildJsonObject { put("pages", JsonArray(pages)) }
          }
          "wiki.pending" -> buildJsonObject { put("writes", JsonArray(emptyList())) }
          "wiki.read" -> {
            val slug = params["slug"]!!.jsonPrimitive.content
            buildJsonObject {
              putJsonObject("page") {
                put("slug", slug)
                put("title", slug)
                put("summary", "")
                put("updated", "2026-12-15")
                put("body", "Body for $slug")
                put("sources", JsonArray(emptyList()))
              }
              put("revision", rev)
            }
          }
          "wiki.delete" -> deleteGate.await()
          else -> JsonObject(emptyMap())
        }
      }

    val controller = WikiController(scope = this, rpcProvider = { client })
    controller.syncSession(hubId = "hub_1", userId = "usr_1", connectionState = ConnectionState.Live)
    advanceUntilIdle()

    controller.openWikiPage("old-page")
    advanceUntilIdle()
    controller.deletePage("old-page", rev)

    // Navigate to another page while deletion is still in flight.
    controller.openWikiPage("other-page")
    advanceUntilIdle()
    assertEquals("other-page", (controller.state.value.pane as WikiPane.Read).slug)

    deleteGate.complete(buildJsonObject { put("ok", true) })
    advanceUntilIdle()

    // Bookkeeping succeeded: old-page gone from pages and history, refresh ran, active pane stayed on other-page.
    assertEquals(listOf("other-page"), controller.state.value.pages?.map { it.slug })
    assertEquals(listOf("other-page"), controller.state.value.history.entries)
    assertEquals("other-page", (controller.state.value.pane as WikiPane.Read).slug)
    assertTrue(listCalls >= 2)
  }

  @Test
  fun `WikiController pendingGeneration prevents stale wikiPending from restoring a discarded proposal`() = runTest {
    val stalePendingGate = CompletableDeferred<JsonObject>()
    var pendingCall = 0
    val client =
      HubSettingsRpcClient { method, _ ->
        when (method) {
          "wiki.list" -> buildJsonObject { put("pages", JsonArray(emptyList())) }
          "wiki.pending" -> {
            pendingCall += 1
            if (pendingCall == 1) {
              buildJsonObject { put("writes", JsonArray(listOf(pendingWriteJson("wwr_123456")))) }
            } else {
              stalePendingGate.await()
            }
          }
          "wiki.discard" -> buildJsonObject { put("discarded", true) }
          else -> JsonObject(emptyMap())
        }
      }

    val controller = WikiController(scope = this, rpcProvider = { client })
    controller.syncSession(hubId = "hub_1", userId = "usr_1", connectionState = ConnectionState.Live)
    advanceUntilIdle()
    assertEquals(1, controller.pendingCount)
    val proposal = controller.state.value.pendingWrites.single()

    // Start a slow refreshPending(), then discard the proposal before that refresh returns.
    controller.refreshPending()
    controller.decidePendingWrite(proposal, approve = false)
    advanceUntilIdle()
    assertEquals(0, controller.pendingCount)

    // Now the earlier slow wiki.pending reply arrives containing wwr_123456: it must be dropped!
    stalePendingGate.complete(buildJsonObject { put("writes", JsonArray(listOf(pendingWriteJson("wwr_123456")))) })
    advanceUntilIdle()
    assertEquals(0, controller.pendingCount)
    assertTrue(controller.state.value.pendingWrites.isEmpty())
  }
}
