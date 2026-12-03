import { expect, test } from "bun:test";
import {
  type CapabilityContext,
  createProviderService,
  openAiCapabilityAdapters,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { newId } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

const ctx = (): CapabilityContext => ({
  userId: fixtures.provider.userId,
  provider: { ...fixtures.provider, baseUrl: "https://api.nano-gpt.com/v1" },
  selection: { providerId: fixtures.provider.id, model: "nano-image" },
  tainted: false,
  signal: AbortSignal.timeout(2000),
});

test("image download SSRF targets and redirects to private or metadata addresses are refused before connecting", async () => {
  for (const target of [
    "http://127.0.0.1/private",
    "http://169.254.169.254/metadata",
    "http://10.0.0.1/private",
    "http://[::1]/private",
    "https://user:password@public.example.test/private",
    "file:///etc/passwd",
    "https://rebind.example.test/private",
  ]) {
    for (const redirect of [false, true]) {
      const fetched: string[] = [];
      const adapters = openAiCapabilityAdapters({
        providerFetch: () => async () =>
          Response.json({
            data: [
              { url: redirect ? "https://cdn.example.test/image" : target },
            ],
          }),
        lookup: async (name) =>
          name === "rebind.example.test"
            ? ["93.184.216.34", "127.0.0.1"]
            : ["93.184.216.34"],
        fetch: async (url, init, addresses) => {
          expect(addresses).toEqual(["93.184.216.34"]);
          expect(init.headers).toEqual({});
          expect(init.redirect).toBe("manual");
          fetched.push(url);
          return new Response(null, {
            status: 302,
            headers: { location: target },
          });
        },
      });
      const result = await adapters[0]?.run({ text: "draw" }, ctx());
      expect(result?.status).toBe("error");
      expect(result?.media).toBeUndefined();
      expect(fetched).toEqual(
        redirect ? ["https://cdn.example.test/image"] : [],
      );
      expect(JSON.stringify(result)).not.toContain(target);
    }
  }
});

test("image URL downloads stop at the byte cap and never accept SVG or text as an attachment", async () => {
  for (const oversized of [false, true]) {
    let cancelled = false;
    const adapters = openAiCapabilityAdapters({
      providerFetch: () => async () =>
        Response.json({ data: [{ url: "https://cdn.example.test/image" }] }),
      lookup: async () => ["93.184.216.34"],
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(
                oversized
                  ? new Uint8Array(1024 * 1024)
                  : new TextEncoder().encode("<svg onload='alert(1)'/>"),
              );
              if (!oversized) controller.close();
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "image/png" } },
        ),
    });
    const result = await adapters[0]?.run({ text: "draw" }, ctx());
    expect(result?.status).toBe("error");
    expect(result?.media).toBeUndefined();
    if (oversized) expect(cancelled).toBe(true);
  }
});

test("capability credentials go only to the selected provider with redirects disabled and its private-host policy enforced", async () => {
  const storage = memoryStorage();
  try {
    const owner = seedTenant(storage, "owner", "owner");
    const member = seedTenant(storage, "member");
    const key = "df27-private-canary-key";
    const sent: {
      url: string;
      auth: string | null;
      redirect: string | undefined;
    }[] = [];
    const service = createProviderService({
      storage,
      logger: silentLogger,
      vault: { put: () => "vault:key", get: () => key, delete: () => true },
      isOwner: (id) => id === owner.user.id,
      lookup: async (name) =>
        name === "local.example.test" ? ["127.0.0.1"] : ["93.184.216.34"],
      fetch: async (url, init) => {
        sent.push({
          url,
          auth: new Headers(init.headers).get("authorization"),
          redirect: init.redirect,
        });
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.test/key" },
        });
      },
    });
    const provider = {
      ...owner.provider,
      auth: "api_key" as const,
      secretRef: "vault:key",
      baseUrl: "https://api.example.test/v1",
    };
    storage.providers.update(owner.user.id, provider.id, {
      auth: provider.auth,
      secretRef: provider.secretRef,
      baseUrl: provider.baseUrl,
    });
    const result = await service.capabilityFetch(provider)(
      "https://api.example.test/v1/images/generations",
      { method: "POST" },
    );
    expect(result.status).toBe(302);
    expect(sent).toEqual([
      {
        url: "https://api.example.test/v1/images/generations",
        auth: `Bearer ${key}`,
        redirect: "error",
      },
    ]);
    await expect(
      service.capabilityFetch(provider)("https://evil.example.test/key", {}),
    ).rejects.toThrow("unavailable");
    const local = { ...provider, baseUrl: "https://local.example.test/v1" };
    storage.providers.update(owner.user.id, provider.id, {
      baseUrl: local.baseUrl,
    });
    await expect(
      service.capabilityFetch(local)(
        "https://local.example.test/v1/images/generations",
        {},
      ),
    ).rejects.toThrow("not allowed");
    const memberLocal = {
      ...local,
      id: newId("provider"),
      userId: member.user.id,
      privateHost: true,
    };
    storage.providers.create(member.user.id, memberLocal);
    await expect(
      service.capabilityFetch(memberLocal)(
        "https://local.example.test/v1/images/generations",
        {},
      ),
    ).rejects.toThrow("not allowed");
    expect(sent).toHaveLength(1);
    const allowedLocal = storage.providers.create(owner.user.id, {
      ...local,
      id: newId("provider"),
      privateHost: true,
    });
    const localFetch = service.capabilityFetch(allowedLocal);
    await localFetch("https://local.example.test/v1/images/generations", {});
    expect(sent).toHaveLength(2);
    storage.providers.update(owner.user.id, allowedLocal.id, {
      enabled: false,
    });
    await expect(
      localFetch("https://local.example.test/v1/images/generations", {}),
    ).rejects.toThrow("unavailable");
    storage.providers.delete(owner.user.id, allowedLocal.id);
    await expect(
      localFetch("https://local.example.test/v1/images/generations", {}),
    ).rejects.toThrow("unavailable");
    expect(sent).toHaveLength(2);
  } finally {
    storage.close();
  }
});
