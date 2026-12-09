package dev.bokybot.app.node

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * BokyBot node protocol signing inputs and verifiers (`packages/protocol/src/pairing.ts`).
 */
object NodeProtocolSigning {
  const val PURPOSE_SESSION = "bokybot/session/v0"
  const val PURPOSE_NODE_AUTH = "bokybot/node.auth/v0"
  const val PURPOSE_DEVICE_REGISTER = "bokybot/device.register/v0"
  const val PURPOSE_DEVICE_POLL = "bokybot/device.poll/v0"
  const val PURPOSE_DEVICE_CHECK = "bokybot/device-check/v0"
  const val PURPOSE_TOOL_CALL = "bokybot/tool.call/v0"
  const val PURPOSE_DEVICE_CERTIFICATE = "bokybot/device-cert/v0"

  private const val CHECK_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

  private val TOOL_CALL_REQUIRED_FIELDS =
    listOf("callId", "deviceId", "tool", "args", "risk", "issuedAt", "expiresAt", "timeoutMs")
  private val TOOL_CALL_OPTIONAL_FIELDS = listOf("sandbox", "bot", "sudo")

  fun deriveSessionId(hubNonce: String, nodeNonce: String): String {
    val input =
      signingBytes(
        buildJsonObject {
          put("purpose", PURPOSE_SESSION)
          put("hubNonce", hubNonce)
          put("nodeNonce", nodeNonce)
        },
      )
    return "sha256:${Ed25519Crypto.sha256Hex(input)}"
  }

  fun nodeAuthSigningInput(
    hubNonce: String,
    nodeNonce: String,
    hubKeyId: String,
    deviceId: String,
    protocolVersion: Int,
  ): ByteArray =
    signingBytes(
      buildJsonObject {
        put("purpose", PURPOSE_NODE_AUTH)
        put("hubNonce", hubNonce)
        put("nodeNonce", nodeNonce)
        put("hubKeyId", hubKeyId)
        put("deviceId", deviceId)
        put("protocolVersion", protocolVersion)
      },
    )

  fun deviceRegisterSigningInput(
    hubNonce: String,
    nodeNonce: String,
    hubKeyId: String,
    publicKey: String,
    name: String,
  ): ByteArray =
    signingBytes(
      buildJsonObject {
        put("purpose", PURPOSE_DEVICE_REGISTER)
        put("hubNonce", hubNonce)
        put("nodeNonce", nodeNonce)
        put("hubKeyId", hubKeyId)
        put("publicKey", publicKey)
        put("name", name)
      },
    )

  fun devicePollSigningInput(
    hubNonce: String,
    nodeNonce: String,
    hubKeyId: String,
    publicKey: String,
  ): ByteArray =
    signingBytes(
      buildJsonObject {
        put("purpose", PURPOSE_DEVICE_POLL)
        put("hubNonce", hubNonce)
        put("nodeNonce", nodeNonce)
        put("hubKeyId", hubKeyId)
        put("publicKey", publicKey)
      },
    )

  /** 40-bit Crockford base32 check code (`XXXX-XXXX`), matching `deviceCheckCode`. */
  fun deviceCheckCode(publicKey: String): String {
    val input =
      signingBytes(
        buildJsonObject {
          put("purpose", PURPOSE_DEVICE_CHECK)
          put("publicKey", publicKey)
        },
      )
    val digest = Ed25519Crypto.sha256(input)
    // First 5 bytes = 40 bits big-endian.
    var bits = 0L
    for (i in 0 until 5) {
      bits = (bits shl 8) or (digest[i].toLong() and 0xffL)
    }
    val chars = CharArray(8)
    for (i in 7 downTo 0) {
      chars[i] = CHECK_ALPHABET[(bits and 31L).toInt()]
      bits = bits ushr 5
    }
    val raw = String(chars)
    return "${raw.substring(0, 4)}-${raw.substring(4)}"
  }

  fun deviceCertificateSigningInput(cert: JsonObject): ByteArray? {
    val v = (cert["v"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: return null
    val serial = (cert["serial"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val deviceId = (cert["deviceId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val userId = (cert["userId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val publicKey = (cert["publicKey"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val hubKeyId = (cert["hubKeyId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val issuedAt = (cert["issuedAt"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: return null
    return signingBytes(
      buildJsonObject {
        put("purpose", PURPOSE_DEVICE_CERTIFICATE)
        put("v", v)
        put("serial", serial)
        put("deviceId", deviceId)
        put("userId", userId)
        put("publicKey", publicKey)
        put("hubKeyId", hubKeyId)
        put("issuedAt", issuedAt)
      },
    )
  }

  fun verifyDeviceCertificate(
    cert: JsonObject,
    hubPublicKey: String,
    expectedHubKeyId: String,
    expectedDevicePublicKey: String,
  ): Boolean {
    val sig = (cert["sig"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return false
    val v = (cert["v"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: return false
    if (v != 0) return false
    val hubKeyId = (cert["hubKeyId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return false
    if (hubKeyId != expectedHubKeyId) return false
    val certPubKey = (cert["publicKey"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return false
    if (certPubKey != expectedDevicePublicKey) return false
    val computedHubKeyId = Ed25519Crypto.keyFingerprint(hubPublicKey) ?: return false
    if (computedHubKeyId != expectedHubKeyId) return false
    val input = deviceCertificateSigningInput(cert) ?: return false
    return Ed25519Crypto.verify(hubPublicKey, input, sig)
  }

  /**
   * Builds the canonical signing payload for an inbound `tool.call`, covering the explicit
   * `TOOL_CALL_SIGNED_FIELDS` list plus `purpose` and `sessionId`. Fails closed (`null`) if
   * any required signed field is absent.
   */
  fun toolCallSigningInput(call: JsonObject, sessionId: String): ByteArray? {
    val built =
      buildJsonObject {
        put("purpose", PURPOSE_TOOL_CALL)
        put("sessionId", sessionId)
        for (field in TOOL_CALL_REQUIRED_FIELDS) {
          val value = call[field]
          if (value == null || value is JsonNull) return null
          put(field, value)
        }
        for (field in TOOL_CALL_OPTIONAL_FIELDS) {
          val value = call[field]
          if (value != null && value !is JsonNull) {
            put(field, value)
          }
        }
      }
    return signingBytes(built)
  }

  fun verifyToolCallSignature(
    call: JsonObject,
    sessionId: String,
    hubPublicKey: String,
  ): Boolean {
    val sig = (call["sig"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return false
    val input = toolCallSigningInput(call, sessionId) ?: return false
    return Ed25519Crypto.verify(hubPublicKey, input, sig)
  }

  private fun signingBytes(obj: JsonObject): ByteArray =
    CanonicalJson.encode(obj).toByteArray(Charsets.UTF_8)
}
