/**
 * OB-59: Settings → Memory — the pointer to the knowledge wiki (RF-17 scenario module).
 */
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { WikiMemorySection } from "../../src/connectors/KnowledgePanel.tsx";
import type { Screen } from "./harness.tsx";

/** Settings → Memory: the pointer to the wiki. */
function memoryScreen(): string {
  return renderToStaticMarkup(
    <App initialTab="settings" settings={<WikiMemorySection />} />,
  );
}

export const memoryScreens = {
  pointer: [
    {
      name: "settings-memory",
      tab: "settings",
      render: memoryScreen,
    },
  ] satisfies readonly Screen[],
};
