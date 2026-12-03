import { selectProjectUpdates } from "@bokybot/client";
import {
  useConnection,
  useDevices,
  useHubClient,
  useHubSelector,
  useProjectCards,
  useProjectNotes,
  useProjects,
  useRun,
  useTrace,
} from "@bokybot/client/react";
import type { DevTeam } from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { LessonsPanel } from "../connectors/LessonsPanel.tsx";
import { CardDetail } from "../projects/CardDetail.tsx";
import { ProjectControls } from "../projects/ProjectControls.tsx";
import type { HubStatusView } from "../projects/ProjectStatus.tsx";
import { ProjectsPanel } from "../projects/ProjectsPanel.tsx";
import type { ShellAuth } from "./types.ts";

/** U-39: the Projects screen: the store's projects, with owner gating read from the connection. */
export function ProjectsTab({
  auth,
  selectedId,
  onSelect,
}: {
  auth: ShellAuth;
  /** The project on screen. Undefined: the newest one. */
  selectedId: string | undefined;
  onSelect: (projectId: string) => void;
}) {
  const owner = useConnection().user?.role === "owner";
  const client = useHubClient();
  const projects = useProjects();
  const selected =
    projects.find((p) => p.id === selectedId) ?? projects[0] ?? undefined;
  const cards = useProjectCards(selected?.id);
  const notes = useProjectNotes(selected?.id);
  // U-43: H-82's update notes (kept by the store) and H-85's liveness.
  const updates = useHubSelector((s) => selectProjectUpdates(s, selected?.id));
  const [hubStatus, setHubStatus] = useState<HubStatusView | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!owner || typeof client.hubStatus !== "function") return;
    let live = true;
    client.hubStatus().then(
      (status) => {
        if (live) setHubStatus(status);
      },
      () => {
        if (live) setHubStatus(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [client, owner]);
  const devices = useDevices();
  const deviceName = (deviceId: string) =>
    devices.find((d) => d.id === deviceId)?.name;
  // U-41: a "needs you" card names its approval or secret request by id.
  const approvals = useHubSelector((s) => s.approvals);
  const secretRequests = useHubSelector((s) => s.secretRequests);
  // U-42: the owner's own dev team (`devTeam.get`, U-35), so a project's rows can say whether
  // a slot still matches it or is that project's own choice (P-12's `project.setTeam`).
  const [devTeam, setDevTeam] = useState<DevTeam | undefined>(undefined);
  useEffect(() => {
    if (!owner) return;
    let live = true;
    client.devTeamGet().then(
      (r) => {
        if (live) setDevTeam(r.team ?? undefined);
      },
      () => {
        if (live) setDevTeam(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [client, owner]);
  // U-40: the tapped card's detail, with its run's trace from the store.
  const [openCardId, setOpenCardId] = useState<string | undefined>(undefined);
  const openCard = cards.find((c) => c.id === openCardId);
  const cardRun = useRun(openCard?.runId);
  const cardSteps = useTrace(openCard?.runId);
  return (
    <>
      <ProjectsPanel
        owner={owner}
        projects={projects}
        selected={selected}
        cards={cards}
        notes={notes}
        updates={updates}
        hubStatus={hubStatus}
        lessons={
          owner ? (
            <LessonsPanel client={client} projectId={selected?.id} />
          ) : undefined
        }
        onSelect={onSelect}
        deviceName={deviceName}
        teamClient={client}
        devTeam={devTeam}
        onOpenCard={setOpenCardId}
        // U-40: the board card carries its own tier control, so the owner steers a card
        // where the plan is (U-41's review).
        onSetTier={(cardId, tier) =>
          client.cardSetTier({ cardId, tier }).then(() => undefined)
        }
        controls={
          selected ? (
            // Keyed by project, so a half-typed cap or answer never carries to another one.
            <ProjectControls
              key={selected.id}
              project={selected}
              cards={cards}
              approvals={approvals}
              secretRequests={secretRequests}
              actions={client}
              auth={auth}
            />
          ) : null
        }
      />
      {owner && openCard ? (
        <CardDetail
          card={openCard}
          trace={
            openCard.runId
              ? { runId: openCard.runId, run: cardRun, steps: cardSteps }
              : undefined
          }
          devices={devices}
          onClose={() => setOpenCardId(undefined)}
        />
      ) : null}
    </>
  );
}
