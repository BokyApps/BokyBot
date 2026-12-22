import { describe, expect, test } from "bun:test";
import { checkGuiEndpoint } from "./helper.ts";
import {
  encodeWin32Utf16Z,
  inspectWin32PipeEndpoint,
  verifyWin32PipeOwner,
  WIN32_PIPE_RE,
  type Win32PipeOwnership,
  type Win32PipeSecurityOps,
} from "./win32-endpoint.ts";

function fakeOps(result: Win32PipeOwnership | "throw"): Win32PipeSecurityOps {
  return {
    inspectPipe() {
      if (result === "throw") throw new Error("boom");
      return result;
    },
  };
}

describe("SEC-40 Windows named-pipe endpoint verification", () => {
  test("WIN32_PIPE_RE allows only local named pipes and blocks UNC/traversal/control paths", () => {
    expect(WIN32_PIPE_RE.test("\\\\.\\pipe\\bokybot-gui-alice")).toBe(true);
    expect(WIN32_PIPE_RE.test("\\\\.\\pipe\\user_1.test-pipe")).toBe(true);
    // Reject remote UNC server pipes (SMB relay vector).
    expect(WIN32_PIPE_RE.test("\\\\attacker\\pipe\\bokybot-gui-alice")).toBe(
      false,
    );
    // Reject subdirectories, traversal, spaces, and non-pipe paths.
    expect(WIN32_PIPE_RE.test("\\\\.\\pipe\\sub\\name")).toBe(false);
    expect(WIN32_PIPE_RE.test("\\\\.\\pipe\\foo bar")).toBe(false);
    expect(WIN32_PIPE_RE.test("C:\\Users\\alice\\gui.sock")).toBe(false);
    expect(WIN32_PIPE_RE.test("/tmp/gui.sock")).toBe(false);
    expect(WIN32_PIPE_RE.test("\\\\.\\pipe\\")).toBe(false);
    expect(WIN32_PIPE_RE.test("\\\\.\\pipe\\.")).toBe(false);
    expect(WIN32_PIPE_RE.test("\\\\.\\pipe\\..")).toBe(false);
  });

  test("verifyWin32PipeOwner accepts only pipes owned by the current user SID", () => {
    const pipe = "\\\\.\\pipe\\bokybot-gui-alice";
    expect(verifyWin32PipeOwner(pipe, fakeOps("self"))).toBe(true);
    expect(verifyWin32PipeOwner(pipe, fakeOps("other"))).toBe(false);
    expect(verifyWin32PipeOwner(pipe, fakeOps("missing"))).toBe(false);
    expect(verifyWin32PipeOwner(pipe, fakeOps("error"))).toBe(false);
    expect(verifyWin32PipeOwner(pipe, fakeOps("throw"))).toBe(false);
    expect(verifyWin32PipeOwner(pipe, null)).toBe(false);
  });

  test("checkGuiEndpoint wires win32 SID verification fail-closed", () => {
    const pipe = "\\\\.\\pipe\\bokybot-gui-alice";
    expect(checkGuiEndpoint(pipe, "win32", undefined, fakeOps("self"))).toBe(
      true,
    );
    expect(checkGuiEndpoint(pipe, "win32", undefined, fakeOps("other"))).toBe(
      false,
    );
    expect(
      checkGuiEndpoint(
        "\\\\remote\\pipe\\bokybot-gui-alice",
        "win32",
        undefined,
        fakeOps("self"),
      ),
    ).toBe(false);
    // On non-win32 hosts without injected ops, fails closed.
    if (process.platform !== "win32") {
      expect(checkGuiEndpoint(pipe, "win32", undefined)).toBe(false);
    }
  });

  test("inspectWin32PipeEndpoint distinguishes missing vs foreign-owned pipes", () => {
    const pipe = "\\\\.\\pipe\\bokybot-gui-alice";
    expect(inspectWin32PipeEndpoint(pipe, fakeOps("missing"))).toBe("missing");
    expect(inspectWin32PipeEndpoint(pipe, fakeOps("other"))).toBe("other");
    expect(inspectWin32PipeEndpoint("\\\\evil\\pipe\\x", fakeOps("self"))).toBe(
      "error",
    );
  });

  test("encodeWin32Utf16Z produces NUL-terminated UTF-16LE bytes", () => {
    const encoded = encodeWin32Utf16Z("AB");
    expect([...encoded]).toEqual([0x41, 0x00, 0x42, 0x00, 0x00, 0x00]);
  });
});
