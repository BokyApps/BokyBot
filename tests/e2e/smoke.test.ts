import { expect, test } from "bun:test";
import { name as hub } from "@bokybot/hub";
import { startTestHub, TEST_TOKEN } from "@bokybot/hub/testing";
import { name as protocol } from "@bokybot/protocol";

test("workspace packages resolve", () => {
  expect(protocol).toBe("@bokybot/protocol");
  expect(hub).toBe("@bokybot/hub");
});

test("the Hub's test helpers resolve from the root workspace", () => {
  // `docs/protocol-open-questions.md` recorded that this could not work until the root listed
  // `@bokybot/hub` as a devDependency. It does now, so the integration lane can drive a real
  // Hub instead of hand-rolling one.
  expect(typeof startTestHub).toBe("function");
  expect(TEST_TOKEN).toMatch(/^test-/);
});
