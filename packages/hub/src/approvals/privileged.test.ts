/**
 * SB-05: the `privileged` risk classifier. It is a prompt, not a boundary (T4.25): the
 * node user's `sudoers` allow-list (SB-10a) is what really stops a command. So it is
 * written to fail towards asking, and these tests pin that bias.
 */
import { describe, expect, test } from "bun:test";
import {
  formatVaultSshTarget,
  isPrivilegedCall,
  isPrivilegedDiagnostics,
  privilegedHelper,
  privilegedSummary,
  vaultSshSummary,
} from "./privileged.ts";

describe("privilegedHelper", () => {
  test("the helpers that ask for root are recognised", () => {
    expect(privilegedHelper("sudo systemctl restart nginx")).toBe("sudo");
    expect(privilegedHelper("doas ls")).toBe("doas");
    expect(privilegedHelper("pkexec rm -rf /tmp/x")).toBe("pkexec");
    expect(privilegedHelper("su -")).toBe("su");
    expect(privilegedHelper("run0 id")).toBe("run0");
  });

  test("a command that names no helper is not privileged", () => {
    expect(privilegedHelper("ls -la")).toBeNull();
    expect(privilegedHelper("systemctl status nginx")).toBeNull();
    expect(privilegedHelper("cat /etc/sudoers.d/90-x && du -sh .")).toBeNull();
    expect(privilegedHelper("pseudo-sudo ls")).toBeNull();
  });

  test("a helper behind a path, quotes, an escape or another case is still the helper", () => {
    for (const line of [
      "/usr/bin/sudo ls",
      '"sudo" ls',
      's"u"do ls',
      "\\sudo ls",
      "s\\udo ls",
      "SUDO ls",
      "C:\\Windows\\System32\\sudo.exe whoami",
    ]) {
      expect(privilegedHelper(line)).toBe("sudo");
    }
  });

  test("a helper in any command position asks, while non-command argument mentions do not", () => {
    for (const line of [
      "ls && sudo rm -rf x",
      "cat f | sudo tee out",
      "(sudo id)",
      "echo $(sudo id)",
      "echo `sudo id`",
      "{ sudo id; }",
      "if sudo id; then :; fi",
      "! sudo id",
      "env -u HOME sudo id",
      "timeout 5s sudo id",
      "X=1 sudo id",
      "find . -exec sudo rm {} +",
      'bash -lc "sudo id"',
      "sh -c 'sudo id'",
      "{sudo,id} whoami",
      "ls\nsudo id",
    ]) {
      expect(privilegedHelper(line)).toBe("sudo");
    }
    for (const nonCommand of [
      "echo sudo",
      "echo 'sudo rm -rf /'",
      'echo "sudo id"',
      "grep sudo /var/log/auth.log",
      "git commit -m 'fix sudo prompt'",
      "echo {sudo,id}",
      "sh -c 'echo sudo'",
    ]) {
      expect(privilegedHelper(nonCommand)).toBeNull();
    }
  });
});

describe("isPrivilegedCall", () => {
  test("sudo typed into a terminal, opened in one, or launched as an app asks for root too (RA-19, RA-20)", () => {
    expect(
      isPrivilegedCall({
        tool: "terminal_open",
        args: { command: "sudo apt install nmap" },
      }),
    ).toBe(true);
    expect(
      isPrivilegedCall({
        tool: "terminal_send",
        args: { text: "sudo apt install nmap\r" },
      }),
    ).toBe(true);
    expect(
      isPrivilegedCall({
        tool: "app_open",
        args: { command: ["pkexec", "gparted"] },
      }),
    ).toBe(true);
    expect(
      isPrivilegedCall({ tool: "terminal_send", args: { text: "ls\r" } }),
    ).toBe(false);
    expect(isPrivilegedCall({ tool: "terminal_open", args: {} })).toBe(false);
    expect(
      privilegedSummary({ command: ["pkexec", "gparted"] }, "Asus", "app_open"),
    ).toContain(": pkexec gparted —");
  });

  test("among the rest, only the host-running tools (and vault_ssh) carry a command line", () => {
    expect(
      isPrivilegedCall({ tool: "shell", args: { command: "sudo ls" } }),
    ).toBe(true);
    expect(
      isPrivilegedCall({
        tool: "vault_ssh",
        args: { host: "prod", command: "sudo systemctl restart nginx" },
      }),
    ).toBe(true);
    expect(
      isPrivilegedCall({
        tool: "vault_ssh",
        args: { host: "prod", command: "systemctl status nginx" },
      }),
    ).toBe(false);
    expect(
      isPrivilegedCall({ tool: "sandbox", args: { command: "sudo ls" } }),
    ).toBe(false);
    expect(
      isPrivilegedCall({ tool: "files_write", args: { path: "/etc/x" } }),
    ).toBe(false);
  });

  test("a call with no command is not privileged", () => {
    expect(isPrivilegedCall({ tool: "shell", args: {} })).toBe(false);
    expect(isPrivilegedCall({ tool: "shell", args: { command: 42 } })).toBe(
      false,
    );
  });

  test("a terminal_send is classified by its whole line, not only this call's text", () => {
    expect(
      isPrivilegedCall(
        { tool: "terminal_send", args: { text: "o id\r" } },
        "sudo id\r",
      ),
    ).toBe(true);
    expect(
      privilegedSummary(
        { session: "term_one", text: "o id\r" },
        "homelab",
        "terminal_send",
        "sudo id\r",
      ),
    ).toContain("sudo id");
  });
});

