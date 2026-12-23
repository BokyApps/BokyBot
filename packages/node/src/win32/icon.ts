/**
 * Embedded BokyBot 32x32 RGBA PNG icon for the Windows System Tray.
 *
 * Kept inside `packages/node` (copied from `packages/ui/public/favicon-32x32.png`, 100% MIT)
 * so cross-compiling `bokybot-node.exe` inside Docker works before `packages/ui` is copied and
 * without needing a Windows-only resource compiler (`--windows-icon` is unavailable on Linux).
 * Windows Vista+ `CreateIconFromResourceEx` decodes PNG icons natively with full alpha.
 */

export const BOKYBOT_ICON_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABxElEQVR42s2XsUoEMRCGU8tVCoKgkuJQEEGwkrVQRBAWH8Dzmq2vFCtLCwubLXwJGx9AbO23sxZfwKtt4s5ys4S5STLJ7nku/GQvk8z/ZRKOjVLWMx5/6FplraqW6VnVLLdW3FMHilrfCzCmAo+CMzd/rMIuu3flk7OBs98XE1RCq9m+eM3N191cQux/f9xmY1w/o1KFDhwHgH3T16wRNYsAqFRor9AMIag5hfBVhpMIgJpJtDCAz6O8fc+fTSMu1gvA6mCl3c8UwVzIkQQAE6/zc3N8sN/ubaxg7p7WXggRACbCd1tcv93XC0CMOY13Aggl58xsda6Ab1VUMJ6qtwqEjEAvN5ftGHgHIUQnAJcpmthmNP50lbW/kwDQnJpJhQBJ/wP5zjprPlwbOA1pDAAgDygKACbgZDuh+ZmaSbbpBKBxzIFtZwBI7gOg8WQAhKAAVG/3o+AZSNoC1OlwQ3TQXLHbi0OveRAAJj+MTppktHXJHgdwsIhO3wNSiGJ3K9pcBABJIBk1B0NbNC4pPwJUUghIylWCrlxqjh+lpeQiARCQFJKjCdfiOOHlpBRdTOiZQBOujbyi6eVfzf7F5XSZ1/NfXHHo4EN7cUQAAAAASUVORK5CYII=";

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Returns a fresh `ArrayBuffer`-backed PNG byte buffer for Win32 `CreateIconFromResourceEx`. */
export function getBokyBotIconPng(): Uint8Array {
  const raw = Buffer.from(BOKYBOT_ICON_PNG_BASE64, "base64");
  const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
  out.set(raw);
  return out;
}

/** Verifies the embedded icon starts with the 8-byte PNG signature. */
export function isValidPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.byteLength) return false;
  for (let i = 0; i < PNG_MAGIC.byteLength; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}
