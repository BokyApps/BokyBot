/**
 * A waiting skill draft, shared by the skills panel's test (`src/skills-panel.test.tsx`), the
 * XSS corpus (`src/xss-corpus.test.tsx`) and the proof harness (`testing/proof.tsx`), so the
 * three agree on the shape and none rebuilds it.
 *
 * There is no `SkillProposal` fixture in `@bokybot/protocol/testing` yet (that package covers
 * the store's objects), so this is the single place the shape is built until the Protocol lane
 * adds one. Lives in `testing/`, so the app's build never ships it.
 */
import type { SkillProposal } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";

export const skillProposal = (
  over: Partial<SkillProposal> = {},
): SkillProposal => ({
  id: "skp_0123456789ab" as SkillProposal["id"],
  userId: f.owner.id,
  botId: f.boss.id,
  runId: f.run.id,
  kind: "new",
  name: "disk-check",
  description: "Check disk use on a device",
  content:
    "---\nname: disk-check\ndescription: Check disk use\n---\n1. Run `df -h` on the device.\n2. Report anything over 90%.\n",
  hash: "a".repeat(64),
  tainted: false,
  taintSources: [],
  createdAt: 1_791_000_000_000,
  ...over,
});
