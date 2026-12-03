/**
 * H-72: the project workspace's calls. Every operation is one or two `sandbox` calls the
 * Hub builds; these tests drive a fake exec and assert the exact calls and how their
 * outcomes are read. That the commands do what they say in real git, in the pinned image,
 * through the node's real sandbox, is `workspace.smoke.ts` (run by hand: needs Docker).
 */
import { describe, expect, test } from "bun:test";
import type { DeviceId, UserId } from "@bokybot/protocol";
import {
  CONFLICT_EXIT,
  cardSandboxCall,
  GIT_SAFE_CONFIG,
  GIT_SAFE_ENV,
  isPinnedProjectImage,
  PROJECT_IMAGE,
  ProjectWorkspace,
  projectCwd,
  projectRelDir,
  projectsCwd,
  RUN_BUNDLE,
  runCwd,
  type SandboxCall,
  type SandboxResult,
  type WorkspaceOp,
} from "./workspace.ts";

const project = {
  id: "prj_abc123",
  ownerId: "usr_owner1" as UserId,
  deviceId: "dev_node0001" as DeviceId,
};
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_M = "c".repeat(40);
const SHA_X = "d".repeat(40);

interface Sent {
  call: SandboxCall;
  op: WorkspaceOp;
}

/** A fake exec: records each call and answers from `answer` (default: ok, no output). */
function fake(answer: (sent: Sent) => SandboxResult = () => ok()) {
  const sent: Sent[] = [];
  const ws = new ProjectWorkspace({
    exec: async (call, meta) => {
      const s = { call, op: meta.op };
      sent.push(s);
      return answer(s);
    },
  });
  return { ws, sent };
}
const ok = (output = ""): SandboxResult => ({ ok: true, output, exitCode: 0 });
const exited = (exitCode: number, output = ""): SandboxResult => ({
  ok: false,
  output,
  exitCode,
  error: { code: "exit_nonzero", message: `exited with ${exitCode}` },
});
const sha = (s: string) => ok(`noise 0123456789abcdef\nSHA ${s}\n`);

const run = { project, cardId: "crd_1", runId: "run_1", branch: "card/crd_1" };

describe("layout", () => {
  test("a project folder is named from the id, under bokybot-projects", () => {
    expect(projectRelDir("prj_abc123")).toBe("bokybot-projects/prj_abc123");
    expect(projectCwd("prj_abc123")).toBe("~/bokybot-projects/prj_abc123");
    expect(runCwd("prj_abc123", "crd_1", "run_1")).toBe(
      "~/bokybot-projects/prj_abc123/cards/crd_1/run_1",
    );
  });

  test("an id that could climb out of the projects folder is refused", () => {
    for (const bad of ["..", "../x", "a/b", "~", ".git", "", "a b", "-rf"]) {
      expect(() => projectRelDir(bad)).toThrow("project id");
      expect(() => runCwd("prj_1", bad, "run_1")).toThrow("card id");
      expect(() => runCwd("prj_1", "crd_1", bad)).toThrow("run id");
    }
  });
});

describe("the pinned image and call shape", () => {
  test("the project image is pinned by digest, and nothing else is accepted", () => {
    expect(isPinnedProjectImage(PROJECT_IMAGE)).toBe(true);
    for (const bad of [
      "buildpack-deps:bookworm-scm",
      "alpine",
      "evil@sha256:short",
      `x:tag@sha256:${"0".repeat(64)}`,
    ]) {
      expect(isPinnedProjectImage(bad)).toBe(false);
      expect(
        () => new ProjectWorkspace({ exec: async () => ok(), image: bad }),
      ).toThrow("project image");
    }
  });

  test("a card run's call mounts only its run folder, pinned, network off, never pulling", () => {
    const call = cardSandboxCall({
      projectId: "prj_1",
      cardId: "crd_1",
      runId: "run_1",
      command: "make test",
    });
    expect(call).toEqual({
      command: "make test",
      cwd: "~/bokybot-projects/prj_1/cards/crd_1/run_1",
      image: PROJECT_IMAGE,
      network: false,
      pull: "never",
      strictCwd: true,
    });
  });
});

