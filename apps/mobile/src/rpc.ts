/**
 * The one Hub call shape the mobile shell needs (U-21). The real client SDK (`@bokybot/client`)
 * is wired in a later pass; keeping this module to a single function lets the shell's logic be
 * tested against a fake Hub without pulling the socket stack in.
 */
export type Rpc = (method: string, params: unknown) => Promise<unknown>;
