/** Recall provider contract (M-04): bank isolation is enforced by `service.ts` (INV-04). */

export interface RetainItem {
  content: string;
  at: number;
  documentId: string;
  context: string;
  tags: readonly string[];
}

export interface RecallHit {
  text: string;
  when?: string | undefined;
}

export interface RecallEntry {
  id: string;
  content: string;
  source?: string;
  createdAt?: string;
  kind: "working" | "episodic";
  botId?: string;
  importance?: number;
}

export interface RecallPosition {
  at: string;
  id: string;
}

export interface RecallListOptions {
  query?: string;
  botId?: string;
  botName?: string;
  after?: RecallPosition;
  limit: number;
}

export interface RecallListPage {
  memories: RecallEntry[];
  total?: number;
  hasMore: boolean;
  botIds?: string[];
  sources?: string[];
}

export interface RecallManager {
  list(bank: string, limit: number): Promise<RecallEntry[]>;
  page?(bank: string, options: RecallListOptions): Promise<RecallListPage>;
  get?(bank: string, id: string): Promise<RecallEntry | null>;
  update(bank: string, id: string, content: string): Promise<void>;
  forget(bank: string, id: string): Promise<void>;
}

export interface RecallProvider {
  readonly name: string;
  manage?: RecallManager;
  retain(bank: string, item: RetainItem, signal?: AbortSignal): Promise<void>;
  recall(
    bank: string,
    query: string,
    options: { maxTokens: number; signal?: AbortSignal | undefined },
  ): Promise<RecallHit[]>;
}

export type RecallConfig =
  | {
      provider: "hindsight";
      url: string;
      apiKey?: string;
      llmProvider: string;
      llmModel: string;
    }
  | { provider: "sqlite" }
  | { provider: "mnemosyne"; bin?: string };

export const BOT_SOURCE_PREFIX = "conversation with the bot ";

export class RecallError extends Error {
  constructor(
    readonly reason:
      | "unreachable"
      | "denied"
      | "bad_response"
      | "http_error"
      | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "RecallError";
  }
}

export async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
