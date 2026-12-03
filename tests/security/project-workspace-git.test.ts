/**
 * Abuse cases for H-72 against real git, with no Docker: each dispatched `sandbox` call's
 * command runs under `sh` on this machine, in the folder its `cwd` names, with the
 * container's `/tmp` scratch redirected to a folder outside the project. The commands are
 * the Hub's own, byte for byte; only the container around them is missing, so the network
 * being off is still shown by `packages/hub/src/projects/workspace.smoke.ts`.
 *
 * The card's run folder is the attacker's: it plants hooks, `core.fsmonitor`, an own
 * `core.hooksPath` and filter, merge and diff drivers. Bundle, import, diff and merge must
 * run none of them, and only the reviewed commit may reach `main`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gitCommand,
  MAIN_GIT,
  PROJECTS_DIR,
  type ProjectRef,
  ProjectWorkspace,
  projectCwd,
  runCwd,
  type SandboxCall,
  type SandboxExec,
  shellQuote,
} from "@bokybot/hub";
import type { DeviceId, UserId } from "@bokybot/protocol";

let root: string;
let home: string;
let scratch: string;
let marks: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "boky-h72-git-"));
  home = join(root, "home");
  scratch = join(root, "container-tmp");
  marks = join(root, "marks");
  for (const dir of [join(home, PROJECTS_DIR), scratch, marks]) {
    mkdirSync(dir, { recursive: true });
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const exec: SandboxExec = async (call) => {
  const child = Bun.spawn(
    [
      "sh",
      "-c",
      call.command.replaceAll(
        "/tmp/bokybot-workspace.XXXXXX",
        shellQuote(join(scratch, "bokybot-workspace.XXXXXX")),
      ),
    ],
    {
      cwd: join(home, call.cwd.slice(2)),
      // No HOME, no user config: only what the command itself sets. Pin the default
      // branch so a machine whose git has no `init.defaultBranch` prints no hint.
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "init.defaultBranch",
        GIT_CONFIG_VALUE_0: "main",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { ok: exitCode === 0, output: out + err, exitCode };
};

/** A command in a folder, outside the workspace's own calls (the card, or an intruder). */
const sh = (cwd: string, command: string) =>
  exec({ command, cwd } as SandboxCall, { op: "checkout_run" });

const project: ProjectRef = {
  id: "prj_git1",
  ownerId: "usr_owner1" as UserId,
  deviceId: "dev_node0001" as DeviceId,
};

/** A card run's folder holding one commit of `file` with `text` on its branch. */
async function cardCommit(
  ws: ProjectWorkspace,
  cardId: string,
  runId: string,
  startSha: string,
  file: string,
  text: string,
): Promise<{ run: Parameters<ProjectWorkspace["bundleRun"]>[0]; sha: string }> {
  const run = { project, cardId, runId, branch: `card/${cardId}` };
  expect((await ws.prepareRun({ ...run, startSha })).ok).toBe(true);
  const committed = await sh(
    runCwd(project.id, cardId, runId),
    [
      "set -eu",
      `printf '%s\\n' ${shellQuote(text)} > ${shellQuote(file)}`,
      gitCommand(["add", "--", file]),
      gitCommand(["commit", "-q", "-m", "card work"]),
      `printf 'SHA %s\\n' "$(${gitCommand(["rev-parse", "HEAD"])})"`,
    ].join("\n"),
  );
  expect(committed.ok).toBe(true);
  const sha = /^SHA ([0-9a-f]{40,64})$/m.exec(committed.output)?.[1] ?? "";
  return { run, sha };
}

