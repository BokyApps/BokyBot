/**
 * The node's own token never leaves through a tool (INV-07, INV-24) — the two leaks an
 * independent review of N-02/N-03 found with probes:
 *
 * 1. A read tool finds the token where the user's shell wrote it (`~/.bash_history` after
 *    `BOKY_NODE_TOKEN=… bokybot-node`). Fixed by redacting the token from every tool's output
 *    and progress on the node, whatever tool produced it (`redact.ts`).
 * 2. An approved shell command reads it from the node's own `/proc/<pid>/environ`, which
 *    deleting the variable doesn't scrub. Fixed by making the node non-dumpable (`harden.ts`).
 *
 * The SEC-G1 red-team pass (2026-10-09) then found two ways *around* that redaction
 * (SEC-13), both fixed in `redact.ts` and covered by the second describe below:
 *
 * 3. Encoding the token before printing it (`| base64`, `| xxd -p`, `rev`) — the redactor
 *    matched one exact string (RT-01).
 * 4. Splitting it across stdout and stderr — hold-back was per stream, so releasing one
 *    stream's tail when the other wrote handed the whole token out in `tool.progress`
 *    frames (RT-02).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdBackLength, Node } from "@bokybot/node";
import type { DeviceId } from "@bokybot/protocol";
import { FakeHub, fixtures, tools } from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function nodeWithLeakyTool() {
  const hub = await FakeHub.start({ devices: [fixtures.vm] });
  const node = new Node({
    hubUrl: hub.nodeUrl,
    token: hub.nodeToken,
    deviceInfo: () => fixtures.vmInfo,
  });
  // A stand-in for any tool that reads text holding the token: it writes what the test sets.
  let payload = {
    parts: [] as { stream: "stdout" | "stderr" | "status"; text: string }[],
    output: "",
  };
  node.registerTool(tools.shell, (_args, ctx) => {
    for (const part of payload.parts) ctx.progress(part.stream, part.text);
    return { status: "ok", output: payload.output };
  });

  cleanups.push(async () => {
    await node.stop();
    await hub.stop();
  });
  node.start();
  await node.whenReady(5000);
  const call = async (args: {
    parts: { stream: "stdout" | "stderr" | "status"; text: string }[];
    output: string;
  }) => {
    payload = args;
    let outcome: { output: string } | undefined;
    await hub.play(async function* (ctx) {
      outcome = await ctx.callTool({
        tool: "shell",
        args: { command: "history" },
        deviceId: fixtures.ids.vm as DeviceId,
        risk: "read",
      });
      yield { delayMs: 0 };
    });
    const sent = JSON.stringify(hub.received);
    // What the peer saw as progress: the frames' `data` fields, concatenated.
    const progress = hub.received
      .flatMap((frame) =>
        frame.method === "tool.progress" && frame.params ? [frame.params] : [],
      )
      .map((p) => String((p as { data: unknown }).data ?? ""))
      .join("");
    return { outcome, sent, progress };
  };
  return { hub, call };
}

describe("SEC node secrets: the token is redacted from every tool's output", () => {
  test("in the result and in progress, even when progress splits it across two chunks", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const t = hub.nodeToken;
    const cut = Math.floor(t.length / 2);
    const { outcome, sent } = await call({
      parts: [
        `export BOKY_NODE_TOKEN=${t.slice(0, cut)}`,
        `${t.slice(cut)}\n`,
      ].map((text) => ({ stream: "stdout", text })),
      output: `.bash_history:2: BOKY_NODE_TOKEN=${t} bokybot-node`,
    });
    expect(outcome?.output).toContain("BOKY_NODE_TOKEN=[redacted]");
    expect(sent).not.toContain(t);
    // Falsifier: the rest of the text did get through.
    expect(sent).toContain("bokybot-node");
  });
});

/** Every spelling of `secret` a shell can produce in one command (SEC-13/RT-01). */
function spellings(secret: string): string[] {
  const bytes = Buffer.from(secret, "utf8");
  return [
    secret,
    bytes.toString("base64"),
    bytes.toString("base64").replace(/=+$/, ""),
    bytes.toString("base64url"),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
    [...secret].reverse().join(""),
  ];
}

