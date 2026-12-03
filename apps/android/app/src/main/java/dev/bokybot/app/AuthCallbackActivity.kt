package dev.bokybot.app

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * `bokybot://auth` lands here (AA-01) and goes straight to the HubActivity that started the
 * sign-in. The callback is untrusted input, so this activity hands it over untouched:
 * HubActivity checks the state and exchanges the code, and a callback with a state that
 * does not match is ignored.
 */
class AuthCallbackActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val callback = intent?.dataString
    val hubId = PendingSignIn(this).hubId()
    if (callback != null && hubId != null) {
      val forward =
        Intent(this, HubActivity::class.java)
          .putExtra(HubActivity.EXTRA_CALLBACK, callback)
          .putExtra(HubActivity.EXTRA_HUB_ID, hubId)
          .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      startActivity(forward)
    }
    finish()
  }
}
