/**
 * Bot-collaborative Kanban: the owner's Description, Specialties and Project role on a bot,
 * and how they reach `bot.create` / `bot.update`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { BOT_SPECIALTIES_MAX, type BotProjectRole } from "@bokybot/protocol";
import { useState } from "react";
import {
  addSpecialties,
  BotProjectFields,
  cleanDescription,
  normalizeSpecialty,
  projectHints,
} from "./BotProjectFields.tsx";

withDom();
afterEach(() => rtl.cleanup());

describe("specialty slugs", () => {
  test("typed text becomes a lowercase slug, or nothing", () => {
    expect(normalizeSpecialty("  Data Science ")).toBe("data-science");
    expect(normalizeSpecialty("ops_team")).toBe("ops-team");
    expect(normalizeSpecialty("<b>")).toBe("b");
    expect(normalizeSpecialty("!!!")).toBeUndefined();
  });

  test("adding dedupes, splits on commas and stops at the cap", () => {
    expect(addSpecialties(["research"], "Research, writing")).toEqual([
      "research",
      "writing",
    ]);
    const full = Array.from({ length: BOT_SPECIALTIES_MAX }, (_, i) => `t${i}`);
    expect(addSpecialties(full, "more")).toEqual(full);
  });

  test("a description is one trimmed line", () => {
    expect(cleanDescription("  Writes\nclear   summaries ")).toBe(
      "Writes clear summaries",
    );
  });
});

describe("what create and update send", () => {
  const empty = { description: "", specialties: [], projectRole: "" as const };
  const set = {
    description: "Writes",
    specialties: ["writing"],
    projectRole: "worker" as const,
  };

  test("a new bot sends only what was set", () => {
    expect(projectHints(empty, true)).toEqual({});
    expect(projectHints(set, true)).toEqual(set);
  });

  test("an edit sends all three, null clearing an emptied one", () => {
    expect(projectHints(empty, false)).toEqual({
      description: null,
      specialties: null,
      projectRole: null,
    });
    expect(projectHints(set, false)).toEqual(set);
  });
});

describe("the fields", () => {
  test("chips add and remove, suggestions add, and the role picks", async () => {
    let last: {
      specialties: string[];
      role: BotProjectRole | "";
    } = { specialties: [], role: "" };
    function Host() {
      const [d, setD] = useState("");
      const [s, setS] = useState<string[]>([]);
      const [r, setR] = useState<BotProjectRole | "">("");
      last = { specialties: s, role: r };
      return (
        <BotProjectFields
          description={d}
          specialties={s}
          projectRole={r}
          onDescription={setD}
          onSpecialties={setS}
          onProjectRole={setR}
        />
      );
    }
    const view = rtl.render(<Host />);
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Add a specialty"), {
        target: { value: "Data Science" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "+ research" }));
    });
    expect(last.specialties).toEqual(["data-science", "research"]);
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Remove data-science" }),
      );
    });
    expect(last.specialties).toEqual(["research"]);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Project role"), {
        target: { value: "lead" },
      });
    });
    expect(last.role).toBe("lead");
  });
});
