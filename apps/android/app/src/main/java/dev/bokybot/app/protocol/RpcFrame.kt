package dev.bokybot.app.protocol

import dev.bokybot.app.core.JsonDepth
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

object ProtocolLimits {
  const val PROTOCOL_VERSION = 0
  const val PRE_AUTH_FRAME_BYTES = 16_384
  const val FRAME_BYTES = 1_048_576
  const val JSON_DEPTH = 32
  const val MAX_METHOD_LEN = 64
  const val MAX_ID_LEN = 64
  const val MAX_ERROR_MESSAGE_LEN = 1000
}

object ErrorCode {
  const val PARSE_ERROR = -32700
  const val INVALID_REQUEST = -32600
  const val METHOD_NOT_FOUND = -32601
  const val INVALID_PARAMS = -32602
  const val INTERNAL = -32603

  const val UNAUTHENTICATED = -32000
  const val FORBIDDEN = -32001
  const val NOT_FOUND = -32002
  const val RATE_LIMITED = -32003
  const val PAYLOAD_TOO_LARGE = -32004
  const val CURSOR_EXPIRED = -32005
  const val CONFLICT = -32006
  const val UNSUPPORTED_VERSION = -32007
  const val UNKNOWN_TOOL = -32008
  const val WRONG_DEVICE = -32009
  const val REAUTH_REQUIRED = -32010
  const val PERMISSION_DENIED = -32011
}

data class RpcErrorPayload(
  val code: Int,
  val message: String,
  val data: JsonElement? = null,
)

sealed interface RpcInboundFrame {
  data class Request(
    val id: JsonPrimitive,
    val method: String,
    val params: JsonObject,
  ) : RpcInboundFrame

  data class Notification(
    val method: String,
    val params: JsonObject,
  ) : RpcInboundFrame

  data class SuccessResponse(
    val id: JsonPrimitive,
    val result: JsonObject,
  ) : RpcInboundFrame

  data class ErrorResponse(
    val id: JsonPrimitive?,
    val error: RpcErrorPayload,
  ) : RpcInboundFrame

  data object Invalid : RpcInboundFrame
}

/**
 * JSON-RPC 2.0 wire codec matching `packages/protocol/src/rpc.ts`.
 *
 * Enforces frame UTF-8 byte caps, max container depth 32, `__proto__` rejection,
 * single-object frames (no JSON arrays/batches), and strict JSON-RPC 2.0 envelope rules.
 */
