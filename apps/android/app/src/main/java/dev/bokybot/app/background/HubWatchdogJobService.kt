package dev.bokybot.app.background

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import dev.bokybot.app.BokyApp
import dev.bokybot.app.rpc.ConnectionState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Periodic `JobScheduler` watchdog that recovers the Hub WebSocket connection if Android killed
 * [HubConnectionService], catches up missed notifications during Doze/network transitions, and
 * triggers throttled background update checks.
 */
class HubWatchdogJobService : JobService() {
  companion object {
    const val JOB_ID = 41010
    const val INTERVAL_MS = 15L * 60L * 1000L

    fun schedule(context: Context) {
      val appCtx = context.applicationContext
      val scheduler = appCtx.getSystemService(JobScheduler::class.java) ?: return
      if (scheduler.getPendingJob(JOB_ID) != null) return
      val component = ComponentName(appCtx, HubWatchdogJobService::class.java)
      val info =
        JobInfo.Builder(JOB_ID, component)
          .setPeriodic(INTERVAL_MS)
          .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
          .setPersisted(true)
          .build()
      runCatching { scheduler.schedule(info) }
    }

    fun cancel(context: Context) {
      val scheduler = context.applicationContext.getSystemService(JobScheduler::class.java) ?: return
      runCatching { scheduler.cancel(JOB_ID) }
    }
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private var activeJob: Job? = null

  override fun onStartJob(params: JobParameters?): Boolean {
    val container = (applicationContext as? BokyApp)?.container ?: return false
    activeJob?.cancel()
    activeJob =
      scope.launch {
        try {
          val hub = container.activeHub.value
          if (hub != null && container.backgroundConnection.state.value.enabled) {
            container.ensureActiveHubConnectedForBackground()
            val client = container.activeClient.value
            if (client != null) {
              withTimeoutOrNull(15_000L) {
                client.connectionState.first {
                  it == ConnectionState.Live ||
                    it is ConnectionState.AuthRequired ||
                    it is ConnectionState.HubKeyChanged ||
                    it is ConnectionState.UnsupportedProtocol ||
                    it == ConnectionState.Closed
                }
              }
            }
          }
          val activeHub = container.activeHub.value
          if (activeHub != null) {
            container.appUpdater.checkIfDueSyncFromBackground(activeHub)
          }
        } finally {
          jobFinished(params, false)
        }
      }
    return true
  }

  override fun onStopJob(params: JobParameters?): Boolean {
    activeJob?.cancel()
    activeJob = null
    return true
  }

  override fun onDestroy() {
    scope.cancel()
    super.onDestroy()
  }
}
