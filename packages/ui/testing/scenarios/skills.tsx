/**
 * U-31: the skills section. Three states, because the three things that matter about a
 * draft — what it says, that a refinement is a diff and not a file, and that a tainted one
 * is flagged — are all layout. Model output is untrusted text (INV-21), so the drafts carry
 * HTML-looking payloads that must reach the page escaped (RF-17 scenario module).
 */
import type { SkillProposal } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { SkillsPanel } from "../../src/connectors/SkillsPanel.tsx";
import { skillProposal as proposal } from "../skill-proposal.ts";
import { proofApi } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** No socket: the panel's own calls are never made in a static render. */
const noSkills = {
  skillProposals: () => new Promise<never>(() => {}),
  skillApproveProposal: () => new Promise<never>(() => {}),
  skillRejectProposal: () => new Promise<never>(() => {}),
};

/**
 * Model output is untrusted (INV-21), so a draft carries an HTML-looking payload to prove the
 * proof checks that it reaches the page as text (`proof-check.ts` asserts `&lt;img`, not `<img`).
 */
const payload = "<img src=x onerror=alert(1)>";

/** A new draft and a refinement: the two shapes a waiting list takes. */
const waiting = [
  proposal({
    description: `Check disk use on a device ${payload}`,
    content: `---\nname: disk-check\ndescription: Check disk use\n---\n1. Run \`df -h\` on the device.\n2. Report anything over 90%.\n3. ${payload}\n`,
  }),
  proposal({
    id: "skp_0123456789ac" as SkillProposal["id"],
    kind: "refine",
    name: "weekly-report",
    description: `Write the weekly report ${payload}`,
    content: `---\nname: weekly-report\ndescription: Write the weekly report\n---\n1. Gather last week's closed tasks.\n2. List them by project, oldest first.\n3. Say what slipped and why.\n4. ${payload}\n`,
    // The Hub's `lineDiff` format: no headers, two-char prefixes, collapsed context.
    diff: `@@ 4 unchanged lines @@\n  1. Gather last week's closed tasks.\n- 2. List them by project.\n+ 2. List them by project, oldest first.\n+ 3. ${payload}\n  `,
  }),
];

/** A refinement from a run that read untrusted content: flagged, and says what. */
const taintedRefinement = proposal({
  id: "skp_0123456789ad" as SkillProposal["id"],
  kind: "refine",
  tainted: true,
  taintSources: ["web", "file"],
  content:
    "---\nname: disk-check\ndescription: Check disk use\n---\n1. Run `df -h` on the device.\n2. Include inode use (`df -i`).\n",
  diff: "@@ 4 unchanged lines @@\n  1. Run `df -h` on the device.\n- 2. Report anything over 90%.\n+ 2. Include inode use (`df -i`).\n  ",
});

/**
 * The three skills screens, in the order the runner has always written them: the empty list
 * first, then the waiting list, then the tainted refinement (RF-17 kept that order).
 */
export const skillsScreens = {
  lead: [
    {
      name: "settings-skills",
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <SkillsPanel
                api={proofApi}
                totp={false}
                client={noSkills}
                // An empty list, not an absent one: a static render has no event to fill it,
                // and the empty state is the thing worth looking at.
                initialProposals={[]}
              />
            }
          />,
        ),
    },
  ] satisfies readonly Screen[],
  waiting: [
    {
      name: "settings-skills-waiting",
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <SkillsPanel
                api={proofApi}
                totp={false}
                client={noSkills}
                initialProposals={waiting}
              />
            }
          />,
        ),
    },
  ] satisfies readonly Screen[],
  tainted: [
    {
      name: "settings-skills-tainted",
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <SkillsPanel
                api={proofApi}
                totp
                client={noSkills}
                initialProposals={[taintedRefinement]}
              />
            }
          />,
        ),
    },
  ] satisfies readonly Screen[],
};
