package dev.bokybot.app.core

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build

/**
 * This app's own content-provider authorities, from the package manager rather than a constant,
 * so a provider added later is refused without a code change. The download FileProvider is the
 * one today; neither a share sender nor a file picker may make the app read its private files
 * through it ([SharePolicy.uriRefusal]).
 */
object OwnProviders {
  fun authorities(context: Context): Set<String> =
    try {
      val pm = context.packageManager
      val info =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          pm.getPackageInfo(
            context.packageName,
            PackageManager.PackageInfoFlags.of(PackageManager.GET_PROVIDERS.toLong()),
          )
        } else {
          @Suppress("DEPRECATION")
          pm.getPackageInfo(context.packageName, PackageManager.GET_PROVIDERS)
        }
      info.providers
        ?.flatMap { provider ->
          provider.authority?.split(';').orEmpty().mapNotNull { part ->
            part.trim().takeIf { it.isNotEmpty() }
          }
        }
        ?.toSet()
        ?.ifEmpty { null }
        ?: setOf("${context.packageName}.downloads")
    } catch (_: Exception) {
      // The provider list is the rule; if it cannot be read, the one provider this app ships
      // is still refused rather than letting a URI through unchecked.
      setOf("${context.packageName}.downloads")
    }
}
