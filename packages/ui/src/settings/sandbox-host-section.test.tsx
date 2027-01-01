import { describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode, type SandboxHostStatus } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { SandboxHostSection } from "./SandboxHostSection.tsx";
import type { SecurityClient } from "./SecurityApprovalsPanel.tsx";

withDom();

describe("SandboxHostSection", () => {
  test("displays auto-detected sandbox host and lets owner pin a specific device", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    let current: SandboxHostStatus = {
      mode: "auto",
      configuredDeviceId: null,
      configuredFromEnv: false,
      activeDeviceId: f.ids.vm,
      activeDeviceName: "Hilda",
      online: true,
      runtime: "podman",
      isHubLocal: false,
      candidates: [
        {
          deviceId: f.ids.vm,
          name: "Hilda",
          online: true,
          os: "linux",
          kind: "server",
          runtime: "podman",
          isHubLocal: false,
        },
        {
          deviceId: f.ids.pc,
          name: "Yankee",
          online: true,
          os: "linux",
          kind: "desktop",
          runtime: "docker",
          isHubLocal: false,
        },
      ],
    };

    const client = {
      request: async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "sandbox.host.status") return current;
        if (method === "hub.config.set") {
          const p = params as { value: string | null };
          current = {
            ...current,
            mode: p.value ? "pinned" : "auto",
            configuredDeviceId:
              p.value as SandboxHostStatus["configuredDeviceId"],
            activeDeviceId:
              (p.value as SandboxHostStatus["activeDeviceId"]) ?? f.ids.vm,
            activeDeviceName: p.value === f.ids.pc ? "Yankee" : "Hilda",
            runtime: p.value === f.ids.pc ? "docker" : "podman",
          };
          return { ok: true };
        }
        return {};
      },
    } as unknown as SecurityClient;

    const view = rtl.render(<SandboxHostSection client={client} />);
    await rtl.waitFor(() => {
      expect(view.getByText("Sandbox Runtime Host")).toBeTruthy();
      expect(view.getByText(/Auto · Hilda/)).toBeTruthy();
      expect(view.getByText(/Podman/)).toBeTruthy();
    });

    const select = view.getByRole("combobox", { name: "Sandbox Runtime Host" });
    rtl.fireEvent.change(select, { target: { value: f.ids.pc } });

    await rtl.waitFor(() => {
      expect(view.getByText(/Pinned · Yankee/)).toBeTruthy();
      expect(view.getByText("Sandbox Runtime Host updated.")).toBeTruthy();
    });
    expect(calls).toContainEqual({
      method: "hub.config.set",
      params: { key: "sandboxHostDevice", value: f.ids.pc },
    });
  });

  test("hides cleanly for non-owners (Forbidden)", async () => {
    const client = {
      request: async () => {
        throw { code: ErrorCode.Forbidden };
      },
    } as unknown as SecurityClient;

    const view = rtl.render(<SandboxHostSection client={client} />);
    await rtl.waitFor(() => {
      expect(view.queryByText("Sandbox Runtime Host")).toBeNull();
    });
  });
});
