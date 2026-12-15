package dev.bokybot.app.node.shizuku

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.DeadObjectException
import android.os.IBinder
import android.os.RemoteException
import dev.bokybot.app.node.ShizukuStatus
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import rikka.shizuku.Shizuku

data class ShizukuExecResult(
  val ok: Boolean,
  val exitCode: Int,
  val output: String,
  val truncated: Boolean,
  val errorCode: String? = null,
  val errorMessage: String? = null,
)

/**
 * Manages lifecycle, permissions, and UserService IPC to [ShizukuShellUserService] (UID 2000).
 *
 * Fails closed when Shizuku is unbound or disconnects and never escalates to root.
 */
class ShizukuBridge(
  private val context: Context,
  private val applicationId: String,
  private val onStatusChanged: (ShizukuStatus) -> Unit,
) {
  private val appContext: Context = context.applicationContext

  @Volatile private var shellService: IShizukuShellService? = null
  private val binding = AtomicBoolean(false)
  private val registered = AtomicBoolean(false)

  private val userServiceArgs: Shizuku.UserServiceArgs by lazy {
    Shizuku.UserServiceArgs(
      ComponentName(applicationId, ShizukuShellUserService::class.java.name),
    )
      .daemon(false)
      .processNameSuffix("shizuku_node")
      .debuggable(false)
      .version(1)
  }

  private val serviceConnection =
    object : ServiceConnection {
      override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
        binding.set(false)
        shellService = binder?.let { IShizukuShellService.Stub.asInterface(it) }
        notifyStatus()
      }

      override fun onServiceDisconnected(name: ComponentName?) {
        binding.set(false)
        shellService = null
        notifyStatus()
      }

      override fun onBindingDied(name: ComponentName?) {
        binding.set(false)
        shellService = null
        notifyStatus()
      }

      override fun onNullBinding(name: ComponentName?) {
        binding.set(false)
        shellService = null
        notifyStatus()
      }
    }

  private val binderReceivedListener =
    Shizuku.OnBinderReceivedListener {
      if (hasShizukuPermission()) {
        bindUserServiceIfNeeded()
      }
      notifyStatus()
    }

  private val binderDeadListener =
    Shizuku.OnBinderDeadListener {
      binding.set(false)
      shellService = null
      notifyStatus()
    }

  private val permissionResultListener =
    Shizuku.OnRequestPermissionResultListener { requestCode, grantResult ->
      if (requestCode != REQUEST_CODE) return@OnRequestPermissionResultListener
      if (grantResult == PackageManager.PERMISSION_GRANTED) {
        bindUserServiceIfNeeded()
      }
      notifyStatus()
    }

  fun currentStatus(): ShizukuStatus {
    val binderAlive = runCatching { Shizuku.pingBinder() }.getOrDefault(false)
    val installed = isShizukuPackageInstalled() || binderAlive
    val permissionGranted =
      if (binderAlive) {
        hasShizukuPermission()
      } else {
        false
      }
    val current = shellService
    val serviceAlive =
      current != null && runCatching { current.asBinder().isBinderAlive }.getOrDefault(false)
    if (current != null && !serviceAlive) {
      shellService = null
    }
    return ShizukuStatus(
      installed = installed,
      binderAlive = binderAlive,
      permissionGranted = permissionGranted,
      serviceBound = binderAlive && permissionGranted && serviceAlive,
    )
  }

  fun register() {
    if (!registered.compareAndSet(false, true)) {
      notifyStatus()
      return
    }
    Shizuku.addBinderReceivedListenerSticky(binderReceivedListener)
    Shizuku.addBinderDeadListener(binderDeadListener)
    Shizuku.addRequestPermissionResultListener(permissionResultListener)
    if (runCatching { Shizuku.pingBinder() }.getOrDefault(false) && hasShizukuPermission()) {
      bindUserServiceIfNeeded()
    }
    notifyStatus()
  }

  fun unregister() {
    if (!registered.compareAndSet(true, false)) return
    runCatching { Shizuku.removeBinderReceivedListener(binderReceivedListener) }
    runCatching { Shizuku.removeBinderDeadListener(binderDeadListener) }
    runCatching { Shizuku.removeRequestPermissionResultListener(permissionResultListener) }
    unbindUserServiceSafely()
    notifyStatus()
  }

  fun requestPermission() {
    if (!runCatching { Shizuku.pingBinder() }.getOrDefault(false)) {
      notifyStatus()
      return
    }
    if (hasShizukuPermission()) {
      bindUserServiceIfNeeded()
      notifyStatus()
      return
    }
    runCatching { Shizuku.requestPermission(REQUEST_CODE) }
  }

  fun reconnect() {
    unbindUserServiceSafely()
    val binderAlive = runCatching { Shizuku.pingBinder() }.getOrDefault(false)
    if (!binderAlive) {
      notifyStatus()
      return
    }
    if (hasShizukuPermission()) {
      bindUserServiceIfNeeded()
      notifyStatus()
    } else {
      notifyStatus()
      runCatching { Shizuku.requestPermission(REQUEST_CODE) }
    }
  }

  suspend fun exec(
    command: String,
    cwd: String? = null,
    timeoutMs: Long = 30_000L,
    maxOutputBytes: Int = 128_000,
  ): ShizukuExecResult =
    withContext(Dispatchers.IO) {
      val service = activeServiceOrNull()
      if (service == null) {
        return@withContext ShizukuExecResult(
          ok = false,
          exitCode = -1,
          output = "",
          truncated = false,
          errorCode = "shizuku_unavailable",
          errorMessage = "Shizuku shell service is not bound; reconnect Shizuku in Device Access settings",
        )
      }

      val rawJson =
        try {
          service.execCommand(command, cwd, timeoutMs, maxOutputBytes)
        } catch (_: DeadObjectException) {
          onRemoteDisconnect()
          return@withContext ShizukuExecResult(
            ok = false,
            exitCode = -1,
            output = "",
            truncated = false,
            errorCode = "shizuku_disconnected",
            errorMessage = "Shizuku service disconnected; reconnect Shizuku in Device Access settings",
          )
        } catch (e: RemoteException) {
          onRemoteDisconnect()
          return@withContext ShizukuExecResult(
            ok = false,
            exitCode = -1,
            output = "",
            truncated = false,
            errorCode = "shizuku_disconnected",
            errorMessage = e.message ?: "Shizuku IPC failed",
          )
        } catch (e: Exception) {
          return@withContext ShizukuExecResult(
            ok = false,
            exitCode = -1,
            output = "",
            truncated = false,
            errorCode = "shizuku_error",
            errorMessage = e.message ?: "Shizuku execution failed",
          )
        }

      parseExecResponse(rawJson)
    }

  suspend fun captureScreenshotPng(): ByteArray? =
    withContext(Dispatchers.IO) {
      val service = activeServiceOrNull() ?: return@withContext null
      try {
        val bytes = service.captureScreenPng() ?: return@withContext null
        if (bytes.isEmpty() || bytes.size > MAX_SCREENSHOT_BYTES) null else bytes
      } catch (_: DeadObjectException) {
        onRemoteDisconnect()
        null
      } catch (_: RemoteException) {
        onRemoteDisconnect()
        null
      } catch (_: Exception) {
        null
      }
    }

  private fun parseExecResponse(rawJson: String?): ShizukuExecResult {
    if (rawJson.isNullOrBlank()) {
      return ShizukuExecResult(
        ok = false,
        exitCode = -1,
        output = "",
        truncated = false,
        errorCode = "shizuku_error",
        errorMessage = "Empty response from Shizuku shell service",
      )
    }
    return try {
      val json = JSONObject(rawJson)
      val ok = json.optBoolean("ok", false)
      val exitCode = json.optInt("exitCode", -1)
      val output = json.optString("output", "")
      val truncated = json.optBoolean("truncated", false)
      val timedOut = json.optBoolean("timedOut", false)
      val errorMsg =
        if (!json.has("error") || json.isNull("error")) {
          null
        } else {
          json.optString("error").takeIf { it.isNotEmpty() }
        }
      val errorCode =
        when {
          timedOut -> "timeout"
          !ok && errorMsg != null -> "exec_error"
          else -> null
        }
      ShizukuExecResult(
        ok = ok,
        exitCode = exitCode,
        output = output,
        truncated = truncated,
        errorCode = errorCode,
        errorMessage = errorMsg,
      )
    } catch (e: Exception) {
      ShizukuExecResult(
        ok = false,
        exitCode = -1,
        output = "",
        truncated = false,
        errorCode = "shizuku_error",
        errorMessage = e.message ?: "Malformed response from Shizuku shell service",
      )
    }
  }

  private fun activeServiceOrNull(): IShizukuShellService? {
    val binderAlive = runCatching { Shizuku.pingBinder() }.getOrDefault(false)
    val service = shellService
    if (!binderAlive || service == null) {
      if (service != null) onRemoteDisconnect()
      return null
    }
    val alive = runCatching { service.asBinder().isBinderAlive }.getOrDefault(false)
    if (!alive) {
      onRemoteDisconnect()
      return null
    }
    return service
  }

  private fun onRemoteDisconnect() {
    binding.set(false)
    shellService = null
    notifyStatus()
  }

  private fun bindUserServiceIfNeeded() {
    val current = shellService
    if (current != null && runCatching { current.asBinder().isBinderAlive }.getOrDefault(false)) {
      return
    }
    if (!binding.compareAndSet(false, true)) return
    val started = runCatching { Shizuku.bindUserService(userServiceArgs, serviceConnection) }
    if (started.isFailure) {
      binding.set(false)
      shellService = null
    }
  }

  private fun unbindUserServiceSafely() {
    binding.set(false)
    shellService = null
    if (runCatching { Shizuku.pingBinder() }.getOrDefault(false)) {
      runCatching { Shizuku.unbindUserService(userServiceArgs, serviceConnection, true) }
    }
  }

  private fun hasShizukuPermission(): Boolean =
    runCatching { Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED }
      .getOrDefault(false)

  private fun isShizukuPackageInstalled(): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        appContext.packageManager.getPackageInfo(
          SHIZUKU_MANAGER_PACKAGE,
          PackageManager.PackageInfoFlags.of(0L),
        )
      } else {
        @Suppress("DEPRECATION")
        appContext.packageManager.getPackageInfo(SHIZUKU_MANAGER_PACKAGE, 0)
      }
      true
    } catch (_: PackageManager.NameNotFoundException) {
      false
    } catch (_: Exception) {
      false
    }
  }

  private fun notifyStatus() {
    onStatusChanged(currentStatus())
  }

  companion object {
    const val SHIZUKU_MANAGER_PACKAGE = "moe.shizuku.privileged.api"
    private const val REQUEST_CODE = 4201
    private const val MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024
  }
}
