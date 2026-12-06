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

test("harness bots match when resolveHarnessBot allows them, and non-self-review compares runtime+model", () => {
  const codexDefault: Bot = {
    ...specialist,
    id: newId("bot"),
    allowedDevices: [],
    brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
  };
  const codexSame: Bot = {
    ...specialist,
    id: newId("bot"),
    projectRole: "reviewer",
    allowedDevices: [],
    brain: { kind: "harness", runtimeId: "codex", accountId: "second" },
  };
  const codexMini: Bot = {
    ...specialist,
    id: newId("bot"),
    projectRole: "reviewer",
    allowedDevices: [],
    brain: {
      kind: "harness",
      runtimeId: "codex",
      accountId: "default",
      model: "gpt-5-mini",
    },
  };
  const claudeBot: Bot = {
    ...specialist,
    id: newId("bot"),
    projectRole: "reviewer",
    allowedDevices: [],
    brain: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
  };
  const resolveHarnessBot = (bot: Bot) =>
    bot.brain?.kind === "harness"
      ? {
          llm: new mockLlm.MockLlm([]),
          model: bot.brain.model ?? bot.brain.runtimeId,
        }
      : null;

  // Bot Board allows allowedDevices: [] harness workers when resolveHarnessBot is provided
  const matched = matchBot({
    ...base,
    project: {
      ...base.project,
      workspace: { kind: "board" },
      botTeam: { workerBotIds: [codexDefault.id], autoMatch: true },
    },
    bots: [codexDefault],
    resolveHarnessBot,
  });
  expect(matched.kind).toBe("matched");
  if (matched.kind === "matched") {
    expect(matched.bot.id).toBe(codexDefault.id);
    expect(matched.ref).toBeNull();
  }

  const authorIdentity = {
    kind: "harness" as const,
    runtimeId: "codex",
    model: "",
  };
  // Same runtimeId + same (default) model across accounts cannot review each other
  expect(
    pickReviewerBot(
      {
        ...base,
        project: { ...base.project, workspace: { kind: "board" } },
        bots: [codexDefault, codexSame],
        resolveHarnessBot,
      },
      authorIdentity,
    ).kind,
  ).toBe("owner_review");

  // Same runtimeId with a different model CAN review
  const diffModel = pickReviewerBot(
    {
      ...base,
      project: { ...base.project, workspace: { kind: "board" } },
      bots: [codexDefault, codexMini],
      resolveHarnessBot,
    },
    authorIdentity,
  );
  expect(diffModel).toMatchObject({
    kind: "matched",
    bot: { id: codexMini.id },
  });

  // Different runtimeId CAN review
  const diffRuntime = pickReviewerBot(
    {
      ...base,
      project: { ...base.project, workspace: { kind: "board" } },
      bots: [codexDefault, claudeBot],
      resolveHarnessBot,
    },
    authorIdentity,
  );
  expect(diffRuntime).toMatchObject({
    kind: "matched",
    bot: { id: claudeBot.id },
  });

  // Harness author + API reviewer CAN review each other
  const apiReviewer = pickReviewerBot(
    {
      ...base,
      project: { ...base.project, workspace: { kind: "board" } },
      bots: [codexDefault, specialist],
      resolveHarnessBot,
    },
    authorIdentity,
  );
  expect(apiReviewer).toMatchObject({
    kind: "matched",
    bot: { id: specialist.id },
  });
});

test("preferredBotId waits on cooldown on attempt 0 while busy, and falls back after attempt > 0", () => {
  const preferredBusy = matchBot({
    ...base,
    card: {
      ...base.card,
      title: "Coder sound off",
      tags: [],
      attempts: 0,
      preferredBotId: specialist.id,
    },
    board: [
      {
        ...fixtures.card,
        id: newId("card"),
        column: "in_progress",
        assigneeBotId: specialist.id,
        runId: newId("run"),
      },
    ],
  });
  expect(preferredBusy).toMatchObject({
    kind: "cooldown",
    reason: "Preferred worker bot is busy on another card",
  });

  const retryFallback = matchBot({
    ...base,
    card: {
      ...base.card,
      title: "Coder sound off",
      tags: [],
      attempts: 1,
      preferredBotId: specialist.id,
    },
    board: [
      {
        ...fixtures.card,
        id: newId("card"),
        column: "in_progress",
        assigneeBotId: specialist.id,
        runId: newId("run"),
      },
    ],
  });
  expect(retryFallback).toMatchObject({
    kind: "matched",
    bot: { id: fixtures.boss.id },
  });
});
