/** Polls `check` until it returns something other than `undefined`/`false`/`null`. */
export async function waitFor<T>(
  check: () => T | undefined | false | null,
  options: { timeoutMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false && value !== null) return value;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${options.label ?? "a condition"}`,
      );
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const sleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

/** Like `waitFor`, for a check that returns a promise. */
export async function waitForAsync<T>(
  check: () => Promise<T | undefined | false | null>,
  options: { timeoutMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false && value !== null) return value;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${options.label ?? "a condition"}`,
      );
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
