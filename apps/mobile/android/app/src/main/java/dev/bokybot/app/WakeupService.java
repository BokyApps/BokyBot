package dev.bokybot.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import org.unifiedpush.android.connector.FailedReason;
import org.unifiedpush.android.connector.PushService;
import org.unifiedpush.android.connector.data.PushEndpoint;
import org.unifiedpush.android.connector.data.PushMessage;

public class WakeupService extends PushService {
    @Override public void onNewEndpoint(PushEndpoint endpoint, String instance) { MobileShell.endpoint(endpoint); }
    @Override public void onRegistrationFailed(FailedReason reason, String instance) { MobileShell.registrationFailed(); }
    @Override public void onUnregistered(String instance) {
        getSharedPreferences("push", 0).edit().putBoolean("enabled", false).apply();
    }
    @Override public void onMessage(PushMessage ignored, String instance) {
        if (!getSharedPreferences("push", 0).getBoolean("enabled", false)) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(
            new NotificationChannel("activity", "BokyBot activity", NotificationManager.IMPORTANCE_DEFAULT));
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        // INV-07 / T3.09: neither the payload nor any chat or approval text appears on the lock screen.
        try {
            manager.notify(1, new NotificationCompat.Builder(this, "activity")
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("BokyBot").setContentText("Open BokyBot to see what changed.")
                .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setContentIntent(tap).setAutoCancel(true).build());
        } catch (SecurityException ignoredPermission) { }
    }
}
