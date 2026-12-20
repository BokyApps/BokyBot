/** OB-29: Command Code `PreToolUse` hook. Fails closed (exit 2) on error, bad JSON, or timeout. */
export const HOOK_DEADLINE_MS = 570_000;
const MAX_INPUT = 1024 * 1024;

function block(reason: string): never {
  process.stderr.write(`${reason}\n`);
  process.exit(2);
}

export async function runHook(
  socket: string,
  token: string,
  input: string,
): Promise<string> {
  const res = await fetch("http://localhost/hook", {
    unix: socket,
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: input,
    signal: AbortSignal.timeout(HOOK_DEADLINE_MS),
  });
  if (!res.ok) throw new Error("unavailable");
  const out = (await res.json()) as { decision?: unknown; reason?: unknown };
  if (out.decision !== "allow" && out.decision !== "deny")
    throw new Error("malformed");
  const reason =
    typeof out.reason === "string" ? out.reason.slice(0, 200) : undefined;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: out.decision,
      ...(reason ? { permissionDecisionReason: reason } : {}),
    },
  });
}

if (import.meta.main) {
  const timer = setTimeout(
    () => block("The Hub's approval timed out."),
    HOOK_DEADLINE_MS,
  );
  try {
    const socket = process.env.BOKY_HOOK_SOCKET;
    const token = process.env.BOKY_HOOK_TICKET;
    if (!socket || !token) block("The Hub's approval is unavailable.");
    const input = await Bun.stdin.text();
    if (input.length > MAX_INPUT) block("The tool call is too large to check.");
    process.stdout.write(`${await runHook(socket, token, input)}\n`);
    clearTimeout(timer);
    process.exit(0);
  } catch {
    block("The Hub's approval is unavailable.");
  }
}
