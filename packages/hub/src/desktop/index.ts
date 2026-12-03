/**
 * RD-02: the Hub's desktop service and the thin adapter the WebSocket layer uses for a
 * `/desktop/<boxId>/` upgrade.
 */
import type { DesktopTunnelId } from "@bokybot/protocol";
import type { WsData } from "../connection.ts";
import type { DesktopSockets } from "../server.ts";
import type { DesktopService } from "./service.ts";

export * from "./help.ts";
export * from "./routes.ts";
export * from "./service.ts";

/** The `HubDeps.desktop` adapter: a viewer socket is the box's own, not a Connection. */
export function desktopSockets(service: DesktopService): DesktopSockets {
  return {
    attach(ws: import("bun").ServerWebSocket<WsData>) {
      const data = ws.data.desktop;
      if (!data) return;
      service.attach(
        ws,
        {
          userId: data.userId,
          deviceId: data.deviceId,
          boxId: data.boxId,
        },
        data.tunnelId as DesktopTunnelId,
        data.path,
      );
    },
    message(ws, data) {
      service.onMessage(ws, data);
    },
    close(ws) {
      service.onClose(ws);
    },
  };
}
