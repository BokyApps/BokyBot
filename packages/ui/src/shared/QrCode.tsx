/**
 * A QR code drawn as SVG rectangles from `uqr`'s module matrix. Built as React elements, not
 * an SVG string, so no markup is ever injected (the TOTP URI is data, never HTML).
 */
import { encode } from "uqr";

export function QrCode({ value, label }: { value: string; label: string }) {
  const { data } = encode(value, { border: 2 });
  const size = data.length;
  const cells: { x: number; y: number }[] = [];
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) cells.push({ x, y });
    });
  });
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      className="h-48 w-48 rounded-card bg-white"
      shapeRendering="crispEdges"
    >
      <title>{label}</title>
      {cells.map(({ x, y }) => (
        <rect key={`${x},${y}`} x={x} y={y} width={1} height={1} fill="#000" />
      ))}
    </svg>
  );
}
