package dev.bokybot.app.node

import java.util.Locale

enum class ShellExecutionTarget {
  APP_SANDBOX_SH,
  SHIZUKU_UID_2000,
  ROOT_SU,
}

sealed interface ShellRouteDecision {
  data class Allow(val target: ShellExecutionTarget, val usesRoot: Boolean) : ShellRouteDecision

  data class Refuse(val code: String, val message: String) : ShellRouteDecision
}

/**
 * Enforces `SEC-50` & explicit root gating on Android `shell` commands:
 *
 * Ordinary commands NEVER silently wrap in `su`, even at Level 4. A command only reaches `su`
 * when it explicitly names a root helper (`su`, `sudo`, `doas`, `pkexec`, `run0`) AND
 * [AndroidCapability.FULL_SHELL] is currently active (FGS running + Level 4 root enabled).
 */
object AndroidShellRouter {
  private val ROOT_HELPERS = setOf("sudo", "doas", "pkexec", "su", "run0")
  private val WORD_BREAK = Regex("[\\s;&|()<>`{}=$!,/\\\\]+")

  fun detectRootHelper(command: String): String? {
    val unquoted = command.replace("\"", "").replace("'", "")
    for (line in listOf(unquoted, unquoted.replace("\\", ""))) {
      for (word in line.split(WORD_BREAK)) {
        val name = word.lowercase(Locale.ROOT).removeSuffix(".exe")
        if (name in ROOT_HELPERS) return name
      }
    }
    return null
  }

  fun route(
    command: String,
    activeCapabilities: Set<AndroidCapability>,
  ): ShellRouteDecision {
    if (command.isBlank()) {
      return ShellRouteDecision.Refuse("invalid_params", "shell: command is empty")
    }
    val helper = detectRootHelper(command)
    if (helper != null) {
      return if (AndroidCapability.FULL_SHELL in activeCapabilities) {
        ShellRouteDecision.Allow(ShellExecutionTarget.ROOT_SU, usesRoot = true)
      } else {
        ShellRouteDecision.Refuse(
          "root_not_enabled",
          "shell: root commands require Level 4 (Full Control + Root) and explicit approval",
        )
      }
    }
    return if (AndroidCapability.ADB_SHELL in activeCapabilities) {
      ShellRouteDecision.Allow(ShellExecutionTarget.SHIZUKU_UID_2000, usesRoot = false)
    } else {
      ShellRouteDecision.Allow(ShellExecutionTarget.APP_SANDBOX_SH, usesRoot = false)
    }
  }
}
