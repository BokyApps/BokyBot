package dev.bokybot.app.ui.settings.sections

import androidx.compose.material3.*
import androidx.compose.runtime.*
import dev.bokybot.app.protocol.*
import dev.bokybot.app.ui.settings.SettingsController

internal fun RegistryEntryView.matchesRegistry(query: String, installedOnly: Boolean): Boolean =
  (!installedOnly || installed) && listOf(name, description, kind, version.orEmpty())
    .any { it.contains(query.trim(), ignoreCase = true) }

@Composable
fun RegistrySettingsSection(
  settings: SettingsController,
  onShowToast: (String) -> Unit,
) {
  AgentPanel(settings, onShowToast) { actions, _ ->
    var query by remember { mutableStateOf("") }
    var installedOnly by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<RegistryEntryView?>(null) }
    AgentField("Search the registry", query) { query = it }
    AgentCheck("Installed only", installedOnly) { installedOnly = it }
    AgentData(actions, load = { registryList().entries }) { entries ->
      val matches = entries.filter { it.matchesRegistry(query, installedOnly) }
      if (matches.isEmpty()) AgentNote(if (entries.isEmpty()) "The registry is empty." else "No matches.")
      matches.forEach { entry ->
        AgentCard(entry.name, { selected = entry }) {
          AgentRow {
            AgentBadge(listOfNotNull(entry.kind, entry.version).joinToString(" "))
            if (entry.installed) AgentBadge("Installed")
            if (entry.updateAvailable) AgentBadge("Update available")
          }
          Text(entry.description)
        }
      }
    }
    selected?.let { entry ->
      AgentDialog(actions, entry.name, { selected = null }, "Close") {
        Text(entry.description)
        AgentNote(listOfNotNull(entry.kind, entry.version).joinToString(" · "))
        AgentNote(entry.source.url ?: "Bundled with the Hub")
        entry.hash?.let { AgentNote(it) }
        when {
          entry.kind == "plugin" -> AgentNote("Plugin installation isn't available yet.")
          entry.installed && !entry.updateAvailable -> AgentBadge("Installed")
          else -> {
            AgentNote("Your bots read these instructions. Only install skills you trust.")
            Button({
              actions.submit("Install from registry", call = { registryInstall(entry.name) }) {
                selected = null
                onShowToast("Installed ${it.name}.")
              }
            }, enabled = !actions.busy) { Text(if (entry.installed) "Update" else "Install") }
          }
        }
      }
    }
  }
}
