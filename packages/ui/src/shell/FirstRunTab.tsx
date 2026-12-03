import { useConnection, useDevices, useHubClient } from "@bokybot/client/react";
import type { Bot, ConversationId } from "@bokybot/protocol";
import { FirstRun } from "../onboarding/OnboardingWizard";
import type { AuthApi } from "../settings/auth-api";

/**
 * The wizard's live inputs: the connection and the device list, read here so that `FirstRun`
 * stays a plain component that a test can drive with props.
 */
export function FirstRunTab({
  api,
  totp,
  origin,
  onFinish,
  onNotNeeded,
}: {
  api: AuthApi;
  totp: boolean;
  origin: string;
  onFinish: (conversationId?: ConversationId, botId?: Bot["id"]) => void;
  onNotNeeded: () => void;
}) {
  const client = useHubClient();
  const { state, error } = useConnection();
  const devices = useDevices();
  // W-06: a client that stopped for good says why. A `closed` with no error is a client not
  // started yet (or closed on purpose), which the wizard's own wait bounds.
  const stopped =
    state === "auth_failed"
      ? "auth_failed"
      : state === "closed" && error
        ? String(error.code)
        : undefined;
  return (
    <FirstRun
      client={client}
      api={api}
      totp={totp}
      origin={origin}
      live={state === "live"}
      stopped={stopped}
      onReconnect={() => {
        // Skips a pending backoff, or starts a client that stopped; a no-op while connecting.
        client.reconnectNow();
        void client.connect().catch(() => {});
      }}
      devices={devices}
      onFinish={onFinish}
      onNotNeeded={onNotNeeded}
    />
  );
}