describe("project.create", () => {
  test("is the only call that pulls; it mounts ~/bokybot-projects, never ~ (SEC-32)", async () => {
    const { ws, sent } = fake(() => sha(SHA_A));
    const r = await ws.create(project);
    expect(r).toMatchObject({ ok: true, sha: SHA_A });
    expect(sent).toHaveLength(1);
    const [only] = sent;
    expect(only?.op).toBe("create");
    expect(only?.call).toMatchObject({
      cwd: projectsCwd(),
      pull: "missing",
      network: false,
      strictCwd: true,
      image: PROJECT_IMAGE,
    });
    expect(only?.call.command).toContain("git --version");
    // A fresh folder: no -p, so an existing one makes the call fail.
    expect(only?.call.command).toContain("mkdir -- 'prj_abc123'\n");
  });

  test("a device without ~/bokybot-projects is refused with the reason", async () => {
    const { ws } = fake(() => ({
      ok: false,
      output: "",
      error: { code: "not_found", message: "cwd: no such directory" },
    }));
    expect((await ws.create(project)).error?.code).toBe("no_projects_dir");
  });

  test("a failed pull or git --version refuses the project", async () => {
    const { ws } = fake(() => exited(125, "pull access denied"));
    const r = await ws.create(project);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("create_failed");
  });

  test("the node's own refusal is the reason given (protected path, no docker)", async () => {
    const { ws } = fake(() => ({
      ok: false,
      output: "",
      error: { code: "docker_unavailable", message: "docker: not installed" },
    }));
    expect((await ws.create(project)).error?.code).toBe("docker_unavailable");
  });

  test("an output with no tagged SHA is not a created project", async () => {
    const { ws } = fake(() => ok(`${SHA_A}\n`));
    expect((await ws.create(project)).error?.code).toBe("no_main");
  });
});

describe("a card run's folder", () => {
  test("is made fresh by a Hub call, then checked out in the run's own sandbox", async () => {
    const { ws, sent } = fake((s) =>
      s.op === "checkout_run" ? sha(SHA_A) : ok(),
    );
    const r = await ws.prepareRun({ ...run, startSha: SHA_A });
    expect(r).toMatchObject({ ok: true, sha: SHA_A });
    expect(sent.map((s) => [s.op, s.call.cwd])).toEqual([
      ["prepare_run", projectCwd(project.id)],
      ["checkout_run", runCwd(project.id, "crd_1", "run_1")],
    ]);
    const [make, checkout] = sent.map((s) => s.call.command);
    // A new path every run: the run's own folder is made without -p.
    expect(make).toContain("mkdir -- 'cards/crd_1/run_1'\n");
    // Fetched by SHA from main.git, three levels up, into the repository it just made.
    expect(make).toContain(
      `'fetch' '-q' '--no-tags' '../../../main.git' '${SHA_A}'`,
    );
    expect(make).not.toContain("checkout");
    expect(checkout).toContain(
      `'checkout' '-q' '-b' 'card/crd_1' '--no-track' '${SHA_A}'`,
    );
    expect(checkout).not.toContain("tag");
  });

  test("after a conflict, the run also gets main's commit as tag base", async () => {
    const { ws, sent } = fake(() => sha(SHA_A));
    await ws.prepareRun({ ...run, startSha: SHA_A, baseSha: SHA_B });
    expect(sent[0]?.call.command).toContain(`'../../../main.git' '${SHA_B}'`);
    expect(sent[1]?.call.command).toContain(`'tag' 'base' '${SHA_B}'`);
  });

  test("a failed folder step never checks anything out", async () => {
    const { ws, sent } = fake(() => exited(1));
    const r = await ws.prepareRun({ ...run, startSha: SHA_A });
    expect(r.error?.code).toBe("prepare_failed");
    expect(sent).toHaveLength(1);
  });
});

describe("bundle and import", () => {
  test("the bundle is made in the run's own sandbox, at its root", async () => {
    const { ws, sent } = fake();
    await ws.bundleRun(run);
    expect(sent[0]?.op).toBe("bundle_run");
    expect(sent[0]?.call.cwd).toBe(runCwd(project.id, "crd_1", "run_1"));
    expect(sent[0]?.call.command).toContain(
      `'bundle' 'create' '${RUN_BUNDLE}' 'refs/heads/card/crd_1'`,
    );
  });

  test("the import copies the bundle file out (no link) and reads only the copy", async () => {
    const { ws, sent } = fake(() => sha(SHA_A));
    const r = await ws.importRun(run);
    expect(r).toMatchObject({ ok: true, sha: SHA_A });
    const cmd = sent[0]?.call.command ?? "";
    expect(sent[0]?.call.cwd).toBe(projectCwd(project.id));
    expect(cmd).toContain(`src='cards/crd_1/run_1/${RUN_BUNDLE}'`);
    expect(cmd).toContain('if [ ! -f "$src" ] || [ -L "$src" ]; then exit');
    expect(cmd).toContain(`cat -- "$src" > "$copy"`);
    // No git command names the run folder (only refs/cards/<id> does): no git runs in the card's repo.
    for (const line of cmd.split("\n").filter((l) => l.includes(" git "))) {
      expect(line).not.toContain("'cards/");
    }
  });

  test("a run that left no regular bundle file is refused with its own code", async () => {
    const { ws } = fake(() => exited(4));
    expect((await ws.importRun(run)).error?.code).toBe("no_bundle");
  });

  test("a bundle whose tip is not the reviewed commit is refused and the ref is not moved", async () => {
    const { ws, sent } = fake(() => sha(SHA_B));
    const r = await ws.importRun({ ...run, expectedSha: SHA_A });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("reviewed_mismatch");
    // The ref H-75 reads only moves inside the equality guard.
    expect(sent[0]?.call.command).toContain(
      `if [ "$tip" = '${SHA_A}' ]; then ${GIT_SAFE_ENV} git`,
    );
  });
});

