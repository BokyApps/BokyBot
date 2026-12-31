/**
 * The one way output that may echo a secret is scrubbed before the model sees it (H-62,
 * SV-05). Shared by every tool that dereferences a handle: `secret_http_request`,
 * `secret_write_file` and `vault_run` all hand a value to something outside the Hub, and
 * the far end can send it back raw or encoded.
 */
import { createRedactor, secretForms } from "@bokybot/node/redact";
import type { Logger } from "../log.ts";

/**
 * `text` with every value removed, seen the way the model would get it: the exact
 * spellings first, since the vault only registers values of 16+ characters for `scrub`
 * (SEC-23), then every encoded spelling the node's redactor knows — base64 at each
 * alignment, hex and reversed — whatever the value's length (H-62 review: a host bound to
 * the handle can store what it was sent and hand it back re-encoded). The Hub's own
 * registered secrets are scrubbed last, so a value another tool registered never leaks here
 * either.
 */
export function scrubValues(
  logger: Logger,
  text: string,
  ...values: string[]
): string {
  let out = text;
  // Every spelling of each value, whatever its length: the node's redactor skips values
  // under 8 characters so innocent short words survive a general scrub, but here the value
  // is one this call just used, so even a 6-character key's base64 must go (Sol, #460).
  // Longest first, so a form that contains another is removed whole.
  const forms = values
    .flatMap((value) => secretForms(value))
    .filter((form) => form.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const form of forms) out = out.replaceAll(form, "[secret]");
  return logger.scrub(createRedactor(values).redact(out));
}

/** An error code is an identifier the node chose: one that isn't, or that held a value, is replaced. */
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * A node result's error, scrubbed like its output: the message of every value, and the code
 * replaced outright when it isn't a plain identifier or held a value. A node (or a command
 * it ran) chooses both, so a code like `sv05apitoken` must not reach the model (Sol, #460).
 */
export function scrubError<E extends { code: string; message: string }>(
  logger: Logger,
  error: E,
  ...values: string[]
): E {
  const code = scrubValues(logger, error.code, ...values);
  return {
    ...error,
    code:
      code === error.code && ERROR_CODE.test(error.code)
        ? error.code
        : "tool_error",
    message: scrubValues(logger, error.message, ...values),
  };
}

/**
 * Whether raw response bytes contain any raw or encoded spelling of `values`
 * (or, for non-NUL text payloads, any Hub-registered secret detected by `logger.scrub`).
 * Used to fail closed before writing a `secret_http_request` response to scratch disk.
 */
export function containsSecretForm(
  bytes: Uint8Array,
  logger: Logger,
  ...values: string[]
): boolean {
  if (bytes.byteLength === 0) return false;
  const forms = values
    .flatMap((value) => secretForms(value))
    .filter((form) => form.length > 0);
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const form of forms) {
    const needle = Buffer.from(form, "utf8");
    if (needle.byteLength > 0 && buf.indexOf(needle) !== -1) {
      return true;
    }
  }
  // For text-like payloads (no NUL bytes), also check the redactor and Hub logger scrubber.
  if (buf.indexOf(0) === -1) {
    const text = new TextDecoder().decode(bytes);
    if (createRedactor(values).redact(text) !== text) return true;
    if (logger.scrub(text) !== text) return true;
  }
  return false;
}