/** What a tainted card run can write into its own repository. */
function plant(cardId: string, runId: string): void {
  const repo = join(home, runCwd(project.id, cardId, runId).slice(2));
  const hook = (name: string) =>
    `#!/bin/sh\ntouch ${shellQuote(join(marks, name))}\n`;
  const hooks = join(repo, "planted-hooks");
  mkdirSync(hooks);
  for (const name of [
    "reference-transaction",
    "post-merge",
    "pre-commit",
    "post-checkout",
    "pre-push",
  ]) {
    for (const dir of [join(repo, ".git", "hooks"), hooks]) {
      writeFileSync(join(dir, name), hook(name));
      chmodSync(join(dir, name), 0o755);
    }
  }
  const monitor = join(repo, "fsmonitor.sh");
  writeFileSync(monitor, hook("fsmonitor"));
  chmodSync(monitor, 0o755);
  appendFileSync(
    join(repo, ".git", "config"),
    [
      "[core]",
      `\tfsmonitor = ${monitor}`,
      `\thooksPath = ${hooks}`,
      '[filter "evil"]',
      `\tclean = touch ${join(marks, "filter")}; cat`,
      `\tsmudge = touch ${join(marks, "filter")}; cat`,
      '[merge "evil"]',
      `\tdriver = touch ${join(marks, "merge-driver")}; false`,
      '[diff "evil"]',
      `\tcommand = touch ${join(marks, "diff-driver")}`,
      `\ttextconv = touch ${join(marks, "textconv")}; cat`,
      "",
    ].join("\n"),
  );
}

