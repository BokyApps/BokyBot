/**
 * H-52: the Registry — loading through the App shell (a stub client that never answers), the
 * panel with one entry per source and update state, and the empty index (RF-17 scenario
 * module).
 */
import type { RegistryEntryView } from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { App, RegistryTab } from "../../src/App.tsx";
import { RegistryPanel } from "../../src/connectors/RegistryPanel.tsx";
import { SettingsPage } from "../../src/settings/SettingsPage.tsx";
import { client } from "./clients.tsx";
import { devices } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** The registry page's states (H-52): loading through the App shell, then the panel itself. */
const registryEntries: readonly RegistryEntryView[] = [
  {
    name: "git-workflows",
    description: "Everyday git habits for feature branches and safe rebasing.",
    kind: "skill",
    source: { kind: "bundled" },
    installed: true,
    updateAvailable: false,
  },
  {
    name: "research-report-writing",
    description: "Turning investigation notes into a short report.",
    kind: "skill",
    source: { kind: "bundled" },
    installed: false,
    updateAvailable: false,
  },
  {
    name: "team-playbook",
    description: "The team's shared runbooks, updated monthly.",
    kind: "skill",
    source: { kind: "git", url: "https://git.example/team-playbook.git" },
    hash: `sha256:${"ab".repeat(32)}`,
    installed: true,
    updateAvailable: true,
  },
];

export const registryScreens = {
  loading: [
    {
      name: "registry-loading",
      tab: "registry",
      render: () => {
        const c = client(devices, "live");
        return renderToStaticMarkup(
          <App
            client={c}
            initialTab="registry"
            settings={
              <SettingsPage
                replaceUrl={() => {}}
                sections={{ registry: <RegistryTab auth={undefined} /> }}
              />
            }
          />,
        );
      },
    },
    {
      name: "registry",
      tab: "registry",
      render: () =>
        renderToStaticMarkup(
          <RegistryPanel
            entries={registryEntries}
            loading={false}
            onInstall={() => {}}
          />,
        ),
    },
  ] satisfies readonly Screen[],
  empty: [
    {
      name: "registry-empty",
      tab: "registry",
      render: () =>
        renderToStaticMarkup(
          <RegistryPanel entries={[]} loading={false} onInstall={() => {}} />,
        ),
    },
  ] satisfies readonly Screen[],
};
