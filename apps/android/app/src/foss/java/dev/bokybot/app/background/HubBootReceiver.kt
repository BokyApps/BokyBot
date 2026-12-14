package dev.bokybot.app.background

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.bokybot.app.BokyApp

/** Restores the persistent FOSS background connection after device reboot or app upgrade. */
class HubBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    val action = intent?.action ?: return
    if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) {
      return
    }
    val container = (context.applicationContext as? BokyApp)?.container ?: return
    container.syncBackgroundConnectionFromBoot()
  }
}
