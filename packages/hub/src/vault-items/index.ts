/**
 * The Secret Vault's items (SV-02): `vault.*` methods, the expiry sweep and the
 * `vault_list` tool. See `service.ts` for the rules; `totp.ts` for the MFA codes.
 *
 *   const vaultItems = createVaultItems({ db, vault, stream, audit, quarantine, logger });
 *   hubTools.push(vaultItems.tool); composeHandlers(..., vaultItems.handler);
 */

export {
  CARD_SELF_ENTRY,
  createVaultCards,
  type VaultCards,
  type VaultCardsOptions,
} from "./cards.ts";
export {
  createVaultLogins,
  type VaultLogins,
  type VaultLoginsOptions,
} from "./logins.ts";
export {
  VAULT_FILL_CARD_TOOL,
  VAULT_FILL_TOTP_TOOL,
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
  VAULT_RUN_TOOL,
  VAULT_SIGN_IN_TOOL,
  VAULT_SSH_TOOL,
} from "./names.ts";
export {
  createVaultPasskeys,
  passkeyOrigin,
  passkeyRpId,
  type VaultPasskeys,
  type VaultPasskeysOptions,
} from "./passkeys.ts";
export {
  cardBrand,
  createVaultAdd,
  createVaultItems,
  SEARCH_SERVICES,
  VAULT_ITEM_KIND,
  VAULT_SWEEP_MS,
  type VaultAdd,
  type VaultAddInput,
  type VaultAddOptions,
  type VaultItems,
  type VaultItemsOptions,
  type VaultUse,
  type VaultUseContext,
  type VaultUseOptions,
  type VaultValuesOf,
} from "./service.ts";
export {
  createVaultSsh,
  fingerprintOfPublicKey,
  generateSshKeypair,
  inspectSshPrivateKey,
  scrubSshText,
  sshHostAllowed,
  type VaultSsh,
  type VaultSshOptions,
  wrapRemoteSudoCommand,
} from "./ssh.ts";
export {
  decodeBase32,
  parseTotp,
  TOTP_DIGITS,
  TOTP_PERIOD,
  type TotpAlgorithm,
  type TotpConfig,
  // `accounts/index.ts` already exports `totpAt` for step-up codes; SV-02's is the
  // vault item's MFA seed, so it carries a vault-prefixed name at the package edge.
  totpAt as vaultTotpAt,
  totpCode,
  totpNow,
} from "./totp.ts";
export {
  createVaultUses,
  type VaultUses,
  type VaultUsesOptions,
} from "./use.ts";
