/**
 * Settings > Devices section container:
 * - Paired node devices and installer (`DevicesTab`, gated by the `devices` feature switch).
 * - Android client download card (`AndroidAppPanel`, always visible to browsers because the
 *   phone app is a client rather than a node, matching `androidRoutes` in `install/android.ts`).
 * - Hub folder roots (`FolderRootsPanel`, owner-only).
 */
import type { HubClient } from "@bokybot/client";
import {
  type AndroidAppAvailability,
  AndroidAppPanel,
} from "../android/AndroidAppPanel.tsx";
import { PhoneControlsEntry } from "../android/PhoneControlsEntry.tsx";
import type { AuthApi } from "../settings/auth-api";
import { WhenFeature } from "../shared/features.tsx";
import { WhenAdvanced } from "../shared/ui-mode.tsx";
import { DevicesTab } from "../shell/DevicesTab.tsx";
import { FolderRootsPanel } from "./FolderRootsPanel.tsx";

export function DevicesSettingsSection({
  client,
  api,
  totp,
  owner,
  androidOrigin,
  loadAndroid,
}: {
  client: Pick<HubClient, "request">;
  api: AuthApi;
  totp: boolean;
  owner: boolean;
  /** Injectable origin for the Android app card (tests). */
  androidOrigin?: string;
  /** Injectable availability loader for the Android app card (tests). */
  loadAndroid?: () => Promise<AndroidAppAvailability | null>;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PhoneControlsEntry variant="card" />
      <WhenFeature feature="devices">
        <DevicesTab auth={{ api, totp }} initialManageDeviceId={undefined} />
      </WhenFeature>
      <AndroidAppPanel
        variant="card"
        showWhenUnavailable
        {...(androidOrigin !== undefined ? { origin: androidOrigin } : {})}
        {...(loadAndroid !== undefined ? { load: loadAndroid } : {})}
      />
      {owner ? (
        <WhenAdvanced>
          <FolderRootsPanel client={client} api={api} totp={totp} />
        </WhenAdvanced>
      ) : null}
    </div>
  );
}
