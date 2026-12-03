/**
 * Recall (M-04): searchable long-term memory, through an external memory provider.
 *
 * Decided by Sarel (2026-10-09): don't build a recall store. Integrate the memory providers
 * Hermes supports (Hindsight, mem0, Honcho, …) behind one interface; Hindsight is the
 * default and ships with the Hub's compose file. This file is that interface: a provider
 * only has to retain a piece of conversation and recall what's relevant to a query.
 *
 * Isolation is the Hub's job, not the provider's: the service (`service.ts`) gives every
 * user their own bank, derived from the authenticated user id, and a provider never sees
 * a bank name that came from a request or a model (INV-03, INV-04).
 */

export interface RetainItem {
  /** The text to remember: one finished exchange. */
  content: string;
  /** When it happened, epoch ms. */
  at: number;
  /** One id per source (the run), so a retry replaces instead of duplicating. */
  documentId: string;
  /** Short label the provider may keep beside the content. */
  context: string;
  /** Scoping labels: `bot:<id>`. Tainted runs are never retained (INV-14), except
   * another-user taint on a shared-memory bot (decisions.md 2026-10-10). */
  tags: readonly string[];
}

export interface RecallHit {
  /** The remembered text, as the provider returned it: untrusted. */
  text: string;
  /** When the remembered thing happened, if the provider knows. ISO 8601. */
  when?: string | undefined;
}

/** OB-30: one remembered item as the Memory screen shows it. Untrusted text. */
export interface RecallEntry {
  id: string;
  content: string;
  source?: string;
  /** When it was stored, as the provider wrote it. */
  createdAt?: string;
  kind: "working" | "episodic";
  /** OB-60: the bot the exchange was with, when the provider keeps it. */
  botId?: string;
  /** OB-60: the provider's own 0…1 relevance score, when it keeps one. */
  importance?: number;
}

/** OB-60: where a page starts: the sort key of the last memory the caller already has. */
export interface RecallPosition {
  /** The memory's `createdAt` as the provider wrote it; `""` when it has none. */
  at: string;
  id: string;
}

/** OB-60: one filtered, date-ordered page of a caller's own bank. */
export interface RecallListOptions {
  /** Search words, already trimmed and bounded by the Hub. */
  query?: string;
  /** The bot to keep; `botName` is its display name for the Hub's legacy source label. */
  botId?: string;
  botName?: string;
  /** Absent for the first page. */
  after?: RecallPosition;
  limit: number;
}

export interface RecallListPage {
  /** Newest first, at most `limit`. */
  memories: RecallEntry[];
  /** Everything matching the filters, not only this page, when the provider can count. */
  total?: number;
  /** Whether another page follows. */
  hasMore: boolean;
  /**
   * OB-60: every bot seen in stored metadata across the bank (not just this page), for
   * the screen's filter. Entries without it use `sources` and the Hub's name matching.
   */
  botIds?: string[];
  /** OB-60: distinct source labels across the bank, for the Hub's own legacy bot label. */
  sources?: string[];
}

/**
 * OB-30: what the Memory screen needs to show and correct a bank. A provider that can't
 * (Hindsight, the SQLite store) leaves it out, and the screen says so.
 */
export interface RecallManager {
  list(bank: string, limit: number): Promise<RecallEntry[]>;
  /**
   * OB-60: one page of the bank, filtered and ordered newest first. The Hub does this
   * itself over `list` when a provider hasn't implemented it, so an adapter keeps working.
   */
  page?(bank: string, options: RecallListOptions): Promise<RecallListPage>;
  /** OB-30: one memory by id, or null when this bank doesn't hold it (`list` fallback). */
  get?(bank: string, id: string): Promise<RecallEntry | null>;
  update(bank: string, id: string, content: string): Promise<void>;
  forget(bank: string, id: string): Promise<void>;
}

export interface RecallProvider {
  /** Shown in logs and the tool's output: `hindsight`, `sqlite`. */
  readonly name: string;
  manage?: RecallManager;
  retain(bank: string, item: RetainItem, signal?: AbortSignal): Promise<void>;
  recall(
    bank: string,
    query: string,
    options: { maxTokens: number; signal?: AbortSignal | undefined },
  ): Promise<RecallHit[]>;
}

/**
 * The configured provider, what `HubConfig.memory` carries. `none` is the absence of this.
 * `sqlite` (M-05) keeps everything in the Hub's own database: no extra service. Adding an
 * adapter (mem0, Honcho, …) means a new variant here plus a case in `recallProvider`; see
 * `docs/memory-providers.md`.
 */
export type RecallConfig =
  | {
      provider: "hindsight";
      url: string;
      apiKey?: string;
      /**
       * M-06: Hindsight's own extraction LLM, the operator's choice. `config.ts` always
       * fills these (`openai` / `gpt-5-mini` by default), so the Hub can disclose the
       * effective model; any model is accepted (see `advice.ts`).
       */
      llmProvider: string;
      llmModel: string;
    }
  | { provider: "sqlite" }
  /**
   * OB-20: the bundled default. `bin` is an operator's own `mnemosyne` (a container image);
   * without it the Hub installs a pinned copy into its data directory.
   */
  | { provider: "mnemosyne"; bin?: string };

/**
 * OB-60: the Hub's own label for a memory's source. The Memory screen's bot fallback
 * matches this exact form against the caller's visible bots, so it is one constant shared
 * by the writer (`service.ts`) and the readers (`knowledge.ts`, the Mnemosyne adapter).
 */
export const BOT_SOURCE_PREFIX = "conversation with the bot ";

/** A provider call failed. The message names the provider and the status, never a body. */ export class RecallError extends Error {
  constructor(
    readonly reason:
      | "unreachable"
      | "denied"
      | "bad_response"
      | "http_error"
      // OB-30: a change aimed at a memory the provider doesn't have.
      | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "RecallError";
  }
}
