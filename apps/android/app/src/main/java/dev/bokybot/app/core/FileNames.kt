package dev.bokybot.app.core

/**
 * A safe file name for a download (AA-01). `URLUtil.guessFileName` takes the name from the
 * URL and `Content-Disposition`, both of which the Hub's page controls, so a name must not
 * be able to escape the Downloads directory, hide itself, or carry control characters into
 * the system UI.
 */
object FileNames {
  const val MAX_LENGTH = 120

  /** Characters Windows and FAT reject; Android's external storage is happier without them. */
  private const val ILLEGAL = "<>:\"/\\|?*"

  fun sanitize(raw: String): String {
    val out = StringBuilder(raw.length)
    for (char in raw) {
      when {
        char.isISOControl() || char.code in 0x7f..0x9f -> Unit
        char in ILLEGAL -> out.append('_')
        isFormat(char) -> Unit
        else -> out.append(char)
      }
    }
    // No leading dot: a hidden file in Downloads is a surprise, and a name of only dots is
    // no name at all.
    var name = out.toString().trim().trimStart('.').trimEnd('.', ' ')
    if (name.length > MAX_LENGTH) name = name.substring(0, MAX_LENGTH).trimEnd('.', ' ')
    return name.ifEmpty { "download" }
  }

  // Bidi controls and zero-width characters can make "exe.txt" read as "txt.exe" in a file
  // manager. They have no place in a download name.
  private fun isFormat(char: Char): Boolean = Character.getType(char) == Character.FORMAT.toInt()
}
