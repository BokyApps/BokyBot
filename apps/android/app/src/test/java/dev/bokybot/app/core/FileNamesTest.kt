package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class FileNamesTest {
  @Test
  fun `path separators cannot escape the Downloads directory`() {
    val name = FileNames.sanitize("../../etc/passwd")
    assertFalse(name.contains('/'))
    assertFalse(name.contains('\\'))
    assertFalse(name.startsWith('.'))
    assertEquals("a_b.txt", FileNames.sanitize("a/b.txt"))
    assertEquals("C__Windows_win.ini", FileNames.sanitize("C:\\Windows\\win.ini"))
  }

  @Test
  fun `control and bidi characters are stripped`() {
    assertEquals("report.txt", FileNames.sanitize("re\u0000port\u202E.txt"))
    assertEquals("name.txt", FileNames.sanitize("na\u0085me.txt"))
  }

  @Test
  fun `a name that is only dots or empty becomes a safe default`() {
    assertEquals("download", FileNames.sanitize(""))
    assertEquals("download", FileNames.sanitize("..."))
    assertEquals("download", FileNames.sanitize(" . "))
  }

  @Test
  fun `a very long name is capped`() {
    assertEquals(FileNames.MAX_LENGTH, FileNames.sanitize("a".repeat(500)).length)
  }

  @Test
  fun `a normal name is left alone`() {
    assertEquals("Server notes (1).pdf", FileNames.sanitize("Server notes (1).pdf"))
  }

  @Test
  fun `guessFromHttp extracts RFC5987 and plain filenames and falls back cleanly`() {
    assertEquals(
      "report final.pdf",
      FileNames.guessFromHttp(
        "https://hub.example.com/api/attachments/att_123",
        "attachment; filename=\"report.pdf\"; filename*=UTF-8''report%20final.pdf",
        "application/pdf",
      ),
    )
    assertEquals(
      "photo.png",
      FileNames.guessFromHttp(
        "https://hub.example.com/api/attachments/att_123",
        "attachment; filename=\"../photo.png\"",
        "image/png",
      ),
    )
    assertEquals(
      "att_123.jpg",
      FileNames.guessFromHttp(
        "https://hub.example.com/api/attachments/att_123",
        null,
        "image/jpeg",
      ),
    )
  }
}
