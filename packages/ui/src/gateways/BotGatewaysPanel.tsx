/**
 * Per-bot & cross-bot Messaging Gateways panel (Telegram, Discord, Slack, WhatsApp,
 * Matrix, ntfy). Never renders a `<form>` so it embeds safely inside `BotConfig.tsx`, and
 * subscribes to live `gateway.changed` / `gateway.deleted` events for instant QR & status
 * updates.
 */
import type { HubClient } from "@bokybot/client";
import type {
  Bot,
  BotGatewayId,
  BotGatewayView,
  BotId,
  GatewayBlockedAttemptView,
  GatewayCreateParams,
  GatewayCredentialsInput,
  GatewayQrResult,
  GatewayTestParams,
  GatewayTestResult,
  GatewayUpdateParams,
  TosBanRiskErrorData,
  TosRiskyBrainEntry,
} from "@bokybot/protocol";
import { parseTosBanRiskError } from "@bokybot/protocol";
import { useCallback, useEffect, useState } from "react";
import {
  TosBanRiskBanner,
  TosBanRiskDialog,
} from "../bots/TosSharingWarning.tsx";
import { visible } from "../shared/text.ts";
import { GatewayBindingCard } from "./GatewayBindingCard.tsx";
import { GatewayForm, preventParentSubmitOnEnter } from "./GatewayForm.tsx";

const primaryBtn =
  "min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-semibold text-accent-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export type BotGatewaysPanelClient = Pick<
  HubClient,
  | "gatewayList"
  | "gatewayCreate"
  | "gatewayUpdate"
  | "gatewayRotateCredentials"
  | "gatewayClearCredentials"
  | "gatewayDelete"
  | "gatewayTest"
  | "gatewayConnect"
  | "gatewayDisconnect"
  | "gatewayQr"
  | "gatewayBlockedList"
  | "gatewayBlockedClear"
> &
  Partial<Pick<HubClient, "subscribeEvents" | "botList" | "user">>;

export interface BotGatewaysPanelProps {
  /** When set, scopes the panel to one bot (inside `BotConfig.tsx`). Omit for Connectors overview. */
  botId?: BotId | undefined;
  botName?: string | undefined;
  owner?: boolean;
  /** Absent in a static render or an older client double. */
  client?: BotGatewaysPanelClient | undefined;
  initialGateways?: readonly BotGatewayView[] | undefined;
  initialBots?: readonly Bot[] | undefined;
  initialQr?: Partial<Record<BotGatewayId, GatewayQrResult>> | undefined;
  initialBlocked?:
    | Partial<Record<BotGatewayId, readonly GatewayBlockedAttemptView[]>>
    | undefined;
  /** Optional risky-brain list for the scoped bot so multi-user groups show a persistent warning. */
  tosRiskyBrains?: readonly TosRiskyBrainEntry[] | undefined;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? visible(err.message) : fallback;
}

