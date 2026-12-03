/**
 * U-13: what the device settings panel puts on screen.
 *
 * Rendered with `react-dom/server`, so this needs no DOM and no browser — the component is
 * presentational by design (H-13, H-18). The security-relevant assertions are the escaping of a
 * hostile device name (INV-21) and that nothing here invents an owner id.
 */
import { describe, expect, test } from "bun:test";
import type { ApprovalMode, Device, DevicePolicy } from "@bokybot/protocol";
import {
  approvalPolicy,
  DEFAULT_APPROVAL_MODE,
  UserId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ApprovalModePicker,
  DeviceSettings,
  type DeviceSettingsProps,
  presetOf,
} from "./DeviceSettings.tsx";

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
    onSetMode: noop,
    onSetPolicy: noop,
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

/** The whole `<select aria-label="X">…</select>`, including its options. */
function selectBlock(markup: string, label: string): string | undefined {
  let from = 0;
  for (;;) {
    const open = markup.indexOf("<select", from);
    if (open === -1) return undefined;
    const close = markup.indexOf("</select>", open);
    const block = markup.slice(open, close);
    if (block.includes(`aria-label="${label}"`)) return block;
    from = close + 1;
  }
}

/** The `value` of the option a `<select>` has selected, found by its `aria-label`. */
function selectedFor(markup: string, label: string): string | undefined {
  const block = selectBlock(markup, label);
  if (block === undefined) return undefined;
  for (const option of block.split("<option").slice(1)) {
    if (option.includes(" selected")) {
      return /value="([^"]*)"/.exec(option)?.[1];
    }
  }
  return undefined;
}

describe("presetOf", () => {
  test("recognises each of the three presets, so the panel shows what is actually set", () => {
    expect(presetOf(approvalPolicy("manual"))).toBe("manual");
    expect(presetOf(approvalPolicy("smart"))).toBe("smart");
    expect(presetOf(approvalPolicy("yolo"))).toBe("yolo");
  });

  test("calls a hand-edited policy custom, so a device nobody preset reads as hand-made", () => {
    const edited: DevicePolicy = { ...approvalPolicy("smart"), exec: "ask" };
    expect(presetOf(edited)).toBe("custom");
  });

  test("reads a reordered taint list as the same preset, not as a custom policy", () => {
    // The Hub treats `autoWhenTainted` as a set. Without the sort this comes back "custom"
    // and tells the owner they changed a policy they never touched.
    const reordered: DevicePolicy = {
      ...approvalPolicy("yolo"),
      autoWhenTainted: ["destructive", "write", "exec"],
    };
    expect(presetOf(reordered)).toBe("yolo");
  });

  test("treats a missing judge as false, exactly as the Hub does", () => {
    const smart = approvalPolicy("smart");
    expect(smart.judge).toBe(true);
    expect(presetOf({ ...smart, judge: undefined })).toBe("custom");
  });

  test("recognises the secure default nobody ever touched", () => {
    expect(presetOf(f.pc.policy)).toBe("manual");
  });
});

describe("DeviceSettings", () => {
  test("shows the current preset and the choice on each risk level", () => {
    const html = settings({ device: withPolicy(approvalPolicy("smart")) });
    expect(checkedRadio(html, "device-preset")).toBe("smart");
    expect(html).toContain("Read");
    expect(html).toContain("Commands");
    expect(html).toContain("Destructive");
    expect(tags(html, "select")).toHaveLength(4);
  });

  test("the Smart device asks before it runs anything destructive", () => {
    const html = settings({ device: withPolicy(approvalPolicy("smart")) });
    // Reads, writes and commands go without asking; destructive is the one that asks.
    expect(selectedFor(html, "Read")).toBe("auto");
    expect(selectedFor(html, "Write")).toBe("auto");
    expect(selectedFor(html, "Commands")).toBe("auto");
    expect(selectedFor(html, "Destructive")).toBe("ask");
  });

  test("the Manual device asks on everything above reading", () => {
    const html = settings({ device: withPolicy(approvalPolicy("manual")) });
    expect(selectedFor(html, "Read")).toBe("auto");
    expect(selectedFor(html, "Write")).toBe("ask");
    expect(selectedFor(html, "Commands")).toBe("ask");
    expect(selectedFor(html, "Destructive")).toBe("ask");
  });

  test("the YOLO device runs everything, destructive included", () => {
    const html = settings({ device: withPolicy(approvalPolicy("yolo")) });
    expect(selectedFor(html, "Destructive")).toBe("auto");
  });

  test("names the shell row Commands and each choice in plain words", () => {
    const html = settings({ device: withPolicy(approvalPolicy("yolo")) });
    const commands = selectBlock(html, "Commands") ?? "";
    expect(commands).toContain("Allow");
    expect(commands).toContain("Ask me");
    expect(commands).toContain("Never");
    // YOLO is an acronym: a stylesheet's `capitalize` would spell it "Yolo", which reads as a
    // different word and hides that this is the runaway mode.
    expect(html).toContain("YOLO");
    expect(html).not.toContain("Yolo");
  });

  test("a policy nobody preset reads as Custom, with no preset radio checked", () => {
    const html = settings({
      device: withPolicy({ ...approvalPolicy("smart"), write: "deny" }),
    });
    expect(html).toContain("Custom");
    expect(checkedRadio(html, "device-preset")).toBeUndefined();
  });

  test("each select carries the policy's own value, so the Hub never gets a defaulted one", () => {
    // A `value` read from `device.policy` rather than a constant is what keeps one changed row
    // from snapping the others back to the secure default.
    const html = settings({
      device: withPolicy({ ...approvalPolicy("smart"), exec: "deny" }),
    });
    expect(selectedFor(html, "Commands")).toBe("deny");
    expect(selectedFor(html, "Destructive")).toBe("ask");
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
    expect(html).toContain("under your policy");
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
    expect(tags(html, "select")).toHaveLength(0);
    expect(shareBoxes(html)).toHaveLength(0);
    expect(checkedRadio(html, "device-preset")).toBeUndefined();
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
    expect(controls.length).toBeGreaterThan(5);
    expect(controls.filter((tag) => !tag.includes(" disabled"))).toEqual([]);
  });
});

describe("ApprovalModePicker", () => {
  test("marks the current mode checked and leaves the others alone", () => {
    for (const mode of ["manual", "smart", "yolo"] as ApprovalMode[]) {
      const html = renderToStaticMarkup(
        <ApprovalModePicker mode={mode} onChange={noop} />,
      );
      expect(checkedRadio(html, "approval-mode")).toBe(mode);
      const checked = tags(html, "input").filter((t) => t.includes(" checked"));
      expect(checked).toHaveLength(1);
    }
  });

  test("says it also covers devices not paired yet, so it is not read as one device's setting", () => {
    const html = renderToStaticMarkup(
      <ApprovalModePicker mode={DEFAULT_APPROVAL_MODE} onChange={noop} />,
    );
    expect(html).toContain("every device you own");
    expect(html).toContain("paired from now");
    expect(html).toContain("on its own");
  });

  test("disables the radios while a save is in flight", () => {
    const html = renderToStaticMarkup(
      <ApprovalModePicker mode="smart" busy onChange={noop} />,
    );
    expect(checkedRadio(html, "approval-mode")).toBe("smart");
    expect(tags(html, "input").every((tag) => tag.includes(" disabled"))).toBe(
      true,
    );
  });
});
