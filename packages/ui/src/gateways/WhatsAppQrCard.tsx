/**
 * Live WhatsApp QR pairing card (Baileys Multi-Device).
 * Renders the SVG QR data URL inside a light container so dark themes never invert modules.
 */
import type {
  GatewayConnectionStatus,
  GatewayQrResult,
} from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { visible } from "../shared/text.ts";

const quietBtn =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export interface WhatsAppQrCardProps {
  status: GatewayConnectionStatus;
  accountLabel: string | null;
  qr: GatewayQrResult | undefined;
  busy?: boolean;
  onRefreshQr: () => void;
}

export function WhatsAppQrCard({
  status,
  accountLabel,
  qr,
  busy = false,
  onRefreshQr,
}: WhatsAppQrCardProps) {
  const effectiveStatus = qr?.status ?? status;
  const qrDataUrl = qr?.qrSvgDataUrl ?? null;
  const expiresAt = qr?.expiresAt ?? null;
  const [expiredFor, setExpiredFor] = useState<number | null>(null);

  useEffect(() => {
    if (expiresAt === null) return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setExpiredFor(expiresAt), remaining);
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const expired =
    expiresAt !== null && (expiredFor === expiresAt || expiresAt <= Date.now());

  if (effectiveStatus === "connected") {
    return (
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface-2 p-3 text-sm">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium text-fg">WhatsApp linked</span>
          {accountLabel ? (
            <span className="min-w-0 wrap-anywhere text-xs text-muted">
              Account: {visible(accountLabel)}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <section
      aria-label="WhatsApp QR pairing"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface-2 p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h4 className="text-sm font-semibold text-fg">Link WhatsApp</h4>
          <p className="text-xs text-muted">
            On your phone, open WhatsApp → Settings → Linked Devices → Link a
            Device and scan this QR code.
          </p>
        </div>
        <button
          type="button"
          className={quietBtn}
          disabled={busy}
          onClick={onRefreshQr}
        >
          Refresh QR
        </button>
      </div>

      {qrDataUrl ? (
        <div className="flex flex-col items-center gap-2">
          <div className="rounded-card bg-white p-3 shadow-sm">
            <img
              src={qrDataUrl}
              alt="WhatsApp pairing QR code"
              className="h-48 w-48 max-w-full object-contain sm:h-56 sm:w-56"
            />
          </div>
          <p className="text-xs text-muted" role="status">
            {expired
              ? "This QR code expired — waiting for a fresh one…"
              : qr?.expiresAt
                ? `Expires at ${new Date(qr.expiresAt).toLocaleTimeString()}`
                : "Ready to scan"}
          </p>
        </div>
      ) : (
        <p className="text-xs text-muted" role="status">
          {effectiveStatus === "connecting" || effectiveStatus === "qr_ready"
            ? "Generating WhatsApp QR code…"
            : "Click Connect to generate a fresh WhatsApp QR code."}
        </p>
      )}
    </section>
  );
}