describe("SEC-13: an encoded spelling of the token is redacted too (RT-01)", () => {
  test("no spelling of the token reaches the result, and the rest is still readable", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const t = hub.nodeToken;
    for (const spelling of spellings(t)) {
      const { outcome, sent } = await call({
        parts: [],
        output: `history: ${spelling}`,
      });
      expect(outcome?.output).not.toContain(spelling);
      expect(outcome?.output).toContain("[redacted]");
      expect(sent).not.toContain(spelling);
      // Falsifier: the line around it survived.
      expect(outcome?.output).toContain("history:");
    }
  });

  test("an encoded spelling split across two progress chunks is caught", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const encoded = Buffer.from(hub.nodeToken, "utf8").toString("base64");
    const cut = Math.floor(encoded.length / 2);
    const { progress, sent } = await call({
      parts: [
        { stream: "stdout", text: encoded.slice(0, cut) },
        { stream: "stdout", text: encoded.slice(cut) },
      ],
      output: "",
    });
    expect(progress).not.toContain(encoded);
    expect(progress).not.toContain(
      Buffer.from(hub.nodeToken, "utf8").toString("base64"),
    );
    expect(sent).not.toContain(encoded);
    // Falsifier: something did get through.
    expect(progress).toContain("[redacted]");
  });
});

describe("SEC-13: a token split across streams is caught (RT-02)", () => {
  test("halves on stdout and stderr never reassemble in progress", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const t = hub.nodeToken;
    const cut = Math.floor(t.length / 2);
    const { progress, sent } = await call({
      parts: [
        { stream: "stdout", text: `BOKY_NODE_TOKEN=${t.slice(0, cut)}` },
        { stream: "stderr", text: `${t.slice(cut)}\n` },
      ],
      output: "",
    });
    for (const spelling of spellings(t)) {
      expect(progress).not.toContain(spelling);
      expect(sent).not.toContain(spelling);
    }
    // Falsifier: the halves were really written, and each survived on its own.
    expect(progress).toContain("BOKY_NODE_TOKEN=");
    expect(progress).toContain("[redacted]");
  });

  test("the same split also fails to reach the result", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const t = hub.nodeToken;
    const cut = Math.floor(t.length / 2);
    const { outcome, sent } = await call({
      parts: [
        { stream: "stdout", text: t.slice(0, cut) },
        { stream: "stderr", text: t.slice(cut) },
      ],
      output: `${t.slice(0, cut)}${t.slice(cut)}`,
    });
    for (const spelling of spellings(t)) {
      expect(outcome?.output).not.toContain(spelling);
      expect(sent).not.toContain(spelling);
    }
  });
});

/** Every 8-character window of `secret`: none of them may leave, in any form. */
function windows(secret: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 8 <= secret.length; i++) out.push(secret.slice(i, i + 8));
  return out;
}

/** What `text` decodes to as base64 from each of its first four offsets. */
function decodings(text: string): string[] {
  const clean = text
    .replaceAll("[redacted]", "")
    .replace(/[^A-Za-z0-9+/_-]/g, "");
  return [0, 1, 2, 3].map((i) =>
    Buffer.from(clean.slice(i), "base64").toString("latin1"),
  );
}

describe("SEC-13 review: no part of a spelling leaves around the hold-back cut", () => {
  test("a spelling followed by any number of characters, in one write, never goes out in pieces", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const t = hub.nodeToken;
    const reach = 2 * holdBackLength([t]) + 2;
    for (const spelling of spellings(t)) {
      for (let n = 0; n <= reach; n++) {
        await call({
          parts: [
            {
              stream: "stdout",
              text: `BOKY_NODE_TOKEN=${spelling}${"z".repeat(n)}`,
            },
          ],
          output: "",
        });
      }
      const { progress } = await call({ parts: [], output: "" });
      // The first and last 8 characters stand for any piece: a spelling released in two
      // raw halves would show one of them.
      expect(progress).not.toContain(spelling.slice(0, 8));
      expect(progress).not.toContain(spelling.slice(-8));
    }
    // Falsifier: the writes did arrive.
    const { progress } = await call({ parts: [], output: "" });
    expect(progress).toContain("BOKY_NODE_TOKEN=[redacted]zzz");
  });
});

