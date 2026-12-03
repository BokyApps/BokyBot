/**
 * AA-02: native's share becomes a composer draft and a file tray, never a send.
 */
import { describe, expect, test } from "bun:test";
import { withDom } from "@bokybot/client/testing/rtl";
import {
  decodeAndroidShare,
  SHARE_FILES_ERROR,
  SHARE_MAX_FILE_BYTES,
  SHARE_MAX_FILES,
  shareFileName,
  shareMimeType,
} from "./android-share.ts";

withDom();

describe("a share from the Android shell (AA-02)", () => {
  test("text and files become composer content with cleaned names and types", async () => {
    const decoded = decodeAndroidShare({
      text: "look at this",
      files: [
        {
          name: "a\u0000b.txt",
          mime: "TEXT/PLAIN",
          dataBase64: "aGVsbG8=",
        },
      ],
    });
    expect(decoded?.text).toBe("look at this");
    expect(decoded?.error).toBeUndefined();
    const file = decoded?.files[0];
    expect(file?.name).toBe("ab.txt");
    expect(file?.type.startsWith("text/plain")).toBe(true);
    expect(await file?.text()).toBe("hello");
  });

  test("a missing or blank text leaves only the files", () => {
    const decoded = decodeAndroidShare({
      text: "   ",
      files: [{ name: "a", mime: "text/plain", dataBase64: "aGVsbG8=" }],
    });
    expect(decoded?.text).toBeUndefined();
    expect(decoded?.files).toHaveLength(1);
    expect(decodeAndroidShare({ files: [] })).toBeUndefined();
  });

  test("a bad base64 or an unknown media type is skipped or made harmless", () => {
    const decoded = decodeAndroidShare({
      files: [
        { name: "bad", mime: "text/plain", dataBase64: "not base64!" },
        { name: "ok", mime: "not a mime", dataBase64: "aGVsbG8=" },
      ],
    });
    expect(decoded?.files).toHaveLength(1);
    expect(decoded?.files[0]?.type).toBe("application/octet-stream");
    expect(decoded?.error).toBe(SHARE_FILES_ERROR);
  });

  test("at most eight files get through, and a ninth says why", () => {
    const files = Array.from({ length: SHARE_MAX_FILES + 1 }, (_, i) => ({
      name: `f${i}`,
      mime: "text/plain",
      dataBase64: "aGVsbG8=",
    }));
    const decoded = decodeAndroidShare({ files });
    expect(decoded?.files).toHaveLength(SHARE_MAX_FILES);
    expect(decoded?.error).toBe(SHARE_FILES_ERROR);
  });

  test("a file over five megabytes is not added", () => {
    const tooBig = Buffer.alloc(SHARE_MAX_FILE_BYTES + 1).toString("base64");
    const decoded = decodeAndroidShare({
      text: "only the text",
      files: [
        { name: "big", mime: "application/octet-stream", dataBase64: tooBig },
      ],
    });
    expect(decoded?.files).toEqual([]);
    expect(decoded?.text).toBe("only the text");
    expect(decoded?.error).toBe(SHARE_FILES_ERROR);
  });

  test("names and media types are only ever text", () => {
    expect(shareFileName("\u0000\u0091")).toBe("file");
    expect(shareFileName("<img src=x onerror=alert(1)>")).toBe(
      "<img src=x onerror=alert(1)>",
    );
    expect(shareMimeType("image/png")).toBe("image/png");
    expect(shareMimeType("image/png\r\nx")).toBe("application/octet-stream");
  });
});
