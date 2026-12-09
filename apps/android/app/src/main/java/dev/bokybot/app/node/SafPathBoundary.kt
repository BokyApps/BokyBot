package dev.bokybot.app.node

import java.io.File

/**
 * Pure-Kotlin virtual path resolver and traversal guard for Android `files_*` tools.
 *
 * Virtual layout exposed to the Hub/LLM:
 * - `/` or `~` -> lists all enabled roots (SAF folder grants as `/<slug>` plus `/sdcard` if enabled).
 * - `/<slug>/...` -> resolves inside that SAF folder's persistent document tree.
 * - `/sdcard/...` or `/storage/emulated/0/...` -> resolves inside `/storage/emulated/0` ONLY when
 *   all-files access (`MANAGE_EXTERNAL_STORAGE`) is explicitly enabled and granted.
 */
object SafPathBoundary {
  const val VIRTUAL_SDCARD = "sdcard"
  const val ANDROID_SDCARD_ROOT = "/storage/emulated/0"

  sealed interface Target {
    data object VirtualRoot : Target

    data class Saf(val grant: SafFolderGrant, val segments: List<String>) : Target

    data class Sdcard(val relativeSegments: List<String>, val normalizedPath: String) : Target

    data class Denied(val code: String, val message: String) : Target
  }

  private val FORBIDDEN_SYSTEM_PREFIXES =
    listOf("/data/data", "/data/user", "/etc", "/proc", "/sys", "/dev", "/system", "/vendor")

  fun resolve(
    rawPath: String?,
    safGrants: List<SafFolderGrant>,
    allFilesEnabled: Boolean,
    sdcardRoot: String = ANDROID_SDCARD_ROOT,
  ): Target {
    val input = (rawPath ?: "~").trim()
    if (input.isEmpty()) return Target.VirtualRoot
    if (input.any { it == '\u0000' || it.code < 0x20 || it.code == 0x7f }) {
      return Target.Denied("invalid_path", "path: invalid control characters")
    }
    if (input == "~" || input == "~/" || input == "/") {
      return Target.VirtualRoot
    }

    val normalizedInput =
      when {
        input.startsWith("~/") -> "/" + input.removePrefix("~/")
        input.startsWith("/") -> input
        else -> "/$input"
      }.replace('\\', '/')

    val rawSegments = normalizedInput.split('/').filter { it.isNotEmpty() }
    val resolved = ArrayList<String>(rawSegments.size)
    for (seg in rawSegments) {
      when (seg) {
        "." -> continue
        ".." -> {
          if (resolved.isEmpty()) {
            return Target.Denied("path_outside_root", "path: traversal above granted roots is refused")
          }
          resolved.removeAt(resolved.lastIndex)
        }
        else -> resolved.add(seg)
      }
    }

    if (resolved.isEmpty()) return Target.VirtualRoot

    val canonicalVirtual = "/" + resolved.joinToString("/")
    if (FORBIDDEN_SYSTEM_PREFIXES.any { prefix ->
        canonicalVirtual == prefix || canonicalVirtual.startsWith("$prefix/")
      }
    ) {
      return Target.Denied("protected_path", "path: system and app-private folders are refused")
    }

    // Check explicit /sdcard or /storage/emulated/0 paths.
    val sdcardSegments = extractSdcardSegments(resolved, sdcardRoot)
    if (sdcardSegments != null) {
      if (!allFilesEnabled) {
        return Target.Denied(
          "permission_denied",
          "path: /sdcard access requires enabling Manage All Files in Settings",
        )
      }
      val normalizedReal =
        if (sdcardSegments.isEmpty()) sdcardRoot else "$sdcardRoot/${sdcardSegments.joinToString("/")}"
      return Target.Sdcard(sdcardSegments, normalizedReal)
    }

    // Otherwise match the first segment against granted SAF folder slugs.
    val rootSlug = resolved.first()
    val grant =
      safGrants.firstOrNull { it.slug.equals(rootSlug, ignoreCase = false) }
        ?: return Target.Denied(
          "not_found",
          "path: root folder is not in granted SAF folders (list '/' to see granted roots)",
        )
    return Target.Saf(grant, resolved.drop(1))
  }

  /** Verifies a real filesystem path remains strictly inside [canonicalSdcardRoot]. */
  fun verifyRealSdcardContainment(
    candidate: File,
    canonicalSdcardRoot: File,
  ): Boolean {
    return try {
      val rootPath = canonicalSdcardRoot.canonicalPath
      val targetPath = candidate.canonicalPath
      targetPath == rootPath || targetPath.startsWith("$rootPath${File.separator}")
    } catch (_: Exception) {
      false
    }
  }

  fun slugifyDisplayName(rawName: String, existingSlugs: Set<String>): String {
    val cleaned =
      rawName
        .trim()
        .replace(Regex("[^A-Za-z0-9._-]+"), "-")
        .trim('-')
        .ifEmpty { "folder" }
        .take(48)
    val base = if (cleaned == VIRTUAL_SDCARD) "folder-sdcard" else cleaned
    var candidate = base
    var suffix = 2
    while (candidate in existingSlugs || candidate == VIRTUAL_SDCARD) {
      candidate = "${base}_$suffix"
      suffix++
    }
    return candidate
  }

  private fun extractSdcardSegments(
    resolved: List<String>,
    sdcardRoot: String,
  ): List<String>? {
    if (resolved.firstOrNull() == VIRTUAL_SDCARD) {
      return resolved.drop(1)
    }
    val rootParts = sdcardRoot.split('/').filter { it.isNotEmpty() }
    if (rootParts.isNotEmpty() &&
      resolved.size >= rootParts.size &&
      resolved.subList(0, rootParts.size) == rootParts
    ) {
      return resolved.drop(rootParts.size)
    }
    return null
  }
}
