/**
 * CN-09: the REST client's small contract points that the fake Composio server can't show.
 * A delete is one: Composio may answer `204 No Content`, and the client must read that as
 * success rather than an unparseable body.
 */
import { describe, expect, test } from "bun:test";
import { createComposioApi } from "@bokybot/hub";
import type { PinnedFetch } from "../net/egress.ts";

const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

describe("CN-09: the Composio REST client", () => {
  test("a 204 from a delete is success, not an invalid answer", async () => {
    const methods: string[] = [];
    const fetchFn: PinnedFetch = async (_url, init) => {
      methods.push(init.method);
      return new Response(null, { status: 204 });
    };
    const api = createComposioApi({ fetch: fetchFn, lookup: publicLookup });
    await api.deleteSession("ak_test_0123456789", "trs_test");
    await api.deleteAccount("ak_test_0123456789", "ca_test");
    expect(methods).toEqual(["DELETE", "DELETE"]);
  });
});
