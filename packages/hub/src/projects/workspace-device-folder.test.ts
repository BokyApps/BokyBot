import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceId, UserId } from "@bokybot/protocol";
import {
  gitCommand,
  PROJECTS_DIR,
  ProjectWorkspace,
  projectCwd,
  runCwd,
  type SandboxExec,
  shellQuote,
} from "./workspace.ts";

test("device-folder cards can be imported, reviewed and merged concurrently across projects", async () => {
  const home = mkdtempSync(join(tmpdir(), "boky workspace "));
  mkdirSync(join(home, PROJECTS_DIR));
  const exec: SandboxExec = async (call) => {
    const process = Bun.spawn(
      [
        "sh",
        "-c",
        call.command.replaceAll(
          "/tmp/bokybot-workspace.XXXXXX",
          shellQuote(join(home, "temporary.XXXXXX")),
        ),
      ],
      {
        cwd: join(home, call.cwd.slice(2)),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    return { ok: exitCode === 0, output: output + error, exitCode };
  };
  const ws = new ProjectWorkspace({ exec });
  try {
    await Promise.all(
      ["one", "two"].map(async (name) => {
        const project = {
          id: `prj_${name}`,
          ownerId: "usr_owner1" as UserId,
          deviceId: "dev_node0001" as DeviceId,
          kind: "device-folder" as const,
        };
        const created = await ws.create(project);
        expect(created.ok).toBe(true);
        const recordedSha = created.sha ?? "";
        const run = {
          project,
          cardId: "crd_1",
          runId: "run_1",
          branch: "card/one",
        };
        expect(
          (await ws.prepareRun({ ...run, startSha: recordedSha })).ok,
        ).toBe(true);
        const committed = await exec(
          {
            command: [
              "set -eu",
              `blob=$(printf '%s' '${name}' | ${gitCommand(["hash-object", "-w", "--stdin"])})`,
              `tree=$(printf '100644 blob %s\\tresult.txt\\n' "$blob" | ${gitCommand(["mktree"])})`,
              `commit=$(printf 'work' | ${gitCommand(["commit-tree", "-p", recordedSha])} "$tree")`,
              `${gitCommand(["update-ref", `refs/heads/${run.branch}`])} "$commit"`,
              'printf "%s" "$commit"',
            ].join("\n"),
            cwd: runCwd(project.id, run.cardId, run.runId),
            image: "unused",
            network: false,
            pull: "never",
            strictCwd: true,
          },
          { op: "checkout_run" },
        );
        expect(committed.ok).toBe(true);
        expect((await ws.bundleRun(run)).ok).toBe(true);
        const imported = await ws.importRun(run);
        expect(imported).toMatchObject({ ok: true, sha: committed.output });
        const review = {
          project,
          cardId: run.cardId,
          recordedSha,
          reviewedSha: committed.output,
        };
        const diff = await ws.reviewDiff(review);
        expect(diff.ok).toBe(true);
        expect(diff.output).toContain(`+${name}`);
        const merged = await ws.merge(review);
        expect(merged.ok).toBe(true);
        expect(await ws.readMain(project)).toMatchObject({
          ok: true,
          sha: merged.sha,
        });
        const content = await exec(
          {
            command: gitCommand(["-C", "main.git", "show", "main:result.txt"]),
            cwd: projectCwd(project.id),
            image: "unused",
            network: false,
            pull: "never",
            strictCwd: true,
          },
          { op: "read_main" },
        );
        expect(content).toMatchObject({ ok: true, output: name });
      }),
    );
    expect(readdirSync(home)).toEqual([PROJECTS_DIR]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 10_000);
