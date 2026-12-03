import { expect, test } from "bun:test";
import {
  type ClientConnection,
  createProviderService,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { ClientToHub, ErrorCode, type UserId } from "@bokybot/protocol";

test("DF-29 model enablement grants no cross-user write or credential access", async () => {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const service = createProviderService({
    storage,
    logger: silentLogger,
    vault: { put: () => "unused", get: () => null, delete: () => false },
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  const update = async (userId: UserId, params: unknown) =>
    service.handler.client.methods["provider.update"]?.(
      conn(userId),
      ClientToHub["provider.update"].params.parse(params),
    );
  const params = {
    providerId: owner.provider.id,
    modelFilter: { mode: "only", ids: ["unknown:free"] },
  };
  try {
    await expect(update(member.user.id, params)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
    await expect(
      update(owner.user.id, { ...params, providerId: member.provider.id }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    await expect(
      update(owner.user.id, {
        ...params,
        modelFilter: { mode: "only", ids: Array(1025).fill("x") },
      }),
    ).rejects.toThrow();
    await expect(
      update(owner.user.id, {
        ...params,
        modelFilter: { mode: "only", ids: ["injected\nmodel"] },
      }),
    ).rejects.toThrow();
    expect(
      storage.providers.get(owner.user.id, owner.provider.id)?.modelFilter,
    ).toBeUndefined();
    const result = await update(owner.user.id, params);
    expect(JSON.stringify(result)).not.toContain(
      owner.provider.secretRef ?? "vault:owner",
    );
    // OB-96: the retired model.trust.set is a no-op for anyone: it stores and audits nothing.
    for (const trusted of [["unknown:free"], []]) {
      const r = await service.handler.client.methods["model.trust.set"]?.(
        conn(owner.user.id),
        ClientToHub["model.trust.set"].params.parse({ trusted }),
      );
      expect(r).toEqual({ trusted: [] });
    }
    expect(
      storage.audit
        .list(owner.user.id, {})
        .filter((row) => row.kind === "model.trust"),
    ).toEqual([]);
  } finally {
    storage.close();
  }
});
