import { DesktopBoxId } from "@bokybot/protocol";

const RUNNING_PAREN_RE = /\brunning\s*\((dsb_[a-z0-9]{6,40})\)/gi;
const STATUS_RUNNING_RE = /^\s*-\s*(dsb_[a-z0-9]{6,40}):\s*running\b/gim;

/**
 * Extracts validated running `DesktopBoxId`s from a successful `desktop` tool
 * result (`start`, `open`, or `status`), ignoring stopped/pulling/starting/error boxes.
 */
export function extractRunningDesktopBoxIds(
  action: unknown,
  output: string,
  explicitBoxId?: unknown,
): DesktopBoxId[] {
  if (action !== "start" && action !== "open" && action !== "status") {
    return [];
  }
  const found: DesktopBoxId[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw || seen.has(raw)) return;
    const parsed = DesktopBoxId.safeParse(raw);
    if (!parsed.success) return;
    seen.add(parsed.data);
    found.push(parsed.data);
  };

  if (action === "status") {
    for (const match of output.matchAll(STATUS_RUNNING_RE)) {
      add(match[1]);
    }
    return found;
  }

  for (const match of output.matchAll(RUNNING_PAREN_RE)) {
    add(match[1]);
  }
  // Back-compat with older nodes whose `open` response omitted `(<boxId>)`.
  if (
    found.length === 0 &&
    action === "open" &&
    typeof explicitBoxId === "string" &&
    /\brunning\b/i.test(output)
  ) {
    add(explicitBoxId);
  }
  return found;
}