describe("privilegedSummary", () => {
  test("a call with no cwd or env says where it runs and that it adds nothing", () => {
    expect(privilegedSummary({ command: "sudo id" }, "homelab")).toBe(
      "This command asks for root on homelab, in the home folder: sudo id — with no extra environment",
    );
  });

  test("the headline stays inside the summary's cap whatever the call carries", () => {
    const summary = privilegedSummary(
      {
        command: `sudo ${"a".repeat(10_000)}`,
        cwd: `/${"b".repeat(4_096)}`,
        env: Object.fromEntries(
          Array.from({ length: 64 }, (_, i) => [`V${i}`, "c".repeat(1_000)]),
        ),
      },
      "d".repeat(500),
    );
    expect(summary.length).toBeLessThan(1_500);
  });

  test("vault_ssh shows remote SSH target and omits Hub / home folder / extra environment wording", () => {
    const cmd =
      "uptime; free -h; su - sarel -c 'XDG_RUNTIME_DIR=/run/user/1000 systemctl --user status bokybot-node.service --no-pager -n 15' 2>&1 || true";
    const summary = privilegedSummary(
      { item: "vlt_devbox01", host: "166.0.104.211", command: cmd },
      "the Hub",
      "vault_ssh",
    );
    expect(summary).toBe(
      `This command asks for root over SSH on 166.0.104.211: ${cmd}`,
    );
    expect(summary).not.toContain("on the Hub");
    expect(summary).not.toContain("home folder");
    expect(summary).not.toContain("extra environment");

    expect(
      vaultSshSummary(
        { host: "166.0.104.211", command: cmd },
        { name: "Devbox", sshUsername: "root" },
        true,
      ),
    ).toBe(
      `This command asks for root over SSH on Devbox (root@166.0.104.211): ${cmd}`,
    );

    expect(
      vaultSshSummary(
        { host: "166.0.104.211", port: 2222, command: "uptime; free -h" },
        { name: "Devbox", sshUsername: "sarel" },
        false,
      ),
    ).toBe(
      "Run over SSH on Devbox (sarel@166.0.104.211:2222): uptime; free -h",
    );

    expect(
      formatVaultSshTarget(
        { host: "devbox.example.com" },
        { name: "devbox.example.com" },
      ),
    ).toBe("devbox.example.com");
    expect(formatVaultSshTarget({})).toBe("a remote SSH host");
  });
});

describe("device_diagnostics privileged checks", () => {
  test("includeRoot: true or any root section marks device_diagnostics as privileged", () => {
    for (const args of [
      { includeRoot: true },
      { sections: ["root"] },
      { sections: ["battery", "ROOT"] },
      { sections: [" root "] },
    ]) {
      const call = { tool: "device_diagnostics", args };
      expect(isPrivilegedDiagnostics(call)).toBe(true);
      expect(isPrivilegedCall(call)).toBe(true);
    }
  });

  test("non-root device_diagnostics and non-diagnostics tools are not marked by isPrivilegedDiagnostics", () => {
    for (const call of [
      { tool: "device_diagnostics", args: {} },
      {
        tool: "device_diagnostics",
        args: { sections: ["battery", "thermal"] },
      },
      {
        tool: "device_diagnostics",
        args: { sections: ["battery"], includeRoot: false },
      },
      { tool: "device_diagnostics", args: { sections: [123, null] } },
      { tool: "files_read", args: { includeRoot: true, sections: ["root"] } },
    ]) {
      expect(isPrivilegedDiagnostics(call)).toBe(false);
      expect(isPrivilegedCall(call)).toBe(false);
    }
  });

  test("privilegedSummary formats device_diagnostics concisely and caps length", () => {
    expect(
      privilegedSummary({ includeRoot: true }, "Pixel 9", "device_diagnostics"),
    ).toBe("This diagnostics call asks for root on Pixel 9: includeRoot=true");

    expect(
      privilegedSummary(
        { sections: ["root"] },
        "Pixel 9",
        "device_diagnostics",
      ),
    ).toBe("This diagnostics call asks for root on Pixel 9: sections=root");

    expect(
      privilegedSummary(
        { sections: ["battery", "ROOT"], includeRoot: true },
        "Pixel 9",
        "device_diagnostics",
      ),
    ).toBe(
      "This diagnostics call asks for root on Pixel 9: sections=battery,ROOT, includeRoot=true",
    );

    const longSummary = privilegedSummary(
      {
        sections: Array.from({ length: 100 }, () => "a".repeat(100)),
        includeRoot: true,
      },
      "d".repeat(500),
      "device_diagnostics",
    );
    expect(longSummary.length).toBeLessThan(1_500);
    expect(longSummary).toContain("This diagnostics call asks for root on ");
  });
});
