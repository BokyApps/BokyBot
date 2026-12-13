package dev.bokybot.app.ui

import dev.bokybot.app.protocol.Attachment
import dev.bokybot.app.protocol.ChatSendResult
import dev.bokybot.app.protocol.Message
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ChatSendControllerTest {
  private val result = ChatSendResult("cnv_main", "msg_sent", "run_sent")

  private class Fixture(scope: TestScope) {
    var text = "Hello"
    var uploads = emptyList<PendingUpload>()
    val calls = mutableListOf<OutgoingMessage>()
    var response = CompletableDeferred<ChatSendResult>()
    var errors = 0
    var completions = 0
    var id = 0
    val controller = ChatSendController(
      scope = scope,
      readText = { text },
      writeText = { _, value -> text = value },
      readUploads = { uploads },
      writeUploads = { _, value -> uploads = value },
      send = { calls.add(it); response.await() },
      onError = { errors++ },
      newId = { "client_${++id}" },
    )
    fun submit() = controller.submit("hub", "cnv_main", "cnv_main", "bot") { completions++ }
  }

  @Test
  fun `clears synchronously and rejects double taps before launching RPC`() = runTest {
    val f = Fixture(this)
    f.submit()
    assertEquals("", f.text)
    assertEquals(1, f.controller.pending.value.size)
    assertTrue(f.controller.pending.value.single().sending)
    assertTrue(f.calls.isEmpty()) // no coroutine or RPC needs to run for immediate feedback
    f.submit()
    runCurrent()
    assertEquals(1, f.calls.size)
    f.text = "Next draft"
    f.response.complete(result)
    runCurrent()
    assertEquals("Next draft", f.text)
    assertEquals(result, f.controller.pending.value.single().result)
    f.controller.reconcile("hub", listOf(Message(id = result.messageId, conversationId = result.conversationId, role = "user")))
    assertTrue(f.controller.pending.value.isEmpty())
  }

  @Test
  fun `failure restores draft and Retry keeps logical id`() = runTest {
    val f = Fixture(this)
    f.submit()
    runCurrent()
    f.response.completeExceptionally(Exception("lost ack"))
    runCurrent()
    assertEquals("Hello", f.text)
    assertTrue(f.controller.pending.value.single().failed)
    val original = f.calls.single().clientMessageId
    f.response = CompletableDeferred()
    f.controller.retry(original) { f.completions++ }
    assertEquals("", f.text)
    f.controller.retry(original) { fail("double retry") }
    runCurrent()
    assertEquals(listOf(original, original), f.calls.map { it.clientMessageId })
    f.response.complete(result)
    runCurrent()
  }

  @Test
  fun `sending restored draft reuses id without requiring bubble Retry`() = runTest {
    val f = Fixture(this)
    f.submit()
    runCurrent()
    f.response.completeExceptionally(Exception("offline"))
    runCurrent()
    f.response = CompletableDeferred()
    f.submit()
    runCurrent()
    assertEquals(1, f.calls.map { it.clientMessageId }.distinct().size)
    f.response.complete(result)
    runCurrent()
  }

  @Test
  fun `failure preserves new draft and Retry never consumes it`() = runTest {
    val f = Fixture(this)
    f.submit()
    runCurrent()
    f.text = "Keep typing"
    f.response.completeExceptionally(Exception("offline"))
    runCurrent()
    assertEquals("Keep typing", f.text)
    f.response = CompletableDeferred()
    f.controller.retry(f.calls.single().clientMessageId) {}
    assertEquals("Keep typing", f.text)
    runCurrent()
    assertEquals("Hello", f.calls.last().text)
    f.response.complete(result)
    runCurrent()
  }

  @Test
  fun `event before lost ack confirms pending send and prevents draft restoration`() = runTest {
    val f = Fixture(this)
    f.submit()
    runCurrent()
    val id = f.calls.single().clientMessageId
    val message = Message(id = "msg_sent", clientMessageId = id, conversationId = "cnv_main", role = "user")
    f.controller.reconcile("other-hub", listOf(message))
    assertEquals(1, f.controller.pending.value.size)
    f.controller.reconcile("hub", listOf(message))
    assertTrue(f.controller.pending.value.isEmpty())
    f.response.completeExceptionally(Exception("lost ack"))
    runCurrent()
    assertEquals("", f.text)
    assertEquals(0, f.errors)
  }

  @Test
  fun `late acceptance clears only the restored original`() = runTest {
    val f = Fixture(this)
    f.submit()
    runCurrent()
    f.response.completeExceptionally(Exception("lost ack"))
    runCurrent()
    assertEquals("Hello", f.text)
    f.controller.reconcile("hub", listOf(Message(id = "msg_sent", clientMessageId = f.calls.single().clientMessageId,
      conversationId = "cnv_main", role = "user")))
    assertEquals("", f.text)
  }
  @Test
  fun `attachment-only send clears immediately restores on failure and retains id on Retry`() = runTest {
    val f = Fixture(this)
    f.text = ""
    val upload = PendingUpload(
      localId = "upload_local", composerKey = "cnv_main", name = "image.png", mime = "image/png",
      sizeBytes = 10L, status = PendingUpload.Status.UPLOADING,
    )
    f.uploads = listOf(upload)
    f.submit()
    assertTrue(f.controller.pending.value.isEmpty())
    f.uploads = listOf(upload.copy(status = PendingUpload.Status.UPLOADED,
      attachment = Attachment("att_image", "image/png", 10L, "image.png")))
    val originalUploads = f.uploads
    f.submit()
    assertTrue(f.uploads.isEmpty())
    f.submit()
    runCurrent()
    assertEquals(1, f.calls.size)
    assertEquals(listOf("att_image"), f.calls.single().attachmentIds)
    f.response.completeExceptionally(Exception("offline"))
    runCurrent()
    assertEquals(originalUploads, f.uploads)
    f.response = CompletableDeferred()
    f.controller.retry(f.calls.single().clientMessageId) {}
    assertTrue(f.uploads.isEmpty())
    runCurrent()
    assertEquals(f.calls[0].clientMessageId, f.calls[1].clientMessageId)
    assertEquals(f.calls[0].attachmentIds, f.calls[1].attachmentIds)
    f.response.complete(result)
    runCurrent()
  }

  @Test
  fun `first conversation acknowledgment keeps the next draft at the visible route key`() = runTest {
    val key = chatComposerKey(null, "bot")
    val texts = mutableMapOf(key to "First message")
    val response = CompletableDeferred<ChatSendResult>()
    val controller = ChatSendController(
      scope = this,
      readText = { texts[it].orEmpty() },
      writeText = { k, value -> texts[k] = value },
      readUploads = { emptyList() },
      writeUploads = { _, _ -> },
      send = { response.await() },
      onError = { fail(it.message) },
    )
    var resolvedConversation: String? = null
    controller.submit("hub", key, null, "bot") { resolvedConversation = it?.conversationId }
    texts[key] = "Second draft"
    runCurrent()
    response.complete(result)
    runCurrent()
    assertEquals("cnv_main", resolvedConversation)
    // ChatScreen still derives this from its initial route, not the resolved RPC id.
    assertEquals(key, chatComposerKey(null, "bot"))
    assertEquals("Second draft", texts[key])
    assertEquals("cnv_main", chatComposerKey("cnv_main", "bot"))
  }

}