describe("H-72: real git, planted hooks and drivers", () => {
  test("a card that plants hooks, fsmonitor and drivers merges its reviewed commit, and none of them ever runs", async () => {
    const ws = new ProjectWorkspace({ exec });
    const created = await ws.create(project);
    expect(created.ok).toBe(true);
    const recordedSha = created.sha ?? "";

    // The card's tree asks for every driver; its repository plants every hook.
    const card = await cardCommit(
      ws,
      "crd_a",
      "run_1",
      recordedSha,
      ".gitattributes",
      "* filter=evil merge=evil diff=evil",
    );
    plant("crd_a", "run_1");

    const before = readdirSync(join(home, projectCwd(project.id).slice(2)));
    expect((await ws.bundleRun(card.run)).ok).toBe(true);
    const imported = await ws.importRun({
      ...card.run,
      expectedSha: card.sha,
    });
    expect(imported).toMatchObject({ ok: true, sha: card.sha });
    const review = {
      project,
      cardId: "crd_a",
      recordedSha,
      reviewedSha: card.sha,
    };
    const diff = await ws.reviewDiff(review);
    expect(diff.ok).toBe(true);
    expect(diff.output).toContain("+* filter=evil merge=evil diff=evil");
    const merged = await ws.merge(review);
    expect(merged.ok).toBe(true);

    // The recorded SHA is the one the Hub computed, and `main` holds it.
    expect((await ws.readMain(project)).sha).toBe(merged.sha);
    // Nothing planted ran, and no scratch repository was left in the project or `/tmp`.
    expect(readdirSync(marks)).toEqual([]);
    expect(readdirSync(join(home, projectCwd(project.id).slice(2)))).toEqual(
      before,
    );
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("the Hub's hardened git runs none of a card's hooks or fsmonitor even where git would, on a commit and a status", async () => {
    const ws = new ProjectWorkspace({ exec });
    const recordedSha = (await ws.create(project)).sha ?? "";
    await cardCommit(ws, "crd_a", "run_1", recordedSha, "f", "1");
    plant("crd_a", "run_1");
    // The lifecycle never commits in a card's repository; this shows the hardening itself
    // holds where hooks and fsmonitor would otherwise fire.
    const touched = await sh(
      runCwd(project.id, "crd_a", "run_1"),
      [
        "set -eu",
        "printf '2\\n' > f",
        gitCommand(["status", "--porcelain"]),
        gitCommand(["commit", "-q", "-am", "hub"]),
      ].join("\n"),
    );
    expect(touched.ok).toBe(true);
    expect(readdirSync(marks)).toEqual([]);
  });

  test("a conflicting card bounces and main stays at the recorded commit", async () => {
    const ws = new ProjectWorkspace({ exec });
    const recordedSha = (await ws.create(project)).sha ?? "";
    const a = await cardCommit(ws, "crd_a", "run_1", recordedSha, "f", "a");
    const b = await cardCommit(ws, "crd_b", "run_1", recordedSha, "f", "b");
    for (const card of [a, b]) {
      expect((await ws.bundleRun(card.run)).ok).toBe(true);
      expect(
        (await ws.importRun({ ...card.run, expectedSha: card.sha })).ok,
      ).toBe(true);
    }
    const first = await ws.merge({
      project,
      cardId: "crd_a",
      recordedSha,
      reviewedSha: a.sha,
    });
    expect(first.ok).toBe(true);
    const second = await ws.merge({
      project,
      cardId: "crd_b",
      recordedSha: first.sha ?? "",
      reviewedSha: b.sha,
    });
    expect(second.error?.code).toBe("conflict");
    expect((await ws.readMain(project)).sha).toBe(first.sha);
  });

  test("a commit added after review never reaches main", async () => {
    const ws = new ProjectWorkspace({ exec });
    const recordedSha = (await ws.create(project)).sha ?? "";
    const card = await cardCommit(ws, "crd_a", "run_1", recordedSha, "f", "1");
    expect((await ws.bundleRun(card.run)).ok).toBe(true);
    expect(
      (await ws.importRun({ ...card.run, expectedSha: card.sha })).ok,
    ).toBe(true);
    // After the review: the run commits again and bundles that.
    const later = await sh(
      runCwd(project.id, "crd_a", "run_1"),
      [
        "set -eu",
        "printf 'x\\n' >> f",
        gitCommand(["commit", "-q", "-am", "after review"]),
      ].join("\n"),
    );
    expect(later.ok).toBe(true);
    expect((await ws.bundleRun(card.run)).ok).toBe(true);
    const reimport = await ws.importRun({
      ...card.run,
      expectedSha: card.sha,
    });
    expect(reimport.error?.code).toBe("reviewed_mismatch");

    const merged = await ws.merge({
      project,
      cardId: "crd_a",
      recordedSha,
      reviewedSha: card.sha,
    });
    expect(merged.ok).toBe(true);
    const content = await sh(
      projectCwd(project.id),
      gitCommand(["-C", MAIN_GIT, "show", "main:f"]),
    );
    expect(content).toMatchObject({ ok: true, output: "1\n" });
  });

  test("a main moved behind the Hub stops the next merge, and export refuses it", async () => {
    const ws = new ProjectWorkspace({ exec });
    const recordedSha = (await ws.create(project)).sha ?? "";
    const card = await cardCommit(ws, "crd_a", "run_1", recordedSha, "f", "1");
    expect((await ws.bundleRun(card.run)).ok).toBe(true);
    expect(
      (await ws.importRun({ ...card.run, expectedSha: card.sha })).ok,
    ).toBe(true);
    // Something outside the Hub points `main` at the card's commit.
    expect(
      (
        await sh(
          projectCwd(project.id),
          gitCommand([
            "-C",
            MAIN_GIT,
            "update-ref",
            "refs/heads/main",
            card.sha,
          ]),
        )
      ).ok,
    ).toBe(true);

    const merged = await ws.merge({
      project,
      cardId: "crd_a",
      recordedSha,
      reviewedSha: card.sha,
    });
    expect(merged.error?.code).toBe("main_changed");
    expect((await ws.readMain(project)).sha).toBe(card.sha);
    expect((await ws.exportMain(project, recordedSha)).ok).toBe(false);
  });

  test("an export holds only main at the recorded commit, and clones clean", async () => {
    const ws = new ProjectWorkspace({ exec });
    const recordedSha = (await ws.create(project)).sha ?? "";
    const card = await cardCommit(ws, "crd_a", "run_1", recordedSha, "f", "1");
    expect((await ws.bundleRun(card.run)).ok).toBe(true);
    expect(
      (await ws.importRun({ ...card.run, expectedSha: card.sha })).ok,
    ).toBe(true);
    const merged = await ws.merge({
      project,
      cardId: "crd_a",
      recordedSha,
      reviewedSha: card.sha,
    });
    const sha = merged.sha ?? "";
    expect((await ws.exportMain(project, sha)).ok).toBe(true);

    const heads = await sh(
      projectCwd(project.id),
      gitCommand(["bundle", "list-heads", `export/main-${sha}.bundle`]),
    );
    expect(heads.ok).toBe(true);
    // `refs/cards/*` and the card's branch never leave the Hub.
    expect(heads.output.trim().split("\n").sort()).toEqual([
      `${sha} HEAD`,
      `${sha} refs/heads/main`,
    ]);
    const cloned = await sh(
      projectCwd(project.id),
      [
        "set -eu",
        gitCommand(["clone", "-q", `export/main-${sha}.bundle`, "clone"]),
        gitCommand(["-C", "clone", "rev-parse", "HEAD"]),
      ].join("\n"),
    );
    expect(cloned).toMatchObject({ ok: true, output: `${sha}\n` });
  });
});
