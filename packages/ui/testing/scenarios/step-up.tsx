/** H-12's step-up modal inside Settings, as a still page (RF-17 scenario module). */
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { Reauth } from "../../src/settings/AccountPanel.tsx";
import { authApi } from "../../src/settings/auth-api.ts";
import type { Screen } from "./harness.tsx";

const stepUpProofApi = authApi({
  fetch: () => new Promise<never>(() => {}),
  webAuthn: { create: async () => ({}), get: async () => ({}) },
});

export const stepUpScreens: readonly Screen[] = [
  {
    name: "settings-stepup-modal",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <section className="flex flex-col gap-4 p-4">
              <h2>Settings</h2>
              <p>Change account settings and Hub features.</p>
              <Reauth
                api={stepUpProofApi}
                totp
                reason="Changing a Hub setting needs a recent sign-in."
                onDone={() => {}}
              />
            </section>
          }
        />,
      ),
  },
];
