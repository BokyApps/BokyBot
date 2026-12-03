/** DF-22: the real Access form and RPC client against the runner's isolated Hub/node. */
import { HubClient } from "@bokybot/client";
import type { Bot, BotSandbox, Device } from "@bokybot/protocol";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BotAccess } from "../src/bots/BotAccess.tsx";
import { FolderRootsPanel } from "../src/devices/FolderRootsPanel.tsx";
import type { AuthApi } from "../src/settings/auth-api.ts";

const config = (
  globalThis as unknown as { DF22: { bot: Bot; device: Device; token: string } }
).DF22;
const client = new HubClient({
  url: location.origin.replace(/^http/, "ws"),
  token: config.token,
  cache: false,
});
await client.connect();
function Page() {
  const [sandbox, setSandbox] = useState<BotSandbox>(config.bot.sandbox);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(false);
  return (
    <main className="mx-auto h-dvh max-w-2xl overflow-y-auto p-4">
      <h1 className="text-lg font-semibold">Coder access</h1>
      <FolderRootsPanel client={client} api={{} as AuthApi} totp={false} />
      <BotAccess
        client={client}
        devices={[config.device]}
        sandbox={sandbox}
        onChange={setSandbox}
      />
      <button
        type="button"
        className="min-h-11 rounded-card border border-border px-3 py-2"
        onClick={() =>
          void client.botUpdate({ botId: config.bot.id, sandbox }).then(
            () => setSaved(true),
            () => setError(true),
          )
        }
      >
        Save folders
      </button>
      {saved ? <p role="status">Folder saved</p> : null}
      {error ? <p role="alert">Save failed</p> : null}
    </main>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Page />);
