package dev.bokybot.app;

import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

@CapacitorPlugin(name = "MobileTransport")
public class MobileTransport extends Plugin {
    private static final int MAX = 1024 * 1024;
    private final Map<String, WebSocket> sockets = new ConcurrentHashMap<>();
    // INV-18: use Android's TLS verifier, with no credential-bearing redirects or cookies.
    private final OkHttpClient http = new OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false).callTimeout(60, TimeUnit.SECONDS).build();

    static boolean allowed(String value, boolean socket) {
        try {
            URI url = new URI(value);
            if (value.length() > 2048 || url.getHost() == null || url.getRawUserInfo() != null ||
                url.getRawQuery() != null || url.getRawFragment() != null) return false;
            if (!(socket ? "wss" : "https").equals(url.getScheme())) return false;
            String path = url.getRawPath();
            return socket ? "/ws/client".equals(path) :
                "/api/auth/app/exchange".equals(path) || "/api/voice/transcribe".equals(path);
        } catch (Exception error) { return false; }
    }

    private void event(String id, String type, String data) {
        JSObject event = new JSObject();
        event.put("id", id);
        event.put("type", type);
        if (data != null) event.put("data", data);
        notifyListeners("socket", event);
    }

    @PluginMethod public synchronized void open(PluginCall call) {
        String id = call.getString("id", "");
        String url = call.getString("url", "");
        if (!id.matches("[a-zA-Z0-9-]{1,64}") || !allowed(url, true) || sockets.containsKey(id) || sockets.size() >= 4) {
            call.reject("The socket request is invalid");
            return;
        }
        WebSocket socket = http.newWebSocket(new Request.Builder().url(url).build(), new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) { event(id, "open", null); }
            @Override public void onMessage(WebSocket ws, String text) {
                if (text.length() > MAX || text.getBytes(StandardCharsets.UTF_8).length > MAX) { ws.cancel(); event(id, "error", null); }
                else event(id, "message", text);
            }
            @Override public void onMessage(WebSocket ws, ByteString bytes) { ws.cancel(); event(id, "error", null); }
            @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(1000, ""); }
            @Override public void onClosed(WebSocket ws, int code, String reason) { sockets.remove(id, ws); event(id, "close", null); }
            @Override public void onFailure(WebSocket ws, Throwable error, Response response) { sockets.remove(id, ws); event(id, "error", null); }
        });
        sockets.put(id, socket);
        call.resolve();
    }

    @PluginMethod public void send(PluginCall call) {
        WebSocket socket = sockets.get(call.getString("id", ""));
        String data = call.getString("data", "");
        if (socket == null || data.length() > MAX || data.getBytes(StandardCharsets.UTF_8).length > MAX || !socket.send(data))
            call.reject("The socket could not send");
        else call.resolve();
    }

    @PluginMethod public void close(PluginCall call) {
        WebSocket socket = sockets.remove(call.getString("id", ""));
        if (socket != null) socket.cancel();
        call.resolve();
    }

    @PluginMethod public void request(PluginCall call) {
        try {
            String url = call.getString("url", "");
            String encoded = call.getString("body", "");
            String type = call.getString("contentType", "");
            String token = call.getString("token", "");
            if (!allowed(url, false) || encoded.length() > 700000 || token.length() > 4096 ||
                !("application/json".equals(type) || type.matches("audio/(webm|ogg|mp4|mpeg|wav|aac)")))
                throw new IllegalArgumentException();
            byte[] body = Base64.decode(encoded, Base64.NO_WRAP);
            if (body.length > 512 * 1024) throw new IllegalArgumentException();
            Request.Builder request = new Request.Builder().url(url).post(RequestBody.create(body, MediaType.get(type)));
            if (!token.isEmpty()) request.header("Authorization", "Bearer " + token);
            http.newCall(request.build()).enqueue(new Callback() {
                @Override public void onFailure(Call request, java.io.IOException error) { call.reject("The Hub could not be reached"); }
                @Override public void onResponse(Call request, Response response) {
                    try (response; InputStream stream = response.body().byteStream(); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                        byte[] chunk = new byte[8192];
                        int size;
                        while ((size = stream.read(chunk)) != -1) {
                            if (output.size() + size > MAX) throw new java.io.IOException();
                            output.write(chunk, 0, size);
                        }
                        JSObject result = new JSObject();
                        result.put("status", response.code());
                        result.put("data", output.toString("UTF-8"));
                        call.resolve(result);
                    } catch (Exception error) { call.reject("The Hub response could not be read"); }
                }
            });
        } catch (Exception error) { call.reject("The Hub request is invalid"); }
    }

    @Override protected void handleOnDestroy() {
        for (WebSocket socket : sockets.values()) socket.cancel();
        sockets.clear();
        http.dispatcher().cancelAll();
        http.connectionPool().evictAll();
    }
}
