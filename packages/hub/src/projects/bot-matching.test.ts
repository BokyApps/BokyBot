import { expect, test } from "bun:test";
import { type Bot, type ModelRef, newId } from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { matchBot, pickReviewerBot } from "./bot-matching.ts";
import { ModelLimits } from "./fallback.ts";

const resolve = (ref: ModelRef) => ({ ...ref, llm: new mockLlm.MockLlm([]) });
const specialist: Bot = {
  ...fixtures.boss,
  id: newId("bot"),
  specialties: ["api"],
  projectRole: "worker",
};
const base = {
  project: { ...fixtures.project, mode: "bots" as const },
  card: { ...fixtures.card, attempts: 0 },
  bots: [fixtures.boss, specialist],
  board: [],
  resolve,
};

test("specialties win deterministically and an owner pin overrides the score", () => {
  expect(matchBot(base)).toMatchObject({
    kind: "matched",
    bot: { id: specialist.id },
  });
  expect(
    matchBot({
      ...base,
      card: { ...base.card, pinnedBotId: fixtures.boss.id },
    }),
  ).toMatchObject({ kind: "matched", bot: { id: fixtures.boss.id } });
  const tied = { ...specialist, id: newId("bot") };
  const first = [tied.id, specialist.id].sort()[0];
  expect(matchBot({ ...base, bots: [tied, specialist] })).toMatchObject({
    kind: "matched",
    bot: { id: first },
  });
  expect(matchBot({ ...base, bots: [specialist, tied] })).toMatchObject({
    kind: "matched",
    bot: { id: first },
  });
});

test("ineligible roster members do not participate, and busy or throttled workers wait", () => {
  const match = { ...base, bots: [specialist] };
  expect(
    matchBot({
      ...match,
      bots: [
        { ...specialist, userId: newId("user") },
        { ...specialist, archivedAt: 1 },
      ],
    }).kind,
  ).toBe("unconfigured");
  expect(matchBot({ ...match, resolve: () => null }).kind).toBe("unconfigured");
  expect(
    matchBot({
      ...match,
      board: [
        { ...fixtures.card, id: newId("card"), assigneeBotId: specialist.id },
      ],
    }).kind,
  ).toBe("cooldown");
  const limits = new ModelLimits({ now: () => 1 });
  if (!specialist.model) throw new Error("Missing fixture model");
  limits.markLimited(specialist.model);
  expect(matchBot({ ...match, limits }).kind).toBe("cooldown");
});

test("reviewers must differ on resolved provider or model", () => {
  const author = fixtures.boss.model;
  if (!author) throw new Error("Missing fixture model");
  expect(pickReviewerBot(base, author).kind).toBe("owner_review");
  const separate = {
    ...specialist,
    model: { ...author, providerId: newId("provider") },
  };
  expect(
    pickReviewerBot({ ...base, bots: [fixtures.boss, separate] }, author),
  ).toMatchObject({ kind: "matched", bot: { id: separate.id } });
  expect(
    pickReviewerBot(
      { ...base, bots: [separate], resolve: () => resolve(author) },
      author,
    ).kind,
  ).toBe("owner_review");
});

test("harness brains, out-of-roster bots and git workers without device access are ineligible", () => {
  const harness: Bot = {
    ...specialist,
    brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
  };
  expect(matchBot({ ...base, bots: [harness] }).kind).toBe("unconfigured");
  const project = {
    ...base.project,
    workspace: { kind: "sandbox" as const, deviceId: newId("device") },
    botTeam: { workerBotIds: [specialist.id], autoMatch: true },
  };
  const noDevice: Bot = { ...specialist, allowedDevices: [] };
  expect(
    matchBot({ ...base, project, bots: [noDevice, fixtures.boss] }).kind,
  ).toBe("unconfigured");
  expect(matchBot({ ...base, project }).kind).toBe("matched");
});
