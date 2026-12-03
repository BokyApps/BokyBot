/**
 * OB-29: Command Code's `PreToolUse` hook, run by the CLI before every tool call, inside the
 * session's sandbox. It hands the call to the Hub over a private Unix socket, and prints the
 * Hub's decision.
 *
 * Command Code runs the tool whenever a hook exits with anything but 0 or 2 (its hooks
 * reference), so this fails closed by hand: every error, a malformed answer and the deadline
 * all exit 2, which blocks the call. The deadline sits under the hook's configured timeout,
 * so the CLI never has to kill it.
 */

/** Below the 600 s hook timeout the Hub configures (`commandcode.ts`). */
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
    const out = await runHook(socket, token, input);
    process.stdout.write(`${out}\n`);
    clearTimeout(timer);
    process.exit(0);
  } catch {
    block("The Hub's approval is unavailable.");
  }
}
