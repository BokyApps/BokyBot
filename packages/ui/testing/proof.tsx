/**
 * The visual-proof harness for 👁 tasks (TASKS.md rule 3).
 *
 * It renders the **real** `App` and the real client selectors against the protocol fixtures,
 * with the built stylesheet inlined, and writes one HTML file per screen state and theme:
 *
 *   bun run --filter @bokybot/ui build      # the harness inlines dist/assets/*.css
 *   bun run --cwd packages/ui proof         # writes .proof/<state>-<theme>.html
 *   # then screenshot them, e.g. for width in 1280,900 390,844:
 *   google-chrome --headless --disable-gpu --no-sandbox --hide-scrollbars \
 *     --user-data-dir=/tmp/cp --screenshot=.proof/devices-light-1280.png \
 *     --window-size=1280,900 "file://$PWD/.proof/devices-light.html"
 *   bun run --cwd packages/ui proof:check   # markup + pixel sanity (see proof-check.ts)
 *
 * RF-17: the screens live in `testing/scenarios/`, one module per feature, each exporting
 * the screens in the order they have always been written; this file is only the runner that
 * composes them and writes the pages. **"Before" screenshots** come from running the same
 * tool on the parent commit: the harness always renders the current `App`, so worktree the
 * change and run it again. When the change is one component, rendering the old one straight
 * from git is quicker — U-05's before pair came from `git show <parent>:packages/ui/src/App.tsx`,
 * rendered by a throwaway script in `.proof/`.
 *
 * The output directory is gitignored: screenshots belong in the PR description, not the
 * repository. Nothing here is shipped — `vite build` only follows `index.html`.
 *
 * **What it does not do.** It renders to static HTML, so there is no JavaScript: a state that
 * only appears after a click must be reachable as a screen (that is why U-05 put the tab in the
 * URL fragment, and why U-13's device settings open from `initialManageDeviceId`). The
 * `HubClient` is stubbed — the real store and selectors, no socket — so it exercises layout and
 * rendering, not the network.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TABS } from "../src/shell/tabs.ts";
import { approvalScreens } from "./scenarios/approvals.tsx";
import { botEmailScreens } from "./scenarios/bot-email.tsx";
import { botScreens } from "./scenarios/bots.tsx";
import { brainScreens } from "./scenarios/brains.tsx";
import { browserScreens } from "./scenarios/browser-help.tsx";
import { chatScreens } from "./scenarios/chats.tsx";
import { connectorScreens } from "./scenarios/connectors.tsx";
import { desktopHandoffScreens } from "./scenarios/desktop-handoff.tsx";
import { devTeamScreens } from "./scenarios/dev-team.tsx";
import { deviceScreens } from "./scenarios/devices.tsx";
import { cssFileName, out, page, type Screen } from "./scenarios/harness.tsx";
import { hubKeyScreens } from "./scenarios/hub-key.tsx";
import { memoryScreens } from "./scenarios/memory.tsx";
import { cardDetailScreens, projectScreens } from "./scenarios/projects.tsx";
import { providerScreens } from "./scenarios/providers.tsx";
import { quarantineScreens } from "./scenarios/quarantine.tsx";
import { registryScreens } from "./scenarios/registry.tsx";
import { routineScreens } from "./scenarios/routines.tsx";
import { capabilityScreens } from "./scenarios/settings-capabilities.tsx";
import { reasoningScreens } from "./scenarios/settings-models.tsx";
import { settingsSectionScreens } from "./scenarios/settings-sections.tsx";
import { skillsScreens } from "./scenarios/skills.tsx";
import { stepUpScreens } from "./scenarios/step-up.tsx";
import { vaultScreens } from "./scenarios/vault.tsx";
import { wikiScreens } from "./scenarios/wiki.tsx";
import { wizardScreens } from "./scenarios/wizard.tsx";

/**
 * Every screen, in the order the proof has always written them: where a feature's screens
 * were interleaved with another's (skills with the registry's, approvals with the secret
 * requests'), the module exports the pieces and they are spread back into their old places,
 * so the manifest and every screenshot pairing stay comparable across commits.
 */
const SCREENS: readonly Screen[] = [
  ...stepUpScreens,
  ...botEmailScreens,
  ...connectorScreens,
  ...capabilityScreens,
  ...reasoningScreens,
  ...deviceScreens,
  ...hubKeyScreens,
  ...chatScreens,
  ...botScreens,
  ...skillsScreens.lead,
  ...registryScreens.loading,
  ...skillsScreens.waiting,
  ...approvalScreens.pending,
  ...approvalScreens.selfEntry,
  ...skillsScreens.tainted,
  ...approvalScreens.secret,
  ...registryScreens.empty,
  ...settingsSectionScreens,
  ...wikiScreens,
  ...routineScreens,
  ...projectScreens,
  ...wizardScreens,
  ...approvalScreens.decided,
  ...providerScreens,
  ...brainScreens,
  ...quarantineScreens,
  ...vaultScreens,
  ...devTeamScreens,
  ...memoryScreens.pointer,
  ...cardDetailScreens,
  ...memoryScreens.longTerm,
  ...browserScreens,
  ...desktopHandoffScreens,
];

mkdirSync(out, { recursive: true });
const written: string[] = [];
for (const screen of SCREENS) {
  const body = screen.render();
  for (const theme of ["light", "dark"] as const) {
    const file = `${screen.name}-${theme}.html`;
    writeFileSync(join(out, file), page(body, theme, screen.scrollBottom));
    written.push(file);
  }
}

process.stdout.write(`styles: ${cssFileName}\n`);
process.stdout.write(`tabs: ${TABS.map((t) => t.id).join(", ")}\n`);
for (const file of written) process.stdout.write(`  ${join(out, file)}\n`);