describe("the worker's commit, checked by the Hub's own git", () => {
  test("the check runs on the project folder, on the card's own ref", async () => {
    const { ws, sent } = fake();
    expect(await ws.hasCommit({ project, cardId: "crd_1", sha: SHA_A })).toBe(
      true,
    );
    expect(sent[0]?.op).toBe("has_commit");
    expect(sent[0]?.call.cwd).toBe(projectCwd(project.id));
    expect(sent[0]?.call.command).toContain(
      `'merge-base' '--is-ancestor' '${SHA_A}' 'refs/cards/crd_1'`,
    );
  });

  test("a commit the Hub cannot find is a false, never a throw", async () => {
    const { ws } = fake(() => exited(1));
    expect(await ws.hasCommit({ project, cardId: "crd_1", sha: SHA_A })).toBe(
      false,
    );
  });

  test("a sha that is not a commit id is refused before anything is dispatched", async () => {
    const { ws, sent } = fake();
    expect(() =>
      ws.hasCommit({ project, cardId: "crd_1", sha: "not-a-sha" }),
    ).toThrow();
    expect(sent).toHaveLength(0);
  });
});

describe("merge", () => {
  const mergeArgs = {
    project,
    cardId: "crd_1",
    recordedSha: SHA_A,
    reviewedSha: SHA_B,
  };

  test("is computed in a bare scratch in /tmp with merge-tree, then written by CAS", async () => {
    const { ws, sent } = fake((s) =>
      s.op === "merge" ? sha(SHA_M) : sha(SHA_M),
    );
    const r = await ws.merge(mergeArgs);
    expect(r).toMatchObject({ ok: true, sha: SHA_M });
    expect(sent.map((s) => s.op)).toEqual(["merge", "write_main"]);
    const [merge, write] = sent.map((s) => s.call.command);
    expect(merge).toContain(`'init' '--bare' '-q' '--' "$scratch"`);
    expect(merge).toContain(
      `'merge-tree' '--write-tree' '--no-messages' '${SHA_A}' '${SHA_B}'`,
    );
    // No working tree, so nothing of the card's tree is checked out.
    expect(merge).not.toContain("checkout");
    // The CAS writes the SHA the merge call computed, from the recorded one.
    expect(write).toContain(
      `'update-ref' 'refs/heads/main' '${SHA_M}' '${SHA_A}'`,
    );
  });

  test("a conflict bounces the card and writes nothing", async () => {
    const { ws, sent } = fake(() => exited(CONFLICT_EXIT));
    const r = await ws.merge(mergeArgs);
    expect(r.error?.code).toBe("conflict");
    expect(sent).toHaveLength(1);
  });

  test("any other merge failure is not a conflict", async () => {
    const { ws } = fake(() => exited(128));
    expect((await ws.merge(mergeArgs)).error?.code).toBe("merge_failed");
  });

  test("a main that isn't the computed commit after the write stops every merge", async () => {
    // Injected: the CAS call succeeds but main reads back as something else.
    const { ws } = fake((s) => (s.op === "merge" ? sha(SHA_M) : sha(SHA_X)));
    const r = await ws.merge(mergeArgs);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("main_changed");
  });

  test("a failed compare-and-swap stops every merge too", async () => {
    const { ws } = fake((s) => (s.op === "merge" ? sha(SHA_M) : exited(1)));
    expect((await ws.merge(mergeArgs)).error?.code).toBe("main_changed");
  });
});

