/**
 * SV-03: the Secret Vault's screen states — empty, populated with each type, the add-card
 * form with its warning, a revealed login with its TOTP countdown, and the purge dialog. The
 * panel is presentational against a stub client (a static render has no click), with a fixed
 * clock so "expires in 8 min" and the TOTP countdown stay stable between proof runs (RF-17
 * scenario module).
 */
import type { VaultTotpCode, VaultValues } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import {
  VaultPanel,
  type VaultPanelClient,
} from "../../src/vault/VaultPanel.tsx";
import { PROOF_NOW, proofBots } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** No socket: the vault panel's calls are never made in a static render. */
const noVault: VaultPanelClient = {
  vaultAdd: () => new Promise<never>(() => {}),
  vaultUpdate: () => new Promise<never>(() => {}),
  vaultReveal: () => new Promise<never>(() => {}),
  vaultDelete: () => new Promise<never>(() => {}),
  vaultRevoke: () => new Promise<never>(() => {}),
  vaultPurge: () => new Promise<never>(() => {}),
};

const proofVaultValues: VaultValues = {
  type: "login",
  username: "sarel@example.com",
  password: "correct horse battery staple",
  totp: "JBSWY3DPEHPK3PXP",
};

const proofVaultTotp: VaultTotpCode = {
  code: "482913",
  period: 30,
  validUntil: PROOF_NOW + 20_000,
};

const proofVaultItems = [
  f.vaultPasskey,
  { ...f.vaultCard, expiresAt: PROOF_NOW + 8 * 60_000 },
  f.vaultApiKey,
  f.vaultItem,
];

function vaultScreen(
  props: Partial<Parameters<typeof VaultPanel>[0]> = {},
): string {
  return renderToStaticMarkup(
    <App
      initialTab="settings"
      settings={
        <VaultPanel
          items={proofVaultItems}
          bots={proofBots}
          client={noVault}
          now={PROOF_NOW}
          {...props}
        />
      }
    />,
  );
}

export const vaultScreens: readonly Screen[] = [
  {
    name: "settings-vault-empty",
    tab: "settings",
    render: () => vaultScreen({ items: [] }),
  },
  {
    name: "settings-vault",
    tab: "settings",
    render: () => vaultScreen(),
  },
  {
    name: "settings-vault-add-card",
    tab: "settings",
    render: () => vaultScreen({ initialAdd: "card" }),
  },
  {
    name: "settings-vault-revealed",
    tab: "settings",
    render: () =>
      vaultScreen({
        initialReveal: {
          id: f.vaultItem.id,
          values: proofVaultValues,
          totp: proofVaultTotp,
        },
      }),
  },
  {
    name: "settings-vault-purge",
    tab: "settings",
    render: () => vaultScreen({ initialPurgeOpen: true }),
  },
];
