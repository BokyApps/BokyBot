package dev.bokybot.app.protocol

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RpcFrameCodecTest {
  @Test
  fun `encodes and decodes requests, notifications, success and error responses`() {
    val req = RpcFrameCodec.encodeRequest(1L, "client.hello", buildJsonObject { put("protocolVersion", 0) })
    val decodedReq = RpcFrameCodec.decode(req, ProtocolLimits.PRE_AUTH_FRAME_BYTES)
    assertTrue(decodedReq is RpcInboundFrame.Request)
    decodedReq as RpcInboundFrame.Request
    assertEquals("client.hello", decodedReq.method)
    assertEquals("1", decodedReq.id.content)

    val notif = """{"jsonrpc":"2.0","method":"event","params":{"seq":1,"ts":100,"type":"task.deleted","data":{"taskId":"tsk_123456"}}}"""
    val decodedNotif = RpcFrameCodec.decode(notif, ProtocolLimits.FRAME_BYTES)
    assertTrue(decodedNotif is RpcInboundFrame.Notification)

    val ok = """{"jsonrpc":"2.0","id":7,"result":{"headSeq":42}}"""
    val decodedOk = RpcFrameCodec.decode(ok, ProtocolLimits.FRAME_BYTES)
    assertTrue(decodedOk is RpcInboundFrame.SuccessResponse)

    val err = """{"jsonrpc":"2.0","id":7,"error":{"code":-32005,"message":"cursor expired"}}"""
    val decodedErr = RpcFrameCodec.decode(err, ProtocolLimits.FRAME_BYTES)
    assertTrue(decodedErr is RpcInboundFrame.ErrorResponse)
    decodedErr as RpcInboundFrame.ErrorResponse
    assertEquals(ErrorCode.CURSOR_EXPIRED, decodedErr.error.code)
  }

  @Test
  fun `rejects oversized frames, deep nesting, proto keys, batches, and malformed envelopes`() {
    val big = """{"jsonrpc":"2.0","id":1,"result":{"pad":"${"x".repeat(ProtocolLimits.PRE_AUTH_FRAME_BYTES)}"}}"""
    assertEquals(RpcInboundFrame.Invalid, RpcFrameCodec.decode(big, ProtocolLimits.PRE_AUTH_FRAME_BYTES))
    assertTrue(RpcFrameCodec.decode(big, ProtocolLimits.FRAME_BYTES) is RpcInboundFrame.SuccessResponse)

    val deep = """{"jsonrpc":"2.0","id":1,"result":{"x":${"[".repeat(32)}${"]".repeat(32)}}}"""
    assertEquals(RpcInboundFrame.Invalid, RpcFrameCodec.decode(deep, ProtocolLimits.FRAME_BYTES))

    val proto = """{"jsonrpc":"2.0","id":1,"result":{"nested":{"__proto__":{"polluted":true}}}}"""
    assertEquals(RpcInboundFrame.Invalid, RpcFrameCodec.decode(proto, ProtocolLimits.FRAME_BYTES))

    val batch = """[{"jsonrpc":"2.0","id":1,"method":"ping"}]"""
    assertEquals(RpcInboundFrame.Invalid, RpcFrameCodec.decode(batch, ProtocolLimits.FRAME_BYTES))

    val both = """{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-1,"message":"x"}}"""
    assertEquals(RpcInboundFrame.Invalid, RpcFrameCodec.decode(both, ProtocolLimits.FRAME_BYTES))

    val wrongVersion = """{"jsonrpc":"1.0","id":1,"method":"ping"}"""
    assertEquals(RpcInboundFrame.Invalid, RpcFrameCodec.decode(wrongVersion, ProtocolLimits.FRAME_BYTES))

    // Null id is valid only on error response, never on success response.
    val nullSuccess = """{"jsonrpc":"2.0","id":null,"result":{}}"""
    assertEquals(RpcInboundFrame.Invalid, RpcFrameCodec.decode(nullSuccess, ProtocolLimits.FRAME_BYTES))

    val nullError = """{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse"}}"""
    val decodedNullErr = RpcFrameCodec.decode(nullError, ProtocolLimits.FRAME_BYTES)
    assertTrue(decodedNullErr is RpcInboundFrame.ErrorResponse)
    assertEquals(null, (decodedNullErr as RpcInboundFrame.ErrorResponse).id)
    assertEquals("""{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"bad"}}""", RpcFrameCodec.encodeError(null, -32700, "bad"))
    assertEquals("s:abc", RpcFrameCodec.idKey(JsonPrimitive("abc")))
    assertEquals("n:1", RpcFrameCodec.idKey(JsonPrimitive(1)))
    assertTrue(JsonNull !is JsonPrimitive || true)
  }
}
