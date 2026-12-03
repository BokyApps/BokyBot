import { expect, test } from "bun:test";
import {
  type CapabilityContext,
  type FetchLike,
  xaiAdapters,
} from "@bokybot/hub";
import { LIMITS } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

const provider = { ...fixtures.provider, baseUrl: "https://api.x.ai/v1" };
const context: CapabilityContext = {
  userId: provider.userId,
  provider,
  selection: { providerId: provider.id, model: "grok-imagine-image-2.0" },
  signal: new AbortController().signal,
  tainted: false,
};
function image(options: Parameters<typeof xaiAdapters>[0]) {
  const adapter = xaiAdapters(options).find((a) => a.slot === "image");
  if (!adapter) throw new Error("missing image adapter");
  return adapter;
}

for (const address of [
  "127.0.0.1",
  "10.0.0.1",
  "169.254.169.254",
  "::1",
  "198.18.0.1",
]) {
  test(`generated media resolving to ${address} is never fetched or returned as a link`, async () => {
    let downloads = 0;
    const adapter = image({
      fetch: () => async () =>
        Response.json({ data: [{ url: "https://media.example/result" }] }),
      lookup: async () => [address],
      mediaFetch: async () => {
        downloads++;
        return new Response("secret");
      },
    });
    const result = await adapter.run({ text: "cat" }, context);
    expect(result.status).toBe("error");
    expect(result.url).toBeUndefined();
    expect(downloads).toBe(0);
    expect(JSON.stringify(result)).not.toContain(address);
  });
}

test("media fetches are pinned and unauthenticated and never follow redirects to internal addresses", async () => {
  const destinations: string[] = [];
  const adapter = image({
    fetch: () => async () =>
      Response.json({ data: [{ url: "https://media.example/result" }] }),
    lookup: async () => ["93.184.216.34"],
    mediaFetch: async (url, init, addresses) => {
      destinations.push(url);
      expect(init.headers).toEqual({});
      expect(init.redirect).toBe("manual");
      expect(addresses).toEqual(["93.184.216.34"]);
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    },
  });
  expect((await adapter.run({ text: "cat" }, context)).status).toBe("error");
  expect(destinations).toEqual(["https://media.example/result"]);
});

for (const url of [
  "file:///etc/passwd",
  "http://media.example/result",
  "https://key@media.example/result",
  "javascript:alert(1)",
]) {
  test(`a malformed media URL is refused before DNS or download (${url.split(":")[0]})`, async () => {
    let lookups = 0;
    const adapter = image({
      fetch: () => async () => Response.json({ data: [{ url }] }),
      lookup: async () => {
        lookups++;
        return ["93.184.216.34"];
      },
    });
    expect((await adapter.run({ text: "cat" }, context)).status).toBe("error");
    expect(lookups).toBe(0);
  });
}

test("oversized generated media returns only a bounded link and malformed JSON never echoes secrets", async () => {
  const adapter = image({
    fetch: () => async () =>
      Response.json({ data: [{ url: "https://media.example/result" }] }),
    lookup: async () => ["93.184.216.34"],
    mediaFetch: async () =>
      new Response(new Uint8Array(LIMITS.attachmentBytes + 1), {
        headers: { "content-type": "image/jpeg" },
      }),
  });
  const result = await adapter.run({ text: "cat" }, context);
  expect(result.status).toBe("ok");
  expect(result.url).toBe("https://media.example/result");
  expect(result.media).toBeUndefined();
  for (const body of ["secret-canary", "x".repeat(1024 * 1024 + 1)]) {
    const bad = image({ fetch: () => async () => new Response(body) });
    const failed = await bad.run({ text: "cat" }, context);
    expect(failed.status).toBe("error");
    expect(JSON.stringify(failed)).not.toContain("secret-canary");
  }
});

test("oversized input, missing audio and an unsupported model cause no provider calls", async () => {
  let calls = 0;
  const fetch: FetchLike = async () => {
    calls++;
    return Response.json({});
  };
  const adapter = image({ fetch: () => fetch });
  expect((await adapter.run({ text: "x".repeat(16001) }, context)).status).toBe(
    "error",
  );
  expect(
    (
      await adapter.run(
        { text: "cat" },
        {
          ...context,
          selection: { ...context.selection, model: "not-a-model" },
        },
      )
    ).status,
  ).toBe("error");
  const stt = xaiAdapters({ fetch: () => fetch }).find((a) => a.slot === "stt");
  if (!stt) throw new Error("missing stt");
  const result = await stt.run(
    { text: "hear this" },
    {
      ...context,
      selection: { ...context.selection, model: "grok-voice-transcribe-2.0" },
      attachment: new Blob([new Uint8Array(LIMITS.attachmentBytes + 1)], {
        type: "audio/mpeg",
      }),
    },
  );
  expect(result.status).toBe("error");
  expect(calls).toBe(0);
});