describe("SEC-13 review: base64 of a longer stream holding the token is caught", () => {
  test("`env | base64` and `echo $TOKEN | base64` decode to no piece of the token, at any alignment", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const t = hub.nodeToken;
    for (const before of ["", "a", "ab", "BOKY_NODE_TOKEN="]) {
      for (const after of ["", "\n", "\nHOME=/root\n"]) {
        const bytes = Buffer.from(`${before}${t}${after}`, "utf8");
        for (const encoding of ["base64", "base64url"] as const) {
          const { outcome } = await call({
            parts: [],
            output: `dump: ${bytes.toString(encoding)}`,
          });
          const out = outcome?.output ?? "";
          expect(out).toContain("[redacted]");
          for (const decoded of decodings(out.slice("dump: ".length))) {
            for (const w of windows(t)) expect(decoded).not.toContain(w);
          }
        }
      }
    }
  });
});

describe("SEC-13 review: an encoding folded over lines is caught", () => {
  /** `text` with a line break every `width` characters, as `base64` and `xxd -p` print. */
  const fold = (text: string, width: number, br = "\n") =>
    (text.match(new RegExp(`.{1,${width}}`, "g")) ?? []).join(br);

  test("GNU base64's 76 columns, xxd -p's 60 and even fold -w1 with CRLF hide no piece of the token, in the result or in progress chunks", async () => {
    const { hub, call } = await nodeWithLeakyTool();
    const t = hub.nodeToken;
    for (const pad of ["", "a", "ab", "x".repeat(70)]) {
      const env = Buffer.from(`${pad}BOKY_NODE_TOKEN=${t}\nHOME=/root\n`);
      for (const [encoded, width, br] of [
        [env.toString("base64"), 76, "\n"],
        [env.toString("hex"), 60, "\n"],
        [env.toString("base64"), 1, "\r\n"],
      ] as const) {
        const folded = fold(encoded, width, br);
        // Every split point, so some chunk ends inside a folded form.
        const step = Math.max(1, Math.floor(folded.length / 40));
        let outcome: { output: string } | undefined;
        let progress = "";
        for (let cut = step; cut < folded.length; cut += step) {
          ({ outcome, progress } = await call({
            parts: [
              { stream: "stdout", text: folded.slice(0, cut) },
              { stream: "stdout", text: folded.slice(cut) },
            ],
            output: folded,
          }));
        }
        for (const out of [outcome?.output ?? "", progress]) {
          const flat = out.replace(/[\r\n]/g, "");
          for (const decoded of [
            ...decodings(flat),
            Buffer.from(flat.replaceAll("[redacted]", ""), "hex").toString(
              "latin1",
            ),
          ]) {
            for (const w of windows(t)) expect(decoded).not.toContain(w);
          }
        }
        expect(outcome?.output).toContain("[redacted]");
      }
    }
  });
});

const linux = process.platform === "linux";
const root = typeof process.getuid === "function" && process.getuid() === 0;

describe.skipIf(!linux)("SEC node secrets: the node is not dumpable", () => {
  test("a child of a hardened process can't read its parent's /proc environ", () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-harden-"));
    try {
      const script = join(dir, "probe.ts");
      const harden = join(import.meta.dir, "../../packages/node/src/harden.ts");
      writeFileSync(
        script,
        `import { hardenProcess } from ${JSON.stringify(harden)};
         import { spawnSync } from "node:child_process";
         const result = await hardenProcess();
         const child = spawnSync("sh", ["-c", "cat /proc/$PPID/environ >/dev/null 2>&1 && echo readable || echo denied"], { encoding: "utf8" });
         console.log(JSON.stringify({ result, child: child.stdout.trim() }));`,
      );
      const run = spawnSync(process.execPath, [script], {
        encoding: "utf8",
        env: { ...process.env, BOKY_NODE_TOKEN: "canary-token-0123456789" },
      });
      const report = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
      expect(report.result).toBe("applied");
      // Root can read any /proc entry, dumpable or not; the node runs as its own user (SEC-27).
      if (!root) expect(report.child).toBe("denied");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