export function BotGatewaysPanel({
  botId,
  botName,
  owner = true,
  client,
  initialGateways,
  initialBots,
  initialQr,
  initialBlocked,
  tosRiskyBrains,
}: BotGatewaysPanelProps) {
  const [gateways, setGateways] = useState<BotGatewayView[] | undefined>(
    initialGateways ? [...initialGateways] : undefined,
  );
  const [tosConfirm, setTosConfirm] = useState<{
    data: TosBanRiskErrorData;
    retry: () => Promise<void>;
  } | null>(null);
  const [bots, setBots] = useState<readonly Bot[] | undefined>(initialBots);
  const [qrMap, setQrMap] = useState<
    Partial<Record<BotGatewayId, GatewayQrResult>>
  >(() => initialQr ?? {});
  const [blockedMap, setBlockedMap] = useState<
    Partial<Record<BotGatewayId, readonly GatewayBlockedAttemptView[]>>
  >(() => initialBlocked ?? {});
  const [blockedLoading, setBlockedLoading] = useState<
    Partial<Record<BotGatewayId, boolean>>
  >({});
  const [testResults, setTestResults] = useState<
    Partial<Record<BotGatewayId, GatewayTestResult>>
  >({});
  const [formState, setFormState] = useState<
    { mode: "create" } | { mode: "edit"; gateway: BotGatewayView } | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const upsertGateway = useCallback(
    (next: BotGatewayView) => {
      if (botId !== undefined && next.botId !== botId) return;
      setGateways((prev) => {
        const list = prev ?? [];
        return list.some((g) => g.id === next.id)
          ? list.map((g) => (g.id === next.id ? next : g))
          : [...list, next];
      });
    },
    [botId],
  );

  const refreshQr = useCallback(
    async (id: BotGatewayId) => {
      if (!client) return;
      try {
        const qr = await client.gatewayQr(id);
        setQrMap((prev) => ({ ...prev, [id]: qr }));
      } catch {
        // Transient QR polling errors should not clobber the form error banner.
      }
    },
    [client],
  );

  const loadBlocked = useCallback(
    async (id: BotGatewayId) => {
      if (!client) return;
      setBlockedLoading((prev) => ({ ...prev, [id]: true }));
      try {
        const res = await client.gatewayBlockedList(id);
        setBlockedMap((prev) => ({ ...prev, [id]: res.blocked }));
      } catch (e) {
        setError(errorMessage(e, "Could not load blocked attempts."));
      } finally {
        setBlockedLoading((prev) => ({ ...prev, [id]: false }));
      }
    },
    [client],
  );

  // Initial fetch of gateways & bots
  useEffect(() => {
    if (!client || initialGateways !== undefined) return;
    let alive = true;
    void client.gatewayList(botId).then(
      (res) => {
        if (!alive) return;
        setGateways(res.gateways);
        for (const g of res.gateways) {
          if (
            g.platform === "whatsapp" &&
            (g.status === "qr_ready" || g.qrAvailable)
          ) {
            void refreshQr(g.id);
          }
          if (g.blockedCount > 0) {
            void loadBlocked(g.id);
          }
        }
      },
      (e) => {
        if (alive) setError(errorMessage(e, "Could not load gateways."));
      },
    );
    return () => {
      alive = false;
    };
  }, [botId, client, initialGateways, loadBlocked, refreshQr]);

  useEffect(() => {
    if (
      !client ||
      botId !== undefined ||
      initialBots !== undefined ||
      typeof client.botList !== "function"
    ) {
      return;
    }
    let alive = true;
    void client.botList().then(
      (res) => {
        if (!alive) return;
        const me = client.user?.id;
        setBots(
          res.bots.filter(
            (b) =>
              b.archivedAt === undefined &&
              (me === undefined || b.userId === me),
          ),
        );
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [botId, client, initialBots]);

  // Live gateway.changed / gateway.deleted subscription
  useEffect(() => {
    if (!client || typeof client.subscribeEvents !== "function") return;
    return client.subscribeEvents((event) => {
      if (event.type === "gateway.changed") {
        const g = event.data.gateway;
        if (botId !== undefined && g.botId !== botId) return;
        upsertGateway(g);
        if (
          g.platform === "whatsapp" &&
          (g.status === "qr_ready" || g.qrAvailable)
        ) {
          void refreshQr(g.id);
        } else if (g.platform === "whatsapp" && g.status === "connected") {
          setQrMap((prev) => {
            const { [g.id]: _drop, ...rest } = prev;
            return rest;
          });
        }
        if (g.blockedCount > 0) {
          void loadBlocked(g.id);
        }
      } else if (event.type === "gateway.deleted") {
        if (botId !== undefined && event.data.botId !== botId) return;
        const id = event.data.gatewayId;
        setGateways((prev) => prev?.filter((g) => g.id !== id));
        setQrMap((prev) => {
          const { [id]: _q, ...rest } = prev;
          return rest;
        });
        setBlockedMap((prev) => {
          const { [id]: _b, ...rest } = prev;
          return rest;
        });
      }
    });
  }, [botId, client, loadBlocked, refreshQr, upsertGateway]);

  if (!client) {
    return (
      <p className="text-sm text-muted">
        Messaging gateways are unavailable in this build.
      </p>
    );
  }

  const runAction = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e, fallback));
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async (params: GatewayCreateParams) => {
    await runAction(async () => {
      try {
        const res = await client.gatewayCreate(params);
        upsertGateway(res.gateway);
        setFormState(null);
        setNotice(`Added gateway "${visible(res.gateway.label)}".`);
        if (
          res.gateway.platform === "whatsapp" &&
          (res.gateway.status === "qr_ready" ||
            res.gateway.qrAvailable ||
            res.gateway.enabled)
        ) {
          await refreshQr(res.gateway.id);
        }
      } catch (err) {
        const tosErr = parseTosBanRiskError(err);
        if (tosErr) {
          setTosConfirm({
            data: tosErr,
            retry: () =>
              handleCreate({ ...params, acknowledgeTosBanRisk: true }),
          });
          return;
        }
        throw err;
      }
    }, "Could not create gateway.");
  };

  const handleUpdate = async (params: GatewayUpdateParams) => {
    await runAction(async () => {
      try {
        const res = await client.gatewayUpdate(params);
        upsertGateway(res.gateway);
        setFormState(null);
        setNotice(`Saved gateway "${visible(res.gateway.label)}".`);
      } catch (err) {
        const tosErr = parseTosBanRiskError(err);
        if (tosErr) {
          setTosConfirm({
            data: tosErr,
            retry: () =>
              handleUpdate({ ...params, acknowledgeTosBanRisk: true }),
          });
          return;
        }
        throw err;
      }
    }, "Could not update gateway.");
  };

  const handleTest = async (
    params: GatewayTestParams,
  ): Promise<GatewayTestResult> => {
    const result = await client.gatewayTest(params);
    if ("id" in params) {
      setTestResults((prev) => ({ ...prev, [params.id]: result }));
    }
    return result;
  };

  const handleRotateCredentials = async (
    id: BotGatewayId,
    credentials: GatewayCredentialsInput,
  ) => {
    await runAction(async () => {
      const res = await client.gatewayRotateCredentials({ id, credentials });
      upsertGateway(res.gateway);
      setNotice("Credentials updated in Vault.");
    }, "Could not rotate credentials.");
  };

  const handleClearCredentials = async (id: BotGatewayId) => {
    await runAction(async () => {
      const res = await client.gatewayClearCredentials(id);
      upsertGateway(res.gateway);
      setQrMap((prev) => {
        const { [id]: _drop, ...rest } = prev;
        return rest;
      });
      setNotice("Credentials cleared and gateway disconnected.");
    }, "Could not clear credentials.");
  };

  const handleDelete = async (g: BotGatewayView) => {
    await runAction(async () => {
      await client.gatewayDelete(g.id);
      setGateways((prev) => prev?.filter((x) => x.id !== g.id));
      setNotice(`Deleted gateway "${visible(g.label)}".`);
    }, "Could not delete gateway.");
  };

  const handleConnect = (id: BotGatewayId) =>
    void runAction(async () => {
      const res = await client.gatewayConnect(id);
      upsertGateway(res.gateway);
      if (res.gateway.platform === "whatsapp") {
        await refreshQr(id);
      }
    }, "Could not connect gateway.");

  const handleDisconnect = (id: BotGatewayId) =>
    void runAction(async () => {
      const res = await client.gatewayDisconnect(id);
      upsertGateway(res.gateway);
    }, "Could not disconnect gateway.");

  const handleClearBlocked = (id: BotGatewayId) =>
    void runAction(async () => {
      await client.gatewayBlockedClear(id);
      setBlockedMap((prev) => ({ ...prev, [id]: [] }));
      setGateways((prev) =>
        prev?.map((g) => (g.id === id ? { ...g, blockedCount: 0 } : g)),
      );
    }, "Could not clear blocked IDs.");

  const handleAllowSender = (g: BotGatewayView, senderId: string) =>
    void runAction(async () => {
      const allowedSenders = [...new Set([...g.allowedSenders, senderId])];
      const res = await client.gatewayUpdate({ id: g.id, allowedSenders });
      upsertGateway(res.gateway);
      setNotice(`Allowed sender ${visible(senderId)}.`);
    }, "Could not allow sender.");

  const handleAllowApprover = (g: BotGatewayView, senderId: string) =>
    void runAction(async () => {
      const approverSenders = [...new Set([...g.approverSenders, senderId])];
      const res = await client.gatewayUpdate({ id: g.id, approverSenders });
      upsertGateway(res.gateway);
      setNotice(`Allowed approver ${visible(senderId)}.`);
    }, "Could not allow approver.");

  const handleAllowGroup = (
    g: BotGatewayView,
    chatId: string,
    chatLabel: string | null,
    acknowledgeTosBanRisk?: boolean,
  ) =>
    void runAction(async () => {
      const nextGroups = g.allowedGroups.some((x) => x.chatId === chatId)
        ? g.allowedGroups
        : [
            ...g.allowedGroups,
            {
              chatId,
              ...(chatLabel ? { label: chatLabel.slice(0, 120) } : {}),
            },
          ];
      try {
        const res = await client.gatewayUpdate({
          id: g.id,
          chatMode: "allowed_groups",
          allowedGroups: nextGroups,
          ...(acknowledgeTosBanRisk ? { acknowledgeTosBanRisk: true } : {}),
        });
        upsertGateway(res.gateway);
        setNotice(`Allowed group ${visible(chatLabel ?? chatId)}.`);
      } catch (err) {
        const tosErr = parseTosBanRiskError(err);
        if (tosErr) {
          setTosConfirm({
            data: tosErr,
            retry: async () => {
              handleAllowGroup(g, chatId, chatLabel, true);
            },
          });
          return;
        }
        throw err;
      }
    }, "Could not allow group.");

  const botNameById = new Map((bots ?? []).map((b) => [b.id, b.name]));

  return (
    <section
      aria-label="Messaging Gateways"
      className="flex min-w-0 flex-col gap-3"
      onKeyDown={preventParentSubmitOnEnter}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="text-base font-semibold text-fg">
            {botName
              ? `Messaging Gateways for ${visible(botName)}`
              : "Messaging Gateways"}
          </h3>
          <p className="text-xs text-muted">
            Connect Telegram, Discord, Slack, WhatsApp, Matrix, or ntfy using
            outbound-only connections. Only allowed senders can message this
            bot; only approver senders can click Approve/Deny.
          </p>
        </div>
        {formState === null ? (
          <button
            type="button"
            className={primaryBtn}
            disabled={
              busy || (botId === undefined && (bots?.length ?? 0) === 0)
            }
            onClick={() => {
              setError(undefined);
              setNotice(undefined);
              setFormState({ mode: "create" });
            }}
          >
            Add gateway
          </button>
        ) : null}
      </div>

      {tosRiskyBrains &&
      tosRiskyBrains.length > 0 &&
      (gateways ?? []).some(
        (g) => g.chatMode === "allowed_groups" && g.allowedGroups.length > 0,
      ) ? (
        <TosBanRiskBanner riskyBrains={tosRiskyBrains} context="gateway" />
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      {notice ? (
        <p role="status" className="text-sm text-ok">
          {notice}
        </p>
      ) : null}

      {formState !== null ? (
        <GatewayForm
          key={formState.mode === "edit" ? formState.gateway.id : "create"}
          mode={formState.mode}
          fixedBotId={botId}
          bots={bots}
          initial={formState.mode === "edit" ? formState.gateway : undefined}
          owner={owner}
          busy={busy}
          onTest={handleTest}
          onCreate={handleCreate}
          onUpdate={handleUpdate}
          onCancel={() => setFormState(null)}
        />
      ) : null}

      {gateways === undefined ? (
        <p className="text-sm text-muted">Loading messaging gateways…</p>
      ) : gateways.length === 0 ? (
        <p className="rounded-card border border-border bg-surface-2 p-3 text-sm text-muted">
          No messaging gateways configured yet. Click Add gateway to connect
          Telegram, Discord, Slack, WhatsApp, Matrix, or ntfy.
        </p>
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          {gateways.map((g) => (
            <GatewayBindingCard
              key={g.id}
              gateway={g}
              botName={
                botId === undefined ? botNameById.get(g.botId) : undefined
              }
              qr={qrMap[g.id]}
              blocked={blockedMap[g.id]}
              blockedLoading={blockedLoading[g.id] === true}
              busy={busy}
              testResult={testResults[g.id]}
              onEdit={() => {
                setError(undefined);
                setNotice(undefined);
                setFormState({ mode: "edit", gateway: g });
              }}
              onConnect={() => handleConnect(g.id)}
              onDisconnect={() => handleDisconnect(g.id)}
              onTest={() =>
                void runAction(async () => {
                  await handleTest({ id: g.id });
                }, "Connection test failed.")
              }
              onRotateCredentials={(creds) =>
                handleRotateCredentials(g.id, creds)
              }
              onClearCredentials={() => handleClearCredentials(g.id)}
              onDelete={() => handleDelete(g)}
              onRefreshQr={() => void refreshQr(g.id)}
              onLoadBlocked={() => void loadBlocked(g.id)}
              onClearBlocked={() => handleClearBlocked(g.id)}
              onAllowSender={(senderId) => handleAllowSender(g, senderId)}
              onAllowGroup={(chatId, chatLabel) =>
                handleAllowGroup(g, chatId, chatLabel)
              }
              onAllowApprover={(senderId) => handleAllowApprover(g, senderId)}
            />
          ))}
        </div>
      )}
      {tosConfirm ? (
        <TosBanRiskDialog
          data={tosConfirm.data}
          busy={busy}
          onCancel={() => setTosConfirm(null)}
          onConfirm={() => {
            const retry = tosConfirm.retry;
            setTosConfirm(null);
            void retry();
          }}
        />
      ) : null}
    </section>
  );
}
