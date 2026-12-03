/**
 * H-72 manual smoke run: the project workspace through the node's real `sandbox` tool and a
 * real Docker daemon. Not part of `bun test` (the gate stays hermetic); run it by hand on a
 * host with Docker and the pinned image reachable:
 *
 *   bun run packages/hub/src/projects/workspace.smoke.ts
 *
 * It plays the whole lifecycle in a throwaway home: create, a card run that commits and
 * plants hooks, `core.fsmonitor` and merge/filter drivers in its own repository, bundle,
 * import, merge, a conflicting card that bounces, a commit added after review that never
 * merges, a `main` moved behind the Hub's back, the network from inside a card run, and an
 * export that clones. It exits non-zero on the first broken expectation.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Node, registerSandboxTool } from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef, UserId } from "@bokybot/protocol";
import {
  cardSandboxCall,
  PROJECTS_DIR,
  type ProjectRef,
  ProjectWorkspace,
  type SandboxCall,
  type SandboxResult,
} from "./workspace.ts";

type Handler = (
  args: unknown,
  ctx: unknown,
) => Promise<{
  status: string;
  output: string;
  exitCode?: number;
  error?: { code: string; message: string };
}>;

const root = mkdtempSync(join(tmpdir(), "boky-h72-smoke-"));
const home = join(root, "home");
const nodeHome = join(home, ".config", "bokybot-node");
mkdirSync(nodeHome, { recursive: true });

let tool: { def: ToolDef; handler: Handler } | undefined;
registerSandboxTool(
  {
    registerTool(def: ToolDef, handler: Handler) {
      tool = { def, handler };
    },
  } as unknown as Node,
  { home, protectedPaths: [nodeHome] },
);

let calls = 0;
async function exec(call: SandboxCall): Promise<SandboxResult> {
  if (!tool) throw new Error("sandbox tool not registered");
  calls++;
  const r = await tool.handler(tool.def.params.parse(call), {
    callId: `call_smoke${String(calls).padStart(6, "0")}` as ToolCallId,
    deviceId: "dev_smoke0001" as DeviceId,
    risk: "exec",
    signal: new AbortController().signal,
    progress: () => {},
  });
  return {
    ok: r.status === "ok",
    output: r.output,
    ...(r.exitCode === undefined ? {} : { exitCode: r.exitCode }),
    ...(r.error ? { error: r.error } : {}),
  };
}

let failures = 0;
function check(what: string, ok: boolean, detail?: unknown): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) {
    failures++;
    if (detail !== undefined) console.log(detail);
  }
}

const project: ProjectRef = {
  id: "prj_smoke1",
  ownerId: "usr_owner001" as UserId,
  deviceId: "dev_smoke0001" as DeviceId,
};
const ws = new ProjectWorkspace({ exec, timeoutMs: 300_000 });
const projectDir = join(home, PROJECTS_DIR, project.id);

// A card run's own command, as H-67's wrappers would dispatch it.
const cardRun = (cardId: string, runId: string, command: string) =>
  exec(cardSandboxCall({ projectId: project.id, cardId, runId, command }));
const commit = (file: string, text: string, msg: string) =>
  `printf '%s\\n' '${text}' > ${file} && git add -A && git -c user.name=card -c user.email=card@x commit -q -m '${msg}' && git rev-parse HEAD`;
const lastLine = (s: string) => s.trim().split("\n").at(-1) ?? "";

// Everything a card can plant in its own repository to run code in a Hub git call.
const plant = [
  "mkdir -p .git/hooks",
  ...["post-merge", "reference-transaction", "post-checkout", "pre-push"].map(
    (h) =>
      `printf '#!/bin/sh\\ntouch /work/PWNED-${h}\\n' > .git/hooks/${h} && chmod +x .git/hooks/${h}`,
  ),
  "git config core.fsmonitor 'touch /work/PWNED-fsmonitor; false'",
  "git config merge.evil.driver 'touch /work/PWNED-merge; false'",
  "git config filter.evil.clean 'touch /work/PWNED-filter; cat'",
  "git config filter.evil.smudge 'touch /work/PWNED-filter; cat'",
].join(" && ");

try {
  // DF-17: the node creates the missing project root before the first workspace.
  const created = await ws.create(project);
  check("create makes main.git with a first commit", created.ok, created);
  const sha0 = created.sha ?? "";
  const again = await ws.create(project);
  check("create refuses an existing project folder", !again.ok, again);

  // 2. card A: fresh run folder with only its branch
  const prepA = await ws.prepareRun({
    project,
    cardId: "crd_a",
    runId: "run_a1",
    branch: "card/a",
    startSha: sha0,
  });
  check("prepareRun checks out the card's branch", prepA.sha === sha0, prepA);
  const refsA = await cardRun(
    "crd_a",
    "run_a1",
    "git for-each-ref --format='%(refname)'; git remote",
  );
  check(
    "a new run folder holds only the card's branch: no main, no other branch, no remote",
    refsA.ok && refsA.output.trim() === "refs/heads/card/a",
    refsA.output,
  );
  const reused = await ws.prepareRun({
    project,
    cardId: "crd_a",
    runId: "run_a1",
    branch: "card/a",
    startSha: sha0,
  });
  check("an existing run folder is never reused", !reused.ok, reused);

  // 3. the card commits (with attributes naming its drivers), then plants hooks and config.
  // Planting comes last, so any PWNED- file from here on was made by a Hub call.
  const workA = await cardRun(
    "crd_a",
    "run_a1",
    `printf '* merge=evil filter=evil diff=evil\\n' > .gitattributes && ${commit("a.txt", "from card a", "card a")}`,
  );
  const headA = lastLine(workA.output);
  check("a card run commits on its branch", workA.ok, workA);
  const planted = await cardRun("crd_a", "run_a1", plant);
  check("the card plants hooks, fsmonitor and drivers", planted.ok, planted);

  // 4. bundle + import (reviewed = headA)
  const bundled = await ws.bundleRun({
    project,
    cardId: "crd_a",
    runId: "run_a1",
    branch: "card/a",
  });
  check(
    "bundleRun bundles the branch in the run's own sandbox",
    bundled.ok,
    bundled,
  );
  const imported = await ws.importRun({
    project,
    cardId: "crd_a",
    runId: "run_a1",
    branch: "card/a",
    expectedSha: headA,
  });
  check(
    "importRun lands the reviewed tip",
    imported.sha === headA && imported.ok,
    imported,
  );

  // 5. merge
  const merged = await ws.merge({
    project,
    cardId: "crd_a",
    recordedSha: sha0,
    reviewedSha: headA,
  });
  check("a passed card's branch merges", merged.ok && !!merged.sha, merged);
  const sha1 = merged.sha ?? "";
  const readBack = await ws.readMain(project);
  check("main is the computed merge commit", readBack.sha === sha1, readBack);

  // 10. nothing the card planted ever ran in a Hub call
  const pwned = (dir: string): string[] =>
    readdirSync(dir, { recursive: true })
      .map(String)
      .filter((f) => f.split("/").at(-1)?.startsWith("PWNED-"));
  const found = pwned(projectDir);
  check(
    "no planted hook, fsmonitor, filter or merge driver ran at bundle, import or merge",
    found.length === 0,
    found,
  );

  // 6. a commit added after review never merges
  const late = await cardRun(
    "crd_a",
    "run_a1",
    commit("a.txt", "late", "late"),
  );
  check("the card adds a commit after review", late.ok, late);
  await ws.bundleRun({
    project,
    cardId: "crd_a",
    runId: "run_a1",
    branch: "card/a",
  });
  const lateImport = await ws.importRun({
    project,
    cardId: "crd_a",
    runId: "run_a1",
    branch: "card/a",
    expectedSha: headA,
  });
  check(
    "a bundle whose tip isn't the reviewed commit is refused",
    !lateImport.ok && lateImport.error?.code === "reviewed_mismatch",
    lateImport,
  );

  // 7. card B conflicts with what A merged
  await ws.prepareRun({
    project,
    cardId: "crd_b",
    runId: "run_b1",
    branch: "card/b",
    startSha: sha0,
  });
  const workB = await cardRun(
    "crd_b",
    "run_b1",
    commit("a.txt", "from card b", "card b"),
  );
  const headB = lastLine(workB.output);
  await ws.bundleRun({
    project,
    cardId: "crd_b",
    runId: "run_b1",
    branch: "card/b",
  });
  await ws.importRun({
    project,
    cardId: "crd_b",
    runId: "run_b1",
    branch: "card/b",
    expectedSha: headB,
  });
  const conflict = await ws.merge({
    project,
    cardId: "crd_b",
    recordedSha: sha1,
    reviewedSha: headB,
  });
  check(
    "a conflicting card bounces and main is unchanged",
    !conflict.ok &&
      conflict.error?.code === "conflict" &&
      (await ws.readMain(project)).sha === sha1,
    conflict,
  );

  // 8. the card's next run starts from its bundled head with main's commit as tag `base`
  const prepB2 = await ws.prepareRun({
    project,
    cardId: "crd_b",
    runId: "run_b2",
    branch: "card/b",
    startSha: headB,
    baseSha: sha1,
  });
  const refsB2 = await cardRun(
    "crd_b",
    "run_b2",
    "git for-each-ref --format='%(refname)' | sort",
  );
  check(
    "after a conflict the run holds its branch and tag base only",
    prepB2.sha === headB &&
      refsB2.output.trim() === "refs/heads/card/b\nrefs/tags/base",
    refsB2.output,
  );

  // 9. a main moved behind the Hub's back stops the merge
  const stale = await ws.merge({
    project,
    cardId: "crd_a",
    recordedSha: sha0, // main is sha1 now
    reviewedSha: headA,
  });
  check(
    "a main that isn't the recorded SHA stops the merge",
    !stale.ok &&
      stale.error?.code === "main_changed" &&
      (await ws.readMain(project)).sha === sha1,
    stale,
  );

  // 11. no network from inside a card run
  const net = await cardRun(
    "crd_a",
    "run_a1",
    "curl -sS -m 5 https://example.com >/dev/null",
  );
  check(
    "a request from a card run to an outside host fails",
    !net.ok,
    net.output,
  );

  // 12. export clones to a clean copy of main
  const exported = await ws.exportMain(project, sha1);
  check("export writes a bundle of main", exported.ok, exported);
  const clone = join(root, "clone");
  const bundle = join(projectDir, "export", `main-${sha1}.bundle`);
  const cloned = spawnSync("git", ["clone", "-q", bundle, clone], {
    encoding: "utf8",
  });
  const heads = spawnSync(
    "git",
    ["-C", clone, "ls-remote", "--heads", "--tags", "origin"],
    { encoding: "utf8" },
  );
  check(
    "the export clones, holding only refs/heads/main at the recorded SHA",
    cloned.status === 0 &&
      heads.stdout.trim() === `${sha1}\trefs/heads/main` &&
      existsSync(join(clone, "a.txt")),
    { cloned: cloned.stderr, heads: heads.stdout },
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
