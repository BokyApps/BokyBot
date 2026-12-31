/**
 * Room owner only: change how bot turns start and the autonomous hop cap, or archive the
 * room. The picker's governance comes from the same ToS evaluation the Hub runs on every
 * request, so a locked room can be saved only as human-gated.
 */
import {
  evaluateRoomTosGovernance,
  type RoomDetail,
  type RoomTurnPolicy,
} from "@bokybot/protocol";
import { useEffect, useMemo, useState } from "react";
import { roomBotRiskInputs } from "./rooms-model.ts";
import { card, dangerButton, secondaryButton } from "./styles.ts";
import { TurnPolicyPicker } from "./TurnPolicyPicker.tsx";

export function RoomSettings({
  detail,
  busy,
  onSave,
  onArchive,
}: {
  detail: RoomDetail;
  busy: boolean;
  onSave: (policy: RoomTurnPolicy, maxHops: number) => void;
  onArchive: () => void;
}) {
  const { room } = detail;
  const [requested, setRequested] = useState<RoomTurnPolicy>(room.turnPolicy);
  const [hops, setHops] = useState(room.maxAutonomousHops);

  useEffect(() => {
    setRequested(room.turnPolicy);
    setHops(room.maxAutonomousHops);
  }, [room.turnPolicy, room.maxAutonomousHops]);

  const governance = useMemo(
    () =>
      evaluateRoomTosGovernance(
        {
          turnPolicy: requested,
          maxAutonomousHops: hops,
          autonomousHopsUsed: room.autonomousHopsUsed,
        },
        roomBotRiskInputs(detail),
      ),
    [requested, hops, room.autonomousHopsUsed, detail],
  );
  const changed =
    governance.effectiveTurnMode !== room.turnPolicy ||
    hops !== room.maxAutonomousHops;

  return (
    <section
      aria-label="Room settings"
      className={`${card} flex flex-col gap-3`}
    >
      <h3 className="text-sm font-semibold text-fg">Room settings</h3>
      <TurnPolicyPicker
        governance={governance}
        maxHops={hops}
        onChange={setRequested}
        onMaxHopsChange={setHops}
        disabled={busy}
      />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={secondaryButton}
          disabled={busy || !changed}
          onClick={() => onSave(governance.effectiveTurnMode, hops)}
        >
          Save settings
        </button>
        <button
          type="button"
          className={dangerButton}
          disabled={busy || room.status === "archived"}
          onClick={onArchive}
        >
          Archive room
        </button>
      </div>
    </section>
  );
}
