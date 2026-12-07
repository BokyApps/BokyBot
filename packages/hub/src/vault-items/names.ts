/**
 * Names that both the tool and the approvals service need (SV-05). Kept without imports so
 * neither side drags the other's module graph in.
 */

/** The Hub tool that runs a command on a device with a vault key in one env variable. */
export const VAULT_RUN_TOOL = "vault_run";

/** SV-06: fills a saved login into the bot's browser, after a person approves. */
export const VAULT_SIGN_IN_TOOL = "vault_sign_in";
/** SV-06: fills a fresh MFA code for a login, computed on the Hub. */
export const VAULT_FILL_TOTP_TOOL = "vault_fill_totp";
/** SV-08: creates a WebAuthn credential for a site in the bot's browser and keeps it. */
export const VAULT_PASSKEY_REGISTER_TOOL = "vault_passkey_register";
/** SV-08: signs in with the bot's own passkey on a site. */
export const VAULT_PASSKEY_SIGN_IN_TOOL = "vault_passkey_sign_in";
/** SV-07: fills a saved payment card into a checkout page, after a person approves. */
export const VAULT_FILL_CARD_TOOL = "vault_fill_card";
/** Runs a command over SSH using a Secret Vault `ssh_key`, without revealing the key. */
export const VAULT_SSH_TOOL = "vault_ssh";
