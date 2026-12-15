package dev.bokybot.app.node.tools

import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.webkit.MimeTypeMap
import androidx.documentfile.provider.DocumentFile
import dev.bokybot.app.node.SafFolderGrant
import dev.bokybot.app.node.SafPathBoundary
import java.io.ByteArrayOutputStream
import java.io.File
import java.time.Instant
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

data class AndroidToolResult(
  val status: String,
  val output: String,
  val truncated: Boolean = false,
  val exitCode: Int? = null,
  val errorCode: String? = null,
  val errorMessage: String? = null,
  val pngAttachments: List<PngAttachment> = emptyList(),
)

data class PngAttachment(
  val bytes: ByteArray,
  val name: String = "screenshot.png",
)

/**
 * Implements `files_read`, `files_write`, `files_edit`, `files_list`, `files_glob`,
 * `files_grep`, and `files_stat` backed by persistent Storage Access Framework (`DocumentFile`)
 * folder grants by default, plus optional `MANAGE_EXTERNAL_STORAGE` (`/sdcard`) when enabled
 * and granted by the user.
 */
class AndroidFilesTools(
  private val context: Context,
  private val grantsProvider: () -> List<SafFolderGrant>,
  private val allFilesEnabledProvider: () -> Boolean,
) {
  companion object {
    private const val MAX_READ_BYTES = 16 * 1024 * 1024
    private const val MAX_WRITE_CHARS = 4 * 1024 * 1024
    private const val DEFAULT_READ_LINES = 2000
    private const val MAX_LIST_ENTRIES = 2000
    private const val DEFAULT_GLOB_LIMIT = 500
    private const val DEFAULT_GREP_LIMIT = 200
    private const val OUTPUT_BUDGET = 128_000 - 512
    private const val BINARY_SNIFF_BYTES = 8000
  }

  private fun allFilesUsable(): Boolean {
    if (!allFilesEnabledProvider()) return false
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      false
    }
  }

  private fun fail(code: String, message: String) =
    AndroidToolResult(status = "error", output = "", errorCode = code, errorMessage = message)

  fun read(args: JsonObject): AndroidToolResult {
    val rawPath = str(args, "path") ?: return fail("invalid_params", "path is required")
    val offset = int(args, "offset") ?: 1
    val limit = (int(args, "limit") ?: DEFAULT_READ_LINES).coerceIn(1, 10_000)
    if (offset < 1) return fail("invalid_params", "offset must be >= 1")

    val target = resolveTarget(rawPath) ?: return denied(rawPath)
    if (target is SafPathBoundary.Target.Denied) return fail(target.code, target.message)
    if (target is SafPathBoundary.Target.VirtualRoot) {
      return fail("is_directory", "path: '/' is the virtual root; use files_list")
    }

    val readRes = readTextTarget(target) ?: return fail("not_found", "path: no such file")
    if (readRes.error != null) return readRes.error
    val text = readRes.text ?: ""

    val lines = text.split(Regex("\\r?\\n")).toMutableList()
    if (lines.isNotEmpty() && lines.last().isEmpty()) lines.removeAt(lines.lastIndex)
    val total = lines.size
    if (total == 0) return AndroidToolResult(status = "ok", output = "")
    val start = offset - 1
    if (start >= total) {
      return fail("out_of_range", "offset: past the end of the file ($total lines)")
    }
    val endExclusive = minOf(total, start + limit)
    val wanted = lines.subList(start, endExclusive)
    val fitCount = maxOf(1, fitLines(wanted))
    val shown = wanted.subList(0, fitCount)
    val end = start + shown.size
    val body =
      buildString {
        append(shown.joinToString("\n"))
        if (end < total || start > 0) {
          append("\n[lines ${start + 1}–$end of $total")
          if (end < total) append("; read on with offset=${end + 1}")
          append("]")
        }
      }
    return AndroidToolResult(
      status = "ok",
      output = body,
      truncated = end < total && shown.size < wanted.size,
    )
  }

  fun write(args: JsonObject): AndroidToolResult {
    val rawPath = str(args, "path") ?: return fail("invalid_params", "path is required")
    val content = (args["content"] as? JsonPrimitive)?.takeIf { it.isString }?.content
      ?: return fail("invalid_params", "content is required")
    if (content.length > MAX_WRITE_CHARS) {
      return fail("too_large", "content exceeds maximum write size")
    }
    val target = resolveTarget(rawPath) ?: return denied(rawPath)
    return when (target) {
      is SafPathBoundary.Target.Denied -> fail(target.code, target.message)
      SafPathBoundary.Target.VirtualRoot ->
        fail("is_directory", "path: cannot write directly to virtual root")
      is SafPathBoundary.Target.Saf -> writeSaf(target, content)
      is SafPathBoundary.Target.Sdcard -> writeSdcard(target, content)
    }
  }

  fun edit(args: JsonObject): AndroidToolResult {
    val rawPath = str(args, "path") ?: return fail("invalid_params", "path is required")
    val editsArr = args["edits"] as? JsonArray
      ?: return fail("invalid_params", "edits array is required")
    if (editsArr.isEmpty() || editsArr.size > 100) {
      return fail("invalid_params", "edits must contain 1..100 entries")
    }
    val target = resolveTarget(rawPath) ?: return denied(rawPath)
    if (target is SafPathBoundary.Target.Denied) return fail(target.code, target.message)
    if (target is SafPathBoundary.Target.VirtualRoot) {
      return fail("is_directory", "path: cannot edit virtual root")
    }

    val readRes = readTextTarget(target) ?: return fail("not_found", "path: no such file")
    if (readRes.error != null) return readRes.error
    val original = readRes.text ?: ""
    val crlf = original.contains("\r\n")
    fun normalizeEol(s: String): String =
      if (crlf && !s.contains('\r')) s.replace("\n", "\r\n") else s

    var text = original
    var replacements = 0
    for (i in editsArr.indices) {
      val editObj = editsArr[i] as? JsonObject
        ?: return fail("invalid_params", "edits[$i] must be an object")
      val oldRaw = (editObj["old"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        ?.takeIf { it.isNotEmpty() }
        ?: return fail("invalid_params", "edits[$i].old is required")
      val newRaw = (editObj["new"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        ?: return fail("invalid_params", "edits[$i].new is required")
      val replaceAll = (editObj["replaceAll"] as? JsonPrimitive)?.booleanOrNull == true
      val old = normalizeEol(oldRaw)
      val next = normalizeEol(newRaw)
      val count = countOccurrences(text, old)
      if (count == 0) {
        return fail("no_match", "edits[$i].old: not found in the file (no edit was applied)")
      }
      if (count > 1 && !replaceAll) {
        return fail(
          "ambiguous_match",
          "edits[$i].old: matches $count times; add surrounding text or set replaceAll (no edit was applied)",
        )
      }
      text =
        if (replaceAll) {
          text.split(old).joinToString(next)
        } else {
          val idx = text.indexOf(old)
          text.substring(0, idx) + next + text.substring(idx + old.length)
        }
      replacements += count
    }

    val writeRes =
      when (target) {
        is SafPathBoundary.Target.Saf -> writeSaf(target, text)
        is SafPathBoundary.Target.Sdcard -> writeSdcard(target, text)
        else -> return fail("invalid_params", "unsupported target")
      }
    if (writeRes.status != "ok") return writeRes
    return AndroidToolResult(
      status = "ok",
      output = "applied ${editsArr.size} edit(s), $replacements replacement(s)",
    )
  }

  fun list(args: JsonObject): AndroidToolResult {
    val rawPath = str(args, "path") ?: "~"
    val target = resolveTarget(rawPath) ?: return denied(rawPath)
    return when (target) {
      is SafPathBoundary.Target.Denied -> fail(target.code, target.message)
      SafPathBoundary.Target.VirtualRoot -> listVirtualRoot()
      is SafPathBoundary.Target.Saf -> listSaf(target)
      is SafPathBoundary.Target.Sdcard -> listSdcard(target)
    }
  }

  fun glob(args: JsonObject): AndroidToolResult {
    val pattern = str(args, "pattern") ?: return fail("invalid_params", "pattern is required")
    val rawPath = str(args, "path") ?: "~"
    val limit = (int(args, "limit") ?: DEFAULT_GLOB_LIMIT).coerceIn(1, 5000)
    val regex = globToRegex(pattern)
      ?: return fail("invalid_pattern", "pattern: not a valid glob")

    val target = resolveTarget(rawPath) ?: return denied(rawPath)
    if (target is SafPathBoundary.Target.Denied) return fail(target.code, target.message)

    val found = ArrayList<String>()
    var truncated = false

    fun collectRelative(rel: String): Boolean {
      val norm = rel.trimStart('/')
      if (regex.matches(norm)) {
        if (found.size >= limit) {
          truncated = true
          return false
        }
        found.add(norm)
      }
      return true
    }

    when (target) {
      SafPathBoundary.Target.VirtualRoot -> {
        for (grant in grantsProvider()) {
          val doc = treeDoc(grant) ?: continue
          scanSafFiles(doc, grant.slug, ::collectRelative)
          if (truncated) break
        }
        if (!truncated && allFilesUsable()) {
          val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
          if (sdRoot.isDirectory) {
            scanSdcardFiles(sdRoot, sdRoot, SafPathBoundary.VIRTUAL_SDCARD, ::collectRelative)
          }
        }
      }
      is SafPathBoundary.Target.Saf -> {
        val doc = resolveSafDoc(target.grant, target.segments)
          ?: return fail("not_found", "path: no such directory")
        if (!doc.isDirectory) return fail("not_a_directory", "path: not a directory")
        scanSafFiles(doc, "", ::collectRelative)
      }
      is SafPathBoundary.Target.Sdcard -> {
        val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
        val dir = File(target.normalizedPath)
        if (!SafPathBoundary.verifyRealSdcardContainment(dir, sdRoot)) {
          return fail("path_outside_root", "path: symlink escapes /sdcard")
        }
        if (!dir.exists()) return fail("not_found", "path: no such directory")
        if (!dir.isDirectory) return fail("not_a_directory", "path: not a directory")
        scanSdcardFiles(dir, sdRoot, "", ::collectRelative)
      }
      is SafPathBoundary.Target.Denied -> return fail(target.code, target.message)
    }

    found.sort()
    val fit = fitLines(found)
    val body =
      if (found.isEmpty()) {
        "no files match"
      } else {
        buildString {
          append(found.subList(0, fit).joinToString("\n"))
          if (truncated || fit < found.size) {
            append("\n[stopped at $fit paths; narrow the pattern or raise limit]")
          }
        }
      }
    return AndroidToolResult(
      status = "ok",
      output = body,
      truncated = truncated || fit < found.size,
    )
  }

  fun grep(args: JsonObject): AndroidToolResult {
    val pattern = str(args, "pattern") ?: return fail("invalid_params", "pattern is required")
    val rawPath = str(args, "path") ?: "~"
    val globFilter = str(args, "glob")?.let { globToRegex(it) ?: return fail("invalid_pattern", "glob: invalid pattern") }
    val useRegex = (args["regex"] as? JsonPrimitive)?.booleanOrNull == true
    val ignoreCase = (args["ignoreCase"] as? JsonPrimitive)?.booleanOrNull == true
    val limit = (int(args, "limit") ?: DEFAULT_GREP_LIMIT).coerceIn(1, 2000)

    val matcher: Regex =
      try {
        val opts = if (ignoreCase) setOf(RegexOption.IGNORE_CASE) else emptySet()
        if (useRegex) Regex(pattern, opts) else Regex(Regex.escape(pattern), opts)
      } catch (_: Exception) {
        return fail("invalid_pattern", "pattern: invalid regex")
      }

    val target = resolveTarget(rawPath) ?: return denied(rawPath)
    if (target is SafPathBoundary.Target.Denied) return fail(target.code, target.message)

    val matches = ArrayList<String>()
    var filesSearched = 0
    var filesSkipped = 0
    var truncated = false

    fun searchStream(relPath: String, openBytes: () -> ByteArray?): Boolean {
      if (globFilter != null && !globFilter.matches(relPath)) return true
      val bytes = openBytes()
      if (bytes == null) {
        filesSkipped++
        return true
      }
      if (isBinary(bytes)) {
        filesSkipped++
        return true
      }
      filesSearched++
      val text = bytes.toString(Charsets.UTF_8)
      val lines = text.split(Regex("\\r?\\n"))
      for (idx in lines.indices) {
        val line = lines[idx]
        if (matcher.containsMatchIn(line)) {
          matches.add("$relPath:${idx + 1}: ${line.take(500)}")
          if (matches.size >= limit) {
            truncated = true
            return false
          }
        }
      }
      return true
    }

    when (target) {
      SafPathBoundary.Target.VirtualRoot -> {
        for (grant in grantsProvider()) {
          val doc = treeDoc(grant) ?: continue
          scanSafEntries(doc, grant.slug) { rel, entry ->
            searchStream(rel) { readSafBytesLimited(entry, 2 * 1024 * 1024) }
          }
          if (truncated) break
        }
        if (!truncated && allFilesUsable()) {
          val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
          if (sdRoot.isDirectory) {
            scanSdcardEntries(sdRoot, sdRoot, SafPathBoundary.VIRTUAL_SDCARD) { rel, file ->
              searchStream(rel) { readFileBytesLimited(file, 2 * 1024 * 1024) }
            }
          }
        }
      }
      is SafPathBoundary.Target.Saf -> {
        val doc = resolveSafDoc(target.grant, target.segments)
          ?: return fail("not_found", "path: no such file or directory")
        if (doc.isFile) {
          searchStream(doc.name ?: "file") { readSafBytesLimited(doc, 2 * 1024 * 1024) }
        } else {
          scanSafEntries(doc, "") { rel, entry ->
            searchStream(rel) { readSafBytesLimited(entry, 2 * 1024 * 1024) }
          }
        }
      }
      is SafPathBoundary.Target.Sdcard -> {
        val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
        val file = File(target.normalizedPath)
        if (!SafPathBoundary.verifyRealSdcardContainment(file, sdRoot)) {
          return fail("path_outside_root", "path: symlink escapes /sdcard")
        }
        if (!file.exists()) return fail("not_found", "path: no such file or directory")
        if (file.isFile) {
          searchStream(file.name) { readFileBytesLimited(file, 2 * 1024 * 1024) }
        } else {
          scanSdcardEntries(file, sdRoot, "") { rel, f ->
            searchStream(rel) { readFileBytesLimited(f, 2 * 1024 * 1024) }
          }
        }
      }
      is SafPathBoundary.Target.Denied -> return fail(target.code, target.message)
    }

    val fit = fitLines(matches)
    val skippedNote = if (filesSkipped > 0) ", $filesSkipped skipped" else ""
    val body =
      if (matches.isEmpty()) {
        "no matches ($filesSearched files searched$skippedNote)"
      } else {
        buildString {
          append(matches.subList(0, fit).joinToString("\n"))
          append("\n[$fit matching lines in $filesSearched files searched$skippedNote")
          if (truncated || fit < matches.size) append("; stopped at the limit")
          append("]")
        }
      }
    return AndroidToolResult(status = "ok", output = body, truncated = truncated || fit < matches.size)
  }

  fun stat(args: JsonObject): AndroidToolResult {
    val rawPath = str(args, "path") ?: return fail("invalid_params", "path is required")
    val target = resolveTarget(rawPath) ?: return denied(rawPath)
    return when (target) {
      is SafPathBoundary.Target.Denied -> fail(target.code, target.message)
      SafPathBoundary.Target.VirtualRoot -> {
        val json =
          buildJsonObject {
            put("exists", true)
            put("path", "/")
            put("type", "directory")
            put("size", 0L)
          }
        AndroidToolResult(status = "ok", output = json.toString())
      }
      is SafPathBoundary.Target.Saf -> {
        val doc = resolveSafDoc(target.grant, target.segments)
        if (doc == null || !doc.exists()) {
          return AndroidToolResult(status = "ok", output = """{"exists":false}""")
        }
        val pathLabel =
          if (target.segments.isEmpty()) "/${target.grant.slug}"
          else "/${target.grant.slug}/${target.segments.joinToString("/")}"
        val json =
          buildJsonObject {
            put("exists", true)
            put("path", pathLabel)
            put("type", if (doc.isDirectory) "directory" else "file")
            put("size", if (doc.isDirectory) 0L else doc.length())
            put("modified", Instant.ofEpochMilli(doc.lastModified()).toString())
          }
        AndroidToolResult(status = "ok", output = json.toString())
      }
      is SafPathBoundary.Target.Sdcard -> {
        val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
        val file = File(target.normalizedPath)
        if (!SafPathBoundary.verifyRealSdcardContainment(file, sdRoot)) {
          return fail("path_outside_root", "path: symlink escapes /sdcard")
        }
        if (!file.exists()) {
          return AndroidToolResult(status = "ok", output = """{"exists":false}""")
        }
        val type =
          if (file.isDirectory) "directory"
          else if (file.isFile) "file"
          else "other"
        val json =
          buildJsonObject {
            put("exists", true)
            put("path", target.normalizedPath)
            put("type", type)
            put("size", if (file.isFile) file.length() else 0L)
            put("modified", Instant.ofEpochMilli(file.lastModified()).toString())
          }
        AndroidToolResult(status = "ok", output = json.toString())
      }
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────

  private fun resolveTarget(rawPath: String): SafPathBoundary.Target? =
    SafPathBoundary.resolve(
      rawPath = rawPath,
      safGrants = grantsProvider(),
      allFilesEnabled = allFilesUsable(),
    )

  private fun denied(rawPath: String): AndroidToolResult =
    fail("invalid_path", "invalid path: ${rawPath.take(40)}")

  private fun treeDoc(grant: SafFolderGrant): DocumentFile? =
    runCatching { DocumentFile.fromTreeUri(context, Uri.parse(grant.uriString)) }.getOrNull()

  private fun resolveSafDoc(grant: SafFolderGrant, segments: List<String>): DocumentFile? {
    var current = treeDoc(grant) ?: return null
    for (seg in segments) {
      current = current.findFile(seg) ?: return null
    }
    return current
  }

  private fun ensureSafParent(grant: SafFolderGrant, parentSegments: List<String>): DocumentFile? {
    var current = treeDoc(grant) ?: return null
    for (seg in parentSegments) {
      val existing = current.findFile(seg)
      current =
        when {
          existing != null && existing.isDirectory -> existing
          existing != null -> return null
          else -> current.createDirectory(seg) ?: return null
        }
    }
    return current
  }

  private data class TextReadResult(val text: String? = null, val error: AndroidToolResult? = null)

  private fun readTextTarget(target: SafPathBoundary.Target): TextReadResult? {
    return when (target) {
      is SafPathBoundary.Target.Saf -> {
        val doc = resolveSafDoc(target.grant, target.segments) ?: return null
        if (!doc.exists()) return null
        if (doc.isDirectory) {
          return TextReadResult(error = fail("is_directory", "path: is a directory; use files_list"))
        }
        val size = doc.length()
        if (size > MAX_READ_BYTES) {
          return TextReadResult(error = fail("too_large", "path: file exceeds 16 MiB limit"))
        }
        val bytes =
          try {
            context.contentResolver.openInputStream(doc.uri)?.use { readUpTo(it, MAX_READ_BYTES) }
              ?: return TextReadResult(error = fail("permission_denied", "path: cannot open SAF stream"))
          } catch (_: Exception) {
            return TextReadResult(error = fail("io_error", "path: failed reading SAF file"))
          }
        if (isBinary(bytes)) {
          TextReadResult(error = fail("binary_file", "path: a binary file, not text"))
        } else {
          TextReadResult(text = bytes.toString(Charsets.UTF_8))
        }
      }
      is SafPathBoundary.Target.Sdcard -> {
        val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
        val file = File(target.normalizedPath)
        if (!SafPathBoundary.verifyRealSdcardContainment(file, sdRoot)) {
          return TextReadResult(error = fail("path_outside_root", "path: symlink escapes /sdcard"))
        }
        if (!file.exists()) return null
        if (file.isDirectory) {
          return TextReadResult(error = fail("is_directory", "path: is a directory; use files_list"))
        }
        if (file.length() > MAX_READ_BYTES) {
          return TextReadResult(error = fail("too_large", "path: file exceeds 16 MiB limit"))
        }
        val bytes =
          try {
            file.inputStream().use { readUpTo(it, MAX_READ_BYTES) }
          } catch (_: Exception) {
            return TextReadResult(error = fail("io_error", "path: failed reading file"))
          }
        if (isBinary(bytes)) {
          TextReadResult(error = fail("binary_file", "path: a binary file, not text"))
        } else {
          TextReadResult(text = bytes.toString(Charsets.UTF_8))
        }
      }
      else -> null
    }
  }

  private fun writeSaf(target: SafPathBoundary.Target.Saf, content: String): AndroidToolResult {
    if (target.segments.isEmpty()) {
      return fail("is_directory", "path: cannot overwrite granted root folder")
    }
    val parent = ensureSafParent(target.grant, target.segments.dropLast(1))
      ?: return fail("not_a_directory", "path: failed creating parent directories")
    val fileName = target.segments.last()
    val existing = parent.findFile(fileName)
    if (existing != null && existing.isDirectory) {
      return fail("is_directory", "path: is a directory")
    }
    val existed = existing != null
    val doc =
      existing ?: run {
        val ext = fileName.substringAfterLast('.', "").lowercase()
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "text/plain"
        parent.createFile(mime, fileName)
          ?: return fail("io_error", "path: could not create file in SAF folder")
      }
    val bytes = content.toByteArray(Charsets.UTF_8)
    try {
      context.contentResolver.openOutputStream(doc.uri, "wt")?.use { out ->
        out.write(bytes)
        out.flush()
      } ?: return fail("permission_denied", "path: could not open SAF file for writing")
    } catch (_: Exception) {
      return fail("io_error", "path: failed writing SAF file")
    }
    return AndroidToolResult(
      status = "ok",
      output = "wrote ${bytes.size} bytes${if (existed) "" else " to a new file"}",
    )
  }

  private fun writeSdcard(target: SafPathBoundary.Target.Sdcard, content: String): AndroidToolResult {
    val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
    val file = File(target.normalizedPath)
    if (!SafPathBoundary.verifyRealSdcardContainment(file.parentFile ?: sdRoot, sdRoot)) {
      return fail("path_outside_root", "path: parent escapes /sdcard")
    }
    if (file.isDirectory) return fail("is_directory", "path: is a directory")
    val existed = file.exists()
    val bytes = content.toByteArray(Charsets.UTF_8)
    return try {
      file.parentFile?.mkdirs()
      if (!SafPathBoundary.verifyRealSdcardContainment(file, sdRoot)) {
        return fail("path_outside_root", "path: target escapes /sdcard")
      }
      file.writeBytes(bytes)
      AndroidToolResult(
        status = "ok",
        output = "wrote ${bytes.size} bytes${if (existed) "" else " to a new file"}",
      )
    } catch (_: SecurityException) {
      fail("permission_denied", "path: permission denied")
    } catch (_: Exception) {
      fail("io_error", "path: failed writing file")
    }
  }

  private fun listVirtualRoot(): AndroidToolResult {
    val entries = ArrayList<String>()
    for (grant in grantsProvider().sortedBy { it.slug }) {
      entries.add("${grant.slug}/")
    }
    if (allFilesUsable()) {
      entries.add("${SafPathBoundary.VIRTUAL_SDCARD}/")
    }
    val output =
      if (entries.isEmpty()) {
        "(empty virtual root — grant a SAF folder or enable All Files access in Settings → Device Access)"
      } else {
        entries.joinToString("\n")
      }
    return AndroidToolResult(status = "ok", output = output)
  }

  private fun listSaf(target: SafPathBoundary.Target.Saf): AndroidToolResult {
    val doc = resolveSafDoc(target.grant, target.segments)
      ?: return fail("not_found", "path: no such directory")
    if (!doc.isDirectory) return fail("not_a_directory", "path: is not a directory")
    val children = doc.listFiles().sortedBy { it.name.orEmpty() }
    val lines = ArrayList<String>()
    for (child in children.take(MAX_LIST_ENTRIES)) {
      val name = child.name ?: continue
      if (child.isDirectory) {
        lines.add("$name/")
      } else {
        lines.add("$name  ${child.length()}")
      }
    }
    return formatListOutput(lines, children.size)
  }

  private fun listSdcard(target: SafPathBoundary.Target.Sdcard): AndroidToolResult {
    val sdRoot = File(SafPathBoundary.ANDROID_SDCARD_ROOT)
    val dir = File(target.normalizedPath)
    if (!SafPathBoundary.verifyRealSdcardContainment(dir, sdRoot)) {
      return fail("path_outside_root", "path: symlink escapes /sdcard")
    }
    if (!dir.exists()) return fail("not_found", "path: no such directory")
    if (!dir.isDirectory) return fail("not_a_directory", "path: is not a directory")
    val children = (dir.listFiles() ?: emptyArray()).sortedBy { it.name }
    val lines = ArrayList<String>()
    for (child in children.take(MAX_LIST_ENTRIES)) {
      if (child.isDirectory) lines.add("${child.name}/")
      else lines.add("${child.name}  ${child.length()}")
    }
    return formatListOutput(lines, children.size)
  }

  private fun formatListOutput(lines: List<String>, totalCount: Int): AndroidToolResult {
    if (totalCount == 0) return AndroidToolResult(status = "ok", output = "(empty directory)")
    val fit = fitLines(lines)
    val output =
      buildString {
        append(lines.subList(0, fit).joinToString("\n"))
        if (fit < totalCount) {
          append("\n[$fit of $totalCount entries shown; narrow it with files_glob]")
        }
      }
    return AndroidToolResult(status = "ok", output = output, truncated = fit < totalCount)
  }

  private fun scanSafFiles(
    dir: DocumentFile,
    prefix: String,
    visitor: (String) -> Boolean,
  ): Boolean {
    for (child in dir.listFiles().sortedBy { it.name.orEmpty() }) {
      val name = child.name ?: continue
      val rel = if (prefix.isEmpty()) name else "$prefix/$name"
      if (child.isDirectory) {
        if (!scanSafFiles(child, rel, visitor)) return false
      } else if (child.isFile) {
        if (!visitor(rel)) return false
      }
    }
    return true
  }

  private fun scanSafEntries(
    dir: DocumentFile,
    prefix: String,
    visitor: (String, DocumentFile) -> Boolean,
  ): Boolean {
    for (child in dir.listFiles().sortedBy { it.name.orEmpty() }) {
      val name = child.name ?: continue
      val rel = if (prefix.isEmpty()) name else "$prefix/$name"
      if (child.isDirectory) {
        if (!scanSafEntries(child, rel, visitor)) return false
      } else if (child.isFile) {
        if (!visitor(rel, child)) return false
      }
    }
    return true
  }

  private fun scanSdcardFiles(
    dir: File,
    sdRoot: File,
    prefix: String,
    visitor: (String) -> Boolean,
  ): Boolean {
    if (!SafPathBoundary.verifyRealSdcardContainment(dir, sdRoot)) return true
    val children = dir.listFiles()?.sortedBy { it.name } ?: return true
    for (child in children) {
      if (!SafPathBoundary.verifyRealSdcardContainment(child, sdRoot)) continue
      val rel = if (prefix.isEmpty()) child.name else "$prefix/${child.name}"
      if (child.isDirectory) {
        if (!scanSdcardFiles(child, sdRoot, rel, visitor)) return false
      } else if (child.isFile) {
        if (!visitor(rel)) return false
      }
    }
    return true
  }

  private fun scanSdcardEntries(
    dir: File,
    sdRoot: File,
    prefix: String,
    visitor: (String, File) -> Boolean,
  ): Boolean {
    if (!SafPathBoundary.verifyRealSdcardContainment(dir, sdRoot)) return true
    val children = dir.listFiles()?.sortedBy { it.name } ?: return true
    for (child in children) {
      if (!SafPathBoundary.verifyRealSdcardContainment(child, sdRoot)) continue
      val rel = if (prefix.isEmpty()) child.name else "$prefix/${child.name}"
      if (child.isDirectory) {
        if (!scanSdcardEntries(child, sdRoot, rel, visitor)) return false
      } else if (child.isFile) {
        if (!visitor(rel, child)) return false
      }
    }
    return true
  }

  private fun readSafBytesLimited(doc: DocumentFile, maxBytes: Int): ByteArray? {
    if (doc.length() > maxBytes) return null
    return runCatching {
      context.contentResolver.openInputStream(doc.uri)?.use { readUpTo(it, maxBytes) }
    }.getOrNull()
  }

  private fun readFileBytesLimited(file: File, maxBytes: Int): ByteArray? {
    if (file.length() > maxBytes) return null
    return runCatching {
      file.inputStream().use { readUpTo(it, maxBytes) }
    }.getOrNull()
  }

  private fun readUpTo(stream: java.io.InputStream, maxBytes: Int): ByteArray {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(8192)
    var total = 0
    while (true) {
      val n = stream.read(buf)
      if (n <= 0) break
      total += n
      if (total > maxBytes) throw IllegalStateException("file too large")
      out.write(buf, 0, n)
    }
    return out.toByteArray()
  }

  private fun isBinary(bytes: ByteArray): Boolean {
    val limit = minOf(bytes.size, BINARY_SNIFF_BYTES)
    for (i in 0 until limit) {
      if (bytes[i].toInt() == 0) return true
    }
    return false
  }

  private fun fitLines(lines: List<String>): Int {
    var used = 0
    for (i in lines.indices) {
      used += lines[i].length + 1
      if (used > OUTPUT_BUDGET) return i
    }
    return lines.size
  }

  private fun countOccurrences(text: String, needle: String): Int {
    var count = 0
    var idx = text.indexOf(needle)
    while (idx != -1) {
      count++
      idx = text.indexOf(needle, idx + needle.length)
    }
    return count
  }

  private fun globToRegex(glob: String): Regex? {
    return try {
      val sb = StringBuilder("^")
      var i = 0
      while (i < glob.length) {
        val c = glob[i]
        when (c) {
          '*' -> {
            if (i + 1 < glob.length && glob[i + 1] == '*') {
              if (i + 2 < glob.length && glob[i + 2] == '/') {
                sb.append("(?:.*/)?")
                i += 3
                continue
              }
              sb.append(".*")
              i += 2
              continue
            }
            sb.append("[^/]*")
          }
          '?' -> sb.append("[^/]")
          '.', '(', ')', '+', '|', '^', '$', '@', '%', '\\' -> {
            sb.append('\\').append(c)
          }
          else -> sb.append(c)
        }
        i++
      }
      sb.append('$')
      Regex(sb.toString())
    } catch (_: Exception) {
      null
    }
  }

  private fun str(obj: JsonObject, key: String): String? =
    (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }

  private fun int(obj: JsonObject, key: String): Int? =
    (obj[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
}
