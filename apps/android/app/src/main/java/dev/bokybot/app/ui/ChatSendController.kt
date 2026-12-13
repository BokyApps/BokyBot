package dev.bokybot.app.ui

import dev.bokybot.app.protocol.ChatSendResult
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.rpc.HubRpcClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Main-thread send state: consume the draft before launching any asynchronous work. */
class ChatSendController(
  private val scope: CoroutineScope,
  private val readText: (String) -> String,
  private val writeText: (String, String) -> Unit,
  private val readUploads: (String) -> List<PendingUpload>,
  private val writeUploads: (String, List<PendingUpload>) -> Unit,
  private val send: suspend (OutgoingMessage) -> ChatSendResult,
  private val onError: (Exception) -> Unit,
  private val canRestore: (String) -> Boolean = { true },
  private val newId: () -> String = { HubRpcClient.newClientMessageId() },
) {
  private val _pending = MutableStateFlow<List<OutgoingMessage>>(emptyList())
  val pending = _pending.asStateFlow()

  fun submit(
    hubId: String,
    composerKey: String,
    conversationId: String?,
    botId: String?,
    onDone: (ChatSendResult?) -> Unit,
  ) {
    // Synchronous guard also covers callbacks delivered before Compose recomposes.
    if (_pending.value.any { it.hubId == hubId && it.composerKey == composerKey && it.sending }) return
    val text = readText(composerKey)
    val uploads = readUploads(composerKey)
    if (uploads.any { it.status == PendingUpload.Status.UPLOADING }) return
    val attachments = uploads.mapNotNull { it.attachment?.id }
    if (text.isBlank() && attachments.isEmpty()) return
    val failed = _pending.value.firstOrNull {
      it.hubId == hubId && it.composerKey == composerKey && it.failed &&
        it.text == text && it.attachmentIds == attachments
    }
    val outgoing = failed ?: OutgoingMessage(
      clientMessageId = newId(),
      hubId = hubId,
      composerKey = composerKey,
      conversationId = conversationId,
      botId = botId,
      text = text,
      uploads = uploads,
    )
    writeText(composerKey, "")
    writeUploads(composerKey, emptyList())
    dispatch(outgoing, onDone)
  }

  fun retry(clientMessageId: String, onDone: (ChatSendResult?) -> Unit) {
    val outgoing = _pending.value.firstOrNull { it.clientMessageId == clientMessageId && it.failed } ?: return
    if (_pending.value.any { it.hubId == outgoing.hubId && it.composerKey == outgoing.composerKey && it.sending }) return
    // Clear only the restored original; keep anything typed or attached since the failure.
    if (readText(outgoing.composerKey) == outgoing.text &&
      readUploads(outgoing.composerKey).mapNotNull { it.attachment?.id } == outgoing.attachmentIds
    ) {
      writeText(outgoing.composerKey, "")
      writeUploads(outgoing.composerKey, emptyList())
    }
    dispatch(outgoing, onDone)
  }

  fun reconcile(hubId: String, messages: Collection<Message>) {
    val ids = messages.mapTo(HashSet()) { it.id }
    val clientIds = messages.mapNotNullTo(HashSet()) { it.clientMessageId }
    val confirmed = _pending.value.filter {
      it.hubId == hubId && (it.result?.messageId in ids || it.clientMessageId in clientIds)
    }
    for (outgoing in confirmed) {
      if (outgoing.failed && canRestore(hubId) && readText(outgoing.composerKey) == outgoing.text &&
        readUploads(outgoing.composerKey).mapNotNull { it.attachment?.id } == outgoing.attachmentIds
      ) {
        writeText(outgoing.composerKey, "")
        writeUploads(outgoing.composerKey, emptyList())
      }
    }
    _pending.value = _pending.value - confirmed.toSet()
  }

  private fun dispatch(outgoing: OutgoingMessage, onDone: (ChatSendResult?) -> Unit) {
    val sending = outgoing.copy(sending = true, failed = false)
    _pending.value = _pending.value.filterNot { it.clientMessageId == outgoing.clientMessageId } + sending
    scope.launch {
      try {
        val result = send(sending)
        replaceIfPending(sending.copy(sending = false, result = result))
        onDone(result)
      } catch (e: CancellationException) {
        throw e
      } catch (e: Exception) {
        // A message event can confirm acceptance even if its RPC response was lost.
        if (_pending.value.none { it.clientMessageId == sending.clientMessageId }) return@launch
        replaceIfPending(sending.copy(sending = false, failed = true))
        if (canRestore(sending.hubId) && readText(sending.composerKey).isEmpty() && readUploads(sending.composerKey).isEmpty()) {
          writeText(sending.composerKey, sending.text)
          writeUploads(sending.composerKey, sending.uploads)
        }
        onError(e)
        onDone(null)
      }
    }
  }

  private fun replaceIfPending(message: OutgoingMessage) {
    _pending.value = _pending.value.map { if (it.clientMessageId == message.clientMessageId) message else it }
  }
}

data class OutgoingMessage(
  val clientMessageId: String,
  val hubId: String,
  val composerKey: String,
  val conversationId: String?,
  val botId: String?,
  val text: String,
  val uploads: List<PendingUpload>,
  val createdAt: Long = System.currentTimeMillis(),
  val sending: Boolean = true,
  val failed: Boolean = false,
  val result: ChatSendResult? = null,
) {
  val attachmentIds: List<String> get() = uploads.mapNotNull { it.attachment?.id }
}

/** A bot's first conversation may appear while the user is already typing the next draft. */
fun chatComposerKey(initialConversationId: String?, initialBotId: String?): String =
  initialConversationId ?: "bot:${initialBotId ?: "default"}"
