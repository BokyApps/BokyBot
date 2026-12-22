import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Attachment,
  AttachmentId,
  BotId,
  RunId,
  ToolCallId,
  UserId,
} from "@bokybot/protocol";
import {
  decodePngRgba,
  encodePngRgba,
} from "../../computer-use/grid-overlay.ts";
import { silentLogger } from "../../log.ts";
import { fenceForModel, hubAuthored } from "./tainted.ts";
import {
  annotateToolImages,
  imageScaleNote,
  type LoadedToolImage,
  loadToolImagesForModel,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  MAX_MATERIALIZED_IMAGES_PER_RUN,
  openRunMedia,
  sweepStaleRunMedia,
} from "./tool-images.ts";

function makePng(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 40;
    data[i + 1] = 120;
    data[i + 2] = 220;
    data[i + 3] = 255;
  }
  return encodePngRgba({ width, height, data });
}

test("loadToolImagesForModel returns base64 image blocks and skips non-images", async () => {
  const largePng = makePng(1920, 1200);
  const attId = "att_screen1" as AttachmentId;
  const userId = "usr_owner" as UserId;
  const atts: Attachment[] = [
    {
      id: attId,
      mediaType: "image/png",
      size: largePng.byteLength,
      name: "screenshot.png",
    },
    {
      id: "att_pdf" as AttachmentId,
      mediaType: "application/pdf",
      size: 123,
      name: "doc.pdf",
    },
  ];

  const loaded = await loadToolImagesForModel(
    {
      read: async (uid, id) => {
        if (uid !== userId || id !== attId) return null;
        return {
          row: {
            id: attId,
            userId,
            callId: "call_1" as ToolCallId,
            mediaType: "image/png",
            size: largePng.byteLength,
            name: "screenshot.png",
            createdAt: 1,
            claimedAt: null,
          },
          bytes: largePng,
        };
      },
    },
    userId,
    atts,
  );

  expect(loaded).toHaveLength(1);
  const first = loaded[0];
  expect(first?.mediaType).toBe("image/png");
  expect(first?.base64.length).toBeGreaterThan(20);
  if (!first) throw new Error("expected first image");
  const decoded = decodePngRgba(first.bytes);
  expect(decoded.width).toBe(1920);
  expect(decoded.height).toBe(1200);
});

const USER = "usr_owner" as UserId;

async function load(
  bytes: Uint8Array,
  mediaType: Attachment["mediaType"] = "image/png",
) {
  const id = "att_1" as AttachmentId;
  const [image] = await loadToolImagesForModel(
    {
      read: async () => ({
        row: {
          id,
          userId: USER,
          callId: "call_1" as ToolCallId,
          mediaType,
          size: bytes.byteLength,
          name: "s",
          createdAt: 1,
          claimedAt: null,
        },
        bytes: Buffer.from(bytes),
      }),
    },
    USER,
    [{ id, mediaType, size: bytes.byteLength, name: "s" }],
  );
  return image;
}

function noisePng(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  let x = 1;
  for (let i = 0; i < data.length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    data[i] = i % 4 === 3 ? 255 : x >>> 24;
  }
  return encodePngRgba({ width, height, data });
}

test.each([
  [1734, 1084],
  [1920, 1080],
  [2048, 1280],
])(
  "H1: a %dx%d logical screenshot stays 1:1 and byte-identical",
  async (width, height) => {
    const png = makePng(width, height);
    const image = await load(png);
    expect(image).toMatchObject({
      width,
      height,
      originalWidth: width,
      originalHeight: height,
    });
    expect(Buffer.from(image?.bytes ?? []).equals(Buffer.from(png))).toBe(true);
    expect(imageScaleNote(image ? [image] : [])).toBe("");
  },
);

