import { expect, test } from "bun:test";
import type {
  Attachment,
  AttachmentId,
  ToolCallId,
  UserId,
} from "@bokybot/protocol";
import {
  decodePngRgba,
  encodePngRgba,
} from "../../computer-use/grid-overlay.ts";
import { loadToolImagesForModel } from "./tool-images.ts";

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

test("loadToolImagesForModel returns base64 image blocks and downscales oversized PNG screenshots", async () => {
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
  expect(decoded.width).toBeLessThanOrEqual(1440);
  expect(decoded.height).toBeLessThanOrEqual(1440);
});
