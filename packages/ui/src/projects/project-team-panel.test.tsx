/**
 * U-42: a project's own team, and where its work went.
 *
 * The markup tests pin what a row promises — the model a slot runs on, and whether it still
 * matches the owner's team or is this project's own — and that the counts beside a bar are the
 * fixture's. The DOM tests drive the real controls, because what matters (a whole, valid team
 * saving per project) only shows once the Hub has been asked.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type DevTeam,
  ErrorCode,
  ProjectId,
  type ProviderView,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  inheritedProject,
  overridingProject,
  ownerTeam,
  projectTurns,
  providers,
  tierBoard,
} from "../../testing/project-team.ts";
import type { ProjectTeamClient } from "./ProjectTeamPanel.tsx";
import { ProjectTeamPanel, TierUsageBars } from "./ProjectTeamPanel.tsx";
import type { ProjectTeam } from "./projects.ts";

withDom();

/** A promise that never settles: no call resolves behind a test, so nothing updates un-acted. */
const never = () => new Promise<never>(() => {});

/** Echoes back what it was sent: keeping projects apart is the Hub's job, not the panel's. */
function stub(options: { failWith?: unknown } = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const client: ProjectTeamClient = {
    providerList: never,
    providerTest: async () => ({ ok: true, models: [] }),
    projectSetTeam: async (params) => {
      calls.push({ method: "project.setTeam", params });
      if (options.failWith !== undefined) throw options.failWith;
      return {
        project: {
          ...f.project,
          // `project.setTeam`'s params arrive unbranded (a sender writes plain strings);
          // the result carries the Hub's branded ids.
          id: ProjectId.parse(params.projectId),
          team: params.team as DevTeam,
        },
      };
    },
  };
  return { client, calls };
}

function panel(
  client: ProjectTeamClient,
  options: {
    project?: ProjectTeam;
    team?: DevTeam | undefined;
    withoutTeam?: boolean;
    providerList?: readonly ProviderView[];
  } = {},
) {
  const project = options.project ?? overridingProject;
  const team = options.withoutTeam ? undefined : (options.team ?? ownerTeam);
  return (
    <ProjectTeamPanel
      client={client}
      project={project}
      initialProviders={options.providerList ?? providers}
      {...(team === undefined ? {} : { team })}
    />
  );
}

const markup = (options: Parameters<typeof panel>[1] = {}) =>
  renderToStaticMarkup(panel(stub().client, options));

describe("a project's team", () => {
  test("each slot shows the model it runs on, and whether this project chose it", () => {
    const html = markup();
    // Two slots are this project's; the other three follow the owner's team (U-35).
    expect(html.match(/>This project</g)).toHaveLength(2);
    expect(html.match(/>Your team</g)).toHaveLength(3);
    // A model is named with its provider, so two providers cannot be confused.
    expect(html).toContain("Anthropic API · claude-sonnet-4-5");
    expect(html).toContain("OpenRouter · claude-opus");
  });

  test("a project that has overridden nothing says every slot follows your team", () => {
    const html = markup({ project: inheritedProject });
    expect(html).not.toContain(">This project<");
    expect(html.match(/>Your team</g)).toHaveLength(5);
    expect(html).toContain("OpenRouter · glm-5.3");
  });

  test("the orchestrator row says what it does, because it writes no code", () => {
    expect(markup()).toContain("Orchestrator (plans and reviews)");
    expect(markup()).toContain("High tier");
  });

  test("a project's model-written goal renders as text, never as markup", () => {
    // A bot proposes the project (H-68), so the goal is model output (INV-21).
    const html = markup({
      project: { ...inheritedProject, goal: '<img src=x onerror="alert(1)">' },
    });
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });

  test("a bidi override in the model-written goal shows as an escape, so it cannot reorder the sentence", () => {
    // U+202E reverses what follows: a goal of "ship \u202Eevil.sh" would read as "ship hs.live".
    const html = markup({
      project: { ...inheritedProject, goal: "ship \u202Eevil.sh" },
    });
    expect(html).toContain("\\u{202e}");
    expect(html).not.toContain("\u202E");
  });

  test("a bidi override in a provider name shows as an escape too, so it cannot reorder the row", () => {
    // A provider's name comes off the Hub (H-16), so it is untrusted text (INV-21) exactly
    // like the goal: the label escapes it rather than letting it flip the row's own text.
    const hostile: readonly ProviderView[] = providers.map((p, i) =>
      i === 0 ? { ...p, name: "Evil\u202Ename" } : p,
    );
    const html = markup({ providerList: hostile });
    expect(html).toContain("\\u{202e}");
    expect(html).not.toContain("\u202E");
  });

  test("each row's buttons name their slot, so five of them are not five identical controls", () => {
    const html = markup();
    expect(html).toContain('aria-label="Override the low tier"');
    expect(html).toContain('aria-label="Change the medium tier"');
    expect(html).toContain(
      'aria-label="Use your team&#x27;s model for the orchestrator slot"',
    );
  });
});