test("H1: a larger screenshot is always downscaled, even if that makes the file bigger, and says so", async () => {
  const image = await load(makePng(3840, 2160));
  expect(image).toMatchObject({
    width: MAX_IMAGE_EDGE,
    height: 1152,
    originalWidth: 3840,
    originalHeight: 2160,
  });
  if (!image) throw new Error("expected an image");
  expect(decodePngRgba(image.bytes)).toMatchObject({
    width: MAX_IMAGE_EDGE,
    height: 1152,
  });
  const note = imageScaleNote([image]);
  expect(note).toContain("2048x1152");
  expect(note).toContain("3840x2160");
  expect(note).toContain("1.875");
});

test("H1: a screenshot over the byte cap shrinks to fit it and reports its scale", async () => {
  const image = await load(noisePng(1300, 900));
  if (!image?.width) throw new Error("expected a sized image");
  expect(image.bytes.byteLength).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
  expect(image.width).toBeLessThan(1300);
  expect(image.originalWidth).toBe(1300);
  expect(decodePngRgba(image.bytes).width).toBe(image.width);
  expect(imageScaleNote([image])).toContain("1300x900");
});

test("fitPng re-encodes bloated PNGs at level 2 first (falling back to level 6 only over MAX_IMAGE_BYTES) without unnecessary shrinking", async () => {
  const width = 1600;
  const height = 900;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = (x >> 2) & 0xff;
      data[o + 1] = (y >> 2) & 0xff;
      data[o + 2] = ((x + y) >> 3) & 0xff;
      data[o + 3] = 255;
    }
  }
  const bloatedPng = encodePngRgba({ width, height, data }, { level: 0 });
  const level2Png = encodePngRgba(
    { width, height, data },
    { level: 2, rgb: true },
  );
  expect(bloatedPng.byteLength).toBeGreaterThan(MAX_IMAGE_BYTES);
  expect(level2Png.byteLength).toBeLessThanOrEqual(MAX_IMAGE_BYTES);

  const image = await load(bloatedPng);
  if (!image) throw new Error("expected fitted image");
  expect(image.bytes.byteLength).toBe(level2Png.byteLength);
  expect(image.width).toBe(width);
  expect(image.height).toBe(height);
  expect(imageScaleNote([image])).toBe("");
});

const loaded = (over: Partial<LoadedToolImage> = {}): LoadedToolImage => {
  const bytes = makePng(8, 8);
  return {
    mediaType: "image/png",
    bytes,
    base64: Buffer.from(bytes).toString("base64"),
    width: 8,
    height: 8,
    originalWidth: 8,
    originalHeight: 8,
    ...over,
  };
};

test("annotateToolImages keeps the envelope valid JSON and its fenced output intact", () => {
  const text = fenceForModel({
    source: "screen",
    status: "ok",
    truncated: false,
    output: 'took "one"',
  });
  expect(annotateToolImages(text, [loaded()])).toBe(text);
  const before = JSON.parse(text);
  const after = JSON.parse(
    annotateToolImages(
      text,
      [loaded({ originalWidth: 16, originalHeight: 16 })],
      ["/d/a.png"],
    ),
  );
  expect(after).toMatchObject(before);
  expect(after.localImagePaths).toEqual(["/d/a.png"]);
  expect(after.imageNote).toContain("read_file");
  expect(after.imageNote).toContain("untrusted");
  expect(after.imageNote).toContain("16x16");
  // Before the long part, so a runtime that cuts results still shows it.
  expect(Object.keys(after).at(-1)).toBe("output");
  // Only a non-JSON result gets text after it.
  expect(annotateToolImages(hubAuthored("hi"), [loaded()], ["/a"])).toStartWith(
    "hi\n",
  );
});

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function dataFolder() {
  const d = await realpath(await mkdtemp(join(tmpdir(), "run-media-")));
  dirs.push(d);
  return d;
}
const openFor = (dataDir: string, runId = "run_1", closeWaitMs = 20) =>
  openRunMedia({
    dataDir,
    botId: "bot_1" as BotId,
    runId: runId as RunId,
    logger: silentLogger,
    closeWaitMs,
  });

