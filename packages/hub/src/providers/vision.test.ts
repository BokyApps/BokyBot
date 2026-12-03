import { describe, expect, test } from "bun:test";
import { mockLlm } from "@bokybot/protocol/testing";
import type { LlmImage } from "./types.ts";
import { describeImages } from "./vision.ts";

const png: LlmImage = {
  mediaType: "image/png",
  data: new Uint8Array([1, 2, 3]),
};
const jpg: LlmImage = { mediaType: "image/jpeg", data: new Uint8Array([4, 5]) };

function visionMock(script: mockLlm.Script): mockLlm.MockLlm {
  return new mockLlm.MockLlm(script);
}

describe("H-44 vision bridge", () => {
  test("images go to the vision model and come back as text", async () => {
    const llm = visionMock(
      mockLlm.scripts.simpleAnswer("A tabby cat on a windowsill."),
    );
    const result = await describeImages(llm, {
      images: [png, jpg],
      model: "vision-1",
    });
    expect(result).toEqual({ ok: true, text: "A tabby cat on a windowsill." });
    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]?.model).toBe("vision-1");
    const message = llm.requests[0]?.messages[0];
    expect(message?.role).toBe("user");
    if (message?.role === "user") {
      expect(message.images).toHaveLength(2);
    }
  });

  test("a custom prompt replaces the default question", async () => {
    const llm = visionMock(mockLlm.scripts.simpleAnswer("No text in it."));
    const result = await describeImages(llm, {
      images: [png],
      model: "vision-1",
      prompt: "Is there any text in this screenshot?",
    });
    expect(result).toEqual({ ok: true, text: "No text in it." });
    expect(llm.requests[0]?.messages[0]).toMatchObject({
      content: "Is there any text in this screenshot?",
    });
  });

  test.each([
    ["no images", []],
    ["too many images", [png, png, png, png, png]],
  ])("%s fail before the model is called", async (_, images) => {
    const llm = visionMock(mockLlm.scripts.simpleAnswer("x"));
    const result = await describeImages(llm, {
      images: images as LlmImage[],
      model: "vision-1",
    });
    expect(result.ok).toBe(false);
    expect(llm.requests).toHaveLength(0);
  });

  test("an unsupported media type fails before the model is called", async () => {
    const llm = visionMock(mockLlm.scripts.simpleAnswer("x"));
    const result = await describeImages(llm, {
      images: [{ mediaType: "image/tiff", data: new Uint8Array([1]) }],
      model: "vision-1",
    });
    expect(result).toEqual({
      ok: false,
      error: {
        code: "bad_image",
        message: "an image has an unsupported media type",
      },
    });
    expect(llm.requests).toHaveLength(0);
  });

  test("a provider error comes back as a failed description", async () => {
    const llm = visionMock([[{ type: "error", message: "the model is down" }]]);
    const result = await describeImages(llm, {
      images: [png],
      model: "vision-1",
    });
    expect(result).toEqual({
      ok: false,
      error: { code: "bad_response", message: "the model is down" },
    });
  });

  test("an empty description is a failure, not an answer", async () => {
    const llm = visionMock([[]]);
    const result = await describeImages(llm, {
      images: [png],
      model: "vision-1",
    });
    expect(result).toEqual({
      ok: false,
      error: { code: "bad_response", message: "the description was empty" },
    });
  });

  test("long descriptions are cut at maxChars and say so", async () => {
    const llm = visionMock(mockLlm.scripts.simpleAnswer("abcdefghij"));
    const result = await describeImages(llm, {
      images: [png],
      model: "vision-1",
      maxChars: 4,
    });
    expect(result).toEqual({ ok: true, text: "abcd…[truncated]" });
  });

  test("an aborted call fails instead of describing", async () => {
    const controller = new AbortController();
    controller.abort();
    const llm = visionMock(mockLlm.scripts.simpleAnswer("x"));
    const result = await describeImages(llm, {
      images: [png],
      model: "vision-1",
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    expect(llm.requests).toHaveLength(0);
  });
});