object RpcFrameCodec {
  val JsonFormat = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
  }

  private const val MAX_SAFE_INT = 9_007_199_254_740_991L

  fun encodeRequest(
    id: Long,
    method: String,
    params: JsonObject = JsonObject(emptyMap()),
  ): String =
    buildJsonObject {
      put("jsonrpc", "2.0")
      put("id", id)
      put("method", method)
      put("params", params)
    }.toString()

  fun encodeResult(
    id: JsonPrimitive,
    result: JsonObject = JsonObject(emptyMap()),
  ): String =
    buildJsonObject {
      put("jsonrpc", "2.0")
      put("id", id)
      put("result", result)
    }.toString()

  fun encodeError(
    id: JsonPrimitive?,
    code: Int,
    message: String,
  ): String =
    buildJsonObject {
      put("jsonrpc", "2.0")
      put("id", id ?: JsonNull)
      put(
        "error",
        buildJsonObject {
          put("code", code)
          put("message", message.take(ProtocolLimits.MAX_ERROR_MESSAGE_LEN))
        },
      )
    }.toString()

  fun idKey(id: JsonPrimitive): String =
    if (id.isString) "s:${id.content}" else "n:${id.content}"

  fun decode(text: String, maxBytes: Int): RpcInboundFrame {
    if (text.isEmpty() || text.toByteArray(Charsets.UTF_8).size > maxBytes) {
      return RpcInboundFrame.Invalid
    }
    if (!JsonDepth.within(text, ProtocolLimits.JSON_DEPTH)) {
      return RpcInboundFrame.Invalid
    }
    val element =
      try {
        JsonFormat.parseToJsonElement(text)
      } catch (_: Exception) {
        return RpcInboundFrame.Invalid
      }
    val obj = element as? JsonObject ?: return RpcInboundFrame.Invalid
    if (containsProtoKey(obj)) return RpcInboundFrame.Invalid
    val jsonrpc = (obj["jsonrpc"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    if (jsonrpc != "2.0") return RpcInboundFrame.Invalid

    val hasMethod = obj.containsKey("method")
    val hasResult = obj.containsKey("result")
    val hasError = obj.containsKey("error")
    val hasId = obj.containsKey("id")

    if (hasMethod) {
      if (hasResult || hasError) return RpcInboundFrame.Invalid
      val method =
        (obj["method"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
          ?: return RpcInboundFrame.Invalid
      if (method.isEmpty() || method.length > ProtocolLimits.MAX_METHOD_LEN) {
        return RpcInboundFrame.Invalid
      }
      val params =
        if (!obj.containsKey("params")) {
          JsonObject(emptyMap())
        } else {
          obj["params"] as? JsonObject ?: return RpcInboundFrame.Invalid
        }
      if (!hasId) return RpcInboundFrame.Notification(method, params)
      val id = validRpcId(obj["id"]) ?: return RpcInboundFrame.Invalid
      return RpcInboundFrame.Request(id, method, params)
    }

    if (!hasId) return RpcInboundFrame.Invalid
    if (hasResult && hasError) return RpcInboundFrame.Invalid

    if (hasResult) {
      val id = validRpcId(obj["id"]) ?: return RpcInboundFrame.Invalid
      val result = obj["result"] as? JsonObject ?: return RpcInboundFrame.Invalid
      return RpcInboundFrame.SuccessResponse(id, result)
    }

    if (hasError) {
      val rawId = obj["id"]
      val id =
        if (rawId is JsonNull) {
          null
        } else {
          validRpcId(rawId) ?: return RpcInboundFrame.Invalid
        }
      val errorObj = obj["error"] as? JsonObject ?: return RpcInboundFrame.Invalid
      val code =
        (errorObj["code"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
          ?: return RpcInboundFrame.Invalid
      val msg =
        (errorObj["message"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
          ?: return RpcInboundFrame.Invalid
      return RpcInboundFrame.ErrorResponse(
        id = id,
        error = RpcErrorPayload(
          code = code,
          message = msg.take(ProtocolLimits.MAX_ERROR_MESSAGE_LEN),
          data = errorObj["data"],
        ),
      )
    }

    return RpcInboundFrame.Invalid
  }

  private fun validRpcId(element: JsonElement?): JsonPrimitive? {
    val prim = element as? JsonPrimitive ?: return null
    if (prim is JsonNull) return null
    if (prim.isString) {
      val s = prim.content
      return prim.takeIf { s.isNotEmpty() && s.length <= ProtocolLimits.MAX_ID_LEN }
    }
    if (prim.content == "true" || prim.content == "false") return null
    val num = prim.longOrNull ?: return null
    // Reject decimal notation like "1.0" if present.
    if (prim.content.contains('.') || prim.content.contains('e', ignoreCase = true)) return null
    return prim.takeIf { num in 0L..MAX_SAFE_INT }
  }

  private fun containsProtoKey(root: JsonElement): Boolean {
    val stack = ArrayDeque<JsonElement>()
    stack.addLast(root)
    while (stack.isNotEmpty()) {
      when (val current = stack.removeLast()) {
        is JsonObject -> {
          if (current.containsKey("__proto__")) return true
          for (value in current.values) {
            if (value is JsonObject || value is JsonArray) stack.addLast(value)
          }
        }
        is JsonArray -> {
          for (item in current) {
            if (item is JsonObject || item is JsonArray) stack.addLast(item)
          }
        }
        else -> Unit
      }
    }
    return false
  }
}