test("run-media: private modes, Hub-made names, checked bytes, and a ring cap", async () => {
  const dataDir = await dataFolder();
  const media = await openFor(dataDir);
  expect(media.dir).toBe(join(dataDir, "bots/bot_1/run-media/run_1"));
  expect((await lstat(media.dir)).mode & 0o777).toBe(0o700);

  const [file] = await media.save("../../evil", [
    loaded({ name: "../../../etc/passwd" }),
  ]);
  if (!file) throw new Error("expected a file");
  expect(file).toBe(join(media.dir, "______evil-0.png"));
  expect((await lstat(file)).mode & 0o777).toBe(0o600);
  expect((await readFile(file)).equals(Buffer.from(makePng(8, 8)))).toBe(true);

  // Bytes that are not what they claim are never written.
  expect(
    await media.save("bad", [
      loaded({ bytes: Buffer.from("#!/bin/sh\n") }),
      loaded({ mediaType: "image/jpeg" }),
    ]),
  ).toEqual([]);

  for (let i = 0; i < MAX_MATERIALIZED_IMAGES_PER_RUN; i++)
    await media.save(`call_${i}`, [loaded()]);
  expect(await readdir(media.dir)).toHaveLength(
    MAX_MATERIALIZED_IMAGES_PER_RUN,
  );
  expect(existsSync(file)).toBe(false);
  await media.dispose();
  expect(existsSync(media.dir)).toBe(false);
});

test("run-media: a symlink in its place is replaced, and a swapped folder is not written through", async () => {
  const dataDir = await dataFolder();
  const outside = await dataFolder();
  await writeFile(join(outside, "keep"), "x");
  await mkdir(join(dataDir, "bots/bot_1"), { recursive: true });
  await symlink(outside, join(dataDir, "bots/bot_1/run-media"));
  const media = await openFor(dataDir);
  await rm(media.dir, { recursive: true });
  await symlink(outside, media.dir);
  expect(await media.save("c", [loaded()])).toEqual([]);
  await media.dispose();
  expect(await readdir(outside)).toEqual(["keep"]);

  await rm(join(dataDir, "bots/bot_1"), { recursive: true });
  await symlink(outside, join(dataDir, "bots/bot_1"));
  await expect(openFor(dataDir)).rejects.toThrow();
  expect(await readdir(outside)).toEqual(["keep"]);
});

test("run-media: dispose waits for the session, but not forever, and late saves leave nothing", async () => {
  const dataDir = await dataFolder();
  const media = await openFor(dataDir, "run_1", 5_000);
  let close = () => {};
  const disposing = media.dispose(
    new Promise<void>((done) => {
      close = done;
    }),
  );
  await Bun.sleep(20);
  expect(existsSync(media.dir)).toBe(true);
  expect(await media.save("late", [loaded()])).toEqual([]);
  // The same run starting again meanwhile gets its own folder.
  const again = await openFor(dataDir);
  expect(again.dir).not.toBe(media.dir);
  close();
  await disposing;
  expect(existsSync(media.dir)).toBe(false);
  expect(existsSync(again.dir)).toBe(true);

  const inFlight = again.save("racing", [loaded(), loaded()]);
  await again.dispose(new Promise(() => {}));
  expect(await inFlight).toEqual([]);
  expect(existsSync(again.dir)).toBe(false);
});

test("run-media: the startup sweep deletes crashed runs' folders and spares live runs and symlink targets", async () => {
  const dataDir = await dataFolder();
  const outside = await dataFolder();
  await writeFile(join(outside, "keep"), "x");
  const media = await openFor(dataDir, "run_live");
  const parent = join(dataDir, "bots/bot_1/run-media");
  await mkdir(join(parent, "run_dead"));
  await writeFile(join(parent, "run_dead/a.png"), "x");
  await symlink(outside, join(parent, "run_link"));
  await mkdir(join(dataDir, "bots/bot_1/workspace"));
  await sweepStaleRunMedia(dataDir, silentLogger);
  expect(await readdir(parent)).toEqual(["run_live"]);
  expect(await readdir(outside)).toEqual(["keep"]);
  expect(existsSync(join(dataDir, "bots/bot_1/workspace"))).toBe(true);
  await media.dispose();
  await sweepStaleRunMedia(join(dataDir, "missing"), silentLogger);
});
