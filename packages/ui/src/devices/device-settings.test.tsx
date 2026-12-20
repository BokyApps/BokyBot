/**
 * U-13: what the device settings panel puts on screen.
 *
 * Rendered with `react-dom/server`, so this needs no DOM and no browser — the component is
 * presentational by design (H-13, H-18). The security-relevant assertions are the escaping of a
 * hostile device name (INV-21) and that nothing here invents an owner id.
 */
import { describe, expect, test } from "bun:test";
import type { Device, DevicePolicy } from "@bokybot/protocol";
import { approvalPolicy, UserId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { DeviceSettings, type DeviceSettingsProps } from "./DeviceSettings.tsx";

const noop = () => {};

/**
 * The owner (under a login name the device name can't accidentally contain), a normal member,
 * and a disabled one. All four must be handled, only two of them offered.
 */
const MEMBERS = [
  { userId: f.member.id, loginName: "Partner", disabled: false },
  {
    userId: UserId.parse("usr_other0001"),
    loginName: "Other",
    disabled: false,
  },
  { userId: f.owner.id, loginName: "owner-login", disabled: false },
  { userId: UserId.parse("usr_gone00001"), loginName: "Ghost", disabled: true },
];

function settings(overrides: Partial<DeviceSettingsProps> = {}): string {
  const props: DeviceSettingsProps = {
    device: f.pc,
    ownerId: f.owner.id,
    onShare: noop,
    onRevokeProxyTokens: noop,
    onClose: noop,
    ...overrides,
  };
  return renderToStaticMarkup(<DeviceSettings {...props} />);
}

/** A device whose policy is exactly a preset. */
function withPolicy(policy: DevicePolicy): Device {
  return { ...f.pc, policy };
}

/**
 * Every opening `<tag …>` in the markup. React writes attributes in an order of its own, so an
 * assertion on a whole tag string is the one thing that must never be written here.
 */
function tags(markup: string, tag: string): string[] {
  return markup
    .split(new RegExp(`<${tag}[ />]`))
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf(">") + 1));
}

/** The `value` of the one checked radio in a group, or undefined when no radio is checked. */
function checkedRadio(markup: string, name: string): string | undefined {
  for (const tag of tags(markup, "input")) {
    if (tag.includes(`name="${name}"`) && tag.includes(" checked")) {
      return /value="([^"]*)"/.exec(tag)?.[1];
    }
  }
  return undefined;
}

/** The sharing checkboxes, in the order the members were given. */
function shareBoxes(markup: string): string[] {
  return tags(markup, "input").filter((t) => t.includes('type="checkbox"'));
}

describe("DeviceSettings", () => {
  test("Security and Approvals: no policy grid and no mode picker, whatever the stored policy", () => {
    for (const policy of [
      approvalPolicy("paranoid"),
      approvalPolicy("auto"),
      approvalPolicy("yolo"),
      { ...approvalPolicy("auto"), write: "ask", exec: "deny" } as DevicePolicy,
    ]) {
      const html = settings({ device: withPolicy(policy), members: MEMBERS });
      expect(tags(html, "select")).toHaveLength(0);
      expect(checkedRadio(html, "device-preset")).toBeUndefined();
      for (const gone of [
        "Each kind of action",
        "Preset",
        "Ask me",
        "Commands",
        "Destructive",
        "Custom",
        "Save policy",
      ]) {
        expect(html).not.toContain(gone);
      }
    }
  });

  test("links to Security and Approvals in one tap when the caller wires it", () => {
    expect(settings({})).not.toContain("Security and Approvals");
    const html = settings({ onOpenSecurity: noop });
    expect(html).toContain("Manage approval modes in Security and Approvals");
  });

  test("offers one checkbox per shareable member, excluding the owner and disabled ones", () => {
    const html = settings({ members: MEMBERS });
    expect(shareBoxes(html)).toHaveLength(2);
    expect(html).toContain("Partner");
    expect(html).toContain("Other");
    expect(html).not.toContain("owner-login");
    expect(html).not.toContain("Ghost");
  });

  test("checks the members the device is shared with and leaves the rest alone", () => {
    const html = settings({
      device: { ...f.pc, sharedWith: [f.member.id] },
      members: MEMBERS,
    });
    const boxes = shareBoxes(html);
    expect(boxes[0]).toContain(" checked");
    expect(boxes[1]).not.toContain(" checked");
  });

  test("says who manages sharing when the caller may not list members", () => {
    const html = settings({});
    expect(html).toContain("managed by the Hub owner");
    expect(shareBoxes(html)).toHaveLength(0);
  });

  test("explains what sharing grants before anyone grants it", () => {
    const html = settings({ members: MEMBERS });
    expect(html).toContain("under your approval");
    expect(html).toContain("can’t change it");
  });

  test("explains proxy revocation as tokens, not as unpairing", () => {
    const html = settings({});
    expect(html).toContain("Revoke proxy tokens");
    expect(html).toContain("without unpairing");
    expect(html).toContain("mint new ones");
  });

  test("a revoked device shows a note and not one control", () => {
    const html = settings({
      device: { ...f.pc, revokedAt: 1_791_000_000_000 },
      members: MEMBERS,
    });
    expect(html).toContain("revoked");
    expect(shareBoxes(html)).toHaveLength(0);
    expect(html).not.toContain("Revoke proxy tokens");
  });

  test("renders a hostile device name as text, never as markup", () => {
    const html = settings({
      device: { ...f.pc, name: "<img src=x onerror=alert(1)>" },
    });
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });

  test("keeps a very long device name from pushing the layout sideways", () => {
    const html = settings({ device: { ...f.pc, name: "z".repeat(400) } });
    expect(html).toContain("min-w-0");
    expect(html).not.toContain("width:");
  });

  test("puts the caller's status line where a reader looks for it", () => {
    expect(settings({ message: "Saved." })).toContain('role="status"');
    expect(settings({ message: "Saved." })).toContain("Saved.");
    expect(settings({})).not.toContain('role="status"');
  });

  test("disables every control while busy, so a double tap can't queue two writes", () => {
    const html = settings({ busy: true, members: MEMBERS });
    const controls = [
      ...tags(html, "select"),
      ...tags(html, "input"),
      ...tags(html, "button"),
    ];
    expect(controls.length).toBeGreaterThan(3);
    expect(controls.filter((tag) => !tag.includes(" disabled"))).toEqual([]);
  });

  test("does not render the removed Desktop box launcher inside device settings", () => {
    const html = settings({ members: MEMBERS, onOpenSecurity: noop });
    expect(html).not.toContain("Start desktop");
    expect(html).not.toContain("Open desktop");
    expect(html).not.toContain("A desktop box is a small Linux desktop");
    // Real device settings remain intact.
    expect(html).toContain("Sharing");
    expect(html).toContain("Revoke proxy tokens");
    expect(html).toContain("Manage approval modes in Security and Approvals");
  });
});
