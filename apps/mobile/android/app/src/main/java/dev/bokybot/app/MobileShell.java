package dev.bokybot.app;

import android.Manifest;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.unifiedpush.android.connector.UnifiedPush;
import org.unifiedpush.android.connector.data.PushEndpoint;

@CapacitorPlugin(name = "MobileShell", permissions = {
    @Permission(alias = "microphone", strings = {Manifest.permission.RECORD_AUDIO}),
    @Permission(alias = "notifications", strings = {Manifest.permission.POST_NOTIFICATIONS})
})
public class MobileShell extends Plugin {
    private static final String KEY = "boky.mobile.store";
    private static WeakReference<MobileShell> current = new WeakReference<>(null);
    private final Handler timer = new Handler(Looper.getMainLooper());
    private PluginCall registration;
    private JSObject pendingShare = new JSObject();
    private SharedPreferences store() { return getContext().getSharedPreferences("secure", 0); }

    @Override public void load() {
        current = new WeakReference<>(this);
        receiveShare(getActivity().getIntent());
    }

    private SecretKey key() throws Exception {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        if (!keys.containsAlias(KEY)) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(KEY,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            generator.generateKey();
        }
        return (SecretKey) keys.getKey(KEY, null);
    }

    private String field(PluginCall call) {
        String name = call.getString("key", "");
        if (name.isEmpty() || name.length() > 2048) throw new IllegalArgumentException();
        return name;
    }

    @PluginMethod public void get(PluginCall call) {
        try {
            String saved = store().getString(field(call), null);
            JSObject answer = new JSObject();
            if (saved == null) answer.put("value", JSObject.NULL);
            else {
                String[] parts = saved.split(":", -1);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
                cipher.updateAAD(field(call).getBytes(StandardCharsets.UTF_8));
                answer.put("value", new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8));
            }
            call.resolve(answer);
        } catch (Exception error) { call.reject("The secure store could not be read"); }
    }

    @PluginMethod public void set(PluginCall call) {
        try {
            String name = field(call);
            String value = call.getString("value", "");
            if (value.length() > 4096) throw new IllegalArgumentException();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            String saved = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":" +
                Base64.encodeToString(cipher.doFinal(value.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
            if (!store().edit().putString(name, saved).commit()) throw new IllegalStateException();
            call.resolve();
        } catch (Exception error) { call.reject("The secure store could not be written"); }
    }

    @PluginMethod public void remove(PluginCall call) {
        try {
            if (!store().edit().remove(field(call)).commit()) throw new IllegalStateException();
            call.resolve();
        } catch (Exception error) { call.reject("The secure store could not be cleared"); }
    }

    private static String bounded(CharSequence text) {
        return text == null ? "" : text.subSequence(0, Math.min(text.length(), 64000)).toString();
    }

    private void receiveShare(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction()) || !"text/plain".equals(intent.getType())) return;
        // T3.10: a share only fills a draft. Do not read URI attachments or follow URLs.
        JSObject share = new JSObject();
        share.put("text", bounded(intent.getCharSequenceExtra(Intent.EXTRA_TEXT)));
        share.put("title", bounded(intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)));
        if (hasListeners("shared")) {
            pendingShare = new JSObject();
            notifyListeners("shared", share);
        } else pendingShare = share;
        intent.removeExtra(Intent.EXTRA_TEXT);
        intent.removeExtra(Intent.EXTRA_SUBJECT);
    }

    @Override protected void handleOnNewIntent(Intent intent) { receiveShare(intent); }

    @PluginMethod public void takeShare(PluginCall call) {
        JSObject share = pendingShare;
        pendingShare = new JSObject();
        call.resolve(share);
    }

    @PluginMethod public void microphone(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) call.resolve();
        else requestPermissionForAlias("microphone", call, "microphoneResult");
    }

    @PermissionCallback private void microphoneResult(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) call.resolve();
        else call.reject("Microphone permission was refused");
    }

    @PluginMethod public void register(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED)
            requestPermissionForAlias("notifications", call, "notificationResult");
        else notificationResult(call);
    }

    @PermissionCallback private void notificationResult(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            call.reject("Notification permission was refused");
            return;
        }
        String vapid = call.getString("vapid", "");
        if (!vapid.matches("[A-Za-z0-9_-]{87}") || registration != null) {
            call.reject("Push registration is invalid or already pending");
            return;
        }
        registration = call;
        timer.postDelayed(() -> finishRegistration(null), 30000);
        getActivity().runOnUiThread(() -> UnifiedPush.tryUseCurrentOrDefaultDistributor(getActivity(), success -> {
            if (!success) finishRegistration(null);
            else {
                try { UnifiedPush.register(getContext(), "default", "BokyBot", vapid); }
                catch (Exception error) { finishRegistration(null); }
            }
            return kotlin.Unit.INSTANCE;
        }));
    }

    private void finishRegistration(JSObject endpoint) {
        PluginCall call = registration;
        if (call == null) return;
        registration = null;
        timer.removeCallbacksAndMessages(null);
        if (endpoint == null) call.reject("Push registration failed; install or select a UnifiedPush distributor");
        else {
            getContext().getSharedPreferences("push", 0).edit().putBoolean("enabled", true).apply();
            call.resolve(endpoint);
        }
    }

    static void endpoint(PushEndpoint endpoint) {
        MobileShell shell = current.get();
        if (shell == null || endpoint.getPubKeySet() == null) return;
        JSObject keys = new JSObject();
        keys.put("p256dh", endpoint.getPubKeySet().getPubKey());
        keys.put("auth", endpoint.getPubKeySet().getAuth());
        JSObject result = new JSObject();
        result.put("endpoint", endpoint.getUrl());
        result.put("keys", keys);
        shell.timer.post(() -> shell.finishRegistration(result));
    }

    static void registrationFailed() {
        MobileShell shell = current.get();
        if (shell != null) shell.timer.post(() -> shell.finishRegistration(null));
    }

    @PluginMethod public void unregister(PluginCall call) {
        getContext().getSharedPreferences("push", 0).edit().putBoolean("enabled", false).apply();
        UnifiedPush.unregister(getContext(), "default");
        call.resolve();
    }

    @Override protected void handleOnDestroy() {
        finishRegistration(null);
        if (current.get() == this) current.clear();
    }
}
