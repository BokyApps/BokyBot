package dev.bokybot.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class MobileTransportTest {
    @Test public void transportAllowsOnlyTlsAndTheClientEndpoints() {
        assertTrue(MobileTransport.allowed("https://hub.example/api/auth/app/exchange", false));
        assertTrue(MobileTransport.allowed("wss://hub.example/ws/client", true));
        for (String url : new String[]{"ws://hub.example/ws/client", "wss://user:secret@hub.example/ws/client", "wss://hub.example/ws/client?token=secret", "wss://hub.example/ws/node", "https://hub.example/api/auth/app/exchange#x", "https://hub.example/api/auth/logout", "https://hub.example/api/voice/../auth/app/exchange"}) {
            assertFalse(MobileTransport.allowed(url, url.startsWith("ws")));
        }
    }
}
