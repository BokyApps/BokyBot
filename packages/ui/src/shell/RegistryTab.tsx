import { useConnection, useHubClient } from "@bokybot/client/react";
import { type Bot, ErrorCode, type RegistryEntryView } from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { RegistryPanel } from "../connectors/RegistryPanel";
import { Reauth } from "../settings/AccountPanel";
import type { ShellAuth } from "./types.ts";

/** Reads the signed registry index through the client SDK; the view stays presentational. */
export function RegistryTab({ auth }: { auth: ShellAuth }) {
  const client = useHubClient();
  const connection = useConnection();
  // Install buttons only for the owner's session: a member's install would fail
  // Forbidden, and a token tab cannot step up at all (the sign-in note says so).
  // Edge case: a bootstrap token before the claim could install, but setup flows
  // claim first, so the page stays fail-closed there too.
  const isOwner = connection.user?.role === "owner";
  const canInstall = auth !== undefined && isOwner;
  const [entries, setEntries] = useState<RegistryEntryView[]>();
  const [bots, setBots] = useState<Bot[]>();
  const [installing, setInstalling] = useState<string>();
  const [togglingBot, setTogglingBot] = useState<string>();
  const [confirming, setConfirming] = useState<RegistryEntryView>();
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    client
      .registryList()
      .then((r) => {
        if (live) setEntries(r.entries);
      })
      .catch(() => {
        if (live) setError("Couldn't load the registry. Try again.");
      });
    if (isOwner) {
      client
        .botList()
        .then((r) => {
          if (live) setBots(r.bots.filter((b) => b.archivedAt === undefined));
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [client, isOwner]);

  const refresh = async () => {
    try {
      setEntries((await client.registryList()).entries);
    } catch {
      setError("Couldn't load the registry. Try again.");
    }
  };

  const toggleBotSkill = async (
    bot: Bot,
    skillName: string,
    enabled: boolean,
  ) => {
    const key = `${bot.id}:${skillName}`;
    setTogglingBot(key);
    setError(undefined);
    const nextSkills = enabled
      ? [...new Set([...bot.skills, skillName])]
      : bot.skills.filter((s) => s !== skillName);
    try {
      const r = await client.botUpdate({ botId: bot.id, skills: nextSkills });
      setBots((prev) => prev?.map((b) => (b.id === r.bot.id ? r.bot : b)));
    } catch {
      setError(`Couldn't update ${bot.name}'s skills. Try again.`);
    } finally {
      setTogglingBot(undefined);
    }
  };

  const install = async (entry: RegistryEntryView) => {
    setInstalling(entry.name);
    setMessage(undefined);
    setError(undefined);
    try {
      await client.registryInstall(entry.name);
      setMessage(`${entry.name} was installed.`);
      await refresh();
    } catch (e) {
      // Installing needs a recent sign-in (step-up): ask, then try once more.
      if ((e as { code?: number }).code === ErrorCode.ReauthRequired && auth) {
        setConfirming(entry);
      } else {
        setError("Couldn't install that entry. Try again.");
      }
    } finally {
      setInstalling(undefined);
    }
  };

  if (confirming && auth) {
    return (
      <Reauth
        api={auth.api}
        totp={auth.totp}
        onDone={async (ok) => {
          const entry = confirming;
          setConfirming(undefined);
          if (ok) await install(entry);
        }}
      />
    );
  }
  return (
    <RegistryPanel
      entries={entries ?? []}
      loading={entries === undefined}
      {...(bots !== undefined ? { bots } : {})}
      {...(togglingBot !== undefined ? { togglingBot } : {})}
      {...(isOwner
        ? { onToggleBotSkill: (bot, s, en) => void toggleBotSkill(bot, s, en) }
        : {})}
      {...(installing !== undefined ? { installing } : {})}
      {...(message !== undefined ? { message } : {})}
      {...(error !== undefined ? { error } : {})}
      {...(canInstall
        ? {
            onInstall: (entry: RegistryEntryView) => {
              if (
                window.confirm(
                  `Install ${entry.name}? Its words become instructions your bots read. The project's index signature was verified.`,
                )
              ) {
                void install(entry);
              }
            },
          }
        : {})}
      {...(!canInstall && auth !== undefined
        ? { note: "Only the Hub owner installs entries." }
        : {})}
    />
  );
}
