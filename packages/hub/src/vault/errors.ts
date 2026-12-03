/**
 * Vault errors. Like `StorageError`, a message names a file, a variable, a key id or a
 * `secretRef`, and never a key or a plaintext: an error ends up in logs and replies (INV-07).
 * No error carries the crypto library's error as its `cause` either.
 */
export type VaultErrorCode =
  /**
   * A master key source is unusable: a required secret file is missing, a key is badly
   * encoded or the wrong size, or the key file is readable by other users.
   */
  | "key"
  /**
   * The loaded key can't open the vault: its rows were sealed under another key, or there
   * are rows and no key at all. The Hub must not start.
   */
  | "locked"
  /** One row failed authentication: tampered with, moved, or sealed under another key. */
  | "decrypt"
  /** The caller passed a kind or plaintext the vault refuses. */
  | "invalid_input";

export class VaultError extends Error {
  readonly code: VaultErrorCode;

  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}
