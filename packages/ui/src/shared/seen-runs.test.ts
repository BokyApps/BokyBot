import { expect, test } from "bun:test";
import { readSeenRuns, writeSeenRuns } from "./seen-runs.ts";

const memory = () => {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
};

test("OB-U3: the seen record outlives a reload, so a chat never opened keeps its done badge (Sol)", () => {
  const storage = memory();
  // First visit at the injected time 1000: that is where "seen" starts.
  const first = readSeenRuns(1000, storage);
  expect(first).toEqual({ since: 1000, left: {} });
  writeSeenRuns({ since: first.since, left: { cnv_a: "run_a" } }, storage);
  // A reload later: the start and what was seen are kept, not reset to the reload's time.
  expect(readSeenRuns(5000, storage)).toEqual({
    since: 1000,
    left: { cnv_a: "run_a" },
  });
});

test("a broken or foreign record starts again instead of failing", () => {
  const storage = memory();
  storage.setItem("bokybot.seenRuns.v1", "{not json");
  expect(readSeenRuns(7, storage)).toEqual({ since: 7, left: {} });
  storage.setItem(
    "bokybot.seenRuns.v1",
    JSON.stringify({ since: 3, left: { a: "r", b: 5 } }),
  );
  expect(readSeenRuns(9, storage)).toEqual({ since: 3, left: { a: "r" } });
});
