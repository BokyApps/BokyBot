package dev.bokybot.app.node

import dev.bokybot.app.protocol.ErrorCode
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

data class VerifiedToolCall(
  val callId: String,
  val deviceId: String,
  val tool: String,
  val args: JsonObject,
  val risk: String,
  val issuedAt: Long,
  val expiresAt: Long,
  val timeoutMs: Long,
  val sandbox: JsonObject?,
  val bot: String?,
)

sealed interface CallVerifyResult {
  data class Accepted(val call: VerifiedToolCall) : CallVerifyResult

  data class Rejected(val code: Int, val message: String) : CallVerifyResult
}

/**
 * Fail-closed verifier for inbound `tool.call` frames on `/ws/node`.
 *
 * Enforces Ed25519 signature over `toolCallSigningInput(call, sessionId)`, target `deviceId`
 * match, deadline expiry (with 5-minute clock skew matching `packages/node/src/calls.ts`),
 * duplicate/replay `callId` rejection, active tool allowlist, confinement (`CONFINABLE_TOOLS`),
 * and concurrent call limits.
 */
class NodeCallVerifier(
  private val maxConcurrentCalls: Int = 8,
  private val clockSkewMs: Long = 5L * 60_000L,
  private val maxSeenCalls: Int = 10_000,
) {
  companion object {
    val CONFINABLE_TOOLS: Set<String> =
      setOf(
        "sandbox",
        "files_read",
        "files_write",
        "files_edit",
        "files_list",
        "files_glob",
        "files_grep",
        "files_stat",
      )
  }

  private val lock = Any()
  private val running = LinkedHashSet<String>()
  private val seen = LinkedHashMap<String, Long>()

  fun verifyAndAccept(
    params: JsonObject,
    activeTools: Set<String>,
    sessionId: String?,
    hubPublicKey: String?,
    ownDeviceId: String?,
    nowMs: Long,
  ): CallVerifyResult {
    // 1. Signature verification MUST pass before inspecting or acting on any untrusted call.
    if (sessionId.isNullOrEmpty() || hubPublicKey.isNullOrEmpty()) {
      return CallVerifyResult.Rejected(ErrorCode.UNAUTHENTICATED, "tool call session is not authenticated")
    }
    if (!NodeProtocolSigning.verifyToolCallSignature(params, sessionId, hubPublicKey)) {
      return CallVerifyResult.Rejected(ErrorCode.UNAUTHENTICATED, "tool call is not signed")
    }

    // 2. Parse signed fields.
    val callId = str(params, "callId") ?: return invalid("missing callId")
    val deviceId = str(params, "deviceId") ?: return invalid("missing deviceId")
    val tool = str(params, "tool") ?: return invalid("missing tool")
    val args = (params["args"] as? JsonObject) ?: return invalid("missing args")
    val risk = str(params, "risk") ?: return invalid("missing risk")
    val issuedAt = long(params, "issuedAt") ?: return invalid("missing issuedAt")
    val expiresAt = long(params, "expiresAt") ?: return invalid("missing expiresAt")
    val timeoutMs = long(params, "timeoutMs") ?: return invalid("missing timeoutMs")
    if (timeoutMs <= 0L) return invalid("invalid timeoutMs")

    val sandboxElement = params["sandbox"]
    val sandbox =
      when {
        sandboxElement == null || sandboxElement is JsonNull -> null
        sandboxElement is JsonObject -> sandboxElement
        else -> return invalid("invalid sandbox")
      }
    val botElement = params["bot"]
    val bot =
      when {
        botElement == null || botElement is JsonNull -> null
        botElement is JsonPrimitive && botElement.isString -> botElement.content
        else -> return invalid("invalid bot")
      }

    // 3. Target device check.
    if (ownDeviceId.isNullOrEmpty() || deviceId != ownDeviceId) {
      return CallVerifyResult.Rejected(ErrorCode.WRONG_DEVICE, "tool call is addressed to another device")
    }

    // 4. Expiry & replay protection.
    if (nowMs > expiresAt + clockSkewMs) {
      return CallVerifyResult.Rejected(ErrorCode.INVALID_REQUEST, "tool call expired")
    }

    synchronized(lock) {
      forgetExpiredLocked(nowMs)
      if (callId in running) {
        return CallVerifyResult.Rejected(ErrorCode.CONFLICT, "callId is already running")
      }
      if (callId in seen) {
        return CallVerifyResult.Rejected(ErrorCode.CONFLICT, "callId was already used")
      }

      // 5. Active tool check.
      if (tool !in activeTools) {
        return CallVerifyResult.Rejected(ErrorCode.UNKNOWN_TOOL, "unknown tool")
      }

      // 6. Confinement check (SB-03b): confined calls may only use CONFINABLE_TOOLS.
      if (sandbox != null && tool !in CONFINABLE_TOOLS) {
        rememberLocked(callId, expiresAt + clockSkewMs)
        return CallVerifyResult.Rejected(
          ErrorCode.FORBIDDEN,
          "refused: this tool cannot run in a confined call",
        )
      }

      if (running.size >= maxConcurrentCalls) {
        return CallVerifyResult.Rejected(ErrorCode.RATE_LIMITED, "too many concurrent tool calls")
      }

      rememberLocked(callId, expiresAt + clockSkewMs)
      running.add(callId)
    }

    return CallVerifyResult.Accepted(
      VerifiedToolCall(
        callId = callId,
        deviceId = deviceId,
        tool = tool,
        args = args,
        risk = risk,
        issuedAt = issuedAt,
        expiresAt = expiresAt,
        timeoutMs = timeoutMs,
        sandbox = sandbox,
        bot = bot,
      ),
    )
  }

  fun markFinished(callId: String) {
    synchronized(lock) {
      running.remove(callId)
    }
  }

  fun resetForReconnect(stillRunningCallIds: Set<String> = emptySet()) {
    synchronized(lock) {
      running.retainAll(stillRunningCallIds)
      seen.keys.retainAll(stillRunningCallIds)
    }
  }

  private fun forgetExpiredLocked(nowMs: Long) {
    val iter = seen.entries.iterator()
    while (iter.hasNext()) {
      if (iter.next().value < nowMs) iter.remove()
    }
  }

  private fun rememberLocked(callId: String, forgetAfter: Long) {
    seen[callId] = forgetAfter
    while (seen.size > maxSeenCalls) {
      val oldestKey = seen.keys.firstOrNull() ?: break
      seen.remove(oldestKey)
    }
  }

  private fun invalid(msg: String): CallVerifyResult.Rejected =
    CallVerifyResult.Rejected(ErrorCode.INVALID_PARAMS, msg)

  private fun str(obj: JsonObject, key: String): String? =
    (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }

  private fun long(obj: JsonObject, key: String): Long? =
    (obj[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
}
