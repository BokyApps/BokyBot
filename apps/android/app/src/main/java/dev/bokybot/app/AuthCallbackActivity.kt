package dev.bokybot.app

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * `bokybot://auth` lands here (AA-01) and goes straight to [MainActivity] so the pending PKCE
 * attempt can verify the state and exchange the code for a session token.
 */
class AuthCallbackActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val callback = intent?.dataString
    val hubId = PendingSignIn(this).hubId()
    if (callback != null && hubId != null) {
      val forward =
        Intent(this, MainActivity::class.java)
          .putExtra(MainActivity.EXTRA_CALLBACK, callback)
          .putExtra(MainActivity.EXTRA_HUB_ID, hubId)
          .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      startActivity(forward)
    }
    finish()
  }
}