describe("the reviewer's diff", () => {
  const diffArgs = {
    project,
    cardId: "crd_1",
    recordedSha: SHA_A,
    reviewedSha: SHA_B,
  };

  test("is computed in a bare scratch in /tmp, with no working tree and no driver", async () => {
    const { ws, sent } = fake(() => ok("+app.get('/healthz', () => 'ok')"));
    const r = await ws.reviewDiff(diffArgs);
    expect(r.ok).toBe(true);
    expect(r.output).toContain("+app.get");
    const cmd = sent[0]?.call.command ?? "";
    expect(sent[0]?.op).toBe("review_diff");
    expect(sent[0]?.call.cwd).toBe(projectCwd(project.id));
    expect(cmd).toContain(`'init' '--bare' '-q' '--' "$scratch"`);
    // Only the two SHAs are fetched, from main.git.
    expect(cmd).toContain(`'fetch' '-q' '--no-tags' "$main" '${SHA_A}'`);
    expect(cmd).toContain(`'fetch' '-q' '--no-tags' "$main" '${SHA_B}'`);
    // The card's own attributes may not name a driver that would run.
    expect(cmd).toContain("'--no-ext-diff'");
    expect(cmd).toContain("'--no-textconv'");
    // No working tree, so nothing of the card's tree is checked out.
    expect(cmd).not.toContain("checkout");
  });

  test("a diff too large to show whole is refused, never cut", async () => {
    const { ws } = fake(() => exited(5));
    const r = await ws.reviewDiff(diffArgs);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("diff_too_large");
  });

  test("a diff that could not be read is not a review", async () => {
    const { ws } = fake(() => exited(128));
    expect((await ws.reviewDiff(diffArgs)).error?.code).toBe("diff_failed");
  });

  test("a bad SHA or card id reaches no call", async () => {
    const { ws, sent } = fake();
    expect(() => ws.reviewDiff({ ...diffArgs, reviewedSha: "HEAD" })).toThrow(
      "reviewed sha",
    );
    expect(() => ws.reviewDiff({ ...diffArgs, cardId: "../x" })).toThrow(
      "card id",
    );
    expect(sent).toHaveLength(0);
  });
});

describe("export", () => {
  test("bundles only refs/heads/main (and HEAD), refusing a main that moved", async () => {
    const { ws, sent } = fake(() => sha(SHA_A));
    await ws.exportMain(project, SHA_A);
    const cmd = sent[0]?.call.command ?? "";
    expect(cmd).toContain(`[ "$sha" = '${SHA_A}' ]`);
    expect(cmd).toContain(
      `'bundle' 'create' '-q' '../export/main-${SHA_A}.bundle' 'refs/heads/main' 'HEAD'`,
    );
  });
});

describe("refused before anything is dispatched", () => {
  test("a bad SHA, branch or id reaches no call", async () => {
    const { ws, sent } = fake();
    const attempts = [
      () => ws.prepareRun({ ...run, startSha: "--upload-pack=x" }),
      () => ws.prepareRun({ ...run, startSha: SHA_A, baseSha: "HEAD" }),
      () => ws.prepareRun({ ...run, branch: "-b", startSha: SHA_A }),
      () => ws.bundleRun({ ...run, branch: "a/../b" }),
      () => ws.importRun({ ...run, cardId: "../x" }),
      () => ws.importRun({ ...run, expectedSha: SHA_A.slice(0, 7) }),
      () =>
        ws.merge({
          project,
          cardId: "crd_1",
          recordedSha: SHA_A,
          reviewedSha: "x",
        }),
      () => ws.exportMain(project, "main"),
      () => ws.create({ ...project, id: "~" }),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toThrow();
    }
    expect(sent).toHaveLength(0);
  });
});

describe("every Hub git invocation is hardened", () => {
  test("no git runs without the safe env and config, in any operation", async () => {
    const { ws, sent } = fake(() => sha(SHA_A));
    await ws.create(project);
    await ws.prepareRun({ ...run, startSha: SHA_A, baseSha: SHA_B });
    await ws.bundleRun(run);
    await ws.importRun({ ...run, expectedSha: SHA_A });
    await ws.merge({
      project,
      cardId: "crd_1",
      recordedSha: SHA_B,
      reviewedSha: SHA_A,
    });
    await ws.readMain(project);
    await ws.exportMain(project, SHA_A);
    const safe = `${GIT_SAFE_ENV} git ${GIT_SAFE_CONFIG.join(" ")} `;
    const hardened = sent.reduce(
      (n, s) => n + s.call.command.split(safe).length - 1,
      0,
    );
    expect(hardened).toBeGreaterThan(20);
    for (const s of sent) {
      // With every hardened prefix removed, the only `git` left is `git --version`.
      const bare = s.call.command
        .replaceAll(safe, "")
        .replaceAll("git --version", "");
      expect(bare).not.toMatch(/\bgit /);
    }
    for (const s of sent) {
      expect(s.call.network).toBe(false);
      expect(s.call.strictCwd).toBe(true);
      expect(s.call.image).toBe(PROJECT_IMAGE);
      expect(s.call.pull).toBe(s.op === "create" ? "missing" : "never");
    }
  });
});