describe("where the work went", () => {
  test("each tier's share is a bar beside its count, and the counts are the fixture's", () => {
    const html = renderToStaticMarkup(<TierUsageBars cards={tierBoard} />);
    expect(html).toContain("2 cards (20%)");
    expect(html).toContain("5 cards (50%)");
    expect(html).toContain("3 cards (30%)");
    // The bars carry the same shares as the words, so neither can drift from the other.
    expect(html.match(/w-\[20%\]/g)).toHaveLength(1);
    expect(html.match(/w-\[50%\]/g)).toHaveLength(1);
    expect(html.match(/w-\[30%\]/g)).toHaveLength(1);
  });

  test("the bars are classes, not inline styles, so the Hub's CSP does not drop them", () => {
    // The Hub serves the UI with `style-src 'self'`: an inline width is blocked, so the bar
    // would draw empty while the words still counted the work.
    const html = renderToStaticMarkup(<TierUsageBars cards={tierBoard} />);
    expect(html).not.toContain("style=");
  });

  test("a tier with one card says '1 card', not '1 cards'", () => {
    const html = renderToStaticMarkup(
      <TierUsageBars cards={tierBoard.slice(0, 1)} />,
    );
    expect(html).toContain("1 card (100%)");
    expect(html).not.toContain("1 cards");
  });

  test("the card counts come from the cards' own tiers, highest tier first", () => {
    const html = renderToStaticMarkup(<TierUsageBars cards={tierBoard} />);
    // The fixture lists medium's cards first; the rows still read high, medium, low.
    expect(html.indexOf(">High<")).toBeLessThan(html.indexOf(">Medium<"));
    expect(html.indexOf(">Medium<")).toBeLessThan(html.indexOf(">Low<"));
    // A tier with no cards has no row.
    expect(html).not.toContain(">Trivial<");
  });

  test("a project with no cards yet says so instead of drawing empty bars", () => {
    const html = renderToStaticMarkup(<TierUsageBars cards={[]} />);
    expect(html).toContain("No cards yet.");
    expect(html).not.toContain("w-[");
  });

  test("each tier's model turns are counted too, and the shares are of the project's turns", () => {
    // H-91: the Hub counts a run's turns under its card's tier, so the screen can say where
    // the model's time went as well as where the cards did.
    const html = renderToStaticMarkup(
      <TierUsageBars cards={tierBoard} turnsByTier={projectTurns} />,
    );
    expect(html).toContain("Model turns");
    expect(html).toContain("6 turns (60%)");
    // High and low spent the same two turns each, so both read the same.
    expect(html.match(/2 turns \(20%\)/g)).toHaveLength(2);
    // The cards' own counts are still there beside them.
    expect(html).toContain("5 cards (50%)");
    // A tier that ran nothing has no row.
    expect(html).not.toContain(">Trivial<");
  });

  test("a tier that spent turns without a card still has a row", () => {
    const html = renderToStaticMarkup(
      <TierUsageBars
        cards={tierBoard.slice(0, 1)}
        turnsByTier={projectTurns}
      />,
    );
    // The board's one card is on the medium tier; the high tier spent turns and has no card.
    expect(html).toContain(">High<");
    expect(html).toContain("2 turns (20%)");
    expect(html).toContain("1 card (100%)");
  });

  test("a project whose turns were never tracked shows the cards alone, not a guess", () => {
    const html = renderToStaticMarkup(<TierUsageBars cards={tierBoard} />);
    expect(html).not.toContain("Model turns");
  });
});

