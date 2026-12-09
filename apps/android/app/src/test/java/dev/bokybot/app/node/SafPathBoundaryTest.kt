package dev.bokybot.app.node

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SafPathBoundaryTest {
  private val grants =
    listOf(
      SafFolderGrant("content://com.android.externalstorage.documents/tree/primary%3ADocuments", "Documents", "Documents"),
      SafFolderGrant("content://com.android.externalstorage.documents/tree/primary%3ADownload", "Download", "Download"),
    )

  @Test
  fun `virtual root and granted SAF paths resolve cleanly`() {
    assertEquals(SafPathBoundary.Target.VirtualRoot, SafPathBoundary.resolve("~", grants, false))
    assertEquals(SafPathBoundary.Target.VirtualRoot, SafPathBoundary.resolve("/", grants, false))

    val nested = SafPathBoundary.resolve("/Documents/notes/todo.txt", grants, false)
    assertTrue(nested is SafPathBoundary.Target.Saf)
    nested as SafPathBoundary.Target.Saf
    assertEquals("Documents", nested.grant.slug)
    assertEquals(listOf("notes", "todo.txt"), nested.segments)
  }

  @Test
  fun `traversal escaping granted roots, NUL bytes, and system paths are denied`() {
    val escape = SafPathBoundary.resolve("/Documents/../../etc/passwd", grants, true)
    assertTrue(escape is SafPathBoundary.Target.Denied)
    assertEquals("path_outside_root", (escape as SafPathBoundary.Target.Denied).code)

    val nul = SafPathBoundary.resolve("/Documents/a\u0000b.txt", grants, false)
    assertTrue(nul is SafPathBoundary.Target.Denied)
    assertEquals("invalid_path", (nul as SafPathBoundary.Target.Denied).code)

    for (sys in listOf("/etc/hosts", "/proc/self/environ", "/data/data/dev.bokybot.app/shared_prefs")) {
      val res = SafPathBoundary.resolve(sys, grants, true)
      assertTrue("$sys must be denied", res is SafPathBoundary.Target.Denied)
      assertEquals("protected_path", (res as SafPathBoundary.Target.Denied).code)
    }
  }

  @Test
  fun `sdcard requires allFilesEnabled toggle and enforces symlink containment`() {
    val disabled = SafPathBoundary.resolve("/sdcard/DCIM/photo.jpg", grants, allFilesEnabled = false)
    assertTrue(disabled is SafPathBoundary.Target.Denied)
    assertEquals("permission_denied", (disabled as SafPathBoundary.Target.Denied).code)

    val enabled = SafPathBoundary.resolve("/sdcard/DCIM/photo.jpg", grants, allFilesEnabled = true)
    assertTrue(enabled is SafPathBoundary.Target.Sdcard)
    assertEquals(listOf("DCIM", "photo.jpg"), (enabled as SafPathBoundary.Target.Sdcard).relativeSegments)

    val tmpDir = Files.createTempDirectory("boky-saf-test").toFile()
    val inside = File(tmpDir, "sub/file.txt")
    val outside = File(tmpDir.parentFile, "outside.txt")
    assertTrue(SafPathBoundary.verifyRealSdcardContainment(inside, tmpDir))
    assertFalse(SafPathBoundary.verifyRealSdcardContainment(outside, tmpDir))
    tmpDir.deleteRecursively()
  }

  @Test
  fun `ungranted root slug is refused`() {
    val unknown = SafPathBoundary.resolve("/Pictures/a.png", grants, false)
    assertTrue(unknown is SafPathBoundary.Target.Denied)
    assertEquals("not_found", (unknown as SafPathBoundary.Target.Denied).code)
  }
}
