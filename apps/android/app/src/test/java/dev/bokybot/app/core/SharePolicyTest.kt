package dev.bokybot.app.core

import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SharePolicyTest {
  private val own = setOf("dev.bokybot.app.downloads")

  private val mib = 1024L * 1024

  @Test
  fun `a content URI from another app's provider is accepted`() {
    assertNull(SharePolicy.uriRefusal("content", "com.example.files", own))
    assertNull(SharePolicy.uriRefusal("Content", "com.example.files", own))
  }

  @Test
  fun `a file URI to the app's own data is refused`() {
    // file:///data/data/dev.bokybot.app/... has no authority and names this app's private
    // data; the scheme alone must refuse it.
    assertEquals(SharePolicy.Refusal.NOT_CONTENT, SharePolicy.uriRefusal("file", null, own))
    assertEquals(
      SharePolicy.Refusal.NOT_CONTENT,
      SharePolicy.uriRefusal("file", "dev.bokybot.app", own),
    )
  }

  @Test
  fun `the app's own download provider is refused even with a content URI`() {
    assertEquals(
      SharePolicy.Refusal.OWN_PROVIDER,
      SharePolicy.uriRefusal("content", "dev.bokybot.app.downloads", own),
    )
    assertEquals(
      SharePolicy.Refusal.OWN_PROVIDER,
      SharePolicy.uriRefusal("content", "DEV.BOKYBOT.APP.DOWNLOADS", own),
    )
    assertEquals(
      SharePolicy.Refusal.OWN_PROVIDER,
      SharePolicy.uriRefusal("content", " dev.bokybot.app.downloads ", own),
    )
  }

  @Test
  fun `an authority with a user prefix is refused, because Android resolves it to our own provider`() {
    assertEquals(
      SharePolicy.Refusal.OWN_PROVIDER,
      SharePolicy.uriRefusal("content", "0@dev.bokybot.app.downloads", own),
    )
    assertEquals(
      SharePolicy.Refusal.OWN_PROVIDER,
      SharePolicy.uriRefusal("content", "user@media", own),
    )
  }

  @Test
  fun `base64 slashes are not escaped, so a full share stays under the page's incoming cap`() {
    // 0xff bytes encode to all-slash base64; escaped, 24 MiB became 64 MiB of message.
    val bytes = ByteArray(3 * 1024) { 0xff.toByte() }
    val message = SharePolicy.message(null, listOf(SharePolicy.OutFile("a.bin", "application/octet-stream", bytes)))
    assertTrue(!message.contains("\\/"))
    assertTrue(message.length < Base64.getEncoder().encodeToString(bytes).length + 200)
    val parsed = JSONObject(message).getJSONArray("files").getJSONObject(0)
    assertTrue(bytes.contentEquals(Base64.getDecoder().decode(parsed.getString("dataBase64"))))
  }

  @Test
  fun `a quote or backslash in a file name stays valid JSON`() {
    val message =
      SharePolicy.message("hi", listOf(SharePolicy.OutFile("a\"b\\c.txt", "text/plain", byteArrayOf(1))))
    val file = JSONObject(message).getJSONArray("files").getJSONObject(0)
    assertEquals("hi", JSONObject(message).getString("text"))
    assertTrue(file.getString("name").isNotEmpty())
  }

  @Test
  fun `other schemes and content URIs without an authority are refused`() {
    for (scheme in listOf("http", "https", "javascript", "data", "intent", "bokybot", "")) {
      assertEquals("scheme $scheme", SharePolicy.Refusal.NOT_CONTENT, SharePolicy.uriRefusal(scheme, "com.example.files", own))
    }
    assertEquals(SharePolicy.Refusal.NOT_CONTENT, SharePolicy.uriRefusal(null, null, own))
    assertEquals(SharePolicy.Refusal.NO_AUTHORITY, SharePolicy.uriRefusal("content", null, own))
    assertEquals(SharePolicy.Refusal.NO_AUTHORITY, SharePolicy.uriRefusal("content", "  ", own))
  }

  @Test
  fun `at most ten files are taken from a share`() {
    assertEquals(10, SharePolicy.filesToTake(12))
    assertEquals(3, SharePolicy.filesToTake(3))
    assertEquals(0, SharePolicy.filesToTake(0))
    assertEquals(0, SharePolicy.filesToTake(-1))
    assertTrue(SharePolicy.tooManyFiles(11))
    assertFalse(SharePolicy.tooManyFiles(10))
  }

  @Test
  fun `a file over twenty mebibytes is skipped`() {
    assertEquals(SharePolicy.SizeDecision.KEEP, SharePolicy.sizeDecision(20 * mib, 0))
    assertEquals(SharePolicy.SizeDecision.SKIP, SharePolicy.sizeDecision(20 * mib + 1, 0))
  }

  @Test
  fun `the total of the accepted files stops at twenty-four mebibytes`() {
    assertEquals(SharePolicy.SizeDecision.KEEP, SharePolicy.sizeDecision(4 * mib, 20 * mib))
    assertEquals(SharePolicy.SizeDecision.SKIP, SharePolicy.sizeDecision(4 * mib + 1, 20 * mib))
    assertEquals(SharePolicy.SizeDecision.SKIP, SharePolicy.sizeDecision(0, 24 * mib + 1))
  }

  @Test
  fun `an unknown or negative size is attempted and a negative total is refused`() {
    assertEquals(SharePolicy.SizeDecision.KEEP, SharePolicy.sizeDecision(null, 0))
    assertEquals(SharePolicy.SizeDecision.SKIP, SharePolicy.sizeDecision(-1, 0))
    assertEquals(SharePolicy.SizeDecision.SKIP, SharePolicy.sizeDecision(0, -1))
  }

  @Test
  fun `text keeps newlines and tabs and strips every other control and format character`() {
    val cleaned = SharePolicy.cleanText("Hi\r\n\u0000there,\tworld\u0007\u202Etxt\u200B!")
    assertEquals("Hi\nthere,\tworldtxt!", cleaned)
  }

  @Test
  fun `blank text is nothing at all`() {
    assertNull(SharePolicy.cleanText(null))
    assertNull(SharePolicy.cleanText(""))
    assertNull(SharePolicy.cleanText(" \n\t "))
  }

  @Test
  fun `text is capped at eight thousand characters at a code point boundary`() {
    val exact = "a".repeat(SharePolicy.MAX_TEXT)
    assertEquals(exact, SharePolicy.cleanText(exact))

    val longer = "a".repeat(SharePolicy.MAX_TEXT) + "b"
    assertEquals(exact, SharePolicy.cleanText(longer))

    // 7999 'a' then an emoji: the cap falls between its two UTF-16 halves, so it is cut
    // before the pair instead of producing a lone surrogate the page would show as a box.
    val surrogate = "a".repeat(SharePolicy.MAX_TEXT - 1) + "\uD83D\uDE00"
    val capped = requireNotNull(SharePolicy.cleanText(surrogate))
    assertEquals(SharePolicy.MAX_TEXT - 1, capped.length)
    assertFalse(Character.isHighSurrogate(capped.last()))
  }

  @Test
  fun `a subject is a title line only when it differs from the text`() {
    assertEquals("Subject\nBody", SharePolicy.text("Body", "Subject"))
    assertEquals("Same", SharePolicy.text("Same", "Same"))
    assertEquals("Subject", SharePolicy.text(null, "Subject"))
    assertEquals("Subject", SharePolicy.text("  ", "Subject"))
    assertEquals("Body", SharePolicy.text("Body", null))
    assertEquals("Body", SharePolicy.text("Body", " \n "))
    assertNull(SharePolicy.text(null, null))
  }

  @Test
  fun `the joined subject and text stay under the text cap`() {
    val text = SharePolicy.text("b".repeat(SharePolicy.MAX_TEXT), "s".repeat(200))
    assertEquals(SharePolicy.MAX_TEXT, requireNotNull(text).length)
  }

  @Test
  fun `a MIME type is lowercased and validated, and anything else falls back`() {
    assertEquals("image/png", SharePolicy.mimeType("image/png"))
    assertEquals("image/png", SharePolicy.mimeType(" IMAGE/PNG "))
    assertEquals("a/b", SharePolicy.mimeType("a/b"))
    assertEquals("application/octet-stream", SharePolicy.mimeType(null))
    assertEquals("application/octet-stream", SharePolicy.mimeType(""))
    assertEquals("application/octet-stream", SharePolicy.mimeType("text/plain; charset=utf-8"))
    assertEquals("application/octet-stream", SharePolicy.mimeType("not a mime"))
    assertEquals("application/octet-stream", SharePolicy.mimeType("image/" + "a".repeat(SharePolicy.MAX_MIME)))
  }

  @Test
  fun `a missing display name becomes shared with its position`() {
    assertEquals("shared-1", SharePolicy.fileName(null, 0))
    assertEquals("shared-3", SharePolicy.fileName("   ", 2))
    assertEquals("shot.png", SharePolicy.fileName("shot.png", 0))
  }

  @Test
  fun `the share message has the design's shape and real base64 bytes`() {
    val bytes = byteArrayOf(1, 2, 3, 4)
    val message = JSONObject(SharePolicy.message("Look", listOf(SharePolicy.OutFile("shot.png", "image/png", bytes))))
    assertEquals("share", message.getString("type"))
    assertEquals("Look", message.getString("text"))
    val files = message.getJSONArray("files")
    assertEquals(1, files.length())
    val file = files.getJSONObject(0)
    assertEquals("shot.png", file.getString("name"))
    assertEquals("image/png", file.getString("mime"))
    assertTrue(bytes.contentEquals(Base64.getDecoder().decode(file.getString("dataBase64"))))
  }

  @Test
  fun `an empty text is omitted and the files array is always present`() {
    val message = JSONObject(SharePolicy.message("   ", emptyList()))
    assertEquals("share", message.getString("type"))
    assertFalse(message.has("text"))
    assertEquals(0, message.getJSONArray("files").length())

    val noText = JSONObject(SharePolicy.message(null, emptyList()))
    assertFalse(noText.has("text"))
  }

  @Test
  fun `a bad file name is sanitized and a blank one falls back`() {
    val message =
      JSONObject(
        SharePolicy.message(
          null,
          listOf(
            SharePolicy.OutFile("../../etc/passwd\n", "image/png", ByteArray(0)),
            SharePolicy.OutFile("", "image/png", ByteArray(0)),
          ),
        ),
      )
    val named = message.getJSONArray("files").getJSONObject(0).getString("name")
    assertFalse(named.contains('/'))
    assertFalse(named.contains('\\'))
    assertFalse(named.contains('\n'))
    assertEquals("shared-2", message.getJSONArray("files").getJSONObject(1).getString("name"))
  }

  @Test
  fun `a bad MIME type in the message falls back instead of reaching the page`() {
    val message =
      JSONObject(
        SharePolicy.message(null, listOf(SharePolicy.OutFile("a.txt", "text/plain; charset=utf-8", ByteArray(0)))),
      )
    assertEquals(
      SharePolicy.FALLBACK_MIME,
      message.getJSONArray("files").getJSONObject(0).getString("mime"),
    )
  }

  @Test
  fun `a message with more than ten files sends only ten`() {
    val files = (0 until 12).map { SharePolicy.OutFile("f$it", "application/octet-stream", ByteArray(0)) }
    val message = JSONObject(SharePolicy.message(null, files))
    assertEquals(SharePolicy.MAX_FILES, message.getJSONArray("files").length())
  }
}