describe("saving an override", () => {
  afterEach(() => rtl.cleanup());

  test("an override saves per project and wins over the user's team", async () => {
    const { client, calls } = stub();
    const view = rtl.render(panel(client));
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Override the low tier"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "claude-opus" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save team" }));
    });

    // One call, carrying the project's whole team as P-11's `DevTeam`: the new low tier plus
    // every slot it did not touch. The Hub stores this and routes the project's cards on it.
    const sent = calls.filter((c) => c.method === "project.setTeam");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.params).toEqual({
      projectId: overridingProject.id,
      team: {
        tiers: {
          high: { providerId: providers[0]?.id, model: "claude-opus" },
          medium: { providerId: providers[1]?.id, model: "claude-sonnet-4-5" },
          low: { providerId: providers[0]?.id, model: "claude-opus" },
        },
        orchestrator: {
          providerId: providers[1]?.id,
          model: "claude-opus-4-1",
        },
      },
    });
    // The row now says the project chose it, and names the model it chose. The high tier still
    // inherits the same model, so two rows name it.
    expect(q.getAllByText("OpenRouter · claude-opus")).toHaveLength(2);
    expect(q.getByRole("status").textContent).toContain("Saved");
  });

  test("going back to your team's model sends that model, and the row matches your team again", async () => {
    const { client, calls } = stub();
    const view = rtl.render(panel(client));
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByLabelText("Use your team's model for the medium tier"),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save team" }));
    });

    expect(calls.find((c) => c.method === "project.setTeam")?.params).toEqual({
      projectId: overridingProject.id,
      team: {
        tiers: {
          high: { providerId: providers[0]?.id, model: "claude-opus" },
          medium: { providerId: providers[0]?.id, model: "glm-5.3" },
          low: { providerId: providers[0]?.id, model: "deepseek-chat" },
        },
        orchestrator: {
          providerId: providers[1]?.id,
          model: "claude-opus-4-1",
        },
      },
    });
    expect(q.getByText("OpenRouter · glm-5.3")).toBeTruthy();
    expect(q.getAllByText("This project")).toHaveLength(1);
  });

  test("a save names only the project it was made on", async () => {
    const { client, calls } = stub();
    const first = rtl.render(panel(client));
    const q = rtl.within(first.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Override the high tier"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "glm-5.3" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save team" }));
    });
    // Keeping the other projects' teams apart is the Hub's job: the panel only names its own.
    const sent = calls.filter((c) => c.method === "project.setTeam");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.params).toMatchObject({ projectId: overridingProject.id });
  });

  test("Cancel puts the rows back to what the Hub last answered with", async () => {
    const { client, calls } = stub();
    const view = rtl.render(panel(client));
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Override the high tier"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "glm-5.3" },
      });
    });
    // The row already shows the change: it is only the Hub's answer that is missing.
    expect(q.getByText("OpenRouter · glm-5.3")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    expect(q.getByText("OpenRouter · claude-opus")).toBeTruthy();
    // Nothing was sent, so an abandoned edit cannot change which model a card runs on.
    expect(calls.filter((c) => c.method === "project.setTeam")).toHaveLength(0);
  });

  test("a refusal is reported in one sentence, without quoting the Hub", async () => {
    const { client } = stub({
      failWith: {
        code: ErrorCode.Forbidden,
        message: "role=member; project.prj_todoist0001",
      },
    });
    const view = rtl.render(panel(client));
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save team" }));
    });

    const status = q.getByRole("status");
    expect(status.textContent).toContain("Only the Hub's owner");
    // The Hub's own wording is untrusted text and never shown (INV-21).
    expect(status.textContent).not.toContain("role=member");
    expect(status.textContent).not.toContain("Saved");
  });

  test("Save is disabled while a required slot is empty, and says why", async () => {
    const { client, calls } = stub();
    const view = rtl.render(panel(client));
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Change the medium tier"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "" },
      });
    });

    // P-11's `DevTeam` requires high, medium, low and the orchestrator: an incomplete team is
    // never sent, so the Hub is never asked to store one.
    const save = q.getByRole("button", { name: "Save team" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(
      q.getByText(
        "Pick a model for the high, medium and low tiers and the orchestrator.",
      ),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(save);
    });
    expect(calls).toHaveLength(0);
  });

  test("Save is disabled while the worker tiers use only one model, because review needs another", async () => {
    // H-75: the Hub refuses a team whose workers use fewer than two distinct models.
    const { client, calls } = stub();
    const opus = ownerTeam.tiers.high;
    const project: ProjectTeam = {
      ...inheritedProject,
      team: {
        ...ownerTeam,
        tiers: { high: opus, medium: opus, low: ownerTeam.tiers.low },
      },
    };
    const view = rtl.render(panel(client, { project }));
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Override the low tier"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "claude-opus" },
      });
    });

    const save = q.getByRole("button", { name: "Save team" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(q.getByText(/Pick at least two different models/)).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  test('a "Saved." status is cleared by a later edit and by Cancel, so it never vouches for an unsaved change', async () => {
    const { client } = stub();
    const view = rtl.render(panel(client));
    const q = rtl.within(view.container);
    const save = async () =>
      rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("button", { name: "Save team" }));
      });

    await save();
    expect(q.getByRole("status").textContent).toContain("Saved");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByLabelText("Use your team's model for the medium tier"),
      );
    });
    expect(q.getByRole("status").textContent).toBe("");

    await save();
    expect(q.getByRole("status").textContent).toContain("Saved");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    expect(q.getByRole("status").textContent).toBe("");
  });

  test("with no dev team set, every slot is the project's own and there is no team model to go back to", () => {
    const { client } = stub();
    const view = rtl.render(
      panel(client, { project: inheritedProject, withoutTeam: true }),
    );
    const q = rtl.within(view.container);

    expect(q.getByText(/You have not set a dev team yet/)).toBeTruthy();
    expect(q.getAllByText("This project")).toHaveLength(5);
    expect(q.queryByText("Use your team's model")).toBeNull();
    // The project's own team is still whole, so it can still be saved.
    expect(
      (q.getByRole("button", { name: "Save team" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });
});
