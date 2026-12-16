import { useState } from "react";
import {
  canOpenPhoneControls,
  openPhoneControls,
  useAndroidBridge,
} from "./android-bridge.ts";

export function PhoneControlsEntry({
  variant = "row",
}: {
  variant?: "row" | "card";
}) {
  const handle = useAndroidBridge();
  const [failed, setFailed] = useState(false);
  if (!canOpenPhoneControls(handle)) return null;
  return (
    <div className="min-w-0 rounded-card border border-accent/40 bg-accent/5">
      <button
        type="button"
        aria-label="Phone Controls & Notifications"
        className="flex min-h-14 w-full items-center gap-2 rounded-card px-3 py-3 text-left text-sm hover:bg-accent/10"
        onClick={() => setFailed(!openPhoneControls(handle))}
      >
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-accent">
            Phone Controls &amp; Notifications
          </span>
          {variant === "card" ? (
            <span className="mt-1 block text-xs text-muted">
              Manage notifications, background connection, battery and device
              access on this phone.
            </span>
          ) : null}
        </span>
        <span aria-hidden="true" className="text-accent">
          ↗
        </span>
      </button>
      {failed ? (
        <p role="status" className="px-3 pb-3 text-sm text-danger">
          Couldn't open Phone Controls. Update the BokyBot app.
        </p>
      ) : null}
    </div>
  );
}
